/**
 * repriceModal.js — Inventory Repricing preview, CSV export, and live apply modal.
 *
 * Downloads the live Seller Portal Pricing CSV, runs the exact repricing rules
 * from src/api/repriceEngine.js using the user's persisted Repricing settings,
 * displays valuation KPIs + searchable price-change diff table, and lets staff
 * either download `repriced_inventory.csv` or apply all price updates live to
 * TCGplayer via Pricing Hub (AddToQuantity = 0, MyPrice = newPrice).
 */

import { downloadLiveExportCSV, runRepriceUploadPipeline } from "../api/pricingApi.js";
import { runRepriceAnalysis, listInStockRows, calculatePricingAndMetrics } from "../api/repriceEngine.js";
import { fetchSalesVelocityForProducts } from "../api/salesHistoryApi.js";
import { loadProductIdCache, getCachedProduct } from "../api/httpHelpers.js";
import {
  app, el, hooks,
  renderProductLineBadge, renderConditionBadge,
  markSessionExpired, trapFocus, fmt, esc,
} from "./posState.js";
import { showConfirmModal } from "./checkout.js";

let _trapCleanup   = null;
let _lastResult    = null;
let _lastCsv       = null;
let _isRunning     = false;
let _isApplying    = false;
let _refreshTimer  = null;

function getRepriceSettings() {
  const c = app.settingsCfg || {};
  return {
    cost:          Number(c.posRepriceCost ?? 0.55),
    profit:        Number(c.posRepriceProfit ?? 0.40),
    shipping:      Number(c.posRepriceShipping ?? 0.82),
    buyerShipping: Number(c.posRepriceBuyerShipping ?? 1.22),
    category:      String(c.posRepriceCategory ?? "").trim(),
    minPrice:      Number(c.posRepriceMinPrice ?? 0.15),
    maxReduction:  c.posRepriceMaxReduction === "" || c.posRepriceMaxReduction == null
      ? ""
      : Number(c.posRepriceMaxReduction),
  };
}

function renderConfigSummary() {
  if (!el.repriceConfigSummary) return;
  const cfg = getRepriceSettings();
  const chips = [
    `Cost ${(cfg.cost * 100).toFixed(0)}%`,
    `Profit ${(cfg.profit * 100).toFixed(0)}%`,
    `Ship ${fmt(cfg.shipping)} / Buyer ${fmt(cfg.buyerShipping)}`,
    `Min ${fmt(cfg.minPrice)}`,
    `Category: ${cfg.category || "All"}`,
  ];
  if (cfg.maxReduction !== "" && !Number.isNaN(cfg.maxReduction)) {
    chips.push(`Max Drop ${fmt(cfg.maxReduction)}`);
  }
  el.repriceConfigSummary.innerHTML = chips
    .map(t => `<span class="reprice-cfg-chip">${esc(t)}</span>`)
    .join("");
}

function renderKpis(res) {
  if (!el.repriceKpis) return;
  if (!res) {
    el.repriceKpis.style.display = "none";
    el.repriceKpis.innerHTML = "";
    return;
  }
  const upCount   = res.changes.filter(c => c.diff > 0).length;
  const downCount = res.changes.filter(c => c.diff < 0).length;
  const valDelta  = res.totalAdjustedValue - res.totalOldValue;
  const deltaSign = valDelta >= 0 ? "+" : "−";
  const deltaCls  = valDelta >= 0 ? "color:var(--green)" : "color:var(--red)";

  el.repriceKpis.style.display = "";
  el.repriceKpis.innerHTML = `
    <div class="reprice-kpi">
      <div class="reprice-kpi-label">In-Stock Evaluated</div>
      <div class="reprice-kpi-val">${res.processedCount.toLocaleString()}</div>
      <div class="reprice-kpi-sub">${res.skippedCount.toLocaleString()} zero-qty skipped</div>
    </div>
    <div class="reprice-kpi">
      <div class="reprice-kpi-label">Total Market Value</div>
      <div class="reprice-kpi-val">${fmt(res.totalMarketValue)}</div>
      <div class="reprice-kpi-sub">Current listed: ${fmt(res.totalOldValue)}</div>
    </div>
    <div class="reprice-kpi">
      <div class="reprice-kpi-label">Repriced Value</div>
      <div class="reprice-kpi-val">${fmt(res.totalAdjustedValue)}</div>
      <div class="reprice-kpi-sub" style="${deltaCls}">${deltaSign}${fmt(Math.abs(valDelta))} vs current</div>
    </div>
    <div class="reprice-kpi">
      <div class="reprice-kpi-label">Price Changes</div>
      <div class="reprice-kpi-val">${res.changes.length.toLocaleString()}</div>
      <div class="reprice-kpi-sub"><span style="color:var(--green)">↑ ${upCount}</span> · <span style="color:var(--red)">↓ ${downCount}</span></div>
    </div>`;
}

