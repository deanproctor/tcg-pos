/**
 * settings.js — persisted POS settings, theme switcher, foil multiplier
 * editor, Sheets connection test, and manual inventory/image sync triggers.
 */
import { setSheetConfig, testSheetConnection, getAuthToken } from "./sheetsIntegration.js";
import { syncOnlineSalesAndSummary } from "./sheetsAnalytics.js";
import {
  app, el, hooks, PRODUCT_LINE_CONFIGS, SETTINGS_DEFAULTS,
  foilTypesByPl, getFoilTypesForProductLine, esc,
} from "./posState.js";
import { renderCart, updateTotals } from "./cart.js";
import { loadInventory, syncMissingInventoryImages } from "./inventorySync.js";

let _settingsUIInited    = false;
let _rebuildMultsUiFn    = null;

export async function loadAllSettings() {
  try {
    const keys   = Object.keys(SETTINGS_DEFAULTS);
    const stored = await chrome.storage.local.get(keys);
    const cfg    = { ...SETTINGS_DEFAULTS };
    for (const key of keys) {
      if (stored[key] !== undefined) cfg[key] = stored[key];
    }
    if (cfg.posSheetTab === "Sheet1") {
      cfg.posSheetTab = SETTINGS_DEFAULTS.posSheetTab;
      saveSettings({ posSheetTab: cfg.posSheetTab });
    }
    cfg.posFoilMults   = { ...SETTINGS_DEFAULTS.posFoilMults,   ...(stored.posFoilMults   || {}) };
    cfg.posDefaultFoil = { ...SETTINGS_DEFAULTS.posDefaultFoil, ...(stored.posDefaultFoil || {}) };
    return cfg;
  } catch { return { ...SETTINGS_DEFAULTS }; }
}

export function saveSettings(partial) {
  try { chrome.storage.local.set(partial).catch(() => {}); } catch { /* storage unavailable */ }
}

export function applyFoilMults(mults) {
  for (const [plIdStr, printings] of Object.entries(mults || {})) {
    const plId  = Number(plIdStr);
    const plCfg = PRODUCT_LINE_CONFIGS[plId];
    if (!plCfg) continue;
    const cachedFoils = foilTypesByPl.get(plId);
    for (const [printing, mult] of Object.entries(printings)) {
      const m = Number(mult) || plCfg.printingConfig[printing]?.mult;
      if (!m) continue;
      if (plCfg.printingConfig[printing]) plCfg.printingConfig[printing].mult = m;
      if (cachedFoils?.[printing])        cachedFoils[printing].mult        = m;
    }
  }
}

export function updateSettingsFoilOptions(plId) {
  const foilMap = getFoilTypesForProductLine(plId);
  el.settingsDefaultFoil.innerHTML =
    `<option value="">Any</option>` +
    Object.keys(foilMap).map(k => `<option value="${esc(k)}">${esc(k)}</option>`).join("");
  el.settingsDefaultFoil.value = (app.settingsCfg.posDefaultFoil || {})[String(plId)] ?? "";
}

export function refreshSettingsMetadataUI() {
  if (!_settingsUIInited) return;
  updateSettingsFoilOptions(Number(el.settingsDefaultPL.value));
  _rebuildMultsUiFn?.();
}

