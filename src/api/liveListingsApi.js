/**
 * liveListingsApi.js — Targeted live TCGplayer listing lookup for #1 SKUs.
 *
 * Queries `POST https://mp-search-api.tcgplayer.com/v1/product/{pid}/listings?mpfev=5800`
 * only for SKUs where the seller appears to hold (or tie for) the top sort spot,
 * filters out the seller's own `sellerKey`, and extracts the true lowest competing
 * listing sort price (`score` / `price + rankedShipping`) so the repricer can
 * raise prices back up to `2ndLowest - $0.01` without self-undercutting.
 */

import { MP_SEARCH_BASE, toTcgVariant } from "./httpHelpers.js";
import { splitConditionPrinting } from "./pricingApi.js";

const LIVE_CACHE_TTL_MS   = 15 * 60 * 1000;
const CONCURRENCY         = 5;
const BASE_INTERVAL_MS    = 80;
const MAX_INTERVAL_MS     = 2500;
const INITIAL_BACKOFF_MS  = 3000;
const MAX_BACKOFF_MS      = 20_000;
const MAX_429_RETRIES     = 3;

const _listingsCache = new Map();

/** Clears the in-memory live listings cache (e.g. before a fresh Preview or after Apply). */
export function clearLiveListingsCache() {
  _listingsCache.clear();
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(tid);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const tid = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createAdaptivePacer() {
  let intervalMs    = BASE_INTERVAL_MS;
  let cooldownUntil = 0;
  let nextSlotAt    = 0;
  let consecutiveOk = 0;

  return {
    async acquireSlot(signal) {
      while (true) {
        const now = Date.now();
        if (now < cooldownUntil) {
          // eslint-disable-next-line no-await-in-loop
          await sleepAbortable(cooldownUntil - now, signal);
          continue;
        }
        const target = Math.max(now, nextSlotAt);
        nextSlotAt = target + intervalMs;
        const wait = target - now;
        if (wait > 0) {
          // eslint-disable-next-line no-await-in-loop
          await sleepAbortable(wait, signal);
          if (Date.now() < cooldownUntil) continue;
        }
        return;
      }
    },

    recordSuccess() {
      consecutiveOk++;
      if (consecutiveOk >= 30 && intervalMs > BASE_INTERVAL_MS) {
        intervalMs = Math.max(BASE_INTERVAL_MS, intervalMs - 50);
        consecutiveOk = 0;
      }
    },

    recordRateLimit(retryAfterHeader, attempt) {
      consecutiveOk = 0;
      intervalMs = Math.min(MAX_INTERVAL_MS, Math.max(intervalMs * 2, 600));
      let waitMs = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * Math.pow(2, attempt));
      if (retryAfterHeader != null) {
        const secs = Number(retryAfterHeader);
        if (!Number.isNaN(secs) && secs > 0) {
          waitMs = Math.min(MAX_BACKOFF_MS, Math.max(INITIAL_BACKOFF_MS, secs * 1000));
        }
      }
      const until = Date.now() + waitMs;
      if (until > cooldownUntil) cooldownUntil = until;
      if (cooldownUntil > nextSlotAt) nextSlotAt = cooldownUntil;
      return waitMs;
    },
  };
}

/**
 * Identifies in-stock non-sealed rows where our current listing appears to be #1
 * (or tied within $0.02 of TCG Low) and should be live-checked to discover the
 * true 2nd-lowest competitor for upward price recovery.
 */
export function identifyTopListingCandidates(rows, {
  buyerShipping = 0,
  minMarket     = 3.00,
  category      = "",
} = {}) {
  const catLower   = String(category || "").trim().toLowerCase();
  const minMkt     = Math.max(0, Number(minMarket) || 0);
  const candidates = [];

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !(row.oldPrice > 0)) continue;
    if (String(row.condition || "").toLowerCase() === "unopened") continue;
    if (catLower && !String(row.productLine || "").toLowerCase().includes(catLower)) continue;
    if (minMkt > 0 && !(row.marketPrice >= minMkt)) continue;
    if (!(row.lowWithShip > 0 || row.lowPrice > 0)) continue;

    const old     = row.oldPrice;
    const lowShip = row.lowWithShip > 0 ? row.lowWithShip : Infinity;
    const lowP    = row.lowPrice > 0 ? row.lowPrice : Infinity;

    if (buyerShipping <= 0) {
      if (old <= lowShip + 0.02 || old <= lowP + 0.02) {
        candidates.push(row);
      }
    } else {
      const myTotal = old + (old < 5.00 ? Math.max(buyerShipping, 1.49) : buyerShipping);
      if (myTotal <= lowShip + 0.02) {
        candidates.push(row);
      }
    }
  }
  return candidates;
}

/**
 * Selects SKUs whose Pass-1 CSV recommendation is a significant price drop
 * (guardrailed, >= $2.00, or >= 15% on $5+ cards) so live listings verify the
 * drop isn't triggered by a stale CSV `TCG Low Price With Shipping` snapshot.
 */
