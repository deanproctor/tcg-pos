import {
  storeFetch, fetchWithRetry, STORE_BASE,
  normNum, numMatches, cleanCatalogName, productImageUrl, placeholderSvgDataUri, toPosFoilType,
} from "./httpHelpers.js";

/* ═══════════════════════════════════════════════════════════════════
   PRICING IMPORT  (store.tcgplayer.com/admin/pricing)
   ═══════════════════════════════════════════════════════════════════ */

/**
 * Downloads the seller's full Live Inventory as CSV text.
 * Validates session health so a 302 → 200 HTML login redirect throws
 * SessionExpired instead of silently wiping local inventory.
 *
 * GET /Admin/Pricing/DownloadMyExportCSV?type=Pricing
 */
export async function downloadLiveExportCSV({ timeoutMs = 45_000, signal = null } = {}) {
  const url = `${STORE_BASE}/Admin/Pricing/DownloadMyExportCSV?type=Pricing`;
  const r = await fetchWithRetry(
    url,
    { credentials: "include" },
    { timeoutMs, maxRetries: 1, signal }
  );
  if (r.status === 401 || r.status === 403) {
    throw Object.assign(new Error("SessionExpired"), { status: r.status });
  }
  if (!r.ok) throw new Error(`Export failed: ${r.status}`);

  const ctype = (r.headers.get("content-type") || "").toLowerCase();
  const text  = await r.text();
  const firstLine = text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] || "";

  if (ctype.includes("text/html") || /^\s*<!doctype|^\s*<html/i.test(firstLine) || !firstLine.includes("TCGplayer Id")) {
    if (r.redirected || /login|signin|account/i.test(r.url || "") || /<html/i.test(firstLine)) {
      throw Object.assign(new Error("SessionExpired"), { status: 401 });
    }
    throw new Error("Unexpected inventory CSV response format");
  }

  return text;
}

/**
 * Splits one CSV row into fields, handling double-quoted fields correctly.
 * "field with, comma","quotes ""inside"""  →  ["field with, comma", 'quotes "inside"']
 */
function splitCsvRow(line) {
  const out = []; let field = ""; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { field += '"'; i++; }
      else inQ = !inQ;
    } else if (c === "," && !inQ) { out.push(field); field = ""; }
    else field += c;
  }
  out.push(field);
  return out;
}

/**
 * Known base condition prefixes used by TCGplayer in the combined Condition column.
 * Dynamically extensible at runtime via registerBaseConditions() from the QL / MP APIs.
 * Splitting on `<baseCondition> <anyPrintingSuffix>` avoids hardcoding printing names —
 * any future TCGplayer printing ("Textured Foil", "1st Edition Holofoil", "Surge Foil",
 * "Nontraditional Foil", etc.) is extracted automatically without code changes.
 */
const _baseConditions = new Set([
  "Near Mint",
  "Lightly Played",
  "Moderately Played",
  "Heavily Played",
  "Damaged",
  "Unopened",
]);

/** Register base condition names discovered dynamically from TCGplayer APIs. */
export function registerBaseConditions(names) {
  for (const name of names || []) {
    const clean = String(name || "").trim();
    if (clean) _baseConditions.add(clean);
  }
}

/**
 * Splits a combined TCGplayer Condition column value like "Near Mint Holofoil"
 * or "Lightly Played Nontraditional Foil" into { condition, foilType }.
 *
 * Standalone non-condition strings (e.g. Riftbound rarity tiers "Epic", "Showcase",
 * "Rare") that do not match any base condition prefix are treated as a printing/foilType
 * with condition "Near Mint".
 */
export function splitConditionPrinting(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return { condition: "Near Mint", foilType: "Normal" };

  // Sort longest-first so multi-word prefixes match before shorter ones
  const sorted = [..._baseConditions].sort((a, b) => b.length - a.length);
  const low = trimmed.toLowerCase();

  for (const base of sorted) {
    const baseLow = base.toLowerCase();
    if (low === baseLow) {
      return { condition: base, foilType: "Normal" };
    }
    if (low.startsWith(baseLow + " ")) {
      const suffix = trimmed.slice(base.length + 1).trim();
      return {
        condition: base,
        foilType:  suffix ? toPosFoilType(suffix) : "Normal",
      };
    }
  }

  // Standalone printing / rarity-tier condition (e.g. Riftbound "Epic", "Showcase", "Rare")
  return { condition: "Near Mint", foilType: toPosFoilType(trimmed) };
}

