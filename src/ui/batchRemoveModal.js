/**
 * batchRemoveModal.js — Remove Scan Batch tool.
 *
 * Lists scan batches from TCGplayer Scan & Identify (ql-api.tcgplayer.com),
 * matches items against live POS inventory (with online-order conflict
 * protection and unmatched/alt-condition reporting), and deducts or zeroes out
 * those quantities on TCGplayer via the standard stock-adjustment pipeline.
 */

import {
  cleanCatalogName, numMatches, toPosFoilType, toTcgVariant,
  productImageUrl, placeholderSvgDataUri,
} from "../api/httpHelpers.js";
import {
  getAllScanBatches, getAllMatchedBatchItems,
  fetchProductMarketPricing, deleteScanBatch,
} from "../api/qlApi.js";
import { runStockAdjustmentPipeline } from "../api/pricingApi.js";
import {
  app, state, el, hooks, PRODUCT_LINE_CONFIGS,
  resolveProductLineIdFromName, getRowProductLineId,
  renderConditionBadge, shortConditionLabel,
  setsCompatible, markSessionExpired, fmt, esc, iconSvg, buildTcgUrl,
} from "./posState.js";
import { applyOptimisticStockAdjustment } from "./pricing.js";
import { showConfirmModal } from "./checkout.js";
import { getOrderConflict } from "./orderConflicts.js";

// ── Pure helpers (exported for unit tests) ───────────────────────────────────

function positiveInt(val) {
  if (val == null || val === "") return 0;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) return 0;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  const n = Number(val);
  return Number.isFinite(n) && n > 0 && Math.floor(n) === n ? n : 0;
}

export function extractBatchItemSku(item) {
  return (
    positiveInt(item?.productConditionId) ||
    positiveInt(item?.skuId) ||
    positiveInt(item?.activeSku?.productConditionId) ||
    positiveInt(item?.activeSku?.skuId) ||
    positiveInt(item?.activeSku?.legacySkuId) ||
    0
  );
}

export function extractBatchItemProductId(item) {
  return (
    positiveInt(item?.productId) ||
    positiveInt(item?.legacyId) ||
    positiveInt(item?.productCatalogId) ||
    positiveInt(item?.catalogProductId) ||
    0
  );
}

export function normalizeBatchItem(item) {
  const num = String(item?.cardNumber || item?.collectorsNumber || item?.number || "").trim();
  const rawName = String(item?.name || item?.productName || "Unknown Card").trim();
  const cardName = cleanCatalogName(rawName, num) || rawName;
  const condition = String(item?.condition || "Near Mint").trim() || "Near Mint";
  const foilType = toPosFoilType(item?.activeSku?.printingName || item?.printing || item?.printingName || "Normal");
  const language = String(item?.activeSku?.languageName || item?.language || "English").trim() || "English";
  const qty = Math.max(1, Math.trunc(Number(item?.quantity) || 1));

  return {
    batchItemId:     item?.batchItemId ?? null,
    skuId:           extractBatchItemSku(item),
    productId:       extractBatchItemProductId(item),
    rawName,
    cardName,
    setName:         String(item?.setName || "").trim(),
    setCode:         String(item?.setAbbreviation || item?.setCode || "").trim().toUpperCase(),
    number:          num,
    condition,
    foilType,
    language,
    productLineId:   Number(item?.productLineId || 0) || 0,
    productLineName: String(item?.productLineName || "").trim(),
    img:             String(item?.imageUrl || item?.image || "").trim(),
    qlPrice:         Number(item?.pricing ?? item?.marketPrice ?? 0) || 0,
    qty,
  };
}

export function resolveExpectedProductLineName(normItem) {
  if (!normItem) return "";
  if (normItem.productLineId) {
    const byQl = Object.values(PRODUCT_LINE_CONFIGS).find(c => c.qlProductLineId === normItem.productLineId);
    if (byQl?.productLineName) return byQl.productLineName;
  }
  if (normItem.productLineName) {
    const plId = resolveProductLineIdFromName(normItem.productLineName);
    if (plId && PRODUCT_LINE_CONFIGS[plId]?.productLineName) {
      return PRODUCT_LINE_CONFIGS[plId].productLineName;
    }
  }
  return "";
}

function pickBestInventoryEntry(entries) {
  let best = null;
  for (const e of entries) {
    if (!best || (e.qty || 0) > (best.qty || 0) || ((e.qty || 0) === (best.qty || 0) && (e.price || 0) > (best.price || 0))) {
      best = e;
    }
  }
  return best;
}

