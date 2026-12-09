/**
 * httpHelpers.js — shared low-level fetch wrappers, rate limiters & normalization helpers
 *
 * QL_BASE    / qlFetch    → ql-api.tcgplayer.com  (Roca Vision / Scan API)
 * STORE_BASE / storeFetch → store.tcgplayer.com   (Pricing / Inventory API)
 * MP_SEARCH_BASE          → mp-search-api.tcgplayer.com (Marketplace Search & Details API)
 *
 * Both qlFetch and storeFetch rely on the browser's existing session cookies;
 * credentials: "include" forwards them automatically.
 */

export const QL_BASE        = "https://ql-api.tcgplayer.com";
export const STORE_BASE     = "https://store.tcgplayer.com";
export const MP_SEARCH_BASE = "https://mp-search-api.tcgplayer.com";

/* ── Inline SVG card placeholder (zero network requests, offline-safe) ── */

/** Generate an inline SVG data URI card placeholder. */
export function placeholderSvgDataUri(label = "TCG") {
  const safe = String(label || "TCG")
    .slice(0, 8)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="134" viewBox="0 0 96 134">` +
    `<rect width="96" height="134" rx="6" fill="#1c212e"/>` +
    `<rect x="4" y="4" width="88" height="126" rx="4" fill="none" stroke="#2a3142" stroke-width="1.5"/>` +
    `<text x="48" y="72" text-anchor="middle" font-family="system-ui,sans-serif" ` +
    `font-size="14" font-weight="700" fill="#94a3b8">${safe}</text></svg>`;
  return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

/** True when a URL is missing or is a synthetic placeholder (SVG or legacy placehold.co). */
export function isPlaceholderImg(url) {
  return !url || url.startsWith("data:image/svg+xml") || url.includes("placehold.co");
}

/* ── Abort-aware sleep, rate limiter & retryable fetch ──────────── */

function abortableSleep(ms, signal) {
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

/**
 * Concurrency + minimum-interval rate limiter.
 * Guarantees at most `concurrency` in-flight tasks and at least `minIntervalMs`
 * between task starts. Supports AbortSignal so superseded searches drop queued work.
 */
export function createRateLimiter({ concurrency = 3, minIntervalMs = 50 } = {}) {
  let active = 0;
  let lastStart = 0;
  const queue = [];

  function drain() {
    while (active < concurrency && queue.length > 0) {
      const item = queue.shift();
      if (item.signal?.aborted) {
        item.reject(item.signal.reason ?? new DOMException("Aborted", "AbortError"));
        continue;
      }
      const now  = Date.now();
      const wait = Math.max(0, lastStart + minIntervalMs - now);
      lastStart  = now + wait;
      active++;

      Promise.resolve()
        .then(() => abortableSleep(wait, item.signal))
        .then(() => {
          if (item.signal?.aborted) {
            throw item.signal.reason ?? new DOMException("Aborted", "AbortError");
          }
          return item.fn();
        })
        .then(item.resolve, item.reject)
        .finally(() => {
          active--;
          drain();
        });
    }
  }

  return function schedule(fn, signal = null) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    return new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject, signal });
      drain();
    });
  };
}

/** Scryfall API policy: 50–100 ms between requests, sequential (≤10 req/s). */
export const scryfallLimiter = createRateLimiter({ concurrency: 1, minIntervalMs: 110 });

/** TCGplayer mp-search-api friendly concurrency & pacing. */
export const mpSearchLimiter = createRateLimiter({ concurrency: 3, minIntervalMs: 65 });

/**
 * Fetch with timeout, optional caller AbortSignal, and polite 429/503 Retry-After backoff.
 */
export async function fetchWithRetry(url, fetchOpts = {}, {
  timeoutMs  = 15_000,
  maxRetries = 2,
  signal     = null,
  limiter    = null,
} = {}) {
  const exec = async () => {
    let attempt = 0;
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const ctrl = new AbortController();
      const onCallerAbort = () => ctrl.abort(signal.reason);
      signal?.addEventListener("abort", onCallerAbort, { once: true });
      const tid = timeoutMs > 0 ? setTimeout(() => ctrl.abort(new Error("Request timeout")), timeoutMs) : null;

      let res;
      try {
        // eslint-disable-next-line no-await-in-loop
        res = await fetch(url, { ...fetchOpts, signal: ctrl.signal });
      } finally {
        if (tid) clearTimeout(tid);
        signal?.removeEventListener("abort", onCallerAbort);
      }

      if ((res.status === 429 || res.status === 503) && attempt < maxRetries) {
        attempt++;
        const retryAfter = res.headers.get("Retry-After");
        let delayMs = 400 * Math.pow(2, attempt - 1);
        if (retryAfter) {
          const secs = Number(retryAfter);
          if (!isNaN(secs) && secs > 0) delayMs = Math.min(secs * 1000, 10_000);
        }
        // eslint-disable-next-line no-await-in-loop
        await abortableSleep(delayMs, signal);
        continue;
      }
      return res;
    }
  };

  return limiter ? limiter(exec, signal) : exec();
}

/* ── Shared collector-number normalization ──────────────────────── */

/** Strip leading zeros while preserving a literal "0" (and "" as ""). */
export function stripLeadingZeros(s) {
  const t = String(s ?? "").trim();
  return t ? t.replace(/^0+(\d)/, "$1") : "";
}

/**
 * Normalise a collector number for dedup/comparison:
 *   "T010" → "10", "0046" → "46", "053★" → "53★", "0" → "0", "" → ""
 * Preserves trailing symbols (★, *) that distinguish printing variants.
 */
export function normNum(n) {
  const t = String(n ?? "").trim();
  if (!t) return "";
  return t.replace(/^t(?=\d)/i, "").replace(/^0+(\d)/, "$1");
}

/** Strip trailing non-alphanumeric variant symbols (★ * †) for loose matching. */
export function bareNum(n) {
  return normNum(n).replace(/[^\w/-]+$/, "");
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Shared display-name cleaner used by BOTH parseLiveExportCSV and searchMpCatalog
 * so CSV and Marketplace catalog items produce identical `cardName` strings.
 * Strips ONLY the collector-number token (` - <num>`, ` (<num>)`, or ` (<num>/...)`),
 * preserving variant annotations like `(Rainbow Foil)`, `(Gold-Stamped Signature)`,
 * `(Reprint)`, and `- Full Art`.
 */
export function cleanCatalogName(productName, num) {
  let out = String(productName ?? "").trim();
  const n = String(num ?? "").trim();
  if (!out || !n) return out;

  const escN = escapeRegExp(n);
  // 1. Trailing " - <num>" or " - #<num>" — applied repeatedly to handle doubled formats
  //    e.g. "Flygon - 101/094 - #101/094" → strip " - #101/094" → "Flygon - 101/094"
  //         → strip " - 101/094" → "Flygon"
  let prev;
  do {
    prev = out;
    out = out.replace(new RegExp(`\\s*-\\s*#?${escN}$`, "i"), "");
  } while (out !== prev);
  // 2. Inline or trailing " (<num>)" or " (<num>/<total>)" (e.g. "Big Score (1955) (Rainbow Foil)")
  const parenPattern = n.includes("/")
    ? new RegExp(`\\s*\\(${escN}\\)`, "i")
    : new RegExp(`\\s*\\(${escN}(?:\\/[^)]+)?\\)`, "i");
  out = out.replace(parenPattern, "");
  return out.replace(/\s{2,}/g, " ").trim();
}

