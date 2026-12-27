/**
 * inventorySync.js — Live CSV inventory loading, Scryfall set-code enrichment,
 * persistent productId cache stamping, and diagnostic background image sync.
 */
import {
  normNum, numMatches, productImageUrl, productCacheKey,
  loadProductIdCache, getCachedProduct, putCachedProducts,
  flushProductIdCache, getProductIdCache,
} from "../api/httpHelpers.js";
import { downloadLiveExportCSV, parseLiveExportCSV } from "../api/pricingApi.js";
import { searchMpCatalog, getMpSetSlug, fetchMpSellerSetSlugs, fetchMpCategorySets } from "../api/qlApi.js";
import { fetchScryfallSets } from "../api/scryfallApi.js";
import { recordTcgProductColors } from "../api/mtgMetaCache.js";
import { idbGet, idbSet, IDB_KEYS } from "../api/idbCache.js";
import { syncInventoryAgeFromCsv } from "./sheetsAnalytics.js";
import {
  app, state, el, hooks, PRODUCT_LINE_CONFIGS,
  mergeProductLineMetadata, markSessionExpired, normSetToken, sleep, showToast,
} from "./posState.js";
import { resolvePrice, hydrateRowMarketPricing } from "./pricing.js";
import { renderCart } from "./cart.js";
import { initSetTypeahead, initCardNameTypeahead } from "./typeahead.js";

const INVENTORY_POLL_INTERVAL_MS        = 10 * 60 * 1000; // 10 min
const INVENTORY_STALE_CATCHUP_MS        = 5 * 60 * 1000;  // 5 min
const INVENTORY_AGE_SYNC_MIN_INTERVAL_MS = 60 * 60 * 1000; // 60 min

let _imageSyncPromise   = null;
let _loadInvPromise     = null;
let _freshnessTimer     = null;
let _invPollTimer       = null;
let _invVisibilityBound = false;
let _invLoadError       = false;
let _cachedSnapTs       = 0;
let _lastAgeSyncAt      = 0;

function formatAgeLabel(ts) {
  if (!ts) return "";
  const mins = Math.floor((Date.now() - ts) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
}

function formatInventoryAgeSuffix(isCached = false, refreshing = false) {
  if (isCached) {
    const age = formatAgeLabel(_cachedSnapTs);
    return age ? ` (cached ${age} · refreshing…)` : " (cached · refreshing…)";
  }
  if (refreshing) return " · refreshing…";
  if (!app.inventoryLoadedAt) return "";
  return ` · ${formatAgeLabel(app.inventoryLoadedAt)} ⟳`;
}

export function renderInventoryStatusText({ isCached = false, refreshing = false } = {}) {
  if (!el.inventoryStatus || app.inventory.size === 0) return;
  const inStockSkuCount = app.inventory.inStockSkuCount ?? app.inventory.skuCount ?? app.inventory.size;
  const totalCards      = app.inventory.totalCards ?? 0;
  const mins = app.inventoryLoadedAt ? Math.floor((Date.now() - app.inventoryLoadedAt) / 60_000) : 0;
  el.inventoryStatus.classList.toggle("inventory-status-btn--stale", !isCached && !refreshing && !_invLoadError && mins >= 45);
  el.inventoryStatus.textContent =
    `Inventory: ${inStockSkuCount.toLocaleString()} SKUs · ${totalCards.toLocaleString()} cards` +
    formatInventoryAgeSuffix(isCached, refreshing);
}

export function initInventoryRefreshUI() {
  el.inventoryStatus?.addEventListener("click", async () => {
    if (_loadInvPromise) return;
    el.inventoryStatus.disabled = true;
    try {
      await loadInventory({ manual: true });
    } finally {
      if (el.inventoryStatus) el.inventoryStatus.disabled = false;
    }
  });
  if (!window.__POS_TEST_MODE && !_freshnessTimer) {
    _freshnessTimer = setInterval(() => {
      if (!_invLoadError && app.inventoryLoadedAt > 0 && !_loadInvPromise) {
        renderInventoryStatusText({ isCached: false });
      }
    }, 60_000);
  }
}

const SYNC_COOLDOWN_KEY = "posImageSyncCooldown";
const SYNC_COOLDOWN_MS  = 24 * 60 * 60 * 1000; // 24 h cooldown for unmatchable items on background sync

async function loadSyncCooldown() {
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      const stored = await chrome.storage.local.get(SYNC_COOLDOWN_KEY);
      const raw = stored?.[SYNC_COOLDOWN_KEY];
      if (raw && typeof raw === "object") {
        const now = Date.now();
        const pruned = {};
        for (const [k, ts] of Object.entries(raw)) {
          if (typeof ts === "number" && now - ts < SYNC_COOLDOWN_MS) pruned[k] = ts;
        }
        return pruned;
      }
    }
  } catch { /* ignore */ }
  return {};
}

