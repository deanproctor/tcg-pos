/**
 * search.js — manual search pipeline, catalog router, dedup/matching helpers,
 * non-blocking thumbnail backfill, results tray, and set/name typeaheads.
 */
import {
  stripLeadingZeros, normNum, bareNum, numMatches,
  productImageUrl, placeholderSvgDataUri, isPlaceholderImg, putCachedProducts,
} from "../api/httpHelpers.js";
import { searchInventoryMap } from "../api/pricingApi.js";
import { searchMpCatalog, getMpSetSlug } from "../api/qlApi.js";
import {
  scryfallCardLookup, scryfallSetLookup, scryfallSearch,
  scryfallCollectionLookup, scryfallImageUrl,
} from "../api/scryfallApi.js";
import {
  app, state, el, hooks, SUPPORTED_PL_NAMES,
  resolveProductLineIdFromName, getRowProductLineId, getRowProductLineConfig,
  renderProductLineBadge, normSetToken, setsCompatible, renderConditionBadge,
  clearManualInputs, focusManualSearch, fmt, esc, iconSvg, roundCents,
} from "./posState.js";
import { resolvePrice } from "./pricing.js";
import { addCardToCartWithFlash } from "./cart.js";
import { getOrderConflict, renderConflictBadge } from "./orderConflicts.js";

let _searchAbortCtrl = null;
let _liveSearchTimer = null;
let _sellInStockOnly = true;
let _buyInStockOnly  = false;

const LIVE_SEARCH_DEBOUNCE_MS = 100;

const _COND_SHORTHAND = {
  nm:  "Near Mint",
  lp:  "Lightly Played",
  mp:  "Moderately Played",
  hp:  "Heavily Played",
  dmg: "Damaged",
};

const _FOIL_SHORTHAND = {
  foil:     "Foil",
  holo:     "Holofoil",
  holofoil: "Holofoil",
  rev:      "Reverse Holofoil",
  reverse:  "Reverse Holofoil",
  etched:   "Etched Foil",
  nf:       "Normal",
  nonfoil:  "Normal",
  normal:   "Normal",
};

const _SET_CODE_STOPWORDS = new Set([
  "THE", "AND", "FOR", "ALL", "ONE", "TWO", "WAR", "ICE", "BIG", "END", "CON",
  "ART", "SUN", "RED", "LOW", "OLD", "NEW", "PRO", "SET", "BOX", "DAY", "WAY",
  "MAN", "MEN", "GOD", "SIN", "AGE", "AIR", "ARC", "ASH", "BAD", "BAN", "BAT",
  "BAY", "BED", "BIT", "BOW", "BUG", "CAT", "COG", "CRY", "CUP", "CUT", "DAM",
  "DEN", "DIE", "DIG", "DIM", "DOG", "DRY", "EAR", "EAT", "EGG", "ELF", "ERA",
  "EVE", "EYE", "FAN", "FAR", "FAT", "FEW", "FIN", "FIT", "FIX", "FLY", "FOE",
  "FOG", "FOX", "FUN", "FUR", "GAP", "GAS", "GEM", "GET", "GUT", "HAD", "HAS",
  "HAT", "HER", "HEX", "HID", "HIM", "HIS", "HIT", "HOT", "HOW", "HUE", "ILL",
  "IMP", "INK", "INN", "ION", "IRE", "IVY", "JAM", "JAR", "JAW", "JET", "JOB",
  "JOY", "KEY", "KID", "KIN", "KIT", "LAB", "LAW", "LAY", "LEA", "LED", "LEG",
  "LET", "LID", "LIE", "LIT", "LOG", "LOT", "MAD", "MAP", "MAR", "MAT", "MAX",
  "MAY", "MET", "MID", "MIX", "MOB", "MOD", "MUD", "NET", "NIL", "NOD", "NOR",
  "NOT", "NOW", "NUT", "OAK", "OAR", "ODD", "ODE", "OFF", "OFT", "OIL", "OPT",
  "ORB", "ORE", "OUR", "OUT", "OWE", "OWL", "OWN", "PAD", "PAL", "PAN", "PAR",
  "PAT", "PAW", "PAY", "PEA", "PEN", "PER", "PET", "PIE", "PIG", "PIN", "PIT",
  "POD", "POP", "POT", "POW", "PRY", "PUB", "PUT", "RAG", "RAM", "RAN", "RAP",
  "RAT", "RAW", "RAY", "RIB", "RID", "RIG", "RIM", "RIP", "ROB", "ROD", "ROT",
  "ROW", "RUB", "RUG", "RUN", "RUT", "SAC", "SAD", "SAG", "SAP", "SAT", "SAW",
  "SAY", "SEA", "SEE", "SHE", "SHY", "SIP", "SIR", "SIT", "SIX", "SKI", "SKY",
  "SLY", "SOB", "SOD", "SON", "SOP", "SOW", "SOY", "SPA", "SPY", "STY", "SUB",
  "SUE", "SUM", "TAB", "TAG", "TAN", "TAP", "TAR", "TAX", "TEA", "TEN", "THY",
  "TIE", "TIN", "TIP", "TOE", "TOM", "TON", "TOO", "TOP", "TOW", "TOY", "TRY",
  "TUB", "TUG", "URN", "USE", "VAN", "VAT", "VET", "VEX", "VIA", "VOW", "WAG",
  "WAN", "WAS", "WAX", "WEB", "WED", "WEE", "WET", "WHO", "WHY", "WIG", "WIN",
  "WIT", "WOE", "WON", "WOO", "WRY", "YAW", "YEA", "YEN", "YES", "YET", "YOU",
  "ZAP", "ZEN", "ZIP", "ZOO",
]);

function collectKnownSetCodes() {
  const codes = new Set();
  if (app.setNameByCode?.size) {
    for (const k of app.setNameByCode.keys()) {
      if (k) codes.add(String(k).toUpperCase());
    }
  }
  if (app.catalogSetNameByCode?.size) {
    for (const k of app.catalogSetNameByCode.keys()) {
      const s = String(k || "");
      const code = s.includes("|") ? s.split("|")[1] : s;
      if (code) codes.add(code.toUpperCase());
    }
  }
  if (app.inventory?.nameIndex?.size) {
    for (const entries of app.inventory.nameIndex.values()) {
      for (const e of entries) {
        if (e._setCode) codes.add(String(e._setCode).toUpperCase());
        if (e._tcgSetCode) codes.add(String(e._tcgSetCode).toUpperCase());
      }
    }
  }
  return codes;
}

function hasInventoryNameSubstring(nameIndex, phraseLower) {
  if (!nameIndex?.size || !phraseLower) return false;
  for (const nameKey of nameIndex.keys()) {
    if (nameKey.includes(phraseLower)) return true;
  }
  return false;
}

/**
 * Parses compact single-box queries such as:
 *   "LTR 46", "46 LTR", "bolt mh3", "sol ring cmm foil lp", "OP05-112", "pikachu 025/198".
 * Explicit field values always take precedence over tokens parsed from `rawName`.
 */