function renderChangesTable() {
  if (!el.repriceTableWrap) return;
  if (!_lastResult) {
    el.repriceTableWrap.innerHTML =
      `<div class="history-empty">Click <strong>Run Reprice Preview</strong> to fetch live inventory and calculate price changes.</div>`;
    return;
  }

  const q = (el.repriceFilterInput?.value || "").trim().toLowerCase();
  const filtered = q
    ? _lastResult.changes.filter(c =>
        c.name.toLowerCase().includes(q) ||
        c.setName.toLowerCase().includes(q) ||
        c.number.toLowerCase().includes(q) ||
        c.productLine.toLowerCase().includes(q) ||
        String(c.sku).includes(q)
      )
    : _lastResult.changes;

  if (!filtered.length) {
    el.repriceTableWrap.innerHTML = _lastResult.changes.length === 0
      ? `<div class="history-empty" style="color:var(--green)">✓ No price changes needed — your inventory already matches your rules.</div>`
      : `<div class="history-empty">No price changes match "${esc(q)}".</div>`;
    return;
  }

  const MAX_ROWS = 200;
  const shown = filtered.slice(0, MAX_ROWS);
  const truncNote = filtered.length > MAX_ROWS
    ? `<div style="font-size:11px;color:var(--muted);margin-bottom:6px">Showing top ${MAX_ROWS} of ${filtered.length.toLocaleString()} price changes (sorted by largest $ change). All ${_lastResult.changes.length.toLocaleString()} changes are included on Download / Apply.</div>`
    : "";

  el.repriceTableWrap.innerHTML = `
    ${truncNote}
    <table class="pc-table">
      <thead>
        <tr>
          <th>Card</th>
          <th>Cond</th>
          <th style="text-align:right">Qty</th>
          <th style="text-align:right">Market</th>
          <th style="text-align:right">Old</th>
          <th style="text-align:right">New</th>
          <th style="text-align:right">Diff</th>
          <th style="text-align:right">Est. Profit</th>
        </tr>
      </thead>
      <tbody>
        ${shown.map(c => {
          const diffSign  = c.diff > 0 ? "+" : "−";
          const diffColor = c.diff > 0 ? "var(--green)" : "var(--red)";
          const profColor = c.profitDollars >= 0 ? "var(--green)" : "var(--red)";
          return `
            <tr>
              <td>
                <div style="display:flex;align-items:center;gap:5px">
                  ${renderProductLineBadge({ productLine: c.productLine })}
                  <strong>${esc(c.name)}</strong>
                </div>
                <div style="font-size:11px;color:var(--muted)">${esc(c.setName)}${c.number ? ` #${esc(c.number)}` : ""} · SKU ${c.sku}</div>
              </td>
              <td>${renderConditionBadge(c.condition.split(" ")[0])} <span style="font-size:11px;color:var(--muted)">${esc(c.condition)}</span></td>
              <td style="text-align:right">${c.qty}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;color:var(--muted)">${fmt(c.marketPrice)}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums">${fmt(c.oldPrice)}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700">${fmt(c.newPrice)}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700;color:${diffColor}">${diffSign}${fmt(Math.abs(c.diff))}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;color:${profColor}" title="Profit after TCGplayer fees & cost">
                ${c.profitDollars >= 0 ? "" : "−"}${fmt(Math.abs(c.profitDollars))} <small>(${(c.finalProfitPct * 100).toFixed(0)}%)</small>
              </td>
            </tr>`;
        }).join("")}
      </tbody>
    </table>`;
}