async function saveSyncCooldown(map) {
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      await chrome.storage.local.set({ [SYNC_COOLDOWN_KEY]: map });
    }
  } catch { /* ignore */ }
}

function entrySyncKey(e) {
  return productCacheKey(e.productLine, e.setName, e.rawProductName || e.cardName, e.number);
}

/**
 * Strip all parentheticals and trailing " - <variant>" only as a final fallback
 * after exact rawProductName and cleaned cardName+num checks.
 */
function _coreName(name) {
  return String(name || "")
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+-\s+[^-]+$/, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .toLowerCase();
}

function _plSlugForCsvLine(productLineName) {
  const low = String(productLineName || "").trim().toLowerCase();
  for (const cfg of Object.values(PRODUCT_LINE_CONFIGS)) {
    if (cfg.productLineName.toLowerCase() === low && cfg.mpProductLineSlug) {
      return cfg.mpProductLineSlug;
    }
  }
  return "";
}

/* ── Set-code enrichment (strictly scoped to Magic: The Gathering) ── */
export function enrichInventoryWithSetCodes() {
  if (!app.inventory?.nameIndex || !app.setCodeByName.size) return;

  const scryfallCmdSets = app.scryfallSets
    .filter(s => s.type === "commander")
    .map(s => ({ code: s.code, base: s.name.toLowerCase().replace(/\s+commander$/i, "").trim() }));

  function resolveCode(tcgName) {
    const lc = tcgName.toLowerCase();

    let code = app.setCodeByName.get(lc);
    if (code) return code;

    const ubStripped = lc.replace(/^universes beyond:\s*/i, "");
    code = app.setCodeByName.get(ubStripped);
    if (code) return code;

    const cmdM = tcgName.match(/^Commander:\s*(.+)$/i);
    if (cmdM) {
      const baseNorm = cmdM[1].toLowerCase().replace(/^universes beyond:\s*/i, "");
      code = app.setCodeByName.get(baseNorm + " commander");
      if (code) return code;
      for (const cs of scryfallCmdSets) {
        if (cs.base.length >= 4 && baseNorm.includes(cs.base)) return cs.code;
      }
    }

    if (lc.includes("commander") || ubStripped !== lc) {
      for (const cs of scryfallCmdSets) {
        if (!cs.base.startsWith("commander") && cs.base.length >= 4 && ubStripped.includes(cs.base)) {
          return cs.code;
        }
      }
    }

    // Strip trailing " Reprints" / " Kit" (TCGplayer suffix Scryfall omits)
    const trailStripped = lc.replace(/\s+(?:reprints?|kit)$/i, "");
    if (trailStripped !== lc) {
      code = app.setCodeByName.get(trailStripped);
      if (code) return code;
    }

    return "";
  }

  for (const entries of app.inventory.nameIndex.values()) {
    for (const e of entries) {
      if (!e._setCode) {
        if (!e.productLine || e.productLine.toLowerCase() === "magic") {
          if (e.setName) e._setCode = resolveCode(e.setName);
        } else {
          const fromCat = e.setName ? app.catalogSetCodeByName.get(e.setName.toLowerCase()) : "";
          const fromNum = (e.number && e.number.includes("-"))
            ? e.number.slice(0, e.number.lastIndexOf("-")).toUpperCase()
            : "";
          e._setCode = fromCat || fromNum || "";
        }
      }
    }
  }
}