export function matchBatchItemToInventory(normItem, inventoryMap, skuMapByProductId = null) {
  if (!normItem || !inventoryMap) {
    return { entry: null, matchMethod: "none", altInventoryMatches: [] };
  }

  // 1. Direct SKU lookup
  if (normItem.skuId > 0) {
    const direct = inventoryMap.get(String(normItem.skuId));
    if (direct && (direct.qty || 0) > 0) {
      return { entry: direct, matchMethod: "sku", altInventoryMatches: [] };
    }
  }

  // 2. Product details skuMap lookup
  if (normItem.productId > 0 && skuMapByProductId?.has(normItem.productId)) {
    const skuMap = skuMapByProductId.get(normItem.productId);
    const tcgVar = toTcgVariant(normItem.foilType);
    const mappedSku = positiveInt(
      skuMap?.[`${normItem.condition}|${tcgVar}`] ??
      skuMap?.[`${normItem.condition}|${normItem.foilType}`]
    );
    if (mappedSku > 0) {
      const mapped = inventoryMap.get(String(mappedSku));
      if (mapped && (mapped.qty || 0) > 0) {
        return { entry: mapped, matchMethod: "skuMap", altInventoryMatches: [] };
      }
    }
  }

  // 3. Card identity search via nameIndex + productId fallback
  const expectedPlName = resolveExpectedProductLineName(normItem);
  const expectedPlLow = expectedPlName.toLowerCase();
  const candidatesBySku = new Map();

  const addCandidate = e => {
    if (!e || !(e.skuId > 0)) return;
    candidatesBySku.set(String(e.skuId), e);
  };

  const nameIndex = inventoryMap.nameIndex;
  if (nameIndex) {
    const cardLow = normItem.cardName.toLowerCase();
    for (const e of nameIndex.get(cardLow) || []) addCandidate(e);
    const rawLow = normItem.rawName.toLowerCase();
    if (rawLow && rawLow !== cardLow) {
      for (const e of nameIndex.get(rawLow) || []) addCandidate(e);
    }
  }

  if (normItem.productId > 0 || !nameIndex) {
    for (const [key, e] of inventoryMap) {
      if (!e || !e.skuId || String(e.skuId) !== key) continue;
      if (normItem.productId > 0 && Number(e.tcgplayerId) === normItem.productId) {
        addCandidate(e);
      } else if (!nameIndex) {
        const eName = String(e.cardName || "").toLowerCase();
        if (eName === normItem.cardName.toLowerCase() || (normItem.rawName && eName === normItem.rawName.toLowerCase())) {
          addCandidate(e);
        }
      }
    }
  }

  const hasItemSet = Boolean(normItem.setCode || normItem.setName);
  const itemSetRef = { set: normItem.setCode, setName: normItem.setName };

  const sameCard = [];
  for (const entry of candidatesBySku.values()) {
    if (!entry.qty || entry.qty <= 0) continue;
    if (expectedPlLow && entry.productLine && entry.productLine.toLowerCase() !== expectedPlLow) continue;
    if (normItem.number && entry.number && !numMatches(entry.number, normItem.number)) continue;
    if ((hasItemSet || entry.setName || entry._setCode || entry._tcgSetCode) && !setsCompatible(itemSetRef, entry)) {
      continue;
    }
    sameCard.push(entry);
  }

  const condLow = normItem.condition.toLowerCase();
  const foilLow = normItem.foilType.toLowerCase();
  const exactMatches = sameCard.filter(e =>
    String(e.condition || "").toLowerCase() === condLow &&
    String(e.foilType || "").toLowerCase() === foilLow
  );

  if (exactMatches.length) {
    return { entry: pickBestInventoryEntry(exactMatches), matchMethod: "identity", altInventoryMatches: [] };
  }

  return {
    entry: null,
    matchMethod: "none",
    altInventoryMatches: sameCard.map(e => ({
      condition: e.condition,
      foilType:  e.foilType,
      qty:       e.qty,
    })),
  };
}

export function aggregateBatchMatches(rawItems, inventoryMap, {
  skuMapByProductId = null,
  conflictFn = getOrderConflict,
} = {}) {
  const matchedMap = new Map();
  const unmatchedMap = new Map();
  let totalScannedCards = 0;

  for (const raw of rawItems || []) {
    const norm = normalizeBatchItem(raw);
    totalScannedCards += norm.qty;
    const { entry, matchMethod, altInventoryMatches } = matchBatchItemToInventory(norm, inventoryMap, skuMapByProductId);

    if (entry) {
      const key = String(entry.skuId);
      const existing = matchedMap.get(key);
      if (existing) {
        existing.batchQty += norm.qty;
        existing.clamped = existing.batchQty > existing.inStockQty;
      } else {
        const conflict = typeof conflictFn === "function" ? (conflictFn(entry) || null) : null;
        matchedMap.set(key, {
          key,
          matched:         true,
          matchMethod,
          skuId:           entry.skuId,
          productId:       entry.tcgplayerId || norm.productId || 0,
          cardName:        entry.cardName || norm.cardName,
          setName:         entry.setName || norm.setName,
          setCode:         entry._setCode || entry._tcgSetCode || norm.setCode,
          number:          entry.number || norm.number,
          condition:       entry.condition || norm.condition,
          foilType:        entry.foilType || norm.foilType,
          productLine:     entry.productLine || norm.productLineName,
          productLineId:   getRowProductLineId(entry) || 0,
          img:             entry.img || norm.img || "",
          price:           entry.price || 0,
          marketPrice:     entry.marketPrice || norm.qlPrice || 0,
          inStockQty:      entry.qty || 0,
          batchQty:        norm.qty,
          clamped:         norm.qty > (entry.qty || 0),
          conflict,
          altInventoryMatches: [],
        });
      }
    } else {
      const key = `${norm.productId || norm.cardName}|${norm.setName}|${norm.number}|${norm.condition}|${norm.foilType}`.toLowerCase();
      const existing = unmatchedMap.get(key);
      if (existing) {
        existing.batchQty += norm.qty;
      } else {
        unmatchedMap.set(key, {
          key,
          matched:         false,
          matchMethod:     "none",
          skuId:           0,
          productId:       norm.productId || 0,
          cardName:        norm.cardName,
          setName:         norm.setName,
          setCode:         norm.setCode,
          number:          norm.number,
          condition:       norm.condition,
          foilType:        norm.foilType,
          productLine:     resolveExpectedProductLineName(norm) || norm.productLineName,
          productLineId:   resolveProductLineIdFromName(norm.productLineName) || 0,
          img:             norm.img || "",
          price:           0,
          marketPrice:     norm.qlPrice || 0,
          inStockQty:      0,
          batchQty:        norm.qty,
          clamped:         false,
          conflict:        null,
          altInventoryMatches,
        });
      }
    }
  }

  const cmp = (a, b) =>
    (a.cardName || "").localeCompare(b.cardName || "") ||
    (a.setName || "").localeCompare(b.setName || "") ||
    (a.condition || "").localeCompare(b.condition || "");

  return {
    matchedRows:       [...matchedMap.values()].sort(cmp),
    unmatchedRows:     [...unmatchedMap.values()].sort(cmp),
    totalScannedCards,
  };
}