/**
 * Parses the Live Export CSV downloaded from
 * GET /Admin/Pricing/DownloadMyExportCSV?type=Pricing
 *
 * Returns a Map with:
 *   Numeric SKU key (string)   "3084039" → { qty, price, skuId, cardName, number, condition, foilType, setName, productLine }
 *   Legacy secondary key       "golem ex|46/83|near mint|holofoil" → entry
 *   map.nameIndex              Map<lowercase cardName, entry[]> (preserves all sets & numberless items)
 *   map.numIndex               Map<normNum, entry[]>
 *   map.conditionsByProductLine Map<plLower, Set<string>>
 *   map.printingsByProductLine  Map<plLower, Set<string>>
 *   map.setsByProductLine       Map<plLower, Set<string>>
 *   map.skuCount               exact unique numeric SKU count
 */
export function parseLiveExportCSV(csvText) {
  const lines = csvText.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length < 2) {
    const empty = new Map();
    empty.skuCount = 0;
    empty.inStockSkuCount = 0;
    empty.totalCards = 0;
    empty.zeroQtyExcluded = 0;
    empty.conditionsByProductLine = new Map();
    empty.printingsByProductLine  = new Map();
    empty.setsByProductLine       = new Map();
    return empty;
  }

  const headers = splitCsvRow(lines[0]).map(h => h.trim());

  const iId = headers.indexOf("TCGplayer Id");
  const iQty = (() => {
    for (const name of ["Total Quantity", "My Quantity"]) {
      const i = headers.indexOf(name);
      if (i >= 0) return i;
    }
    return -1;
  })();
  const iQtyFallback = iQty < 0 ? headers.indexOf("TCG Market") : -1;
  const iPrice       = headers.indexOf("TCG Marketplace Price");
  const iSetName     = headers.indexOf("Set Name");
  const iProduct     = headers.indexOf("Product Name");
  const iNumber      = headers.indexOf("Number");
  const iCondition   = headers.indexOf("Condition");
  const iProductLine = headers.indexOf("Product Line");
  const iMarket      = headers.indexOf("TCG Market Price") >= 0
    ? headers.indexOf("TCG Market Price")
    : headers.indexOf("TCG Market");
  const iLowWithShip = headers.indexOf("TCG Low Price With Shipping");
  const iLowPrice    = headers.indexOf("TCG Low Price") >= 0
    ? headers.indexOf("TCG Low Price")
    : headers.indexOf("TCG Low");
  const iRarity      = headers.indexOf("Rarity");

  if (iId === -1) {
    console.warn("[POS] Live Export CSV header not recognised:", headers.slice(0, 5));
    const empty = new Map();
    empty.skuCount = 0;
    empty.inStockSkuCount = 0;
    empty.totalCards = 0;
    empty.zeroQtyExcluded = 0;
    empty.conditionsByProductLine = new Map();
    empty.printingsByProductLine  = new Map();
    empty.setsByProductLine       = new Map();
    return empty;
  }

  const map       = new Map();
  const nameIndex = new Map();
  const numIndex  = new Map();
  const seenSkus  = new Set();
  const conditionsByProductLine = new Map();
  const printingsByProductLine  = new Map();
  const setsByProductLine       = new Map();

  const _pushIdx = (idx, key, val) => {
    if (!key) return;
    const a = idx.get(key);
    if (a) a.push(val); else idx.set(key, [val]);
  };
  const _addMeta = (bucketMap, plKey, val) => {
    if (!plKey || !val) return;
    let s = bucketMap.get(plKey);
    if (!s) { s = new Set(); bucketMap.set(plKey, s); }
    s.add(val);
  };

  const hasQtyCol = iQty >= 0 || iQtyFallback >= 0;
  let zeroQtyExcluded = 0;

  for (let n = 1; n < lines.length; n++) {
    const cols = splitCsvRow(lines[n]);
    const id = (cols[iId] ?? "").trim();
    if (!id) continue;

    const qty = iQty >= 0
      ? (parseInt(cols[iQty], 10) || 0)
      : iQtyFallback >= 0
        ? (parseInt(cols[iQtyFallback], 10) || 0)
        : 0;
    // Exclude 0-quantity historical SKUs so stale custom pricing never pollutes search/typeahead
    if (hasQtyCol && qty <= 0) {
      zeroQtyExcluded++;
      continue;
    }
    const price = iPrice >= 0 ? (parseFloat(cols[iPrice]) || 0) : 0;
    seenSkus.add(id);

    const productName  = iProduct     >= 0 ? (cols[iProduct]     ?? "").trim() : "";
    const setName      = iSetName     >= 0 ? (cols[iSetName]     ?? "").trim() : "";
    const number       = iNumber      >= 0 ? (cols[iNumber]      ?? "").trim() : "";
    const conditionRaw = iCondition   >= 0 ? (cols[iCondition]   ?? "").trim() : "";
    const productLine  = iProductLine >= 0 ? (cols[iProductLine] ?? "").trim() : "";
    const marketPrice  = iMarket      >= 0 ? (parseFloat(cols[iMarket])      || 0) : 0;
    const lowWithShip  = iLowWithShip >= 0 ? (parseFloat(cols[iLowWithShip]) || 0) : 0;
    const lowPrice     = iLowPrice    >= 0 ? (parseFloat(cols[iLowPrice])    || 0) : 0;
    const rarity       = iRarity      >= 0 ? (cols[iRarity]      ?? "").trim() : "";

    let entry = {
      qty, price, skuId: parseInt(id, 10),
      marketPrice, lowWithShip, lowPrice, rarity,
    };

    // Index both numbered cards AND numberless items (vintage pre-Exodus MTG, promos, sealed)
    if (productName && conditionRaw) {
      const { condition, foilType } = splitConditionPrinting(conditionRaw);
      const cardName = cleanCatalogName(productName, number) || productName;

      entry = {
        qty, price, skuId: parseInt(id, 10),
        marketPrice, lowWithShip, lowPrice, rarity,
        cardName, rawProductName: productName,
        number, condition, foilType, setName, productLine,
      };

      const plLow = productLine.toLowerCase();
      _addMeta(conditionsByProductLine, plLow, condition);
      _addMeta(printingsByProductLine,  plLow, foilType);
      _addMeta(setsByProductLine,       plLow, setName);

      // Legacy secondary key (prefer higher-qty on set collision).
      const secKey  = `${cardName}|${number}|${condition}|${foilType}`.toLowerCase();
      const prevSec = map.get(secKey);
      if (!prevSec || qty >= prevSec.qty) map.set(secKey, entry);

      // Search indexes preserve every set/printing entry without overwriting
      _pushIdx(nameIndex, cardName.toLowerCase(), entry);

      if (number) {
        const numLow = number.toLowerCase();
        const nNum   = normNum(numLow);
        _pushIdx(numIndex, nNum, entry);
        if (numLow.includes("/")) {
          const nBase = normNum(numLow.split("/")[0]);
          if (nBase && nBase !== nNum) _pushIdx(numIndex, nBase, entry);
        }
        if (numLow.includes("-")) {
          const dashIdx = numLow.lastIndexOf("-");
          const prefix  = numLow.slice(0, dashIdx);
          const nSuffix = normNum(numLow.slice(dashIdx + 1));
          const normDash = `${prefix}-${nSuffix}`;
          if (normDash !== nNum) _pushIdx(numIndex, normDash, entry);
          if (nSuffix && nSuffix !== nNum) _pushIdx(numIndex, nSuffix, entry);
        }
      }
    }

    // Primary numeric SKU key carries full metadata
    map.set(id, entry);
  }

  let inStockSkuCount = 0;
  let totalCards = 0;
  for (const id of seenSkus) {
    const q = Math.max(0, map.get(id)?.qty || 0);
    if (q > 0) {
      inStockSkuCount++;
      totalCards += q;
    }
  }

  map.nameIndex       = nameIndex;
  map.numIndex        = numIndex;
  map.skuCount        = seenSkus.size;
  map.inStockSkuCount = inStockSkuCount;
  map.totalCards      = totalCards;
  map.zeroQtyExcluded = zeroQtyExcluded;
  map.conditionsByProductLine = conditionsByProductLine;
  map.printingsByProductLine  = printingsByProductLine;
  map.setsByProductLine       = setsByProductLine;
  return map;
}

