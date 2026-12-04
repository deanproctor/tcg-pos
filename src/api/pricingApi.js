import { storeFetch, STORE_BASE } from "./httpHelpers.js";

/* ═══════════════════════════════════════════════════════════════════
   PRICING IMPORT  (store.tcgplayer.com/admin/pricing)
   ═══════════════════════════════════════════════════════════════════ */

/**
 * Downloads the seller's full Live Inventory as CSV text.
 * Columns: TCGplayer Id, Product Line, Set Name, Product Name,
 *          Title, Number, Rarity, Condition, TCG Market Price,
 *          TCG Direct Low, Low Price With Shipping, TCG Low Price,
 *          Total Quantity, Add to Quantity, TCG Marketplace Price
 *
 * GET /Admin/Pricing/DownloadMyExportCSV?type=Pricing
 */
export async function downloadLiveExportCSV() {
  const url = `${STORE_BASE}/Admin/Pricing/DownloadMyExportCSV?type=Pricing`;
  const r = await fetch(url, { credentials: "include" });
  if (!r.ok) throw new Error(`Export failed: ${r.status}`);
  return r.text();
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
 * Known printing suffixes that TCGplayer appends to the Condition column value,
 * most-specific first (Reverse Holofoil before Holofoil, etc.).
 * Each entry: [ suffixInCSV, ourFoilTypeName ]
 */
const CONDITION_PRINTING_SUFFIXES = [
  ["Reverse Holofoil",    "Reverse Holofoil"],
  ["Holofoil",            "Holofoil"],
  ["Alternate Art",       "Alternate Art"],
  ["Jolly Roger Foil",    "Jolly Roger Foil"],
  ["Nontraditional Foil", "Surge Foil"],
  ["Etched Foil",         "Etched Foil"],
  ["Foil",                "Foil"],
];

/**
 * Riftbound uses standalone rarity-tier condition strings in the CSV
 * ("Epic", "Showcase", "Rare") with no base condition prefix.
 * We treat these as a foilType with condition "Near Mint" so that
 * the inventory key and the POS dropdown resolve to the same value.
 */
const STANDALONE_PRINTING_CONDITIONS = new Set(["Epic", "Showcase", "Rare"]);

/**
 * Splits a combined TCGplayer Condition column value like "Near Mint Holofoil"
 * into { condition: "Near Mint", foilType: "Holofoil" }.
 *
 * TCGplayer's standard export does NOT have a separate Printing column —
 * the printing is appended to the condition string with a space.
 */
function splitConditionPrinting(raw) {
  // Riftbound standalone rarity conditions have no base-condition prefix.
  if (STANDALONE_PRINTING_CONDITIONS.has(raw)) {
    return { condition: "Near Mint", foilType: raw };
  }
  for (const [suffix, foilType] of CONDITION_PRINTING_SUFFIXES) {
    if (raw.endsWith(" " + suffix)) {
      return { condition: raw.slice(0, raw.length - suffix.length - 1).trim(), foilType };
    }
  }
  return { condition: raw, foilType: "Normal" };
}

/**
 * Parses the Live Export CSV downloaded from
 * GET /Admin/Pricing/DownloadMyExportCSV?type=Pricing
 *
 * Returns a Map with two kinds of keys:
 *
 *   Numeric SKU key (string)   "3084039"          → { qty, price }
 *     Used by scan-pipeline items whose baseSku === productConditionId.
 *
 *   Secondary name key (string) "Golem EX|46/83|Near Mint|Holofoil" → { qty, price, skuId }
 *     Used by catalog-search items (baseSku === 0) that only know card name + number.
 *     Key format: "{cardName}|{number}|{condition}|{foilType}"
 *
 *   TCGplayer's standard CSV layout (columns located by header name):
 *     TCGplayer Id, Product Line, Set Name, Product Name, Title, Number, Rarity,
 *     Condition,  ← combined "Near Mint Holofoil" — no separate Printing column
 *     Add to Quantity, TCG Direct Low, TCG Low, TCG Mid, TCG Market,
 *     TCG Direct Market, TCG Marketplace Price, Photo URL
 *
 * The file header varies, so columns are located by name rather than position.
 */
export function parseLiveExportCSV(csvText) {
  const lines = csvText.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length < 2) return new Map();

  const headers    = splitCsvRow(lines[0]).map(h => h.trim());


  const iId        = headers.indexOf("TCGplayer Id");
  // Quantity column name varies by export type:
  //   "Total Quantity"  – Live Export / Pricing export
  //   "Add to Quantity" – Mass Entry export  (the delta column; stock is in "TCG Market")
  //   "My Quantity"     – some older export variants
  const iQty = (() => {
    for (const name of ["Total Quantity", "My Quantity"]) {
      const i = headers.indexOf(name);
      if (i >= 0) return i;
    }
    return -1;
  })();
  // If none of the dedicated quantity columns exist, fall back to "TCG Market" which
  // in the standard Mass Entry export holds the current in-stock count.
  const iQtyFallback = iQty < 0 ? headers.indexOf("TCG Market") : -1;
  const iPrice       = headers.indexOf("TCG Marketplace Price");
  const iSetName     = headers.indexOf("Set Name");
  const iProduct     = headers.indexOf("Product Name");
  const iNumber      = headers.indexOf("Number");
  const iCondition   = headers.indexOf("Condition");   // "Near Mint Holofoil" combined
  const iProductLine = headers.indexOf("Product Line");

  if (iId === -1) {
    console.warn("[POS] Live Export CSV header not recognised:", headers.slice(0, 5));
    return new Map();
  }

  const map = new Map();
  // Search indexes built in the same parse pass — used by searchInventoryMap.
  //   nameIndex: lowercase card name → entry[]   (substring name search)
  //   numIndex:  normalised number   → entry[]   (number lookup; each entry
  //              is indexed under both its full normalised number AND the base
  //              before the first "/" so "46" finds "46/83" entries directly)
  const nameIndex = new Map();
  const numIndex  = new Map();
  // _normN: strip leading zeros but keep "0" intact (^0+(\d) requires a digit after
  // the zeros, so "0" and "00" are unchanged — card numbers that ARE zero stay as-is).
  // IMPORTANT: this same regex MUST be used in both parseLiveExportCSV and
  // searchInventoryMap so that index keys and query keys are always comparable.
  const _normN    = s => s.replace(/^0+(\d)/, "$1");
  const _pushIdx  = (idx, key, val) => {
    const a = idx.get(key);
    if (a) a.push(val); else idx.set(key, [val]);
  };

  for (let n = 1; n < lines.length; n++) {
    const cols = splitCsvRow(lines[n]);
    const id = (cols[iId] ?? "").trim();
    if (!id) continue;
    const qty   = iQty >= 0
      ? (parseInt(cols[iQty], 10) || 0)
      : iQtyFallback >= 0
        ? (parseInt(cols[iQtyFallback], 10) || 0)
        : 0;
    const price = iPrice >= 0 ? (parseFloat(cols[iPrice]) || 0)   : 0;

    // Primary key: numeric SKU string (for scan-pipeline items)
    map.set(id, { qty, price });

    // Secondary key: "cardName|number|condition|foilType" (for catalog-search items)
    if (iProduct >= 0 && iNumber >= 0 && iCondition >= 0) {
      const productName  = (cols[iProduct]   ?? "").trim();
      const setName      = iSetName >= 0 ? (cols[iSetName] ?? "").trim() : "";
      const number       = (cols[iNumber]    ?? "").trim();
      const conditionRaw = (cols[iCondition] ?? "").trim();

      if (productName && number && conditionRaw) {
        // The Condition column combines condition + printing, e.g. "Near Mint Holofoil"
        const { condition, foilType } = splitConditionPrinting(conditionRaw);

        // ── Card name extraction ───────────────────────────────────
        // The Product Name column contains just the bare name ("Golem EX"),
        // not "Golem EX (46/83)" — so no stripping is needed.  But handle the
        // case where it does include a parenthesised number, just in case.
        let parenIdx = productName.indexOf(` (${number})`);
        if (parenIdx < 0 && !number.includes("/")) {
          parenIdx = productName.indexOf(` (${number}/`);
        }
        const cardName = (parenIdx > 0 ? productName.slice(0, parenIdx) : productName).trim();

        const productLine = iProductLine >= 0 ? (cols[iProductLine] ?? "").trim() : "";

        // Keys are stored lowercase so lookups are case-insensitive.
        // Store original-case metadata so searchInventoryMap can reconstruct card objects.
        const secKey = `${cardName}|${number}|${condition}|${foilType}`.toLowerCase();
        const entry  = { qty, price, skuId: parseInt(id, 10), cardName, number, condition, foilType, setName, productLine };
        map.set(secKey, entry);

        // ── Populate search indexes ────────────────────────────────
        _pushIdx(nameIndex, cardName.toLowerCase(), entry);
        const nNum = _normN(number.toLowerCase());
        _pushIdx(numIndex, nNum, entry);
        // Also index under the base number (before "/") so a query for
        // "46" hits entries stored as "46/83", "46/165", etc.
        if (number.includes("/")) {
          const nBase = _normN(number.split("/")[0].toLowerCase());
          if (nBase !== nNum) _pushIdx(numIndex, nBase, entry);
        }
        // Also index dash-format numbers under the bare suffix after the last dash
        // so that querying "047" finds "OP17-047" entries, mirroring what
        // searchSellerInventory does with bareNum.
        if (number.includes("-")) {
          const nSuffix = _normN(number.split("-").slice(-1)[0].toLowerCase());
          if (nSuffix !== nNum) _pushIdx(numIndex, nSuffix, entry);
        }
      }
    }
  }
  // Attach indexes so searchInventoryMap can use them without a full scan.
  map.nameIndex = nameIndex;
  map.numIndex  = numIndex;
  return map;
}

