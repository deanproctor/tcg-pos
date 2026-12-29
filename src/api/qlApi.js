import {
  qlFetch, fetchWithRetry, mpSearchLimiter, MP_SEARCH_BASE,
  numMatches, cleanCatalogName, productImageUrl, putCachedProducts,
  placeholderSvgDataUri, toPosFoilType,
} from "./httpHelpers.js";

/* ═══════════════════════════════════════════════════════════════════
   TCGplayer set-slug & product-line facet caches (dynamic API metadata)
   ═══════════════════════════════════════════════════════════════════ */

/** displayName → urlSlug, e.g. "Universes Beyond: Warhammer 40,000" → "universes-beyond-warhammer-40000" */
const _mpSetSlugCache = new Map();

/** `${productLineSlug}|${sellerKey}` → Promise<{ conditions, printings, setSlugs }> */
const _mpFacetsCache = new Map();

/** qlProductLineId → Promise<variants> (session-memoized) */
const _qlVariantsCache = new Map();

function _cacheFromAggregations(data) {
  for (const entry of data?.results?.[0]?.aggregations?.setName ?? []) {
    if (entry.value && entry.urlValue && !_mpSetSlugCache.has(entry.value)) {
      _mpSetSlugCache.set(entry.value, entry.urlValue);
    }
  }
}

export function getMpSetSlug(displayName) {
  return _mpSetSlugCache.get(displayName);
}

const _mpCategorySetsCache = new Map();

/**
 * Fetches active set names, abbreviations (set codes), and URL slugs for a
 * TCGplayer categoryId via mpapi.tcgplayer.com/v2/Catalog/SetNames.
 * Session-memoised per categoryId.
 */
export function fetchMpCategorySets(categoryId, { signal = null } = {}) {
  const cid = Number(categoryId);
  if (!cid) return Promise.resolve([]);
  if (_mpCategorySetsCache.has(cid)) return _mpCategorySetsCache.get(cid);

  const promise = (async () => {
    try {
      const url = `https://mpapi.tcgplayer.com/v2/Catalog/SetNames?categoryId=${cid}&active=true&mpfev=5800`;
      const r = await fetchWithRetry(
        url,
        { credentials: "include", headers: { "Accept": "application/json" } },
        { timeoutMs: 12_000, maxRetries: 1, signal, limiter: mpSearchLimiter }
      );
      if (!r.ok) return null;
      const data = await r.json();
      const raw  = Array.isArray(data?.results) ? data.results : [];
      const out  = [];
      for (const s of raw) {
        const name = String(s.cleanSetName || s.name || "").trim();
        const code = String(s.abbreviation || s.code || "").trim().toUpperCase();
        const slug = String(s.urlName || "").trim().toLowerCase().replace(/\s+/g, "-");
        if (name && slug && !_mpSetSlugCache.has(name)) {
          _mpSetSlugCache.set(name, slug);
        }
        if (name || code) {
          out.push({
            code,
            name:        name || code,
            slug,
            releaseDate: s.releaseDate || "",
          });
        }
      }
      return out;
    } catch {
      return null;
    }
  })();

  const tracked = promise.then(res => {
    if (!res) {
      _mpCategorySetsCache.delete(cid);
      return [];
    }
    return res;
  });
  _mpCategorySetsCache.set(cid, tracked);
  return tracked;
}

/**
 * Lightweight size=0 mp-search-api call for a product line (optionally scoped
 * to a sellerKey). Returns dynamic aggregations:
 *   { conditions: string[], printings: string[], setSlugs: Map<displayName, urlSlug> }
 * Memoised per (productLineSlug, sellerKey) for the lifetime of the session.
 */
