/**
 * mtgMetaCache.js — ID-based MTG metadata cache for Card Displays & Banlist Alerts.
 *
 * Joins Magic: The Gathering inventory exclusively by exact `tcgplayerId`:
 *   1. Scryfall `default-cards` bulk stream (`data.scryfall.io`) keyed by
 *      `tcgplayer_id` and `tcgplayer_etched_id` (colors, color identity, legalities).
 *   2. TCGplayer's own `customAttributes.color` (from mp-search-api) for products
 *      Scryfall doesn't tag with a `tcgplayer_id` (e.g. tokens & double-sided tokens).
 *
 * Zero string-splitting or card-name regex guessing.
 */
import { idbGet, idbSet, IDB_KEYS } from "./idbCache.js";
import { fetchScryfallBulkMeta, streamScryfallBulkJsonl } from "./scryfallApi.js";
import { fetchMpProductColors } from "./qlApi.js";

export const TRACKED_MTG_FORMATS = [
  "standard", "pioneer", "modern", "legacy", "vintage", "commander", "pauper",
];

export const MTG_COLOR_BUCKETS = [
  { key: "black",      label: "Black",       code: "B" },
  { key: "white",      label: "White",       code: "W" },
  { key: "blue",       label: "Blue",        code: "U" },
  { key: "green",      label: "Green",       code: "G" },
  { key: "red",        label: "Red",         code: "R" },
  { key: "multicolor", label: "Multi-Color", code: "M" },
  { key: "colorless",  label: "Colorless",   code: "C" },
  { key: "land",       label: "Land",        code: "L" },
];

const COLOR_KEY_BY_CODE = {
  B: "black",
  W: "white",
  U: "blue",
  G: "green",
  R: "red",
};

const VALID_CODES = new Set(["W", "U", "B", "R", "G"]);
const LEGAL_TO_CHAR = {
  legal:      "l",
  banned:     "b",
  restricted: "r",
  not_legal:  "n",
};
const CHAR_TO_LEGAL = {
  l: "legal",
  b: "banned",
  r: "restricted",
  n: "not_legal",
};

const STORE_VERSION = 5;

function makeEmptyStore() {
  return {
    version:        STORE_VERSION,
    bulkUpdatedAt:  "",
    lastCheckedAt:  0,
    byPid:          {},
    byName:         {},
    tcgColorsByPid: {},
  };
}

let _store          = makeEmptyStore();
let _banlistChanges = [];
let _cacheLoaded    = false;
let _loadPromise    = null;
let _tcgPersistTimer = null;

/** Simple lowercase key normalizer (no regex stripping). */
export function normMtgNameKey(name) {
  return String(name ?? "").trim().toLowerCase();
}

/** Extracts Scryfall card color codes, falling back to front face for DFCs/split cards. */
export function extractScryfallColors(sfCard) {
  if (!sfCard) return [];
  if (Array.isArray(sfCard.colors)) return sfCard.colors.slice();
  if (Array.isArray(sfCard.card_faces?.[0]?.colors)) {
    return sfCard.card_faces[0].colors.slice();
  }
  return [];
}

/** Packs a Scryfall card into a compact 5-element tuple `[colors, identity, legalities, typeFlags, typeLine]`. */
export function packScryfallTuple(sfCard) {
  const colors = extractScryfallColors(sfCard)
    .map(c => String(c || "").toUpperCase())
    .filter(c => VALID_CODES.has(c));
  const identity = (Array.isArray(sfCard?.color_identity) ? sfCard.color_identity : [])
    .map(c => String(c || "").toUpperCase())
    .filter(c => VALID_CODES.has(c));
  const rawLeg = sfCard?.legalities || {};
  const legalStr = TRACKED_MTG_FORMATS
    .map(fmt => LEGAL_TO_CHAR[rawLeg[fmt]] || "n")
    .join("");
  const typeLine = String(sfCard?.type_line || sfCard?.card_faces?.[0]?.type_line || "");
  const typeFlags = typeLine.includes("Land") ? "L" : "";
  return [
    [...new Set(colors)].join(""),
    [...new Set(identity)].join(""),
    legalStr,
    typeFlags,
    typeLine,       // tuple[4] — full type line for themed displays & subtype search
  ];
}