/**
 * Scans the inventory map for entries whose number or name match the query,
 * returning synthetic card objects suitable for the search-results tray.
 *
 * Matching rules:
 *   - cardNum:  matches if the inventory number equals numQ, starts with "numQ/",
 *               or the part before "/" equals numQ.
 *   - cardName: case-insensitive substring match — "beast" matches "Beast Token".
 *               Use setCode to narrow results when the name is broad.
 *   - setCode:  when provided, only entries whose setName contains the code
 *               (case-insensitive) are returned.
 *   - A result must satisfy ALL supplied criteria (AND, not OR).
 *
 * @param {Map}    invMap   - the map returned by parseLiveExportCSV
 * @param {string} cardNum  - raw card number typed by the user, e.g. "46/83"
 * @param {string} cardName - card name typed by the user (may be empty)
 * @param {string} setCode  - optional set abbreviation, e.g. "IKO"
 * @returns {Array} unique product objects (one per product/number)
 */
export function searchInventoryMap(invMap, cardNum = "", cardName = "", setCode = "", isToken = false, productLineName = "", conditionFilter = "", foilTypeFilter = "", setCodeFilter = "", includeZeroQty = false) {
  const numQ     = cardNum.trim().toLowerCase();
  const nameQ    = cardName.trim().toLowerCase();
  const setQ     = setCode.trim().toLowerCase();     // full set-name substring filter
  const setCodeQ = setCodeFilter.trim().toUpperCase(); // exact set-code filter ("LTC")
  const plQ      = productLineName.trim().toLowerCase();
  // conditionFilter / foilTypeFilter: when non-empty, only entries matching that
  // value survive.  Because the skuId dedup key already encodes condition + foilType
  // uniquely, every variant naturally gets its own result row — no key widening needed.
  const condQ = conditionFilter.trim().toLowerCase();
  const foilQ = foilTypeFilter.trim().toLowerCase();
  if (!numQ && !nameQ && !condQ && !foilQ && !setQ && !setCodeQ) return [];

  // Strip leading zeros once — constant for the life of this call.
  const normN = s => s.replace(/^0+(\d)/, "$1");
  const nQ    = numQ ? normN(numQ) : "";


  // ── Gather candidates using the best available index ────────────────────
  // Indexes are attached by parseLiveExportCSV.  When absent (e.g. a bare Map
  // passed in a test) we fall back to a full scan of secondary keys.
  const nameIndex = invMap.nameIndex;
  const numIndex  = invMap.numIndex;

  let candidates;
  if (nameIndex && nameQ) {
    // Iterate unique names (far fewer than total rows) for substring match;
    // pull all entries for each matching name into a single flat list.
    candidates = [];
    for (const [n, entries] of nameIndex) {
      if (n.includes(nameQ)) candidates.push(...entries);
    }
  } else if (numIndex && nQ) {
    // numIndex stores entries under both their full normalised number and the
    // base before "/" — a direct O(1) get covers every match variant at once.
    candidates = numIndex.get(nQ) ?? [];
  } else {
    // Fallback: full scan, skipping primary (non-compound) keys.
    candidates = [];
    for (const [key, val] of invMap) {
      if (!/\|/.test(key) || key.split("|").length < 4) continue;
      candidates.push(val);
    }
  }

  // ── Apply remaining filters and deduplicate ──────────────────────────────
  // The TCGplayer ID (skuId) already uniquely identifies every combination of
  // card name, printing, and condition — no need to construct a composite key.
  // Multiple CSV rows with the same skuId (e.g. add/remove adjustments) are
  // collapsed to the highest-qty entry.
  const seen = new Map();   // skuId → best matching inv entry
  for (const val of candidates) {
    if (!includeZeroQty && val.qty <= 0) continue;

    // Product-line filter — entries from older exports without that column are
    // not filtered out (empty productLine is treated as "matches everything").
    if (plQ && val.productLine && val.productLine.toLowerCase() !== plQ) continue;

    // Number filter — always applied so the name-index path is narrowed and the
    // num-index path (already pre-filtered) is cheaply confirmed.
    if (nQ) {
      const vNum    = normN(val.number.toLowerCase());
      const vBase   = val.number.includes("/") ? normN(val.number.split("/")[0].toLowerCase()) : vNum;
      // Also match the bare suffix of dash-format numbers ("047" matches "OP17-047")
      const vSuffix = val.number.includes("-")
        ? normN(val.number.split("-").slice(-1)[0].toLowerCase())
        : null;
      if (vNum !== nQ && vBase !== nQ && vSuffix !== nQ) continue;
    }

    // Name filter — applied to num-index candidates that haven't been name-filtered yet.
    if (nameQ && !val.cardName.toLowerCase().includes(nameQ)) continue;

    // Token mode: only entries whose product name contains "token".
    if (isToken && !val.cardName.toLowerCase().includes("token")) continue;

    // Set filter: prefer exact _setCode match (reliable, no string fragility) and
    // fall back to a set-name substring check for entries not yet enriched.
    if (setCodeQ || setQ) {
      const codeOk = setCodeQ && val._setCode && val._setCode.toUpperCase() === setCodeQ;
      const nameOk = setQ && (val.setName || "").toLowerCase().includes(setQ);
      if (!codeOk && !nameOk) continue;
    }

    // Condition + foilType filters — when the caller specifies these (inStockOnly mode)
    // only matching entries are kept.
    if (condQ && val.condition.toLowerCase() !== condQ) continue;
    if (foilQ && val.foilType.toLowerCase() !== foilQ) continue;

    // Use the TCGplayer SKU ID as the dedup key: it already encodes name + printing +
    // condition uniquely, so NM and MP of the same card are naturally separate entries.
    // Fall back to a composite key only for entries from exports that pre-date the ID column.
    const productKey = val.skuId
      ? String(val.skuId)
      : `${val.cardName}|${val.number}|${val.foilType}|${val.condition}`.toLowerCase();
    if (!seen.has(productKey) || val.qty > seen.get(productKey).qty) {
      seen.set(productKey, val);
    }
  }

  // Warn only when the product-line filter is itself the culprit — i.e. every
  // candidate's productLine disagrees with plQ.  If some candidates pass the
  // productLine check but are later removed by the qty / name / set filters
  // (e.g. all matching cards are out of stock) the config is correct and no
  // warning should fire.
  if (plQ && candidates.length > 0 && seen.size === 0) {
    const anyPassPL = candidates.some(
      c => !c.productLine || c.productLine.toLowerCase() === plQ
    );
    if (!anyPassPL) {
      const sample = candidates[0]?.productLine ?? "(none)";
      console.warn(
        `[searchInventoryMap] Product-line filter "${plQ}" matched nothing.` +
        ` CSV sample value: "${sample}". Check PRODUCT_LINE_CONFIGS.productLineName.`
      );
    }
  }

  return [...seen.values()]
    .map(val => ({
      name:          val.cardName,
      num:           val.number,
      // Prefer the Scryfall-resolved set code stamped by enrichInventoryWithSetCodes()
      // (_setCode = "LTC", "LTR", etc.).  Fall back to deriving the code from the
      // collector number for formats where it is embedded (One Piece "OP17-047" → "OP17",
      // Pokémon "71/99" stays as the bare number until catalog enrichment replaces it).
      set:           val._setCode
                       || (val.number.includes("-")
                           ? val.number.slice(0, val.number.lastIndexOf("-")).toUpperCase()
                           : val.number.split("/")[0]),
      setName:       val.setName || "",
      tcgplayerId:   null,
      baseSku:       0,
      marketPrice:   val.price || 1.00,
      img:           `https://placehold.co/96x134/1c212e/94a3b8?text=${encodeURIComponent(val.cardName.slice(0,6))}`,
      fromInventory: true,
      // condition and foilType from the inventory CSV — carried through so that
      // addCardToCartWithFlash can pre-populate the cart row with the actual
      // attributes of the card being sold rather than defaulting to Near Mint/Normal.
      condition:     val.condition   || "Near Mint",
      foilType:      val.foilType    || "Normal",
      // foilType is also surfaced as a variant tag so it renders as a chip
      variantTags:   val.foilType && val.foilType !== "Normal" ? [val.foilType] : [],
    }));
}