function updateActionButtons() {
  const hasChanges = Boolean(_lastResult?.changes?.length);
  const busy       = _isRunning || _isApplying;
  if (el.repriceRunBtn) el.repriceRunBtn.disabled = busy;
  if (el.repriceDownloadBtn) el.repriceDownloadBtn.disabled = busy || !_lastResult?.repricedCsv;
  if (el.repriceVelocityBtn) el.repriceVelocityBtn.disabled = busy || !_lastCsv;
  if (el.repriceApplyBtn) {
    el.repriceApplyBtn.disabled = busy || !hasChanges;
    el.repriceApplyBtn.textContent = hasChanges
      ? `Apply ${_lastResult.changes.length.toLocaleString()} Price Changes to Live`
      : "Apply Price Changes to Live";
  }
  if (el.closeRepriceBtn) el.closeRepriceBtn.disabled = _isApplying;
}

async function runPreview() {
  if (_isRunning || _isApplying) return;
  if (!app.sessionOk) {
    el.repriceError.textContent = "Seller Portal session expired — sign in first.";
    el.repriceError.classList.add("visible");
    markSessionExpired();
    return;
  }

  _isRunning = true;
  el.repriceError.classList.remove("visible");
  el.repriceStatus.textContent = "Downloading live TCGplayer inventory CSV…";
  updateActionButtons();

  try {
    const csv = await downloadLiveExportCSV();
    _lastCsv = csv;
    el.repriceStatus.textContent = "Calculating target prices and profit metrics…";
    const cfg = getRepriceSettings();
    _lastResult = runRepriceAnalysis(csv, cfg);

    renderConfigSummary();
    renderKpis(_lastResult);
    renderChangesTable();

    el.repriceStatus.textContent =
      `Evaluated ${_lastResult.processedCount.toLocaleString()} in-stock SKUs — ` +
      `${_lastResult.changes.length.toLocaleString()} price change${_lastResult.changes.length === 1 ? "" : "s"} found.`;
  } catch (err) {
    el.repriceError.textContent = `Reprice preview failed: ${err.message}`;
    el.repriceError.classList.add("visible");
    el.repriceStatus.textContent = "Preview failed.";
    if (err.message === "SessionExpired") markSessionExpired();
  } finally {
    _isRunning = false;
    updateActionButtons();
  }
}

function downloadTextFile(text, filename) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement("a");
  a.href     = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const VELOCITY_MIN_MARKET = 1.00;

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/**
 * Read-only analysis: fetches 90-day market-wide sales for every in-stock single
 * (Market >= $1.00, excluding sealed), joins by SKU, and downloads a CSV.
 * Never modifies prices.
 */