/** Unpacks a 5-element tuple `[colors, identity, legalities, typeFlags, typeLine]` into a metadata object. */
export function unpackMetaTuple(tuple) {
  if (!Array.isArray(tuple) || tuple.length < 3) return null;
  const parseCodes = s => String(s || "").split("").filter(c => VALID_CODES.has(c));
  const legalities = {};
  const legStr = String(tuple[2] || "");
  for (let i = 0; i < TRACKED_MTG_FORMATS.length; i++) {
    legalities[TRACKED_MTG_FORMATS[i]] = CHAR_TO_LEGAL[legStr[i]] || "not_legal";
  }
  return {
    colors:        parseCodes(tuple[0]),
    colorIdentity: parseCodes(tuple[1]),
    legalities,
    isLand:        tuple[3] === "L",
    typeLine:      String(tuple[4] || ""),   // full Scryfall type_line
  };
}

/**
 * Classifies an MTG card metadata record into one of the 8 display buckets
 * (`black`, `white`, `blue`, `green`, `red`, `multicolor`, `colorless`, `land`),
 * or `unclassified` when metadata is missing.
 */
export function classifyMtgColor(meta, { mode = "color" } = {}) {
  if (!meta) return "unclassified";
  if (meta.isLand) return "land";
  const cols = mode === "identity"
    ? (Array.isArray(meta.colorIdentity) ? meta.colorIdentity : [])
    : (Array.isArray(meta.colors) ? meta.colors : []);
  if (cols.length === 0) return "colorless";
  if (cols.length > 1) return "multicolor";
  return COLOR_KEY_BY_CODE[String(cols[0]).toUpperCase()] || "colorless";
}

/**
 * Compares previous vs newly fetched format legalities and returns diff events
 * whenever a format enters or leaves `"banned"` or `"restricted"`.
 */
export function extractBanlistDiff(prevLegalities, nextLegalities, cardName, now = Date.now(), tcgplayerId = 0) {
  if (!prevLegalities || !nextLegalities) return [];
  const diffs = [];
  const keyName = normMtgNameKey(cardName);
  for (const fmt of TRACKED_MTG_FORMATS) {
    const prev = prevLegalities[fmt] || "not_legal";
    const next = nextLegalities[fmt] || "not_legal";
    if (prev === next) continue;
    const isPrevRestrictedOrBanned = prev === "banned" || prev === "restricted";
    const isNextRestrictedOrBanned = next === "banned" || next === "restricted";
    if (!isPrevRestrictedOrBanned && !isNextRestrictedOrBanned) continue;
    diffs.push({
      id:         `${tcgplayerId || keyName}|${fmt}|${prev}->${next}`,
      tcgplayerId: Number(tcgplayerId) || 0,
      cardName:   String(cardName || ""),
      format:     fmt,
      from:       prev,
      to:         next,
      direction:  isNextRestrictedOrBanned ? "banned" : "unbanned",
      detectedAt: now,
    });
  }
  return diffs;
}