export function fetchMpProductLineFacets(productLineSlug, sellerKey = "", { signal = null } = {}) {
  const slug = String(productLineSlug || "").trim();
  if (!slug) {
    return Promise.resolve({ conditions: [], printings: [], setSlugs: new Map() });
  }
  const cacheKey = `${slug}|${sellerKey || ""}`;
  if (_mpFacetsCache.has(cacheKey)) return _mpFacetsCache.get(cacheKey);

  const promise = (async () => {
    const setSlugs   = new Map();
    const conditions = [];
    const printings  = [];
    const listingTerm = { sellerStatus: "Live", channelId: 0 };
    if (sellerKey) listingTerm.sellerKey = [sellerKey];

    try {
      const r = await fetchWithRetry(
        `${MP_SEARCH_BASE}/v1/search/request?q=&isList=false&mpfev=5800`,
        {
          method:      "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({
            algorithm: "sales_dismax",
            from: 0, size: 0,
            filters: { term: { productLineName: [slug] }, range: {}, match: {} },
            listingSearch: {
              context: { cart: {} },
              filters: {
                term:    listingTerm,
                range:   { quantity: { gte: 1 } },
                exclude: { channelExclusion: 0 },
              },
            },
            context: { cart: {}, shippingCountry: "US" },
            settings: { useFuzzySearch: true, didYouMean: {} },
            sort: {},
          }),
        },
        { timeoutMs: 12_000, maxRetries: 1, signal, limiter: mpSearchLimiter }
      );
      if (!r.ok) return null;
      const data = await r.json();
      _cacheFromAggregations(data);

      const aggs = data?.results?.[0]?.aggregations ?? {};
      for (const entry of aggs.setName ?? []) {
        if (entry.value && entry.urlValue) {
          setSlugs.set(entry.value, entry.urlValue);
        }
      }
      for (const entry of aggs.condition ?? []) {
        if (entry.value) conditions.push(String(entry.value).trim());
      }
      for (const entry of aggs.printing ?? []) {
        if (entry.value) printings.push(toPosFoilType(entry.value));
      }
      return {
        conditions: [...new Set(conditions)],
        printings:  [...new Set(printings)],
        setSlugs,
      };
    } catch {
      return null;
    }
  })();

  const tracked = promise.then(res => {
    if (!res) {
      _mpFacetsCache.delete(cacheKey);
      return { conditions: [], printings: [], setSlugs: new Map() };
    }
    return res;
  });
  _mpFacetsCache.set(cacheKey, tracked);
  return tracked;
}

export async function fetchMpSellerSetSlugs(productLineSlug, sellerKey = "", opts = {}) {
  const facets = await fetchMpProductLineFacets(productLineSlug, sellerKey, opts);
  return facets.setSlugs;
}

/* ═══════════════════════════════════════════════════════════════════
   SCAN & IDENTIFY  (ql-api.tcgplayer.com)
   ═══════════════════════════════════════════════════════════════════ */

export async function getProductLines() {
  return qlFetch("/catalog/product-lines");
}

/**
 * Returns option types and allowed values for a product line.
 * Session-memoised so switching product lines is instant.
 */
export function getProductLineVariants(productLineId) {
  const id = Number(productLineId);
  if (!id) return Promise.resolve(null);
  if (_qlVariantsCache.has(id)) return _qlVariantsCache.get(id);

  const p = qlFetch(`/catalog/product-line-variants/${id}`).catch(err => {
    _qlVariantsCache.delete(id);
    throw err;
  });
  _qlVariantsCache.set(id, p);
  return p;
}

/**
 * Builds the `options` array required by createScanBatch from getProductLineVariants.
 */
export function buildBatchOptions(variants, overrides = {}) {
  const opts = [];
  for (const opt of (variants?.options ?? [])) {
    const wantName = overrides[opt.title];
    const val = wantName
      ? opt.values.find(v => v.description === wantName) ?? opt.values[0]
      : opt.values[0];
    if (val) opts.push({ optionId: opt.id, optionValueId: val.id });
  }
  return opts;
}

/** Minimal MTG fallback options when QL variants API is unreachable. */
export const MTG_DEFAULT_OPTIONS = [
  { optionId: 1, optionValueId: 1  },
  { optionId: 4, optionValueId: 16 },
  { optionId: 7, optionValueId: 19 },
];

export async function createScanBatch({ productLineId = 1, options = [], name = "POS Batch" } = {}) {
  return qlFetch("/batch", {
    method: "POST",
    body: JSON.stringify({ productLineId, options, ...(name ? { name } : {}) }),
  });
}

export async function getUploadUrls(batchId, files, options = []) {
  const fileDescriptors = files.map((f, i) => ({
    filename:      f.name || `scan-${i + 1}.jpg`,
    key:           String(i),
    contentLength: f.size,
    source:        "LiveCapture",
  }));
  const body = { fileDescriptors };
  if (options.length) body.options = options;
  return qlFetch(`/batch/${batchId}/add-upload-items`, {
    method: "POST",
    body:   JSON.stringify(body),
  });
}

