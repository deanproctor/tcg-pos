/**
 * pruneModal.js — Prune Inventory tool.
 *
 * Scans in-stock inventory for SKUs whose TCG Market Price falls below a
 * user-specified threshold and provides a one-click operation to zero-out
 * those quantities on TCGplayer via the standard stock-adjustment pipeline.
 */

import { runStockAdjustmentPipeline } from "../api/pricingApi.js";
import {
  app, state, el, hooks,
  renderConditionBadge,
  markSessionExpired, fmt, esc, iconSvg,
  buildTcgUrl, getRowProductLineId,
} from "./posState.js";
import { applyOptimisticStockAdjustment } from "./pricing.js";
import { showConfirmModal } from "./checkout.js";
import { productImageUrl, placeholderSvgDataUri } from "../api/httpHelpers.js";
import { MTG_COLOR_BUCKETS, loadMtgMetaCache } from "../api/mtgMetaCache.js";
import { resolveOrderItemColor, getOrderConflict } from "./orderConflicts.js";

// ── Module state ──────────────────────────────────────────────────────────────
const COLOR_SORT_RANK = new Map(MTG_COLOR_BUCKETS.map((b, i) => [b.key, i]));

// CSS colour-dot values for print (must be explicit so -webkit-print-color-adjust works)
const _PRINT_DOT_COLOR = {
  white:"#f8f8f8", blue:"#3b82f6", black:"#1e293b", red:"#ef4444",
  green:"#22c55e", gold:"#f59e0b", colorless:"#94a3b8", land:"#92754f",
  fire:"#ef4444", water:"#3b82f6", grass:"#22c55e", lightning:"#facc15",
  psychic:"#a855f7", fighting:"#b45309", darkness:"#1e293b", metal:"#64748b",
  fairy:"#ec4899", dragon:"#d97706", purple:"#a855f7", yellow:"#facc15",
};

let _threshold         = 0.25;   // market price ceiling (inclusive)
let _includeNoPrice    = false;  // include SKUs with no market price data (0)
let _productLine       = "";     // "" = all games, otherwise exact productLine string
let _matches           = [];     // current filtered entries
let _skippedConflicts  = 0;      // count excluded due to unshipped online orders
let _submitting        = false;
let _refreshTimer      = null;
let _visibleLimit      = 200;
let _pruneSort         = "market";
const _excludedPruneSkus = new Set();