export function identifyDropVerificationCandidates(inStockRows, pass1Changes, {
  minMarket      = 3.00,
  minDropDollars = 2.00,
  minDropPct     = 0.15,
} = {}) {
  const rowBySku = new Map();
  for (const r of Array.isArray(inStockRows) ? inStockRows : []) {
    if (r && r.sku > 0) rowBySku.set(String(r.sku), r);
  }

  const minMkt     = Math.max(0, Number(minMarket) || 0);
  const seen       = new Set();
  const candidates = [];

  for (const ch of Array.isArray(pass1Changes) ? pass1Changes : []) {
    if (!ch || !(ch.diff < 0)) continue;
    const drop = Math.abs(ch.diff);
    const sigValue = ch.oldPrice >= 5.00 || (minMkt > 0 ? ch.marketPrice >= minMkt : true);
    if (!sigValue) continue;

    const isLargeDrop = Boolean(ch.guardrailed)
      || drop >= minDropDollars
      || (ch.oldPrice >= 5.00 && drop / ch.oldPrice >= minDropPct);
    if (!isLargeDrop) continue;

    const key = String(ch.sku);
    if (seen.has(key)) continue;
    const row = rowBySku.get(key);
    if (!row || String(row.condition || "").toLowerCase() === "unopened") continue;

    seen.add(key);
    candidates.push(row);
  }
  return candidates;
}

/**
 * Extracts the lowest non-self competing listing sort price from a
 * `mp-search-api` `/listings` response array.
 */
export function extractCompetitorLowFromListings(listings, {
  sellerKey     = "",
  skuId         = 0,
  baseCondition = "",
  tcgPrinting   = "",
} = {}) {
  const myKey      = String(sellerKey || "").trim().toLowerCase();
  const targetSku  = Number(skuId) || 0;
  const targetCond = String(baseCondition || "").trim().toLowerCase();
  const targetPrt  = String(tcgPrinting || "").trim().toLowerCase();

  const mine  = [];
  const other = [];

  for (const r of Array.isArray(listings) ? listings : []) {
    if (!r || Number(r.quantity) < 1) continue;
    if (String(r.listingType || "standard").toLowerCase() === "custom") continue;

    const rowSku = Number(r.productConditionId) || 0;
    if (targetSku > 0 && rowSku > 0) {
      if (rowSku !== targetSku) continue;
    } else {
      if (targetCond && String(r.condition || "").trim().toLowerCase() !== targetCond) continue;
      if (targetPrt  && String(r.printing  || "").trim().toLowerCase() !== targetPrt)  continue;
    }

    const price = Number(r.price) || 0;
    if (!(price > 0)) continue;

    const sellerShip = Number(r.sellerShippingPrice) || 0;
    const ship = Number(r.shippingPrice ?? r.rankedShippingPrice ?? 0) || 0;
    const rawScore = Number(r.score);
    const sortPrice = rawScore > 0
      ? Math.round(rawScore * 100) / 100
      : Math.round((price + (sellerShip > 0 ? ship : 0)) * 100) / 100;

    const rowKey = String(r.sellerKey || "").trim().toLowerCase();
    const item = {
      sortPrice,
      price,
      ship,
      sellerShip,
      sellerName:   String(r.sellerName || ""),
      sellerSales:  String(r.sellerSales ?? ""),
      sellerRating: r.sellerRating != null ? Number(r.sellerRating) : null,
    };

    if (myKey && rowKey === myKey) mine.push(item);
    else other.push(item);
  }

  const compPool = other;
  compPool.sort((a, b) => a.sortPrice - b.sortPrice);
  mine.sort((a, b) => a.sortPrice - b.sortPrice);

  const lowestComp = compPool[0] || null;
  const lowestMine = mine[0] || null;
  const competitorLowSortPrice = lowestComp ? lowestComp.sortPrice : 0;
  const onlySeller = compPool.length === 0 && mine.length > 0;
  const selfWasLowest = Boolean(
    lowestMine && (compPool.length === 0 || lowestMine.sortPrice <= competitorLowSortPrice + 0.004)
  );

  return {
    competitorLowSortPrice,
    competitorSellerName: lowestComp?.sellerName || "",
    competitorCount:      compPool.length,
    onlySeller,
    selfWasLowest,
  };
}

