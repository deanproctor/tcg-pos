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
  renderProductLineBadge, renderConditionBadge,
  markSessionExpired, trapFocus, fmt, esc, iconSvg,
} from "./posState.js";
import { applyOptimisticStockAdjustment } from "./pricing.js";

// ── Module state ──────────────────────────────────────────────────────────────
let _threshold      = 1.00;   // market price ceiling (inclusive)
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

function renderTable(list) {
  if (!list.length) {
    return `<p class="prune-empty">No cards below the threshold${_includeNoPrice ? "" : " (cards with no market price are excluded)"}.</p>`;
  }

  const MAX_ROWS = 300;
  const rows = list.slice(0, MAX_ROWS).map(e => {
    const mktCell = e.marketPrice
      ? `<span style="color:var(--warn)">${fmt(e.marketPrice)}</span>`
      : `<span style="color:var(--muted)">—</span>`;
    return `
      <tr>
        <td>${renderProductLineBadge(e)}</td>
        <td><strong>${esc(e.cardName)}</strong><br><span style="font-size:11px;color:var(--muted)">${esc(e.setName || "")}${e.number ? ` #${esc(e.number)}` : ""}</span></td>
        <td>${renderConditionBadge(e.condition)}</td>
        <td style="white-space:nowrap">${esc(e.foilType || "Normal")}</td>
        <td style="text-align:right">${e.qty}</td>
        <td style="text-align:right">${fmt(e.price)}</td>
        <td style="text-align:right">${mktCell}</td>
      </tr>`;
  }).join("");

  const overflow = list.length > MAX_ROWS
    ? `<tr><td colspan="7" style="text-align:center;color:var(--muted);font-size:12px;padding:8px 0">… and ${(list.length - MAX_ROWS).toLocaleString()} more (all will be removed)</td></tr>`
    : "";

  return `
    <table class="prune-table" style="width:100%;border-collapse:collapse">
      <thead>
        <tr>
          <th></th>
          <th>Card</th>
          <th>Cond</th>
          <th>Printing</th>
          <th style="text-align:right">Qty</th>
          <th style="text-align:right">Listed</th>
          <th style="text-align:right">Market</th>
        </tr>
      </thead>
      <tbody>${rows}${overflow}</tbody>
    </table>`;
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
  if (el.pruneExportBtn) el.pruneExportBtn.disabled = !hasMatches;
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
  el.pruneCloseBtn.disabled  = true;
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
    el.pruneCloseBtn.disabled = false;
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
  el.pruneCloseBtn?.addEventListener("click", closePruneModal);
  el.pruneCloseBtnFooter?.addEventListener("click", closePruneModal);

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