export function computeRemoveQty(row, mode = "scanned") {
  if (!row?.matched || !(row.inStockQty > 0)) return 0;
  if (mode === "all") return row.inStockQty;
  return Math.min(row.batchQty, row.inStockQty);
}

export function buildBatchRemovalAdjustments(matchedRows, excludedKeys, mode = "scanned") {
  const excluded = excludedKeys instanceof Set ? excludedKeys : new Set(excludedKeys || []);
  const selectedRows = [];
  const adjustments = [];
  let totalCopies = 0;
  let totalValue = 0;

  for (const row of matchedRows || []) {
    if (!row?.matched || excluded.has(row.key)) continue;
    const removeQty = computeRemoveQty(row, mode);
    if (removeQty <= 0) continue;
    const price = Math.max(0.01, Number(row.price) || 0.01);
    selectedRows.push({ ...row, removeQty });
    adjustments.push({ sku: row.skuId, deltaQty: -removeQty, price });
    totalCopies += removeQty;
    totalValue += (Number(row.price) || 0) * removeQty;
  }

  return { adjustments, selectedRows, totalCopies, totalValue };
}

// ── Module state ─────────────────────────────────────────────────────────────

let _batches            = [];
let _selectedBatchId    = null;
let _rawItems           = [];
let _skuMapByProductId  = new Map();
let _matchedRows        = [];
let _unmatchedRows      = [];
let _totalScannedCards  = 0;
const _excludedKeys     = new Set();
let _removeMode         = "scanned"; // "scanned" | "all"
let _filterTab          = "matched"; // "matched" | "unmatched" | "all"
let _visibleLimit       = 200;
let _loadingBatches     = false;
let _loadingItems       = false;
let _submitting         = false;
let _loadAbort          = null;
let _refreshTimer       = null;

function getSelectedBatch() {
  return _batches.find(b => b.id === _selectedBatchId) || null;
}

function setError(msg) {
  if (!el.batchRemoveError) return;
  el.batchRemoveError.textContent = msg || "";
  el.batchRemoveError.classList.toggle("visible", Boolean(msg));
}

function setStatus(msg) {
  if (el.batchRemoveStatus) el.batchRemoveStatus.textContent = msg || "";
}

function formatBatchDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function formatBatchOptionLabel(b) {
  const parts = [b.name];
  const meta = [];
  if (b.productLineAbbreviation) meta.push(b.productLineAbbreviation);
  meta.push(`${b.totalItemCount.toLocaleString()} card${b.totalItemCount !== 1 ? "s" : ""}`);
  const dateStr = formatBatchDate(b.createdAt);
  if (dateStr) meta.push(dateStr);
  if (meta.length) parts.push(`— ${meta.join(" · ")}`);
  return parts.join(" ");
}

function _setNum(r) {
  const setCode = r.setCode || "";
  const num = r.number || "";
  return setCode && num && !num.toUpperCase().startsWith(setCode)
    ? `${setCode} ${num}`
    : (num || setCode || "");
}

function buildCsv(selectedRows) {
  const header = [
    "SKU", "Product Line", "Card Name", "Set", "Number",
    "Condition", "Printing", "Batch Qty", "In Stock", "Remove Qty", "Listed Price",
  ];
  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = selectedRows.map(r => [
    r.skuId,
    r.productLine || "",
    r.cardName || "",
    r.setName || "",
    r.number || "",
    r.condition || "",
    r.foilType || "",
    r.batchQty,
    r.inStockQty,
    r.removeQty,
    (Number(r.price) || 0).toFixed(2),
  ].map(q).join(","));
  return [header.map(q).join(","), ...rows].join("\r\n");
}

// ── Rendering ────────────────────────────────────────────────────────────────

function renderBatchSelect() {
  if (!el.batchRemoveSelect) return;
  if (!_batches.length) {
    el.batchRemoveSelect.innerHTML = `<option value="">No scan batches found</option>`;
    el.batchRemoveSelect.disabled = true;
    return;
  }
  el.batchRemoveSelect.disabled = _loadingBatches || _submitting;
  el.batchRemoveSelect.innerHTML = _batches.map(b =>
    `<option value="${b.id}"${b.id === _selectedBatchId ? " selected" : ""}>${esc(formatBatchOptionLabel(b))}</option>`
  ).join("");
}