export async function uploadFileToS3(presignedUrl, file, { signal = null } = {}) {
  const r = await fetchWithRetry(
    presignedUrl,
    {
      method:  "PUT",
      body:    file,
      headers: { "Content-Type": file.type || "image/jpeg" },
    },
    { timeoutMs: 25_000, maxRetries: 1, signal }
  );
  if (!r.ok) throw new Error(`S3 upload failed ${r.status}: ${presignedUrl}`);
}

export async function getBatchStatus(batchId) {
  return qlFetch(`/batch/${batchId}/status`);
}

export async function getMatchedBatchItems(batchId, {
  page = 1, pageSize = 50, q = "", filters = [],
  sortColumn = "", sortDirection = "",
} = {}) {
  return qlFetch(`/search/batch/${batchId}/matched-items`, {
    method: "POST",
    body:   JSON.stringify({ page, pageSize, q, filters, sortColumn, sortDirection }),
  });
}

export async function getUnidentifiedBatchItems(batchId, opts = {}) {
  return qlFetch(`/search/batch/${batchId}/unidentified-items`, {
    method: "POST",
    body:   JSON.stringify({ page: 1, pageSize: 50, ...opts }),
  });
}

export async function deleteScanBatch(batchId) {
  return qlFetch(`/batch/${batchId}`, { method: "DELETE" });
}

export async function getScanBatchSummaries({
  pageIndex = 0, pageSize = 50, search = "",
  sortBy = "CreatedAt", isAscending = false, filters = [], signal = null,
} = {}) {
  const payload = { pageIndex, pageSize, sortBy, isAscending, filters };
  const q = String(search || "").trim();
  if (q) payload.search = q;

  const resp = await qlFetch("/search/batch/summaries", {
    method: "POST",
    signal,
    body: JSON.stringify(payload),
  });

  const raw = resp?.batchSummaries ?? resp?.batchDetails ?? [];
  const batches = (Array.isArray(raw) ? raw : []).map(b => ({
    id:                       Number(b.id),
    externalId:               b.externalId || "",
    name:                     String(b.name || `Batch #${b.id}`),
    notes:                    b.notes || "",
    createdBy:                b.createdBy || "",
    createdAt:                b.createdAt || b.createdOnUtc || "",
    productLineAbbreviation:  b.productLineAbbreviation || b.productLine || "",
    productLineAbbreviations: Array.isArray(b.productLineAbbreviations) ? b.productLineAbbreviations : [],
    totalItemCount:           Number(b.totalItemCount ?? b.totalItemsCount ?? 0) || 0,
    totalPrice:               Number(b.totalPrice ?? 0) || 0,
    averageItemPrice:         Number(b.averageItemPrice ?? 0) || 0,
    unidentifiedItemsCount:   Number(b.unidentifiedItemsCount ?? 0) || 0,
  }));

  const paging = resp?.paging ?? {
    pageIndex,
    pageSize,
    hasNextPage: false,
    totalRecords: batches.length,
  };
  const totalRecords = Number(paging?.totalRecords ?? batches.length) || 0;
  return { batches, paging, totalRecords };
}

export async function getAllScanBatches({
  maxPages = 20, pageSize = 100, search = "", signal = null,
} = {}) {
  const seen = new Set();
  const batches = [];
  let totalRecords = 0;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    // eslint-disable-next-line no-await-in-loop
    const res = await getScanBatchSummaries({ pageIndex, pageSize, search, signal });
    if (res.totalRecords > 0) totalRecords = res.totalRecords;
    if (!res.batches.length) break;

    for (const b of res.batches) {
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      batches.push(b);
    }

    if (!res.paging?.hasNextPage) break;
    if (res.totalRecords > 0 && batches.length >= res.totalRecords) break;
  }

  return { batches, totalRecords: totalRecords || batches.length };
}