export function parseSmartSearchQuery(rawName, {
  setCode            = "",
  cardNum            = "",
  condition          = "",
  foilType           = "",
  knownSetCodes      = null,
  inventoryNameIndex = null,
  availableFoils     = null,
} = {}) {
  let outSet  = String(setCode   || "").trim();
  let outNum  = String(cardNum   || "").trim();
  let outCond = String(condition || "").trim();
  let outFoil = String(foilType  || "").trim();

  const raw = String(rawName || "").trim();
  if (!raw) {
    return { cardName: "", setCode: outSet, cardNum: outNum, condition: outCond, foilType: outFoil };
  }

  let tokens = raw.split(/\s+/).filter(Boolean);
  const foilSet = availableFoils instanceof Set
    ? availableFoils
    : Array.isArray(availableFoils)
      ? new Set(availableFoils)
      : (availableFoils && typeof availableFoils === "object")
        ? new Set(Object.keys(availableFoils))
        : null;

  // 1. Condition shorthand (only if unset and >= 2 tokens so at least 1 token remains)
  if (!outCond && tokens.length >= 2) {
    const next = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const mapped = _COND_SHORTHAND[tok.toLowerCase()];
      const remainingPossible = next.length + (tokens.length - i - 1);
      if (!outCond && mapped && remainingPossible >= 1) {
        outCond = mapped;
      } else {
        next.push(tok);
      }
    }
    tokens = next;
  }

  // 2. Foil / printing shorthand (only if unset and >= 2 tokens so at least 1 token remains)
  if (!outFoil && tokens.length >= 2) {
    const next = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const low = tok.toLowerCase();
      let mapped = _FOIL_SHORTHAND[low];
      if (low === "foil" && foilSet && foilSet.has("Holofoil") && !foilSet.has("Foil")) {
        mapped = "Holofoil";
      }
      const remainingPossible = next.length + (tokens.length - i - 1);
      if (!outFoil && mapped && remainingPossible >= 1) {
        outFoil = mapped;
      } else {
        next.push(tok);
      }
    }
    tokens = next;
  }

  // 3. Collector number extraction
  if (!outNum && tokens.length > 0) {
    const dashIdx = tokens.findIndex(t => /^[A-Za-z]{2,4}\d{0,2}-\d+[A-Za-z]?$/.test(t));
    if (dashIdx >= 0) {
      outNum = tokens[dashIdx].toUpperCase();
      tokens.splice(dashIdx, 1);
    } else {
      const slashIdx = tokens.findIndex(t => /^#?\d+\/\d+$/.test(t));
      if (slashIdx >= 0) {
        outNum = tokens[slashIdx].replace(/^#/, "");
        tokens.splice(slashIdx, 1);
      } else {
        const hashIdx = tokens.findIndex(t => /^#\d+[A-Za-z]?$/.test(t));
        if (hashIdx >= 0) {
          outNum = tokens[hashIdx].slice(1);
          tokens.splice(hashIdx, 1);
        } else if (tokens.length === 1 && /^\d{1,4}[A-Za-z]?$/.test(tokens[0])) {
          outNum = tokens[0];
          tokens = [];
        } else if (tokens.length === 2 && knownSetCodes?.size > 0) {
          const t0Num = /^\d{1,4}[A-Za-z]?$/.test(tokens[0]);
          const t1Num = /^\d{1,4}[A-Za-z]?$/.test(tokens[1]);
          const t0Set = knownSetCodes.has(tokens[0].toUpperCase());
          const t1Set = knownSetCodes.has(tokens[1].toUpperCase());
          if (t1Num && t0Set && !t0Num) {
            outNum = tokens[1];
            tokens.splice(1, 1);
          } else if (t0Num && t1Set && !t1Num) {
            outNum = tokens[0];
            tokens.splice(0, 1);
          }
        }
      }
    }
  }

  // 4. Set code extraction
  if (!outSet && knownSetCodes?.size > 0 && tokens.length > 0) {
    const isPairedOnlyWithNum = Boolean(outNum) && tokens.length === 1;
    if (isPairedOnlyWithNum) {
      const upper = tokens[0].toUpperCase();
      if (knownSetCodes.has(upper)) {
        outSet = upper;
        tokens = [];
      }
    } else if (tokens.length >= 2) {
      const phraseLower = tokens.join(" ").toLowerCase();
      if (!hasInventoryNameSubstring(inventoryNameIndex, phraseLower)) {
        const lastUpper  = tokens[tokens.length - 1].toUpperCase();
        const firstUpper = tokens[0].toUpperCase();
        if (knownSetCodes.has(lastUpper) && !_SET_CODE_STOPWORDS.has(lastUpper)) {
          outSet = lastUpper;
          tokens.pop();
        } else if (knownSetCodes.has(firstUpper) && !_SET_CODE_STOPWORDS.has(firstUpper)) {
          outSet = firstUpper;
          tokens.shift();
        }
      }
    }
  }

  return {
    cardName:  tokens.join(" "),
    setCode:   outSet,
    cardNum:   outNum,
    condition: outCond,
    foilType:  outFoil,
  };
}

export const hasRealImg = entry => !isPlaceholderImg(entry?.img);

export function canonicalSetTok(c) {
  if (c.setName) return normSetToken(c.setName);
  const code = (c.set || c._setCode || c._tcgSetCode || "").toUpperCase();
  if (code) {
    const fromMap = app.setNameByCode.get(code);
    return fromMap ? normSetToken(fromMap) : code.toLowerCase();
  }
  return "";
}

export function itemDedupKey(c) {
  return `${c.name}|${normNum(c.num)}|${canonicalSetTok(c)}`.toLowerCase();
}

export function baseNameKey(c) {
  const baseName = c.name.replace(/\s*\([^)]+\)\s*$/, "").trim();
  return `${baseName}|${bareNum(c.num)}|${canonicalSetTok(c)}`.toLowerCase();
}

export function firstFaceKey(c) {
  const firstName = c.name.includes(" // ") ? c.name.split(" // ")[0].trim() : c.name;
  const firstNum  = String(c.num || "").includes(" // ") ? c.num.split(" // ")[0].trim() : c.num;
  return `${firstName}|${bareNum(firstNum)}`.toLowerCase();
}

/**
 * Shared set-aware catalog lookup table (exact key → bare key → DFC first-face key).
 * Eliminates duplicated map-building across manual search, image backfill, and verify modal.
 */
export function rawProductKey(c) {
  const raw = c.rawProductName || c.name || "";
  return `${raw}|${canonicalSetTok(c)}`.toLowerCase();
}

export function createCatalogMatcher(items, { requireImg = false } = {}) {
  const byRaw  = new Map();
  const byKey  = new Map();
  const byBase = new Map();
  const byFace = new Map();

  for (const c of items || []) {
    if (requireImg && !hasRealImg(c)) continue;
    const rk = rawProductKey(c);
    if (!requireImg || !hasRealImg(byRaw.get(rk))) byRaw.set(rk, c);
    const ek = itemDedupKey(c);
    if (!requireImg || !hasRealImg(byKey.get(ek))) byKey.set(ek, c);
    const bk = baseNameKey(c);
    if (!requireImg || !hasRealImg(byBase.get(bk))) byBase.set(bk, c);
    const fk = firstFaceKey(c);
    const arr = byFace.get(fk);
    if (arr) arr.push(c); else byFace.set(fk, [c]);
  }

  return function findMatch(item) {
    // 1. Exact TCGplayer rawProductName + set match (collision-free across variants)
    const raw = byRaw.get(rawProductKey(item));
    if (raw) return raw;
    // 2. Cleaned display name + collector number + set match
    const exact = byKey.get(itemDedupKey(item));
    if (exact) return exact;
    // 3. Base name + bare number + compatible set
    const bare = byBase.get(baseNameKey(item));
    if (bare && setsCompatible(item, bare)) return bare;
    // 4. DFC first-face match
    const faces = byFace.get(firstFaceKey(item));
    if (faces) {
      const hit = faces.find(f => setsCompatible(item, f));
      if (hit) return hit;
    }
    return null;
  };
}

function mergeCatalogById(lists) {
  const seen = new Map();
  for (const c of lists.flat()) {
    const key = c.tcgplayerId != null ? `id:${c.tcgplayerId}` : itemDedupKey(c);
    if (!seen.has(key)) seen.set(key, c);
  }
  return [...seen.values()];
}

const CATALOG_PAGE_SIZE = 50;

function computeStreamHasMore(meta) {
  return Boolean(
    meta && meta.rawCount > 0 &&
    (meta.totalResults != null ? meta.nextFrom < meta.totalResults : meta.rawCount >= meta.pageSize)
  );
}

/**
 * Catalog router with pagination metadata for manual search (all product lines use mp-search-api).
 */
export async function fetchCatalogResultsWithPager(ctx) {
  const {
    setCode, cardNum, searchName, sfSetName,
    inStockOnly, mpSlug, sellerKey, mySeq, signal = null,
  } = ctx;

  if (inStockOnly && app.inventory.size > 0) {
    return { items: [], pager: null };
  }

  const effectiveSellerKey = inStockOnly ? sellerKey : "";
  const includeOutOfStock  = !inStockOnly;
  const catalogLimit       = sfSetName ? 100 : 25;
  const upperSet           = setCode.toUpperCase();
  const reqOpts            = { signal };

  // 1. Set-code-only browse (no name, no number) — paginated & capped
  if (!searchName && !cardNum && upperSet) {
    const PAGE_SIZE = 50;
    const MAX_PAGES = 10;
    const paginateSet = async ({ useCode = "", useSlug = "" }) => {
      const seenIds = new Set();
      const all     = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        if (app.searchSeq !== mySeq || signal?.aborted) return [];
        // eslint-disable-next-line no-await-in-loop
        const chunk = await searchMpCatalog(
          "", mpSlug, "", "", PAGE_SIZE,
          useSlug, includeOutOfStock, effectiveSellerKey,
          page * PAGE_SIZE, useCode, reqOpts
        );
        if (app.searchSeq !== mySeq || signal?.aborted) return [];
        for (const c of chunk) {
          const k = c.tcgplayerId != null ? `id:${c.tcgplayerId}` : itemDedupKey(c);
          if (!seenIds.has(k)) { seenIds.add(k); all.push(c); }
        }
        if (chunk.length < PAGE_SIZE) break;
      }
      return all;
    };

    const byCode = await paginateSet({ useCode: upperSet });
    if (byCode.length > 0 || app.searchSeq !== mySeq || signal?.aborted) {
      return { items: byCode, pager: null };
    }

    const slug = sfSetName ? getMpSetSlug(sfSetName) : "";
    const bySlug = slug ? await paginateSet({ useSlug: slug }) : [];
    return { items: bySlug, pager: null };
  }

  // 2a. Number-only query: probe raw, stripped, 3-digit (PKM/ONE/RFT) & 4-digit (MTG) forms.
  //     When searching All games (mpSlug is an array), query each game in parallel so
  //     high-volume games (PKM/MTG) never crowd out One Piece or Riftbound.
  if (!searchName && cardNum && !cardNum.includes("-")) {
    const numLeft  = cardNum.includes("/") ? cardNum.split("/")[0].trim() : cardNum;
    const stripped = stripLeadingZeros(numLeft);
    const isPlainInt = /^\d+$/.test(stripped);
    const pad3     = isPlainInt ? stripped.padStart(3, "0") : "";
    const pad4     = isPlainInt ? stripped.padStart(4, "0") : "";

    if (Array.isArray(mpSlug) && mpSlug.length > 1) {
      const perGameLimit = Math.max(8, Math.ceil(catalogLimit / mpSlug.length));
      const runPerGame = (useSlug, useCode) => Promise.all(
        mpSlug.map(async slug => {
          // Use each game's native collector-number padding so 1 call finds hits reliably
          const qPrimary = (slug === "one-piece-card-game" || slug.startsWith("riftbound"))
            ? (cardNum.includes("/") ? cardNum : (pad3 || cardNum))
            : cardNum;
          let hits = await searchMpCatalog(
            qPrimary, slug, cardNum, "", perGameLimit, useSlug, includeOutOfStock, effectiveSellerKey, 0, useCode, reqOpts
          );
          if (!hits.length && app.searchSeq === mySeq && !signal?.aborted) {
            const alt = qPrimary !== stripped ? stripped : (pad4 || pad3);
            if (alt && alt !== qPrimary) {
              hits = await searchMpCatalog(
                alt, slug, cardNum, "", perGameLimit, useSlug, includeOutOfStock, effectiveSellerKey, 0, useCode, reqOpts
              );
            }
          }
          return hits;
        })
      ).then(mergeCatalogById);

      if (upperSet) {
        const byCode = await runPerGame("", upperSet);
        if (byCode.length || app.searchSeq !== mySeq || signal?.aborted) {
          return { items: byCode, pager: null };
        }
        const slug = sfSetName ? getMpSetSlug(sfSetName) : "";
        if (slug) {
          const bySlug = await runPerGame(slug, "");
          if (bySlug.length || app.searchSeq !== mySeq || signal?.aborted) {
            return { items: bySlug, pager: null };
          }
        }
      }
      return { items: await runPerGame("", ""), pager: null };
    }

    const queryForms = [...new Set([cardNum, stripped, pad3, pad4].filter(Boolean))];
    if (queryForms.length > 1) {
      const runForms = (useSlug, useCode) => Promise.all(
        queryForms.map(qf =>
          searchMpCatalog(qf, mpSlug, cardNum, "", catalogLimit, useSlug, includeOutOfStock, effectiveSellerKey, 0, useCode, reqOpts)
        )
      ).then(mergeCatalogById);

      const byCode = await runForms("", upperSet);
      if (byCode.length || !upperSet || app.searchSeq !== mySeq || signal?.aborted) {
        return { items: byCode, pager: null };
      }
      const slug = sfSetName ? getMpSetSlug(sfSetName) : "";
      if (slug) {
        const bySlug = await runForms(slug, "");
        if (bySlug.length || app.searchSeq !== mySeq || signal?.aborted) {
          return { items: bySlug, pager: null };
        }
      }
      return { items: await runForms("", ""), pager: null };
    }
  }

  // 2b. Unified query (includes both name & collector number in q= when supplied;
  //     when cardNum uses "125/192", falls back to numerator "125" if slash form misses)
  const numLeft       = cardNum.includes("/") ? stripLeadingZeros(cardNum.split("/")[0].trim()) : "";
  const combinedQuery = [searchName, cardNum].filter(Boolean).join(" ");
  const altQuery      = (numLeft && numLeft !== cardNum)
    ? [searchName, numLeft].filter(Boolean).join(" ")
    : "";
  const baseQuery     = searchName || numLeft || cardNum;

  const runQuery = async (q, { useCode = "", useSlug = "" } = {}) => {
    if (Array.isArray(mpSlug) && mpSlug.length > 1 && !useCode && !useSlug) {
      const metaList = await Promise.all(
        mpSlug.map(slug =>
          searchMpCatalog(
            q, slug, cardNum, searchName, CATALOG_PAGE_SIZE,
            "", includeOutOfStock, effectiveSellerKey, 0, "", { signal, withMeta: true }
          )
        )
      );
      return {
        items: mergeCatalogById(metaList.map(m => m.items)),
        streams: mpSlug.map((slug, i) => ({
          slug,
          nextFrom: metaList[i].nextFrom,
          totalResults: metaList[i].totalResults,
          hasMore: computeStreamHasMore(metaList[i]),
        })),
      };
    }
    const meta = await searchMpCatalog(
      q, mpSlug, cardNum, searchName, CATALOG_PAGE_SIZE,
      useSlug, includeOutOfStock, effectiveSellerKey, 0, useCode, { signal, withMeta: true }
    );
    return {
      items: meta.items,
      streams: [{
        slug: mpSlug,
        nextFrom: meta.nextFrom,
        totalResults: meta.totalResults,
        hasMore: computeStreamHasMore(meta),
      }],
    };
  };

  const toPagedResult = (res, queryUsed, scope) => {
    if (app.searchSeq !== mySeq || signal?.aborted) return { items: [], pager: null };
    const pager = res.streams.some(s => s.hasMore)
      ? {
          query: queryUsed,
          cardNum,
          searchName,
          setCode,
          sfSetName,
          useCode: scope.useCode || "",
          useSlug: scope.useSlug || "",
          includeOutOfStock,
          sellerKey: effectiveSellerKey,
          searchPlId: app.productLineId,
          mySeq,
          streams: res.streams,
          loading: false,
        }
      : null;
    return { items: res.items, pager };
  };

  const runWithFallbacks = async (scope) => {
    let queryUsed = combinedQuery;
    let res = await runQuery(queryUsed, scope);
    if (!res.items.length && altQuery && altQuery !== combinedQuery && app.searchSeq === mySeq && !signal?.aborted) {
      queryUsed = altQuery;
      res = await runQuery(queryUsed, scope);
    }
    if (!res.items.length && baseQuery !== combinedQuery && baseQuery !== altQuery && app.searchSeq === mySeq && !signal?.aborted) {
      queryUsed = baseQuery;
      res = await runQuery(queryUsed, scope);
    }
    return toPagedResult(res, queryUsed, scope);
  };

  if (upperSet && app.activeConfig.showSetCode) {
    const byCode = await runWithFallbacks({ useCode: upperSet });
    if (byCode.items.length > 0 || app.searchSeq !== mySeq || signal?.aborted) return byCode;

    const slug = sfSetName ? getMpSetSlug(sfSetName) : "";
    if (slug) {
      const bySlug = await runWithFallbacks({ useSlug: slug });
      if (bySlug.items.length > 0 || app.searchSeq !== mySeq || signal?.aborted) return bySlug;
    }
  }

  return runWithFallbacks({});
}

