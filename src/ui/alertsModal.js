/**
 * alertsModal.js — Price-Spike, Buyout Risk, MTG Banlist, and Watchlist Alerts UI.
 */
import { getUniqueInventoryEntries, runRepriceUploadPipeline } from "../api/pricingApi.js";
import { idbGet, idbSet, IDB_KEYS } from "../api/idbCache.js";
import {
  loadMtgMetaCache, getAllMtgMetaMap, getBanlistChanges,
  syncMtgMetadataForEntries,
} from "../api/mtgMetaCache.js";
import {
  ALERT_DEFAULTS,
  updatePriceBaselineSnapshot,
  buildBaselineSnapshot,
  analyzeInventorySpikes,
  analyzeInventoryBanlist,
  buildAlertsCsv,
} from "../api/alertsEngine.js";
import {
  app, el, hooks, SETTINGS_DEFAULTS,
  renderProductLineBadge, renderConditionBadge, getRowProductLineId,
  markSessionExpired, trapFocus, fmt, esc, iconSvg,
} from "./posState.js";

const ALERT_DISMISSED_KEY = "posAlertDismissed";
const ALERT_WATCHLIST_KEY = "posAlertWatchlist";

let _trapCleanup      = null;
let _activeTab        = "spikes"; // "spikes" | "banlist"
let _baselineSnap     = null;
let _dismissedMap     = {};
let _customWatchlist  = [];
let _spikeResult      = null;
let _banlistResult    = null;
let _selectedSkus     = new Set();
let _isRepricing      = false;
let _isSyncingBanlist = false;
let _banSyncAbort     = null;
let _storageLoaded    = false;

function getAlertConfig() {
  const c = app.settingsCfg || {};
  return {
    minMarketPrice: Number(c.posAlertMinMarket ?? SETTINGS_DEFAULTS.posAlertMinMarket ?? ALERT_DEFAULTS.minMarketPrice),
    spikePct:       Number(c.posAlertSpikePct ?? SETTINGS_DEFAULTS.posAlertSpikePct ?? ALERT_DEFAULTS.spikePct),
    spikeDollars:   Number(c.posAlertSpikeDollars ?? SETTINGS_DEFAULTS.posAlertSpikeDollars ?? ALERT_DEFAULTS.spikeDollars),
    buyoutRatio:    Number(c.posAlertBuyoutRatio ?? SETTINGS_DEFAULTS.posAlertBuyoutRatio ?? ALERT_DEFAULTS.buyoutRatio),
    skipSealed:     c.posAlertSkipSealed ?? SETTINGS_DEFAULTS.posAlertSkipSealed ?? ALERT_DEFAULTS.skipSealed,
    buyerShipping:  Number(c.posRepriceBuyerShipping ?? SETTINGS_DEFAULTS.posRepriceBuyerShipping ?? ALERT_DEFAULTS.buyerShipping),
  };
}

async function ensureAlertStorageLoaded() {
  if (_storageLoaded) return;
  _storageLoaded = true;
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      const stored = await chrome.storage.local.get([ALERT_DISMISSED_KEY, ALERT_WATCHLIST_KEY]);
      if (stored?.[ALERT_DISMISSED_KEY] && typeof stored[ALERT_DISMISSED_KEY] === "object") {
        _dismissedMap = stored[ALERT_DISMISSED_KEY];
      }
      if (Array.isArray(stored?.[ALERT_WATCHLIST_KEY])) {
        _customWatchlist = stored[ALERT_WATCHLIST_KEY];
      }
    }
  } catch { /* storage unavailable */ }

  try {
    const [baseSnap] = await Promise.all([
      idbGet(IDB_KEYS.PRICE_BASELINE),
      loadMtgMetaCache(),
    ]);
    if (baseSnap && typeof baseSnap === "object") {
      _baselineSnap = baseSnap;
    }
  } catch { /* idb unavailable */ }
}

function saveDismissed() {
  try { chrome.storage?.local?.set({ [ALERT_DISMISSED_KEY]: _dismissedMap })?.catch?.(() => {}); } catch { /* ignore */ }
}