/**
 * Unified collector-number match used across inventory search, catalog search,
 * and cart pricing.
 *   • Slash query ("077/298" or "77/298"): matches exact slash number (ignoring
 *     leading zeros on numerator) or bare numerator when candidate omits "/total".
 *     Never cross-matches "77/165".
 *   • Non-slash query ("46", "047", "OP17-047"): matches exact number, numerator
 *     before "/" ("46/83"), or suffix after last "-" ("OP17-047").
 */
export function numMatches(candidateNum, queryNum) {
  const qRaw = String(queryNum ?? "").trim().toLowerCase();
  if (!qRaw) return true;
  const cRaw = String(candidateNum ?? "").trim().toLowerCase();
  if (!cRaw) return false;

  const normSlash = s => {
    const idx = s.indexOf("/");
    if (idx < 0) return normNum(s);
    return `${normNum(s.slice(0, idx))}/${stripLeadingZeros(s.slice(idx + 1))}`;
  };

  if (qRaw.includes("/")) {
    const qSlash   = normSlash(qRaw);
    const qLeft    = qRaw.split("/")[0];
    const qBase    = normNum(qLeft);
    const qDashIdx = qLeft.lastIndexOf("-");
    const qBare    = qDashIdx >= 0 ? normNum(qLeft.slice(qDashIdx + 1)) : qBase;
    if (cRaw.includes("/")) return normSlash(cRaw) === qSlash;
    const cDashIdx = cRaw.lastIndexOf("-");
    const cSuffix  = cDashIdx >= 0 ? normNum(cRaw.slice(cDashIdx + 1)) : null;
    return normNum(cRaw) === qBase
        || (cSuffix !== null && cSuffix === qBare)
        || (qDashIdx >= 0 && normNum(cRaw) === qBare);
  }

  const qDashIdx = qRaw.lastIndexOf("-");
  const cDashIdx = cRaw.lastIndexOf("-");
  const qNorm    = normNum(qRaw);
  const qBare    = qDashIdx >= 0 ? normNum(qRaw.slice(qDashIdx + 1)) : qNorm;
  const cNorm    = normNum(cRaw);
  const cBase    = cRaw.includes("/") ? normNum(cRaw.split("/")[0]) : cNorm;
  const cSuffix  = cDashIdx >= 0 ? normNum(cRaw.slice(cDashIdx + 1)) : null;

  if (qDashIdx >= 0 && cDashIdx >= 0) {
    return cRaw.slice(0, cDashIdx) === qRaw.slice(0, qDashIdx) && cSuffix === qBare;
  }

  return cNorm === qNorm
      || cBase === qNorm
      || (cSuffix !== null && cSuffix === qNorm)
      || (qDashIdx >= 0 && (cNorm === qBare || cBase === qBare));
}

