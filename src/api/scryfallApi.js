/** scryfallApi.js — Scryfall (api.scryfall.com) card & set lookup helpers */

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
 * Fetch the full Scryfall sets catalogue and return a lightweight array.
 * Used at startup to build a code↔name lookup table (for inventory set-code
 * resolution) and to power the set-code typeahead in the search bar.
 *
 * Result shape: Array<{ code: string, name: string, type: string }>
 *   code  — uppercase set abbreviation, e.g. "LTR"
 *   name  — full English name, e.g. "The Lord of the Rings: Tales of Middle-earth"
 *   type  — Scryfall set_type, e.g. "expansion" | "commander" | "masters" | …
 *
 * Returns [] on any network or parse error (non-blocking at call site).
 * The result is memoised for the lifetime of the page — sets never change mid-session.
 */
let _setsCache = null;
export async function fetchScryfallSets() {
  if (_setsCache) return _setsCache;
  try {
    const ctrl = new AbortController();
    const tid  = setTimeout(() => ctrl.abort(), 15_000);
    const r    = await fetch("https://api.scryfall.com/sets",
                             { headers: { Accept: "application/json" }, signal: ctrl.signal });
    clearTimeout(tid);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    _setsCache = (data.data ?? []).map(s => ({
      code: s.code.toUpperCase(),
      name: s.name,
      type: s.set_type,
    }));
    return _setsCache;
  } catch (e) {
    console.warn("[scryfall] fetchScryfallSets failed:", e.message);
    return [];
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