export async function getAllMatchedBatchItems(batchId, {
  pageSize = 100, maxPages = 200, signal = null, onProgress = null,
} = {}) {
  const seenIds = new Set();
  const items = [];
  let totalResults = 0;

  for (let page = 1; page <= maxPages; page++) {
    // eslint-disable-next-line no-await-in-loop
    const resp = await qlFetch(`/search/batch/${batchId}/matched-items`, {
      method: "POST",
      signal,
      body: JSON.stringify({
        page,
        pageSize,
        q: "",
        filters: [],
        sortColumn: "sequenceId",
        sortDirection: "asc",
      }),
    });

    const rawTotal = Number(resp?.totalResults ?? resp?.meta?.totalCount ?? 0);
    if (Number.isFinite(rawTotal) && rawTotal > 0) totalResults = rawTotal;

    const results = Array.isArray(resp?.results) ? resp.results : [];
    if (!results.length) break;

    let addedOnPage = 0;
    for (const item of results) {
      const id = item?.batchItemId;
      if (id != null) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      const activeSku = (Array.isArray(item?.skus) && item?.productCatalogId != null)
        ? (item.skus.find(s => s.productCatalogId === item.productCatalogId) || null)
        : null;
      items.push({ ...item, activeSku });
      addedOnPage++;
    }

    onProgress?.({ loaded: items.length, total: totalResults });

    if (addedOnPage === 0) break;
    if (totalResults > 0 && items.length >= totalResults) break;
    if (resp?.meta && resp.meta.next == null && results.length < pageSize) break;
    if (totalResults === 0 && results.length < pageSize) break;
  }

  return { items, totalResults: totalResults || items.length };
}


/* ═══════════════════════════════════════════════════════════════════
   PER-SKU MARKET PRICING & PRODUCT DETAILS
   ═══════════════════════════════════════════════════════════════════ */

const _productPricingCache = new Map();

function _extractProductSkuMeta(d) {
  const allValidSkus = (d.skus || []).filter(s => s.sku);
  const englishSkus  = allValidSkus.filter(s => s.language === "English");
  const targetSkus   = englishSkus.length ? englishSkus : allValidSkus;

  const variants   = [...new Set(targetSkus.map(s => s.variant).filter(Boolean))];
  const conditions = [...new Set(targetSkus.map(s => s.condition).filter(Boolean))];
  const skuMap     = {};
  const skuIds     = [];
  for (const s of targetSkus) {
    const skuNum = Number(s.sku);
    skuMap[`${s.condition}|${s.variant}`] = skuNum;
    skuIds.push(skuNum);
  }
  return { variants, conditions, skuMap, skuIds };
}

/**
 * Fetches all English printing variants, conditions, condition+variant → SKU
 * mappings, and live per-SKU TCGplayer market prices for a single productId.
 * Memoised per productId so changing condition/printing in the cart is instant.
 */
const TCG_COLOR_TO_CODE = {
  black: "B",
  white: "W",
  blue:  "U",
  green: "G",
  red:   "R",
};

/**
 * Normalizes TCGplayer `customAttributes.color` (e.g. `["Green", "White"]` or `["Colorless"]`)
 * into single-letter MTG color codes (`["G", "W"]` or `[]`). Returns `null` when absent.
 */