const SCRYFALL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function applyScryfallSets(sets) {
  app.scryfallSets = sets;
  for (const s of sets) {
    app.setCodeByName.set(s.name.toLowerCase(), s.code);
    app.setNameByCode.set(s.code, s.name);
  }
  enrichInventoryWithSetCodes();
  initSetTypeahead();
}

export async function loadScryfallSets() {
  try {
    let usedCache = false;
    const cached = await idbGet(IDB_KEYS.SCRYFALL_SETS);
    if (Array.isArray(cached?.sets) && cached.sets.length > 0) {
      applyScryfallSets(cached.sets);
      usedCache = true;
      if (cached.ts && Date.now() - cached.ts < SCRYFALL_CACHE_TTL_MS) return;
    }
    const sets = await fetchScryfallSets();
    applyScryfallSets(sets);
    idbSet(IDB_KEYS.SCRYFALL_SETS, { sets, ts: Date.now() }).catch(() => {});
    if (usedCache) renderCart();
  } catch (e) {
    console.warn("[POS] Scryfall sets load failed:", e.message);
  }
}

/**
 * Pre-populates live TCGplayer set codes & names for non-MTG product lines
 * (Pokémon, One Piece, Riftbound) so the Set Code typeahead works immediately
 * even for sets not yet in local inventory.
 */
export async function loadCatalogSets() {
  const nonMtg = Object.entries(PRODUCT_LINE_CONFIGS)
    .map(([id, cfg]) => ({ plId: Number(id), cfg }))
    .filter(({ plId, cfg }) => plId !== 1 && cfg.categoryId > 0);

  await Promise.all(nonMtg.map(async ({ plId, cfg }) => {
    try {
      const sets = await fetchMpCategorySets(cfg.categoryId);
      if (!sets.length) return;
      app.catalogSetsByPl.set(plId, sets);
      for (const s of sets) {
        if (s.code && s.name) {
          app.catalogSetNameByCode.set(`${plId}|${s.code}`, s.name);
          if (!app.catalogSetNameByCode.has(s.code)) app.catalogSetNameByCode.set(s.code, s.name);
          app.catalogSetCodeByName.set(s.name.toLowerCase(), s.code);
        }
      }
    } catch { /* ignore per-line set fetch failure */ }
  }));

  enrichInventoryWithSetCodes();
  initSetTypeahead();
}

/* ── Persistent productId cache stamping & delta sync ───────────── */

export function stampInventoryFromProductCache(invMap) {
  if (!invMap?.nameIndex) return { totalInStock: 0, cachedInStock: 0, missedInStock: 0 };
  let totalInStock = 0, cachedInStock = 0, missedInStock = 0;
  let missedNumberless = 0, missedNoSetName = 0, missedUnmappedPl = 0;
  const missedByPl   = {};
  const sampleMisses = [];

  for (const entries of invMap.nameIndex.values()) {
    for (const e of entries) {
      // Check exact rawProductName key first, then cleaned cardName key (preserves existing cache hits)
      const hit = (e.rawProductName && getCachedProduct(e.productLine, e.setName, e.rawProductName, e.number))
        || getCachedProduct(e.productLine, e.setName, e.cardName, e.number);
      if (hit?.productId) {
        e.tcgplayerId = hit.productId;
        e.img = productImageUrl(hit.productId);
        if (hit.setCode) {
          e._tcgSetCode = hit.setCode.toUpperCase();
          if (!e._setCode) e._setCode = e._tcgSetCode;
        }
      }
      if (e.qty > 0) {
        totalInStock++;
        if (e.tcgplayerId) {
          cachedInStock++;
        } else {
          missedInStock++;
          const pl = e.productLine || "(none)";
          missedByPl[pl] = (missedByPl[pl] || 0) + 1;
          if (!e.number) missedNumberless++;
          if (!e.setName) missedNoSetName++;
          if (!_plSlugForCsvLine(e.productLine)) missedUnmappedPl++;
          if (sampleMisses.length < 15) {
            sampleMisses.push({
              skuId: e.skuId,
              productLine: e.productLine,
              setName: e.setName,
              cardName: e.cardName,
              number: e.number || "(empty)",
              condition: e.condition,
              foilType: e.foilType,
              cacheKey: productCacheKey(e.productLine, e.setName, e.cardName, e.number),
            });
          }
        }
      }
    }
  }
  return {
    totalInStock,
    cachedInStock,
    missedInStock,
    missedNumberless,
    missedNoSetName,
    missedUnmappedPl,
    missedByPl,
    sampleMisses,
  };
}