/**
 * Builds a negative-quantity deduction CSV from a cart.
 * Aggregates duplicate SKUs into one row (TCGplayer rejects duplicates).
 * Floors resulting qty at 0 (never negative total).
 *
 * cartItems: [{ sku, unitPrice, qty }, …]
 * Returns: { csv: string, rows: Map<sku, {sku, qty, price}> }
 */
export function buildDeductionCSV(cartItems) {
  const skuMap = new Map();
  for (const item of cartItems) {
    const key = String(item.sku);
    if (skuMap.has(key)) {
      skuMap.get(key).qty += item.qty;
    } else {
      skuMap.set(key, { sku: key, qty: item.qty, price: item.unitPrice });
    }
  }
  const lines = ["TCGplayer Id,Add to Quantity,TCG Marketplace Price"];
  for (const entry of skuMap.values()) {
    lines.push(`${entry.sku},-${entry.qty},${entry.price.toFixed(2)}`);
  }
  return { csv: lines.join("\n"), rows: skuMap };
}

/**
 * Step 1 of 3 — initialises a staged pricing upload session.
 * POST /admin/pricing/initializeexportcsv
 * Body (URL-encoded): filename=X&type=Pricing
 * Returns: { StagedPricingUploadId: number }
 */
async function initializeImport(filename = "pos_deduction.csv") {
  return storeFetch("/admin/pricing/initializeexportcsv", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body:    new URLSearchParams({ filename, type: "Pricing" }).toString()
  });
}