export function normalizeTcgColors(rawColors) {
  if (!Array.isArray(rawColors)) return null;
  const out = [];
  for (const c of rawColors) {
    const code = TCG_COLOR_TO_CODE[String(c || "").trim().toLowerCase()];
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

/**
 * Extracts normalized color info from TCGplayer `customAttributes` across
 * Magic/One Piece (`color`), Pokemon (`energyType`), and Riftbound (`domain`).
 */
export function extractProductColorInfo(customAttributes) {
  if (!customAttributes || typeof customAttributes !== "object") return null;
  const raw = customAttributes.color ?? customAttributes.energyType ?? customAttributes.domain;
  const arr = Array.isArray(raw) ? raw : (typeof raw === "string" ? [raw] : []);
  const vals = [];
  const seen = new Set();
  for (const item of arr) {
    const label = String(item || "").trim();
    if (!label) continue;
    const low = label.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    vals.push(label);
  }
  if (!vals.length) return null;
  if (vals.length > 1) return { key: "multicolor", label: "Multi-Color", raw: vals };
  const singleLow = vals[0].toLowerCase();
  if (singleLow === "colorless") return { key: "colorless", label: "Colorless", raw: vals };
  return { key: singleLow, label: vals[0], raw: vals };
}

const _productColorInfoCache = new Map();

/**
 * Fetches TCGplayer's own product color attributes (plus MTG codes if present)
 * for a single productId via mp-search-api `/v2/product/{pid}/details`.
 */
export async function fetchMpProductColorInfo(productId, { signal = null } = {}) {
  const pid = Math.round(Number(productId));
  if (!(pid > 0)) return null;
  if (_productColorInfoCache.has(pid)) return _productColorInfoCache.get(pid);
  try {
    const r = await fetchWithRetry(
      `${MP_SEARCH_BASE}/v2/product/${pid}/details?mpfev=5762`,
      { credentials: "omit", headers: { Accept: "application/json" } },
      { timeoutMs: 12_000, maxRetries: 1, signal, limiter: mpSearchLimiter }
    );
    if (!r.ok) return null;
    const d = await r.json();
    const res = {
      info:     extractProductColorInfo(d?.customAttributes),
      mtgCodes: normalizeTcgColors(d?.customAttributes?.color),
      // Set identity — stored here so hydrateOrderItemSetCodes can piggyback
      // on the same fetch without extra network requests.
      setCode:  typeof d.setCode === "string" ? d.setCode.trim().toUpperCase() : "",
      number:   typeof d.customAttributes?.number === "string" ? d.customAttributes.number.trim() : "",
    };
    _productColorInfoCache.set(pid, res);
    return res;
  } catch {
    return null;
  }
}

/**
 * Returns `{ setCode, number }` for a product, sharing the cache populated by
 * fetchMpProductColorInfo / hydrateOrderItemColors so no extra requests are made.
 */
export async function fetchProductSetInfo(productId, { signal = null } = {}) {
  const res = await fetchMpProductColorInfo(productId, { signal });
  if (!res) return null;
  return { setCode: res.setCode || "", number: res.number || "" };
}

/**
 * Fetches TCGplayer's own `customAttributes.color` for a single productId via
 * mp-search-api `/v2/product/{pid}/details`. Useful for tokens & promos not tagged
 * with a `tcgplayer_id` on Scryfall.
 */
export async function fetchMpProductColors(productId, { signal = null } = {}) {
  const res = await fetchMpProductColorInfo(productId, { signal });
  return res ? res.mtgCodes : null;
}

export function fetchProductMarketPricing(productId, { signal = null } = {}) {
  const pid = Math.round(Number(productId));
  if (!pid) return Promise.resolve(null);
  if (_productPricingCache.has(pid)) return _productPricingCache.get(pid);

  const promise = (async () => {
    try {
      const r = await fetchWithRetry(
        `${MP_SEARCH_BASE}/v2/product/${pid}/details?mpfev=5762`,
        { credentials: "omit", headers: { Accept: "application/json" } },
        { timeoutMs: 12_000, maxRetries: 1, signal, limiter: mpSearchLimiter }
      );
      if (!r.ok) {
        console.warn("[fetchProductMarketPricing] HTTP", r.status, "for product", pid);
        return null;
      }
      const d = await r.json();
      const { variants, conditions, skuMap, skuIds } = _extractProductSkuMeta(d);

      const priceMap  = skuIds.length ? await tcgSkuMarketPrices(skuIds, { signal }) : new Map();
      const skuPrices = Object.fromEntries(priceMap);

      const nmNormalSku = skuMap["Near Mint|Normal"] ?? skuIds[0];
      const productMarketPrice =
        (nmNormalSku != null ? skuPrices[nmNormalSku] : null)
        ?? d.marketPrice
        ?? d.lowestPrice
        ?? null;

      return { productId: pid, variants, conditions, skuMap, skuPrices, productMarketPrice };
    } catch (err) {
      if (err?.name !== "AbortError") {
        console.warn("[fetchProductMarketPricing] failed for product", pid, err?.message);
      }
      return null;
    }
  })();

  const tracked = promise.then(res => {
    if (!res) _productPricingCache.delete(pid);
    return res;
  });
  _productPricingCache.set(pid, tracked);
  return tracked;
}

/**
 * Fetches per-SKU market prices from TCGplayer (chunked to 100 SKUs per POST).
 */
export async function tcgSkuMarketPrices(skuIds, { signal = null } = {}) {
  const prices = new Map();
  if (!skuIds?.length) return prices;
  const unique = [...new Set(skuIds.map(Number).filter(Boolean))];

  for (let i = 0; i < unique.length; i += 100) {
    if (signal?.aborted) break;
    const batch = unique.slice(i, i + 100);
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await fetchWithRetry(
        "https://mpgateway.tcgplayer.com/v1/pricepoints/marketprice/skus/search?mpfev=5762",
        {
          method:      "POST",
          credentials: "include",
          headers:     { "Content-Type": "application/json", Accept: "application/json" },
          body:        JSON.stringify({ skuIds: batch }),
        },
        { timeoutMs: 12_000, maxRetries: 1, signal }
      );
      if (!r.ok) continue;
      // eslint-disable-next-line no-await-in-loop
      const data = await r.json();
      for (const item of Array.isArray(data) ? data : []) {
        if (item.skuId != null && item.marketPrice != null) {
          prices.set(Number(item.skuId), Number(item.marketPrice));
        }
      }
    } catch { /* ignore / aborted */ }
  }
  return prices;
}

/**
 * Extract variant tags dynamically from parenthetical annotations in a TCGplayer
 * product name (e.g., "(Borderless)", "(Showcase)", "(Surge Foil)").
 */
export function tcgplayerVariantTags(productName) {
  const tags = [];
  const parens = [...String(productName || "").matchAll(/\(([^)]+)\)/g)].map(m => m[1].trim());
  for (const p of parens) {
    if (!p) continue;
    const pl = p.toLowerCase();
    if (/^\d/.test(p))                                                 continue;
    if (pl.includes("thick stock") || pl.includes("display commander")) continue;
    if (/^set of \d+$/i.test(p))                                       continue;
    tags.push(toPosFoilType(p));
  }
  return [...new Set(tags)];
}