function collectUncachedInStockGroups(invMap, cooldownMap = null) {
  const groups = new Map();
  if (!invMap?.nameIndex) return groups;
  const now = Date.now();
  for (const entries of invMap.nameIndex.values()) {
    for (const e of entries) {
      if (e.qty <= 0 || e.tcgplayerId || !e.setName || !e.productLine) continue;
      if (cooldownMap) {
        const ts = cooldownMap[entrySyncKey(e)];
        if (ts && now - ts < SYNC_COOLDOWN_MS) continue;
      }
      const plSlug = _plSlugForCsvLine(e.productLine);
      if (!plSlug) continue;
      const key = `${plSlug}|${e.setName}`;
      let g = groups.get(key);
      if (!g) {
        g = { plSlug, productLine: e.productLine, setName: e.setName, entries: [] };
        groups.set(key, g);
      }
      g.entries.push(e);
    }
  }
  return groups;
}

export async function syncMissingInventoryImages({ background = false, onProgress = null } = {}) {
  if (_imageSyncPromise) return _imageSyncPromise;

  const run = (async () => {
    await loadProductIdCache();
    stampInventoryFromProductCache(app.inventory);

    const cooldownMap = await loadSyncCooldown();
    // Background sync respects 24 h cooldown; manual Settings sync retries everything
    const groups = collectUncachedInStockGroups(app.inventory, background ? cooldownMap : null);
    if (groups.size === 0) {
      const res = { synced: 0, remaining: 0, totalMisses: 0, setsProcessed: 0 };
      onProgress?.({ phase: "done", ...res });
      return res;
    }

    const sellerKey = (app.settingsCfg.posSellerKey || "").trim();
    if (!sellerKey) {
      const totalMisses = [...groups.values()].reduce((s, g) => s + g.entries.length, 0);
      const res = { synced: 0, remaining: totalMisses, totalMisses, setsProcessed: 0, noSellerKey: true };
      onProgress?.({ phase: "no-seller-key", ...res });
      return res;
    }

    const totalMisses   = [...groups.values()].reduce((s, g) => s + g.entries.length, 0);
    const activePlSlugs = [...new Set([...groups.values()].map(g => g.plSlug))];
    onProgress?.({ phase: "aggregations", setsDone: 0, setsTotal: groups.size, synced: 0, totalMisses });

    const slugsByPl = new Map();
    await Promise.all(activePlSlugs.map(async plSlug => {
      const displayToSlug = await fetchMpSellerSetSlugs(plSlug, sellerKey);
      const normToSlug    = new Map();
      for (const [disp, slug] of displayToSlug) {
        normToSlug.set(normSetToken(disp), slug);
      }
      slugsByPl.set(plSlug, { displayToSlug, normToSlug });
    }));

    const tasks           = [];
    const missingSetSlugs = [];
    for (const g of groups.values()) {
      const plSlugs = slugsByPl.get(g.plSlug);
      const setSlug = plSlugs?.displayToSlug.get(g.setName)
        || plSlugs?.normToSlug.get(normSetToken(g.setName))
        || getMpSetSlug(g.setName)
        || "";
      if (setSlug) {
        tasks.push({ ...g, setSlug });
      } else {
        missingSetSlugs.push({
          productLine: g.productLine,
          setName: g.setName,
          count: g.entries.length,
          sample: g.entries.slice(0, 3).map(e => `${e.cardName} #${e.number || "(none)"}`),
        });
      }
    }

    console.warn("[POS][ImageSync] Starting delta sync:", {
      background,
      totalMisses,
      groupCount: groups.size,
      resolvedSetTasks: tasks.length,
      unresolvedSetSlugs: missingSetSlugs.length,
      aggregationRequests: activePlSlugs.length,
      cacheSizeBefore: getProductIdCache().size,
    });
    if (missingSetSlugs.length) {
      console.warn("[POS][ImageSync] Sets skipped (no setSlug found in seller aggregations):", missingSetSlugs);
    }

    let setsDone       = 0;
    let synced         = 0;
    let nextIdx        = 0;
    let totalPageCalls = 0;
    const unmatchedDiagnostics = [];
    const CONCURRENCY = 3;
    const PAGE_SIZE   = 50;
    const MAX_PAGES   = 40;
    const PAGE_DELAY  = background ? 120 : 80;

    const processSetTask = async task => {
      const seenProductIds  = new Set();
      const fetchedProducts = [];
      const toCache         = [];
      const uncached        = new Set(task.entries);
      let pagesForSet       = 0;

      // Include Sealed Products whenever a set has Unopened or numberless entries
      const includeSealed = task.entries.some(
        e => !e.number || String(e.condition || "").toLowerCase() === "unopened"
      );

      for (let page = 0; page < MAX_PAGES && uncached.size > 0; page++) {
        pagesForSet++;
        totalPageCalls++;
        // eslint-disable-next-line no-await-in-loop
        const chunk = await searchMpCatalog(
          "", task.plSlug, "", "", PAGE_SIZE,
          task.setSlug, false, sellerKey, page * PAGE_SIZE, "",
          { cardsOnly: !includeSealed }
        );
        if (!chunk.length) break;

        for (const p of chunk) {
          const pid = Math.round(Number(p.tcgplayerId));
          if (!pid || seenProductIds.has(pid)) continue;
          seenProductIds.add(pid);
          fetchedProducts.push(p);

          const pRawLow  = (p.rawProductName || p.name || "").toLowerCase();
          const pNameLow = (p.name || "").toLowerCase();
          const pCoreLow = _coreName(p.rawProductName || p.name);
          const pNumNorm = normNum(p.num);
          const pSetCode = p.setCode || "";
          const pImg     = productImageUrl(pid);

          for (const entry of uncached) {
            const eRawLow  = (entry.rawProductName || entry.cardName || "").toLowerCase();
            const eNameLow = (entry.cardName || "").toLowerCase();
            const eCoreLow = _coreName(entry.rawProductName || entry.cardName);
            const eNumNorm = normNum(entry.number);

            // 1. Exact TCGplayer catalog Product Name match (highest precision, zero heuristics)
            const rawMatch   = Boolean(eRawLow && eRawLow === pRawLow);
            // 2. Cleaned display name + collector number match
            const cleanMatch = Boolean(eNameLow && eNameLow === pNameLow && numMatches(entry.number, p.num));
            // 3. Fallback: core name + non-empty exact collector number match
            const coreMatch  = Boolean(eCoreLow && eCoreLow === pCoreLow && eNumNorm && eNumNorm === pNumNorm);
            if (!rawMatch && !cleanMatch && !coreMatch) continue;

            entry.tcgplayerId = pid;
            entry.img = pImg;
            if (pSetCode) {
              entry._tcgSetCode = pSetCode.toUpperCase();
              if (!entry._setCode) entry._setCode = entry._tcgSetCode;
            }
            toCache.push({
              productLine: entry.productLine,
              setName:     entry.setName,
              cardName:    entry.rawProductName || entry.cardName,
              num:         entry.number,
              productId:   pid,
              setCode:     entry._setCode || pSetCode,
            });
            delete cooldownMap[entrySyncKey(entry)];
            uncached.delete(entry);
            synced++;
          }
        }

        if (chunk.length < PAGE_SIZE) break;
        // eslint-disable-next-line no-await-in-loop
        await sleep(PAGE_DELAY);
      }

      if (uncached.size > 0) {
        const now = Date.now();
        const missedDetails = [...uncached].map(entry => {
          cooldownMap[entrySyncKey(entry)] = now;
          const eCore = _coreName(entry.rawProductName || entry.cardName);
          const eNum  = normNum(entry.number);
          const nearMisses = fetchedProducts
            .filter(p => {
              const pCore = _coreName(p.rawProductName || p.name);
              const pNum  = normNum(p.num);
              return (eNum && pNum && eNum === pNum)
                || (eCore && pCore && (pCore === eCore || pCore.includes(eCore) || eCore.includes(pCore)));
            })
            .slice(0, 3)
            .map(p => ({ apiName: p.rawProductName || p.name, apiNum: p.num || "(empty)", apiProductId: p.tcgplayerId }));

          const reason = nearMisses.length
            ? "name_or_num_mismatch"
            : fetchedProducts.length === 0
              ? "mp_search_returned_0_products_for_set"
              : "not_returned_by_mp_search";
          return {
            skuId: entry.skuId,
            rawProductName: entry.rawProductName || entry.cardName,
            cardName: entry.cardName,
            number: entry.number || "(empty)",
            condition: entry.condition,
            foilType: entry.foilType,
            qty: entry.qty,
            reason,
            nearMisses,
          };
        });
        unmatchedDiagnostics.push({
          productLine: task.productLine,
          setName: task.setName,
          setSlug: task.setSlug,
          pagesFetched: pagesForSet,
          apiProductsReturned: fetchedProducts.length,
          matchedInSet: task.entries.length - uncached.size,
          unmatchedCount: uncached.size,
          unmatched: missedDetails,
        });
      }

      if (toCache.length) putCachedProducts(toCache);
      if (task.plSlug === "magic" && fetchedProducts.length) {
        const colorPairs = fetchedProducts
          .filter(p => p.tcgplayerId && Array.isArray(p.colors))
          .map(p => ({ productId: p.tcgplayerId, colors: p.colors }));
        if (colorPairs.length) recordTcgProductColors(colorPairs);
      }
      setsDone++;
      if (setsDone % 5 === 0) await flushProductIdCache();
      onProgress?.({ phase: "syncing", setsDone, setsTotal: tasks.length, synced, totalMisses });
    };

    const workers = Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, async () => {
      while (nextIdx < tasks.length) {
        const task = tasks[nextIdx++];
        // eslint-disable-next-line no-await-in-loop
        await processSetTask(task).catch(err => {
          console.warn(`[POS][ImageSync] Set task failed for "${task.setName}":`, err?.message);
          setsDone++;
        });
      }
    });
    await Promise.all(workers);
    await flushProductIdCache();
    // Also mark sets with no resolved setSlug under cooldown so they don't re-trigger on every open
    if (missingSetSlugs.length) {
      const now = Date.now();
      for (const g of groups.values()) {
        if (!tasks.some(t => t.plSlug === g.plSlug && t.setName === g.setName)) {
          for (const e of g.entries) cooldownMap[entrySyncKey(e)] = now;
        }
      }
    }
    await saveSyncCooldown(cooldownMap);

    const remaining    = collectUncachedInStockGroups(app.inventory);
    const remCount     = [...remaining.values()].reduce((s, g) => s + g.entries.length, 0);
    const reasonCounts = {};
    for (const d of unmatchedDiagnostics) {
      for (const u of d.unmatched) {
        reasonCounts[u.reason] = (reasonCounts[u.reason] || 0) + 1;
      }
    }
    if (missingSetSlugs.length) {
      reasonCounts.missing_set_slug = missingSetSlugs.reduce((s, m) => s + m.count, 0);
    }

    console.warn("[POS][ImageSync] Sync finished:", {
      totalApiRequests: activePlSlugs.length + totalPageCalls,
      aggregationCalls: activePlSlugs.length,
      setPageCalls: totalPageCalls,
      setsProcessed: setsDone,
      synced,
      remaining: remCount,
      cacheSizeAfter: getProductIdCache().size,
      remainingReasonCounts: reasonCounts,
    });
    if (unmatchedDiagnostics.length) {
      console.warn("[POS][ImageSync] Unmatched set details (expand to inspect nearMisses):", unmatchedDiagnostics);
    }

    const res = { synced, remaining: remCount, totalMisses, setsProcessed: setsDone };
    onProgress?.({ phase: "done", ...res });
    return res;
  })();

  _imageSyncPromise = run.finally(() => { _imageSyncPromise = null; });
  return _imageSyncPromise;
}

