/**
 * tcgApi.js — TCGplayer Seller Portal API adapter
 *
 * All endpoints captured via Chrome DevTools Protocol from a live
 * authenticated Seller Portal session. No public API key required.
 *
 * AUTH: Both APIs rely entirely on the browser's existing session
 * cookies. The extension page calls fetch() with credentials:'include'
 * and the cookies are forwarded automatically.
 *
 * ── PRICING API  (store.tcgplayer.com/admin/pricing) ──────────────
 * Uses cookie auth + X-Requested-With: XMLHttpRequest header.
 * Returns JSON for most calls; CSV text for the export.
 *
 * ── SCAN & IDENTIFY API  (ql-api.tcgplayer.com) ───────────────────
 * Uses cookie auth + Content-Type: application/json.
 * Images are uploaded via pre-signed S3 URLs returned by add-upload-items.
 */

const QL_BASE    = "https://ql-api.tcgplayer.com";
const STORE_BASE = "https://store.tcgplayer.com";

/* ── Low-level helpers ───────────────────────────────────────────── */

async function qlFetch(path, opts = {}) {
  const url = QL_BASE + (path.startsWith("/") ? path : "/" + path);
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  const r = await fetch(url, { credentials: "include", ...opts, headers });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error("SessionExpired"), { status: r.status });
  if (r.status === 204 || r.headers.get("content-length") === "0") return {};
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) {
    const msg = (typeof body === "object" && (body?.title || body?.message || body?.error))
      || (typeof body === "string" && body)
      || `ql-api ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status, body });
  }
  return body;
}

async function storeFetch(path, opts = {}) {
  const url = STORE_BASE + (path.startsWith("/") ? path : "/" + path);
  const headers = {
    "X-Requested-With": "XMLHttpRequest",
    ...(opts.headers || {})
  };
  const r = await fetch(url, { credentials: "include", ...opts, headers });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error("SessionExpired"), { status: r.status });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) {
    const msg = (typeof body === "object" && (body?.title || body?.message || body?.error))
      || (typeof body === "string" && body)
      || `store ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status, body });
  }
  return body;
}

/* ═══════════════════════════════════════════════════════════════════
   SCRYFALL  (api.scryfall.com) — MTG card identity lookup
   ═══════════════════════════════════════════════════════════════════ */

/**
 * Look up a single MTG card by Scryfall set code + collector number.
 * Returns the raw Scryfall card object on success, null on any error
 * (unknown set/number, network failure, rate-limit, …).
 *
 * Useful fields on the returned object:
 *   .name            — canonical card name (DFC: "Front // Back")
 *   .collector_number — exact collector number string (may contain letters)
 *   .set             — set code, lowercase ("2xm")
 *   .set_name        — full set name ("Double Masters 2022")
 *   .image_uris      — {small, normal, large, …}  (absent for DFCs — use card_faces)
 *   .card_faces      — [{name, image_uris}, …] for DFCs / MDFCs / Adventures
 *   .prices          — {usd, usd_foil, …} TCGplayer market price (may be null)
 *   .layout          — "normal" | "transform" | "modal_dfc" | "adventure" | …
 */
