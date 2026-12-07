/**
 * thumbnailCache.js — Browser Cache Storage LRU wrapper for card artwork thumbnails
 * (`product-images.tcgplayer.com`, `tcgplayer-cdn.tcgplayer.com`, `cards.scryfall.io`).
 *
 * Returns memoized `blob:` Object URLs on cache hit/fill and falls back cleanly
 * to the original `https://` URL on CORS, offline, or non-CacheStorage errors.
 */

export const THUMBNAIL_CACHE_NAME  = "magickal-pos-thumbnails-v1";
export const MAX_THUMBNAIL_ENTRIES = 1500;

const CACHEABLE_THUMB_HOSTS = new Set([
  "product-images.tcgplayer.com",
  "tcgplayer-cdn.tcgplayer.com",
  "cards.scryfall.io",
]);

const _objectUrlCache = new Map();
const _inFlight       = new Map();
let _writesSincePrune = 0;

/** Returns true when `url` points to a cacheable card image host over HTTPS. */
export function isCacheableThumbnailUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    return parsed.protocol === "https:" && CACHEABLE_THUMB_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Evicts oldest Cache Storage entries once count exceeds `maxEntries`. */
export async function pruneThumbnailCache(maxEntries = MAX_THUMBNAIL_ENTRIES, {
  cachesApi = globalThis.caches,
  urlApi    = globalThis.URL,
} = {}) {
  if (!cachesApi || typeof cachesApi.open !== "function") return 0;
  try {
    const cache = await cachesApi.open(THUMBNAIL_CACHE_NAME);
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return 0;
    const toRemove = keys.slice(0, keys.length - maxEntries);
    await Promise.all(toRemove.map(async req => {
      const url = typeof req === "string" ? req : req?.url;
      if (url && _objectUrlCache.has(url)) {
        try { urlApi?.revokeObjectURL?.(_objectUrlCache.get(url)); } catch { /* ignore */ }
        _objectUrlCache.delete(url);
      }
      await cache.delete(req);
    }));
    return toRemove.length;
  } catch {
    return 0;
  }
}

/** Clears the thumbnail Cache Storage bucket and revokes memoized Object URLs. */
export async function clearThumbnailCache({
  cachesApi = globalThis.caches,
  urlApi    = globalThis.URL,
} = {}) {
  for (const objUrl of _objectUrlCache.values()) {
    try { urlApi?.revokeObjectURL?.(objUrl); } catch { /* ignore */ }
  }
  _objectUrlCache.clear();
  _inFlight.clear();
  if (!cachesApi || typeof cachesApi.delete !== "function") return false;
  try {
    return await cachesApi.delete(THUMBNAIL_CACHE_NAME);
  } catch {
    return false;
  }
}

/**
 * Resolves a cacheable card image URL to a memoized `blob:` Object URL backed by
 * Chrome Cache Storage, or falls back to the original URL on any failure.
 */
export async function getCachedThumbnailObjectUrl(url, {
  fetchFn   = globalThis.fetch,
  cachesApi = globalThis.caches,
  urlApi    = globalThis.URL,
} = {}) {
  if (!isCacheableThumbnailUrl(url)) return url;
  if (_objectUrlCache.has(url)) return _objectUrlCache.get(url);
  if (!cachesApi || typeof cachesApi.open !== "function" || typeof urlApi?.createObjectURL !== "function") {
    return url;
  }
  if (_inFlight.has(url)) return _inFlight.get(url);

  const task = (async () => {
    try {
      const cache = await cachesApi.open(THUMBNAIL_CACHE_NAME);
      let resp = await cache.match(url);
      if (!resp) {
        if (typeof fetchFn !== "function") return url;
        const netResp = await fetchFn(url, { mode: "cors", credentials: "omit" });
        if (!netResp || !netResp.ok) return url;
        await cache.put(url, netResp.clone());
        resp = netResp;
        _writesSincePrune++;
        if (_writesSincePrune >= 50) {
          _writesSincePrune = 0;
          pruneThumbnailCache(MAX_THUMBNAIL_ENTRIES, { cachesApi, urlApi }).catch(() => {});
        }
      }
      const blob = await resp.blob();
      if (!blob || !(blob.size > 0)) return url;
      const objUrl = urlApi.createObjectURL(blob);
      _objectUrlCache.set(url, objUrl);
      return objUrl;
    } catch {
      return url;
    } finally {
      _inFlight.delete(url);
    }
  })();

  _inFlight.set(url, task);
  return task;
}
