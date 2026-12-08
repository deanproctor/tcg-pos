/**
 * salesHistoryApi.js — Per-SKU market-wide sales velocity and local stock aging.
 *
 * Primary velocity source (fast CDN-cached, all SKUs of a product in 1 call):
 *   GET https://infinite-api.tcgplayer.com/price/history/{productId}/detailed?range=quarter
 *   Called with `credentials: "omit"` and no custom headers.
 *
 * Automatic fallback if `infinite-api` returns HTTP 403:
 *   POST https://mpapi.tcgplayer.com/v2/product/{productId}/latestsales?mpfev=5800
 *   Strictly sequential with a learned >= 4.2s floor after 429s to stay under
 *   TCGplayer's ~15 req/min sustained window.
 *
 * Cached 7 days in chrome.storage.local under `posSalesVelocityCache`.
 * Also maintains `posInventoryAgeMap` for local bulk aging markdowns.
 */

export const SALES_CACHE_KEY       = "posSalesVelocityCache";
export const INVENTORY_AGE_KEY     = "posInventoryAgeMap";
export const SALES_CACHE_TTL_MS    = 7 * 24 * 60 * 60 * 1000; // 7 days
const INVENTORY_AGE_PRUNE_MS       = 180 * 24 * 60 * 60 * 1000;

const HIST_CONCURRENCY        = 4;
const HIST_BASE_INTERVAL_MS   = 100;
const HIST_MAX_INTERVAL_MS    = 1500;
const HIST_FLUSH_EVERY        = 25;

const FALLBACK_CONCURRENCY    = 1;
const BASE_INTERVAL_MS        = 450;
const MAX_INTERVAL_MS         = 5000;
const LEARNED_FLOOR_MS        = 4200;
const INITIAL_BACKOFF_MS      = 5000;
const MAX_BACKOFF_MS          = 30000;
const MAX_429_RETRIES         = 4;
const FLUSH_EVERY_NET         = 10;

let _cache      = null;
let _cacheDirty = false;
let _ageCache   = null;

const CONDITION_NAME_TO_ID = [
  [/near\s*mint/i,          1],
  [/lightly\s*played/i,     2],
  [/moderately\s*played/i,  3],
  [/heavily\s*played/i,     4],
  [/damaged/i,              5],
];

export function conditionToTcgId(condition) {
  const s = String(condition || "");
  for (const [re, id] of CONDITION_NAME_TO_ID) {
    if (re.test(s)) return id;
  }
  return 0;
}

export function isFoilCondition(condition) {
  return /(foil|holofoil)/i.test(String(condition || ""));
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

async function storageGet(key) {
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      const stored = await chrome.storage.local.get(key);
      return stored?.[key] && typeof stored[key] === "object" ? stored[key] : null;
    }
  } catch { /* storage unavailable */ }
  return null;
}

async function storageSet(obj) {
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      await chrome.storage.local.set(obj);
    }
    return true;
  } catch (e) {
    console.warn("[POS] storage write failed:", e?.message);
    return false;
  }
}

async function loadCache() {
  if (_cache) return _cache;
  _cache = (await storageGet(SALES_CACHE_KEY)) || {};
  return _cache;
}

async function flushCache() {
  if (!_cacheDirty || !_cache) return;
  const now = Date.now();
  for (const [k, v] of Object.entries(_cache)) {
    if (!v?.ts || now - v.ts > SALES_CACHE_TTL_MS) delete _cache[k];
  }
  const ok = await storageSet({ [SALES_CACHE_KEY]: _cache });
  if (ok) _cacheDirty = false;
}

/**
 * Summarise a `latestsales` response array into 30-day velocity metrics.
 */