/** Loads cached v3 MTG metadata and banlist diffs from IndexedDB once. */
export async function loadMtgMetaCache() {
  if (_cacheLoaded) {
    return { metaByKey: _store, banlistChanges: _banlistChanges };
  }
  if (_loadPromise) return _loadPromise;

  _loadPromise = (async () => {
    try {
      const [metaSnap, banSnap] = await Promise.all([
        idbGet(IDB_KEYS.MTG_CARD_META),
        idbGet(IDB_KEYS.BANLIST_CHANGES),
      ]);
      if (metaSnap && typeof metaSnap === "object" && metaSnap.version === STORE_VERSION) {
        _store = {
          version:        STORE_VERSION,
          bulkUpdatedAt:  String(metaSnap.bulkUpdatedAt || ""),
          lastCheckedAt:  Number(metaSnap.lastCheckedAt) || 0,
          byPid:          metaSnap.byPid && typeof metaSnap.byPid === "object" ? metaSnap.byPid : {},
          byName:         metaSnap.byName && typeof metaSnap.byName === "object" ? metaSnap.byName : {},
          tcgColorsByPid: metaSnap.tcgColorsByPid && typeof metaSnap.tcgColorsByPid === "object" ? metaSnap.tcgColorsByPid : {},
        };
      } else {
        _store = makeEmptyStore();
      }
      if (Array.isArray(banSnap)) {
        _banlistChanges = banSnap;
      } else if (Array.isArray(banSnap?.changes)) {
        _banlistChanges = banSnap.changes;
      }
    } catch { /* ignore IDB failures */ }
    _cacheLoaded = true;
    _loadPromise = null;
    return { metaByKey: _store, banlistChanges: _banlistChanges };
  })();

  return _loadPromise;
}

async function persistMtgMetaCache() {
  await Promise.all([
    idbSet(IDB_KEYS.MTG_CARD_META, _store),
    idbSet(IDB_KEYS.BANLIST_CHANGES, { changes: _banlistChanges, ts: Date.now() }),
  ]);
}

/**
 * Records TCGplayer `customAttributes.color` arrays keyed by exact `productId`.
 * Called opportunistically during seller catalog syncs so non-Scryfall items
 * (like tokens & double-sided tokens) have instant color metadata.
 */
export function recordTcgProductColors(items) {
  if (!Array.isArray(items) || !items.length) return false;
  let changed = false;
  for (const it of items) {
    const pid = Math.round(Number(it?.productId));
    if (!(pid > 0) || !Array.isArray(it?.colors)) continue;
    const codeStr = [...new Set(
      it.colors.map(c => String(c || "").toUpperCase()).filter(c => VALID_CODES.has(c))
    )].join("");
    const key = String(pid);
    if (_store.tcgColorsByPid[key] !== codeStr) {
      _store.tcgColorsByPid[key] = codeStr;
      changed = true;
    }
  }
  if (changed && !_tcgPersistTimer) {
    _tcgPersistTimer = setTimeout(() => {
      _tcgPersistTimer = null;
      idbSet(IDB_KEYS.MTG_CARD_META, _store).catch(() => {});
    }, 1000);
  }
  return changed;
}

/**
 * Looks up MTG metadata for an inventory entry or card name from either the v3
 * ID-keyed store OR a plain Map/object (e.g. in unit tests).
 */
export function lookupMtgMeta(metaStore, entryOrName) {
  if (!metaStore || !entryOrName) return null;

  const pid = typeof entryOrName === "object"
    ? Math.round(Number(entryOrName.tcgplayerId))
    : 0;
  const rawName = typeof entryOrName === "string"
    ? entryOrName
    : (entryOrName.cardName || entryOrName.rawProductName || "");
  const nameKey = normMtgNameKey(rawName);

  // V3 store lookup: exact productId first, then TCGplayer color cache, then exact name if no pid
  if (metaStore.version === STORE_VERSION || (metaStore.byPid && typeof metaStore.byPid === "object")) {
    if (pid > 0) {
      const pidTuple = metaStore.byPid?.[String(pid)];
      if (pidTuple) return unpackMetaTuple(pidTuple);

      const tcgStr = metaStore.tcgColorsByPid?.[String(pid)];
      if (tcgStr !== undefined) {
        const cols = String(tcgStr).split("").filter(c => VALID_CODES.has(c));
        return {
          colors:        cols,
          colorIdentity: cols,
          legalities:    null,
          source:        "tcgplayer",
        };
      }
      // Also allow exact Scryfall name fallback if productId didn't match Scryfall
      // (e.g. an unlisted/untagged printing of a normal card)
      if (nameKey && metaStore.byName?.[nameKey]) {
        return unpackMetaTuple(metaStore.byName[nameKey]);
      }
      return null;
    }

    if (nameKey && metaStore.byName?.[nameKey]) {
      return unpackMetaTuple(metaStore.byName[nameKey]);
    }
    return null;
  }

  // Legacy Map / plain-object lookup support (used by unit tests)
  const get = k => (metaStore instanceof Map ? metaStore.get(k) : metaStore[k]);
  if (pid > 0) {
    const byId = get(String(pid));
    if (byId) return byId;
  }
  return nameKey ? (get(nameKey) || null) : null;
}