export async function scryfallCardLookup(setCode, collectorNumber) {
  if (!setCode || !collectorNumber) return null;
  const set = setCode.toLowerCase().trim();
  const num = collectorNumber.toString().trim();
  try {
    const r = await fetch(
      `https://api.scryfall.com/cards/${encodeURIComponent(set)}/${encodeURIComponent(num)}`,
      { headers: { Accept: "application/json" } }
    );
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/**
 * Looks up a Magic set by its Scryfall set code and returns the full set name,
 * e.g. scryfallSetLookup("tmp") → "Tempest".
 * Used when only a set code (no collector number) is supplied so the inventory
 * filter can match against the CSV's "Set Name" column — the abbreviation "TMP"
 * is not a substring of "Tempest", so the lookup is required.
 * Returns "" on any error or unknown code.
 */
export async function scryfallSetLookup(setCode) {
  if (!setCode) return "";
  try {
    const ctrl = new AbortController();
    const tid  = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(
      `https://api.scryfall.com/sets/${encodeURIComponent(setCode.toLowerCase().trim())}`,
      { headers: { Accept: "application/json" }, signal: ctrl.signal }
    );
    clearTimeout(tid);
    if (!r.ok) return "";
    const data = await r.json();
    return data.name ?? "";
  } catch {
    return "";
  }
}

/**
 * Extract the best available card-art image URL from a Scryfall card object.
 * Prefers the front face of DFCs.  Returns "" if no image is available.
 * The normal-size image (488 × 680 px) is used to match TCGplayer quality.
 */
/**
 * Search the Scryfall card catalog and return an array of card objects.
 *
 * Always requests unique=prints so every distinct printing is returned —
 * without this the API collapses all printings to a single result per Oracle
 * name, which means a search for !"Forest" yields only one Forest regardless
 * of how many sets it has appeared in, making set/collector-number matching
 * impossible.
 *
 * The first page (up to 175 results) is returned.  Pagination is not followed
 * because the caller only needs images for the ≤25 results already shown.
 *
 * Returns [] on any error (network failure, 404, rate-limit, …).
 *
 * @param {string} query  - Scryfall search syntax, e.g. '!"Lightning Bolt"'
 */
export async function scryfallSearch(query) {
  if (!query) return [];
  try {
    const url = new URL("https://api.scryfall.com/cards/search");
    url.searchParams.set("q",      query);
    url.searchParams.set("unique", "prints");   // every distinct printing, not one per name
    url.searchParams.set("order",  "released"); // newest first so stale images aren't picked
    const ctrl = new AbortController();
    const tid  = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(url.toString(), { headers: { Accept: "application/json" }, signal: ctrl.signal });
    clearTimeout(tid);
    if (!r.ok) return [];
    const data = await r.json();
    return data.data ?? [];
  } catch {
    return [];
  }
}

export function scryfallImageUrl(sfCard) {
  if (!sfCard) return "";
  if (sfCard.image_uris)                return sfCard.image_uris.normal ?? "";
  if (sfCard.card_faces?.[0]?.image_uris)
    return sfCard.card_faces[0].image_uris.normal ?? "";
  return "";
}

/* ═══════════════════════════════════════════════════════════════════
   SCAN & IDENTIFY  (ql-api.tcgplayer.com)
   ═══════════════════════════════════════════════════════════════════ */

/**
 * Returns the available TCG product lines.
 * [ {id, name, label}, … ]
 * MTG = id 1, YGO = 2, PKM = 3, ONE = 4, LOR = 5
 */
export async function getProductLines() {
  return qlFetch("/catalog/product-lines");
}

/**
 * Returns the option types and their allowed values for a product line.
 * GET /catalog/product-line-variants/{productLineId}
 * Returns: { options: [{id, title, values: [{id, description, rank}]}] }
 *
 * Example for MTG (productLineId=1):
 *   Condition (optionId 1):  Near Mint=1, LP=2, MP=3, HP=4, Damaged=5
 *   Language  (optionId 4):  English=16
 *   Printing  (optionId 7):  Normal=19, Foil=20, Nontraditional Foil=60
 */
export async function getProductLineVariants(productLineId) {
  return qlFetch(`/catalog/product-line-variants/${productLineId}`);
}

/**
 * Returns all condition/printing SKUs for a TCGplayer product.
 * GET /catalog/products/{productId}/skus
 * Returns: { results: [{ skuId, productId, conditionId, printingId, languageId }, …] }
 *
 * conditionId uses the same optionValueIds as product-line-variants (MTG):
 *   Near Mint=1, LP=2, MP=3, HP=4, Damaged=5
 * printingId uses the same optionValueIds as product-line-variants (MTG):
 *   Normal=19, Foil=20, Nontraditional Foil=60
 */
export async function getProductSkus(productId) {
  return qlFetch(`/catalog/products/${productId}/skus`);
}

/**
 * Searches the seller's own inventory via the Pricing Manager backend.
 * Used for manual card lookup in non-MTG product lines (e.g. ONE = id 4).
 *
 * POST store.tcgplayer.com/admin/pricing/productsearch
 *   model[ProductName]     = cardName
 *   model[SetName]         = setCode   (set abbreviation or name)
 *   model[CardNumber]      = cardNum
 *   model[ProductLineName] = productLineName  ("One Piece Card Game", etc.)
 *   type                   = "Pricing"
 *
 * Returns a normalised array of card result objects compatible with the
 * shape returned by searchScryfall() in pos.js.
 */

/**
 * Fetches NM English market prices for up to 100 TCGplayer product IDs at once.
 * Returns a Map<productId, marketPrice>.
 *
 * Strategy:
 *   1. GET /v2/product/{id}/details to find the NM English SKU ID.
 *   2. POST /v1/pricepoints/marketprice/skus/search with those SKU IDs to get the
 *      real market price — this is the same value shown on the product page.
 *
 * The details endpoint's own marketPrice field is a weighted average that can
 * differ from the SKU-level price shown on the listing page.
 */
/**
 * Fetches NM English market prices AND available printing variants for product IDs.
 * Returns a Map<productId, { marketPrice, variants: string[] }>.
 *
 * Strategy:
 *   1. GET /v2/product/{id}/details → find NM English SKU IDs + available variants.
 *   2. POST /v1/pricepoints/marketprice/skus/search with NM SKU IDs → real market price.
 */
export async function tcgMarketPriceLookup(productIds) {
  const result = new Map();   // productId → { marketPrice, variants }
  if (!productIds?.length) return result;

  const skuToProduct = new Map();   // nmSkuId → productId
  const productVariants = new Map(); // productId → Set<variant string>
  const chunks = [];
  for (let i = 0; i < productIds.length; i += 20) chunks.push(productIds.slice(i, i + 20));

  await Promise.all(chunks.map(async chunk => {
    await Promise.all(chunk.map(async id => {
      try {
        // mp-search-api is a public endpoint — no auth cookies needed.
        // Sending credentials here causes 500 for products flagged "duplicate:true"
        // because the authenticated code path tries to resolve the canonical entry
        // and throws internally.  The mpgateway price-lookup (below) still needs auth.
        const r = await fetch(
          `https://mp-search-api.tcgplayer.com/v2/product/${id}/details?mpfev=5762`,
          { headers: { Accept: "application/json" } }
        );
        if (!r.ok) return;
        const d = await r.json();
        const skus = d.skus || [];
        // Collect all unique English variant names (e.g. "Normal", "Foil", "Etched")
        const variants = [...new Set(
          skus.filter(s => s.language === "English").map(s => s.variant).filter(Boolean)
        )];
        productVariants.set(Number(id), variants);
        // Build a condition+variant → skuId map for English SKUs
        const skuMap = {};
        for (const s of skus.filter(s => s.language === "English" && s.sku)) {
          skuMap[`${s.condition}|${s.variant}`] = Number(s.sku);
        }
        productVariants.set(Number(id), { variants, skuMap });
        // Pick the NM English Normal SKU for price lookup
        const nmEn = skus.find(s => s.condition === "Near Mint" && s.language === "English" && s.variant === "Normal")
                  ?? skus.find(s => s.condition === "Near Mint" && s.language === "English");
        if (nmEn?.sku) skuToProduct.set(Number(nmEn.sku), Number(id));
      } catch { /* ignore */ }
    }));
  }));

  // Fetch market prices for the NM SKUs
  const skuPrices = skuToProduct.size ? await tcgSkuMarketPrices([...skuToProduct.keys()]) : new Map();

  // Assemble results
  for (const id of productIds) {
    const pid = Number(id);
    const { variants = [], skuMap = {} } = productVariants.get(pid) ?? {};
    let marketPrice = null;
    for (const [skuId, pid2] of skuToProduct) {
      if (pid2 === pid) { marketPrice = skuPrices.get(skuId) ?? null; break; }
    }
    result.set(pid, { marketPrice, variants, skuMap });
  }

  return result;
}

/**
 * Fetches per-SKU market prices from TCGplayer.
 * skuIds: array of numeric SKU IDs.
 * Returns a Map<skuId, marketPrice>.
 */
export async function tcgSkuMarketPrices(skuIds) {
  const prices = new Map();
  if (!skuIds?.length) return prices;
  try {
    const r = await fetch(
      "https://mpgateway.tcgplayer.com/v1/pricepoints/marketprice/skus/search?mpfev=5762",
      {
        method:      "POST",
        credentials: "include",
        headers:     { "Content-Type": "application/json", Accept: "application/json" },
        body:        JSON.stringify({ skuIds }),
      }
    );
    if (!r.ok) return prices;
    const data = await r.json();
    for (const item of Array.isArray(data) ? data : []) {
      if (item.skuId != null && item.marketPrice != null)
        prices.set(Number(item.skuId), item.marketPrice);
    }
  } catch { /* ignore */ }
  return prices;
}

/**
 * Searches the TCGplayer catalog via the seller portal's catalog search endpoint.
 * Used for manual card lookup in non-MTG product lines (e.g. ONE = categoryId 68).
 *
 * POST /admin/product/searchcatalog
 *   { SearchOptions: { SearchValue, CategoryId, OnlyMyInventory, ... } }
 *
 * SearchValue matches product names (not card-number facets).
 * ONE product names include the bare number in parens: "Shiki (047)",
 * so searching "047" works; the full "OP17-047" does not.
 */
export async function searchSellerInventory(cardName, cardNum = "",
                                            categoryId = 68, limit = 25,
                                            includeNumInQuery = false,
                                            searchValueOverride = "") {
  // Normalise the card number for the catalog search query:
  //   • "OP17-047" (One Piece dash format) → "047" (part after last dash)
  //   • "71/99"    (Pokémon set notation)  → "71"  (part before the slash)
  // The full rawNum is kept for filtering after results come back.
  const rawNum  = cardNum.trim();
  const bareNum = rawNum.includes("-")
    ? rawNum.split("-").slice(1).join("-")   // OP17-047 → 047
    : rawNum.includes("/")
      ? rawNum.split("/")[0]                 // 71/99    → 71
      : rawNum;

  // SearchValue = number token + card name, space-separated, both optional.
  // For dash-format numbers (e.g. "OP15-092") we include the full raw number
  // rather than just the bare part ("092"), because TCGplayer product names
  // embed the full number as a suffix ("Monkey D. Luffy - OP15-092") and the
  // catalog full-text search will scope the results to that specific set.
  // Using only "092" would return any card numbered 092 across all OP sets and
  // the first 25 results might not include the target.
  //
  // For plain numeric numbers, strip leading zeros before using as the search
  // token so "005" and "5" both produce SearchValue "5 Forest" rather than
  // "005 Forest".  TCGplayer's full-text search treats them as different strings
  // and "005 Forest" can match a different set's product ("Forest (0005)").
  //
  // IMPORTANT: When a card name is also provided, do NOT include a plain numeric
  // token in the search string.  TCGplayer's catalog endpoint does full-text
  // search on product names; a card named "Syndicate Enforcer" has no "80" in
  // its name, so "80 Syndicate Enforcer" returns zero results.  Number-based
  // filtering is done client-side after results come back, so including the
  // number here with a name is actively harmful.  Dash-format numbers (e.g.
  // "OP17-047") remain because they ARE embedded in product names.
  const stripLeadingZeros = s => s.replace(/^0+(\d)/, "$1");
  const numToken    = rawNum.includes("-") ? rawNum : stripLeadingZeros(bareNum);
  // Decide what to put in TCGplayer's SearchValue for the number part:
  //   • Dash-format (e.g. "OP17-047"): always include the full rawNum — it appears
  //     verbatim as a suffix in TCGplayer product names ("Luffy - OP17-047").
  //   • includeNumInQuery=true: include rawNum verbatim, preserving any leading
  //     zeros.  Callers set this for a parallel "padded number + name" query that
  //     finds MTG basic-land products whose name embeds the collector number
  //     ("Plains (0251)").  "0251 plains" finds the card where "plains" alone
  //     returns 25+ alphabetical results none of which are #251.
  //   • Name provided, no override: omit the number.  TCGplayer searches product
  //     names; "80" is not in "Syndicate Enforcer" so including it kills results.
  //   • No name: include numToken (leading zeros stripped) as the only search term.
  const numForSearch = rawNum.includes("-") ? rawNum
                     : includeNumInQuery    ? rawNum   // preserve zero-padding for embedded numbers
                     : cardName.trim()      ? ""       // name-only; number filtered client-side
                     :                        numToken;
  // searchValueOverride lets callers bypass the computed SearchValue entirely —
  // used for Case E (token set browse) where the product names are compound
  // ("Ape // Officer (0008) Double-Sided Token") and a plain substring filter
  // on cardName would reject valid results.
  const searchValue = searchValueOverride || [numForSearch, cardName.trim()].filter(Boolean).join(" ");

  const data = await storeFetch("/admin/product/searchcatalog", {
    method:  "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({
      SearchOptions: {
        SearchValue:     searchValue,
        OnlyMyInventory: false,
        ListingType:     "AllListings",
        SortColumn:      "GameName",
        SortDirection:   "ASC",
        PageIndex:       1,
        ItemsPerPage:    String(limit),
        CategoryId:      String(categoryId),
        SetNameId:       "0",
        Rarity:          "0",
        IsSealed:        ""
      }
    })
  });

  let products = data?.products ?? data?.Products ??
                 data?.results  ?? (Array.isArray(data) ? data : []);

  // Filter to the supplied card number when present.
  // We accept three forms so that Pokémon "71/99" queries work regardless of
  // whether TCGplayer stores the number as "71/99" or bare "71":
  //   1. exact match of rawNum  ("71/99" == "71/99", or "OP17-047" == "OP17-047")
  //   2. exact match of bareNum ("71" matches a product whose Number is "71")
  //   3. the product's own base (before "/") matches bareNum ("71/99" matches query "71")
  if (rawNum) {
    const rawUpper  = rawNum.toUpperCase();
    const bareUpper = bareNum.toUpperCase();
    // Strip leading zeros for comparison so "284" matches "0284" and vice-versa.
    // TCGplayer product names embed zero-padded numbers ("Island (0284)") but the
    // Number field on the returned product may be non-padded ("284") or vice-versa.
    const normN = s => s.replace(/^0+/, "") || "0";
    // When the query already contains a "/" (e.g. "134/182"), the user is specifying
    // the full set-size notation and wants only that exact number.  Skip the
    // base-only match that would otherwise also return "134/165", "134/191", etc.
    const queryHasSlash = rawNum.includes("/");
    products = products.filter(p => {
      const pNum  = (p.Number || p.number || "").toUpperCase();
      const pBase = pNum.includes("/") ? pNum.split("/")[0] : pNum;
      return pNum === rawUpper
          || normN(pNum)  === normN(rawUpper)
          || normN(pNum)  === normN(bareUpper)
          || (!queryHasSlash && normN(pBase) === normN(bareUpper));
    });
  }

  // Filter to the supplied card name when present, using substring matching so that
  // partial names work (e.g. "syndicate" matches "Syndicate Enforcer").
  // TCGplayer's server-side full-text search handles most name matching, but client-side
  // substring filtering ensures:
  //   • partial names (prefixes, mid-word fragments) always narrow results correctly;
  //   • no false positives slip through when TCGplayer's search is too broad.
  // The check runs against the raw ProductName before it is stripped of number suffixes.
  if (cardName.trim()) {
    const nameQ = cardName.trim().toLowerCase();
    products = products.filter(p =>
      (p.ProductName || p.productName || "").toLowerCase().includes(nameQ)
    );
  }

  const sliced = products.slice(0, limit);

  // Map products to result objects (market price initially from catalog response).
  const toResult = (p, marketPrice) => {
    const fullNum = p.Number || p.number || "";
    const dash    = fullNum.lastIndexOf("-");
    const setAbbr = dash > 0
      ? fullNum.slice(0, dash).toUpperCase()
      : (p.SetName || "").slice(0, 4).toUpperCase();
    let productName = p.ProductName || "Unknown";
    if (fullNum && productName.endsWith(` - ${fullNum}`)) {
      productName = productName.slice(0, productName.length - fullNum.length - 3).trim();
    }
    return {
      name:        productName,
      set:         setAbbr,
      setName:     p.SetName      || "",
      num:         fullNum,
      tcgplayerId: p.ProductId    || null,
      baseSku:     0,
      marketPrice,
      img:         p.Image200 || p.Image75 || p.Image400 ||
                   `https://placehold.co/96x134/1c212e/94a3b8?text=${encodeURIComponent(setAbbr || "PKM")}`,
      variantTags: tcgplayerVariantTags(productName),
    };
  };

  // Initial pass with catalog prices (usually 0 for unlisted cards).
  const results = sliced.map(p => toResult(p, +(p.Price || p.MarketPrice || 0)));

  // For any products where the catalog returned no price, fetch real market prices
  // and available variants from the marketplace details + pricepoints APIs.
  const missingIds = results
    .filter(r => !r.marketPrice && r.tcgplayerId)
    .map(r => r.tcgplayerId);

  if (missingIds.length) {
    const lookup = await tcgMarketPriceLookup(missingIds);
    for (const r of results) {
      if (r.tcgplayerId) {
        const info = lookup.get(Number(r.tcgplayerId));
        if (info) {
          if (!r.marketPrice && info.marketPrice != null) r.marketPrice = info.marketPrice;
          if (info.variants?.length) r.availableVariants = info.variants;
          if (info.skuMap && Object.keys(info.skuMap).length) r.skuMap = info.skuMap;
        }
      }
    }
  }

  return results;
}