export function summarizeLatestSales(salesArray, { isFoil = false, now = Date.now() } = {}) {
  const DAY = 86_400_000;
  const rows = Array.isArray(salesArray) ? salesArray : [];
  let sold30 = 0;
  let txn30  = 0;
  let lastSaleTs = 0;
  let lastSalePriceTs = 0;
  let lastSalePrice   = null;
  let oldestFetchedTs = Infinity;
  let matchingCount = 0;

  for (const s of rows) {
    const ts = Date.parse(s?.orderDate);
    if (!Number.isNaN(ts) && ts < oldestFetchedTs) oldestFetchedTs = ts;

    const variant = String(s?.variant || "Normal");
    const saleIsFoil = !/^normal$/i.test(variant);
    if (saleIsFoil !== Boolean(isFoil)) continue;
    matchingCount++;

    if (Number.isNaN(ts)) continue;
    if (ts > lastSaleTs) lastSaleTs = ts;

    const purchasePrice = Number(s?.purchasePrice) || 0;
    if (purchasePrice > 0 && ts >= lastSalePriceTs) {
      lastSalePriceTs = ts;
      lastSalePrice   = Math.round((purchasePrice + (Number(s?.shippingPrice) || 0)) * 100) / 100;
    }

    const age = (now - ts) / DAY;
    if (age <= 30) {
      sold30 += Math.max(1, Number(s?.quantity) || 1);
      txn30++;
    }
  }

  if (rows.length >= 25 && oldestFetchedTs !== Infinity && (now - oldestFetchedTs) / DAY <= 30 && matchingCount >= 20) {
    sold30 = Math.max(sold30, 25);
  }

  return {
    sold30,
    txn30,
    daysSinceLastSale: lastSaleTs ? Math.max(0, Math.round((now - lastSaleTs) / DAY)) : null,
    lastSalePrice,
  };
}

/**
 * Summarise one SKU's quarter of 3-day buckets from `infinite-api` price history.
 */