/* ── Inventory load (deduplicated, session-safe, feeds dynamic metadata) ── */

function ingestInventoryMetadata(invMap) {
  if (!invMap?.conditionsByProductLine && !invMap?.printingsByProductLine) return;
  for (const [idStr, cfg] of Object.entries(PRODUCT_LINE_CONFIGS)) {
    const plLow = cfg.productLineName.toLowerCase();
    const conds = [...(invMap.conditionsByProductLine?.get(plLow) ?? [])];
    const foils = [...(invMap.printingsByProductLine?.get(plLow)  ?? [])];
    if (conds.length || foils.length) {
      mergeProductLineMetadata(Number(idStr), { conditions: conds, printings: foils });
    }
  }
}

function applyParsedInventory(csv, { isCached = false } = {}) {
  app.inventory = parseLiveExportCSV(csv);
  if (!isCached) {
    app.inventoryLoadedAt = Date.now();
    _invLoadError = false;
    el.inventoryStatus?.classList.remove("inventory-status-btn--err", "inventory-status-btn--stale");
  }
  app.priceCache.clear();
  enrichInventoryWithSetCodes();
  ingestInventoryMetadata(app.inventory);
  const cacheStats      = stampInventoryFromProductCache(app.inventory);
  const skuCount        = app.inventory.skuCount ?? app.inventory.size;
  const inStockSkuCount = app.inventory.inStockSkuCount ?? skuCount;
  const totalCards      = app.inventory.totalCards ?? 0;
  const excludedZero    = app.inventory.zeroQtyExcluded ?? 0;
  renderInventoryStatusText({ isCached });
  el.inventoryStatus.title = (excludedZero > 0
    ? `${inStockSkuCount.toLocaleString()} in-stock SKUs (${excludedZero.toLocaleString()} zero-qty SKUs excluded)`
    : `${inStockSkuCount.toLocaleString()} in-stock SKUs`) + " · Click to reload live inventory";
  initCardNameTypeahead();
  initSetTypeahead();
  renderCart();
  hooks.onInventoryLoaded?.({ isCached });
  return { cacheStats, skuCount, inStockSkuCount, totalCards };
}