/**
 * Extract variant tags from a TCGplayer product name.
 * Names encode variants as parenthesised suffixes, e.g.:
 *   "Sauron, the Dark Lord (Borderless) (Surge Foil)"
 *   "Relic of Sauron (Extended Art)"
 *   "Forest (Showcase Scrolls)"
 */
export function tcgplayerVariantTags(productName) {
  const tags = [];
  // Extract all (...) groups
  const parens = [...productName.matchAll(/\(([^)]+)\)/g)].map(m => m[1].trim());
  for (const p of parens) {
    const pl = p.toLowerCase();
    if (pl.includes("surge foil"))     tags.push("Surge Foil");
    else if (pl.includes("etched"))    tags.push("Etched Foil");
    else if (pl.includes("foil"))      tags.push("Foil");
    else if (pl.includes("extended art"))   tags.push("Extended Art");
    else if (pl.includes("showcase"))       tags.push("Showcase");
    else if (pl.includes("borderless"))     tags.push("Borderless");
    else if (pl.includes("alternate art"))  tags.push("Alternate Art");
    else if (pl.includes("serial"))         tags.push("Serialized");
    else if (pl.includes("thick stock") || pl.includes("display commander")) { /* skip non-visual */ }
    else if (pl.includes("gold-stamped"))   tags.push("Gold-Stamped");
    else if (pl.includes("prerelease"))     tags.push("Prerelease");
    else if (pl.includes("promo"))          tags.push("Promo");
    // ignore number-only parens like (46) or (074/165)
    else if (!/^\d/.test(p))                tags.push(p);  // unknown variant — show as-is
  }
  return tags;
}