export function summarizeSkuHistory(sku, now = Date.now()) {
  const DAY = 86_400_000;
  const buckets = Array.isArray(sku?.buckets) ? sku.buckets : [];
  let sold30 = 0, txn30 = 0, sold90 = 0, txn90 = 0;
  let lastSaleTs = 0;
  let lastSalePriceTs = 0;
  let lastSalePrice = null;
  let saleValueSum = 0, saleValueQty = 0;

  for (const b of buckets) {
    const ts  = Date.parse(`${b.bucketStartDate}T00:00:00Z`);
    if (Number.isNaN(ts)) continue;
    const age = (now - ts) / DAY;
    const qty = Number(b.quantitySold) || 0;
    const txn = Number(b.transactionCount) || 0;
    if (age <= 92) { sold90 += qty; txn90 += txn; }
    if (age <= 30) { sold30 += qty; txn30 += txn; }
    if (txn > 0 || qty > 0) {
      if (ts > lastSaleTs) lastSaleTs = ts;
      const lo  = Number(b.lowSalePriceWithShipping) || 0;
      const hi  = Number(b.highSalePriceWithShipping) || 0;
      const mkt = Number(b.marketPrice) || 0;
      const mid = lo > 0 && hi > 0 ? (lo + hi) / 2 : (lo || hi || mkt);
      if (mid > 0 && ts >= lastSalePriceTs) {
        lastSalePriceTs = ts;
        lastSalePrice   = Math.round(mid * 100) / 100;
      }
      if (txn > 0 && (lo > 0 || hi > 0)) {
        const avg = lo > 0 && hi > 0 ? (lo + hi) / 2 : (lo || hi);
        saleValueSum += avg * txn;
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
    lastSalePrice,
    avgSaleWithShip90: saleValueQty ? +(saleValueSum / saleValueQty).toFixed(2) : null,
  };
}

/**
 * Adaptive request pacer with a shared global cooldown barrier across workers.
 */
function createAdaptivePacer({
  baseIntervalMs   = BASE_INTERVAL_MS,
  maxIntervalMs    = MAX_INTERVAL_MS,
  initialBackoffMs = INITIAL_BACKOFF_MS,
  maxBackoffMs     = MAX_BACKOFF_MS,
  learnedFloorMs   = LEARNED_FLOOR_MS,
  stepOnLimitMs    = 1000,
} = {}) {
  const floorCap = Math.min(maxIntervalMs, learnedFloorMs);
  let learnedMinIntervalMs = baseIntervalMs;
  let intervalMs           = baseIntervalMs;
  let cooldownUntil        = 0;
  let nextSlotAt           = 0;
  let consecutiveOk        = 0;

  return {
    isCoolingDown: () => Date.now() < cooldownUntil,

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
      if (consecutiveOk >= 40 && intervalMs > learnedMinIntervalMs) {
        intervalMs = Math.max(learnedMinIntervalMs, intervalMs - 100);
        consecutiveOk = 0;
      }
    },

    recordRateLimit(retryAfterHeader, attempt) {
      consecutiveOk = 0;
      learnedMinIntervalMs = Math.max(learnedMinIntervalMs, floorCap);
      intervalMs = Math.min(maxIntervalMs, Math.max(intervalMs + stepOnLimitMs, learnedMinIntervalMs));

      let waitMs = Math.min(maxBackoffMs, initialBackoffMs * Math.pow(2, attempt));
      if (retryAfterHeader != null) {
        const secs = Number(retryAfterHeader);
        if (!Number.isNaN(secs) && secs > 0) {
          waitMs = Math.min(30_000, Math.max(initialBackoffMs, secs * 1000));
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
 * Primary fetcher: `infinite-api.tcgplayer.com/price/history/{pid}/detailed?range=quarter`.
 * Uses `credentials: "omit"` and no custom headers. Returns `{ ok, status403, bySkuMap, byBucketMap }`.
 */
export async function fetchProductPriceHistory(pid, pacer, {
  signal     = null,
  fetchFn    = globalThis.fetch,
  onCooldown = null,
} = {}) {
  const url   = `https://infinite-api.tcgplayer.com/price/history/${pid}/detailed?range=quarter`;
  const cache = await loadCache();

  for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
    if (pacer) {
      // eslint-disable-next-line no-await-in-loop
      await pacer.acquireSlot(signal);
    }

    const ctrl    = new AbortController();
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const tid = setTimeout(() => ctrl.abort(new Error("Request timeout")), 12_000);

    let res;
    try {
      // eslint-disable-next-line no-await-in-loop
      res = await fetchFn(url, { method: "GET", credentials: "omit", signal: ctrl.signal });
    } finally {
      clearTimeout(tid);
      signal?.removeEventListener("abort", onAbort);
    }

    if (res.status === 403 || res.status === 401) {
      return { ok: false, status: res.status };
    }

    if (res.status === 429 || res.status === 503) {
      if (attempt >= MAX_429_RETRIES || !pacer) {
        throw new Error(`HTTP ${res.status}`);
      }
      const waitMs = pacer.recordRateLimit(res.headers?.get?.("Retry-After"), attempt);
      onCooldown?.(waitMs);
      // eslint-disable-next-line no-await-in-loop
      await flushCache();
      continue;
    }

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    pacer?.recordSuccess();
    // eslint-disable-next-line no-await-in-loop
    const data = await res.json();
    const ts   = Date.now();
    const bySkuMap    = new Map();
    const byBucketMap = new Map();

    for (const s of Array.isArray(data?.result) ? data.result : []) {
      if (s?.skuId == null) continue;
      const sum   = summarizeSkuHistory(s);
      const entry = {
        ts,
        sold30:            sum.sold30,
        txn30:             sum.txn30,
        daysSinceLastSale: sum.daysSinceLastSale,
        lastSalePrice:     sum.lastSalePrice,
      };
      const skuKey = String(s.skuId);
      cache[`sku:${skuKey}`] = entry;
      bySkuMap.set(skuKey, entry);

      const condId = conditionToTcgId(sum.condition);
      const bucket = !/^normal$/i.test(sum.variant || "Normal") ? "F" : "N";
      if (condId && (!sum.language || /^english$/i.test(sum.language))) {
        const bKey = `${condId}|${bucket}`;
        if (!byBucketMap.has(bKey)) {
          byBucketMap.set(bKey, entry);
          cache[`${pid}|${bKey}`] = entry;
        }
      }
    }
    _cacheDirty = true;
    return { ok: true, bySkuMap, byBucketMap };
  }
  throw new Error("HTTP 429");
}

/** Fallback fetcher: `mpapi.tcgplayer.com/v2/product/{pid}/latestsales`. */
async function fetchConditionPair(pid, condId, pacer, {
  signal     = null,
  fetchFn    = globalThis.fetch,
  onCooldown = null,
} = {}) {
  const body = JSON.stringify({
    ...(condId ? { conditions: [condId] } : {}),
    languages:   [1],
    listingType: "All",
    limit:       25,
  });
  const url   = `https://mpapi.tcgplayer.com/v2/product/${pid}/latestsales?mpfev=5800`;
  const cache = await loadCache();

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
        credentials: "include",
        headers:     { "Content-Type": "application/json", Accept: "application/json, text/plain, */*" },
        body,
        signal:      ctrl.signal,
      });
    } finally {
      clearTimeout(tid);
      signal?.removeEventListener("abort", onAbort);
    }

    if (res.status === 429 || res.status === 503) {
      if (attempt >= MAX_429_RETRIES) throw new Error(`HTTP ${res.status}`);
      const waitMs = pacer.recordRateLimit(res.headers?.get?.("Retry-After"), attempt);
      onCooldown?.(waitMs);
      // eslint-disable-next-line no-await-in-loop
      await flushCache();
      continue;
    }

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    pacer.recordSuccess();
    // eslint-disable-next-line no-await-in-loop
    const data   = await res.json();
    const ts     = Date.now();
    const nEntry = { ts, ...summarizeLatestSales(data?.data, { isFoil: false }) };
    const fEntry = { ts, ...summarizeLatestSales(data?.data, { isFoil: true }) };
    cache[`${pid}|${condId}|N`] = nEntry;
    cache[`${pid}|${condId}|F`] = fEntry;
    _cacheDirty = true;
    return { N: nEntry, F: fEntry };
  }
  throw new Error("HTTP 429");
}

function getFreshCachedHit(cache, r, pid, condId, bucket, now) {
  const isFresh = e => Boolean(e?.ts && now - e.ts < SALES_CACHE_TTL_MS && "lastSalePrice" in e);
  const bySku = cache[`sku:${r.sku}`];
  if (isFresh(bySku)) return bySku;
  const byPair = cache[`${pid}|${condId}|${bucket}`];
  if (isFresh(byPair)) return byPair;
  return null;
}

/**
 * Pure read-only lookup returning cached velocity + `lastSalePrice` entries
 * already stored in `posSalesVelocityCache` (makes zero network requests).
 */
export async function getCachedSalesVelocityMap(rows, { resolveProductId = null } = {}) {
  const cache = await loadCache();
  const now   = Date.now();
  const bySku = new Map();
  for (const r of rows || []) {
    const skuKey = String(r?.sku || "");
    if (!skuKey) continue;
    const pid    = Math.round(Number(r.productId || resolveProductId?.(r) || 0));
    const condId = conditionToTcgId(r.condition);
    const bucket = isFoilCondition(r.condition) ? "F" : "N";
    const hit    = getFreshCachedHit(cache, r, pid, condId, bucket, now);
    if (hit) bySku.set(skuKey, hit);
  }
  return bySku;
}

/**
 * Fetch 30-day sales velocity for inventory rows (`{ sku, productId?, condition }`).
 * Tries fast CDN-cached `infinite-api` price history first; falls back to
 * `mpapi/latestsales` automatically if `infinite-api` returns 403.
 */
export async function fetchSalesVelocityForSkus(rows, {
  resolveProductId = null,
  signal           = null,
  onProgress       = null,
  fetchFn          = globalThis.fetch,
  pacingOpts       = undefined,
  histPacingOpts   = undefined,
  force            = false,
} = {}) {
  const cache        = await loadCache();
  const now          = Date.now();
  const bySku        = new Map();
  const uncachedRows = [];
  let unresolvedCount = 0;
  let cachedCount     = 0;

  for (const r of rows || []) {
    const pid = Math.round(Number(r.productId || resolveProductId?.(r) || 0));
    if (!pid) {
      unresolvedCount++;
      continue;
    }
    const condId = conditionToTcgId(r.condition);
    const bucket = isFoilCondition(r.condition) ? "F" : "N";
    const hit    = !force ? getFreshCachedHit(cache, r, pid, condId, bucket, now) : null;
    if (hit) {
      bySku.set(String(r.sku), hit);
      cachedCount++;
      continue;
    }
    uncachedRows.push({ sku: String(r.sku), pid, condId, bucket });
  }

  // Group by productId for fast infinite-api primary path
  const byPid = new Map();
  for (const item of uncachedRows) {
    if (!byPid.has(item.pid)) byPid.set(item.pid, []);
    byPid.get(item.pid).push(item);
  }
  const pidList = [...byPid.keys()];

  console.warn("[POS][SalesVelocity] cache check:", {
    cacheEntries:     Object.keys(cache).length,
    cachedHits:       cachedCount,
    uncachedProducts: pidList.length,
    unresolved:       unresolvedCount,
  });

  if (cachedCount > 0 || pidList.length > 0) {
    onProgress?.({ done: 0, total: pidList.length, failed: 0, cached: cachedCount, rateLimited: false });
  }

  let done = 0, failed = 0, netCount = 0;
  let fallbackNeeded = false;
  const fallbackPidSet = new Set();

  const applyHistResult = (pid, histRes) => {
    for (const it of byPid.get(pid) || []) {
      const hit = histRes.bySkuMap.get(it.sku) || histRes.byBucketMap.get(`${it.condId}|${it.bucket}`);
      if (hit) bySku.set(it.sku, hit);
    }
  };

  try {
    // ── Pass 1: Fast primary (`infinite-api`, 1 call per product) ──
    if (pidList.length > 0) {
      const histPacer = createAdaptivePacer(histPacingOpts ?? {
        baseIntervalMs:   HIST_BASE_INTERVAL_MS,
        maxIntervalMs:    HIST_MAX_INTERVAL_MS,
        initialBackoffMs: 2000,
        maxBackoffMs:     15000,
        learnedFloorMs:   350,
        stepOnLimitMs:    150,
      });

      const probePid = pidList[0];
      let probeOk = false;
      try {
        const probeRes = await fetchProductPriceHistory(probePid, histPacer, {
          signal,
          fetchFn,
          onCooldown: () => onProgress?.({ done, total: pidList.length, failed, cached: cachedCount, rateLimited: true }),
        });
        if (probeRes.ok) {
          probeOk = true;
          applyHistResult(probePid, probeRes);
          netCount++;
          done++;
          onProgress?.({ done, total: pidList.length, failed, cached: cachedCount, rateLimited: false });
        } else {
          fallbackNeeded = true;
          for (const p of pidList) fallbackPidSet.add(p);
          console.warn(`[POS][SalesVelocity] infinite-api probe returned HTTP ${probeRes.status}; falling back to latestsales.`);
        }
      } catch (e) {
        if (e?.name === "AbortError") throw e;
        failed++;
        done++;
        probeOk = true; // non-403 failure on one product still lets remaining products run
      }

      if (probeOk && pidList.length > 1) {
        let nextIdx = 1;
        const workerCount = Math.min(HIST_CONCURRENCY, pidList.length - 1);
        await Promise.all(Array.from({ length: workerCount }, async () => {
          while (nextIdx < pidList.length) {
            if (signal?.aborted || fallbackNeeded) break;
            const pid = pidList[nextIdx++];
            try {
              // eslint-disable-next-line no-await-in-loop
              const res = await fetchProductPriceHistory(pid, histPacer, {
                signal,
                fetchFn,
                onCooldown: () => {
                  onProgress?.({ done, total: pidList.length, failed, cached: cachedCount, rateLimited: true });
                },
              });
              if (res.ok) {
                applyHistResult(pid, res);
                netCount++;
                done++;
              } else {
                fallbackNeeded = true;
                fallbackPidSet.add(pid);
              }
            } catch (e) {
              if (e?.name === "AbortError") throw e;
              failed++;
              done++;
            } finally {
              onProgress?.({
                done,
                total:       pidList.length,
                failed,
                cached:      cachedCount,
                rateLimited: histPacer.isCoolingDown(),
              });
              if (netCount > 0 && netCount % HIST_FLUSH_EVERY === 0) {
                // eslint-disable-next-line no-await-in-loop
                await flushCache();
              }
            }
          }
        }));
        if (fallbackNeeded) {
          for (let i = nextIdx; i < pidList.length; i++) fallbackPidSet.add(pidList[i]);
        }
      }
    }

    // ── Pass 2: Fallback (`latestsales`, strictly sequential >= 4.2s floor) ──
    if (fallbackNeeded && fallbackPidSet.size > 0) {
      const pairMap = new Map();
      for (const item of uncachedRows) {
        if (!fallbackPidSet.has(item.pid)) continue;
        const pairKey = `${item.pid}|${item.condId}`;
        if (!pairMap.has(pairKey)) pairMap.set(pairKey, { pid: item.pid, condId: item.condId, items: [] });
        pairMap.get(pairKey).items.push(item);
      }

      const tasks     = [...pairMap.values()];
      const pacer     = createAdaptivePacer(pacingOpts);
      const fbTotal   = done + tasks.length;
      let fbNet       = 0;

      let nextIdx = 0;
      const workerCount = Math.min(FALLBACK_CONCURRENCY, tasks.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextIdx < tasks.length) {
          if (signal?.aborted) break;
          const task = tasks[nextIdx++];
          try {
            // eslint-disable-next-line no-await-in-loop
            const pair = await fetchConditionPair(task.pid, task.condId, pacer, {
              signal,
              fetchFn,
              onCooldown: () => {
                onProgress?.({ done, total: fbTotal, failed, cached: cachedCount, rateLimited: true });
              },
            });
            for (const it of task.items) bySku.set(it.sku, pair[it.bucket]);
            fbNet++;
          } catch (e) {
            if (e?.name === "AbortError") throw e;
            failed++;
          } finally {
            done++;
            onProgress?.({
              done,
              total:       fbTotal,
              failed,
              cached:      cachedCount,
              rateLimited: pacer.isCoolingDown(),
            });
            if (fbNet > 0 && fbNet % FLUSH_EVERY_NET === 0) {
              // eslint-disable-next-line no-await-in-loop
              await flushCache();
            }
          }
        }
      }));
    }
  } finally {
    await flushCache();
  }

  return { bySku, total: done, failed, cached: cachedCount, unresolvedCount };
}