async function runVelocityAnalysis() {
  if (_isRunning || _isApplying || !_lastCsv) return;
  _isRunning = true;
  updateActionButtons();
  el.repriceError.classList.remove("visible");

  try {
    const cfg  = getRepriceSettings();
    const maxRed = cfg.maxReduction === "" || Number.isNaN(Number(cfg.maxReduction)) ? Infinity : Number(cfg.maxReduction);
    const rows = listInStockRows(_lastCsv).filter(r =>
      r.marketPrice >= VELOCITY_MIN_MARKET && r.condition.toLowerCase() !== "unopened"
    );

    await loadProductIdCache();
    const unresolved = [];
    for (const r of rows) {
      const inv = app.inventory?.get(String(r.sku));
      r.productId = Number(inv?.tcgplayerId)
        || Number(getCachedProduct(r.productLine, r.setName, r.name, r.number)?.productId)
        || 0;
      if (!r.productId) unresolved.push(r);
    }

    const pids = rows.filter(r => r.productId).map(r => r.productId);
    el.repriceStatus.textContent = `Fetching sales history for ${new Set(pids).size.toLocaleString()} products…`;

    const { bySku, failed, total } = await fetchSalesVelocityForProducts(pids, {
      onProgress: p => {
        el.repriceStatus.textContent =
          `Fetching 90-day sales history… ${p.done.toLocaleString()} / ${p.total.toLocaleString()} products` +
          (p.failed ? ` (${p.failed} failed)` : "");
      },
    });

    const header = [
      "TCGplayer Id", "Product Id", "Product Line", "Set Name", "Product Name", "Number", "Condition",
      "Qty", "Market", "Low With Shipping", "Current Listed", "Current Logic Price",
      "Sold 30d", "Txn 30d", "Sold 90d", "Txn 90d", "Days Since Last Sale", "Avg Sale With Ship 90d",
      "History Found",
    ];
    const out = [header.join(",")];
    const dist = { hot: 0, normal: 0, slow: 0, dead: 0, missing: 0 };
    for (const r of rows) {
      const cur = calculatePricingAndMetrics({
        marketPrice: r.marketPrice, lowPriceWithShipping: r.lowWithShip,
        costPct: cfg.cost, outOfPocketShipping: cfg.shipping, buyerShipping: cfg.buyerShipping,
        targetProfitPct: cfg.profit, minPrice: cfg.minPrice, maxDollarReduction: maxRed,
      });
      const s = bySku.get(String(r.sku));
      if (!s) dist.missing++;
      else if (s.sold90 >= 15) dist.hot++;
      else if (s.sold90 >= 5) dist.normal++;
      else if (s.sold90 >= 1) dist.slow++;
      else dist.dead++;
      out.push([
        r.sku, r.productId || "", r.productLine, r.setName, r.name, r.number, r.condition,
        r.qty, r.marketPrice.toFixed(2), r.lowWithShip.toFixed(2), r.oldPrice.toFixed(2),
        cur.listingPrice.toFixed(2),
        s?.sold30 ?? "", s?.txn30 ?? "", s?.sold90 ?? "", s?.txn90 ?? "",
        s?.daysSinceLastSale ?? "", s?.avgSaleWithShip90 ?? "",
        s ? "Y" : "N",
      ].map(csvCell).join(","));
    }

    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(out.join("\n") + "\n", `sales_velocity_analysis_${stamp}.csv`);

    el.repriceStatus.textContent =
      `✓ Sales velocity for ${rows.length.toLocaleString()} SKUs (${total.toLocaleString()} products` +
      `${failed ? `, ${failed} failed` : ""}${unresolved.length ? `, ${unresolved.length} SKUs without a product ID` : ""}). ` +
      `90-day sales — 15+: ${dist.hot} · 5–14: ${dist.normal} · 1–4: ${dist.slow} · 0: ${dist.dead}` +
      `${dist.missing ? ` · no data: ${dist.missing}` : ""}. CSV downloaded.`;
  } catch (err) {
    el.repriceError.textContent = `Sales velocity analysis failed: ${err.message}`;
    el.repriceError.classList.add("visible");
    el.repriceStatus.textContent = "Sales velocity analysis failed.";
  } finally {
    _isRunning = false;
    updateActionButtons();
  }
}

function downloadRepricedCsv() {
  if (!_lastResult?.repricedCsv) return;
  downloadTextFile(_lastResult.repricedCsv, "repriced_inventory.csv");
}