/* ── Deterministic product image URLs & persistent productId cache ── */

export const PRODUCT_ID_CACHE_KEY = "posProductIdCache";
const MAX_PRODUCT_ID_CACHE_ENTRIES = 25_000;

/** Deterministic TCGplayer product image URL from a numeric productId. */
export function productImageUrl(productId, size = "200x279") {
  const pid = Math.round(Number(productId));
  return pid > 0 ? `https://product-images.tcgplayer.com/fit-in/${size}/${pid}.jpg` : "";
}

const _PL_SLUG_TO_NAME = {
  "magic":                                         "magic",
  "pokemon":                                       "pokemon",
  "one-piece-card-game":                           "one piece card game",
  "riftbound-league-of-legends-trading-card-game": "riftbound league of legends trading card game",
};

/** Normalise a product line name or mp-search slug into a canonical lowercase key. */
export function normProductLine(pl) {
  const low = String(pl ?? "").trim().toLowerCase();
  return _PL_SLUG_TO_NAME[low] ?? low;
}

/** Compact cache key: productLine|setName|cardName|normNum (all lowercase). */
export function productCacheKey(productLine, setName, cardName, num) {
  return `${normProductLine(productLine)}|${String(setName ?? "").trim()}|${String(cardName ?? "").trim()}|${normNum(num)}`.toLowerCase();
}

const _productIdCache = new Map();
let _cacheLoaded      = false;
let _cacheLoadPromise = null;
let _flushTimer       = null;
let _cacheDirty       = false;

/** Load persistent productId cache from chrome.storage.local once per session. */
export function loadProductIdCache() {
  if (_cacheLoaded) return Promise.resolve(_productIdCache);
  if (_cacheLoadPromise) return _cacheLoadPromise;

  _cacheLoadPromise = (async () => {
    try {
      if (typeof chrome !== "undefined" && chrome?.storage?.local) {
        const stored = await chrome.storage.local.get(PRODUCT_ID_CACHE_KEY);
        const obj = stored?.[PRODUCT_ID_CACHE_KEY];
        if (obj && typeof obj === "object") {
          for (const [k, v] of Object.entries(obj)) {
            if (!_productIdCache.has(k) && v && Number(v.productId) > 0) {
              _productIdCache.set(k, {
                productId: Math.round(Number(v.productId)),
                setCode:   typeof v.setCode === "string" ? v.setCode : "",
              });
            }
          }
        }
      }
    } catch { /* storage unavailable (e.g. non-extension test context) */ }
    _cacheLoaded = true;
    return _productIdCache;
  })();

  return _cacheLoadPromise;
}

/** Look up { productId, setCode } in the in-memory productId cache. */
export function getCachedProduct(productLine, setName, cardName, num) {
  const key = productCacheKey(productLine, setName, cardName, num);
  const val = _productIdCache.get(key);
  if (!val) return null;
  // Refresh LRU order
  _productIdCache.delete(key);
  _productIdCache.set(key, val);
  return val;
}