/**
 * Builds the `options` array required by createScanBatch from the
 * result of getProductLineVariants, picking the first value of each
 * option type (Near Mint, English, Normal for MTG).
 *
 * Override specific values by passing a map of title→valueName:
 *   buildBatchOptions(variants, { Condition: "Lightly Played", Printing: "Foil" })
 */
export function buildBatchOptions(variants, overrides = {}) {
  const opts = [];
  for (const opt of (variants?.options ?? [])) {
    const title = opt.title;
    const wantName = overrides[title];
    const val = wantName
      ? opt.values.find(v => v.description === wantName) ?? opt.values[0]
      : opt.values[0];
    if (val) opts.push({ optionId: opt.id, optionValueId: val.id });
  }
  return opts;
}

/**
 * Hardcoded MTG fallback options (Near Mint / English / Normal).
 * Used when getProductLineVariants cannot be called (e.g. offline).
 */
export const MTG_DEFAULT_OPTIONS = [
  { optionId: 1, optionValueId: 1  },   // Condition: Near Mint
  { optionId: 4, optionValueId: 16 },   // Language:  English
  { optionId: 7, optionValueId: 19 }    // Printing:  Normal
];

/**
 * Creates a new scan batch.
 * POST /batch
 * Body: { productLineId, options, name? }
 *   options = [{optionId, optionValueId}, …]  (condition + printing selections)
 * Returns: { id, externalId }
 */
export async function createScanBatch({ productLineId = 1, options = [], name = "POS Batch" } = {}) {
  return qlFetch("/batch", {
    method: "POST",
    body: JSON.stringify({ productLineId, options, ...(name ? { name } : {}) })
  });
}

/**
 * Requests pre-signed S3 upload URLs for a list of image files.
 * POST /batch/{batchId}/add-upload-items
 * Body: { fileDescriptors: [{name, key, contentLength, source}], options? }
 * Returns: { uploadUrls: [{uploadId, url, key, sequenceId}] }
 *
 * IMPORTANT: options must be the same array passed to createScanBatch.
 * The server validates them again here and returns 0 results without them.
 *
 * source: "Import" for web file uploads (webcam canvas JPEGs count as imports).
 * "LiveCapture" is the enum value used ONLY by the Roca hardware scanner device.
 */
export async function getUploadUrls(batchId, files, options = []) {
  const fileDescriptors = files.map((f, i) => ({
    filename:      f.name || `scan-${i + 1}.jpg`,
    key:           String(i),
    contentLength: f.size,
    source:        "LiveCapture"   // auto-stages items so matched-items search returns them
  }));
  const body = { fileDescriptors };
  if (options.length) body.options = options;
  return qlFetch(`/batch/${batchId}/add-upload-items`, {
    method: "POST",
    body:   JSON.stringify(body)
  });
}

