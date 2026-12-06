/**
 * salesHistoryApi.js — Per-SKU market-wide sales velocity from TCGplayer price history.
 *
 * Source: GET https://infinite-api.tcgplayer.com/price/history/{productId}/detailed?range=quarter
 *   → { result: [{ skuId, condition, language, variant, totalQuantitySold,
 *                  totalTransactionCount, buckets: [{ bucketStartDate, quantitySold,
 *                  transactionCount, lowSalePriceWithShipping, highSalePriceWithShipping,
 *                  marketPrice }] }] }
 *
 * One request per product returns every SKU (condition / language / printing) of that product.
 * Summaries are cached in chrome.storage.local for SALES_CACHE_TTL_MS to stay polite.
 */

import { fetchWithRetry, createRateLimiter } from "./httpHelpers.js";

export const SALES_CACHE_KEY    = "posSalesHistoryCache";
export const SALES_CACHE_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days

const salesHistoryLimiter = createRateLimiter({ concurrency: 2, minIntervalMs: 250 });

let _cache       = null; // { [productId]: { ts, skus: { [skuId]: summary } } }
let _cacheDirty  = false;

async function loadCache() {
  if (_cache) return _cache;
  _cache = {};
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      const stored = await chrome.storage.local.get(SALES_CACHE_KEY);
      const obj = stored?.[SALES_CACHE_KEY];
      if (obj && typeof obj === "object") _cache = obj;
    }
  } catch { /* storage unavailable */ }
  return _cache;
}

async function flushCache() {
  if (!_cacheDirty || !_cache) return;
  _cacheDirty = false;
  const now = Date.now();
  for (const [pid, v] of Object.entries(_cache)) {
    if (!v?.ts || now - v.ts > SALES_CACHE_TTL_MS) delete _cache[pid];
  }
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      await chrome.storage.local.set({ [SALES_CACHE_KEY]: _cache });
    }
  } catch (e) {
    console.warn("[POS] sales history cache flush failed:", e?.message);
  }
}

/**
 * Summarise one SKU's quarter of 3-day buckets into velocity metrics.
 * Exported for unit testing.
 */
export function summarizeSkuHistory(sku, now = Date.now()) {
  const DAY = 86_400_000;
  const buckets = Array.isArray(sku?.buckets) ? sku.buckets : [];
  let sold30 = 0, txn30 = 0, sold90 = 0, txn90 = 0;
  let lastSaleTs = 0;
  let saleValueSum = 0, saleValueQty = 0;

  for (const b of buckets) {
    const ts  = Date.parse(`${b.bucketStartDate}T00:00:00Z`);
    if (Number.isNaN(ts)) continue;
    const age = (now - ts) / DAY;
    const qty = Number(b.quantitySold) || 0;
    const txn = Number(b.transactionCount) || 0;
    if (age <= 92) { sold90 += qty; txn90 += txn; }
    if (age <= 30) { sold30 += qty; txn30 += txn; }
    if (txn > 0) {
      if (ts > lastSaleTs) lastSaleTs = ts;
      const lo = Number(b.lowSalePriceWithShipping) || 0;
      const hi = Number(b.highSalePriceWithShipping) || 0;
      if (lo > 0 || hi > 0) {
        const mid = lo > 0 && hi > 0 ? (lo + hi) / 2 : (lo || hi);
        saleValueSum += mid * txn;
        saleValueQty += txn;
      }
    }
  }

  return {
    condition:  sku?.condition || "",
    language:   sku?.language || "",
    variant:    sku?.variant || "",
    sold30, txn30, sold90, txn90,
    daysSinceLastSale: lastSaleTs ? Math.max(0, Math.round((now - lastSaleTs) / DAY)) : null,
    avgSaleWithShip90: saleValueQty ? +(saleValueSum / saleValueQty).toFixed(2) : null,
  };
}

/** Fetch (or read from cache) the per-SKU sales summaries for one product. */
export async function fetchProductSalesHistory(productId, { signal = null, force = false } = {}) {
  const pid = Math.round(Number(productId));
  if (!pid) return null;
  const cache = await loadCache();
  const hit = cache[pid];
  if (!force && hit?.ts && Date.now() - hit.ts < SALES_CACHE_TTL_MS) return hit.skus;

  const r = await fetchWithRetry(
    `https://infinite-api.tcgplayer.com/price/history/${pid}/detailed?range=quarter`,
    { method: "GET", credentials: "include", headers: { Accept: "application/json" } },
    { timeoutMs: 12_000, maxRetries: 2, signal, limiter: salesHistoryLimiter }
  );
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  const skus = {};
  for (const s of Array.isArray(data?.result) ? data.result : []) {
    if (s?.skuId != null) skus[String(s.skuId)] = summarizeSkuHistory(s);
  }
  cache[pid] = { ts: Date.now(), skus };
  _cacheDirty = true;
  return skus;
}

/**
 * Fetch sales summaries for many products. Returns Map<skuId(string), summary>.
 * onProgress({ done, total, failed, cached })
 */
export async function fetchSalesVelocityForProducts(productIds, { signal = null, onProgress = null } = {}) {
  const unique = [...new Set((productIds || []).map(n => Math.round(Number(n))).filter(Boolean))];
  const bySku  = new Map();
  let done = 0, failed = 0;
  const failures = [];

  await Promise.all(unique.map(async pid => {
    try {
      const skus = await fetchProductSalesHistory(pid, { signal });
      for (const [skuId, summary] of Object.entries(skus || {})) bySku.set(skuId, summary);
    } catch (e) {
      if (e?.name === "AbortError") throw e;
      failed++;
      if (failures.length < 10) failures.push({ productId: pid, error: e?.message });
    } finally {
      done++;
      onProgress?.({ done, total: unique.length, failed });
      if (done % 50 === 0) flushCache().catch(() => {});
    }
  }));

  await flushCache();
  if (failures.length) console.warn("[POS][SalesVelocity] sample failures:", failures);
  return { bySku, failed, total: unique.length };
}
