/**
 * repriceModal.js — Inventory Repricing preview, CSV export, and live apply modal.
 *
 * Downloads the live Seller Portal Pricing CSV, runs the exact repricing rules
 * from src/api/repriceEngine.js using the user's persisted Repricing settings,
 * displays valuation KPIs + searchable price-change diff table, and lets staff
 * either download `repriced_inventory.csv` or apply all price updates live to
 * TCGplayer via Pricing Hub (AddToQuantity = 0, MyPrice = newPrice).
 */

import { downloadLiveExportCSV, splitConditionPrinting, runRepriceUploadPipeline } from "../api/pricingApi.js";
import { runRepriceAnalysis, listInStockRows, getHotTxnThreshold } from "../api/repriceEngine.js";
import { fetchSalesVelocityForSkus, getCachedSalesVelocityMap } from "../api/salesHistoryApi.js";
import {
  identifyTopListingCandidates, identifyDropVerificationCandidates,
  fetchLiveCompetitorLows, clearLiveListingsCache,
} from "../api/liveListingsApi.js";
import { loadProductIdCache, getCachedProduct, toTcgVariant } from "../api/httpHelpers.js";
import { fetchSub5FreeShipCartStats } from "./sheetsAnalytics.js";
import {
  app, el, hooks, SETTINGS_DEFAULTS, PRODUCT_LINE_CONFIGS,
  renderProductLineBadge, renderConditionBadge, getRowProductLineId,
  markSessionExpired, trapFocus, fmt, esc, iconSvg,
} from "./posState.js";

let _trapCleanup      = null;
let _applyTrapCleanup = null;
let _lastResult       = null;
let _lastCsv          = null;
let _lastCartStats    = null;
let _isRunning        = false;
let _isApplying       = false;
let _applyDone        = false;
let _refreshTimer     = null;
let _velocityAbort    = null;

function getRepriceSettings() {
  const c = app.settingsCfg || {};
  return {
    skipSealed:           c.posRepriceSkipSealed ?? SETTINGS_DEFAULTS.posRepriceSkipSealed,
    cost:                 Number(c.posRepriceCost ?? SETTINGS_DEFAULTS.posRepriceCost),
    profit:               Number(c.posRepriceProfit ?? SETTINGS_DEFAULTS.posRepriceProfit),
    shipping:             Number(c.posRepriceShipping ?? SETTINGS_DEFAULTS.posRepriceShipping),
    buyerShipping:        Number(c.posRepriceBuyerShipping ?? SETTINGS_DEFAULTS.posRepriceBuyerShipping),
    category:             String(c.posRepriceCategory ?? SETTINGS_DEFAULTS.posRepriceCategory).trim(),
    minPrice:             Number(c.posRepriceMinPrice ?? SETTINGS_DEFAULTS.posRepriceMinPrice),
    hotCutoff:            Number(c.posRepriceHotCutoff ?? SETTINGS_DEFAULTS.posRepriceHotCutoff),
    deadProfit:           Number(c.posRepriceDeadProfit ?? SETTINGS_DEFAULTS.posRepriceDeadProfit),
    maxDropPct:           Number(c.posRepriceMaxDropPct ?? SETTINGS_DEFAULTS.posRepriceMaxDropPct),
    trackedThreshold:     Number(c.posRepriceTrackedThreshold ?? SETTINGS_DEFAULTS.posRepriceTrackedThreshold),
    trackedShipping:      Number(c.posRepriceTrackedShipping ?? SETTINGS_DEFAULTS.posRepriceTrackedShipping),
    sub5CartAvg:          Number(c.posRepriceSub5CartAvg ?? SETTINGS_DEFAULTS.posRepriceSub5CartAvg),
    liveCheckTopListings: c.posRepriceLiveCheck ?? SETTINGS_DEFAULTS.posRepriceLiveCheck,
    liveCheckMinMarket:   Number(c.posRepriceLiveCheckMinMarket ?? SETTINGS_DEFAULTS.posRepriceLiveCheckMinMarket),
  };
}

