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
  if (!identifiers?.length) return [];
  const cards = [];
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
      if (!r.ok) continue;
      // eslint-disable-next-line no-await-in-loop
      const data = await r.json();
      if (Array.isArray(data?.data)) cards.push(...data.data);
    } catch { /* ignore / aborted */ }
  }
  return cards;
}

export function scryfallImageUrl(sfCard) {
  if (!sfCard) return "";
  if (sfCard.image_uris)                  return sfCard.image_uris.normal ?? "";
  if (sfCard.card_faces?.[0]?.image_uris) return sfCard.card_faces[0].image_uris.normal ?? "";
  return "";
}