/**
 * Catalog router for manual search (all product lines use mp-search-api).
 */
export async function fetchCatalogResults(ctx) {
  const { items } = await fetchCatalogResultsWithPager(ctx);
  return items;
}

async function enrichItemsWithImages(items, { mpSlug, mySeq, signal = null }) {
  const needing = items.filter(c => !hasRealImg(c));
  if (!needing.length) return [];

  const uniquePairs = [...new Map(needing.map(c => [itemDedupKey(c), c])).values()];
  const fetched = (await Promise.all(
    uniquePairs.map(async c => {
      if (app.searchSeq !== mySeq || signal?.aborted) return [];
      const itemSlug = getRowProductLineConfig(c).mpProductLineSlug || mpSlug || "";
      const cleanName = c.name
        .replace(/\s*\(\d[^)]*\)\s*/g, " ")
        .replace(/\s+/g, " ").trim();
      const num = (() => {
        const m = c.name.match(/\(0(\d+)\)/);
        if (m) {
          const padded = "0" + m[1];
          if (stripLeadingZeros(m[1]) === stripLeadingZeros(String(c.num || "").split("/")[0])) {
            return padded;
          }
        }
        return bareNum(String(c.num || "").split(" // ")[0]);
      })();

      const itemSetCode = (c.set || "").toUpperCase();
      if (itemSetCode) {
        const scoped = await searchMpCatalog(
          cleanName || c.name.trim(), itemSlug, num, cleanName,
          10, "", true, "", 0, itemSetCode, { signal }
        ).catch(() => []);
        if (scoped.length > 0 || signal?.aborted) return scoped;
      }
      return searchMpCatalog(
        cleanName || c.name.trim(), itemSlug, num, cleanName,
        10, "", true, "", 0, "", { signal }
      ).catch(() => []);
    })
  )).flat();

  return (app.searchSeq === mySeq && !signal?.aborted) ? fetched : [];
}