/** Looks up cached MTG metadata for an entry or card name. */
export function getMtgMeta(entryOrName) {
  return lookupMtgMeta(_store, entryOrName);
}

export function getAllMtgMetaMap() {
  return _store;
}

export function getBanlistChanges() {
  return _banlistChanges.slice();
}

export async function dismissBanlistChange(id) {
  _banlistChanges = _banlistChanges.filter(c => c.id !== id);
  await idbSet(IDB_KEYS.BANLIST_CHANGES, { changes: _banlistChanges, ts: Date.now() });
}

export async function clearBanlistChanges() {
  _banlistChanges = [];
  await idbSet(IDB_KEYS.BANLIST_CHANGES, { changes: [], ts: Date.now() });
}

function isMtgSingleEntry(entry) {
  const pl = String(entry?.productLine || "").trim().toLowerCase();
  if (!pl.startsWith("magic")) return false;
  const cond = String(entry?.condition || "").trim().toLowerCase();
  if (cond === "unopened") return false;
  return true;
}

/**
 * Syncs MTG metadata strictly by ID:
 *   1. Downloads & streams Scryfall's `default-cards` bulk JSONL (`data.scryfall.io`)
 *      when missing, stale, or updated, indexing every card by `tcgplayer_id` &
 *      `tcgplayer_etched_id` (plus exact `name` fallback for un-IDed entries).
 *   2. For any in-stock MTG `tcgplayerId` absent from Scryfall's bulk ID index
 *      (such as tokens & double-sided tokens), fetches TCGplayer's exact
 *      `customAttributes.color` via `fetchMpProductColors(pid)`.
 */