function syncModeButtons() {
  el.batchRemoveModeBar?.querySelectorAll("[data-batch-mode]").forEach(btn => {
    const active = btn.dataset.batchMode === _removeMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

function syncFilterButtons() {
  el.batchRemoveFilterBar?.querySelectorAll("[data-batch-filter]").forEach(btn => {
    const key = btn.dataset.batchFilter;
    const active = key === _filterTab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
    if (key === "matched") {
      btn.textContent = `In Stock (${_matchedRows.length.toLocaleString()})`;
    } else if (key === "unmatched") {
      btn.textContent = `Not in Inventory (${_unmatchedRows.length.toLocaleString()})`;
    } else if (key === "all") {
      btn.textContent = `All (${(_matchedRows.length + _unmatchedRows.length).toLocaleString()})`;
    }
  });
}

function getVisibleRows() {
  const q = (el.batchRemoveSearch?.value || "").trim().toLowerCase();
  let list;
  if (_filterTab === "matched") list = _matchedRows;
  else if (_filterTab === "unmatched") list = _unmatchedRows;
  else list = [..._matchedRows, ..._unmatchedRows];

  if (!q) return list;
  return list.filter(r =>
    `${r.cardName} ${r.setName || ""} ${r.setCode || ""} ${r.number || ""} ${r.skuId || ""}`.toLowerCase().includes(q)
  );
}

function renderWarningBanner() {
  if (!el.batchRemoveWarning) return;
  const batch = getSelectedBatch();
  const warnings = [];
  if (batch?.unidentifiedItemsCount > 0) {
    warnings.push(
      `<strong>${batch.unidentifiedItemsCount.toLocaleString()}</strong> unidentified scan${batch.unidentifiedItemsCount !== 1 ? "s" : ""} in this batch cannot be matched automatically.`
    );
  }
  const conflictCount = _matchedRows.filter(r => r.conflict).length;
  if (conflictCount > 0) {
    warnings.push(
      `<strong>${conflictCount.toLocaleString()}</strong> matched SKU${conflictCount !== 1 ? "s are" : " is"} reserved in unshipped online orders (unchecked by default).`
    );
  }
  if (warnings.length) {
    el.batchRemoveWarning.innerHTML = warnings.join(" ");
    el.batchRemoveWarning.hidden = false;
    el.batchRemoveWarning.style.display = "";
  } else {
    el.batchRemoveWarning.innerHTML = "";
    el.batchRemoveWarning.hidden = true;
    el.batchRemoveWarning.style.display = "none";
  }
}

function renderSummary() {
  if (!el.batchRemoveSummary) return;
  if (!_selectedBatchId || !_rawItems.length) {
    el.batchRemoveSummary.textContent = _loadingItems ? "Loading batch items…" : "";
    return;
  }
  const { selectedRows, totalCopies, totalValue } = buildBatchRemovalAdjustments(_matchedRows, _excludedKeys, _removeMode);
  const parts = [
    `${_totalScannedCards.toLocaleString()} scanned`,
    `${_matchedRows.length.toLocaleString()} matched SKU${_matchedRows.length !== 1 ? "s" : ""}`,
  ];
  if (_unmatchedRows.length > 0) {
    parts.push(`${_unmatchedRows.length.toLocaleString()} not in inventory`);
  }
  parts.push(
    `Selected to remove: ${selectedRows.length.toLocaleString()} SKU${selectedRows.length !== 1 ? "s" : ""} · ${totalCopies.toLocaleString()} cop${totalCopies !== 1 ? "ies" : "y"} · ${fmt(totalValue)} listed value`
  );
  el.batchRemoveSummary.textContent = parts.join(" · ");
}

function updateActionButtons() {
  const { selectedRows, totalCopies } = buildBatchRemovalAdjustments(_matchedRows, _excludedKeys, _removeMode);
  const busy = _submitting || _loadingItems || _loadingBatches;
  if (el.batchRemoveSubmitBtn) {
    el.batchRemoveSubmitBtn.disabled = busy || selectedRows.length === 0;
    const label = totalCopies === 0
      ? "Remove 0 copies from inventory"
      : `Remove ${totalCopies.toLocaleString()} cop${totalCopies !== 1 ? "ies" : "y"} (${selectedRows.length.toLocaleString()} SKU${selectedRows.length !== 1 ? "s" : ""})`;
    el.batchRemoveSubmitBtn.textContent = label;
  }
  if (el.batchRemoveExportBtn) {
    el.batchRemoveExportBtn.disabled = busy || selectedRows.length === 0;
  }
  if (el.batchRemoveRefreshBtn) {
    el.batchRemoveRefreshBtn.disabled = _submitting || _loadingBatches;
  }
  if (el.batchRemoveSelect) {
    el.batchRemoveSelect.disabled = _submitting || _loadingBatches || !_batches.length;
  }
}

function formatAltMatches(alts) {
  if (!alts?.length) return "Not in inventory";
  const summary = alts.slice(0, 3).map(a =>
    `${shortConditionLabel(a.condition)} ${a.foilType || "Normal"} (${a.qty})`
  ).join(", ");
  const extra = alts.length > 3 ? ` +${alts.length - 3} more` : "";
  return `In stock as ${summary}${extra}`;
}

function renderTable(list) {
  if (!_batches.length) {
    return `<p class="prune-empty">No scan batches found in TCGplayer Scan &amp; Identify.</p>`;
  }
  if (_loadingItems && !_rawItems.length) {
    return `<p class="prune-empty">Loading batch items…</p>`;
  }
  if (!_rawItems.length) {
    return `<p class="prune-empty">This scan batch has no matched cards.</p>`;
  }
  if (!list.length) {
    return `<p class="prune-empty">No rows match the current filter.</p>`;
  }

  const shown = list.slice(0, _visibleLimit);
  const selectable = _matchedRows;
  const allSelected = selectable.length > 0 && selectable.every(r => !_excludedKeys.has(r.key));

  const rowsHtml = shown.map(r => {
    const pid = r.productId || 0;
    const plId = r.productLineId || 0;
    const tSrc = r.img || (pid > 0 ? productImageUrl(pid) : placeholderSvgDataUri("TCG"));
    const tcgUrl = buildTcgUrl(pid, { condition: r.condition, foilType: r.foilType });
    const nameLink = tcgUrl
      ? `<a href="${esc(tcgUrl)}" target="_blank" rel="noreferrer" class="orders-card-link"><strong>${esc(r.cardName)}</strong></a>`
      : `<strong>${esc(r.cardName)}</strong>`;

    if (!r.matched) {
      return `
        <tr class="batch-row--unmatched">
          <td style="text-align:center;color:var(--muted)">—</td>
          <td style="padding:2px 4px 2px 2px"><img class="orders-thumb card-img-fallback" data-plid="${plId}" src="${esc(tSrc)}" alt="" loading="lazy" /></td>
          <td>${nameLink}<div class="batch-alt-hint">${esc(formatAltMatches(r.altInventoryMatches))}</div></td>
          <td style="color:var(--muted);white-space:nowrap;font-size:11px">${esc(_setNum(r))}</td>
          <td>${renderConditionBadge(r.condition)} <span style="font-size:11px;color:var(--muted)">${esc(r.foilType || "Normal")}</span></td>
          <td style="text-align:right;color:var(--muted)">—</td>
          <td style="text-align:right;font-variant-numeric:tabular-nums">${r.batchQty}</td>
          <td style="text-align:right;color:var(--muted)">0</td>
          <td style="text-align:right;color:var(--muted)">0</td>
        </tr>`;
    }

    const isChecked = !_excludedKeys.has(r.key);
    const removeQty = computeRemoveQty(r, _removeMode);
    let note = "";
    if (_removeMode === "scanned" && r.batchQty > r.inStockQty) {
      note = ` <span class="batch-alt-hint">(clamped)</span>`;
    } else if (_removeMode === "all" && r.inStockQty > r.batchQty) {
      note = ` <span class="batch-alt-hint">(all)</span>`;
    }
    const conflictLabel = r.conflict?.orderNumbers?.length
      ? r.conflict.orderNumbers.map(n => `#${n}`).join(", ")
      : (r.conflict?.orderNumber ? `#${r.conflict.orderNumber}` : "Reserved");
    const conflictTitle = r.conflict?.reservedQty
      ? `Reserved (${r.conflict.reservedQty}) in unshipped online order`
      : "Reserved in unshipped online order";
    const conflictBadge = r.conflict
      ? ` <span class="batch-conflict-badge" title="${esc(conflictTitle)}">Order ${esc(conflictLabel)}</span>`
      : "";

    return `
      <tr${isChecked ? "" : ` class="reprice-row--excluded"`}>
        <td style="text-align:center"><input type="checkbox" data-batch-key="${esc(r.key)}" ${isChecked ? "checked" : ""} aria-label="Include ${esc(r.cardName)}" /></td>
        <td style="padding:2px 4px 2px 2px"><img class="orders-thumb card-img-fallback" data-plid="${plId}" src="${esc(tSrc)}" alt="" loading="lazy" /></td>
        <td>${nameLink}${conflictBadge}</td>
        <td style="color:var(--muted);white-space:nowrap;font-size:11px">${esc(_setNum(r))}</td>
        <td>${renderConditionBadge(r.condition)} <span style="font-size:11px;color:var(--muted)">${esc(r.foilType || "Normal")}</span></td>
        <td style="text-align:right;font-variant-numeric:tabular-nums">${fmt(r.price)}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums">${r.batchQty}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums;color:var(--amber);font-weight:700">${r.inStockQty}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700;color:var(--red)">−${removeQty}${note}</td>
      </tr>`;
  }).join("");

  const moreBtn = list.length > shown.length
    ? `<div style="margin-top:10px;text-align:center"><button type="button" class="btn-sm" data-batch-more>Show ${Math.min(200, list.length - shown.length)} more (${(list.length - shown.length).toLocaleString()} remaining)</button></div>`
    : "";

  const selectAllDisabled = selectable.length === 0 ? " disabled" : "";

  return `
    <table class="pc-table">
      <thead>
        <tr>
          <th style="width:28px;text-align:center"><input type="checkbox" id="batch-remove-select-all" aria-label="Select all ${selectable.length.toLocaleString()} matched SKUs" ${allSelected ? "checked" : ""}${selectAllDisabled} /></th>
          <th style="width:38px"></th>
          <th>Card</th>
          <th>#</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Listed</th>
          <th style="text-align:right">Batch</th>
          <th style="text-align:right">Stock</th>
          <th style="text-align:right">Remove</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    ${moreBtn}`;
}

function renderAll() {
  syncModeButtons();
  syncFilterButtons();
  renderWarningBanner();
  renderSummary();
  if (el.batchRemoveContent) {
    el.batchRemoveContent.innerHTML = renderTable(getVisibleRows());
  }
  updateActionButtons();
}

// ── Data loading ─────────────────────────────────────────────────────────────

function recomputeMatches({ excludeConflicts = false, prevConflictKeys = new Set() } = {}) {
  const agg = aggregateBatchMatches(_rawItems, app.inventory, {
    skuMapByProductId: _skuMapByProductId,
    conflictFn: getOrderConflict,
  });
  _matchedRows = agg.matchedRows;
  _unmatchedRows = agg.unmatchedRows;
  _totalScannedCards = agg.totalScannedCards;

  if (excludeConflicts) {
    for (const row of _matchedRows) {
      if (row.conflict && !prevConflictKeys.has(row.key)) {
        _excludedKeys.add(row.key);
      }
    }
  }
}

export async function loadSelectedBatch(batchId = _selectedBatchId) {
  const id = Number(batchId) || null;
  _selectedBatchId = id;
  if (_loadAbort) {
    _loadAbort.abort();
    _loadAbort = null;
  }
  _rawItems = [];
  _skuMapByProductId = new Map();
  _matchedRows = [];
  _unmatchedRows = [];
  _totalScannedCards = 0;
  _excludedKeys.clear();
  _visibleLimit = 200;
  setError("");

  if (!id) {
    renderAll();
    setStatus("");
    return;
  }
  if (!app.sessionOk) {
    setError("Seller Portal session expired — sign in first.");
    markSessionExpired();
    renderAll();
    return;
  }

  const ctrl = new AbortController();
  _loadAbort = ctrl;
  _loadingItems = true;
  renderAll();
  setStatus("Loading matched cards from scan batch…");

  try {
    const res = await getAllMatchedBatchItems(id, {
      signal: ctrl.signal,
      onProgress: ({ loaded, total }) => {
        if (_loadAbort === ctrl) {
          setStatus(total > 0 ? `Loaded ${loaded.toLocaleString()} / ${total.toLocaleString()} cards…` : `Loaded ${loaded.toLocaleString()} cards…`);
        }
      },
    });
    if (_loadAbort !== ctrl || ctrl.signal.aborted) return;

    _rawItems = res.items || [];
    recomputeMatches({ excludeConflicts: true });
    _loadingItems = false;
    renderAll();

    // Hydrate exact skuMaps for unmatched items with a numeric productId
    const pids = [...new Set(_unmatchedRows.map(r => r.productId).filter(pid => pid > 0))];
    if (pids.length > 0 && !ctrl.signal.aborted) {
      setStatus(`Checking exact SKUs for ${pids.length.toLocaleString()} unmatched product${pids.length !== 1 ? "s" : ""}…`);
      const prevConflictKeys = new Set(_matchedRows.filter(r => r.conflict).map(r => r.key));
      let resolved = 0;
      await Promise.all(pids.map(async pid => {
        const info = await fetchProductMarketPricing(pid, { signal: ctrl.signal });
        if (_loadAbort !== ctrl || ctrl.signal.aborted) return;
        if (info?.skuMap && Object.keys(info.skuMap).length) {
          _skuMapByProductId.set(pid, info.skuMap);
        }
        resolved++;
        if (resolved % 5 === 0 || resolved === pids.length) {
          setStatus(`Resolved ${resolved.toLocaleString()} / ${pids.length.toLocaleString()} product SKU maps…`);
        }
      }));
      if (_loadAbort !== ctrl || ctrl.signal.aborted) return;

      if (_skuMapByProductId.size > 0) {
        recomputeMatches({ excludeConflicts: true, prevConflictKeys });
        renderAll();
      }
    }

    setStatus(
      _rawItems.length
        ? `Ready: ${_matchedRows.length.toLocaleString()} in-stock SKU${_matchedRows.length !== 1 ? "s" : ""} matched, ${_unmatchedRows.length.toLocaleString()} not in inventory.`
        : "Batch contains no matched items."
    );
  } catch (err) {
    if (err?.name === "AbortError" || _loadAbort !== ctrl) return;
    _loadingItems = false;
    setError(err?.message === "SessionExpired"
      ? "Seller Portal session expired — sign in first."
      : `Failed to load scan batch: ${err?.message || err}`);
    setStatus("");
    if (err?.message === "SessionExpired") markSessionExpired();
    renderAll();
  } finally {
    if (_loadAbort === ctrl) _loadAbort = null;
  }
}

export async function loadBatches({ keepSelection = true } = {}) {
  if (_loadingBatches) return;
  if (!app.sessionOk) {
    setError("Seller Portal session expired — sign in first.");
    markSessionExpired();
    renderBatchSelect();
    renderAll();
    return;
  }

  _loadingBatches = true;
  setError("");
  setStatus("Loading scan batches from TCGplayer Scan & Identify…");
  updateActionButtons();

  try {
    const res = await getAllScanBatches();
    _batches = res.batches || [];
    const prevStillExists = keepSelection && _selectedBatchId && _batches.some(b => b.id === _selectedBatchId);
    _selectedBatchId = prevStillExists ? _selectedBatchId : (_batches[0]?.id ?? null);
    renderBatchSelect();
    _loadingBatches = false;

    if (_selectedBatchId) {
      await loadSelectedBatch(_selectedBatchId);
    } else {
      _rawItems = [];
      _matchedRows = [];
      _unmatchedRows = [];
      _totalScannedCards = 0;
      _excludedKeys.clear();
      setStatus("No scan batches found.");
      renderAll();
    }
  } catch (err) {
    _loadingBatches = false;
    _batches = [];
    renderBatchSelect();
    setError(err?.message === "SessionExpired"
      ? "Seller Portal session expired — sign in first."
      : `Failed to load scan batches: ${err?.message || err}`);
    setStatus("");
    if (err?.message === "SessionExpired") markSessionExpired();
    renderAll();
  }
}

// ── Remove pipeline ──────────────────────────────────────────────────────────

async function runBatchRemove() {
  if (_submitting || _loadingItems) return;
  const { adjustments, selectedRows, totalCopies, totalValue } =
    buildBatchRemovalAdjustments(_matchedRows, _excludedKeys, _removeMode);
  if (!adjustments.length) return;

  if (!app.sessionOk) {
    setError("Seller Portal session expired — sign in first.");
    markSessionExpired();
    return;
  }

  const batch = getSelectedBatch();
  const deleteBatchAfter = Boolean(el.batchRemoveDeleteChk?.checked);
  const modeLabel = _removeMode === "all" ? "Zero out full stock" : "Deduct scanned quantity";
  const selectedConflicts = selectedRows.filter(r => r.conflict);

  let html =
    `<p>Remove <strong>${totalCopies.toLocaleString()} cop${totalCopies !== 1 ? "ies" : "y"}</strong> ` +
    `across <strong>${selectedRows.length.toLocaleString()} SKU${selectedRows.length !== 1 ? "s" : ""}</strong> ` +
    `(<strong>${fmt(totalValue)}</strong> listed value) from live TCGplayer inventory?</p>` +
    `<p style="margin-top:6px;color:var(--muted);font-size:12.5px">Mode: <strong>${esc(modeLabel)}</strong>. This cannot be undone from the POS. Consider exporting a CSV first.</p>`;

  if (selectedConflicts.length > 0) {
    html +=
      `<div class="warning-box" style="margin-top:10px">` +
      `<strong>Warning:</strong> ${selectedConflicts.length.toLocaleString()} selected SKU${selectedConflicts.length !== 1 ? "s are" : " is"} reserved in unshipped online orders.</div>`;
  }

  if (deleteBatchAfter && batch) {
    html +=
      `<p style="margin-top:10px;color:var(--red);font-size:12.5px"><strong>Also permanently delete</strong> scan batch ` +
      `<strong>"${esc(batch.name)}"</strong> from TCGplayer Scan &amp; Identify after inventory removal succeeds.</p>`;
  }

  const confirmed = await showConfirmModal(html, {
    title: "Confirm Scan Batch Removal",
    proceedLabel: `Remove ${totalCopies.toLocaleString()} cop${totalCopies !== 1 ? "ies" : "y"}`,
    danger: true,
    focusCancel: true,
  });
  if (!confirmed) return;

  _submitting = true;
  setError("");
  updateActionButtons();
  if (el.closeBatchRemoveBtn) el.closeBatchRemoveBtn.disabled = true;
  setStatus("Building removal CSV…");

  try {
    const res = await runStockAdjustmentPipeline(adjustments, (step, st, detail) => {
      if (step === 2 && st === "running") {
        setStatus(detail?.total > 400
          ? `Uploading to TCGplayer… (${detail.uploaded}/${detail.total})`
          : "Uploading to TCGplayer…");
      }
      if (step === 3 && st === "running") setStatus("Applying to live listings…");
    });

    applyOptimisticStockAdjustment(adjustments);
    hooks.renderCart?.();
    hooks.rerenderSearchTray?.();
    hooks.refreshDisplaysIfOpen?.();

    let deleteNote = "";
    if (deleteBatchAfter && batch) {
      if (res.moveToLiveFailed) {
        deleteNote = " Scan batch was NOT deleted because Move to Live did not confirm.";
      } else {
        try {
          await deleteScanBatch(batch.externalId || batch.id);
          _batches = _batches.filter(b => b.id !== batch.id);
          _selectedBatchId = _batches[0]?.id ?? null;
          renderBatchSelect();
          deleteNote = ` Scan batch "${batch.name}" deleted.`;
        } catch (delErr) {
          deleteNote = ` Failed to delete scan batch: ${delErr?.message || delErr}`;
        }
      }
    }

    if (el.batchRemoveDeleteChk) el.batchRemoveDeleteChk.checked = false;

    _excludedKeys.clear();
    _rawItems = [];
    _matchedRows = [];
    _unmatchedRows = [];
    _totalScannedCards = 0;

    if (el.batchRemoveContent) {
      el.batchRemoveContent.innerHTML =
        `<p class="prune-empty" style="color:var(--green)">${iconSvg("check", "ui-icon ui-icon--sm")} ` +
        `${totalCopies.toLocaleString()} cop${totalCopies !== 1 ? "ies" : "y"} (${selectedRows.length.toLocaleString()} SKU${selectedRows.length !== 1 ? "s" : ""}) removed from inventory.</p>`;
    }
    if (el.batchRemoveSummary) el.batchRemoveSummary.textContent = "";
    renderWarningBanner();
    syncFilterButtons();

    if (res.moveToLiveFailed) {
      setStatus("Staged on TCGplayer but Move to Live did not confirm. Open Pricing Manager and click Move to Live." + deleteNote);
    } else {
      setStatus("Done. Inventory will refresh in a few seconds." + deleteNote);
    }

    if (!window.__POS_TEST_MODE) {
      if (_refreshTimer) clearTimeout(_refreshTimer);
      _refreshTimer = setTimeout(() => {
        _refreshTimer = null;
        hooks.loadInventory?.()?.catch?.(() => {});
      }, 6000);
    }
  } catch (err) {
    setError(`Error: ${err?.message || err}`);
    setStatus("");
    if (err?.message === "SessionExpired") markSessionExpired();
  } finally {
    _submitting = false;
    if (el.closeBatchRemoveBtn) el.closeBatchRemoveBtn.disabled = false;
    updateActionButtons();
  }
}

// ── Open / close / refresh ───────────────────────────────────────────────────

export function openBatchRemoveModal() {
  if (!el.batchRemoveModal) return;
  if (_submitting) {
    hooks.switchView?.("inventory", { subTab: "batch-remove" });
    return;
  }
  hooks.switchView?.("inventory", { subTab: "batch-remove" });
  syncModeButtons();
  syncFilterButtons();
  loadBatches({ keepSelection: true });
}

export function closeBatchRemoveModal() {
  if (!el.batchRemoveModal || _submitting) return;
  el.batchRemoveModal.classList.remove("active");
  el.batchRemoveModal.setAttribute("hidden", "");
  if (state.activeView === "inventory") {
    hooks.switchView?.("register");
  }
}

export function refreshBatchRemoveIfOpen() {
  if (!el.batchRemoveModal?.classList.contains("active")) return;
  if (_submitting || _loadingItems || !_rawItems.length) return;
  recomputeMatches();
  renderAll();
}

// ── Event wiring ─────────────────────────────────────────────────────────────

export function initBatchRemoveUI() {
  if (!el.batchRemoveModal) return;
  hooks.openBatchRemoveModal = openBatchRemoveModal;
  hooks.refreshBatchRemoveIfOpen = refreshBatchRemoveIfOpen;

  el.batchRemoveModal.setAttribute("hidden", "");
  el.closeBatchRemoveBtn?.addEventListener("click", closeBatchRemoveModal);

  el.batchRemoveBtn?.addEventListener("click", () => openBatchRemoveModal());

  el.batchRemoveRefreshBtn?.addEventListener("click", () => loadBatches({ keepSelection: true }));

  el.batchRemoveSelect?.addEventListener("change", () => {
    const nextId = Number(el.batchRemoveSelect.value) || null;
    if (nextId !== _selectedBatchId) loadSelectedBatch(nextId);
  });

  el.batchRemoveModeBar?.addEventListener("click", e => {
    const btn = e.target.closest("[data-batch-mode]");
    if (!btn) return;
    const mode = btn.dataset.batchMode === "all" ? "all" : "scanned";
    if (mode === _removeMode) return;
    _removeMode = mode;
    renderAll();
  });

  el.batchRemoveFilterBar?.addEventListener("click", e => {
    const btn = e.target.closest("[data-batch-filter]");
    if (!btn) return;
    const next = btn.dataset.batchFilter;
    if (!["matched", "unmatched", "all"].includes(next) || next === _filterTab) return;
    _filterTab = next;
    _visibleLimit = 200;
    renderAll();
  });

  el.batchRemoveSearch?.addEventListener("input", () => {
    _visibleLimit = 200;
    renderAll();
  });

  el.batchRemoveContent?.addEventListener("change", e => {
    const target = e.target;
    if (target.id === "batch-remove-select-all") {
      const checked = Boolean(target.checked);
      for (const r of _matchedRows) {
        if (checked) _excludedKeys.delete(r.key);
        else _excludedKeys.add(r.key);
      }
      renderAll();
      return;
    }
    const key = target.dataset?.batchKey;
    if (!key) return;
    if (target.checked) _excludedKeys.delete(key);
    else _excludedKeys.add(key);
    target.closest("tr")?.classList.toggle("reprice-row--excluded", !target.checked);
    const selectAll = el.batchRemoveContent.querySelector("#batch-remove-select-all");
    if (selectAll) selectAll.checked = _matchedRows.length > 0 && _matchedRows.every(r => !_excludedKeys.has(r.key));
    renderSummary();
    updateActionButtons();
  });

  el.batchRemoveContent?.addEventListener("click", e => {
    if (e.target.closest("[data-batch-more]")) {
      _visibleLimit += 200;
      if (el.batchRemoveContent) {
        el.batchRemoveContent.innerHTML = renderTable(getVisibleRows());
      }
    }
  });

  el.batchRemoveExportBtn?.addEventListener("click", () => {
    const { selectedRows } = buildBatchRemovalAdjustments(_matchedRows, _excludedKeys, _removeMode);
    if (!selectedRows.length) return;
    const batch = getSelectedBatch();
    const safeName = String(batch?.name || "scan-batch").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 60);
    const csv = buildCsv(selectedRows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement("a"), {
      href: url,
      download: `batch-remove-${safeName}-${new Date().toISOString().slice(0, 10)}.csv`,
    });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
  });

  el.batchRemoveSubmitBtn?.addEventListener("click", () => runBatchRemove());
}