/**
 * Returns deduplicated SKU entries from an inventory Map produced by `parseLiveExportCSV()`.
 * Filters out secondary `name|num|cond|foil` keys so each numeric SKU appears once.
 */
export function getUniqueInventoryEntries(invMap, { inStockOnly = true } = {}) {
  if (!invMap || typeof invMap.entries !== "function") return [];
  const out = [];
  for (const [key, entry] of invMap.entries()) {
    if (!/^\d+$/.test(String(key))) continue;
    if (inStockOnly && !(entry?.qty > 0)) continue;
    out.push(entry);
  }
  return out;
}

/**
 * Scans the inventory map for entries whose number or name match the query,
 * returning synthetic card objects suitable for the search-results tray.
 *
 * A result must satisfy ALL supplied criteria (AND, not OR).
 */
export function searchInventoryMap(
  invMap, cardNum = "", cardName = "", setCode = "",
  productLineName = "", conditionFilter = "", foilTypeFilter = "",
  setCodeFilter = "", includeZeroQty = false
) {
  const numQ     = cardNum.trim().toLowerCase();
  const nameQ    = cardName.trim().toLowerCase();
  const setQ     = setCode.trim().toLowerCase();       // full set-name substring filter
  const setCodeQ = setCodeFilter.trim().toUpperCase(); // exact set-code filter ("LTC")
  const plSet    = Array.isArray(productLineName)
    ? new Set(productLineName.map(s => String(s || "").trim().toLowerCase()).filter(Boolean))
    : null;
  const plQ      = (!plSet && typeof productLineName === "string")
    ? productLineName.trim().toLowerCase()
    : "";
  const matchesPl = pl => {
    if (!pl) return true;
    const low = pl.toLowerCase();
    if (plSet && plSet.size) return plSet.has(low);
    if (plQ) return low === plQ;
    return true;
  };
  const condQ    = conditionFilter.trim().toLowerCase();
  const foilQ    = foilTypeFilter.trim().toLowerCase();
  if (!numQ && !nameQ && !condQ && !foilQ && !setQ && !setCodeQ) return [];

  const nQ = numQ ? normNum(numQ) : "";
  const nameIndex = invMap.nameIndex;
  const numIndex  = invMap.numIndex;

  let candidates;
  if (nameIndex && nameQ) {
    candidates = [];
    for (const [n, entries] of nameIndex) {
      if (n.includes(nameQ)) candidates.push(...entries);
    }
  } else if (numIndex && nQ) {
    // Take union of matching number buckets so a 0-qty exact key never shadows
    // an in-stock zero-padded / slash / dash variant.
    const bucketSet = new Set();
    const addBucket = k => {
      const arr = k ? numIndex.get(k) : null;
      if (arr) for (const item of arr) bucketSet.add(item);
    };
    addBucket(nQ);
    if (nQ.includes("/")) {
      addBucket(normNum(nQ.split("/")[0]));
    } else if (nQ.includes("-")) {
      const dashIdx = nQ.lastIndexOf("-");
      const nSuffix = normNum(nQ.slice(dashIdx + 1));
      addBucket(`${nQ.slice(0, dashIdx)}-${nSuffix}`);
      addBucket(nSuffix);
    }
    candidates = [...bucketSet];
  } else if (nameIndex) {
    // Iterate nameIndex (never legacy secKey) so multi-set entries aren't dropped on collision
    candidates = [];
    for (const entries of nameIndex.values()) {
      candidates.push(...entries);
    }
  } else {
    candidates = [];
    for (const [key, val] of invMap) {
      if (!/\|/.test(key) || key.split("|").length < 4) continue;
      candidates.push(val);
    }
  }

  const seen = new Map();
  for (const val of candidates) {
    if (!includeZeroQty && val.qty <= 0) continue;
    if (!matchesPl(val.productLine)) continue;
    if (numQ && !numMatches(val.number, numQ)) continue;
    if (nameQ && !val.cardName.toLowerCase().includes(nameQ)) continue;

    if (setCodeQ || setQ) {
      const codeOk = setCodeQ && (
        (val._setCode && val._setCode.toUpperCase() === setCodeQ) ||
        (val._tcgSetCode && val._tcgSetCode.toUpperCase() === setCodeQ) ||
        // Allow set-code prefix match on dash-formatted numbers (e.g., OP01-047)
        (val.number && val.number.toUpperCase().startsWith(setCodeQ + "-"))
      );
      const nameOk = setQ && (val.setName || "").toLowerCase().includes(setQ);
      if (!codeOk && !nameOk) continue;
    }

    if (condQ && val.condition.toLowerCase() !== condQ) continue;
    if (foilQ && val.foilType.toLowerCase() !== foilQ) continue;

    const productKey = val.skuId
      ? String(val.skuId)
      : `${val.cardName}|${val.number}|${val.setName || ""}|${val.foilType}|${val.condition}`.toLowerCase();
    if (!seen.has(productKey) || val.qty > seen.get(productKey).qty) {
      seen.set(productKey, val);
    }
  }

  if ((plQ || plSet?.size) && candidates.length > 0 && seen.size === 0) {
    const anyPassPL = candidates.some(c => matchesPl(c.productLine));
    if (!anyPassPL) {
      const sample = candidates[0]?.productLine ?? "(none)";
      console.warn(
        `[searchInventoryMap] Product-line filter "${plQ || [...plSet].join(", ")}" matched nothing.` +
        ` CSV sample value: "${sample}". Check PRODUCT_LINE_CONFIGS.productLineName.`
      );
    }
  }

  return [...seen.values()].map(val => ({
    name:           val.cardName,
    rawProductName: val.rawProductName || val.cardName,
    num:            val.number,
    set:            val._setCode
                      || val._tcgSetCode
                      || (val.number.includes("-")
                          ? val.number.slice(0, val.number.lastIndexOf("-")).toUpperCase()
                          : ""),
    setName:        val.setName || "",
    productLine:    val.productLine || "",
    tcgplayerId:    val.tcgplayerId || null,
    baseSku:        0,
    inventorySkuId: val.skuId || 0,
    marketPrice:    val.price || 0,
    img:            val.img
                      || (val.tcgplayerId ? productImageUrl(val.tcgplayerId) : "")
                      || placeholderSvgDataUri(val.cardName.slice(0, 6)),
    fromInventory:  true,
    condition:      val.condition || "Near Mint",
    foilType:       val.foilType  || "Normal",
    variantTags:    val.foilType && val.foilType !== "Normal" ? [val.foilType] : [],
  }));
}