function getSelectedMatches() {
  return _matches.filter(e => !_excludedPruneSkus.has(String(e.skuId)));
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Returns sorted unique productLine strings found in live inventory. */
function discoverProductLines() {
  const lines = new Set();
  for (const [key, entry] of app.inventory) {
    if (!entry.skuId || String(entry.skuId) !== key) continue;
    if (entry.productLine) lines.add(entry.productLine);
  }
  return [...lines].sort();
}

/** Builds RFC 4180 CSV text from a list of inventory entries. */
function buildCsv(list) {
  const header = ["SKU", "Product Line", "Card Name", "Set", "Number",
                  "Condition", "Printing", "Qty", "Listed Price", "Market Price"];
  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = list.map(e => [
    e.skuId, e.productLine || "", e.cardName || "", e.setName || "",
    e.number || "", e.condition || "", e.foilType || "",
    e.qty, (e.price || 0).toFixed(2), (e.marketPrice || 0).toFixed(2),
  ].map(q).join(","));
  return [header.map(q).join(","), ...rows].join("\r\n");
}

// ── Filter ────────────────────────────────────────────────────────────────────

/**
 * Scans `app.inventory` and returns all in-stock entries whose market price is
 * below the threshold.  Only numeric SKU keys are processed so name-indexed
 * secondary keys don't create duplicates.
 */
function buildMatchList() {
  const thresh   = _threshold;
  const noPrice  = _includeNoPrice;
  const plFilter = _productLine.toLowerCase();
  const q        = (el.pruneSearch?.value || "").trim().toLowerCase();
  const result   = [];

  let skippedConflicts = 0;
  for (const [key, entry] of app.inventory) {
    // Skip secondary (name|num|cond|foil) keys — only process primary SKU keys
    if (!entry.skuId || String(entry.skuId) !== key) continue;
    if (!entry.qty   || entry.qty <= 0)               continue;
    if (!entry.cardName)                              continue;

    if (plFilter && (entry.productLine || "").toLowerCase() !== plFilter) continue;

    const mkt = entry.marketPrice || 0;
    if (mkt === 0 && !noPrice) continue;
    if (mkt > 0  && mkt > thresh) continue;

    if (getOrderConflict(entry)) {
      skippedConflicts++;
      continue;
    }

    if (q) {
      const hay = `${entry.cardName} ${entry.setName || ""} ${entry.number || ""} ${entry.skuId}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    result.push(entry);
  }
  _skippedConflicts = skippedConflicts;

  if (_pruneSort === "color") {
    result.sort((a, b) => {
      const colA  = resolveOrderItemColor(null, a);
      const colB  = resolveOrderItemColor(null, b);
      const rankA = colA.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colA.key) ?? 100);
      const rankB = colB.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colB.key) ?? 100);
      if (rankA !== rankB) return rankA - rankB;
      return (a.cardName || "").localeCompare(b.cardName || "");
    });
  } else {
    result.sort((a, b) =>
      (a.marketPrice || 0) - (b.marketPrice || 0) ||
      a.cardName.localeCompare(b.cardName)
    );
  }
  return result;
}

// ── Rendering ─────────────────────────────────────────────────────────────────

function summaryLine(list) {
  const conflictNote = _skippedConflicts > 0
    ? ` · ${_skippedConflicts.toLocaleString()} reserved in unshipped online order${_skippedConflicts !== 1 ? "s" : ""} (excluded)`
    : "";
  if (!list.length) return `No matching SKUs.${conflictNote}`;
  const skus   = list.length;
  const copies = list.reduce((s, e) => s + e.qty, 0);
  const value  = list.reduce((s, e) => s + (e.price || 0) * e.qty, 0);
  return `${skus.toLocaleString()} SKU${skus !== 1 ? "s" : ""} · ${copies.toLocaleString()} cop${copies !== 1 ? "ies" : "y"} · ${fmt(value)} listed value${conflictNote}`;
}

function _setNum(e) {
  const setCode = e._setCode || e._tcgSetCode || "";
  const num     = e.number || "";
  return setCode && !num.toUpperCase().startsWith(setCode)
    ? `${setCode} ${num}` : num;
}

function renderTable(list) {
  if (!list.length) {
    return `<p class="prune-empty">No cards below the threshold${_includeNoPrice ? "" : " (cards with no market price are excluded)"}.</p>`;
  }

  const shown = list.slice(0, _visibleLimit);
  const allSelected = list.every(e => !_excludedPruneSkus.has(String(e.skuId)));
  const rows = shown.map(e => {
    const pid    = e.tcgplayerId || 0;
    const plId   = getRowProductLineId(e) || 0;
    const tSrc   = e.img || (pid > 0 ? productImageUrl(pid) : placeholderSvgDataUri("TCG"));
    const tcgUrl = buildTcgUrl(pid, { condition: e.condition, foilType: e.foilType });
    const isChecked = !_excludedPruneSkus.has(String(e.skuId));
    const nameCell = tcgUrl
      ? `<a href="${esc(tcgUrl)}" target="_blank" rel="noreferrer" class="orders-card-link"><strong>${esc(e.cardName)}</strong></a>`
      : `<strong>${esc(e.cardName)}</strong>`;
    const mktCell = e.marketPrice
      ? `<span style="color:var(--amber)">${fmt(e.marketPrice)}</span>`
      : `<span style="color:var(--muted)">—</span>`;
    return `
      <tr${isChecked ? "" : ` class="reprice-row--excluded"`}>
        <td style="text-align:center"><input type="checkbox" data-prune-sku="${esc(String(e.skuId))}" ${isChecked ? "checked" : ""} aria-label="Include ${esc(e.cardName)}" /></td>
        <td style="padding:2px 4px 2px 2px"><img class="orders-thumb card-img-fallback" data-plid="${plId}" src="${esc(tSrc)}" alt="" loading="lazy" /></td>
        <td>${nameCell}</td>
        <td style="color:var(--muted);white-space:nowrap;font-size:11px">${esc(_setNum(e))}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums">${mktCell}</td>
        <td>${renderConditionBadge(e.condition)} <span style="font-size:11px;color:var(--muted)">${esc(e.foilType || "Normal")}</span></td>
        <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700">${fmt(e.price)}</td>
        <td style="text-align:right;font-weight:700;color:var(--amber)">${e.qty}</td>
      </tr>`;
  }).join("");

  const moreBtn = list.length > shown.length
    ? `<div style="margin-top:10px;text-align:center"><button type="button" class="btn-sm" data-prune-more>Show ${Math.min(200, list.length - shown.length)} more (${(list.length - shown.length).toLocaleString()} remaining)</button></div>`
    : "";

  return `
    <table class="pc-table">
      <thead>
        <tr>
          <th style="width:28px;text-align:center"><input type="checkbox" id="prune-select-all" aria-label="Select all ${list.length.toLocaleString()} matching SKUs" ${allSelected ? "checked" : ""} /></th>
          <th style="width:38px"></th>
          <th>Card</th>
          <th>#</th>
          <th style="text-align:right">Market</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Listed</th>
          <th style="text-align:right;width:36px">Qty</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    ${moreBtn}`;
}

// ── Print pull sheet ──────────────────────────────────────────────────────────

function buildPrunePrintHtml() {
  const selected = getSelectedMatches();
  if (!selected.length) return "<p>Nothing to print.</p>";

  const stamp  = new Date().toLocaleString();
  const skus   = selected.length;
  const copies = selected.reduce((s, e) => s + (e.qty || 0), 0);
  const value  = selected.reduce((s, e) => s + (e.price || 0) * (e.qty || 0), 0);

  const sorted = _pruneSort === "color"
    ? [...selected].sort((a, b) => {
        const colA  = resolveOrderItemColor(null, a);
        const colB  = resolveOrderItemColor(null, b);
        const rankA = colA.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colA.key) ?? 100);
        const rankB = colB.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colB.key) ?? 100);
        if (rankA !== rankB) return rankA - rankB;
        return (a.cardName || "").localeCompare(b.cardName || "");
      })
    : [...selected];

  let rowNum = 0;
  const rows = sorted.map(e => {
    const pid      = e.tcgplayerId || 0;
    const imgSrc   = pid > 0 ? productImageUrl(pid, "50x70") : "";
    const tcgUrl   = buildTcgUrl(pid, { condition: e.condition, foilType: e.foilType });
    const nameCell = tcgUrl
      ? `<a href="${esc(tcgUrl)}" style="color:inherit;text-decoration:underline"><strong>${esc(e.cardName)}</strong></a>`
      : `<strong>${esc(e.cardName)}</strong>`;
    const thumbCell = imgSrc
      ? `<td class="orders-print-thumb"><img src="${esc(imgSrc)}" alt="" /></td>`
      : `<td class="orders-print-thumb"></td>`;
    const color     = resolveOrderItemColor(null, e);
    const dotColor  = color.key !== "unclassified" ? (_PRINT_DOT_COLOR[color.key] || "#94a3b8") : null;
    const colorCell = dotColor
      ? `<td><span style="display:inline-flex;align-items:center;gap:4px;white-space:nowrap">` +
        `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;` +
        `background:${dotColor};border:1px solid #0003;-webkit-print-color-adjust:exact;print-color-adjust:exact"></span>` +
        `${esc(color.label)}</span></td>`
      : `<td style="color:#94a3b8">—</td>`;
    return `
      <tr>
        <td style="text-align:right;color:#64748b">${++rowNum}</td>
        ${thumbCell}
        <td>${nameCell}</td>
        <td style="font-variant-numeric:tabular-nums;white-space:nowrap">${esc(_setNum(e))}</td>
        ${colorCell}
        <td>${esc(e.condition || "")}${e.foilType && e.foilType !== "Normal" ? ` <em style="color:#64748b">${esc(e.foilType)}</em>` : ""}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums">${e.marketPrice > 0 ? fmt(e.marketPrice) : "—"}</td>
        <td style="text-align:right">${e.qty}</td>
      </tr>`;
  }).join("");

  return `
    <div class="print-header">
      <h2 style="margin:0 0 4px">Magickal POS — Inventory Prune List</h2>
      <div style="font-size:11px;color:#475569">
        Generated ${esc(stamp)} · Threshold ≤ ${fmt(_threshold)} · ${skus} SKU${skus !== 1 ? "s" : ""} · ${copies} cop${copies !== 1 ? "ies" : "y"} · ${fmt(value)} listed value
      </div>
    </div>
    <table class="print-table orders-print-table">
      <colgroup>
        <col style="width:28px">
        <col style="width:36px">
        <col>
        <col style="width:66px">
        <col style="width:80px">
        <col style="width:110px">
        <col style="width:52px">
        <col style="width:28px">
      </colgroup>
      <thead>
        <tr>
          <th style="text-align:right">#</th>
          <th></th>
          <th>Card</th>
          <th>Set / #</th>
          <th>Color</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Market</th>
          <th style="text-align:right">Qty</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

async function printPrune() {
  if (!el.prunePrintRoot || !_matches.length) return;
  await loadMtgMetaCache();
  if (el.ordersPrintRoot)   el.ordersPrintRoot.innerHTML   = "";
  if (el.displaysPrintRoot) el.displaysPrintRoot.innerHTML = "";
  el.prunePrintRoot.innerHTML = buildPrunePrintHtml();
  const imgs = [...el.prunePrintRoot.querySelectorAll("img")];
  const ready = imgs.length
    ? Promise.all(imgs.map(img =>
        img.complete ? Promise.resolve()
          : new Promise(res => { img.onload = res; img.onerror = res; })))
    : Promise.resolve();
  Promise.race([ready, new Promise(res => setTimeout(res, 3000))])
    .then(() => window.print());
}

function renderGameSelect() {
  if (!el.pruneGameSelect) return;
  const lines = discoverProductLines();
  const opts  = [`<option value="">All Games</option>`,
    ...lines.map(pl => `<option value="${esc(pl)}"${pl === _productLine ? " selected" : ""}>${esc(pl)}</option>`),
  ];
  el.pruneGameSelect.innerHTML = opts.join("");
}

function updatePruneButtons() {
  const selected = getSelectedMatches();
  const selCount = selected.length;
  if (el.pruneRemoveBtn) {
    el.pruneRemoveBtn.disabled = selCount === 0 || _submitting;
    el.pruneRemoveBtn.textContent = _excludedPruneSkus.size > 0
      ? `Remove ${selCount.toLocaleString()} of ${_matches.length.toLocaleString()} SKUs`
      : `Remove ${selCount.toLocaleString()} SKU${selCount !== 1 ? "s" : ""} from inventory`;
  }
  if (el.pruneExportBtn) el.pruneExportBtn.disabled = selCount === 0;
  if (el.prunePrintBtn)  el.prunePrintBtn.disabled  = selCount === 0;
}

function renderBody() {
  if (!el.pruneContent || !el.pruneSummary || !el.pruneRemoveBtn) return;

  _matches = buildMatchList();

  el.pruneContent.innerHTML = renderTable(_matches);
  el.pruneSummary.textContent = summaryLine(getSelectedMatches());
  updatePruneButtons();
  if (el.pruneStatus) el.pruneStatus.textContent = "";
}

// ── Remove pipeline ───────────────────────────────────────────────────────────

async function runPrune() {
  const selected = getSelectedMatches();
  if (_submitting || !selected.length) return;
  if (!app.sessionOk) {
    if (el.pruneStatus) el.pruneStatus.textContent = "Seller Portal session expired — sign in first.";
    markSessionExpired();
    return;
  }

  const copies = selected.reduce((s, e) => s + (e.qty || 0), 0);
  const value  = selected.reduce((s, e) => s + (e.price || 0) * (e.qty || 0), 0);
  const confirmed = await showConfirmModal(
    `<p>Zero out <strong>${selected.length.toLocaleString()} SKU${selected.length !== 1 ? "s" : ""}</strong> (${copies.toLocaleString()} cop${copies !== 1 ? "ies" : "y"}, <strong>${fmt(value)}</strong> listed value) on live TCGplayer listings?</p>` +
    `<p style="margin-top:6px;color:var(--muted);font-size:12.5px">This cannot be undone from the POS. Consider exporting a CSV first for your records.</p>`,
    { title: "Confirm Inventory Prune", proceedLabel: `Remove ${selected.length.toLocaleString()} SKUs`, danger: true, focusCancel: true }
  );
  if (!confirmed) return;

  _submitting = true;
  el.pruneRemoveBtn.disabled = true;
  el.closePruneBtn.disabled  = true;

  const setStatus = msg => { if (el.pruneStatus) el.pruneStatus.textContent = msg; };
  setStatus("Building removal CSV…");

  const adjustments = selected.map(e => ({
    sku:      e.skuId,
    deltaQty: -(e.qty),
    price:    Math.max(0.01, e.price || 0.01),
  }));

  try {
    const res = await runStockAdjustmentPipeline(adjustments, (step, st) => {
      if (step === 2 && st === "running") setStatus("Uploading to TCGplayer…");
      if (step === 3 && st === "running") setStatus("Applying to live listings…");
    });

    applyOptimisticStockAdjustment(adjustments);
    hooks.renderCart?.();
    hooks.rerenderSearchTray?.();

    const count = selected.length;
    _excludedPruneSkus.clear();
    _matches = [];
    el.pruneContent.innerHTML = `<p class="prune-empty" style="color:var(--green)">${iconSvg("check","ui-icon ui-icon--sm")} ${count.toLocaleString()} SKU${count !== 1 ? "s" : ""} removed from inventory.</p>`;
    el.pruneSummary.textContent = "";
    el.pruneRemoveBtn.disabled    = true;
    el.pruneRemoveBtn.textContent = "Remove 0 SKUs from inventory";
    if (el.pruneExportBtn) el.pruneExportBtn.disabled = true;
    if (el.prunePrintBtn)  el.prunePrintBtn.disabled  = true;

    if (res.moveToLiveFailed) {
      setStatus("Staged on TCGplayer but Move to Live did not confirm. Open Pricing Manager and click Move to Live.");
    } else {
      setStatus("Done. Inventory will refresh in a few seconds.");
    }

    if (!window.__POS_TEST_MODE) {
      if (_refreshTimer) clearTimeout(_refreshTimer);
      _refreshTimer = setTimeout(() => {
        _refreshTimer = null;
        hooks.loadInventory?.()?.catch?.(() => {});
      }, 6000);
    }
  } catch (err) {
    setStatus(`Error: ${err.message}`);
    updatePruneButtons();
    if (err.message === "SessionExpired") markSessionExpired();
  } finally {
    _submitting = false;
    el.closePruneBtn.disabled = false;
  }
}

// ── Open / close ──────────────────────────────────────────────────────────────

function syncPresetActive() {
  el.prunePresetsBar?.querySelectorAll("[data-prune-preset]").forEach(btn => {
    const val = parseFloat(btn.dataset.prunePreset);
    btn.classList.toggle("active", !Number.isNaN(val) && Math.abs(val - _threshold) < 0.001);
  });
}

export function openPruneModal() {
  if (!el.pruneModal) return;
  if (_submitting) {
    hooks.switchView?.("inventory", { subTab: "prune" });
    return;
  }

  if (el.pruneThresholdInput) el.pruneThresholdInput.value = _threshold.toFixed(2);
  if (el.pruneNoPriceChk)     el.pruneNoPriceChk.checked   = _includeNoPrice;
  if (el.pruneSort)           el.pruneSort.value           = _pruneSort;
  syncPresetActive();

  _visibleLimit = 200;

  renderGameSelect();
  renderBody();

  hooks.switchView?.("inventory", { subTab: "prune" });
  el.pruneThresholdInput?.focus();
}

export function closePruneModal() {
  if (!el.pruneModal || _submitting) return;
  el.pruneModal.classList.remove("active");
  el.pruneModal.setAttribute("hidden", "");
  if (state.activeView === "inventory") {
    hooks.switchView?.("register");
  }
}

// ── Event wiring ──────────────────────────────────────────────────────────────

export function initPruneUI() {
  if (!el.pruneModal) return;
  hooks.openPruneModal = openPruneModal;

  el.pruneModal.setAttribute("hidden", "");
  el.closePruneBtn?.addEventListener("click", closePruneModal);

  el.pruneGameSelect?.addEventListener("change", () => {
    _productLine = el.pruneGameSelect.value;
    _visibleLimit = 200;
    renderBody();
  });

  el.pruneSearch?.addEventListener("input", () => {
    _visibleLimit = 200;
    renderBody();
  });

  el.pruneSort?.addEventListener("change", () => {
    _pruneSort = el.pruneSort.value || "market";
    renderBody();
  });

  el.pruneContent?.addEventListener("change", e => {
    const target = e.target;
    if (target.id === "prune-select-all") {
      const checked = Boolean(target.checked);
      for (const item of _matches) {
        const key = String(item.skuId);
        if (checked) _excludedPruneSkus.delete(key);
        else _excludedPruneSkus.add(key);
      }
      renderTableOnly();
      return;
    }
    const sku = target.dataset?.pruneSku;
    if (!sku) return;
    if (target.checked) _excludedPruneSkus.delete(sku);
    else _excludedPruneSkus.add(sku);
    target.closest("tr")?.classList.toggle("reprice-row--excluded", !target.checked);
    const selectAll = el.pruneContent.querySelector("#prune-select-all");
    if (selectAll) selectAll.checked = _matches.every(m => !_excludedPruneSkus.has(String(m.skuId)));
    el.pruneSummary.textContent = summaryLine(getSelectedMatches());
    updatePruneButtons();
  });

  el.pruneContent?.addEventListener("click", e => {
    if (e.target.closest("[data-prune-more]")) {
      _visibleLimit += 200;
      renderTableOnly();
    }
  });

  function renderTableOnly() {
    el.pruneContent.innerHTML = renderTable(_matches);
    el.pruneSummary.textContent = summaryLine(getSelectedMatches());
    updatePruneButtons();
  }

  // Threshold input — re-filter on input (debounced) and normalize on change
  let _threshInputTimer = null;
  el.pruneThresholdInput?.addEventListener("input", () => {
    if (_threshInputTimer) clearTimeout(_threshInputTimer);
    _threshInputTimer = setTimeout(() => {
      _threshInputTimer = null;
      const v = parseFloat(el.pruneThresholdInput.value);
      if (!isNaN(v) && v >= 0) {
        _threshold = Math.round(v * 100) / 100;
        syncPresetActive();
        renderBody();
      }
    }, 200);
  });
  el.pruneThresholdInput?.addEventListener("change", () => {
    if (_threshInputTimer) { clearTimeout(_threshInputTimer); _threshInputTimer = null; }
    const v = parseFloat(el.pruneThresholdInput.value);
    if (!isNaN(v) && v >= 0) { _threshold = Math.round(v * 100) / 100; }
    el.pruneThresholdInput.value = _threshold.toFixed(2);
    syncPresetActive();
    renderBody();
  });

  // Quick-preset buttons
  el.prunePresetsBar?.addEventListener("click", e => {
    const preset = e.target.closest("[data-prune-preset]");
    if (!preset) return;
    _threshold = parseFloat(preset.dataset.prunePreset);
    if (el.pruneThresholdInput) el.pruneThresholdInput.value = _threshold.toFixed(2);
    syncPresetActive();
    renderBody();
  });

  // Include-no-price checkbox
  el.pruneNoPriceChk?.addEventListener("change", () => {
    _includeNoPrice = Boolean(el.pruneNoPriceChk.checked);
    renderBody();
  });

  // Print button
  el.prunePrintBtn?.addEventListener("click", () => printPrune());

  // Remove button
  el.pruneRemoveBtn?.addEventListener("click", () => runPrune());

  // CSV export
  el.pruneExportBtn?.addEventListener("click", () => {
    const selected = getSelectedMatches();
    if (!selected.length) return;
    const csv  = buildCsv(selected);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url  = URL.createObjectURL(blob);
    const a    = Object.assign(document.createElement("a"), {
      href: url, download: `prune-inventory-${new Date().toISOString().slice(0,10)}.csv`,
    });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
  });

  // Open trigger
  el.pruneBtn?.addEventListener("click", () => openPruneModal());
}