/**
 * Uploads one image file to its pre-signed S3 URL (no credentials needed).
 */
export async function uploadFileToS3(presignedUrl, file) {
  const r = await fetch(presignedUrl, {
    method:  "PUT",
    body:    file,
    headers: { "Content-Type": file.type || "image/jpeg" }
  });
  if (!r.ok) throw new Error(`S3 upload failed ${r.status}: ${presignedUrl}`);
}

/**
 * Polls Roca Vision processing status for a batch.
 * GET /batch/{batchId}/status
 * Returns: { identifiedCount, unidentifiedCount, totalBatchImportItems,
 *            statusCounts, errorCode }
 */
export async function getBatchStatus(batchId) {
  return qlFetch(`/batch/${batchId}/status`);
}

/**
 * Fetches matched (identified) items in a batch.
 * POST search/batch/{batchId}/matched-items
 * Returns: { results: [{skus, productCatalogId, activeSku, …}], paging }
 *
 * Each activeSku has: { productCatalogId, marketPrice, condition, printing, … }
 */
export async function getMatchedBatchItems(batchId, {
  page = 1, pageSize = 50, q = "", filters = [],
  sortColumn = "", sortDirection = ""
} = {}) {
  return qlFetch(`search/batch/${batchId}/matched-items`, {
    method: "POST",
    body:   JSON.stringify({ page, pageSize, q, filters, sortColumn, sortDirection })
  });
}

/**
 * Returns unidentified items in a batch.
 * POST /search/batch/{batchId}/unidentified-items
 */
export async function getUnidentifiedBatchItems(batchId, opts = {}) {
  return qlFetch(`/search/batch/${batchId}/unidentified-items`, {
    method: "POST",
    body:   JSON.stringify({ page: 1, pageSize: 50, ...opts })
  });
}

/**
 * Permanently deletes a scan batch from Manage Scans.
 * DELETE /batch/{batchId}
 */
export async function deleteScanBatch(batchId) {
  return qlFetch(`/batch/${batchId}`, { method: "DELETE" });
}

/**
 * Lists existing scan batches (Manage Scans view).
 * POST /search/batch/summaries
 */
export async function listScanBatches({ pageIndex = 0, pageSize = 25 } = {}) {
  return qlFetch("/search/batch/summaries", {
    method: "POST",
    body:   JSON.stringify({ pageIndex, pageSize, sortBy: "createdAt", isAscending: false })
  });
}

/* ═══════════════════════════════════════════════════════════════════
   PRICING IMPORT  (store.tcgplayer.com/admin/pricing)
   ═══════════════════════════════════════════════════════════════════ */

/**
 * Downloads the seller's full Live Inventory as CSV text.
 * Columns: TCGplayer Id, Product Line, Set Name, Product Name,
 *          Title, Number, Rarity, Condition, TCG Market Price,
 *          TCG Direct Low, Low Price With Shipping, TCG Low Price,
 *          Total Quantity, Add to Quantity, TCG Marketplace Price
 *
 * GET /Admin/Pricing/DownloadMyExportCSV?type=Pricing
 */
export async function downloadLiveExportCSV() {
  const url = `${STORE_BASE}/Admin/Pricing/DownloadMyExportCSV?type=Pricing`;
  const r = await fetch(url, { credentials: "include" });
  if (!r.ok) throw new Error(`Export failed: ${r.status}`);
  return r.text();
}

/**
 * Splits one CSV row into fields, handling double-quoted fields correctly.
 * "field with, comma","quotes ""inside"""  →  ["field with, comma", 'quotes "inside"']
 */
function splitCsvRow(line) {
  const out = []; let field = ""; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { field += '"'; i++; }
      else inQ = !inQ;
    } else if (c === "," && !inQ) { out.push(field); field = ""; }
    else field += c;
  }
  out.push(field);
  return out;
}

/**
 * Known printing suffixes that TCGplayer appends to the Condition column value,
 * most-specific first (Reverse Holofoil before Holofoil, etc.).
 * Each entry: [ suffixInCSV, ourFoilTypeName ]
 */
const CONDITION_PRINTING_SUFFIXES = [
  ["Reverse Holofoil",    "Reverse Holofoil"],
  ["Holofoil",            "Holofoil"],
  ["Alternate Art",       "Alternate Art"],
  ["Jolly Roger Foil",    "Jolly Roger Foil"],
  ["Nontraditional Foil", "Surge Foil"],
  ["Etched Foil",         "Etched Foil"],
  ["Foil",                "Foil"],
];

/**
 * Riftbound uses standalone rarity-tier condition strings in the CSV
 * ("Epic", "Showcase", "Rare") with no base condition prefix.
 * We treat these as a foilType with condition "Near Mint" so that
 * the inventory key and the POS dropdown resolve to the same value.
 */
const STANDALONE_PRINTING_CONDITIONS = new Set(["Epic", "Showcase", "Rare"]);

/**
 * Splits a combined TCGplayer Condition column value like "Near Mint Holofoil"
 * into { condition: "Near Mint", foilType: "Holofoil" }.
 *
 * TCGplayer's standard export does NOT have a separate Printing column —
 * the printing is appended to the condition string with a space.
 */
function splitConditionPrinting(raw) {
  // Riftbound standalone rarity conditions have no base-condition prefix.
  if (STANDALONE_PRINTING_CONDITIONS.has(raw)) {
    return { condition: "Near Mint", foilType: raw };
  }
  for (const [suffix, foilType] of CONDITION_PRINTING_SUFFIXES) {
    if (raw.endsWith(" " + suffix)) {
      return { condition: raw.slice(0, raw.length - suffix.length - 1).trim(), foilType };
    }
  }
  return { condition: raw, foilType: "Normal" };
}

/**
 * Parses the Live Export CSV downloaded from
 * GET /Admin/Pricing/DownloadMyExportCSV?type=Pricing
 *
 * Returns a Map with two kinds of keys:
 *
 *   Numeric SKU key (string)   "3084039"          → { qty, price }
 *     Used by scan-pipeline items whose baseSku === productConditionId.
 *
 *   Secondary name key (string) "Golem EX|46/83|Near Mint|Holofoil" → { qty, price, skuId }
 *     Used by catalog-search items (baseSku === 0) that only know card name + number.
 *     Key format: "{cardName}|{number}|{condition}|{foilType}"
 *
 *   TCGplayer's standard CSV layout (columns located by header name):
 *     TCGplayer Id, Product Line, Set Name, Product Name, Title, Number, Rarity,
 *     Condition,  ← combined "Near Mint Holofoil" — no separate Printing column
 *     Add to Quantity, TCG Direct Low, TCG Low, TCG Mid, TCG Market,
 *     TCG Direct Market, TCG Marketplace Price, Photo URL
 *
 * The file header varies, so columns are located by name rather than position.
 */