/**
 * Builds a negative-quantity deduction CSV from a cart.
 * - Aggregates duplicate SKUs into one row (TCGplayer rejects duplicates).
 * - Uses listedPrice (not register priceOverride) for TCG Marketplace Price.
 * - Clamps deduction quantity to available maxStock so live inventory floors at 0.
 */
export function buildDeductionCSV(cartItems) {
  const skuMap = new Map();
  for (const item of cartItems) {
    const skuNum = Number(item.sku);
    if (!skuNum || skuNum <= 0 || !(item.qty > 0)) continue;
    const key = String(skuNum);
    const tcgPrice = item.listedPrice != null ? item.listedPrice : item.unitPrice;
    if (skuMap.has(key)) {
      const agg = skuMap.get(key);
      agg.qty += item.qty;
      if (item.maxStock != null) {
        agg.maxStock = agg.maxStock != null ? Math.min(agg.maxStock, item.maxStock) : item.maxStock;
      }
    } else {
      skuMap.set(key, {
        sku:      key,
        qty:      item.qty,
        price:    Number(tcgPrice) || 0,
        maxStock: item.maxStock != null ? Math.max(0, Number(item.maxStock)) : null,
      });
    }
  }

  const clamped = [];
  const finalRows = new Map();
  const lines = ["TCGplayer Id,Add to Quantity,TCG Marketplace Price"];
  for (const [key, entry] of skuMap) {
    const deductQty = entry.maxStock != null
      ? Math.min(entry.qty, entry.maxStock)
      : entry.qty;
    if (entry.maxStock != null && deductQty < entry.qty) {
      clamped.push({ sku: key, requested: entry.qty, deducted: deductQty });
    }
    if (deductQty <= 0) continue;
    const row = { sku: key, qty: deductQty, price: entry.price };
    finalRows.set(key, row);
    lines.push(`${row.sku},-${row.qty},${row.price.toFixed(2)}`);
  }
  return { csv: lines.join("\n"), rows: finalRows, clamped };
}

