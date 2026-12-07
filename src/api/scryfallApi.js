/**
 * scryfallApi.js — Scryfall (api.scryfall.com) card & set lookup helpers
 *
 * All outbound requests pass through `scryfallLimiter` (sequential, ≥110 ms
 * spacing) in strict accordance with Scryfall's 50–100 ms / ≤10 req/s policy.
 */
import { fetchWithRetry, scryfallLimiter, stripLeadingZeros } from "./httpHelpers.js";

let _setsCache = null;
let _setsPromise = null;
const _setNameByCodeCache = new Map();

/**
 * Look up a single MTG card by Scryfall set code + collector number.
 * Returns the raw Scryfall card object on success, null on any error.
 */
export async function scryfallCardLookup(setCode, collectorNumber, { signal = null } = {}) {
  if (!setCode || !collectorNumber) return null;
  const set    = setCode.toLowerCase().trim();
  const rawNum = collectorNumber.toString().trim();
  // Strip modern printed "/total" denominator (e.g., "0125/0281" → "125") for Scryfall URLs
  const base   = rawNum.includes("/") ? rawNum.split("/")[0].trim() : rawNum;
  const num    = stripLeadingZeros(base) || base;
  try {
    const r = await fetchWithRetry(
      `https://api.scryfall.com/cards/${encodeURIComponent(set)}/${encodeURIComponent(num)}`,
      { headers: { Accept: "application/json" } },
      { timeoutMs: 8000, maxRetries: 1, signal, limiter: scryfallLimiter }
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
 * Checks the memoized sets catalogue first (0 API calls when already loaded).
 */
export async function scryfallSetLookup(setCode, { signal = null } = {}) {
  if (!setCode) return "";
  const code = setCode.toLowerCase().trim();
  if (_setNameByCodeCache.has(code)) return _setNameByCodeCache.get(code);
  if (_setsCache) {
    const hit = _setsCache.find(s => s.code.toLowerCase() === code);
    if (hit) {
      _setNameByCodeCache.set(code, hit.name);
      return hit.name;
    }
  }
  try {
    const r = await fetchWithRetry(
      `https://api.scryfall.com/sets/${encodeURIComponent(code)}`,
      { headers: { Accept: "application/json" } },
      { timeoutMs: 8000, maxRetries: 1, signal, limiter: scryfallLimiter }
    );
    if (!r.ok) return "";
    const data = await r.json();
    const name = data.name ?? "";
    if (name) _setNameByCodeCache.set(code, name);
    return name;
  } catch {
    return "";
  }
}

/**
 * Fetch the full Scryfall sets catalogue and return a lightweight array.
 * Memoised + in-flight deduplicated for the lifetime of the page.
 */
export async function fetchScryfallSets() {
  if (_setsCache) return _setsCache;
  if (_setsPromise) return _setsPromise;

  _setsPromise = (async () => {
    try {
      const r = await fetchWithRetry(
        "https://api.scryfall.com/sets",
        { headers: { Accept: "application/json" } },
        { timeoutMs: 15_000, maxRetries: 1, limiter: scryfallLimiter }
      );
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      _setsCache = (data.data ?? []).map(s => ({
        code: s.code.toUpperCase(),
        name: s.name,
        type: s.set_type,
      }));
      for (const s of _setsCache) {
        _setNameByCodeCache.set(s.code.toLowerCase(), s.name);
      }
      return _setsCache;
    } catch (e) {
      console.warn("[scryfall] fetchScryfallSets failed:", e.message);
      return [];
    } finally {
      _setsPromise = null;
    }
  })();

  return _setsPromise;
}

/**
 * Search the Scryfall card catalog (unique=prints, newest first).
 * Rate-limited via scryfallLimiter; returns [] on error or abort.
 */
export async function scryfallSearch(query, { signal = null } = {}) {
  if (!query) return [];
  try {
    const url = new URL("https://api.scryfall.com/cards/search");
    url.searchParams.set("q",      query);
    url.searchParams.set("unique", "prints");
    url.searchParams.set("order",  "released");
    const r = await fetchWithRetry(
      url.toString(),
      { headers: { Accept: "application/json" } },
      { timeoutMs: 8000, maxRetries: 1, signal, limiter: scryfallLimiter }
    );
    if (!r.ok) return [];
    const data = await r.json();
    return data.data ?? [];
  } catch {
    return [];
  }
}

/**
 * Batch-lookup up to 75 specific MTG printings per request via Scryfall's
 * POST /cards/collection endpoint (dramatically friendlier on rate limits than
 * firing one /cards/search per card name).
 * identifiers: Array<{ set, collector_number } | { name, set? }>
 */
export async function scryfallCollectionLookup(identifiers, { signal = null } = {}) {
  const { data } = await scryfallCollectionLookupDetailed(identifiers, { signal });
  return data;
}

/**
 * Batch-lookup up to 75 specific MTG printings per request via Scryfall's
 * POST /cards/collection endpoint, returning both matched cards and `notFound` items
 * plus chunk progress callbacks.
 */
export async function scryfallCollectionLookupDetailed(
  identifiers,
  { signal = null, onProgress = null } = {}
) {
  if (!identifiers?.length) return { data: [], notFound: [] };
  const data     = [];
  const notFound = [];
  for (let i = 0; i < identifiers.length; i += 75) {
    if (signal?.aborted) break;
    const chunk = identifiers.slice(i, i + 75);
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await fetchWithRetry(
        "https://api.scryfall.com/cards/collection",
        {
          method:  "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body:    JSON.stringify({ identifiers: chunk }),
        },
        { timeoutMs: 10_000, maxRetries: 1, signal, limiter: scryfallLimiter }
      );
      if (r.ok) {
        // eslint-disable-next-line no-await-in-loop
        const json = await r.json();
        if (Array.isArray(json?.data)) data.push(...json.data);
        if (Array.isArray(json?.not_found)) notFound.push(...json.not_found);
      }
    } catch { /* ignore / aborted */ }
    onProgress?.({
      done:  Math.min(i + chunk.length, identifiers.length),
      total: identifiers.length,
      found: data.length,
    });
  }
  return { data, notFound };
}

export function scryfallImageUrl(sfCard) {
  if (!sfCard) return "";
  if (sfCard.image_uris)                  return sfCard.image_uris.normal ?? "";
  if (sfCard.card_faces?.[0]?.image_uris) return sfCard.card_faces[0].image_uris.normal ?? "";
  return "";
}

/**
 * Fetches Scryfall bulk-data manifest metadata (e.g. `default-cards`) including
 * `updatedAt` and the `.jsonl.gz` download URL on `data.scryfall.io`.
 */
export async function fetchScryfallBulkMeta(type = "default-cards", { signal = null } = {}) {
  const r = await fetchWithRetry(
    `https://api.scryfall.com/bulk-data/${encodeURIComponent(type)}`,
    { headers: { Accept: "application/json" } },
    { timeoutMs: 15_000, maxRetries: 1, signal, limiter: scryfallLimiter }
  );
  if (!r.ok) throw new Error(`Scryfall bulk-data HTTP ${r.status}`);
  const d = await r.json();
  return {
    updatedAt:      d.updated_at || "",
    downloadUrl:    d.jsonl_download_uri || d.download_uri || "",
    compressedSize: Number(d.compressed_size) || 0,
  };
}

/**
 * Streams a Scryfall `.jsonl` / `.jsonl.gz` bulk file line by line using native
 * `DecompressionStream("gzip")` + `TextDecoderStream()` without holding the whole
 * uncompressed payload in memory.
 */
export async function streamScryfallBulkJsonl(
  downloadUrl,
  onCard,
  { signal = null, onProgress = null } = {}
) {
  if (!downloadUrl) throw new Error("Missing Scryfall bulk download URL");
  const r = await fetchWithRetry(
    downloadUrl,
    { headers: { Accept: "application/octet-stream, application/json" } },
    { timeoutMs: 120_000, maxRetries: 1, signal }
  );
  if (!r.ok) throw new Error(`Scryfall bulk download HTTP ${r.status}`);
  if (!r.body) throw new Error("Response body stream unavailable");

  const isRawGzip = /\.gz(?:\?|$)/i.test(downloadUrl)
    && !/gzip/i.test(r.headers.get("content-encoding") || "");

  let stream = r.body;
  if (isRawGzip && typeof DecompressionStream !== "undefined") {
    stream = stream.pipeThrough(new DecompressionStream("gzip"));
  }
  const textStream = stream.pipeThrough(new TextDecoderStream());
  const reader = textStream.getReader();

  let buffer = "";
  let parsed = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;

      let nlIdx = buffer.indexOf("\n");
      while (nlIdx !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (line) {
          try {
            onCard(JSON.parse(line));
            parsed++;
            if (parsed % 2500 === 0) onProgress?.({ parsed });
          } catch { /* skip malformed line */ }
        }
        nlIdx = buffer.indexOf("\n");
      }
    }

    const tail = buffer.trim();
    if (tail) {
      try {
        onCard(JSON.parse(tail));
        parsed++;
      } catch { /* skip trailing fragment */ }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  onProgress?.({ parsed });
  return { parsed };
}