/**
 * Merges local and cloud `_InventoryAge` maps per SKU, keeping the earliest
 * `firstSeenTs`, latest `lastQtyDropTs`, latest `lastSeenTs`, and newer `lastQty`.
 */
export function mergeInventoryAgeMaps(localMap = {}, cloudMap = {}) {
  const merged = {};
  const allKeys = new Set([
    ...Object.keys(localMap || {}),
    ...Object.keys(cloudMap || {}),
  ]);

  for (const sku of allKeys) {
    const a = localMap?.[sku];
    const b = cloudMap?.[sku];
    if (!a && !b) continue;
    if (!a) { merged[sku] = { ...b }; continue; }
    if (!b) { merged[sku] = { ...a }; continue; }

    const aFirst = Number(a.firstSeenTs) || Infinity;
    const bFirst = Number(b.firstSeenTs) || Infinity;
    const aDrop  = Number(a.lastQtyDropTs) || 0;
    const bDrop  = Number(b.lastQtyDropTs) || 0;
    const aLast  = Number(a.lastSeenTs) || 0;
    const bLast  = Number(b.lastSeenTs) || 0;
    const newer  = bLast > aLast ? b : a;
    const minFirst = Math.min(aFirst, bFirst);

    merged[sku] = {
      firstSeenTs:   Number.isFinite(minFirst) ? minFirst : (Number(newer.lastSeenTs) || 0),
      lastQtyDropTs: Math.max(aDrop, bDrop),
      lastQty:       Number(newer.lastQty) || 0,
      lastSeenTs:    Math.max(aLast, bLast),
    };
  }
  return merged;
}