/** Step 1 of 3 — initialises a staged pricing upload session. */
async function initializeImport(filename = "pos_deduction.csv") {
  return storeFetch("/admin/pricing/initializeexportcsv", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    new URLSearchParams({ filename, type: "Pricing" }).toString()
  });
}

/** Step 2 of 3 — uploads the parsed rows to the staged session. */
async function uploadImportRows(stagedPricingUploadId, rows) {
  const params = new URLSearchParams();
  rows.forEach(({ sku, qty, price }, i) => {
    params.append(`data[${i}][Id]`,                 String(i + 1));
    params.append(`data[${i}][ProductConditionId]`, String(sku));
    params.append(`data[${i}][AddToQuantity]`,      String(qty));
    params.append(`data[${i}][MyPrice]`,            price.toFixed(2));
    params.append(`data[${i}][CategoryName]`,  "");
    params.append(`data[${i}][SetName]`,       "");
    params.append(`data[${i}][ProductName]`,   "");
    params.append(`data[${i}][ConditionName]`, "");
  });
  params.append("stagedPricingUploadId", String(stagedPricingUploadId));

  return storeFetch("/admin/pricing/uploadexportcsv", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    params.toString()
  });
}

/** Step 3 of 3 — finalises the upload and commits rows to Staged Inventory. */
async function finalizeImport(stagedPricingUploadId, productCount) {
  return storeFetch("/admin/pricing/finalizeexportcsv", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    new URLSearchParams({
      stagedPricingUploadId: String(stagedPricingUploadId),
      productCount:          String(productCount),
      type:                  "Pricing"
    }).toString()
  });
}

