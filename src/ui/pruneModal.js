/**
 * pruneModal.js — Prune Inventory tool.
 *
 * Scans in-stock inventory for SKUs whose TCG Market Price falls below a
 * user-specified threshold and provides a one-click operation to zero-out
 * those quantities on TCGplayer via the standard stock-adjustment pipeline.
 */

import { runStockAdjustmentPipeline } from "../api/pricingApi.js";
import {
  app, el, hooks,
  renderConditionBadge,
  markSessionExpired, trapFocus, fmt, esc, iconSvg,
  buildTcgUrl, getRowProductLineId,
} from "./posState.js";
import { applyOptimisticStockAdjustment } from "./pricing.js";
import { productImageUrl, placeholderSvgDataUri } from "../api/httpHelpers.js";
import { MTG_COLOR_BUCKETS } from "../api/mtgMetaCache.js";
import { resolveOrderItemColor } from "./orderConflicts.js";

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

let _threshold      = 0.25;   // market price ceiling (inclusive)
let _includeNoPrice = false;  // include SKUs with no market price data (0)
let _productLine    = "";     // "" = all games, otherwise exact productLine string
let _matches        = [];     // current filtered entries
let _submitting     = false;
let _confirmed      = false;  // first-click confirm gate for the remove button
let _trapCleanup    = null;
let _refreshTimer   = null;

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
  const result   = [];

  for (const [key, entry] of app.inventory) {
    // Skip secondary (name|num|cond|foil) keys — only process primary SKU keys
    if (!entry.skuId || String(entry.skuId) !== key) continue;
    if (!entry.qty   || entry.qty <= 0)               continue;
    if (!entry.cardName)                              continue;

    if (plFilter && (entry.productLine || "").toLowerCase() !== plFilter) continue;

    const mkt = entry.marketPrice || 0;
    if (mkt === 0 && !noPrice) continue;
    if (mkt > 0  && mkt >= thresh) continue;

    result.push(entry);
  }

  result.sort((a, b) =>
    (a.marketPrice || 0) - (b.marketPrice || 0) ||
    a.cardName.localeCompare(b.cardName)
  );
  return result;
}

// ── Rendering ─────────────────────────────────────────────────────────────────

function summaryLine(list) {
  if (!list.length) return "No matching SKUs.";
  const skus   = list.length;
  const copies = list.reduce((s, e) => s + e.qty, 0);
  const value  = list.reduce((s, e) => s + (e.price || 0) * e.qty, 0);
  return `${skus.toLocaleString()} SKU${skus !== 1 ? "s" : ""} · ${copies.toLocaleString()} cop${copies !== 1 ? "ies" : "y"} · ${fmt(value)} listed value`;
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

  const MAX_ROWS = 300;
  const rows = list.slice(0, MAX_ROWS).map(e => {
    const pid    = e.tcgplayerId || 0;
    const plId   = getRowProductLineId(e) || 0;
    const tSrc   = e.img || (pid > 0 ? productImageUrl(pid) : placeholderSvgDataUri("TCG"));
    const tcgUrl = buildTcgUrl(pid, { condition: e.condition, foilType: e.foilType });
    const nameCell = tcgUrl
      ? `<a href="${esc(tcgUrl)}" target="_blank" rel="noreferrer" class="orders-card-link"><strong>${esc(e.cardName)}</strong></a>`
      : `<strong>${esc(e.cardName)}</strong>`;
    const mktCell = e.marketPrice
      ? `<span style="color:var(--warn)">${fmt(e.marketPrice)}</span>`
      : `<span style="color:var(--muted)">—</span>`;
    return `
      <tr>
        <td style="padding:2px 4px 2px 2px"><img class="orders-thumb card-img-fallback" data-plid="${plId}" src="${esc(tSrc)}" alt="" loading="lazy" /></td>
        <td>${nameCell}</td>
        <td style="color:var(--muted);white-space:nowrap;font-size:11px">${esc(_setNum(e))}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums">${mktCell}</td>
        <td>${renderConditionBadge(e.condition)} <span style="font-size:11px;color:var(--muted)">${esc(e.foilType || "Normal")}</span></td>
        <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700">${fmt(e.price)}</td>
        <td style="text-align:right;font-weight:700;color:var(--amber)">${e.qty}</td>
      </tr>`;
  }).join("");

  const overflow = list.length > MAX_ROWS
    ? `<tr><td colspan="7" style="text-align:center;color:var(--muted);font-size:12px;padding:8px 0">… and ${(list.length - MAX_ROWS).toLocaleString()} more (all will be removed)</td></tr>`
    : "";

  return `
    <div style="max-height:48vh;overflow-y:auto">
      <table class="pc-table">
        <thead>
          <tr>
            <th style="width:38px"></th>
            <th>Card</th>
            <th>#</th>
            <th style="text-align:right">Market</th>
            <th>Cond / Print</th>
            <th style="text-align:right">Listed</th>
            <th style="text-align:right;width:36px">Qty</th>
          </tr>
        </thead>
        <tbody>${rows}${overflow}</tbody>
      </table>
    </div>`;
}