/** Returns a shallow snapshot of `posInventoryAgeMap` from memory or storage. */
export async function getInventoryAgeMapSnapshot() {
  if (!_ageCache) {
    _ageCache = (await storageGet(INVENTORY_AGE_KEY)) || {};
  }
  return { ..._ageCache };
}

/** Merges a cloud `_InventoryAge` map into the local cache and persists it. */
export async function applyMergedCloudAgeMap(cloudMap, { persist = true } = {}) {
  if (!_ageCache) {
    _ageCache = (persist ? await storageGet(INVENTORY_AGE_KEY) : null) || {};
  }
  _ageCache = mergeInventoryAgeMaps(_ageCache, cloudMap || {});
  if (persist) await storageSet({ [INVENTORY_AGE_KEY]: _ageCache });
  return { ..._ageCache };
}

/**
 * Updates local `posInventoryAgeMap` from the current in-stock snapshot and returns
 * `Map<string, number>` of `daysUnsold` per SKU.
 */
export async function updateInventoryAgeSnapshots(inStockRows, now = Date.now(), { persist = true } = {}) {
  const DAY = 86_400_000;
  if (!_ageCache) {
    _ageCache = (persist ? await storageGet(INVENTORY_AGE_KEY) : null) || {};
  }

  const seenInStockSkus = new Set();
  const daysUnsoldBySku = new Map();
  for (const r of inStockRows || []) {
    const skuKey = String(r.sku || "");
    const qty    = Number(r.qty) || 0;
    if (!skuKey || qty <= 0) continue;
    seenInStockSkus.add(skuKey);

    const prev = _ageCache[skuKey];
    if (!prev) {
      _ageCache[skuKey] = { firstSeenTs: now, lastQtyDropTs: now, lastQty: qty, lastSeenTs: now };
      daysUnsoldBySku.set(skuKey, 0);
    } else {
      const dropped  = qty < (prev.lastQty ?? qty);
      const anchorTs = dropped ? now : (prev.lastQtyDropTs || prev.firstSeenTs || now);
      _ageCache[skuKey] = {
        firstSeenTs:   prev.firstSeenTs || now,
        lastQtyDropTs: anchorTs,
        lastQty:       qty,
        lastSeenTs:    now,
      };
      daysUnsoldBySku.set(skuKey, Math.max(0, Math.floor((now - anchorTs) / DAY)));
    }
  }

  // Prune SKUs that sold out (reached 0 qty and no longer appear in inStockRows),
  // guarding against accidentally empty snapshots wiping the map.
  if (seenInStockSkus.size > 0) {
    for (const k of Object.keys(_ageCache)) {
      if (!seenInStockSkus.has(k)) delete _ageCache[k];
    }
  }

  for (const [k, v] of Object.entries(_ageCache)) {
    if (!v?.lastSeenTs || now - v.lastSeenTs > INVENTORY_AGE_PRUNE_MS) delete _ageCache[k];
  }
  if (persist) await storageSet({ [INVENTORY_AGE_KEY]: _ageCache });
  return daysUnsoldBySku;
}