/**
 * Searches TCGplayer's marketplace search API for cards scoped to a product line.
 */
export async function searchMpCatalog(
  query, productLineSlug = "", cardNum = "", cardName = "", limit = 24,
  setNameSlug = "", includeOutOfStock = false, sellerKey = "",
  startFrom = 0, setCodeFilter = "", { signal = null, cardsOnly = true, withMeta = false } = {}
) {
  const url = `${MP_SEARCH_BASE}/v1/search/request?q=${encodeURIComponent(query)}&isList=false&mpfev=5800`;

  const termFilter = {};
  if (Array.isArray(productLineSlug) && productLineSlug.length) {
    termFilter.productLineName = productLineSlug;
  } else if (typeof productLineSlug === "string" && productLineSlug.trim()) {
    termFilter.productLineName = [productLineSlug.trim()];
  }
  if (setCodeFilter) {
    termFilter.setCode = [setCodeFilter.toUpperCase()];
    if (cardsOnly) termFilter.productTypeName = ["Cards"];
  } else if (setNameSlug) {
    termFilter.setName = [setNameSlug];
    if (cardsOnly) termFilter.productTypeName = ["Cards"];
  }

  const listingTerm = { sellerStatus: "Live", channelId: 0 };
  if (sellerKey) listingTerm.sellerKey = [sellerKey];

  let data;
  let pageSize = 0;
  const emptyMeta = () => ({ items: [], totalResults: null, rawCount: 0, pageSize: 0, nextFrom: startFrom });
  try {
    const needsClientFilter = Boolean(cardNum.trim() || cardName.trim());
    pageSize = needsClientFilter ? 50 : Math.min(limit, 50);

    const r = await fetchWithRetry(
      url,
      {
        method:      "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Accept":       "application/json, text/plain, */*",
        },
        body: JSON.stringify({
          algorithm: "sales_dismax",
          from:      startFrom,
          size:      pageSize,
          filters: {
            term:  termFilter,
            range: {},
            match: {},
          },
          listingSearch: {
            context: { cart: { packages: {} } },
            filters: {
              term:    listingTerm,
              range:   includeOutOfStock ? {} : { quantity: { gte: 1 } },
              exclude: { channelExclusion: 0 },
            },
          },
          context: {
            cart:            { packages: {} },
            shippingCountry: "US",
          },
          settings: { useFuzzySearch: true, didYouMean: {} },
          sort: {},
        }),
      },
      { timeoutMs: 12_000, maxRetries: 1, signal, limiter: mpSearchLimiter }
    );
    if (!r.ok) {
      console.warn("[searchMpCatalog] HTTP", r.status, "for", url);
      return withMeta ? emptyMeta() : [];
    }
    data = await r.json();
  } catch (e) {
    if (e?.name !== "AbortError") {
      console.warn("[searchMpCatalog] fetch failed:", e.message);
    }
    return withMeta ? emptyMeta() : [];
  }

  const outerResults = Array.isArray(data?.results) ? data.results : [];
  const rawTotal     = outerResults[0]?.totalResults;
  const totalResults = (rawTotal != null && Number.isFinite(Number(rawTotal))) ? Number(rawTotal) : null;
  _cacheFromAggregations(data);

  const rawProds = outerResults[0]?.results ?? outerResults[0]?.products ?? [];
  const products = Array.isArray(rawProds) ? rawProds : [];

  for (const p of products) {
    const dName = p.setName || p.SetName;
    const uName = p.setUrlName || p.SetUrlName;
    if (dName && uName && !_mpSetSlugCache.has(dName)) {
      _mpSetSlugCache.set(dName, uName.toLowerCase().replace(/\s+/g, "-"));
    }
  }

  const extractNum = p => (
    p.customAttributes?.number ||
    p.collectorNumber          ||
    p.number                   ||
    p.Number                   ||
    // Only treat a trailing "(...)" as a collector number if it contains a digit
    // (never misparse text variants like "(Zoro)", "(Gold)", "(Luffy and Loki)")
    (p.productName || p.ProductName || "").match(/\(([^)]*\d[^)]*)\)\s*$/)?.[1] ||
    ""
  );

  let filtered = products;
  if (cardNum.trim()) {
    const rawNum = cardNum.trim();
    filtered = filtered.filter(p => numMatches(extractNum(p), rawNum));
  }

  if (cardName.trim()) {
    const nameQ = cardName.trim().toLowerCase();
    filtered = filtered.filter(p =>
      (p.productName || p.ProductName || "").toLowerCase().includes(nameQ)
    );
  }

  const sliced = filtered.slice(0, limit);

  const results = sliced.map(p => {
    const rawName     = p.productName || p.ProductName || "Unknown";
    const fullNum     = extractNum(p);
    const dash        = fullNum.lastIndexOf("-");
    const realSetCode = p.setCode ? p.setCode.toUpperCase()
                      : dash > 0  ? fullNum.slice(0, dash).toUpperCase()
                      : "";
    const setAbbr     = realSetCode || (p.setName || p.SetName || "").slice(0, 4).toUpperCase();
    const productName = cleanCatalogName(rawName, fullNum) || rawName;

    const pid    = p.productId || p.ProductId ? Math.round(Number(p.productId || p.ProductId)) : null;
    const imgUrl = p.imageUrl || p.image?.front || p.Image200 || p.Image75
      || (pid ? productImageUrl(pid) : placeholderSvgDataUri(setAbbr || "TCG"));

    const prodLineName = p.productLineName || p.ProductLineName || "";
    const prodLineSlug = p.productLineUrlName || p.ProductLineUrlName
      || (typeof productLineSlug === "string" ? productLineSlug : "");
    const categoryId   = Number(p.productLineId || p.categoryId || p.CategoryId || 0) || 0;

    return {
      name:               productName,
      rawProductName:     rawName,
      set:                setAbbr,
      setCode:            realSetCode,
      setName:            p.setName    || p.SetName    || "",
      productLine:        prodLineName,
      productLineUrlName: prodLineSlug,
      categoryId,
      num:                fullNum,
      tcgplayerId:        pid,
      baseSku:            0,
      marketPrice:        p.marketPrice || p.lowestSalePrice || p.lowestListingPrice ||
                          p.lowestPrice || p.price || 0,
      img:                imgUrl,
      colors:             normalizeTcgColors(p.customAttributes?.color),
      fromInventory:      false,
      variantTags:        tcgplayerVariantTags(rawName),
    };
  });

  if (results.length) {
    putCachedProducts(
      results
        .filter(r => r.tcgplayerId && r.setName && (r.rawProductName || r.name))
        .map(r => ({
          productLine: r.productLine || r.productLineUrlName || (typeof productLineSlug === "string" ? productLineSlug : ""),
          setName:     r.setName,
          cardName:    r.rawProductName || r.name,
          num:         r.num,
          productId:   r.tcgplayerId,
          setCode:     r.setCode,
        }))
    );
  }

  if (withMeta) {
    return {
      items: results,
      totalResults,
      rawCount: products.length,
      pageSize,
      nextFrom: startFrom + products.length,
    };
  }
  return results;
}