export async function loadInventory({ manual = false, silent = false } = {}) {
  if (_loadInvPromise) return _loadInvPromise;
  if (!manual && !app.sessionOk && app.inventory.size > 0) {
    return { ok: false, skipped: true };
  }

  _loadInvPromise = (async () => {
    let appliedCached = false;
    try {
      if (silent && app.inventory.size > 0) {
        renderInventoryStatusText({ isCached: false, refreshing: true });
      } else {
        el.inventoryStatus.textContent = "Loading inventory…";
      }
      const liveCsvPromise = downloadLiveExportCSV();

      // Stale-while-revalidate on cold start: hydrate from IndexedDB immediately
      if (app.inventory.size === 0) {
        const [cachedSnap] = await Promise.all([
          idbGet(IDB_KEYS.INVENTORY_CSV),
          loadProductIdCache(),
        ]);
        if (cachedSnap?.csv && typeof cachedSnap.csv === "string") {
          _cachedSnapTs = Number(cachedSnap.ts) || 0;
          applyParsedInventory(cachedSnap.csv, { isCached: true });
          appliedCached = true;
        }
      } else {
        await loadProductIdCache();
      }

      const csv = await liveCsvPromise;
      const { cacheStats, skuCount, inStockSkuCount, totalCards } = applyParsedInventory(csv, { isCached: false });
      idbSet(IDB_KEYS.INVENTORY_CSV, { csv, ts: Date.now() }).catch(() => {});
      if (manual) {
        showToast(`Live inventory updated (${inStockSkuCount.toLocaleString()} in-stock SKUs).`, {
          variant:    "success",
          durationMs: 2600,
        });
      }
      const shouldSyncAge = manual
        || _lastAgeSyncAt === 0
        || (Date.now() - _lastAgeSyncAt) >= INVENTORY_AGE_SYNC_MIN_INTERVAL_MS;
      if (!window.__POS_TEST_MODE && shouldSyncAge) {
        _lastAgeSyncAt = Date.now();
        syncInventoryAgeFromCsv(csv, { interactive: false }).catch(() => {});
      }

      if (cacheStats.missedInStock > 0) {
        console.warn("[POS][ImageSync] Inventory cache stamp summary:", {
          totalInStock: cacheStats.totalInStock,
          cachedInStock: cacheStats.cachedInStock,
          missedInStock: cacheStats.missedInStock,
          missedNumberless: cacheStats.missedNumberless,
          missedNoSetName: cacheStats.missedNoSetName,
          missedUnmappedPl: cacheStats.missedUnmappedPl,
          missedByProductLine: cacheStats.missedByPl,
          cacheEntriesLoaded: getProductIdCache().size,
          sampleMisses: cacheStats.sampleMisses,
        });
      }

      for (const r of state.cart) {
        if (r.tcgplayerId && !r.skuPrices && resolvePrice(r).source === "market") {
          hydrateRowMarketPricing(r);
        }
      }

      if (cacheStats.missedInStock > 0 && app.settingsCfg.posSellerKey && !window.__POS_TEST_MODE) {
        syncMissingInventoryImages({ background: true }).catch(() => {});
      }
      return { ok: true, skuCount, inStockSkuCount, totalCards };
    } catch (e) {
      console.warn("[POS] Inventory load failed:", e.message);
      _invLoadError = true;
      el.inventoryStatus?.classList.add("inventory-status-btn--err");
      if (e.message === "SessionExpired") {
        markSessionExpired();
        el.inventoryStatus.textContent = "Session expired — inventory not updated";
      } else {
        el.inventoryStatus.textContent = app.inventory.size > 0
          ? `Inventory refresh failed (using ${(app.inventory.skuCount ?? app.inventory.size).toLocaleString()} ${appliedCached ? "cached" : "loaded"} SKUs)`
          : "Inventory unavailable — Market prices used";
        if (app.inventory.size === 0) {
          showToast("Could not load live TCGplayer inventory — falling back to Market prices.", {
            variant:    "warn",
            durationMs: 5500,
          });
        }
      }
      for (const r of state.cart) {
        if (!r.fromInventory && r.tcgplayerId && (!r.skuMap || !r.skuPrices)) {
          hydrateRowMarketPricing(r);
        }
      }
      return { ok: false, error: e.message };
    } finally {
      _loadInvPromise = null;
    }
  })();

  return _loadInvPromise;
}