function renderConfigSummary() {
  if (!el.repriceConfigSummary) return;
  const cfg = getRepriceSettings();
  const cartAvg = _lastCartStats?.avgCart ?? cfg.sub5CartAvg;
  let cartSrc = "default";
  if (_lastCartStats?.avgCart != null) {
    cartSrc = _lastCartStats.mode === "all_orders"
      ? `Sheets hist n=${_lastCartStats.sampleSize}`
      : `Sheets n=${_lastCartStats.sampleSize}`;
  }
  const chips = [
    "ROI Velocity-Tiered",
    `Buy ${(cfg.cost * 100).toFixed(0)}% · Floors ${(cfg.deadProfit * 100).toFixed(0)}% / ${(cfg.profit * 100).toFixed(0)}% ROI`,
    cfg.buyerShipping <= 0 ? "Free Ship $5+ ($0 sort)" : `Buyer Ship ${fmt(cfg.buyerShipping)}`,
    `<$5 Cart Avg ${fmt(cartAvg)} (${cartSrc})`,
    `OOP ${fmt(cfg.shipping)} / ${fmt(cfg.trackedThreshold)}+ ${fmt(cfg.trackedShipping)}`,
    cfg.skipSealed ? "Skip Sealed" : "Incl Sealed",
    `Min ${fmt(cfg.minPrice)}`,
  ];
  if (cfg.liveCheckTopListings) {
    chips.push(cfg.liveCheckMinMarket > 0 ? `Live #2 (≥${fmt(cfg.liveCheckMinMarket)})` : "Live #2 (all)");
  }
  if (cfg.maxDropPct > 0) chips.push(`Max Drop ${cfg.maxDropPct}%`);
  if (cfg.category) chips.push(`Category: ${cfg.category}`);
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
      <div class="reprice-kpi-sub">${res.skippedCount.toLocaleString()} zero-qty${res.sealedSkippedCount ? ` · ${res.sealedSkippedCount} sealed` : ""} skipped</div>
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

const TIER_LABELS = {
  hot:      "Hot 40%",
  standard: "20% Floor",
  dead:     "Dead 20%",
};

function renderTierBadge(c) {
  const parts = [];
  if (c.tier && TIER_LABELS[c.tier]) parts.push(TIER_LABELS[c.tier]);
  if (c.liveRecoveredUp) parts.push("Live ↑");
  if (c.guardrailed) parts.push("Guard");

  const minMkt     = Number(app.settingsCfg?.posAlertMinMarket ?? SETTINGS_DEFAULTS.posAlertMinMarket);
  const spikePct   = Number(app.settingsCfg?.posAlertSpikePct ?? SETTINGS_DEFAULTS.posAlertSpikePct);
  const spikeDllrs = Number(app.settingsCfg?.posAlertSpikeDollars ?? SETTINGS_DEFAULTS.posAlertSpikeDollars);
  const buyoutRat  = Number(app.settingsCfg?.posAlertBuyoutRatio ?? SETTINGS_DEFAULTS.posAlertBuyoutRatio);
  const buyerShip  = Number(app.settingsCfg?.posRepriceBuyerShipping ?? SETTINGS_DEFAULTS.posRepriceBuyerShipping);

  const mkt = Number(c.marketPrice) || 0;
  const old = Number(c.oldPrice) || 0;
  const gap = mkt - old;
  const pct = old > 0 ? (gap / old) * 100 : 0;
  const isSpike = mkt >= minMkt && old > 0 && gap >= spikeDllrs && pct >= spikePct;

  const lowWithShip = Number(c.lowWithShip) || 0;
  const hiLow = lowWithShip - buyerShip;
  const loLow = Math.max(0, lowWithShip - Math.max(buyerShip, 1.49));
  const lowNet = lowWithShip > 0
    ? (mkt > 0 && mkt < 5 ? (loLow < 4.995 ? loLow : hiLow) : (hiLow >= 5 ? hiLow : loLow))
    : 0;
  const isBuyout = mkt >= 2 && lowNet >= mkt * buyoutRat && (lowNet - mkt) >= 3 && old < lowNet * 0.90;

  const chips = parts.map(label =>
    `<span class="reprice-cfg-chip" style="padding:1px 5px;font-size:10px">${esc(label)}</span>`
  );
  if (isSpike)  chips.push(`<span class="alert-badge alert-badge--spike" style="padding:1px 5px;font-size:10px">${iconSvg("flame", "ui-icon ui-icon--sm")} Spike</span>`);
  if (isBuyout) chips.push(`<span class="alert-badge alert-badge--buyout" style="padding:1px 5px;font-size:10px">Buyout</span>`);
  return chips.join(" ");
}

function buildTcgplayerCardUrl(c, baseCond, foilType) {
  const pid = resolveRowProductId(c);
  if (pid > 0) {
    const params = new URLSearchParams({ Language: "English" });
    if (baseCond) params.set("Condition", baseCond);
    params.set("page", "1");
    if (foilType) params.set("Printing", toTcgVariant(foilType));
    return `https://www.tcgplayer.com/product/${pid}?${params}`;
  }
  const plId = getRowProductLineId({ productLine: c?.productLine });
  const slug = PRODUCT_LINE_CONFIGS[plId]?.mpProductLineSlug || "all";
  const q    = [c?.name, c?.setName].filter(Boolean).join(" ");
  return `https://www.tcgplayer.com/search/${slug}/product?q=${encodeURIComponent(q)}&view=grid`;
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
          <th style="text-align:right">Low+Ship</th>
          <th style="text-align:right">Last Sold</th>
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
          const { condition: baseCond, foilType } = splitConditionPrinting(c.condition);
          const tcgUrl = buildTcgplayerCardUrl(c, baseCond, foilType);
          const foilHtml = foilType && foilType !== "Normal"
            ? ` <span style="font-size:11px;color:var(--muted)">${esc(foilType)}</span>`
            : "";
          const lowShipHtml = c.liveCompetitorLow > 0
            ? fmt(c.liveCompetitorLow)
            : (c.lowWithShip > 0 ? fmt(c.lowWithShip) : "—");
          const lowShipTitle = c.liveCompetitorLow > 0
            ? `Live lowest competitor${c.liveCompetitorSeller ? ` (${c.liveCompetitorSeller})` : ""}`
            : (c.liveChecked ? "Live check: only seller" : "CSV TCG Low With Shipping");
          const lastSoldHtml = c.lastSalePrice > 0 ? fmt(c.lastSalePrice) : "—";
          const lastSoldTitle = c.lastSalePrice > 0
            ? (c.daysSinceLastSale != null
                ? `Last sold incl. shipping · ${c.daysSinceLastSale === 0 ? "today" : `${c.daysSinceLastSale}d ago`}`
                : "Last sold incl. shipping")
            : "No recent sales data";
          return `
            <tr>
              <td>
                <div style="display:flex;align-items:center;gap:5px">
                  ${renderProductLineBadge({ productLine: c.productLine })}
                  <a class="display-card-link" href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer" title="View on TCGplayer">
                    <strong>${esc(c.name)}</strong> <span class="display-link-arrow" aria-hidden="true">↗</span>
                  </a>
                </div>
                <div style="font-size:11px;color:var(--muted);display:flex;align-items:center;gap:4px;flex-wrap:wrap">
                  <span>${esc(c.setName)}${c.number ? ` #${esc(c.number)}` : ""} · SKU ${c.sku}</span>
                  ${renderTierBadge(c)}
                </div>
              </td>
              <td style="white-space:nowrap">${renderConditionBadge(baseCond)}${foilHtml}</td>
              <td style="text-align:right">${c.qty}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;color:var(--muted)">${fmt(c.marketPrice)}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;color:var(--muted)" title="${esc(lowShipTitle)}">${lowShipHtml}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;color:var(--muted)" title="${esc(lastSoldTitle)}">${lastSoldHtml}</td>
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

function formatVelocityProgress(prefix, p) {
  const parts = [`${p.done.toLocaleString()} / ${p.total.toLocaleString()} fetched`];
  if (p.cached) parts.push(`${p.cached.toLocaleString()} cached`);
  if (p.failed) parts.push(`${p.failed} failed`);
  if (p.rateLimited) parts.push("paused briefly for rate limit…");
  return `${prefix} ${parts.join(" · ")}`;
}

function resolveRowProductId(r) {
  const inv = app.inventory?.get(String(r.sku));
  return Number(inv?.tcgplayerId)
    || Number(getCachedProduct(r.productLine, r.setName, r.name, r.number)?.productId)
    || 0;
}

const VELOCITY_MIN_MARKET = 1.00;

async function resolveSellerKey() {
  let sellerKey = (app.settingsCfg?.posSellerKey || "").trim();
  if (!sellerKey && typeof chrome !== "undefined" && chrome?.runtime?.sendMessage) {
    try {
      const resp = await chrome.runtime.sendMessage({ type: "GET_TCGP_SELLER_KEY" });
      if (resp?.sellerKey) {
        sellerKey = resp.sellerKey.trim();
        app.settingsCfg.posSellerKey = sellerKey;
      }
    } catch { /* ignore */ }
  }
  return sellerKey;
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
    const cfg = getRepriceSettings();
    const inStockRows = listInStockRows(csv);

    el.repriceStatus.textContent = "Reading Online Sales average <$5 cart size from Google Sheets…";
    _lastCartStats = await fetchSub5FreeShipCartStats({ interactive: false }).catch(() => null);
    const effectiveCartAvg = _lastCartStats?.avgCart ?? cfg.sub5CartAvg;

    await loadProductIdCache();
    let velocityBySku = null;
    const targets = inStockRows.filter(r =>
      r.marketPrice >= VELOCITY_MIN_MARKET && r.condition.toLowerCase() !== "unopened"
    );
    if (targets.length) {
      _velocityAbort = new AbortController();
      const resVel = await fetchSalesVelocityForSkus(targets, {
        resolveProductId: resolveRowProductId,
        signal: _velocityAbort.signal,
        onProgress: p => {
          el.repriceStatus.textContent = formatVelocityProgress("Checking 30d sales velocity —", p);
        },
      });
      velocityBySku = resVel.bySku;
    }
    const cachedExtra = await getCachedSalesVelocityMap(inStockRows, { resolveProductId: resolveRowProductId });
    if (cachedExtra.size) {
      if (!velocityBySku) velocityBySku = new Map();
      for (const [k, v] of cachedExtra) {
        if (!velocityBySku.has(k)) velocityBySku.set(k, v);
      }
    }

    el.repriceStatus.textContent = "Calculating target prices and profit metrics…";
    const pass1 = runRepriceAnalysis(csv, {
      ...cfg,
      sub5CartAvg: effectiveCartAvg,
      velocityBySku,
    });

    if (cfg.liveCheckTopListings) {
      const sellerKey = await resolveSellerKey();
      const topCands  = identifyTopListingCandidates(inStockRows, {
        buyerShipping: cfg.buyerShipping,
        minMarket:     cfg.liveCheckMinMarket,
        category:      cfg.category,
      });
      const dropCands = identifyDropVerificationCandidates(inStockRows, pass1.changes, {
        minMarket: cfg.liveCheckMinMarket,
      });
      const mergedMap = new Map();
      for (const r of topCands) mergedMap.set(String(r.sku), r);
      for (const r of dropCands) {
        if (!mergedMap.has(String(r.sku))) mergedMap.set(String(r.sku), r);
      }
      const mergedCandidates = [...mergedMap.values()];

      if (sellerKey && mergedCandidates.length) {
        if (!_velocityAbort) _velocityAbort = new AbortController();
        const liveRes = await fetchLiveCompetitorLows(mergedCandidates, {
          sellerKey,
          resolveProductId: resolveRowProductId,
          bypassCache:      true,
          signal:           _velocityAbort.signal,
          onProgress: p => {
            el.repriceStatus.textContent = formatVelocityProgress("Checking live listings (#1 & large drops) —", p);
          },
        });
        el.repriceStatus.textContent = "Recalculating target prices with live listings…";
        _lastResult = runRepriceAnalysis(csv, {
          ...cfg,
          sub5CartAvg:         effectiveCartAvg,
          velocityBySku,
          liveCompetitorBySku: liveRes.bySku,
        });
      } else {
        _lastResult = pass1;
      }
    } else {
      _lastResult = pass1;
    }

    renderConfigSummary();
    renderKpis(_lastResult);
    renderChangesTable();

    const upLive = _lastResult.changes.filter(c => c.liveRecoveredUp).length;
    const liveNote = upLive ? ` · ${upLive.toLocaleString()} raised via live #2 check` : "";
    el.repriceStatus.textContent =
      `Evaluated ${_lastResult.processedCount.toLocaleString()} in-stock SKUs` +
      `${_lastResult.sealedSkippedCount ? ` (${_lastResult.sealedSkippedCount} sealed skipped)` : ""} — ` +
      `${_lastResult.changes.length.toLocaleString()} price change${_lastResult.changes.length === 1 ? "" : "s"} found${liveNote}.`;
  } catch (err) {
    if (err?.name === "AbortError") {
      el.repriceStatus.textContent = "Preview cancelled (fetched velocity cached).";
    } else {
      el.repriceError.textContent = `Reprice preview failed: ${err.message}`;
      el.repriceError.classList.add("visible");
      el.repriceStatus.textContent = "Preview failed.";
      if (err.message === "SessionExpired") markSessionExpired();
    }
  } finally {
    _velocityAbort = null;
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

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/**
 * Read-only analysis: fetches 30-day market-wide sales via `latestsales` for every
 * in-stock single (Market >= $1.00, excluding sealed), joins by SKU, and downloads a CSV.
 * Never modifies prices.
 */
async function runVelocityAnalysis() {
  if (_isRunning || _isApplying || !_lastCsv) return;
  _isRunning = true;
  updateActionButtons();
  el.repriceError.classList.remove("visible");

  try {
    const cfg  = getRepriceSettings();
    const rows = listInStockRows(_lastCsv).filter(r =>
      r.marketPrice >= VELOCITY_MIN_MARKET && r.condition.toLowerCase() !== "unopened"
    );

    await loadProductIdCache();
    for (const r of rows) r.productId = resolveRowProductId(r);

    el.repriceStatus.textContent = `Fetching 30d sales via latestsales…`;
    _velocityAbort = new AbortController();
    const { bySku, failed, total, cached, unresolvedCount } = await fetchSalesVelocityForSkus(rows, {
      resolveProductId: r => r.productId,
      signal: _velocityAbort.signal,
      onProgress: p => {
        el.repriceStatus.textContent = formatVelocityProgress("Fetching 30-day sales —", p);
      },
    });

    const analysis = runRepriceAnalysis(_lastCsv, {
      ...cfg,
      sub5CartAvg:   _lastCartStats?.avgCart ?? cfg.sub5CartAvg,
      velocityBySku: bySku,
    });
    const changeBySku = new Map(analysis.changes.map(c => [c.sku, c]));

    const header = [
      "TCGplayer Id", "Product Id", "Product Line", "Set Name", "Product Name", "Number", "Condition",
      "Qty", "Market", "Low With Shipping", "Current Listed", "Target Price",
      "Sold 30d", "Txn 30d", "Days Since Last Sale", "History Found",
    ];
    const out = [header.join(",")];
    const dist = { hot: 0, standard: 0, dead: 0, missing: 0 };
    for (const r of rows) {
      const s = bySku.get(String(r.sku));
      const ch = changeBySku.get(r.sku);
      const vel = s ? (s.txn30 ?? s.sold30 ?? 0) : null;
      if (vel == null) dist.missing++;
      else if (vel >= getHotTxnThreshold(r.marketPrice, cfg.hotCutoff)) dist.hot++;
      else if (vel >= 1) dist.standard++;
      else dist.dead++;
      out.push([
        r.sku, r.productId || "", r.productLine, r.setName, r.name, r.number, r.condition,
        r.qty, r.marketPrice.toFixed(2), r.lowWithShip.toFixed(2), r.oldPrice.toFixed(2),
        ch ? ch.newPrice.toFixed(2) : r.oldPrice.toFixed(2),
        s?.sold30 ?? "", s?.txn30 ?? "", s?.daysSinceLastSale ?? "",
        s ? "Y" : "N",
      ].map(csvCell).join(","));
    }

    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(out.join("\n") + "\n", `sales_velocity_analysis_${stamp}.csv`);

    el.repriceStatus.textContent =
      `✓ Sales velocity for ${rows.length.toLocaleString()} SKUs (${total.toLocaleString()} fetched` +
      `${cached ? `, ${cached.toLocaleString()} cached` : ""}` +
      `${failed ? `, ${failed} failed` : ""}${unresolvedCount ? `, ${unresolvedCount} without productId` : ""}). ` +
      `30d tiers — Hot: ${dist.hot} · Standard: ${dist.standard} · Dead (0): ${dist.dead}` +
      `${dist.missing ? ` · no data: ${dist.missing}` : ""}. CSV downloaded.`;
  } catch (err) {
    if (err?.name === "AbortError") {
      el.repriceStatus.textContent = "Sales velocity fetch cancelled (progress cached).";
    } else {
      el.repriceError.textContent = `Sales velocity analysis failed: ${err.message}`;
      el.repriceError.classList.add("visible");
      el.repriceStatus.textContent = "Sales velocity analysis failed.";
    }
  } finally {
    _velocityAbort = null;
    _isRunning = false;
    updateActionButtons();
  }
}

function downloadRepricedCsv() {
  if (!_lastResult?.repricedCsv) return;
  downloadTextFile(_lastResult.repricedCsv, "repriced_inventory.csv");
}

function setRepriceStep(stepEl, mode, label) {
  if (!stepEl) return;
  stepEl.classList.remove("running", "done", "error");
  if (mode) stepEl.classList.add(mode);
  const statusEl = stepEl.querySelector(".step-status");
  if (statusEl) statusEl.textContent = label;
}

function closeRepricePreviewModal() {
  if (!el.repriceModal) return;
  if (_velocityAbort) _velocityAbort.abort();
  el.repriceModal.classList.remove("open");
  if (_trapCleanup) { _trapCleanup(); _trapCleanup = null; }
}

export function closeRepriceApplyModal() {
  if (!el.repriceApplyModal || _isApplying) return;
  el.repriceApplyModal.classList.remove("open");
  if (_applyTrapCleanup) { _applyTrapCleanup(); _applyTrapCleanup = null; }
}

function openRepriceApplyModal() {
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

  _applyDone = false;
  if (el.repriceApplySummary) {
    el.repriceApplySummary.innerHTML =
      `Apply <strong>${count.toLocaleString()}</strong> price change${count === 1 ? "" : "s"} to your live TCGplayer inventory?<br>` +
      `• Raises: <strong style="color:var(--green)">${upCount.toLocaleString()}</strong> · ` +
      `Drops: <strong style="color:var(--red)">${dnCount.toLocaleString()}</strong> · ` +
      `Net value: <strong>${deltaStr}</strong><br>` +
      `<small style="color:var(--muted)">Quantities are NOT modified (Add to Quantity = 0).</small>`;
  }
  if (el.repriceApplyStatus) {
    el.repriceApplyStatus.textContent = "Review changes and click Apply to execute the live Seller Portal update.";
  }
  el.repriceApplyError?.classList.remove("visible");
  [el.repriceStep1, el.repriceStep2, el.repriceStep3, el.repriceStep4].forEach(s =>
    setRepriceStep(s, "", "Pending")
  );

  if (el.repriceApplyCloseX)    el.repriceApplyCloseX.disabled    = false;
  if (el.repriceApplyCancelBtn) {
    el.repriceApplyCancelBtn.disabled = false;
    el.repriceApplyCancelBtn.style.display = "";
  }
  if (el.repriceApplyConfirmBtn) {
    el.repriceApplyConfirmBtn.disabled    = false;
    el.repriceApplyConfirmBtn.className   = "btn-success";
    el.repriceApplyConfirmBtn.textContent = `Apply ${count.toLocaleString()} Prices`;
  }

  closeRepricePreviewModal();
  el.repriceApplyModal?.classList.add("open");
  _applyTrapCleanup = el.repriceApplyModal ? trapFocus(el.repriceApplyModal) : null;
  el.repriceApplyConfirmBtn?.focus();
}

async function executeApplyPipeline() {
  if (_isApplying || !_lastResult?.changes?.length) return;
  if (_applyDone) {
    closeRepriceApplyModal();
    return;
  }
  if (!app.sessionOk) {
    if (el.repriceApplyError) {
      el.repriceApplyError.textContent = "Seller Portal session expired — sign in first.";
      el.repriceApplyError.classList.add("visible");
    }
    markSessionExpired();
    return;
  }

  _isApplying = true;
  el.repriceError?.classList.remove("visible");
  el.repriceApplyError?.classList.remove("visible");
  if (el.repriceApplyCloseX)     el.repriceApplyCloseX.disabled     = true;
  if (el.repriceApplyCancelBtn)  el.repriceApplyCancelBtn.disabled  = true;
  if (el.repriceApplyConfirmBtn) {
    el.repriceApplyConfirmBtn.disabled    = true;
    el.repriceApplyConfirmBtn.textContent = "Applying…";
  }
  updateActionButtons();

  let activeStepEl = el.repriceStep1;
  setRepriceStep(el.repriceStep1, "running", "Initializing…");

  try {
    const res = await runRepriceUploadPipeline(_lastResult.changes, p => {
      if (p.phase === "init") {
        activeStepEl = el.repriceStep1;
        setRepriceStep(el.repriceStep1, "running", "Initializing…");
        if (el.repriceApplyStatus) el.repriceApplyStatus.textContent = "Initializing staged pricing upload…";
      } else if (p.phase === "uploading") {
        setRepriceStep(el.repriceStep1, "done", "Ready");
        activeStepEl = el.repriceStep2;
        setRepriceStep(el.repriceStep2, "running", `${p.uploaded.toLocaleString()} / ${p.total.toLocaleString()} SKUs…`);
        if (el.repriceApplyStatus) {
          el.repriceApplyStatus.textContent = `Uploading price updates (${p.uploaded.toLocaleString()} / ${p.total.toLocaleString()})…`;
        }
      } else if (p.phase === "finalizing") {
        setRepriceStep(el.repriceStep2, "done", `${p.total.toLocaleString()} SKUs`);
        activeStepEl = el.repriceStep3;
        setRepriceStep(el.repriceStep3, "running", "Finalizing…");
        if (el.repriceApplyStatus) {
          el.repriceApplyStatus.textContent = `Finalizing ${p.total.toLocaleString()} staged price updates…`;
        }
      } else if (p.phase === "moving") {
        setRepriceStep(el.repriceStep3, "done", "Finalized");
        activeStepEl = el.repriceStep4;
        setRepriceStep(el.repriceStep4, "running", "Moving to live…");
        if (el.repriceApplyStatus) {
          el.repriceApplyStatus.textContent = "Moving staged prices to Live listings…";
        }
      }
    });

    setRepriceStep(el.repriceStep1, "done", "Ready");
    setRepriceStep(el.repriceStep2, "done", `${res.updatedCount.toLocaleString()} SKUs`);
    setRepriceStep(el.repriceStep3, "done", "Finalized");

    // Update local in-memory prices optimistically and clear stale live listings cache
    clearLiveListingsCache();
    for (const ch of _lastResult.changes) {
      const entry = app.inventory.get(String(ch.sku));
      if (entry) entry.price = ch.newPrice;
    }
    app.priceCache.clear();
    hooks.renderCart();
    hooks.rerenderSearchTray?.();

    const msg = res.moveToLiveFailed
      ? `⚠ ${res.updatedCount.toLocaleString()} prices staged in TCGplayer, but Move to Live did not confirm. Open Pricing Manager and click Move to Live.`
      : `✓ Applied ${res.updatedCount.toLocaleString()} price updates to live TCGplayer listings.`;

    if (res.moveToLiveFailed) setRepriceStep(el.repriceStep4, "error", "Move to Live needed");
    else                      setRepriceStep(el.repriceStep4, "done",  "Live");

    if (el.repriceApplyStatus) el.repriceApplyStatus.textContent = msg;
    if (el.repriceStatus)      el.repriceStatus.textContent      = msg;

    _applyDone = true;
    if (el.repriceApplyCancelBtn)  el.repriceApplyCancelBtn.style.display = "none";
    if (el.repriceApplyConfirmBtn) {
      el.repriceApplyConfirmBtn.disabled    = false;
      el.repriceApplyConfirmBtn.textContent = "Done";
      el.repriceApplyConfirmBtn.focus();
    }

    if (!window.__POS_TEST_MODE) {
      if (_refreshTimer) clearTimeout(_refreshTimer);
      _refreshTimer = setTimeout(() => {
        _refreshTimer = null;
        hooks.loadInventory()?.catch?.(() => {});
      }, 6000);
    }
  } catch (err) {
    setRepriceStep(activeStepEl, "error", "Failed");
    const errMsg = `Live upload failed: ${err.message}`;
    if (el.repriceApplyError) {
      el.repriceApplyError.textContent = errMsg;
      el.repriceApplyError.classList.add("visible");
    }
    if (el.repriceApplyStatus) el.repriceApplyStatus.textContent = "Reprice upload failed.";
    if (el.repriceStatus)      el.repriceStatus.textContent      = "Reprice upload failed.";
    if (el.repriceApplyCancelBtn)  el.repriceApplyCancelBtn.disabled  = false;
    if (el.repriceApplyConfirmBtn) {
      el.repriceApplyConfirmBtn.disabled    = false;
      el.repriceApplyConfirmBtn.textContent = "Retry Apply";
    }
    if (err.message === "SessionExpired") markSessionExpired();
  } finally {
    _isApplying = false;
    if (el.repriceApplyCloseX) el.repriceApplyCloseX.disabled = false;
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
  if (_isApplying) return;
  if (el.repriceApplyModal?.classList.contains("open")) {
    closeRepriceApplyModal();
    return;
  }
  closeRepricePreviewModal();
}

export function initRepriceUI() {
  hooks.openRepriceModal = openRepriceModal;

  el.repriceBtn?.addEventListener("click", () => openRepriceModal({ autoRun: false }));
  el.closeRepriceBtn?.addEventListener("click", closeRepriceModal);
  el.repriceModal?.addEventListener("click", e => {
    if (e.target === el.repriceModal && !_isApplying) closeRepriceModal();
  });

  el.repriceApplyCloseX?.addEventListener("click", closeRepriceApplyModal);
  el.repriceApplyCancelBtn?.addEventListener("click", closeRepriceApplyModal);
  el.repriceApplyConfirmBtn?.addEventListener("click", executeApplyPipeline);
  el.repriceApplyModal?.addEventListener("click", e => {
    if (e.target === el.repriceApplyModal && !_isApplying) closeRepriceApplyModal();
  });

  el.repriceEditSettingsBtn?.addEventListener("click", () => {
    closeRepriceModal();
    hooks.openSettingsTab?.("repricing");
  });

  el.repriceRunBtn?.addEventListener("click", runPreview);
  el.repriceFilterInput?.addEventListener("input", renderChangesTable);
  el.repriceDownloadBtn?.addEventListener("click", downloadRepricedCsv);
  el.repriceVelocityBtn?.addEventListener("click", runVelocityAnalysis);
  el.repriceApplyBtn?.addEventListener("click", openRepriceApplyModal);
}