export function parseLiveExportCSV(csvText) {
  const lines = csvText.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length < 2) return new Map();

  const headers    = splitCsvRow(lines[0]).map(h => h.trim());


  const iId        = headers.indexOf("TCGplayer Id");
  // Quantity column name varies by export type:
  //   "Total Quantity"  – Live Export / Pricing export
  //   "Add to Quantity" – Mass Entry export  (the delta column; stock is in "TCG Market")
  //   "My Quantity"     – some older export variants
  const iQty = (() => {
    for (const name of ["Total Quantity", "My Quantity"]) {
      const i = headers.indexOf(name);
      if (i >= 0) return i;
    }
    return -1;
  })();
  // If none of the dedicated quantity columns exist, fall back to "TCG Market" which
  // in the standard Mass Entry export holds the current in-stock count.
  const iQtyFallback = iQty < 0 ? headers.indexOf("TCG Market") : -1;
  const iPrice       = headers.indexOf("TCG Marketplace Price");
  const iSetName     = headers.indexOf("Set Name");
  const iProduct     = headers.indexOf("Product Name");
  const iNumber      = headers.indexOf("Number");
  const iCondition   = headers.indexOf("Condition");   // "Near Mint Holofoil" combined
  const iProductLine = headers.indexOf("Product Line");

  if (iId === -1) {
    console.warn("[POS] Live Export CSV header not recognised:", headers.slice(0, 5));
    return new Map();
  }

  const map = new Map();
  // Search indexes built in the same parse pass — used by searchInventoryMap.
  //   nameIndex: lowercase card name → entry[]   (substring name search)
  //   numIndex:  normalised number   → entry[]   (number lookup; each entry
  //              is indexed under both its full normalised number AND the base
  //              before the first "/" so "46" finds "46/83" entries directly)
  const nameIndex = new Map();
  const numIndex  = new Map();
  const _normN    = s => s.replace(/^0+(\d)/, "$1");
  const _pushIdx  = (idx, key, val) => {
    const a = idx.get(key);
    if (a) a.push(val); else idx.set(key, [val]);
  };

  for (let n = 1; n < lines.length; n++) {
    const cols = splitCsvRow(lines[n]);
    const id = (cols[iId] ?? "").trim();
    if (!id) continue;
    const qty   = iQty >= 0
      ? (parseInt(cols[iQty], 10) || 0)
      : iQtyFallback >= 0
        ? (parseInt(cols[iQtyFallback], 10) || 0)
        : 0;
    const price = iPrice >= 0 ? (parseFloat(cols[iPrice]) || 0)   : 0;

    // Primary key: numeric SKU string (for scan-pipeline items)
    map.set(id, { qty, price });

    // Secondary key: "cardName|number|condition|foilType" (for catalog-search items)
    if (iProduct >= 0 && iNumber >= 0 && iCondition >= 0) {
      const productName  = (cols[iProduct]   ?? "").trim();
      const setName      = iSetName >= 0 ? (cols[iSetName] ?? "").trim() : "";
      const number       = (cols[iNumber]    ?? "").trim();
      const conditionRaw = (cols[iCondition] ?? "").trim();

      if (productName && number && conditionRaw) {
        // The Condition column combines condition + printing, e.g. "Near Mint Holofoil"
        const { condition, foilType } = splitConditionPrinting(conditionRaw);

        // ── Card name extraction ───────────────────────────────────
        // The Product Name column contains just the bare name ("Golem EX"),
        // not "Golem EX (46/83)" — so no stripping is needed.  But handle the
        // case where it does include a parenthesised number, just in case.
        let parenIdx = productName.indexOf(` (${number})`);
        if (parenIdx < 0 && !number.includes("/")) {
          parenIdx = productName.indexOf(` (${number}/`);
        }
        const cardName = (parenIdx > 0 ? productName.slice(0, parenIdx) : productName).trim();

        const productLine = iProductLine >= 0 ? (cols[iProductLine] ?? "").trim() : "";

        // Keys are stored lowercase so lookups are case-insensitive.
        // Store original-case metadata so searchInventoryMap can reconstruct card objects.
        const secKey = `${cardName}|${number}|${condition}|${foilType}`.toLowerCase();
        const entry  = { qty, price, skuId: parseInt(id, 10), cardName, number, condition, foilType, setName, productLine };
        map.set(secKey, entry);

        // ── Populate search indexes ────────────────────────────────
        _pushIdx(nameIndex, cardName.toLowerCase(), entry);
        const nNum = _normN(number.toLowerCase());
        _pushIdx(numIndex, nNum, entry);
        // Also index under the base number (before "/") so a query for
        // "46" hits entries stored as "46/83", "46/165", etc.
        if (number.includes("/")) {
          const nBase = _normN(number.split("/")[0].toLowerCase());
          if (nBase !== nNum) _pushIdx(numIndex, nBase, entry);
        }
      }
    }
  }
  // Attach indexes so searchInventoryMap can use them without a full scan.
  map.nameIndex = nameIndex;
  map.numIndex  = numIndex;
  return map;
}

/**
 * Scans the inventory map for entries whose number or name match the query,
 * returning synthetic card objects suitable for the search-results tray.
 *
 * Matching rules:
 *   - cardNum:  matches if the inventory number equals numQ, starts with "numQ/",
 *               or the part before "/" equals numQ.
 *   - cardName: case-insensitive substring match — "beast" matches "Beast Token".
 *               Use setCode to narrow results when the name is broad.
 *   - setCode:  when provided, only entries whose setName contains the code
 *               (case-insensitive) are returned.
 *   - A result must satisfy ALL supplied criteria (AND, not OR).
 *
 * @param {Map}    invMap   - the map returned by parseLiveExportCSV
 * @param {string} cardNum  - raw card number typed by the user, e.g. "46/83"
 * @param {string} cardName - card name typed by the user (may be empty)
 * @param {string} setCode  - optional set abbreviation, e.g. "IKO"
 * @returns {Array} unique product objects (one per product/number)
 */