/** Evict oldest entries if cache exceeds MAX_PRODUCT_ID_CACHE_ENTRIES. */
function trimProductIdCache() {
  while (_productIdCache.size > MAX_PRODUCT_ID_CACHE_ENTRIES) {
    const oldest = _productIdCache.keys().next().value;
    if (oldest === undefined) break;
    _productIdCache.delete(oldest);
  }
}

/** Persist any dirty entries to chrome.storage.local immediately. */
export async function flushProductIdCache() {
  if (_flushTimer) {
    clearTimeout(_flushTimer);
    _flushTimer = null;
  }
  await loadProductIdCache();
  if (!_cacheDirty) return;
  _cacheDirty = false;
  trimProductIdCache();
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      await chrome.storage.local.set({
        [PRODUCT_ID_CACHE_KEY]: Object.fromEntries(_productIdCache),
      });
    }
  } catch (e) {
    console.warn("[POS] productId cache flush failed (possible storage quota):", e?.message);
  }
}

/**
 * Write-through update for one or more { productLine, setName, cardName, num, productId, setCode }
 * entries. Debounces storage writes unless flush:true is passed.
 */
export function putCachedProducts(entries, { flush = false } = {}) {
  let changed = false;
  for (const e of entries || []) {
    const pid = Math.round(Number(e?.productId));
    if (!pid || !e.setName || !e.cardName) continue;
    const key = productCacheKey(e.productLine, e.setName, e.cardName, e.num);
    const setCode = typeof e.setCode === "string" ? e.setCode.trim().toUpperCase() : "";
    const prev = _productIdCache.get(key);
    if (!prev || prev.productId !== pid || (!prev.setCode && setCode)) {
      _productIdCache.delete(key);
      _productIdCache.set(key, { productId: pid, setCode: setCode || prev?.setCode || "" });
      changed = true;
    }
  }
  if (changed) {
    trimProductIdCache();
    _cacheDirty = true;
  }
  if (flush && _cacheDirty) {
    flushProductIdCache().catch(() => {});
  } else if (changed && !_flushTimer) {
    _flushTimer = setTimeout(() => {
      _flushTimer = null;
      flushProductIdCache().catch(() => {});
    }, 800);
  }
  return changed;
}

/** Return the in-memory productId cache Map (for inspection/tests). */
export function getProductIdCache() {
  return _productIdCache;
}

/* ── Dynamic TCGplayer variant ↔ POS foilType normalization ─────── */
// Only aliases where TCGplayer's product-details variant string differs from
// the CSV/QL printing label; all other printing names pass through verbatim.
export const VARIANT_TO_POS = {
  "Etched": "Etched Foil",
};

export const POS_TO_VARIANT = {
  "Etched Foil": "Etched",
};

export function toPosFoilType(tcgVariant) {
  const v = String(tcgVariant ?? "").trim();
  if (!v) return "Normal";
  return VARIANT_TO_POS[v] ?? v;
}

export function toTcgVariant(posFoilType) {
  const v = String(posFoilType ?? "").trim();
  if (!v) return "Normal";
  return POS_TO_VARIANT[v] ?? v;
}

/* ── Low-level fetch helpers ────────────────────────────────────── */

export async function qlFetch(path, opts = {}) {
  const { timeoutMs = 15_000, signal = null, maxRetries, ...fetchOpts } = opts;
  const url = QL_BASE + (path.startsWith("/") ? path : "/" + path);
  const headers = { "Content-Type": "application/json", ...(fetchOpts.headers || {}) };
  const method  = (fetchOpts.method || "GET").toUpperCase();
  const retries = maxRetries ?? (method === "GET" ? 2 : 0);

  const r = await fetchWithRetry(
    url,
    { credentials: "include", ...fetchOpts, headers },
    { timeoutMs, maxRetries: retries, signal }
  );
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

export async function storeFetch(path, opts = {}) {
  const { timeoutMs = 20_000, signal = null, maxRetries, ...fetchOpts } = opts;
  const url = STORE_BASE + (path.startsWith("/") ? path : "/" + path);
  const headers = {
    "X-Requested-With": "XMLHttpRequest",
    ...(fetchOpts.headers || {})
  };
  const method  = (fetchOpts.method || "GET").toUpperCase();
  const retries = maxRetries ?? (method === "GET" ? 2 : 0);

  const r = await fetchWithRetry(
    url,
    { credentials: "include", ...fetchOpts, headers },
    { timeoutMs, maxRetries: retries, signal }
  );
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