/**
 * Negotiates AND starts an ASP.NET SignalR connection for the Pricing Manager
 * hub, then returns the connectionId.
 */
async function getPricingHubConnectionId() {
  const HUB_PATH = "admin/signalr";
  const HUB_NAME = "pricinghub";
  const cdEnc    = encodeURIComponent(JSON.stringify([{ name: HUB_NAME }]));
  const common   = { credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest" } };

  const candidates = [
    [`${STORE_BASE}/${HUB_PATH}/negotiate?clientProtocol=1.5&connectionData=${cdEnc}`, `${STORE_BASE}/${HUB_PATH}`],
    [`${STORE_BASE}/signalr/negotiate?clientProtocol=1.5&connectionData=${cdEnc}`,     `${STORE_BASE}/signalr`],
  ];

  for (const [negUrl, startBase] of candidates) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const rNeg = await fetchWithRetry(negUrl, common, { timeoutMs: 8000, maxRetries: 0 });
      if (!rNeg.ok) continue;
      // eslint-disable-next-line no-await-in-loop
      const neg = await rNeg.json().catch(() => null);
      const connectionId    = neg?.ConnectionId;
      const connectionToken = neg?.ConnectionToken;
      if (!connectionId) continue;

      const tok      = encodeURIComponent(connectionToken ?? connectionId);
      const startUrl = `${startBase}/start?transport=longPolling&clientProtocol=1.5` +
                       `&connectionToken=${tok}&connectionData=${cdEnc}`;
      // eslint-disable-next-line no-await-in-loop
      await fetchWithRetry(startUrl, common, { timeoutMs: 8000, maxRetries: 0 }).catch(() => {});

      return connectionId;
    } catch { /* try next candidate */ }
  }

  return crypto.randomUUID();
}

/**
 * Commits Staged Inventory to Live.
 * POST /admin/pricing/movetolive
 */
export async function moveToLive(stagedPricingUploadId) {
  const connectionId = await getPricingHubConnectionId();
  return storeFetch("/admin/pricing/movetolive", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    new URLSearchParams({
      searchModel:           "",
      scope:                 "3",
      connectionId,
      stagedPricingUploadId: String(stagedPricingUploadId),
      type:                  "Pricing"
    }).toString()
  });
}

/**
 * Complete inventory deduction pipeline.
 * onStep(stepNumber, 'running' | 'done' | 'error', detail?)
 *
 * Returns: { csv, rows, stagedPricingUploadId, moveResult, moveToLiveFailed, clamped }
 */