async function fetchProductConditionListings(pid, baseCond, tcgPrinting, pacer, {
  signal  = null,
  fetchFn = globalThis.fetch,
} = {}) {
  const url = `${MP_SEARCH_BASE}/v1/product/${pid}/listings?mpfev=5800`;
  const body = JSON.stringify({
    filters: {
      term: {
        sellerStatus: "Live",
        channelId:    0,
        language:     ["English"],
        condition:    [baseCond],
        printing:     [tcgPrinting],
      },
      range:   { quantity: { gte: 1 } },
      exclude: { channelExclusion: 0 },
    },
    from:         0,
    size:         15,
    sort:         { field: "price+shipping", order: "asc" },
    context:      { shippingCountry: "US", cart: {} },
    aggregations: [],
  });

  for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
    // eslint-disable-next-line no-await-in-loop
    await pacer.acquireSlot(signal);

    const ctrl    = new AbortController();
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const tid = setTimeout(() => ctrl.abort(new Error("Request timeout")), 12_000);

    let res;
    try {
      // eslint-disable-next-line no-await-in-loop
      res = await fetchFn(url, {
        method:      "POST",
        credentials: "omit",
        headers: {
          "Content-Type": "application/json",
          "Accept":       "application/json, text/plain, */*",
        },
        body,
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(tid);
      signal?.removeEventListener("abort", onAbort);
    }

    if (res.status === 429 || res.status === 503) {
      if (attempt >= MAX_429_RETRIES) throw new Error(`HTTP ${res.status}`);
      pacer.recordRateLimit(res.headers?.get?.("Retry-After"), attempt);
      continue;
    }

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    pacer.recordSuccess();
    // eslint-disable-next-line no-await-in-loop
    const data = await res.json();
    return Array.isArray(data?.results?.[0]?.results) ? data.results[0].results : [];
  }
  throw new Error("HTTP 429");
}

/**
 * Fetches live competing listings for candidate rows, deduplicated by
 * `(productId, baseCondition, tcgPrinting)` with a 15-minute in-memory cache.
 *
 * Returns `{ bySku, fetched, cached, failed, total, unresolvedCount }`.
 */
export async function fetchLiveCompetitorLows(rows, {
  sellerKey        = "",
  resolveProductId = null,
  bypassCache      = false,
  signal           = null,
  onProgress       = null,
  fetchFn          = globalThis.fetch,
} = {}) {
  const bySku = new Map();
  const list  = Array.isArray(rows) ? rows : [];
  if (!list.length || typeof resolveProductId !== "function") {
    return { bySku, fetched: 0, cached: 0, failed: 0, total: 0, unresolvedCount: list.length };
  }

  const now    = Date.now();
  const myKey  = String(sellerKey || "").trim().toLowerCase();
  const groups = new Map();
  let unresolvedCount = 0;

  for (const row of list) {
    const pid = Number(resolveProductId(row)) || 0;
    if (pid <= 0) {
      unresolvedCount++;
      continue;
    }
    const { condition: baseCond, foilType } = splitConditionPrinting(row.condition);
    const tcgPrinting = toTcgVariant(foilType);
    const groupKey = `${pid}|${baseCond}|${tcgPrinting}`;
    let grp = groups.get(groupKey);
    if (!grp) {
      grp = { pid, baseCond, tcgPrinting, groupKey, rows: [] };
      groups.set(groupKey, grp);
    }
    grp.rows.push(row);
  }

  const toFetch = [];
  let cached    = 0;

  for (const grp of groups.values()) {
    const cacheKey = `${grp.groupKey}|${myKey}`;
    const entry    = bypassCache ? null : _listingsCache.get(cacheKey);
    if (entry && (now - entry.ts) < LIVE_CACHE_TTL_MS) {
      cached++;
      for (const row of grp.rows) {
        bySku.set(String(row.sku), extractCompetitorLowFromListings(entry.listings, {
          sellerKey:     myKey,
          skuId:         row.sku,
          baseCondition: grp.baseCond,
          tcgPrinting:   grp.tcgPrinting,
        }));
      }
    } else {
      toFetch.push(grp);
    }
  }

  const total = toFetch.length;
  let done    = 0;
  let fetched = 0;
  let failed  = 0;

  onProgress?.({ done: 0, total, cached, failed });

  if (toFetch.length) {
    const pacer = createAdaptivePacer();
    let idx     = 0;

    const worker = async () => {
      while (idx < toFetch.length) {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
        const grp = toFetch[idx++];
        try {
          // eslint-disable-next-line no-await-in-loop
          const listings = await fetchProductConditionListings(
            grp.pid, grp.baseCond, grp.tcgPrinting, pacer, { signal, fetchFn }
          );
          _listingsCache.set(`${grp.groupKey}|${myKey}`, { ts: Date.now(), listings });
          fetched++;
          for (const row of grp.rows) {
            bySku.set(String(row.sku), extractCompetitorLowFromListings(listings, {
              sellerKey:     myKey,
              skuId:         row.sku,
              baseCondition: grp.baseCond,
              tcgPrinting:   grp.tcgPrinting,
            }));
          }
        } catch (err) {
          if (err?.name === "AbortError") throw err;
          failed++;
        } finally {
          done++;
          onProgress?.({ done, total, cached, failed });
        }
      }
    };

    const workers = Array.from({ length: Math.min(CONCURRENCY, toFetch.length) }, worker);
    await Promise.all(workers);
  }

  return { bySku, fetched, cached, failed, total, unresolvedCount };
}