export function refreshInventoryIfStale(maxAgeMs = INVENTORY_STALE_CATCHUP_MS) {
  if (window.__POS_TEST_MODE || !app.sessionOk || _loadInvPromise || app.isCheckingOut) return;
  if (!app.inventoryLoadedAt || (Date.now() - app.inventoryLoadedAt) >= maxAgeMs) {
    loadInventory({ manual: false, silent: true }).catch(() => {});
  }
}

export function startInventoryPolling() {
  if (_invPollTimer) clearInterval(_invPollTimer);
  _invPollTimer = setInterval(() => {
    if (app.sessionOk && !app.isCheckingOut && !window.__POS_TEST_MODE) {
      loadInventory({ manual: false, silent: true }).catch(() => {});
    }
  }, INVENTORY_POLL_INTERVAL_MS);

  if (!_invVisibilityBound && !window.__POS_TEST_MODE) {
    _invVisibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshInventoryIfStale(INVENTORY_STALE_CATCHUP_MS);
    });
    window.addEventListener("focus", () => {
      refreshInventoryIfStale(INVENTORY_STALE_CATCHUP_MS);
    });
  }
}

hooks.loadInventory           = loadInventory;
hooks.startInventoryPolling   = startInventoryPolling;
hooks.refreshInventoryIfStale = refreshInventoryIfStale;