// ── Print pull sheet ──────────────────────────────────────────────────────────

function buildPrunePrintHtml() {
  if (!_matches.length) return "<p>Nothing to print.</p>";

  const stamp  = new Date().toLocaleString();
  const skus   = _matches.length;
  const copies = _matches.reduce((s, e) => s + (e.qty || 0), 0);
  const value  = _matches.reduce((s, e) => s + (e.price || 0) * (e.qty || 0), 0);

  const sorted = [..._matches].sort((a, b) => {
    const colA  = resolveOrderItemColor(null, a);
    const colB  = resolveOrderItemColor(null, b);
    const rankA = colA.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colA.key) ?? 100);
    const rankB = colB.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colB.key) ?? 100);
    if (rankA !== rankB) return rankA - rankB;
    return (a.cardName || "").localeCompare(b.cardName || "");
  });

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
        <td style="text-align:right;font-variant-numeric:tabular-nums">${e.price > 0 ? fmt(e.price) : "—"}</td>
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
          <th style="text-align:right">Price</th>
          <th style="text-align:right">Qty</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

/** Show the print content fullscreen inside the extension popup. */
function showPrintPreview() {
  if (!el.prunePrintRoot || !_matches.length) return;

  const content = buildPrunePrintHtml();

  el.prunePrintRoot.innerHTML = `
    <div class="prune-preview-toolbar no-print">
      <button type="button" id="prune-preview-back" class="btn-sm">← Back to POS</button>
      <span style="flex:1;font-size:11px;color:#94a3b8;text-align:center">Print Preview — Prune Inventory</span>
      <button type="button" id="prune-preview-print" class="btn-primary btn-sm">🖨 Print</button>
    </div>
    <div class="prune-preview-body">
      ${content}
    </div>`;

  // Wire toolbar buttons via delegation (content is freshly created)
  el.prunePrintRoot.addEventListener("click", function _handler(e) {
    if (e.target.id === "prune-preview-back") {
      document.body.classList.remove("prune-preview-active");
      el.prunePrintRoot.innerHTML = "";
      el.prunePrintRoot.removeEventListener("click", _handler);
      openPruneModal();
    }
    if (e.target.id === "prune-preview-print") {
      // Images should be loaded by now; call print directly
      window.print();
    }
  });

  // Switch to preview mode: hides header/main/modal, shows print root
  document.body.classList.add("prune-preview-active");
  closePruneModal();
}

function renderGameSelect() {
  if (!el.pruneGameSelect) return;
  const lines = discoverProductLines();
  const opts  = [`<option value="">All Games</option>`,
    ...lines.map(pl => `<option value="${esc(pl)}"${pl === _productLine ? " selected" : ""}>${esc(pl)}</option>`),
  ];
  el.pruneGameSelect.innerHTML = opts.join("");
}

function renderBody() {
  if (!el.pruneContent || !el.pruneSummary || !el.pruneRemoveBtn) return;

  _matches  = buildMatchList();
  _confirmed = false;

  el.pruneContent.innerHTML = renderTable(_matches);
  el.pruneSummary.textContent = summaryLine(_matches);

  const hasMatches = _matches.length > 0;
  el.pruneRemoveBtn.disabled   = !hasMatches || _submitting;
  el.pruneRemoveBtn.textContent = `Remove ${_matches.length.toLocaleString()} SKU${_matches.length !== 1 ? "s" : ""} from inventory`;
  el.pruneRemoveBtn.classList.remove("prune-remove-btn--confirm");
  if (el.pruneExportBtn)  el.pruneExportBtn.disabled  = !hasMatches;
  if (el.prunePrintBtn)   el.prunePrintBtn.disabled   = !hasMatches;
  if (el.pruneStatus) el.pruneStatus.textContent = "";
}

// ── Remove pipeline ───────────────────────────────────────────────────────────