export function initSettingsUI() {
  _settingsUIInited = true;
  const cfg = app.settingsCfg;

  el.settingsSheetId.value      = cfg.posSheetId;
  el.settingsSheetTab.value     = cfg.posSheetTab;
  el.settingsTaxRate.value      = (Number(cfg.posTaxRate) || 0).toFixed(1);
  el.settingsDefaultPL.value    = String(cfg.posDefaultPL);
  el.settingsHistPageSize.value = String(cfg.posHistPageSize || 10);
  el.settingsSellerKey.value    = cfg.posSellerKey || "";
  el.settingsDefaultCond.value  = cfg.posDefaultCond;
  updateSettingsFoilOptions(Number(el.settingsDefaultPL.value));

  const multInputs = new Map();

  function saveAllMults() {
    const mults = {};
    for (const [key, inp] of multInputs) {
      const [plIdStr, printing] = key.split(/:(.+)/);
      const v = Math.max(0.5, Math.min(10, parseFloat(inp.value) || 1));
      inp.value = v.toFixed(2);
      if (!mults[plIdStr]) mults[plIdStr] = {};
      mults[plIdStr][printing] = v;
    }
    applyFoilMults(mults);
    app.settingsCfg.posFoilMults = mults;
    saveSettings({ posFoilMults: mults });
    if (app.activeConfig?.printingConfig) {
      for (const [printing, pcfg] of Object.entries(app.activeConfig.printingConfig)) {
        if (app.foilTypes[printing]) app.foilTypes[printing].mult = pcfg.mult;
      }
    }
    app.priceCache.clear();
    renderCart();
  }

  function buildMultsUI() {
    multInputs.clear();
    el.settingsMultsCont.innerHTML = "";
    for (const [plIdStr, plCfg] of Object.entries(PRODUCT_LINE_CONFIGS)) {
      const foilMap   = getFoilTypesForProductLine(Number(plIdStr));
      const nonNormal = Object.entries(foilMap).filter(([k]) => k !== "Normal");
      if (!nonNormal.length) continue;
      const details = document.createElement("details");
      details.className = "settings-details";
      const summary = document.createElement("summary");
      summary.textContent = `${plCfg.label} foil multipliers`;
      details.appendChild(summary);
      const grid = document.createElement("div");
      grid.className = "settings-mults-grid";
      for (const [printing, pcfg] of nonNormal) {
        const span = document.createElement("span");
        span.textContent = printing;
        const inp = document.createElement("input");
        inp.type = "number"; inp.min = "0.5"; inp.max = "10"; inp.step = "0.01";
        inp.className = "settings-num-input";
        inp.value = String(
          (app.settingsCfg.posFoilMults?.[plIdStr]?.[printing] ?? pcfg.mult).toFixed(2)
        );
        inp.addEventListener("change", saveAllMults);
        grid.appendChild(span);
        grid.appendChild(inp);
        multInputs.set(`${plIdStr}:${printing}`, inp);
      }
      details.appendChild(grid);
      el.settingsMultsCont.appendChild(details);
    }
  }
  _rebuildMultsUiFn = buildMultsUI;
  buildMultsUI();

  function applyTheme(theme) {
    if (theme === "light") document.documentElement.setAttribute("data-theme", "light");
    else                   document.documentElement.removeAttribute("data-theme");
    el.themeDarkBtn.classList.toggle("active", theme !== "light");
    el.themeDarkBtn.setAttribute("aria-pressed", String(theme !== "light"));
    el.themeLightBtn.classList.toggle("active", theme === "light");
    el.themeLightBtn.setAttribute("aria-pressed", String(theme === "light"));
    app.settingsCfg.posTheme = theme;
    saveSettings({ posTheme: theme });
  }
  applyTheme(cfg.posTheme);
  el.themeDarkBtn.addEventListener("click",  () => applyTheme("dark"));
  el.themeLightBtn.addEventListener("click", () => applyTheme("light"));

  const openSettings = (tabName = null) => {
    if (tabName) selectSettingsTab(tabName);
    el.settingsPane.classList.add("open");
    el.settingsOverlay.classList.add("open");
    el.settingsPane.removeAttribute("aria-hidden");
    el.settingsBtn.setAttribute("aria-expanded", "true");
    el.closeSettingsBtn.focus();
  };
  const closeSettings = () => {
    el.settingsPane.classList.remove("open");
    el.settingsOverlay.classList.remove("open");
    el.settingsPane.setAttribute("aria-hidden", "true");
    el.settingsBtn.setAttribute("aria-expanded", "false");
    el.settingsBtn.focus();
  };

  function selectSettingsTab(tabName) {
    el.settingsNav?.querySelectorAll("[data-settings-tab]").forEach(btn => {
      const active = btn.dataset.settingsTab === tabName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    el.settingsPane?.querySelectorAll("[data-settings-panel]").forEach(panel => {
      panel.classList.toggle("active", panel.dataset.settingsPanel === tabName);
    });
  }

  hooks.openSettingsTab = tabName => openSettings(tabName);

  el.settingsNav?.addEventListener("click", e => {
    const btn = e.target.closest("[data-settings-tab]");
    if (btn) selectSettingsTab(btn.dataset.settingsTab);
  });

  el.settingsBtn.addEventListener("click", () => openSettings());
  el.closeSettingsBtn.addEventListener("click", closeSettings);
  el.settingsOverlay.addEventListener("click", closeSettings);
  el.settingsPane.addEventListener("keydown", e => { if (e.key === "Escape") closeSettings(); });

  el.settingsDefaultPL.addEventListener("change", async () => {
    const newPL = Number(el.settingsDefaultPL.value);
    app.settingsCfg.posDefaultPL = newPL;
    saveSettings({ posDefaultPL: newPL });
    if (newPL !== app.productLineId) await hooks.switchProductLine(newPL);
    const savedFoil = (app.settingsCfg.posDefaultFoil || {})[String(newPL)] ?? "";
    if ([...el.manualFoil.options].some(o => o.value === savedFoil)) el.manualFoil.value = savedFoil;
    updateSettingsFoilOptions(newPL);
  });

  el.settingsDefaultCond.addEventListener("change", () => {
    const v = el.settingsDefaultCond.value;
    app.settingsCfg.posDefaultCond = v;
    saveSettings({ posDefaultCond: v });
    el.manualCond.value = v;
  });

  el.settingsDefaultFoil.addEventListener("change", () => {
    const plId = String(el.settingsDefaultPL.value);
    const v    = el.settingsDefaultFoil.value;
    app.settingsCfg.posDefaultFoil = { ...(app.settingsCfg.posDefaultFoil || {}), [plId]: v };
    saveSettings({ posDefaultFoil: app.settingsCfg.posDefaultFoil });
    if (Number(plId) === app.productLineId && [...el.manualFoil.options].some(o => o.value === v)) {
      el.manualFoil.value = v;
    }
  });

  el.settingsTaxRate.addEventListener("change", () => {
    const v = Math.min(20, Math.max(0, parseFloat(el.settingsTaxRate.value) || 0));
    el.settingsTaxRate.value = v.toFixed(1);
    app.settingsCfg.posTaxRate = v;
    saveSettings({ posTaxRate: v });
    el.taxInput.value = v.toFixed(1);
    updateTotals();
  });

  const saveSheetConfig = () => {
    const id  = el.settingsSheetId.value.trim();
    const tab = el.settingsSheetTab.value.trim() || "In-Store Sales";
    app.settingsCfg.posSheetId  = id;
    app.settingsCfg.posSheetTab = tab;
    saveSettings({ posSheetId: id, posSheetTab: tab });
    setSheetConfig(id, tab);
    if (!app.sheetsOk) hooks.checkSheetsConnection();
  };
  el.settingsSheetId.addEventListener("blur",  saveSheetConfig);
  el.settingsSheetTab.addEventListener("blur", saveSheetConfig);

  el.settingsTestSheets.addEventListener("click", async () => {
    saveSheetConfig();
    el.settingsSheetsStatus.textContent = "Testing…";
    el.settingsSheetsStatus.className   = "settings-status";
    el.settingsTestSheets.disabled = true;
    try {
      const token = await getAuthToken(false);
      const info  = await testSheetConnection(
        el.settingsSheetId.value.trim(),
        el.settingsSheetTab.value.trim() || "In-Store Sales",
        token
      );
      if (info.tabFound) {
        el.settingsSheetsStatus.textContent = `✓ "${info.title}"`;
        el.settingsSheetsStatus.className   = "settings-status settings-status--ok";
        hooks.markSheetsConnected();
      } else {
        const tabs = info.tabs.slice(0, 3).join(", ");
        el.settingsSheetsStatus.textContent = `Sheet found but tab not in [${tabs}]`;
        el.settingsSheetsStatus.className   = "settings-status settings-status--err";
      }
    } catch (err) {
      el.settingsSheetsStatus.textContent = err.status === 404 ? "Spreadsheet not found"
                                          : err.status === 401 ? "Not authorized"
                                          : `Error: ${err.message}`;
      el.settingsSheetsStatus.className   = "settings-status settings-status--err";
    } finally {
      el.settingsTestSheets.disabled = false;
    }
  });

  async function runOnlineSheetsSync(searchRange) {
    saveSheetConfig();
    if (el.settingsSyncOnlineSheets) el.settingsSyncOnlineSheets.disabled = true;
    if (el.settingsBackfillOnlineSheets) el.settingsBackfillOnlineSheets.disabled = true;
    el.settingsOnlineSheetsStatus.className = "settings-status";
    el.settingsOnlineSheetsStatus.textContent = searchRange === "LastTwoYears"
      ? "Starting 2-year historical backfill…"
      : "Starting sync…";

    try {
      let sellerKey = (app.settingsCfg.posSellerKey || "").trim();
      if (!sellerKey) {
        try {
          const resp = await chrome.runtime.sendMessage({ type: "GET_TCGP_SELLER_KEY" });
          if (resp?.sellerKey) {
            sellerKey = resp.sellerKey.trim();
            app.settingsCfg.posSellerKey = sellerKey;
          }
        } catch { /* ignore */ }
      }
      if (!sellerKey) {
        throw new Error("TCGplayer seller key not set (check Inventory settings)");
      }

      const res = await syncOnlineSalesAndSummary(sellerKey, {
        searchRange,
        onProgress: msg => {
          el.settingsOnlineSheetsStatus.textContent = msg;
        },
      });
      el.settingsOnlineSheetsStatus.className = "settings-status settings-status--ok";
      el.settingsOnlineSheetsStatus.textContent =
        `✓ +${res.newOrdersCount.toLocaleString()} orders (${res.newRowsCount.toLocaleString()} rows); ` +
        `${res.skippedExisting.toLocaleString()} already synced · Summary updated`;
    } catch (err) {
      el.settingsOnlineSheetsStatus.className   = "settings-status settings-status--err";
      el.settingsOnlineSheetsStatus.textContent = `Error: ${err.message}`;
    } finally {
      if (el.settingsSyncOnlineSheets) el.settingsSyncOnlineSheets.disabled = false;
      if (el.settingsBackfillOnlineSheets) el.settingsBackfillOnlineSheets.disabled = false;
    }
  }

  el.settingsSyncOnlineSheets?.addEventListener("click", () => {
    runOnlineSheetsSync("LastThreeMonths");
  });

  el.settingsBackfillOnlineSheets?.addEventListener("click", () => {
    runOnlineSheetsSync("LastTwoYears");
  });

  el.settingsReloadInv.addEventListener("click", async () => {
    el.settingsInvStatus.textContent = "Reloading…";
    el.settingsInvStatus.className   = "settings-status";
    el.settingsReloadInv.disabled = true;
    try {
      const res = await loadInventory();
      if (res?.ok) {
        const skus = res.inStockSkuCount ?? res.skuCount ?? 0;
        el.settingsInvStatus.textContent = `✓ ${skus.toLocaleString()} SKUs · ${(res.totalCards ?? 0).toLocaleString()} cards`;
        el.settingsInvStatus.className   = "settings-status settings-status--ok";
      } else {
        el.settingsInvStatus.textContent = res?.error === "SessionExpired" ? "Session expired" : "Failed — check session";
        el.settingsInvStatus.className   = "settings-status settings-status--err";
      }
    } finally {
      el.settingsReloadInv.disabled = false;
    }
  });

  el.settingsSyncImages?.addEventListener("click", async () => {
    el.settingsSyncImages.disabled = true;
    el.settingsSyncStatus.className = "settings-status";
    el.settingsSyncStatus.textContent = "Checking cache…";
    try {
      const res = await syncMissingInventoryImages({
        background: false,
        onProgress: p => {
          if (p.phase === "aggregations") {
            el.settingsSyncStatus.textContent = `Loading sets (${p.setsTotal})…`;
          } else if (p.phase === "syncing") {
            el.settingsSyncStatus.textContent = `Syncing ${p.setsDone}/${p.setsTotal} sets (${p.synced} cached)…`;
          }
        },
      });
      if (res.noSellerKey) {
        el.settingsSyncStatus.textContent = "Enter seller key first";
        el.settingsSyncStatus.className   = "settings-status settings-status--err";
      } else if (res.totalMisses === 0) {
        el.settingsSyncStatus.textContent = "✓ All in-stock cards cached";
        el.settingsSyncStatus.className   = "settings-status settings-status--ok";
      } else {
        el.settingsSyncStatus.textContent = res.remaining > 0
          ? `✓ +${res.synced} cached (${res.remaining} remaining)`
          : `✓ +${res.synced} cached (0 missing)`;
        el.settingsSyncStatus.className   = "settings-status settings-status--ok";
      }
    } catch {
      el.settingsSyncStatus.textContent = "Sync failed";
      el.settingsSyncStatus.className   = "settings-status settings-status--err";
    } finally {
      el.settingsSyncImages.disabled = false;
    }
  });

  el.settingsSellerKey.addEventListener("change", () => {
    const v = el.settingsSellerKey.value.trim();
    app.settingsCfg.posSellerKey = v;
    saveSettings({ posSellerKey: v });
  });

  el.settingsHistPageSize.addEventListener("change", () => {
    const v = Math.max(5, Math.min(100, parseInt(el.settingsHistPageSize.value, 10) || 10));
    el.settingsHistPageSize.value = String(v);
    app.settingsCfg.posHistPageSize = v;
    saveSettings({ posHistPageSize: v });
  });

  /* ── Inventory Repricing settings ──────────────────────────────── */
  function syncRepriceInputs() {
    const c = app.settingsCfg;
    if (el.settingsRepriceStrategy)  el.settingsRepriceStrategy.value    = String(c.posRepriceStrategy ?? SETTINGS_DEFAULTS.posRepriceStrategy);
    if (el.settingsRepriceSkipSealed) el.settingsRepriceSkipSealed.checked = Boolean(c.posRepriceSkipSealed ?? SETTINGS_DEFAULTS.posRepriceSkipSealed);
    if (el.settingsRepriceCost)      el.settingsRepriceCost.value      = String(c.posRepriceCost ?? SETTINGS_DEFAULTS.posRepriceCost);
    if (el.settingsRepriceProfit)    el.settingsRepriceProfit.value    = String(c.posRepriceProfit ?? SETTINGS_DEFAULTS.posRepriceProfit);
    if (el.settingsRepriceShipping)  el.settingsRepriceShipping.value  = Number(c.posRepriceShipping ?? SETTINGS_DEFAULTS.posRepriceShipping).toFixed(2);
    if (el.settingsRepriceBuyerShip) el.settingsRepriceBuyerShip.value = Number(c.posRepriceBuyerShipping ?? SETTINGS_DEFAULTS.posRepriceBuyerShipping).toFixed(2);
    if (el.settingsRepriceCategory)  el.settingsRepriceCategory.value  = String(c.posRepriceCategory ?? SETTINGS_DEFAULTS.posRepriceCategory);
    if (el.settingsRepriceMinPrice)  el.settingsRepriceMinPrice.value  = Number(c.posRepriceMinPrice ?? SETTINGS_DEFAULTS.posRepriceMinPrice).toFixed(2);
    if (el.settingsRepriceMaxRed) {
      el.settingsRepriceMaxRed.value = (c.posRepriceMaxReduction === "" || c.posRepriceMaxReduction == null)
        ? ""
        : String(c.posRepriceMaxReduction);
    }
    if (el.settingsRepriceSub50Pct)       el.settingsRepriceSub50Pct.value       = String(c.posRepriceSub50Pct ?? SETTINGS_DEFAULTS.posRepriceSub50Pct);
    if (el.settingsRepriceBulkAgingDays)  el.settingsRepriceBulkAgingDays.value  = String(c.posRepriceBulkAgingDays ?? SETTINGS_DEFAULTS.posRepriceBulkAgingDays);
    if (el.settingsRepriceBulkAgingPct)   el.settingsRepriceBulkAgingPct.value   = String(c.posRepriceBulkAgingPct ?? SETTINGS_DEFAULTS.posRepriceBulkAgingPct);
    if (el.settingsRepriceHotCutoff)      el.settingsRepriceHotCutoff.value      = String(c.posRepriceHotCutoff ?? SETTINGS_DEFAULTS.posRepriceHotCutoff);
    if (el.settingsRepriceNormalCutoff)   el.settingsRepriceNormalCutoff.value   = String(c.posRepriceNormalCutoff ?? SETTINGS_DEFAULTS.posRepriceNormalCutoff);
    if (el.settingsRepriceDeadProfit)     el.settingsRepriceDeadProfit.value     = String(c.posRepriceDeadProfit ?? SETTINGS_DEFAULTS.posRepriceDeadProfit);
    if (el.settingsRepriceMaxDropPct)     el.settingsRepriceMaxDropPct.value     = String(c.posRepriceMaxDropPct ?? SETTINGS_DEFAULTS.posRepriceMaxDropPct);
    if (el.settingsRepriceTrackedThreshold) el.settingsRepriceTrackedThreshold.value = String(c.posRepriceTrackedThreshold ?? SETTINGS_DEFAULTS.posRepriceTrackedThreshold);
    if (el.settingsRepriceTrackedShipping)  el.settingsRepriceTrackedShipping.value  = Number(c.posRepriceTrackedShipping ?? SETTINGS_DEFAULTS.posRepriceTrackedShipping).toFixed(2);
  }
  syncRepriceInputs();

  const bindNumSetting = (inputEl, key, { min = 0, max = 999, decimals = 2, allowEmpty = false } = {}) => {
    inputEl?.addEventListener("change", () => {
      const raw = inputEl.value.trim();
      if (allowEmpty && raw === "") {
        app.settingsCfg[key] = "";
        saveSettings({ [key]: "" });
        return;
      }
      const parsed = parseFloat(raw);
      const val = Number.isNaN(parsed)
        ? SETTINGS_DEFAULTS[key]
        : Math.min(max, Math.max(min, parsed));
      const numVal = Number(val);
      inputEl.value = decimals != null ? numVal.toFixed(decimals) : String(numVal);
      app.settingsCfg[key] = numVal;
      saveSettings({ [key]: numVal });
    });
  };

  el.settingsRepriceStrategy?.addEventListener("change", () => {
    const v = el.settingsRepriceStrategy.value === "legacy" ? "legacy" : "velocity";
    app.settingsCfg.posRepriceStrategy = v;
    saveSettings({ posRepriceStrategy: v });
  });
  el.settingsRepriceSkipSealed?.addEventListener("change", () => {
    const v = Boolean(el.settingsRepriceSkipSealed.checked);
    app.settingsCfg.posRepriceSkipSealed = v;
    saveSettings({ posRepriceSkipSealed: v });
  });

  bindNumSetting(el.settingsRepriceCost,             "posRepriceCost",             { min: 0, max: 1, decimals: null });
  bindNumSetting(el.settingsRepriceProfit,           "posRepriceProfit",           { min: 0, max: 5, decimals: null });
  bindNumSetting(el.settingsRepriceShipping,         "posRepriceShipping",         { min: 0, max: 50, decimals: 2 });
  bindNumSetting(el.settingsRepriceBuyerShip,        "posRepriceBuyerShipping",    { min: 0, max: 50, decimals: 2 });
  bindNumSetting(el.settingsRepriceMinPrice,         "posRepriceMinPrice",         { min: 0.01, max: 100, decimals: 2 });
  bindNumSetting(el.settingsRepriceMaxRed,           "posRepriceMaxReduction",     { min: 0, max: 10000, decimals: 2, allowEmpty: true });
  bindNumSetting(el.settingsRepriceSub50Pct,         "posRepriceSub50Pct",         { min: 0.1, max: 1, decimals: null });
  bindNumSetting(el.settingsRepriceBulkAgingDays,    "posRepriceBulkAgingDays",    { min: 0, max: 365, decimals: 0 });
  bindNumSetting(el.settingsRepriceBulkAgingPct,     "posRepriceBulkAgingPct",     { min: 0.1, max: 1, decimals: null });
  bindNumSetting(el.settingsRepriceHotCutoff,        "posRepriceHotCutoff",        { min: 1, max: 500, decimals: 0 });
  bindNumSetting(el.settingsRepriceNormalCutoff,     "posRepriceNormalCutoff",     { min: 1, max: 100, decimals: 0 });
  bindNumSetting(el.settingsRepriceDeadProfit,       "posRepriceDeadProfit",       { min: 0, max: 2, decimals: null });
  bindNumSetting(el.settingsRepriceMaxDropPct,       "posRepriceMaxDropPct",       { min: 0, max: 90, decimals: 0 });
  bindNumSetting(el.settingsRepriceTrackedThreshold, "posRepriceTrackedThreshold", { min: 1, max: 500, decimals: 0 });
  bindNumSetting(el.settingsRepriceTrackedShipping,  "posRepriceTrackedShipping",  { min: 0, max: 50, decimals: 2 });

  el.settingsRepriceCategory?.addEventListener("change", () => {
    const v = el.settingsRepriceCategory.value.trim();
    app.settingsCfg.posRepriceCategory = v;
    saveSettings({ posRepriceCategory: v });
  });

  el.settingsRepriceReset?.addEventListener("click", () => {
    const resetPatch = {
      posRepriceStrategy:         SETTINGS_DEFAULTS.posRepriceStrategy,
      posRepriceSkipSealed:       SETTINGS_DEFAULTS.posRepriceSkipSealed,
      posRepriceCost:             SETTINGS_DEFAULTS.posRepriceCost,
      posRepriceProfit:           SETTINGS_DEFAULTS.posRepriceProfit,
      posRepriceShipping:         SETTINGS_DEFAULTS.posRepriceShipping,
      posRepriceBuyerShipping:    SETTINGS_DEFAULTS.posRepriceBuyerShipping,
      posRepriceCategory:         SETTINGS_DEFAULTS.posRepriceCategory,
      posRepriceMinPrice:         SETTINGS_DEFAULTS.posRepriceMinPrice,
      posRepriceMaxReduction:     SETTINGS_DEFAULTS.posRepriceMaxReduction,
      posRepriceSub50Pct:         SETTINGS_DEFAULTS.posRepriceSub50Pct,
      posRepriceBulkAgingDays:    SETTINGS_DEFAULTS.posRepriceBulkAgingDays,
      posRepriceBulkAgingPct:     SETTINGS_DEFAULTS.posRepriceBulkAgingPct,
      posRepriceHotCutoff:        SETTINGS_DEFAULTS.posRepriceHotCutoff,
      posRepriceNormalCutoff:     SETTINGS_DEFAULTS.posRepriceNormalCutoff,
      posRepriceDeadProfit:       SETTINGS_DEFAULTS.posRepriceDeadProfit,
      posRepriceMaxDropPct:       SETTINGS_DEFAULTS.posRepriceMaxDropPct,
      posRepriceTrackedThreshold: SETTINGS_DEFAULTS.posRepriceTrackedThreshold,
      posRepriceTrackedShipping:  SETTINGS_DEFAULTS.posRepriceTrackedShipping,
    };
    Object.assign(app.settingsCfg, resetPatch);
    saveSettings(resetPatch);
    syncRepriceInputs();
  });

  el.settingsRepriceOpenBtn?.addEventListener("click", () => {
    closeSettings();
    hooks.openRepriceModal?.({ autoRun: true });
  });
}