export function searchInventoryMap(invMap, cardNum = "", cardName = "", setCode = "", isToken = false, productLineName = "") {
  const numQ  = cardNum.trim().toLowerCase();
  const nameQ = cardName.trim().toLowerCase();
  const setQ  = setCode.trim().toLowerCase();
  const plQ   = productLineName.trim().toLowerCase();
  if (!numQ && !nameQ) return [];

  // Strip leading zeros once — constant for the life of this call.
  const normN = s => s.replace(/^0+(\d)/, "$1");
  const nQ    = numQ ? normN(numQ) : "";

  // ── Gather candidates using the best available index ────────────────────
  // Indexes are attached by parseLiveExportCSV.  When absent (e.g. a bare Map
  // passed in a test) we fall back to a full scan of secondary keys.
  const nameIndex = invMap.nameIndex;
  const numIndex  = invMap.numIndex;

  let candidates;
  if (nameIndex && nameQ) {
    // Iterate unique names (far fewer than total rows) for substring match;
    // pull all entries for each matching name into a single flat list.
    candidates = [];
    for (const [n, entries] of nameIndex) {
      if (n.includes(nameQ)) candidates.push(...entries);
    }
  } else if (numIndex && nQ) {
    // numIndex stores entries under both their full normalised number and the
    // base before "/" — a direct O(1) get covers every match variant at once.
    candidates = numIndex.get(nQ) ?? [];
  } else {
    // Fallback: full scan, skipping primary (non-compound) keys.
    candidates = [];
    for (const [key, val] of invMap) {
      if (!/\|/.test(key) || key.split("|").length < 4) continue;
      candidates.push(val);
    }
  }

  // ── Apply remaining filters and deduplicate ──────────────────────────────
  // Collect unique in-stock entries keyed by "name|number|foilType" so that
  // different printings of the same card (nonfoil vs surge foil) each get their
  // own result row.  Condition is NOT part of the key — the user picks it from
  // the dropdown, so we show the highest-qty entry for each name+num+foilType.
  const seen = new Map();   // "name|num|foilType" → best matching inv entry
  for (const val of candidates) {
    if (val.qty <= 0) continue;   // skip out-of-stock entries early

    // Product-line filter — entries from older exports without that column are
    // not filtered out (empty productLine is treated as "matches everything").
    if (plQ && val.productLine && val.productLine.toLowerCase() !== plQ) continue;

    // Number filter — always applied so the name-index path is narrowed and the
    // num-index path (already pre-filtered) is cheaply confirmed.
    if (nQ) {
      const vNum  = normN(val.number.toLowerCase());
      const vBase = val.number.includes("/") ? normN(val.number.split("/")[0].toLowerCase()) : vNum;
      if (vNum !== nQ && vBase !== nQ) continue;
    }

    // Name filter — applied to num-index candidates that haven't been name-filtered yet.
    if (nameQ && !val.cardName.toLowerCase().includes(nameQ)) continue;

    // Token mode: only entries whose product name contains "token".
    if (isToken && !val.cardName.toLowerCase().includes("token")) continue;

    if (setQ && !(val.setName || "").toLowerCase().includes(setQ)) continue;

    const productKey = `${val.cardName}|${val.number}|${val.foilType}`.toLowerCase();
    if (!seen.has(productKey) || val.qty > seen.get(productKey).qty) {
      seen.set(productKey, val);
    }
  }

  return [...seen.values()]
    .map(val => ({
      name:          val.cardName,
      num:           val.number,
      set:           val.number.includes("-")
                       ? val.number.slice(0, val.number.lastIndexOf("-")).toUpperCase()
                       : val.number.split("/")[0],
      setName:       val.setName || "",
      tcgplayerId:   null,
      baseSku:       0,
      marketPrice:   val.price || 1.00,
      img:           `https://placehold.co/96x134/1c212e/94a3b8?text=${encodeURIComponent(val.cardName.slice(0,6))}`,
      fromInventory: true,
      // foilType from inventory (e.g. "Holofoil", "Foil") is itself a variant tag
      variantTags:   val.foilType && val.foilType !== "Normal" ? [val.foilType] : [],
    }));
}

/**
 * Builds a negative-quantity deduction CSV from a cart.
 * Aggregates duplicate SKUs into one row (TCGplayer rejects duplicates).
 * Floors resulting qty at 0 (never negative total).
 *
 * cartItems: [{ sku, unitPrice, qty }, …]
 * Returns: { csv: string, rows: Map<sku, {sku, qty, price}> }
 */
export function buildDeductionCSV(cartItems) {
  const skuMap = new Map();
  for (const item of cartItems) {
    const key = String(item.sku);
    if (skuMap.has(key)) {
      skuMap.get(key).qty += item.qty;
    } else {
      skuMap.set(key, { sku: key, qty: item.qty, price: item.unitPrice });
    }
  }
  const lines = ["TCGplayer Id,Add to Quantity,TCG Marketplace Price"];
  for (const entry of skuMap.values()) {
    lines.push(`${entry.sku},-${entry.qty},${entry.price.toFixed(2)}`);
  }
  return { csv: lines.join("\n"), rows: skuMap };
}

/**
 * Step 1 of 3 — initialises a staged pricing upload session.
 * POST /admin/pricing/initializeexportcsv
 * Body (URL-encoded): filename=X&type=Pricing
 * Returns: { StagedPricingUploadId: number }
 */
async function initializeImport(filename = "pos_deduction.csv") {
  return storeFetch("/admin/pricing/initializeexportcsv", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    new URLSearchParams({ filename, type: "Pricing" }).toString()
  });
}

/**
 * Step 2 of 3 — uploads the parsed rows to the staged session.
 * POST /admin/pricing/uploadexportcsv
 * Body (URL-encoded): data[0][ProductConditionId]=SKU&data[0][AddToQuantity]=-N&
 *                     data[0][MyPrice]=P.PP&…&stagedPricingUploadId=ID
 * Returns: { Success: bool, SuccessfulProductCount, … }
 *
 * NOTE: TCGplayer's field name for the SKU column is "ProductConditionId"
 *       even though the CSV header says "TCGplayer Id".
 */
async function uploadImportRows(stagedPricingUploadId, rows) {
  // rows: [{ sku, qty (negative), price }]
  const params = new URLSearchParams();
  rows.forEach(({ sku, qty, price }, i) => {
    params.append(`data[${i}][Id]`,                 String(i + 1));
    params.append(`data[${i}][ProductConditionId]`, String(sku));
    params.append(`data[${i}][AddToQuantity]`,      String(qty));
    params.append(`data[${i}][MyPrice]`,            price.toFixed(2));
    // Optional descriptive columns (empty is fine)
    params.append(`data[${i}][CategoryName]`,  "");
    params.append(`data[${i}][SetName]`,       "");
    params.append(`data[${i}][ProductName]`,   "");
    params.append(`data[${i}][ConditionName]`, "");
  });
  params.append("stagedPricingUploadId", String(stagedPricingUploadId));

  return storeFetch("/admin/pricing/uploadexportcsv", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    params.toString()
  });
}