async function runPrune() {
  if (_submitting || !_matches.length) return;

  // Two-click confirm: first click arms the button; second executes.
  if (!_confirmed) {
    _confirmed = true;
    el.pruneRemoveBtn.textContent = `⚠ Confirm — remove ${_matches.length.toLocaleString()} SKU${_matches.length !== 1 ? "s" : ""}?`;
    el.pruneRemoveBtn.classList.add("prune-remove-btn--confirm");
    if (el.pruneStatus) el.pruneStatus.textContent = "Click again to confirm. This cannot be undone.";
    return;
  }

  _submitting = true;
  _confirmed  = false;
  el.pruneRemoveBtn.disabled = true;
  el.closePruneBtn.disabled  = true;
  el.pruneRemoveBtn.classList.remove("prune-remove-btn--confirm");

  const setStatus = msg => { if (el.pruneStatus) el.pruneStatus.textContent = msg; };
  setStatus("Building removal CSV…");

  const adjustments = _matches.map(e => ({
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

    const count = _matches.length;
    _matches = [];
    el.pruneContent.innerHTML = `<p class="prune-empty" style="color:var(--ok)">${iconSvg("check","ui-icon ui-icon--sm")} ${count.toLocaleString()} SKU${count !== 1 ? "s" : ""} removed from inventory.</p>`;
    el.pruneSummary.textContent = "";
    el.pruneRemoveBtn.disabled  = true;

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
    el.pruneRemoveBtn.disabled  = false;
    el.pruneRemoveBtn.textContent = `Remove ${_matches.length.toLocaleString()} SKUs from inventory`;
    if (err.message === "SessionExpired") markSessionExpired();
  } finally {
    _submitting = false;
    el.closePruneBtn.disabled = false;
  }
}

// ── Open / close ──────────────────────────────────────────────────────────────

export function openPruneModal() {
  if (!el.pruneModal) return;

  // Sync UI controls to current state
  if (el.pruneThresholdInput) el.pruneThresholdInput.value = _threshold.toFixed(2);
  if (el.pruneNoPriceChk)     el.pruneNoPriceChk.checked   = _includeNoPrice;

  _submitting = false;
  _confirmed  = false;

  renderGameSelect();
  renderBody();

  el.pruneModal.classList.add("open");
  el.pruneModal.removeAttribute("hidden");
  _trapCleanup = trapFocus(el.pruneModal);
  el.pruneThresholdInput?.focus();
}

export function closePruneModal() {
  if (!el.pruneModal) return;
  el.pruneModal.classList.remove("open");
  el.pruneModal.setAttribute("hidden", "");
  _trapCleanup?.();
  _trapCleanup = null;
}

// ── Event wiring ──────────────────────────────────────────────────────────────

export function initPruneUI() {
  if (!el.pruneModal) return;

  el.pruneModal.setAttribute("hidden", "");

  // Close buttons (header + footer) + backdrop click
  el.closePruneBtn?.addEventListener("click", closePruneModal);

  // Game / product-line filter
  el.pruneGameSelect?.addEventListener("change", () => {
    _productLine = el.pruneGameSelect.value;
    renderBody();
  });
  el.pruneModal.addEventListener("click", e => {
    if (e.target === el.pruneModal) closePruneModal();
  });

  // Keyboard: Escape closes
  el.pruneModal.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.stopPropagation(); closePruneModal(); }
  });

  // Threshold input — re-filter on change
  el.pruneThresholdInput?.addEventListener("change", () => {
    const v = parseFloat(el.pruneThresholdInput.value);
    if (!isNaN(v) && v >= 0) { _threshold = Math.round(v * 100) / 100; }
    el.pruneThresholdInput.value = _threshold.toFixed(2);
    renderBody();
  });

  // Quick-preset buttons
  el.prunePresetsBar?.addEventListener("click", e => {
    const preset = e.target.closest("[data-prune-preset]");
    if (!preset) return;
    _threshold = parseFloat(preset.dataset.prunePreset);
    if (el.pruneThresholdInput) el.pruneThresholdInput.value = _threshold.toFixed(2);
    renderBody();
  });

  // Include-no-price checkbox
  el.pruneNoPriceChk?.addEventListener("change", () => {
    _includeNoPrice = Boolean(el.pruneNoPriceChk.checked);
    renderBody();
  });

  // Print button → show full-screen preview
  el.prunePrintBtn?.addEventListener("click", () => showPrintPreview());

  // Remove button
  el.pruneRemoveBtn?.addEventListener("click", () => runPrune());

  // CSV export
  el.pruneExportBtn?.addEventListener("click", () => {
    if (!_matches.length) return;
    const csv  = buildCsv(_matches);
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