/**
 * Step 2 of 3 — uploads the parsed rows to the staged session.
 * POST /admin/pricing/uploadexportcsv
 * Body (URL-encoded): data[0][ProductConditionId]=SKU&data[0][AddToQuantity]=-N&
 *                     data[0][MyPrice]=P.PP&…&stagedPricingUploadId=ID
 * Returns: { Success: bool, SuccessfulProductCount, … }
 *
 * NOTE: TCGplayer's field name for the SKU column is "ProductConditionId"
 *       even though the CSV header says "TCGplayer Id".
 */
async function uploadImportRows(stagedPricingUploadId, rows) {
  // rows: [{ sku, qty (negative), price }]
  const params = new URLSearchParams();
  rows.forEach(({ sku, qty, price }, i) => {
    params.append(`data[${i}][Id]`,                 String(i + 1));
    params.append(`data[${i}][ProductConditionId]`, String(sku));
    params.append(`data[${i}][AddToQuantity]`,      String(qty));
    params.append(`data[${i}][MyPrice]`,            price.toFixed(2));
    // Optional descriptive columns (empty is fine)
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

/**
 * Step 3 of 3 — finalises the upload and commits rows to Staged Inventory.
 * POST /admin/pricing/finalizeexportcsv
 * Body: stagedPricingUploadId=ID&productCount=N&type=Pricing
 * Returns: { success: bool }
 */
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
 *
 * Two-step protocol (SignalR 2.x):
 *   1. GET {hub}/negotiate  → ConnectionId + ConnectionToken
 *   2. GET {hub}/start?transport=longPolling&connectionToken=…
 *      → {"Response":"started"}  (registers the connection in the server hub
 *         registry so movetolive can push to it without throwing a 500)
 *
 * We try several likely hub root paths in order.  If every path fails we fall
 * back to a random UUID — better than "" but may still 500 if the server
 * validates against its registry.  In that case the soft-error handler in
 * runDeductionPipeline keeps the pipeline from blowing up.
 */
async function getPricingHubConnectionId() {
  // Hub URL and name confirmed from live negotiate request:
  //   GET /admin/signalr/negotiate?clientProtocol=1.5&connectionData=[{"name":"pricinghub"}]
  const HUB_PATH = "admin/signalr";           // URL path of the hub endpoint
  const HUB_NAME = "pricinghub";              // SignalR hub class name (all-lowercase)
  const cdEnc    = encodeURIComponent(JSON.stringify([{ name: HUB_NAME }]));
  const common   = { credentials: "include", headers: { "X-Requested-With": "XMLHttpRequest" } };

  // [negotiateUrl, startBase]  — tried in order
  const candidates = [
    // Correct path discovered from the pricing manager page bundle
    [`${STORE_BASE}/${HUB_PATH}/negotiate?clientProtocol=1.5&connectionData=${cdEnc}`, `${STORE_BASE}/${HUB_PATH}`],
    // Fallbacks in case TCGPlayer moves the hub
    [`${STORE_BASE}/signalr/negotiate?clientProtocol=1.5&connectionData=${cdEnc}`,     `${STORE_BASE}/signalr`],
  ];

  // Sequential fallback candidates — must try each URL in order and stop on success.
  for (const [negUrl, startBase] of candidates) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const rNeg = await fetch(negUrl, common);
      if (!rNeg.ok) continue;
      // eslint-disable-next-line no-await-in-loop
      const neg = await rNeg.json().catch(() => null);
      const connectionId    = neg?.ConnectionId;
      const connectionToken = neg?.ConnectionToken;
      if (!connectionId) continue;

      // Start the connection so the server registers it as active
      const tok      = encodeURIComponent(connectionToken ?? connectionId);
      const startUrl = `${startBase}/start?transport=longPolling&clientProtocol=1.5` +
                       `&connectionToken=${tok}&connectionData=${cdEnc}`;
      // eslint-disable-next-line no-await-in-loop
      await fetch(startUrl, common).catch(() => { /* best-effort */ });

      return connectionId;
    } catch { /* try next candidate */ }
  }

  // All paths failed — fall back to UUID (soft-error handler will catch any
  // remaining 500 and prompt the user to click Move to Live manually)
  return crypto.randomUUID();
}

/**
 * Commits Staged Inventory to Live.
 * POST /admin/pricing/movetolive
 * Body (URL-encoded): searchModel={}&scope=3&connectionId=ID&
 *                     stagedPricingUploadId=ID&type=Pricing
 *
 * connectionId must match a registered SignalR connection so the server can
 * push progress events back; an empty/invalid ID causes a 500.
 * scope=3 tells the server to use stagedPricingUploadId to identify the batch.
 *
 * Returns: { success: bool } or the error text on failure.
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
 * Complete 4-step inventory deduction pipeline.
 * onStep(stepNumber, 'running' | 'done' | 'error', detail?)
 *
 * cartItems: [{ sku, unitPrice, qty }, …]
 * Returns: { csv, stagedPricingUploadId, moveResult }
 */
export async function runDeductionPipeline(cartItems, onStep = () => {}) {
  // Step 1 — build CSV & lock prices
  onStep(1, "running");
  const { csv, rows } = buildDeductionCSV(cartItems);
  onStep(1, "done");

  // Step 2 — aggregate & import to Staged
  onStep(2, "running");
  const { StagedPricingUploadId } = await initializeImport();
  const negRows = [...rows.values()].map(r => ({ ...r, qty: -r.qty }));
  const uploadResult = await uploadImportRows(StagedPricingUploadId, negRows);
  if (!uploadResult.Success && uploadResult.Success !== undefined) {
    onStep(2, "error", uploadResult);
    throw new Error("Upload rows failed: " + JSON.stringify(uploadResult));
  }
  await finalizeImport(StagedPricingUploadId, negRows.length);
  onStep(2, "done");

  // Step 3 — move Staged → Live
  // A 500 here almost always means the SignalR notification failed after the
  // operation itself succeeded (staging is already committed).  Treat it as a
  // soft error so the user can manually click Move to Live rather than seeing
  // the whole pipeline blow up.
  onStep(3, "running");
  let moveResult;
  let moveToLiveFailed = false;
  try {
    moveResult = await moveToLive(StagedPricingUploadId);
    onStep(3, "done");
  } catch(e) {
    if (e.status === 500) {
      moveResult        = { success: false, error: e.message };
      moveToLiveFailed  = true;
      onStep(3, "done");   // staging succeeded; don't mark as error
    } else {
      throw e;             // auth error, network error, etc. — still fatal
    }
  }

  return { csv, stagedPricingUploadId: StagedPricingUploadId, moveResult, moveToLiveFailed };
}