/**
 * Non-blocking background thumbnail backfill after the results tray opens.
 */
async function backfillTrayImages(results, { mpSlug, mySeq, signal, resolvedName }) {
  const needing = results.filter(c => !hasRealImg(c));
  if (!needing.length) return;

  const patchDomImg = (item, url) => {
    const idx = results.indexOf(item);
    if (idx < 0) return;
    const domCard = el.manualResultsGrid.querySelector(`[data-idx="${idx}"]`);
    const imgEl   = domCard?.querySelector(".card-img-fallback");
    if (imgEl && imgEl.src !== url) {
      delete imgEl.dataset.fbApplied;
      imgEl.src = url;
    }
  };

  // 1. Targeted TCGplayer mp-search lookup (rate-limited via mpSearchLimiter)
  const extra = await enrichItemsWithImages(needing, { mpSlug, mySeq, signal });
  if (app.searchSeq !== mySeq || signal?.aborted) return;

  if (extra.length) {
    const findHit     = createCatalogMatcher(extra, { requireImg: true });
    const newlyCached = [];
    for (const r of needing) {
      if (hasRealImg(r)) continue;
      const hit = findHit(r);
      if (!hit || !hasRealImg(hit)) continue;

      r.img = hit.img;
      if (hit.tcgplayerId && !r.tcgplayerId) {
        const pid = Math.round(Number(hit.tcgplayerId));
        r.tcgplayerId = pid;
        const resolvedSetCode = hit.setCode || r.set || "";
        if (r.setName) {
          newlyCached.push({
            productLine: r.productLine || app.activeConfig.productLineName,
            setName:     r.setName,
            cardName:    r.rawProductName || r.name,
            num:         r.num,
            productId:   pid,
            setCode:     resolvedSetCode,
          });
          const siblings = app.inventory.nameIndex?.get(r.name.toLowerCase()) ?? [];
          for (const e of siblings) {
            if (e.setName === r.setName && normNum(e.number) === normNum(r.num)) {
              e.tcgplayerId = pid;
              e.img = productImageUrl(pid);
              if (resolvedSetCode) {
                e._tcgSetCode = resolvedSetCode.toUpperCase();
                if (!e._setCode) e._setCode = e._tcgSetCode;
              }
            }
          }
        }
      }
      patchDomImg(r, r.img);
    }
    if (newlyCached.length) putCachedProducts(newlyCached);
  }

  // 2. MTG Scryfall fallback — only for MTG items missing real images
  {
    const stillMissing = results.filter(r => !hasRealImg(r) && getRowProductLineId(r) === 1);
    if (!stillMissing.length) return;

    const stripParen = n => n.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const collIds  = [];
    const seenColl = new Set();
    for (const r of stillMissing) {
      const sCode = (r.set || "").toLowerCase();
      const cNum  = stripLeadingZeros(r.num);
      if (sCode && cNum && app.setNameByCode.has(sCode.toUpperCase())) {
        const k = `${sCode}/${cNum}`;
        if (!seenColl.has(k)) {
          seenColl.add(k);
          collIds.push({ set: sCode, collector_number: cNum });
        }
      }
    }

    if (collIds.length) {
      const sfBatch = await scryfallCollectionLookup(collIds, { signal });
      if (app.searchSeq !== mySeq || signal?.aborted) return;
      const bySetNum = new Map();
      for (const sf of sfBatch) {
        const img = scryfallImageUrl(sf);
        if (img) bySetNum.set(`${sf.set.toLowerCase()}/${stripLeadingZeros(sf.collector_number)}`, img);
      }
      for (const r of stillMissing) {
        if (hasRealImg(r)) continue;
        const url = bySetNum.get(`${(r.set ?? "").toLowerCase()}/${stripLeadingZeros(r.num)}`);
        if (url) { r.img = url; patchDomImg(r, url); }
      }
    }

    const remaining = results.filter(r => !hasRealImg(r));
    if (!remaining.length || !resolvedName) return;

    const baseNames = [...new Set(remaining.map(r => stripParen(r.name)))].slice(0, 8);
    const sfCards = [];
    for (const n of baseNames) {
      if (app.searchSeq !== mySeq || signal?.aborted) return;
      // eslint-disable-next-line no-await-in-loop
      const hits = await scryfallSearch(`!"${n}"`, { signal });
      if (hits.length) sfCards.push(...hits);
    }
    if (app.searchSeq !== mySeq || signal?.aborted || !sfCards.length) return;

    const setNumMap  = new Map();
    const nameNumMap = new Map();
    const nameNumDup = new Set();
    for (const sf of sfCards) {
      const img = scryfallImageUrl(sf);
      if (!img) continue;
      const sfNum = stripLeadingZeros(sf.collector_number);
      setNumMap.set(`${sf.set.toLowerCase()}/${sfNum}`, img);
      const nk = `${sf.name.toLowerCase()}/${sfNum}`;
      if (nameNumMap.has(nk)) nameNumDup.add(nk);
      else nameNumMap.set(nk, img);
    }

    for (const r of remaining) {
      if (hasRealImg(r)) continue;
      const baseName = stripParen(r.name).toLowerCase();
      const rNum     = stripLeadingZeros(r.num);
      const setKey   = `${(r.set ?? "").toLowerCase()}/${rNum}`;
      const nameKey  = `${baseName}/${rNum}`;
      const url = setNumMap.get(setKey)
               ?? (!nameNumDup.has(nameKey) ? nameNumMap.get(nameKey) : null);
      if (!url) continue;
      r.img = url;
      patchDomImg(r, url);
    }
  }
}

function getCartQtyForResult(c, p, dispCond, dispFoil, list = state.cart) {
  if (!list?.length) return 0;
  const cPid  = Math.round(Number(c?.tcgplayerId)) || 0;
  const cPlId = c?.productLineId != null ? Number(c.productLineId) : getRowProductLineId(c);
  const cName = String(c?.name || "").trim().toLowerCase();
  const cSet  = String(c?.set || c?.setName || "").trim().toLowerCase();
  const cNum  = String(c?.num || "").trim().toLowerCase();
  let total = 0;

  for (const r of list) {
    if ((r.condition || "Near Mint") !== dispCond) continue;
    if ((r.foilType || "Normal") !== dispFoil) continue;
    if (p?.sku > 0 && resolvePrice(r).sku === p.sku) {
      total += r.qty;
      continue;
    }
    const rPid = Math.round(Number(r.tcgplayerId)) || 0;
    if (cPid > 0 && rPid > 0 && cPid === rPid) {
      total += r.qty;
      continue;
    }
    if (
      cName &&
      String(r.name || "").trim().toLowerCase() === cName &&
      Number(r.productLineId) === cPlId &&
      String(r.set || r.setName || "").trim().toLowerCase() === cSet &&
      String(r.num || "").trim().toLowerCase() === cNum
    ) {
      total += r.qty;
    }
  }
  return total;
}