export async function runDeductionPipeline(cartItems, onStep = () => {}) {
  // Step 1 — build CSV & lock prices
  onStep(1, "running");
  const { csv, rows, clamped } = buildDeductionCSV(cartItems);
  onStep(1, "done", { csv, rows, clamped });

  if (rows.size === 0) {
    onStep(2, "done");
    onStep(3, "done");
    return { csv, rows, stagedPricingUploadId: null, moveResult: null, moveToLiveFailed: false, clamped };
  }

  // Step 2 — aggregate & import to Staged
  onStep(2, "running");
  const initRes = await initializeImport();
  const StagedPricingUploadId = initRes?.StagedPricingUploadId;
  if (!StagedPricingUploadId) {
    onStep(2, "error", initRes);
    throw new Error("Failed to initialize staged pricing upload session.");
  }

  const negRows = [...rows.values()].map(r => ({ ...r, qty: -r.qty }));
  const uploadResult = await uploadImportRows(StagedPricingUploadId, negRows);
  if (uploadResult?.Success === false || uploadResult?.success === false) {
    onStep(2, "error", uploadResult);
    throw new Error("Upload rows failed: " + JSON.stringify(uploadResult));
  }

  const finalizeResult = await finalizeImport(StagedPricingUploadId, negRows.length);
  if (finalizeResult?.Success === false || finalizeResult?.success === false) {
    onStep(2, "error", finalizeResult);
    throw new Error("Finalize staged upload failed: " + JSON.stringify(finalizeResult));
  }
  onStep(2, "done");

  // Step 3 — move Staged → Live
  // Once Step 2 has committed to Staged Inventory, ANY non-auth error in Step 3
  // (500/502/503/timeout/Success:false) must be treated as moveToLiveFailed so
  // the clerk doesn't accidentally re-run checkout and double-stage deductions.
  onStep(3, "running");
  let moveResult;
  let moveToLiveFailed = false;
  try {
    moveResult = await moveToLive(StagedPricingUploadId);
    if (moveResult?.Success === false || moveResult?.success === false) {
      moveToLiveFailed = true;
    }
    onStep(3, "done");
  } catch (e) {
    if (e.message === "SessionExpired") throw e;
    moveResult       = { success: false, error: e.message };
    moveToLiveFailed = true;
    onStep(3, "done");
  }

  return { csv, rows, stagedPricingUploadId: StagedPricingUploadId, moveResult, moveToLiveFailed, clamped };
}

/**
 * Builds an arbitrary signed-delta Pricing CSV for inline stock corrections
 * (ghost inventory removal, found copies, or atomic condition re-grading).
 *
 * Each entry in `adjustments` is `{ sku, deltaQty, price }` where `deltaQty`
 * is a non-zero integer (negative to deduct, positive to add).
 */
export function buildStockAdjustmentCSV(adjustments) {
  const aggMap = new Map();
  for (const adj of adjustments || []) {
    const skuNum = Math.round(Number(adj.sku));
    const delta  = Math.trunc(Number(adj.deltaQty));
    const allowZero = Boolean(adj.allowZeroDelta);
    if (!skuNum || skuNum <= 0 || (!delta && !allowZero)) continue;
    const key   = String(skuNum);
    const price = Math.max(0.01, Number(adj.price) || 0.01);
    if (aggMap.has(key)) {
      const prev = aggMap.get(key);
      prev.qty += delta;
      prev.allowZeroDelta = prev.allowZeroDelta || allowZero;
      if (adj.price != null && Number(adj.price) > 0) prev.price = price;
    } else {
      aggMap.set(key, { sku: key, qty: delta, price, allowZeroDelta: allowZero });
    }
  }

  const finalRows = new Map();
  const lines = ["TCGplayer Id,Add to Quantity,TCG Marketplace Price"];
  for (const [key, row] of aggMap) {
    if (row.qty === 0 && !row.allowZeroDelta) continue;
    finalRows.set(key, row);
    const sign = row.qty > 0 ? `+${row.qty}` : String(row.qty);
    lines.push(`${row.sku},${sign},${row.price.toFixed(2)}`);
  }
  return { csv: lines.join("\n"), rows: finalRows };
}

/**
 * Executes an inline stock correction through TCGplayer's Pricing Hub pipeline:
 *   initializeImport → uploadImportRows → finalizeImport → moveToLive
 *
 * Returns: { csv, rows, stagedPricingUploadId, moveResult, moveToLiveFailed }
 */