async function applyRepriceLive() {
  if (_isRunning || _isApplying || !_lastResult?.changes?.length) return;
  if (!app.sessionOk) {
    el.repriceError.textContent = "Seller Portal session expired — sign in first.";
    el.repriceError.classList.add("visible");
    markSessionExpired();
    return;
  }

  const count    = _lastResult.changes.length;
  const upCount  = _lastResult.changes.filter(c => c.diff > 0).length;
  const dnCount  = _lastResult.changes.filter(c => c.diff < 0).length;
  const delta    = _lastResult.totalAdjustedValue - _lastResult.totalOldValue;
  const deltaStr = `${delta >= 0 ? "+" : "−"}${fmt(Math.abs(delta))}`;

  const ok = await showConfirmModal(
    `Apply <strong>${count.toLocaleString()}</strong> price change${count === 1 ? "" : "s"} to your live TCGplayer inventory?<br><br>` +
    `• Raises: <strong style="color:var(--green)">${upCount.toLocaleString()}</strong> · Drops: <strong style="color:var(--red)">${dnCount.toLocaleString()}</strong><br>` +
    `• Net inventory value change: <strong>${deltaStr}</strong><br><br>` +
    `<small style="color:var(--muted)">Quantities are NOT modified (Add to Quantity = 0).</small>`,
    { title: "Confirm Live Reprice", proceedLabel: `Apply ${count.toLocaleString()} Prices` }
  );
  if (!ok) return;

  _isApplying = true;
  el.repriceError.classList.remove("visible");
  el.repriceStatus.textContent = "Initializing TCGplayer Pricing Hub upload…";
  updateActionButtons();

  try {
    const res = await runRepriceUploadPipeline(_lastResult.changes, p => {
      if (p.phase === "init")       el.repriceStatus.textContent = "Initializing staged pricing upload…";
      if (p.phase === "uploading")  el.repriceStatus.textContent = `Uploading price updates (${p.uploaded.toLocaleString()} / ${p.total.toLocaleString()})…`;
      if (p.phase === "finalizing") el.repriceStatus.textContent = `Finalizing ${p.total.toLocaleString()} staged price updates…`;
      if (p.phase === "moving")     el.repriceStatus.textContent = "Moving staged prices to Live listings…";
    });

    // Update local in-memory prices optimistically
    for (const ch of _lastResult.changes) {
      const entry = app.inventory.get(String(ch.sku));
      if (entry) entry.price = ch.newPrice;
    }
    app.priceCache.clear();
    hooks.renderCart();
    hooks.rerenderSearchTray?.();

    if (res.moveToLiveFailed) {
      el.repriceStatus.textContent =
        `⚠ ${res.updatedCount.toLocaleString()} prices staged in TCGplayer, but Move to Live did not confirm. Open Pricing Manager and click Move to Live.`;
    } else {
      el.repriceStatus.textContent =
        `✓ Applied ${res.updatedCount.toLocaleString()} price updates to live TCGplayer listings.`;
    }

    if (!window.__POS_TEST_MODE) {
      if (_refreshTimer) clearTimeout(_refreshTimer);
      _refreshTimer = setTimeout(() => {
        _refreshTimer = null;
        hooks.loadInventory()?.catch?.(() => {});
      }, 6000);
    }
  } catch (err) {
    el.repriceError.textContent = `Live upload failed: ${err.message}`;
    el.repriceError.classList.add("visible");
    el.repriceStatus.textContent = "Reprice upload failed.";
    if (err.message === "SessionExpired") markSessionExpired();
  } finally {
    _isApplying = false;
    updateActionButtons();
  }
}

export function openRepriceModal({ autoRun = false } = {}) {
  if (!el.repriceModal) return;
  renderConfigSummary();
  renderKpis(_lastResult);
  renderChangesTable();
  el.repriceError?.classList.remove("visible");
  updateActionButtons();

  el.repriceModal.classList.add("open");
  _trapCleanup = trapFocus(el.repriceModal);

  if (autoRun) runPreview();
}

export function closeRepriceModal() {
  if (!el.repriceModal || _isApplying) return;
  el.repriceModal.classList.remove("open");
  if (_trapCleanup) { _trapCleanup(); _trapCleanup = null; }
}

export function initRepriceUI() {
  hooks.openRepriceModal = openRepriceModal;

  el.repriceBtn?.addEventListener("click", () => openRepriceModal({ autoRun: false }));
  el.closeRepriceBtn?.addEventListener("click", closeRepriceModal);
  el.repriceModal?.addEventListener("click", e => {
    if (e.target === el.repriceModal && !_isApplying) closeRepriceModal();
  });

  el.repriceEditSettingsBtn?.addEventListener("click", () => {
    closeRepriceModal();
    hooks.openSettingsTab?.("repricing");
  });

  el.repriceRunBtn?.addEventListener("click", runPreview);
  el.repriceFilterInput?.addEventListener("input", renderChangesTable);
  el.repriceDownloadBtn?.addEventListener("click", downloadRepricedCsv);
  el.repriceVelocityBtn?.addEventListener("click", runVelocityAnalysis);
  el.repriceApplyBtn?.addEventListener("click", applyRepriceLive);
}