/**
 * Step 3 of 3 — finalises the upload and commits rows to Staged Inventory.
 * POST /admin/pricing/finalizeexportcsv
 * Body: stagedPricingUploadId=ID&productCount=N&type=Pricing
 * Returns: { success: bool }
 */
async function finalizeImport(stagedPricingUploadId, productCount) {
  return storeFetch("/admin/pricing/finalizeexportcsv", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    new URLSearchParams({
      stagedPricingUploadId: String(stagedPricingUploadId),
      productCount:          String(productCount),
      type:                  "Pricing"
    }).toString()
  });
}

/**
 * Negotiates AND starts an ASP.NET SignalR connection for the Pricing Manager
 * hub, then returns the connectionId.
 *
 * Two-step protocol (SignalR 2.x):
 *   1. GET {hub}/negotiate  → ConnectionId + ConnectionToken
 *   2. GET {hub}/start?transport=longPolling&connectionToken=…
 *      → {"Response":"started"}  (registers the connection in the server hub
 *         registry so movetolive can push to it without throwing a 500)
 *
 * We try several likely hub root paths in order.  If every path fails we fall
 * back to a random UUID — better than "" but may still 500 if the server
 * validates against its registry.  In that case the soft-error handler in
 * runDeductionPipeline keeps the pipeline from blowing up.
 */
async function getPricingHubConnectionId() {
  // Hub URL and name confirmed from live negotiate request:
  //   GET /admin/signalr/negotiate?clientProtocol=1.5&connectionData=[{"name":"pricinghub"}]
  const HUB_PATH = "admin/signalr";           // URL path of the hub endpoint
  const HUB_NAME = "pricinghub";              // SignalR hub class name (all-lowercase)
  const cdEnc    = encodeURIComponent(JSON.stringify([{ name: HUB_NAME }]));
  const common   = { credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest" } };

  // [negotiateUrl, startBase]  — tried in order
  const candidates = [
    // Correct path discovered from the pricing manager page bundle
    [`${STORE_BASE}/${HUB_PATH}/negotiate?clientProtocol=1.5&connectionData=${cdEnc}`, `${STORE_BASE}/${HUB_PATH}`],
    // Fallbacks in case TCGPlayer moves the hub
    [`${STORE_BASE}/signalr/negotiate?clientProtocol=1.5&connectionData=${cdEnc}`,     `${STORE_BASE}/signalr`],
  ];

  // Sequential fallback candidates — must try each URL in order and stop on success.
  for (const [negUrl, startBase] of candidates) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const rNeg = await fetch(negUrl, common);
      if (!rNeg.ok) continue;
      // eslint-disable-next-line no-await-in-loop
      const neg = await rNeg.json().catch(() => null);
      const connectionId    = neg?.ConnectionId;
      const connectionToken = neg?.ConnectionToken;
      if (!connectionId) continue;

      // Start the connection so the server registers it as active
      const tok      = encodeURIComponent(connectionToken ?? connectionId);
      const startUrl = `${startBase}/start?transport=longPolling&clientProtocol=1.5` +
                       `&connectionToken=${tok}&connectionData=${cdEnc}`;
      // eslint-disable-next-line no-await-in-loop
      await fetch(startUrl, common).catch(() => { /* best-effort */ });

      return connectionId;
    } catch { /* try next candidate */ }
  }

  // All paths failed — fall back to UUID (soft-error handler will catch any
  // remaining 500 and prompt the user to click Move to Live manually)
  return crypto.randomUUID();
}

/**
 * Commits Staged Inventory to Live.
 * POST /admin/pricing/movetolive
 * Body (URL-encoded): searchModel={}&scope=3&connectionId=ID&
 *                     stagedPricingUploadId=ID&type=Pricing
 *
 * connectionId must match a registered SignalR connection so the server can
 * push progress events back; an empty/invalid ID causes a 500.
 * scope=3 tells the server to use stagedPricingUploadId to identify the batch.
 *
 * Returns: { success: bool } or the error text on failure.
 */
export async function moveToLive(stagedPricingUploadId) {
  const connectionId = await getPricingHubConnectionId();
  return storeFetch("/admin/pricing/movetolive", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    new URLSearchParams({
      searchModel:           "",
      scope:                 "3",
      connectionId,
      stagedPricingUploadId: String(stagedPricingUploadId),
      type:                  "Pricing"
    }).toString()
  });
}

/**
 * Complete 4-step inventory deduction pipeline.
 * onStep(stepNumber, 'running' | 'done' | 'error', detail?)
 *
 * cartItems: [{ sku, unitPrice, qty }, …]
 * Returns: { csv, stagedPricingUploadId, moveResult }
 */
export async function runDeductionPipeline(cartItems, onStep = () => {}) {
  // Step 1 — build CSV & lock prices
  onStep(1, "running");
  const { csv, rows } = buildDeductionCSV(cartItems);
  onStep(1, "done");

  // Step 2 — aggregate & import to Staged
  onStep(2, "running");
  const { StagedPricingUploadId } = await initializeImport();
  const negRows = [...rows.values()].map(r => ({ ...r, qty: -r.qty }));
  const uploadResult = await uploadImportRows(StagedPricingUploadId, negRows);
  if (!uploadResult.Success && uploadResult.Success !== undefined) {
    onStep(2, "error", uploadResult);
    throw new Error("Upload rows failed: " + JSON.stringify(uploadResult));
  }
  await finalizeImport(StagedPricingUploadId, negRows.length);
  onStep(2, "done");

  // Step 3 — move Staged → Live
  // A 500 here almost always means the SignalR notification failed after the
  // operation itself succeeded (staging is already committed).  Treat it as a
  // soft error so the user can manually click Move to Live rather than seeing
  // the whole pipeline blow up.
  onStep(3, "running");
  let moveResult;
  let moveToLiveFailed = false;
  try {
    moveResult = await moveToLive(StagedPricingUploadId);
    onStep(3, "done");
  } catch(e) {
    if (e.status === 500) {
      moveResult        = { success: false, error: e.message };
      moveToLiveFailed  = true;
      onStep(3, "done");   // staging succeeded; don't mark as error
    } else {
      throw e;             // auth error, network error, etc. — still fatal
    }
  }

  return { csv, stagedPricingUploadId: StagedPricingUploadId, moveResult, moveToLiveFailed };
}