export async function syncMtgMetadataForEntries(
  entries,
  {
    forceRefresh = false,
    ttlMs        = 7 * 24 * 60 * 60 * 1000,
    signal       = null,
    onProgress   = null,
  } = {}
) {
  await loadMtgMetaCache();
  const now = Date.now();

  const mtgEntries = (entries || []).filter(isMtgSingleEntry);
  const hasBulk = Boolean(_store.bulkUpdatedAt && Object.keys(_store.byPid).length > 0);
  const bulkStale = !hasBulk || !(_store.lastCheckedAt > 0) || (now - _store.lastCheckedAt) > ttlMs;

  let bulkParsed = 0;
  const newBanChanges = [];
  const existingChangeIds = new Set(_banlistChanges.map(c => c.id));

  // Phase 1: Scryfall Bulk Sync (`default-cards` -> exact tcgplayer_id index)
  if (forceRefresh || bulkStale) {
    onProgress?.({ phase: "bulk_meta" });
    const bulkMeta = await fetchScryfallBulkMeta("default-cards", { signal });
    const needsDownload = !hasBulk || forceRefresh || (bulkMeta.updatedAt && bulkMeta.updatedAt !== _store.bulkUpdatedAt);

    if (needsDownload) {
      const nextByPid  = {};
      const nextByName = {};

      const streamRes = await streamScryfallBulkJsonl(
        bulkMeta.downloadUrl,
        sfCard => {
          const tuple = packScryfallTuple(sfCard);
          const pid = Math.round(Number(sfCard?.tcgplayer_id));
          if (pid > 0) nextByPid[String(pid)] = tuple;
          const etchedPid = Math.round(Number(sfCard?.tcgplayer_etched_id));
          if (etchedPid > 0) nextByPid[String(etchedPid)] = tuple;

          const nameLow = normMtgNameKey(sfCard?.name);
          if (nameLow && !nextByName[nameLow]) {
            nextByName[nameLow] = tuple;
          }
        },
        {
          signal,
          onProgress: p => onProgress?.({ phase: "bulk", parsed: p.parsed }),
        }
      );
      bulkParsed = streamRes.parsed;

      // Detect banlist transitions against previous byPid snapshot for in-stock MTG SKUs
      if (hasBulk) {
        const checkedPids = new Set();
        for (const e of mtgEntries) {
          const pid = Math.round(Number(e.tcgplayerId));
          if (!(pid > 0) || checkedPids.has(pid)) continue;
          checkedPids.add(pid);

          const prevTuple = _store.byPid[String(pid)];
          const nextTuple = nextByPid[String(pid)];
          if (!prevTuple || !nextTuple) continue;

          const prevMeta = unpackMetaTuple(prevTuple);
          const nextMeta = unpackMetaTuple(nextTuple);
          const cardName = e.cardName || e.rawProductName || "";
          const diffs = extractBanlistDiff(
            prevMeta?.legalities,
            nextMeta?.legalities,
            cardName,
            now,
            pid
          );
          for (const d of diffs) {
            if (!existingChangeIds.has(d.id)) {
              existingChangeIds.add(d.id);
              newBanChanges.push(d);
            }
          }
        }
      }

      _store.byPid         = nextByPid;
      _store.byName        = nextByName;
      _store.bulkUpdatedAt = bulkMeta.updatedAt || new Date(now).toISOString();
    }
    _store.lastCheckedAt = now;
  }

  // Phase 2: TCGplayer exact productId color backfill for items Scryfall doesn't tag (tokens, etc.)
  const missingTcgColorPids = [];
  const seenMissingPid = new Set();
  for (const e of mtgEntries) {
    const pid = Math.round(Number(e.tcgplayerId));
    if (!(pid > 0) || seenMissingPid.has(pid)) continue;
    const pidKey = String(pid);
    if (_store.byPid[pidKey]) continue;
    if (!forceRefresh && _store.tcgColorsByPid[pidKey] !== undefined) continue;
    seenMissingPid.add(pid);
    missingTcgColorPids.push(pid);
  }

  let tcgFetchedCount = 0;
  if (missingTcgColorPids.length && !signal?.aborted) {
    let nextIdx = 0;
    let done = 0;
    const total = missingTcgColorPids.length;
    onProgress?.({ phase: "tcg_colors", done: 0, total });

    const worker = async () => {
      while (nextIdx < total && !signal?.aborted) {
        const pid = missingTcgColorPids[nextIdx++];
        // eslint-disable-next-line no-await-in-loop
        const colors = await fetchMpProductColors(pid, { signal });
        if (Array.isArray(colors)) {
          _store.tcgColorsByPid[String(pid)] = colors.join("");
          tcgFetchedCount++;
        }
        done++;
        onProgress?.({ phase: "tcg_colors", done, total });
      }
    };

    const workers = Array.from({ length: Math.min(3, total) }, () => worker());
    await Promise.all(workers);
  }

  if (newBanChanges.length) {
    _banlistChanges = [...newBanChanges, ..._banlistChanges].slice(0, 200);
  }

  await persistMtgMetaCache();

  let resolvedCount = 0;
  for (const e of mtgEntries) {
    if (lookupMtgMeta(_store, e)) resolvedCount++;
  }

  return {
    totalMtgSkus:    mtgEntries.length,
    resolvedCount,
    unresolvedCount: mtgEntries.length - resolvedCount,
    bulkParsed,
    tcgFetchedCount,
    newBanChanges,
    bulkUpdatedAt:   _store.bulkUpdatedAt,
  };
}
