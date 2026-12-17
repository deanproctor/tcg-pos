/**
 * edhrecApi.js — EDHREC top-cards staple list sync.
 *
 * Fetches EDHREC's "Top Cards" page (past 2 years, all colours) using their
 * RSC endpoint (?_rsc=1) which returns server-rendered text including card
 * names, rank order, and inclusion percentages.
 *
 * Returns a Map<lowercase name, { rank: number, inclusion: number|null }>.
 * Data is cached in IndexedDB for 7 days.
 */

import { idbGet, idbSet, IDB_KEYS } from "./idbCache.js";

const EDHREC_TOP_URL = "https://edhrec.com/top";
const PAGES_TO_FETCH = 3;                            // top ~300 cards
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;    // 7 days

/** Lowercase + trim, matching the normalization used in mtgMetaCache. */
function normName(name) {
  return String(name ?? "").trim().toLowerCase();
}

/**
 * Parses the raw RSC (text/x-component) response from EDHREC's top-cards page.
 *
 * Next.js App Router RSC streams the component tree as JSON rows.  Card data
 * is embedded as props on React components, so the stream contains fragments
 * like `"name":"Sol Ring","inclusion":0.83` somewhere inside a larger JSON blob.
 *
 * We try three strategies in order, stopping at the first one that yields cards:
 *
 *   1. JSON objects with `"name"` + `"inclusion"` fields (EDHREC's data model)
 *   2. Same but reversed field order
 *   3. Slug URLs `/cards/sol-ring` ordered by first appearance (rank only, no %)
 *
 * @param {string} text  raw RSC wire text
 * @returns {Map<string, {rank:number, inclusion:number|null}>}
 */
function parseEdhrecRscText(text) {
  const result = new Map();

  // ── Strategy 1 & 2: find {"name":"Card Name","inclusion":0.83} in the RSC JSON ─
  // EDHREC stores inclusion as a decimal 0–1 (0.83 = 83%).
  // We look in a 300-char window around each "inclusion" hit for a "name" value.

  const inclusionRe = /"inclusion"\s*:\s*(0\.\d{1,4})/g;
  let m;
  while ((m = inclusionRe.exec(text)) !== null) {
    const rawPct  = parseFloat(m[1]);
    const pct     = rawPct <= 1 ? Math.round(rawPct * 100) : Math.round(rawPct);
    const start   = Math.max(0, m.index - 300);
    const end     = Math.min(text.length, m.index + 300);
    const window  = text.slice(start, end);

    // Try "name" first, then "sanitized_name" as fallback
    const nameM   =
      window.match(/"name"\s*:\s*"([^"]{2,70})"/)  ||
      window.match(/"label"\s*:\s*"([^"]{2,70})"/);
    if (!nameM) continue;

    const norm = normName(nameM[1]);
    if (!norm || result.has(norm)) continue;
    result.set(norm, { rank: result.size + 1, inclusion: pct });
  }

  // ── Strategy 3: slug URLs ordered by first appearance (no inclusion %) ────
  // This fires only when strategies 1/2 found nothing (i.e. format changed).
  if (result.size === 0) {
    const slugRe = /\/cards\/([a-z0-9][a-z0-9'-]{1,60})/g;
    while ((m = slugRe.exec(text)) !== null) {
      // Convert slug back to approximate name: "sol-ring" → "sol ring"
      // (apostrophes are lost but most names still match the inventory normalization)
      const norm = m[1].replace(/-/g, " ").toLowerCase();
      if (!norm || result.has(norm)) continue;
      result.set(norm, { rank: result.size + 1, inclusion: null });
    }
  }

  return result;
}

/**
 * Fetches one page of EDHREC's top-cards list using the RSC text endpoint.
 * Returns an empty Map silently on any network/parse failure.
 *
 * @param {number}      pageNum
 * @param {AbortSignal} [signal]
 * @returns {Promise<Map<string, {rank:number, inclusion:number|null}>>}
 */
async function fetchEdhrecPage(pageNum, { signal = null } = {}) {
  const url = pageNum <= 1
    ? `${EDHREC_TOP_URL}?_rsc=1`
    : `${EDHREC_TOP_URL}?page=${pageNum}&_rsc=1`;
  try {
    const r = await fetch(url, {
      headers: {
        "Accept":          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "RSC":             "1",
      },
      signal,
    });
    if (!r.ok) return new Map();
    const text = await r.text();
    // Temporary diagnostic: log the first 600 chars so we can inspect the wire format.
    // Remove this once the parser is confirmed working.
    if (pageNum === 1) {
      console.debug("[edhrecApi] RSC response sample (first 600 chars):\n", text.slice(0, 600));
    }
    const parsed = parseEdhrecRscText(text);
    if (pageNum === 1) {
      console.debug(`[edhrecApi] Parser found ${parsed.size} cards on page 1`);
    }
    return parsed;
  } catch {
    return new Map();
  }
}

/**
 * Returns a `Map<string, {rank:number, inclusion:number|null}>` covering
 * the top ~300 Commander staples (3 pages × ~100 cards each).
 *
 * Loads from the IndexedDB cache unless stale or `forceRefresh` is true.
 *
 * @param {object}      [opts]
 * @param {boolean}     [opts.forceRefresh=false]
 * @param {number}      [opts.ttlMs]           Cache TTL in ms (default 7 days)
 * @param {function}    [opts.onProgress]      Called as ({ done, total })
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<Map<string, {rank:number, inclusion:number|null}>>}
 */
export async function getEdhrecStapleNames({
  forceRefresh = false,
  ttlMs        = DEFAULT_TTL_MS,
  onProgress   = null,
  signal       = null,
} = {}) {
  // ── Cache hit ──────────────────────────────────────────────────────────────
  if (!forceRefresh) {
    const cached = await idbGet(IDB_KEYS.EDHREC_STAPLES).catch(() => null);
    if (cached?.entries && Array.isArray(cached.entries) && cached.fetchedAt) {
      if (Date.now() - cached.fetchedAt < ttlMs) {
        return new Map(cached.entries.map(([n, r, inc]) => [n, { rank: r, inclusion: inc }]));
      }
    }
  }

  // ── Fetch pages in parallel ────────────────────────────────────────────────
  onProgress?.({ done: 0, total: PAGES_TO_FETCH });

  // Pages 2+ must have sequential ranks continuing from page 1.
  // Fetch sequentially so we can offset the ranks correctly.
  const merged = new Map();
  for (let p = 1; p <= PAGES_TO_FETCH; p++) {
    const pageMap = await fetchEdhrecPage(p, { signal });
    const pageOffset = merged.size;    // rank on page N continues from previous pages
    for (const [name, { rank, inclusion }] of pageMap) {
      if (!merged.has(name)) {
        merged.set(name, { rank: rank + pageOffset, inclusion });
      }
    }
    onProgress?.({ done: p, total: PAGES_TO_FETCH });
  }

  // ── Persist ────────────────────────────────────────────────────────────────
  if (merged.size > 0) {
    await idbSet(IDB_KEYS.EDHREC_STAPLES, {
      entries:   [...merged].map(([n, { rank, inclusion }]) => [n, rank, inclusion]),
      fetchedAt: Date.now(),
    }).catch(() => {});
  }

  return merged;
}