function saveWatchlist() {
  try { chrome.storage?.local?.set({ [ALERT_WATCHLIST_KEY]: _customWatchlist })?.catch?.(() => {}); } catch { /* ignore */ }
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

function updateAlertsHeaderPill() {
  const pill = el.alertsPill;
  const text = el.alertsPillText;
  if (!pill || !text) return;

  const activeSpikes = _spikeResult?.stats?.totalActive || 0;
  const criticalSpikes = _spikeResult?.stats?.criticalCount || 0;
  const recentBans = _banlistResult?.recentChangeCount || 0;
  const watchHits = _banlistResult?.watchlistHitCount || 0;
  const totalCount = activeSpikes + recentBans + watchHits;

  pill.classList.remove("pill-warn", "pill-danger");
  if (criticalSpikes > 0 || recentBans > 0) {
    pill.classList.add("pill-danger");
    text.textContent = `Alerts (${totalCount})`;
  } else if (totalCount > 0) {
    pill.classList.add("pill-warn");
    text.textContent = `Alerts (${totalCount})`;
  } else {
    text.textContent = "Alerts";
  }
}

function populateGameFilterOptions(entries) {
  if (!el.alertsSpikeGame) return;
  const prev = el.alertsSpikeGame.value || "all";
  const games = [...new Set(entries.map(e => String(e.productLine || "").trim()).filter(Boolean))].sort();
  el.alertsSpikeGame.innerHTML =
    `<option value="all">All Games</option>` +
    games.map(g => `<option value="${esc(g)}">${esc(g)}</option>`).join("");
  if ([...el.alertsSpikeGame.options].some(o => o.value === prev)) {
    el.alertsSpikeGame.value = prev;
  }
}

function renderKpis() {
  if (!el.alertsKpis) return;
  const st = _spikeResult?.stats || {
    totalActive: 0, criticalCount: 0, underpricedCount: 0,
    buyoutCount: 0, baselineSpikeCount: 0, totalUpsideDollars: 0,
  };
  const banSt = _banlistResult || { recentChangeCount: 0, bannedInStockCount: 0, watchlistHitCount: 0 };

  el.alertsKpis.innerHTML = `
    <div class="reprice-kpi">
      <div class="reprice-kpi-label">Active Price Spikes</div>
      <div class="reprice-kpi-val">${st.totalActive.toLocaleString()}</div>
      <div class="reprice-kpi-sub">${st.criticalCount} critical · ${st.buyoutCount} buyout risk</div>
    </div>
    <div class="reprice-kpi">
      <div class="reprice-kpi-label">Potential Upside</div>
      <div class="reprice-kpi-val" style="color:var(--green)">+${fmt(st.totalUpsideDollars)}</div>
      <div class="reprice-kpi-sub">${st.underpricedCount} underpriced · ${st.baselineSpikeCount} vs baseline</div>
    </div>
    <div class="reprice-kpi">
      <div class="reprice-kpi-label">MTG Banlist Alerts</div>
      <div class="reprice-kpi-val">${banSt.recentChangeCount.toLocaleString()}</div>
      <div class="reprice-kpi-sub">${banSt.bannedInStockCount} banned/restricted SKUs in stock</div>
    </div>
    <div class="reprice-kpi">
      <div class="reprice-kpi-label">Watchlist Matches</div>
      <div class="reprice-kpi-val">${banSt.watchlistHitCount.toLocaleString()}</div>
      <div class="reprice-kpi-sub">${_customWatchlist.length} rule${_customWatchlist.length === 1 ? "" : "s"} configured</div>
    </div>`;
}

function getFilteredSpikes() {
  const all = _spikeResult?.alerts || [];
  const q = (el.alertsSpikeSearch?.value || "").trim().toLowerCase();
  const game = el.alertsSpikeGame?.value || "all";
  const sig = el.alertsSpikeSignal?.value || "all";
  const showDismissed = Boolean(el.alertsShowDismissed?.checked);

  return all.filter(a => {
    if (!showDismissed && a.dismissed) return false;
    if (game !== "all" && a.productLine !== game) return false;
    if (sig !== "all" && !a.signals.includes(sig)) return false;
    if (q) {
      const hay = `${a.cardName} ${a.setName} ${a.setCode} ${a.number} ${a.skuId}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderSignalBadges(a) {
  const badges = [];
  if (a.severity === "critical") badges.push(`<span class="alert-badge alert-badge--critical">CRITICAL</span>`);
  else if (a.severity === "high") badges.push(`<span class="alert-badge alert-badge--high">HIGH</span>`);
  if (a.signals.includes("underpriced")) badges.push(`<span class="alert-badge alert-badge--spike">+${a.underpricedPct}% vs Listed</span>`);
  if (a.signals.includes("buyout")) badges.push(`<span class="alert-badge alert-badge--buyout">Buyout Low</span>`);
  if (a.signals.includes("market_spike")) badges.push(`<span class="alert-badge alert-badge--spike">Mkt +${a.baselinePct}%</span>`);
  if (a.listedPrice < 20 && (a.suggestedPrice >= 20 || a.marketPrice >= 20)) {
    badges.push(`<span class="alert-badge alert-badge--high">Move to Display</span>`);
  }
  if (a.dismissed) badges.push(`<span class="alert-badge">Dismissed</span>`);
  return badges.join(" ");
}

function renderSpikesTable() {
  if (!el.alertsSpikesTable) return;
  const rows = getFilteredSpikes();

  if (!rows.length) {
    el.alertsSpikesTable.innerHTML = _spikeResult?.alerts?.length
      ? `<div class="history-empty">No price spikes match the current filters.</div>`
      : `<div class="history-empty" style="color:var(--green)">✓ No price-spike or buyout alerts above your thresholds.</div>`;
    updateFooterButtons();
    return;
  }

  const MAX_ROWS = 200;
  const shown = rows.slice(0, MAX_ROWS);
  const allShownSelected = shown.length > 0 && shown.every(r => _selectedSkus.has(r.skuId));
  const truncNote = rows.length > MAX_ROWS
    ? `<div style="font-size:11px;color:var(--muted);margin-bottom:6px">Showing top ${MAX_ROWS} of ${rows.length.toLocaleString()} alerts (sorted by severity &amp; exposure).</div>`
    : "";

  el.alertsSpikesTable.innerHTML = `
    ${truncNote}
    <table class="pc-table">
      <thead>
        <tr>
          <th style="width:28px"><input type="checkbox" id="alerts-select-all" ${allShownSelected ? "checked" : ""} aria-label="Select all visible alerts" /></th>
          <th>Card</th>
          <th>Cond</th>
          <th style="text-align:right">Qty</th>
          <th style="text-align:right">Listed</th>
          <th style="text-align:right">Market</th>
          <th style="text-align:right">Low Net</th>
          <th style="text-align:right">Suggested</th>
          <th style="text-align:right">Actions</th>
        </tr>
      </thead>
      <tbody>
        ${shown.map(a => {
          const checked = _selectedSkus.has(a.skuId) ? "checked" : "";
          return `
            <tr data-alert-sku="${a.skuId}">
              <td><input type="checkbox" class="alert-row-chk" data-sku="${a.skuId}" ${checked} aria-label="Select ${esc(a.cardName)}" /></td>
              <td>
                <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                  ${renderProductLineBadge({ productLine: a.productLine })}
                  <strong>${esc(a.cardName)}</strong>
                </div>
                <div style="font-size:11px;color:var(--muted);display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:2px">
                  <span>${esc(a.setName)}${a.number ? ` #${esc(a.number)}` : ""} · SKU ${a.skuId}</span>
                  ${renderSignalBadges(a)}
                </div>
              </td>
              <td>${renderConditionBadge(a.condition)} <span style="font-size:11px;color:var(--muted)">${esc(a.foilType)}</span></td>
              <td style="text-align:right">${a.qty}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums">${fmt(a.listedPrice)}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;color:var(--green);font-weight:700">${fmt(a.marketPrice)}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;color:var(--muted)">${a.lowListing > 0 ? fmt(a.lowListing) : "—"}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700;color:var(--accent)">${fmt(a.suggestedPrice)}</td>
              <td style="text-align:right;white-space:nowrap">
                ${(a.suggestedPrice >= 20 || a.marketPrice >= 20)
                  ? `<button type="button" class="result-micro-btn" data-alert-display="${a.skuId}" title="View in Card Displays" aria-label="View ${esc(a.cardName)} in Card Displays">${iconSvg("layers", "ui-icon ui-icon--sm")}</button>`
                  : ""}
                <button type="button" class="result-micro-btn" data-alert-pc="${a.skuId}" title="Quick Price Check" aria-label="Quick Price Check for ${esc(a.cardName)}">${iconSvg("dollar", "ui-icon ui-icon--sm")}</button>
                <button type="button" class="result-micro-btn" data-alert-sa="${a.skuId}" title="Fix Stock / Price" aria-label="Fix stock or price for ${esc(a.cardName)}">${iconSvg("edit", "ui-icon ui-icon--sm")}</button>
                <button type="button" class="result-micro-btn" data-alert-dismiss="${a.skuId}" title="${a.dismissed ? "Undismiss alert" : "Dismiss alert"}" aria-label="${a.dismissed ? "Undismiss" : "Dismiss"} alert for ${esc(a.cardName)}">${a.dismissed ? iconSvg("rotateCcw", "ui-icon ui-icon--sm") : iconSvg("x", "ui-icon ui-icon--sm")}</button>
              </td>
            </tr>`;
        }).join("")}
      </tbody>
    </table>`;

  updateFooterButtons();
}

function renderWatchlistChips() {
  if (!el.alertsWatchlistChips) return;
  if (!_customWatchlist.length) {
    el.alertsWatchlistChips.innerHTML = "";
    return;
  }
  el.alertsWatchlistChips.innerHTML = _customWatchlist.map(w => `
    <span class="alert-watch-chip">
      <span class="alert-badge ${w.tag === "Banned" ? "alert-badge--banned" : w.tag === "Unbanned" ? "alert-badge--unbanned" : "alert-badge--watch"}">${esc(w.tag)}</span>
      <strong>${esc(w.name)}</strong>
      <span style="color:var(--muted)">(${esc(w.game === "all" ? "All" : w.game)})</span>
      ${w.note ? `<span style="color:var(--muted)">· ${esc(w.note)}</span>` : ""}
      <button type="button" data-watch-del="${esc(w.id)}" title="Remove rule" aria-label="Remove watchlist rule">×</button>
    </span>`).join("");
}

function renderBanlistTable() {
  if (!el.alertsBanlistTable) return;
  renderWatchlistChips();

  const items = _banlistResult?.items || [];
  const q = (el.alertsBanSearch?.value || "").trim().toLowerCase();
  const recentOnly = Boolean(el.alertsBanRecentOnly?.checked);

  const filtered = items.filter(it => {
    if (recentOnly && !it.hasRecentChange) return false;
    if (q) {
      const hay = [
        it.cardName, it.setName, it.productLine, it.number,
        ...it.bannedFormats, ...it.restrictedFormats,
        ...it.watchlistHits.map(w => `${w.tag} ${w.note}`),
      ].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    const metaCount = getAllMtgMetaMap().size;
    el.alertsBanlistTable.innerHTML = metaCount === 0 && !_customWatchlist.length
      ? `<div class="history-empty">Click <strong>Check MTG Banlist (Scryfall)</strong> to scan your Magic inventory for banned/restricted cards and banlist changes, or add a custom watchlist rule above.</div>`
      : `<div class="history-empty">No banlist or watchlist matches found in current stock.</div>`;
    return;
  }

  const MAX_ROWS = 200;
  const shown = filtered.slice(0, MAX_ROWS);
  el.alertsBanlistTable.innerHTML = `
    <table class="pc-table">
      <thead>
        <tr>
          <th>Card</th>
          <th>Cond</th>
          <th style="text-align:right">Qty</th>
          <th style="text-align:right">Market</th>
          <th>Status / Formats</th>
          <th style="text-align:right">Actions</th>
        </tr>
      </thead>
      <tbody>
        ${shown.map(it => {
          const badges = [];
          for (const ch of it.recentChanges) {
            const cls = ch.direction === "banned" ? "alert-badge--banned" : "alert-badge--unbanned";
            badges.push(`<span class="alert-badge ${cls}">${esc(ch.format.toUpperCase())}: ${esc(ch.from)} → ${esc(ch.to)}</span>`);
          }
          for (const fmtName of it.bannedFormats) {
            badges.push(`<span class="alert-badge alert-badge--banned">Banned: ${esc(fmtName)}</span>`);
          }
          for (const fmtName of it.restrictedFormats) {
            badges.push(`<span class="alert-badge alert-badge--high">Restricted: ${esc(fmtName)}</span>`);
          }
          for (const w of it.watchlistHits) {
            const cls = w.tag === "Banned" ? "alert-badge--banned" : w.tag === "Unbanned" ? "alert-badge--unbanned" : "alert-badge--watch";
            badges.push(`<span class="alert-badge ${cls}">${esc(w.tag)}${w.note ? `: ${esc(w.note)}` : ""}</span>`);
          }
          return `
            <tr>
              <td>
                <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                  ${renderProductLineBadge({ productLine: it.productLine })}
                  <strong>${esc(it.cardName)}</strong>
                </div>
                <div style="font-size:11px;color:var(--muted)">${esc(it.setName)}${it.number ? ` #${esc(it.number)}` : ""} · SKU ${it.skuId}</div>
              </td>
              <td>${renderConditionBadge(it.condition)} <span style="font-size:11px;color:var(--muted)">${esc(it.foilType)}</span></td>
              <td style="text-align:right">${it.qty}</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums">${fmt(it.marketPrice || it.listedPrice)}</td>
              <td><div style="display:flex;gap:4px;flex-wrap:wrap">${badges.join("")}</div></td>
              <td style="text-align:right;white-space:nowrap">
                <button type="button" class="result-micro-btn" data-ban-pc="${it.skuId}" title="Quick Price Check" aria-label="Quick Price Check for ${esc(it.cardName)}">${iconSvg("dollar", "ui-icon ui-icon--sm")}</button>
                <button type="button" class="result-micro-btn" data-ban-sa="${it.skuId}" title="Fix Stock / Price" aria-label="Fix stock or price for ${esc(it.cardName)}">${iconSvg("edit", "ui-icon ui-icon--sm")}</button>
              </td>
            </tr>`;
        }).join("")}
      </tbody>
    </table>`;
}

function updateFooterButtons() {
  const hasAlerts = Boolean(_spikeResult?.alerts?.length);
  const selectedCount = [..._selectedSkus].filter(sku =>
    _spikeResult?.alerts?.some(a => a.skuId === sku)
  ).length;

  if (el.alertsExportBtn) {
    el.alertsExportBtn.disabled = _isRepricing || !hasAlerts;
  }
  if (el.alertsRepriceSelectedBtn) {
    el.alertsRepriceSelectedBtn.disabled = _isRepricing || _activeTab !== "spikes" || selectedCount === 0;
    el.alertsRepriceSelectedBtn.textContent = selectedCount > 0
      ? `Reprice ${selectedCount} Selected to Suggested`
      : "Reprice Selected to Suggested";
  }
}

function setAlertsTab(tab) {
  _activeTab = tab === "banlist" ? "banlist" : "spikes";
  const isSpikes = _activeTab === "spikes";
  el.alertsTabSpikes?.classList.toggle("active", isSpikes);
  el.alertsTabSpikes?.setAttribute("aria-selected", String(isSpikes));
  el.alertsTabBanlist?.classList.toggle("active", !isSpikes);
  el.alertsTabBanlist?.setAttribute("aria-selected", String(!isSpikes));
  if (el.alertsSpikesPanel)  el.alertsSpikesPanel.style.display  = isSpikes ? "flex" : "none";
  if (el.alertsBanlistPanel) el.alertsBanlistPanel.style.display = isSpikes ? "none" : "flex";
  updateFooterButtons();
}

export async function refreshAlerts({ updateBaseline = false } = {}) {
  await ensureAlertStorageLoaded();
  const entries = getUniqueInventoryEntries(app.inventory, { inStockOnly: true });
  populateGameFilterOptions(entries);

  if (updateBaseline && entries.length) {
    _baselineSnap = updatePriceBaselineSnapshot(entries, _baselineSnap);
    idbSet(IDB_KEYS.PRICE_BASELINE, _baselineSnap).catch(() => {});
  }

  const cfg = getAlertConfig();
  _spikeResult = analyzeInventorySpikes(entries, {
    baselineMap:  _baselineSnap?.baseline || null,
    dismissedMap: _dismissedMap,
    cfg,
  });

  // Drop stale selections no longer present
  const validSkus = new Set(_spikeResult.alerts.map(a => a.skuId));
  for (const s of [..._selectedSkus]) {
    if (!validSkus.has(s)) _selectedSkus.delete(s);
  }

  const fmtFilter = el.alertsBanFormat?.value || "all";
  _banlistResult = analyzeInventoryBanlist(entries, getAllMtgMetaMap(), {
    banlistChanges:  getBanlistChanges(),
    customWatchlist: _customWatchlist,
    formatFilter:    fmtFilter,
    skipSealed:      cfg.skipSealed,
  });

  updateAlertsHeaderPill();

  if (el.alertsStatus) {
    const baseTime = _baselineSnap?.baselineTs
      ? new Date(_baselineSnap.baselineTs).toLocaleDateString()
      : "none";
    el.alertsStatus.textContent =
      `${_spikeResult.stats.totalActive.toLocaleString()} active price alert${_spikeResult.stats.totalActive === 1 ? "" : "s"}` +
      ` · Baseline: ${baseTime}`;
  }

  if (el.alertsModal?.classList.contains("open")) {
    renderKpis();
    renderSpikesTable();
    renderBanlistTable();
  }
}

async function runBanlistSync() {
  if (_isSyncingBanlist) return;
  const entries = getUniqueInventoryEntries(app.inventory, { inStockOnly: true });
  if (!entries.length) {
    if (el.alertsBanStatus) el.alertsBanStatus.textContent = "Load live inventory first.";
    return;
  }

  _isSyncingBanlist = true;
  if (el.alertsSyncBanlistBtn) {
    el.alertsSyncBanlistBtn.disabled = true;
    el.alertsSyncBanlistBtn.textContent = "Checking Scryfall…";
  }
  el.alertsBanError?.classList.remove("visible");

  _banSyncAbort = new AbortController();
  try {
    const res = await syncMtgMetadataForEntries(entries, {
      forceRefresh: true,
      signal:       _banSyncAbort.signal,
      onProgress:   p => {
        if (!el.alertsBanStatus) return;
        if (p.phase === "bulk_meta") {
          el.alertsBanStatus.textContent = "Fetching Scryfall bulk catalog metadata…";
        } else if (p.phase === "bulk") {
          el.alertsBanStatus.textContent = `Indexing Scryfall legalities (${(p.parsed || 0).toLocaleString()} cards)…`;
        } else if (p.phase === "tcg_colors") {
          el.alertsBanStatus.textContent = `Checking TCGplayer product metadata (${p.done} / ${p.total})…`;
        }
      },
    });
    await refreshAlerts({ updateBaseline: false });
    if (el.alertsBanStatus) {
      el.alertsBanStatus.textContent =
        `✓ Checked ${res.resolvedCount.toLocaleString()} / ${res.totalMtgSkus.toLocaleString()} MTG SKUs — ` +
        `${res.newBanChanges.length} new banlist change${res.newBanChanges.length === 1 ? "" : "s"}, ` +
        `${_banlistResult?.bannedInStockCount || 0} banned/restricted SKUs in stock.`;
    }
  } catch (err) {
    if (err?.name === "AbortError") {
      if (el.alertsBanStatus) el.alertsBanStatus.textContent = "Scryfall banlist check cancelled.";
    } else {
      if (el.alertsBanError) {
        el.alertsBanError.textContent = `Banlist check failed: ${err.message}`;
        el.alertsBanError.classList.add("visible");
      }
    }
  } finally {
    _banSyncAbort = null;
    _isSyncingBanlist = false;
    if (el.alertsSyncBanlistBtn) {
      el.alertsSyncBanlistBtn.disabled = false;
      el.alertsSyncBanlistBtn.textContent = "Check MTG Banlist (Scryfall)";
    }
  }
}

async function repriceSelectedAlerts() {
  if (_isRepricing) return;
  const selected = (_spikeResult?.alerts || []).filter(a => _selectedSkus.has(a.skuId));
  if (!selected.length) return;

  if (!app.sessionOk) {
    if (el.alertsError) {
      el.alertsError.textContent = "Seller Portal session expired — sign in first.";
      el.alertsError.classList.add("visible");
    }
    markSessionExpired();
    return;
  }

  const confirmed = window.confirm(
    `Update ${selected.length} SKU${selected.length === 1 ? "" : "s"} to their suggested prices on live TCGplayer listings?`
  );
  if (!confirmed) return;

  _isRepricing = true;
  el.alertsError?.classList.remove("visible");
  updateFooterButtons();
  if (el.alertsStatus) el.alertsStatus.textContent = `Uploading ${selected.length} price update(s) to TCGplayer…`;

  try {
    const changes = selected.map(a => ({ sku: a.skuId, newPrice: a.suggestedPrice }));
    const res = await runRepriceUploadPipeline(changes, p => {
      if (el.alertsStatus) {
        if (p.phase === "uploading") el.alertsStatus.textContent = `Uploading ${p.uploaded} / ${p.total} price updates…`;
        else if (p.phase === "moving") el.alertsStatus.textContent = "Moving staged prices to live listings…";
      }
    });

    for (const ch of changes) {
      const entry = app.inventory.get(String(ch.sku));
      if (entry) entry.price = ch.newPrice;
    }
    _selectedSkus.clear();
    app.priceCache.clear();
    hooks.renderCart?.();
    hooks.rerenderSearchTray?.();
    await refreshAlerts({ updateBaseline: false });

    if (el.alertsStatus) {
      el.alertsStatus.textContent = res.moveToLiveFailed
        ? `⚠ ${res.updatedCount} price(s) staged, but Move to Live did not confirm.`
        : `✓ Updated ${res.updatedCount} live TCGplayer listing price${res.updatedCount === 1 ? "" : "s"}.`;
    }
  } catch (err) {
    if (el.alertsError) {
      el.alertsError.textContent = `Reprice failed: ${err.message}`;
      el.alertsError.classList.add("visible");
    }
    if (err.message === "SessionExpired") markSessionExpired();
  } finally {
    _isRepricing = false;
    updateFooterButtons();
  }
}

function buildLookupCardFromAlert(item) {
  return {
    name:        item.cardName,
    set:         item.setCode || "",
    setName:     item.setName || "",
    num:         item.number || "",
    productLine: item.productLine || "",
    productLineId: getRowProductLineId({ productLine: item.productLine }),
    tcgplayerId: item.tcgplayerId || 0,
    img:         item.img || "",
  };
}

function handleRowAction(skuId, action) {
  const item = _spikeResult?.alerts?.find(a => a.skuId === skuId)
    || _banlistResult?.items?.find(it => it.skuId === skuId);
  if (!item) return;

  if (action === "pc") {
    hooks.openPriceCheckModal?.(buildLookupCardFromAlert(item));
  } else if (action === "sa") {
    hooks.openStockAdjustModal?.({
      sku:         item.skuId,
      card:        buildLookupCardFromAlert(item),
      condition:   item.condition,
      foilType:    item.foilType,
      stock:       item.qty,
      listedPrice: item.listedPrice,
      marketPrice: item.marketPrice,
    });
  } else if (action === "dismiss") {
    if (_dismissedMap[String(skuId)]) {
      delete _dismissedMap[String(skuId)];
    } else {
      _dismissedMap[String(skuId)] = {
        marketPrice: item.marketPrice,
        dismissedAt: Date.now(),
      };
      _selectedSkus.delete(skuId);
    }
    saveDismissed();
    refreshAlerts({ updateBaseline: false });
  }
}

export async function openAlertsModal() {
  if (!el.alertsModal) return;
  await refreshAlerts({ updateBaseline: false });
  el.alertsModal.classList.add("open");
  _trapCleanup = trapFocus(el.alertsModal);
}

export function closeAlertsModal() {
  if (!el.alertsModal || _isRepricing) return;
  if (_banSyncAbort) _banSyncAbort.abort();
  el.alertsModal.classList.remove("open");
  if (_trapCleanup) { _trapCleanup(); _trapCleanup = null; }
}

export function initAlertsUI() {
  hooks.openAlertsModal = openAlertsModal;

  el.alertsPill?.addEventListener("click", openAlertsModal);
  el.closeAlertsBtn?.addEventListener("click", closeAlertsModal);
  el.alertsModal?.addEventListener("click", e => {
    if (e.target === el.alertsModal && !_isRepricing) closeAlertsModal();
  });

  el.alertsEditSettingsBtn?.addEventListener("click", () => {
    closeAlertsModal();
    hooks.openSettingsTab?.("alerts");
  });

  el.alertsTabSpikes?.addEventListener("click", () => setAlertsTab("spikes"));
  el.alertsTabBanlist?.addEventListener("click", () => setAlertsTab("banlist"));

  el.alertsSpikeSearch?.addEventListener("input", renderSpikesTable);
  el.alertsSpikeGame?.addEventListener("change", renderSpikesTable);
  el.alertsSpikeSignal?.addEventListener("change", renderSpikesTable);
  el.alertsShowDismissed?.addEventListener("change", renderSpikesTable);

  el.alertsResetBaselineBtn?.addEventListener("click", async () => {
    const entries = getUniqueInventoryEntries(app.inventory, { inStockOnly: true });
    const now = Date.now();
    const current = buildBaselineSnapshot(entries, now);
    _baselineSnap = { baseline: current, baselineTs: now, latest: current, latestTs: now };
    await idbSet(IDB_KEYS.PRICE_BASELINE, _baselineSnap).catch(() => {});
    await refreshAlerts({ updateBaseline: false });
  });

  el.alertsSpikesTable?.addEventListener("change", e => {
    if (e.target?.id === "alerts-select-all") {
      const checked = Boolean(e.target.checked);
      const visible = getFilteredSpikes().slice(0, 200);
      for (const a of visible) {
        if (checked) _selectedSkus.add(a.skuId);
        else _selectedSkus.delete(a.skuId);
      }
      renderSpikesTable();
      return;
    }
    const chk = e.target?.closest(".alert-row-chk");
    if (chk) {
      const sku = Number(chk.dataset.sku);
      if (chk.checked) _selectedSkus.add(sku);
      else _selectedSkus.delete(sku);
      updateFooterButtons();
    }
  });

  el.alertsSpikesTable?.addEventListener("click", e => {
    const dispBtn = e.target.closest("[data-alert-display]");
    if (dispBtn) {
      const item = _spikeResult?.alerts?.find(a => a.skuId === Number(dispBtn.dataset.alertDisplay));
      if (item) {
        closeAlertsModal();
        hooks.openDisplaysModal?.({
          productLineName: item.productLine,
          searchQuery:     item.cardName,
        });
      }
      return;
    }
    const pcBtn = e.target.closest("[data-alert-pc]");
    if (pcBtn) { handleRowAction(Number(pcBtn.dataset.alertPc), "pc"); return; }
    const saBtn = e.target.closest("[data-alert-sa]");
    if (saBtn) { handleRowAction(Number(saBtn.dataset.alertSa), "sa"); return; }
    const disBtn = e.target.closest("[data-alert-dismiss]");
    if (disBtn) { handleRowAction(Number(disBtn.dataset.alertDismiss), "dismiss"); }
  });

  el.alertsBanSearch?.addEventListener("input", renderBanlistTable);
  el.alertsBanRecentOnly?.addEventListener("change", renderBanlistTable);
  el.alertsBanFormat?.addEventListener("change", () => refreshAlerts({ updateBaseline: false }));
  el.alertsSyncBanlistBtn?.addEventListener("click", runBanlistSync);

  el.alertsWatchlistForm?.addEventListener("submit", async e => {
    e.preventDefault();
    const name = (el.alertsWatchName?.value || "").trim();
    if (!name) return;
    const game = el.alertsWatchGame?.value || "all";
    const tag  = el.alertsWatchTag?.value || "Watch";
    const note = (el.alertsWatchNote?.value || "").trim();
    _customWatchlist.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      game,
      tag,
      note,
    });
    saveWatchlist();
    if (el.alertsWatchName) el.alertsWatchName.value = "";
    if (el.alertsWatchNote) el.alertsWatchNote.value = "";
    await refreshAlerts({ updateBaseline: false });
  });

  el.alertsWatchlistChips?.addEventListener("click", async e => {
    const delBtn = e.target.closest("[data-watch-del]");
    if (!delBtn) return;
    const id = delBtn.dataset.watchDel;
    _customWatchlist = _customWatchlist.filter(w => w.id !== id);
    saveWatchlist();
    await refreshAlerts({ updateBaseline: false });
  });

  el.alertsBanlistTable?.addEventListener("click", e => {
    const pcBtn = e.target.closest("[data-ban-pc]");
    if (pcBtn) { handleRowAction(Number(pcBtn.dataset.banPc), "pc"); return; }
    const saBtn = e.target.closest("[data-ban-sa]");
    if (saBtn) { handleRowAction(Number(saBtn.dataset.banSa), "sa"); }
  });

  el.alertsExportBtn?.addEventListener("click", () => {
    const rows = getFilteredSpikes();
    if (!rows.length) return;
    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(buildAlertsCsv(rows), `price_spike_alerts_${stamp}.csv`);
  });

  el.alertsRepriceSelectedBtn?.addEventListener("click", repriceSelectedAlerts);
}