export function renderTrayResults() {
  const results     = el.manualResultsGrid._results   || [];
  const foilType    = el.manualResultsGrid._foilType  || "";
  const condition   = el.manualResultsGrid._condition || "";
  const sortKey     = el.traySort ? el.traySort.value : "stock";
  const pager       = el.manualResultsGrid._catalogPager;
  const hasMore     = Boolean(pager && pager.streams.some(s => s.hasMore));
  const inBuyMode   = Boolean(state.isBuyMode);
  const cashRate    = Number(app.settingsCfg?.posBuyCashRate)   || 0.55;
  const creditRate  = Number(app.settingsCfg?.posBuyCreditRate) || 0.70;
  const focusedIdx  = document.activeElement?.closest?.("#manual-results-grid [data-idx]")?.dataset?.idx ?? null;

  const priceByCard = new Map();
  for (const c of results) {
    priceByCard.set(c, resolvePrice({
      productLineId:  c.productLineId ?? app.productLineId,
      productLine:    c.productLine,
      baseSku:        c.baseSku,
      inventorySkuId: c.inventorySkuId,
      name:           c.name,
      num:            c.num,
      set:            c.set,
      setName:        c.setName,
      marketPrice:    c.marketPrice,
      skuMap:         c.skuMap,
      skuPrices:      c.skuPrices,
      foilType:       c.foilType  || foilType,
      condition:      c.condition || condition,
    }));
  }

  const sorted = [...results].sort((a, b) => {
    if (sortKey === "name") return (a.name || "").localeCompare(b.name || "");
    if (sortKey === "set") {
      const sd = (a.set || "").localeCompare(b.set || "");
      return sd !== 0 ? sd : (a.num || "").localeCompare(b.num || "", undefined, { numeric: true });
    }
    const pa = priceByCard.get(a);
    const pb = priceByCard.get(b);
    if (sortKey === "price-asc")  return pa.unitPrice - pb.unitPrice;
    if (sortKey === "price-desc") return pb.unitPrice - pa.unitPrice;
    return (pb.stock ?? 0) - (pa.stock ?? 0);
  });

  el.trayTitle.textContent =
    `${results.length}${hasMore ? "+" : ""} match${results.length === 1 && !hasMore ? "" : "es"} — click to ${state.isBuyMode ? "add to buy list" : "add"}`;
  if (el.trayFooter) el.trayFooter.style.display = hasMore ? "flex" : "none";
  if (el.trayLoadMoreBtn) {
    el.trayLoadMoreBtn.disabled    = Boolean(pager?.loading);
    el.trayLoadMoreBtn.textContent = pager?.loading ? "Loading…" : "Load more results";
  }
  el.manualResultsGrid.innerHTML = sorted.map(c => {
    const origIdx    = results.indexOf(c);
    const p          = priceByCard.get(c);
    const inStock    = p.stock != null && p.stock > 0;
    const isZeroStk  = p.stock != null && p.stock === 0;
    const mkt        = p.marketPrice || p.unitPrice || 0;
    const badge      = inBuyMode
      ? `<span class="result-price">${mkt > 0 ? fmt(mkt) : "—"}</span>`
      : `<span class="result-price${inStock ? " result-price--in-stock" : ""}">${fmt(p.unitPrice)}</span>`;
    const buyOfferHtml = inBuyMode && mkt > 0
      ? `<div class="buy-offer-line">Cash ${fmt(roundCents(mkt * cashRate))} · Cr ${fmt(roundCents(mkt * creditRate))}</div>`
      : "";
    const stockBadge = inStock
      ? `<span class="result-stock-ok">✓ ${p.stock} in stock</span>`
      : isZeroStk
        ? `<span class="result-stock-zero">Listed · 0 in stock</span>`
        : `<span class="result-stock-none">not in inventory</span>`;
    const skuLabel   = p.sku > 0 ? `SKU ${p.sku}` : "";
    const dispCond   = c.condition || condition || "Near Mint";
    const dispFoil   = c.foilType  || foilType  || "Normal";
    const condHtml   = renderConditionBadge(dispCond);
    const conflict   = inBuyMode ? null : getOrderConflict({ ...c, condition: dispCond, foilType: dispFoil }, p);
    const conflictHtml = conflict ? `<div class="result-conflict-line">${renderConflictBadge(conflict, p.stock, 0)}</div>` : "";
    const tags       = c.variantTags || [];
    const tagHtml    = tags.length
      ? `<div class="variant-tags">${tags.map(t => {
          const tl  = t.toLowerCase();
          const cls = /foil|holo|etched/.test(tl) ? "variant-tag--foil"
                    : /showcase|borderless|extended|alternate|serial|rainbow|gold/.test(tl) ? "variant-tag--special" : "";
          return `<span class="variant-tag ${cls}">${esc(t)}</span>`;
        }).join("")}</div>`
      : "";
    const plBadgeHtml = renderProductLineBadge(c);
    const activeQty   = getCartQtyForResult(c, p, dispCond, dispFoil, inBuyMode ? state.buyList : state.cart);
    const inCartHtml  = activeQty > 0
      ? `<span class="badge-in-cart">${inBuyMode ? `In buy list ×${activeQty}` : `In cart ×${activeQty}`}</span>`
      : "";
    const pcBtnHtml   = `<button type="button" class="result-micro-btn" data-card-action="price-check" data-idx="${origIdx}" title="Quick Price Check across all conditions" aria-label="Check prices for ${esc(c.name)}">${iconSvg("dollar", "ui-icon ui-icon--sm")}</button>`;
    const editBtnHtml = p.sku > 0
      ? `<button type="button" class="result-micro-btn" data-card-action="fix-stock" data-idx="${origIdx}" title="Edit inventory quantity, condition, or printing (SKU ${p.sku})" aria-label="Edit inventory for ${esc(c.name)}">${iconSvg("sliders", "ui-icon ui-icon--sm")} Edit</button>`
      : "";
    const fixBtnHtml  = `<span class="result-micro-actions">${pcBtnHtml}${editBtnHtml}</span>`;

    return `<div class="result-card${inStock ? " result-card--in-stock" : ""}${conflict ? " result-card--conflict" : ""}" data-idx="${origIdx}" tabindex="0" role="button">
      <img class="card-img-fallback" data-plid="${getRowProductLineId(c)}" src="${esc(c.img)}" />
      <div class="result-meta">
        <div class="result-head-row">
          <span class="result-eyebrow-badges">${plBadgeHtml}${condHtml}</span>
          ${fixBtnHtml}
        </div>
        <div class="result-title" title="${esc(c.name)}">${esc(c.name)}</div>
        <span class="result-sub">${esc(c.set)}${c.num ? ` #${esc(c.num)}` : ""}${c.setName ? ` · ${esc(c.setName)}` : ""}</span>
        ${tagHtml}
        ${conflictHtml}
        <div class="result-price-line">${badge} ${stockBadge} ${inCartHtml}${skuLabel ? ` <span class="result-sku">${esc(skuLabel)}</span>` : ""}</div>
        ${buyOfferHtml}
      </div></div>`;
  }).join("");
  if (focusedIdx != null) {
    el.manualResultsGrid.querySelector(`.result-card[data-idx="${focusedIdx}"]`)?.focus({ preventScroll: true });
  }
}

function runInstantInventorySearch() {
  if (window.__POS_TEST_MODE) return;
  if (!el.btnInStockToggle?.classList.contains("active") || app.inventory.size === 0) return;

  const rawName   = el.manualName.value.trim();
  const rawSet    = el.manualSet.value.trim();
  const rawNum    = el.manualNum.value.trim();
  const rawCond   = el.manualCond.value;
  const rawFoil   = (app.activeConfig.showFoilSelect === false) ? "" : el.manualFoil.value;

  const parsed = parseSmartSearchQuery(rawName, {
    setCode:            rawSet,
    cardNum:            rawNum,
    condition:          rawCond,
    foilType:           rawFoil,
    knownSetCodes:      collectKnownSetCodes(),
    inventoryNameIndex: app.inventory.nameIndex,
    availableFoils:     app.foilTypes,
  });
  const { cardName, setCode, cardNum, condition, foilType } = parsed;

  if (!setCode && !cardNum && !cardName && !condition) {
    _searchAbortCtrl?.abort();
    el.manualTray.classList.remove("open");
    el.manualResultsGrid._results      = [];
    el.manualResultsGrid._catalogPager = null;
    if (el.trayFooter) el.trayFooter.style.display = "none";
    el.manualResultsGrid.innerHTML = "";
    el.manualResultsGrid.classList.remove("is-loading");
    el.manualStatus.textContent = "Enter Card Name or Set+# and press Enter.";
    return;
  }

  if (cardName.length < 2 && setCode.length < 2 && cardNum.length < 1 && !condition) {
    return;
  }

  _searchAbortCtrl?.abort();
  ++app.searchSeq;
  const searchPlId = app.productLineId;
  const upperSet   = setCode.toUpperCase();
  const useScryfall = searchPlId === 1 || (searchPlId === 0 && Boolean(upperSet && app.setNameByCode.has(upperSet)));
  const sfSetName  = upperSet
    ? ((useScryfall ? app.setNameByCode.get(upperSet) : "")
        || app.catalogSetNameByCode.get(`${searchPlId}|${upperSet}`)
        || app.catalogSetNameByCode.get(upperSet)
        || (setCode.length > 6 ? setCode : ""))
    : "";
  const plFilter   = app.activeConfig.productLineName || SUPPORTED_PL_NAMES;

  const invRaw = searchInventoryMap(
    app.inventory, cardNum, cardName, sfSetName,
    plFilter, condition, foilType, upperSet, false
  );

  const results = invRaw.map(c => {
    const isMtg = resolveProductLineIdFromName(c.productLine) === 1 || searchPlId === 1;
    const resolvedSet = c.set || (isMtg ? (app.setCodeByName.get((c.setName || "").toLowerCase()) || "") : "");
    const resolvedPlId = getRowProductLineId(c);
    return {
      ...c,
      set: resolvedSet,
      productLineId: resolvedPlId > 0 ? resolvedPlId : (c.productLineId ?? (searchPlId > 0 ? searchPlId : undefined)),
    };
  });

  el.manualResultsGrid._catalogPager = null;
  if (el.trayFooter) el.trayFooter.style.display = "none";
  el.manualResultsGrid.classList.remove("is-loading");

  if (!results.length) {
    el.manualResultsGrid._results = [];
    el.manualTray.classList.remove("open");
    el.manualStatus.innerHTML =
      `No in-stock matches found. <button type="button" class="status-action-btn" id="btn-fallback-catalog">Search full catalog</button>`;
    document.getElementById("btn-fallback-catalog")?.addEventListener("click", () => {
      el.btnInStockToggle.classList.remove("active");
      el.btnInStockToggle.setAttribute("aria-pressed", "false");
      updateFilterModeHint();
      handleManualSubmit();
    });
    return;
  }

  el.manualResultsGrid._results   = results;
  el.manualResultsGrid._foilType  = foilType;
  el.manualResultsGrid._condition = condition;
  renderTrayResults();
  el.manualTray.classList.add("open");
  el.manualStatus.textContent =
    `${results.length} in-stock match${results.length === 1 ? "" : "es"} — click to ${state.isBuyMode ? "add to buy list" : "add"}.`;
}

function scheduleLiveInventorySearch() {
  if (_liveSearchTimer) { clearTimeout(_liveSearchTimer); _liveSearchTimer = null; }
  if (window.__POS_TEST_MODE) return;
  if (!el.btnInStockToggle?.classList.contains("active") || app.inventory.size === 0) return;
  _liveSearchTimer = setTimeout(() => {
    _liveSearchTimer = null;
    runInstantInventorySearch();
  }, LIVE_SEARCH_DEBOUNCE_MS);
}

export async function handleManualSubmit(e) {
  if (e) e.preventDefault();
  if (_liveSearchTimer) { clearTimeout(_liveSearchTimer); _liveSearchTimer = null; }
  const rawSet      = el.manualSet.value.trim();
  const rawNum      = el.manualNum.value.trim();
  const rawName     = el.manualName.value.trim();
  const rawFoil     = (app.activeConfig.showFoilSelect === false) ? "" : el.manualFoil.value;
  const rawCond     = el.manualCond.value;
  const inStockOnly = el.btnInStockToggle.classList.contains("active");

  const { cardName, setCode, cardNum, condition, foilType } = parseSmartSearchQuery(rawName, {
    setCode:            rawSet,
    cardNum:            rawNum,
    condition:          rawCond,
    foilType:           rawFoil,
    knownSetCodes:      collectKnownSetCodes(),
    inventoryNameIndex: app.inventory?.nameIndex,
    availableFoils:     app.foilTypes,
  });

  if (!setCode && !cardNum && !cardName && !(inStockOnly && condition)) {
    el.manualStatus.textContent = "Enter Set Code, Card #, or Name.";
    return;
  }

  _searchAbortCtrl?.abort();
  _searchAbortCtrl = new AbortController();
  const signal     = _searchAbortCtrl.signal;

  const mySeq      = ++app.searchSeq;
  const searchPlId = app.productLineId;
  el.manualResultsGrid._catalogPager = null;
  if (el.trayFooter) el.trayFooter.style.display = "none";
  let sfCard       = null;
  let resolvedName = "";
  let results;
  let catalogPager = null;

  try {
    el.manualStatus.textContent = "Searching…";
    if (el.manualTray.classList.contains("open")) {
      el.manualResultsGrid.classList.add("is-loading");
    }

    let sfImg     = "";
    const upperSet    = setCode.toUpperCase();
    const knownMtgSet = Boolean(upperSet && app.setNameByCode.has(upperSet));
    const useScryfall = searchPlId === 1 || (searchPlId === 0 && knownMtgSet);
    let sfSetName = upperSet
      ? ((useScryfall ? app.setNameByCode.get(upperSet) : "")
          || app.catalogSetNameByCode.get(`${searchPlId}|${upperSet}`)
          || app.catalogSetNameByCode.get(upperSet)
          || (setCode.length > 6 ? setCode : ""))
      : "";
    let invPre    = null;

    const plFilter = app.activeConfig.productLineName || SUPPORTED_PL_NAMES;
    if (inStockOnly && app.inventory.size > 0) {
      invPre = searchInventoryMap(
        app.inventory, cardNum, cardName, sfSetName,
        plFilter,
        condition, foilType, upperSet, false
      );
    }

    const skipScryfall = Boolean(invPre && invPre.length > 0);
    if (!skipScryfall && useScryfall && setCode && cardNum) {
      el.manualStatus.textContent = "Searching Scryfall…";
      sfCard = await scryfallCardLookup(setCode, cardNum, { signal });
      if (app.searchSeq !== mySeq || signal.aborted) return;
      sfImg     = sfCard ? scryfallImageUrl(sfCard) : "";
      sfSetName = sfCard?.set_name || sfSetName || await scryfallSetLookup(setCode, { signal });
      if (app.searchSeq !== mySeq || signal.aborted) return;
    } else if (!skipScryfall && useScryfall && setCode && !cardNum && cardName && !sfSetName) {
      el.manualStatus.textContent = "Searching Scryfall…";
      sfSetName = await scryfallSetLookup(setCode, { signal });
      if (app.searchSeq !== mySeq || signal.aborted) return;
    }

    resolvedName = cardName || sfCard?.name || "";
    const searchName = resolvedName;

    const mpSlug    = app.activeConfig.mpProductLineSlug || "";
    const sellerKey = app.settingsCfg.posSellerKey       || "";

    const catalogPromise = fetchCatalogResultsWithPager({
      setCode, cardNum, searchName, sfSetName,
      inStockOnly, mpSlug, sellerKey, mySeq, signal,
    });
    const invPromise = skipScryfall
      ? Promise.resolve(invPre)
      : app.inventory.size > 0
        ? Promise.resolve(searchInventoryMap(
            app.inventory, cardNum, resolvedName, sfSetName,
            plFilter,
            inStockOnly ? condition : "",
            inStockOnly ? foilType  : "",
            setCode.toUpperCase(),
            false
          ))
        : Promise.resolve([]);

    const [{ items: catalogRaw, pager: nextPager }, invRaw] = await Promise.all([catalogPromise, invPromise]);
    if (app.searchSeq !== mySeq || signal.aborted) return;
    catalogPager = inStockOnly ? null : nextPager;

    const findCatalogMatch = createCatalogMatcher(catalogRaw);
    const newlyCached      = [];
    const invEnriched      = invRaw.map(c => {
      const hit     = findCatalogMatch(c);
      const isMtg   = resolveProductLineIdFromName(c.productLine) === 1 || searchPlId === 1;
      if (!hit) {
        const resolvedSet = (isMtg ? app.setCodeByName.get((c.setName || "").toLowerCase()) : "") || c.set;
        return resolvedSet !== c.set ? { ...c, set: resolvedSet } : c;
      }
      const setFromScryfall = Boolean(isMtg && c.set && app.setNameByCode.has(c.set));
      const displaySetName  = setFromScryfall
        ? (app.setNameByCode.get(c.set) || c.setName)
        : (hit.setName || c.setName);
      const resolvedPid     = hit.tcgplayerId || c.tcgplayerId;
      const resolvedImg     = hasRealImg(c) ? c.img : (hasRealImg(hit) ? hit.img : c.img);
      const resolvedSetCode = hit.setCode || (setFromScryfall ? c.set : "");

      if (resolvedPid && !c.tcgplayerId && c.setName) {
        const pid = Math.round(Number(resolvedPid));
        const detImg = productImageUrl(pid);
        newlyCached.push({
          productLine: c.productLine || app.activeConfig.productLineName,
          setName:     c.setName,
          cardName:    c.rawProductName || c.name,
          num:         c.num,
          productId:   pid,
          setCode:     resolvedSetCode,
        });
        const siblings = app.inventory.nameIndex?.get(c.name.toLowerCase()) ?? [];
        for (const e of siblings) {
          if (e.setName === c.setName && normNum(e.number) === normNum(c.num)) {
            e.tcgplayerId = pid;
            e.img = detImg;
            if (resolvedSetCode) {
              e._tcgSetCode = resolvedSetCode.toUpperCase();
              if (!e._setCode) e._setCode = e._tcgSetCode;
            }
          }
        }
      }

      return {
        ...c,
        img:         resolvedImg,
        tcgplayerId: resolvedPid,
        set:         setFromScryfall ? c.set : (hit.set || (isMtg ? app.setCodeByName.get((c.setName || "").toLowerCase()) : "") || c.set),
        setName:     displaySetName,
      };
    });
    if (newlyCached.length) putCachedProducts(newlyCached);

    const invKeys         = new Set(invEnriched.map(itemDedupKey));
    const invBareKeys     = new Set(invEnriched.map(baseNameKey));
    const setFilterTarget = (setCode || sfSetName) ? { set: setCode, setName: sfSetName } : null;
    const catalogOnly     = catalogRaw.filter(c => {
      if (invKeys.has(itemDedupKey(c)) || invBareKeys.has(baseNameKey(c))) return false;
      if (setFilterTarget && !setsCompatible(setFilterTarget, c)) return false;
      return true;
    });

    results = inStockOnly ? invEnriched : [...invEnriched, ...catalogOnly];

    if (sfImg) {
      for (const r of results) {
        if (!hasRealImg(r) && (!cardNum || numMatches(r.num, cardNum))) r.img = sfImg;
      }
    }

    for (const r of results) {
      const resolvedPlId = getRowProductLineId(r);
      if (resolvedPlId > 0) r.productLineId = resolvedPlId;
      else if (r.productLineId == null && searchPlId > 0) r.productLineId = searchPlId;
    }

    if (results.length === 0 && sfCard) {
      const sfPrice = parseFloat(sfCard.prices?.usd ?? sfCard.prices?.usd_foil ?? 0) || 0;
      results = [{
        productLineId: 1,
        productLine:   "Magic",
        name: sfCard.name, num: sfCard.collector_number,
        set: sfCard.set.toUpperCase(), setName: sfCard.set_name,
        tcgplayerId: sfCard.tcgplayer_id || sfCard.tcgplayer_etched_id || null,
        baseSku: 0, marketPrice: sfPrice,
        img: sfImg || placeholderSvgDataUri("MTG"),
        fromInventory: false, variantTags: [], fromScryfall: true,
      }];
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
    el.manualStatus.textContent = `Lookup error: ${err.message}`;
    return;
  } finally {
    if (app.searchSeq === mySeq) {
      el.manualResultsGrid.classList.remove("is-loading");
    }
  }

  if (!results.length) {
    el.manualResultsGrid._catalogPager = null;
    if (el.trayFooter) el.trayFooter.style.display = "none";
    el.manualTray.classList.remove("open");
    if (inStockOnly) {
      el.manualStatus.innerHTML =
        `No in-stock matches found. <button type="button" class="status-action-btn" id="btn-fallback-catalog">Search full catalog</button>`;
      document.getElementById("btn-fallback-catalog")?.addEventListener("click", () => {
        el.btnInStockToggle.classList.remove("active");
        el.btnInStockToggle.setAttribute("aria-pressed", "false");
        updateFilterModeHint();
        handleManualSubmit();
      });
    } else {
      el.manualStatus.textContent = "No matches found.";
    }
    return;
  }

  const hasMore = Boolean(catalogPager && catalogPager.streams.some(s => s.hasMore));
  el.manualResultsGrid._results      = results;
  el.manualResultsGrid._foilType     = foilType;
  el.manualResultsGrid._condition    = condition;
  el.manualResultsGrid._catalogPager = catalogPager;
  renderTrayResults();
  el.manualTray.classList.add("open");
  el.manualStatus.textContent =
    `${results.length} match${results.length === 1 ? "" : "es"} found${hasMore ? " (more available)" : ""} — click to ${state.isBuyMode ? "add to buy list" : "add"}.`;

  const mpSlug = app.activeConfig.mpProductLineSlug || "";
  backfillTrayImages(results, {
    mpSlug, mySeq, signal, resolvedName,
  }).catch(() => {});
}

async function handleLoadMore() {
  const pager = el.manualResultsGrid._catalogPager;
  if (!pager || pager.loading || app.searchSeq !== pager.mySeq) return;
  const activeStreams = pager.streams.filter(s => s.hasMore);
  if (!activeStreams.length) return;

  pager.loading = true;
  if (el.trayLoadMoreBtn) {
    el.trayLoadMoreBtn.disabled    = true;
    el.trayLoadMoreBtn.textContent = "Loading…";
  }

  const signal = _searchAbortCtrl?.signal || null;
  const fetched = [];
  try {
    const streamResults = await Promise.all(
      activeStreams.map(async s => {
        const meta = await searchMpCatalog(
          pager.query, s.slug, pager.cardNum, pager.searchName,
          CATALOG_PAGE_SIZE, pager.useSlug, pager.includeOutOfStock, pager.sellerKey,
          s.nextFrom, pager.useCode, { signal, withMeta: true }
        );
        return { stream: s, meta };
      })
    );
    if (app.searchSeq !== pager.mySeq || signal?.aborted) return;

    for (const { stream, meta } of streamResults) {
      stream.nextFrom = meta.nextFrom;
      if (meta.totalResults != null) stream.totalResults = meta.totalResults;
      stream.hasMore = computeStreamHasMore(meta);
      fetched.push(...meta.items);
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
    el.manualStatus.textContent = `Lookup error: ${err.message}`;
    return;
  } finally {
    if (el.manualResultsGrid._catalogPager === pager) pager.loading = false;
  }

  if (app.searchSeq !== pager.mySeq || signal?.aborted) return;

  const results      = el.manualResultsGrid._results || [];
  const existingIds  = new Set(results.filter(r => r.tcgplayerId != null).map(r => `id:${r.tcgplayerId}`));
  const existingKeys = new Set(results.map(itemDedupKey));
  const existingBare = new Set(results.map(baseNameKey));
  const setFilterTarget = (pager.setCode || pager.sfSetName)
    ? { set: pager.setCode, setName: pager.sfSetName } : null;

  const newItems = [];
  for (const c of fetched) {
    const idKey = c.tcgplayerId != null ? `id:${c.tcgplayerId}` : null;
    const ek    = itemDedupKey(c);
    const bk    = baseNameKey(c);
    if ((idKey && existingIds.has(idKey)) || existingKeys.has(ek) || existingBare.has(bk)) continue;
    if (setFilterTarget && !setsCompatible(setFilterTarget, c)) continue;
    const resolvedPlId = getRowProductLineId(c);
    if (resolvedPlId > 0) c.productLineId = resolvedPlId;
    else if (c.productLineId == null && pager.searchPlId > 0) c.productLineId = pager.searchPlId;
    if (idKey) existingIds.add(idKey);
    existingKeys.add(ek);
    existingBare.add(bk);
    newItems.push(c);
  }

  if (newItems.length === 0) {
    for (const s of pager.streams) s.hasMore = false;
  } else {
    results.push(...newItems);
  }

  const stillHasMore = pager.streams.some(s => s.hasMore);
  const prevScroll   = el.manualTray.scrollTop;
  renderTrayResults();
  el.manualTray.scrollTop = prevScroll;
  el.manualStatus.textContent =
    `${results.length} match${results.length === 1 ? "" : "es"} found${stillHasMore ? " (more available)" : ""}.`;

  if (newItems.length > 0) {
    const mpSlug = app.activeConfig.mpProductLineSlug || "";
    backfillTrayImages(results, {
      mpSlug, mySeq: pager.mySeq, signal, resolvedName: pager.searchName,
    }).catch(() => {});
  }
}

function addResultToActiveList(item, foilType, condition) {
  if (state.isBuyMode && hooks.addCardToBuyList) {
    const ft   = foilType  || item?.foilType  || "";
    const cond = condition || item?.condition || "";
    hooks.addCardToBuyList(item, ft, cond);
    return;
  }
  addCardToCartWithFlash(item, foilType, condition);
}

function updateFilterModeHint() {
  if (!el.manualFilterModeHint) return;
  const inStock = Boolean(el.btnInStockToggle?.classList.contains("active"));
  el.manualFilterModeHint.textContent = inStock ? "Filter inventory:" : "Add-as defaults:";
}

export function initSearchEvents() {
  updateFilterModeHint();
  hooks.rerenderSearchTray = () => {
    if (el.manualTray.classList.contains("open") && el.manualResultsGrid._results?.length) {
      renderTrayResults();
    }
  };

  const pickTrayCard = cardEl => {
    const list = el.manualResultsGrid._results || [];
    const item = list[+cardEl.dataset.idx];
    if (!item) return;
    const foilVal = app.activeConfig.showFoilSelect === false ? "" : el.manualFoil.value;
    addResultToActiveList(item, foilVal, el.manualCond.value);
  };

  hooks.syncInStockForMode = isBuy => {
    if (isBuy) _sellInStockOnly = el.btnInStockToggle.classList.contains("active");
    else       _buyInStockOnly  = el.btnInStockToggle.classList.contains("active");
    const next = isBuy ? _buyInStockOnly : _sellInStockOnly;
    el.btnInStockToggle.classList.toggle("active", next);
    el.btnInStockToggle.setAttribute("aria-pressed", String(next));
    updateFilterModeHint();
    if (el.manualTray.classList.contains("open") || el.manualName.value.trim() || el.manualSet.value.trim() || el.manualNum.value.trim()) {
      handleManualSubmit();
    }
  };
  hooks.refreshSearchOnFilterChange = () => {
    if (el.manualTray.classList.contains("open") || el.manualName.value.trim() || el.manualSet.value.trim() || el.manualNum.value.trim()) {
      handleManualSubmit();
    }
  };

  el.btnInStockToggle.addEventListener("click", () => {
    el.btnInStockToggle.classList.toggle("active");
    const active = el.btnInStockToggle.classList.contains("active");
    el.btnInStockToggle.setAttribute("aria-pressed", String(active));
    if (state.isBuyMode) _buyInStockOnly = active;
    else                 _sellInStockOnly = active;
    updateFilterModeHint();
    if (el.manualTray.classList.contains("open") || el.manualName.value.trim() || el.manualSet.value.trim() || el.manualNum.value.trim()) {
      handleManualSubmit();
    }
  });
  el.manualCond?.addEventListener("change", () => {
    if (!el.manualTray.classList.contains("open")) return;
    el.manualResultsGrid._condition = el.manualCond.value;
    if (el.btnInStockToggle.classList.contains("active")) handleManualSubmit();
    else renderTrayResults();
  });
  el.manualFoil?.addEventListener("change", () => {
    if (!el.manualTray.classList.contains("open")) return;
    el.manualResultsGrid._foilType = (app.activeConfig.showFoilSelect === false) ? "" : el.manualFoil.value;
    if (el.btnInStockToggle.classList.contains("active")) handleManualSubmit();
    else renderTrayResults();
  });
  [el.manualName, el.manualSet, el.manualNum].forEach(inp => {
    inp?.addEventListener("input", scheduleLiveInventorySearch);
    inp?.addEventListener("keydown", e => {
      if (e.key !== "ArrowDown") return;
      const openList = inp.closest(".field")?.querySelector(".set-typeahead-list:not([hidden])");
      if (openList) return;
      if (!el.manualTray.classList.contains("open")) return;
      const firstCard = el.manualResultsGrid.querySelector(".result-card[data-idx]");
      if (firstCard) {
        e.preventDefault();
        firstCard.focus();
      }
    });
  });
  el.traySort?.addEventListener("change", () => {
    if ((el.manualResultsGrid._results?.length ?? 0) > 1) renderTrayResults();
  });
  el.manualForm.addEventListener("submit", handleManualSubmit);
  el.trayLoadMoreBtn?.addEventListener("click", handleLoadMore);
  const clearSearchAndTray = () => {
    if (_liveSearchTimer) { clearTimeout(_liveSearchTimer); _liveSearchTimer = null; }
    _searchAbortCtrl?.abort();
    el.manualTray.classList.remove("open");
    el.manualResultsGrid._results      = [];
    el.manualResultsGrid._catalogPager = null;
    if (el.trayFooter) el.trayFooter.style.display = "none";
    el.manualResultsGrid.innerHTML = "";
    el.manualResultsGrid.classList.remove("is-loading");
    clearManualInputs();
    const savedFoil = (app.settingsCfg?.posDefaultFoil || {})[String(app.productLineId)] ?? "";
    el.manualFoil.value = (app.activeConfig.showFoilSelect !== false && [...el.manualFoil.options].some(o => o.value === savedFoil)) ? savedFoil : "";
    const savedCond = app.settingsCfg?.posDefaultCond ?? "";
    el.manualCond.value = [...el.manualCond.options].some(o => o.value === savedCond) ? savedCond : "";
    el.manualStatus.textContent = "Enter Set+# or Name and press Enter.";
    focusManualSearch();
  };
  el.closeTrayBtn.addEventListener("click", clearSearchAndTray);
  el.manualResultsGrid.addEventListener("click", e => {
    const micro = e.target.closest("[data-card-action]");
    if (micro) {
      e.stopPropagation();
      const list = el.manualResultsGrid._results || [];
      const item = list[+micro.dataset.idx];
      if (!item) return;
      if (micro.dataset.cardAction === "price-check") {
        hooks.openPriceCheckModal?.(item);
        return;
      }
      if (micro.dataset.cardAction === "fix-stock") {
        const cond = item.condition || el.manualResultsGrid._condition || "Near Mint";
        const foil = item.foilType  || el.manualResultsGrid._foilType  || "Normal";
        const p    = resolvePrice({ ...item, condition: cond, foilType: foil });
        if (p.sku > 0) {
          hooks.openStockAdjustModal?.({
            card: item, sku: p.sku, condition: cond, foilType: foil,
            stock: p.stock ?? 0, listedPrice: p.listedPrice ?? p.unitPrice, marketPrice: p.marketPrice,
          });
        }
      }
      return;
    }
    const card = e.target.closest("[data-idx]");
    if (card) pickTrayCard(card);
  });
  el.manualResultsGrid.addEventListener("keydown", e => {
    if (e.target.closest("[data-card-action]")) return;
    const card = e.target.closest("[data-idx]");
    if (!card) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      pickTrayCard(card);
      return;
    }
    const cards = [...el.manualResultsGrid.querySelectorAll(".result-card[data-idx]")];
    const idx   = cards.indexOf(card);
    if (e.key === "ArrowRight") {
      e.preventDefault();
      cards[Math.min(idx + 1, cards.length - 1)]?.focus();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      cards[Math.max(idx - 1, 0)]?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const firstTop = cards[0]?.getBoundingClientRect().top ?? 0;
      let cols = 0;
      for (const c of cards) {
        if (Math.abs(c.getBoundingClientRect().top - firstTop) < 8) cols++;
        else break;
      }
      const step = Math.max(1, cols);
      const nextIdx = e.key === "ArrowDown"
        ? Math.min(idx + step, cards.length - 1)
        : Math.max(idx - step, 0);
      cards[nextIdx]?.focus();
    }
  });
}