export async function runStockAdjustmentPipeline(adjustments, onStep = () => {}) {
  onStep(1, "running");
  const { csv, rows } = buildStockAdjustmentCSV(adjustments);
  onStep(1, "done", { csv, rows });

  if (rows.size === 0) {
    onStep(2, "done");
    onStep(3, "done");
    return { csv, rows, stagedPricingUploadId: null, moveResult: null, moveToLiveFailed: false };
  }

  onStep(2, "running");
  const initRes = await initializeImport("pos_stock_adjust.csv");
  const stagedPricingUploadId = initRes?.StagedPricingUploadId;
  if (!stagedPricingUploadId) {
    onStep(2, "error", initRes);
    throw new Error("Failed to initialize staged pricing upload session.");
  }

  const payloadRows = [...rows.values()];
  const CHUNK_SIZE = 400;
  let uploaded = 0;
  for (let start = 0; start < payloadRows.length; start += CHUNK_SIZE) {
    const chunk = payloadRows.slice(start, start + CHUNK_SIZE);
    onStep(2, "running", { uploaded, total: payloadRows.length });
    // eslint-disable-next-line no-await-in-loop
    const uploadResult = await uploadImportRows(stagedPricingUploadId, chunk);
    if (uploadResult?.Success === false || uploadResult?.success === false) {
      onStep(2, "error", uploadResult);
      throw new Error("Upload rows failed: " + JSON.stringify(uploadResult));
    }
    uploaded += chunk.length;
  }

  const finalizeResult = await finalizeImport(stagedPricingUploadId, payloadRows.length);
  if (finalizeResult?.Success === false || finalizeResult?.success === false) {
    onStep(2, "error", finalizeResult);
    throw new Error("Finalize staged upload failed: " + JSON.stringify(finalizeResult));
  }
  onStep(2, "done");

  onStep(3, "running");
  let moveResult;
  let moveToLiveFailed = false;
  try {
    moveResult = await moveToLive(stagedPricingUploadId);
    if (moveResult?.Success === false || moveResult?.success === false) {
      moveToLiveFailed = true;
    }
    onStep(3, "done");
  } catch (e) {
    if (e.message === "SessionExpired") throw e;
    moveResult = { success: false, error: e.message };
    moveToLiveFailed = true;
    onStep(3, "done");
  }

  return { csv, rows, stagedPricingUploadId, moveResult, moveToLiveFailed };
}

/**
 * Uploads price-only updates (AddToQuantity = 0, MyPrice = newPrice) for a batch
 * of repriced SKUs through TCGplayer's Pricing Hub pipeline.
 * Chunks uploads in batches of 400 rows so large inventories upload reliably.
 *
 * `priceChanges`: array of `{ sku, newPrice }`
 * `onProgress({ phase, uploaded, total })`
 */
export async function runRepriceUploadPipeline(priceChanges, onProgress = () => {}) {
  const dedup = new Map();
  for (const item of priceChanges || []) {
    const sku = Math.round(Number(item.sku));
    const price = Math.max(0.01, Math.round((Number(item.newPrice) || 0) * 100) / 100);
    if (sku > 0 && price > 0) dedup.set(String(sku), { sku: String(sku), qty: 0, price });
  }

  const allRows = [...dedup.values()];
  if (!allRows.length) {
    return { updatedCount: 0, stagedPricingUploadId: null, moveToLiveFailed: false };
  }

  onProgress({ phase: "init", uploaded: 0, total: allRows.length });
  const initRes = await initializeImport("pos_reprice.csv");
  const stagedPricingUploadId = initRes?.StagedPricingUploadId;
  if (!stagedPricingUploadId) {
    throw new Error("Failed to initialize staged pricing upload session.");
  }

  const CHUNK_SIZE = 400;
  let uploaded = 0;
  for (let start = 0; start < allRows.length; start += CHUNK_SIZE) {
    const chunk = allRows.slice(start, start + CHUNK_SIZE);
    onProgress({ phase: "uploading", uploaded, total: allRows.length });
    // eslint-disable-next-line no-await-in-loop
    const upRes = await uploadImportRows(stagedPricingUploadId, chunk);
    if (upRes?.Success === false || upRes?.success === false) {
      throw new Error("Upload price batch failed: " + JSON.stringify(upRes));
    }
    uploaded += chunk.length;
  }

  onProgress({ phase: "finalizing", uploaded: allRows.length, total: allRows.length });
  const finRes = await finalizeImport(stagedPricingUploadId, allRows.length);
  if (finRes?.Success === false || finRes?.success === false) {
    throw new Error("Finalize staged reprice upload failed: " + JSON.stringify(finRes));
  }

  onProgress({ phase: "moving", uploaded: allRows.length, total: allRows.length });
  let moveToLiveFailed = false;
  try {
    const moveRes = await moveToLive(stagedPricingUploadId);
    if (moveRes?.Success === false || moveRes?.success === false) {
      moveToLiveFailed = true;
    }
  } catch (e) {
    if (e.message === "SessionExpired") throw e;
    moveToLiveFailed = true;
  }

  onProgress({ phase: "done", uploaded: allRows.length, total: allRows.length });
  return { updatedCount: allRows.length, stagedPricingUploadId, moveToLiveFailed };
}
