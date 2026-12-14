/**
 * settings.js — persisted POS settings, theme switcher, foil multiplier
 * editor, Sheets connection test, and manual inventory/image sync triggers.
 */
import {
  setSheetConfig, testSheetConnection, fetchVisibleSheetTabs, getAuthToken,
  getSheetConfig, sheetsReadTab,
} from "./sheetsIntegration.js";
import { syncOnlineSalesAndSummary } from "./sheetsAnalytics.js";
import {
  app, el, hooks, PRODUCT_LINE_CONFIGS, SETTINGS_DEFAULTS,
  foilTypesByPl, getFoilTypesForProductLine, esc, showToast,
} from "./posState.js";
import { renderCart, updateTotals } from "./cart.js";
import { loadInventory, syncMissingInventoryImages } from "./inventorySync.js";
import { isToolHelpOpen } from "./toolHelp.js";
import {
  setShopifyRuntimeConfig, loadShopifyTokenData, loadShopifyAccessToken,
  shopifyConnect, shopifyDisconnect, testShopifyConnection, fetchShopifyLocations,
  parseOnlineOrderRowsToOrders, syncOnlineOrdersToShopify,
} from "../api/shopifyApi.js";
import {
  readShopifySyncedIds, appendShopifySyncEntry, clearShopifySyncRecords,
} from "./sheetsIntegration.js";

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
    Object.keys(foilMap).map(k => {
      const label = k.startsWith("- ") ? k.slice(2) : k;
      return `<option value="${esc(k)}">${esc(label)}</option>`;
    }).join("");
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
    else if (el.settingsPane?.querySelector('[data-settings-panel="sheets"]')?.classList.contains("active")) {
      const sheetId = el.settingsSheetId?.value.trim() || app.settingsCfg.posSheetId;
      if (sheetId && _loadedSheetTabsId !== sheetId) {
        loadVisibleSheetTabs({ interactive: false }).catch(() => {});
      }
    }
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
    if (tabName === "sheets") {
      const sheetId = el.settingsSheetId?.value.trim() || app.settingsCfg.posSheetId;
      if (sheetId && _loadedSheetTabsId !== sheetId) {
        loadVisibleSheetTabs({ interactive: false }).catch(() => {});
      }
    }
  }

  hooks.openSettingsTab = tabName => openSettings(tabName);

  el.settingsNav?.addEventListener("click", e => {
    const btn = e.target.closest("[data-settings-tab]");
    if (btn) selectSettingsTab(btn.dataset.settingsTab);
  });

  el.settingsBtn.addEventListener("click", () => openSettings());
  el.closeSettingsBtn.addEventListener("click", closeSettings);
  el.settingsOverlay.addEventListener("click", closeSettings);
  el.settingsPane.addEventListener("keydown", e => { if (e.key === "Escape" && !isToolHelpOpen()) closeSettings(); });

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

  let _loadedSheetTabsId = "";
  let _knownVisibleTabs  = [];

  const checkSheetTabCollision = () => {
    const inStore = el.settingsSheetTab?.value || "";
    const online  = el.settingsSheetOnlineTab?.value || "";
    const summary = el.settingsSheetSummaryTab?.value || "";
    if (!inStore || !online || !summary) return;
    if (summary === inStore || summary === online || inStore === online) {
      el.settingsSheetsStatus.textContent = "Each role should use a distinct tab.";
      el.settingsSheetsStatus.className   = "settings-status settings-status--err";
    } else if (el.settingsSheetsStatus?.textContent === "Each role should use a distinct tab.") {
      el.settingsSheetsStatus.textContent = "";
      el.settingsSheetsStatus.className   = "settings-status";
    }
  };

  const populateSelectWithTabs = (selectEl, visibleTabs, currentValue, missingNote) => {
    if (!selectEl) return;
    const list = [...new Set((visibleTabs || []).filter(Boolean))];
    selectEl.innerHTML = "";
    for (const tabName of list) {
      const opt = document.createElement("option");
      opt.value = tabName;
      opt.textContent = tabName;
      selectEl.appendChild(opt);
    }
    if (currentValue && !list.includes(currentValue)) {
      const opt = document.createElement("option");
      opt.value = currentValue;
      opt.textContent = list.length ? `${currentValue} (${missingNote})` : currentValue;
      selectEl.appendChild(opt);
    }
    if (currentValue) selectEl.value = currentValue;
  };

  const populateSheetTabSelects = visibleTabs => {
    if (Array.isArray(visibleTabs) && visibleTabs.length) {
      _knownVisibleTabs = visibleTabs;
    }
    const tabsToUse  = Array.isArray(visibleTabs) && visibleTabs.length ? visibleTabs : _knownVisibleTabs;
    const inStoreVal = el.settingsSheetTab?.value || app.settingsCfg.posSheetTab || SETTINGS_DEFAULTS.posSheetTab;
    const onlineVal  = el.settingsSheetOnlineTab?.value || app.settingsCfg.posSheetOnlineTab || SETTINGS_DEFAULTS.posSheetOnlineTab;
    const summaryVal = el.settingsSheetSummaryTab?.value || app.settingsCfg.posSheetSummaryTab || SETTINGS_DEFAULTS.posSheetSummaryTab;
    const creditVal    = el.settingsSheetCreditTab?.value    || app.settingsCfg.posSheetCreditTab    || SETTINGS_DEFAULTS.posSheetCreditTab;
    const customersVal = el.settingsSheetCustomersTab?.value || app.settingsCfg.posSheetCustomersTab || SETTINGS_DEFAULTS.posSheetCustomersTab;

    populateSelectWithTabs(el.settingsSheetTab,           tabsToUse, inStoreVal,    "not in sheet");
    populateSelectWithTabs(el.settingsSheetOnlineTab,     tabsToUse, onlineVal,     "will be created");
    populateSelectWithTabs(el.settingsSheetSummaryTab,    tabsToUse, summaryVal,    "will be created");
    populateSelectWithTabs(el.settingsSheetCreditTab,     tabsToUse, creditVal,     "will be created");
    populateSelectWithTabs(el.settingsSheetCustomersTab,  tabsToUse, customersVal,  "will be created");
    checkSheetTabCollision();
  };

  populateSheetTabSelects([]);

  hooks.onSheetsTabsLoaded = (sheetId, visibleTabs) => {
    if (sheetId && sheetId !== (el.settingsSheetId?.value.trim() || app.settingsCfg.posSheetId)) return;
    _loadedSheetTabsId = sheetId || el.settingsSheetId?.value.trim() || "";
    populateSheetTabSelects(visibleTabs);
  };

  async function loadVisibleSheetTabs({ interactive = false, updateStatus = false } = {}) {
    const id = el.settingsSheetId?.value.trim() || app.settingsCfg.posSheetId;
    if (!id) return;
    if (updateStatus) {
      el.settingsSheetsStatus.textContent = "Loading tabs…";
      el.settingsSheetsStatus.className   = "settings-status";
    }
    if (el.settingsRefreshTabs) el.settingsRefreshTabs.disabled = true;
    try {
      const token = await getAuthToken(interactive);
      const info  = await fetchVisibleSheetTabs(id, token);
      _loadedSheetTabsId = id;
      populateSheetTabSelects(info.visibleTabs);
      if (updateStatus) {
        el.settingsSheetsStatus.textContent = `✓ ${info.visibleTabs.length} visible tab${info.visibleTabs.length === 1 ? "" : "s"}`;
        el.settingsSheetsStatus.className   = "settings-status settings-status--ok";
        checkSheetTabCollision();
      }
    } catch (err) {
      if (updateStatus) {
        el.settingsSheetsStatus.textContent = err.status === 404 ? "Spreadsheet not found"
                                            : err.status === 401 ? "Not authorized"
                                            : `Error: ${err.message}`;
        el.settingsSheetsStatus.className   = "settings-status settings-status--err";
      }
    } finally {
      if (el.settingsRefreshTabs) el.settingsRefreshTabs.disabled = false;
    }
  }

  const saveSheetConfig = () => {
    const id         = el.settingsSheetId.value.trim();
    const tab        = el.settingsSheetTab?.value || SETTINGS_DEFAULTS.posSheetTab;
    const onlineTab  = el.settingsSheetOnlineTab?.value || SETTINGS_DEFAULTS.posSheetOnlineTab;
    const summaryTab = el.settingsSheetSummaryTab?.value || SETTINGS_DEFAULTS.posSheetSummaryTab;
    const creditTab    = el.settingsSheetCreditTab?.value    || SETTINGS_DEFAULTS.posSheetCreditTab;
    const customersTab = el.settingsSheetCustomersTab?.value || SETTINGS_DEFAULTS.posSheetCustomersTab;

    app.settingsCfg.posSheetId           = id;
    app.settingsCfg.posSheetTab          = tab;
    app.settingsCfg.posSheetOnlineTab    = onlineTab;
    app.settingsCfg.posSheetSummaryTab   = summaryTab;
    app.settingsCfg.posSheetCreditTab    = creditTab;
    app.settingsCfg.posSheetCustomersTab = customersTab;
    saveSettings({
      posSheetId:           id,
      posSheetTab:          tab,
      posSheetOnlineTab:    onlineTab,
      posSheetSummaryTab:   summaryTab,
      posSheetCreditTab:    creditTab,
      posSheetCustomersTab: customersTab,
    });
    setSheetConfig(id, tab, { onlineTab, summaryTab, creditTab, customersTab });
    checkSheetTabCollision();
    if (!app.sheetsOk) hooks.checkSheetsConnection();
  };

  el.settingsSheetId.addEventListener("blur", () => {
    const prevId = app.settingsCfg.posSheetId;
    saveSheetConfig();
    const nextId = el.settingsSheetId.value.trim();
    if (nextId && nextId !== prevId) {
      _loadedSheetTabsId = "";
      loadVisibleSheetTabs({ interactive: false }).catch(() => {});
    }
  });
  el.settingsSheetTab?.addEventListener("change", saveSheetConfig);
  el.settingsSheetOnlineTab?.addEventListener("change", saveSheetConfig);
  el.settingsSheetSummaryTab?.addEventListener("change", saveSheetConfig);
  el.settingsSheetCreditTab?.addEventListener("change", saveSheetConfig);
  el.settingsSheetCustomersTab?.addEventListener("change", saveSheetConfig);

  el.settingsRefreshTabs?.addEventListener("click", () => {
    saveSheetConfig();
    loadVisibleSheetTabs({ interactive: true, updateStatus: true });
  });

  el.settingsTestSheets.addEventListener("click", async () => {
    saveSheetConfig();
    el.settingsSheetsStatus.textContent = "Testing…";
    el.settingsSheetsStatus.className   = "settings-status";
    el.settingsTestSheets.disabled = true;
    try {
      const token = await getAuthToken(false);
      const info  = await testSheetConnection(
        el.settingsSheetId.value.trim(),
        el.settingsSheetTab?.value || SETTINGS_DEFAULTS.posSheetTab,
        token
      );
      _loadedSheetTabsId = el.settingsSheetId.value.trim();
      populateSheetTabSelects(info.visibleTabs || info.tabs);
      if (info.tabFound) {
        el.settingsSheetsStatus.textContent = `✓ "${info.title}" (${(info.visibleTabs || info.tabs).length} tabs)`;
        el.settingsSheetsStatus.className   = "settings-status settings-status--ok";
        checkSheetTabCollision();
        hooks.markSheetsConnected();
      } else {
        const tabs = (info.visibleTabs || info.tabs).slice(0, 3).join(", ");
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
      if (Array.isArray(res.visibleTabs) && res.visibleTabs.length) {
        _loadedSheetTabsId = el.settingsSheetId?.value.trim() || app.settingsCfg.posSheetId;
        populateSheetTabSelects(res.visibleTabs);
      }
      el.settingsOnlineSheetsStatus.className = "settings-status settings-status--ok";
      el.settingsOnlineSheetsStatus.textContent =
        `✓ +${res.newOrdersCount.toLocaleString()} orders (${res.newRowsCount.toLocaleString()} rows); ` +
        `${res.skippedExisting.toLocaleString()} already synced · ${app.settingsCfg.posSheetSummaryTab || "Summary"} updated`;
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
    if (el.settingsRepriceSkipSealed)          el.settingsRepriceSkipSealed.checked         = Boolean(c.posRepriceSkipSealed ?? SETTINGS_DEFAULTS.posRepriceSkipSealed);
    if (el.settingsRepriceCost)                el.settingsRepriceCost.value                = String(c.posRepriceCost ?? SETTINGS_DEFAULTS.posRepriceCost);
    if (el.settingsRepriceProfit)              el.settingsRepriceProfit.value              = String(c.posRepriceProfit ?? SETTINGS_DEFAULTS.posRepriceProfit);
    if (el.settingsRepriceShipping)            el.settingsRepriceShipping.value            = Number(c.posRepriceShipping ?? SETTINGS_DEFAULTS.posRepriceShipping).toFixed(2);
    if (el.settingsRepriceBuyerShip)           el.settingsRepriceBuyerShip.value           = Number(c.posRepriceBuyerShipping ?? SETTINGS_DEFAULTS.posRepriceBuyerShipping).toFixed(2);
    if (el.settingsRepriceCategory)            el.settingsRepriceCategory.value            = String(c.posRepriceCategory ?? SETTINGS_DEFAULTS.posRepriceCategory);
    if (el.settingsRepriceMinPrice)            el.settingsRepriceMinPrice.value            = Number(c.posRepriceMinPrice ?? SETTINGS_DEFAULTS.posRepriceMinPrice).toFixed(2);
    if (el.settingsRepriceHotCutoff)           el.settingsRepriceHotCutoff.value           = String(c.posRepriceHotCutoff ?? SETTINGS_DEFAULTS.posRepriceHotCutoff);
    if (el.settingsRepriceDeadProfit)          el.settingsRepriceDeadProfit.value          = String(c.posRepriceDeadProfit ?? SETTINGS_DEFAULTS.posRepriceDeadProfit);
    if (el.settingsRepriceMaxDropPct)          el.settingsRepriceMaxDropPct.value          = String(c.posRepriceMaxDropPct ?? SETTINGS_DEFAULTS.posRepriceMaxDropPct);
    if (el.settingsRepriceTrackedThreshold)    el.settingsRepriceTrackedThreshold.value    = String(c.posRepriceTrackedThreshold ?? SETTINGS_DEFAULTS.posRepriceTrackedThreshold);
    if (el.settingsRepriceTrackedShipping)     el.settingsRepriceTrackedShipping.value     = Number(c.posRepriceTrackedShipping ?? SETTINGS_DEFAULTS.posRepriceTrackedShipping).toFixed(2);
    if (el.settingsRepriceSub5CartAvg)         el.settingsRepriceSub5CartAvg.value         = Number(c.posRepriceSub5CartAvg ?? SETTINGS_DEFAULTS.posRepriceSub5CartAvg).toFixed(2);
    if (el.settingsRepriceLiveCheck)           el.settingsRepriceLiveCheck.checked         = Boolean(c.posRepriceLiveCheck ?? SETTINGS_DEFAULTS.posRepriceLiveCheck);
    if (el.settingsRepriceLiveCheckMinMarket)  el.settingsRepriceLiveCheckMinMarket.value = Number(c.posRepriceLiveCheckMinMarket ?? SETTINGS_DEFAULTS.posRepriceLiveCheckMinMarket).toFixed(2);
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

  el.settingsRepriceSkipSealed?.addEventListener("change", () => {
    const v = Boolean(el.settingsRepriceSkipSealed.checked);
    app.settingsCfg.posRepriceSkipSealed = v;
    saveSettings({ posRepriceSkipSealed: v });
  });

  bindNumSetting(el.settingsRepriceCost,                "posRepriceCost",                { min: 0, max: 1, decimals: null });
  bindNumSetting(el.settingsRepriceProfit,              "posRepriceProfit",              { min: 0, max: 5, decimals: null });
  bindNumSetting(el.settingsRepriceShipping,            "posRepriceShipping",            { min: 0, max: 50, decimals: 2 });
  bindNumSetting(el.settingsRepriceBuyerShip,           "posRepriceBuyerShipping",       { min: 0, max: 50, decimals: 2 });
  bindNumSetting(el.settingsRepriceMinPrice,            "posRepriceMinPrice",            { min: 0.01, max: 100, decimals: 2 });
  bindNumSetting(el.settingsRepriceHotCutoff,           "posRepriceHotCutoff",           { min: 1, max: 500, decimals: 0 });
  bindNumSetting(el.settingsRepriceDeadProfit,          "posRepriceDeadProfit",          { min: 0, max: 2, decimals: null });
  bindNumSetting(el.settingsRepriceMaxDropPct,          "posRepriceMaxDropPct",          { min: 0, max: 90, decimals: 0 });
  bindNumSetting(el.settingsRepriceTrackedThreshold,    "posRepriceTrackedThreshold",    { min: 1, max: 500, decimals: 0 });
  bindNumSetting(el.settingsRepriceTrackedShipping,     "posRepriceTrackedShipping",     { min: 0, max: 50, decimals: 2 });
  bindNumSetting(el.settingsRepriceSub5CartAvg,         "posRepriceSub5CartAvg",         { min: 5, max: 35, decimals: 2 });
  bindNumSetting(el.settingsRepriceLiveCheckMinMarket,  "posRepriceLiveCheckMinMarket",  { min: 0, max: 500, decimals: 2 });

  el.settingsRepriceLiveCheck?.addEventListener("change", () => {
    const v = Boolean(el.settingsRepriceLiveCheck.checked);
    app.settingsCfg.posRepriceLiveCheck = v;
    saveSettings({ posRepriceLiveCheck: v });
  });

  el.settingsRepriceCategory?.addEventListener("change", () => {
    const v = el.settingsRepriceCategory.value.trim();
    app.settingsCfg.posRepriceCategory = v;
    saveSettings({ posRepriceCategory: v });
  });

  el.settingsRepriceReset?.addEventListener("click", () => {
    const resetPatch = {
      posRepriceSkipSealed:         SETTINGS_DEFAULTS.posRepriceSkipSealed,
      posRepriceCost:               SETTINGS_DEFAULTS.posRepriceCost,
      posRepriceProfit:             SETTINGS_DEFAULTS.posRepriceProfit,
      posRepriceShipping:           SETTINGS_DEFAULTS.posRepriceShipping,
      posRepriceBuyerShipping:      SETTINGS_DEFAULTS.posRepriceBuyerShipping,
      posRepriceCategory:           SETTINGS_DEFAULTS.posRepriceCategory,
      posRepriceMinPrice:           SETTINGS_DEFAULTS.posRepriceMinPrice,
      posRepriceHotCutoff:          SETTINGS_DEFAULTS.posRepriceHotCutoff,
      posRepriceDeadProfit:         SETTINGS_DEFAULTS.posRepriceDeadProfit,
      posRepriceMaxDropPct:         SETTINGS_DEFAULTS.posRepriceMaxDropPct,
      posRepriceTrackedThreshold:   SETTINGS_DEFAULTS.posRepriceTrackedThreshold,
      posRepriceTrackedShipping:    SETTINGS_DEFAULTS.posRepriceTrackedShipping,
      posRepriceSub5CartAvg:        SETTINGS_DEFAULTS.posRepriceSub5CartAvg,
      posRepriceLiveCheck:          SETTINGS_DEFAULTS.posRepriceLiveCheck,
      posRepriceLiveCheckMinMarket: SETTINGS_DEFAULTS.posRepriceLiveCheckMinMarket,
    };
    Object.assign(app.settingsCfg, resetPatch);
    saveSettings(resetPatch);
    syncRepriceInputs();
  });

  el.settingsRepriceOpenBtn?.addEventListener("click", () => {
    closeSettings();
    hooks.openRepriceModal?.({ autoRun: true });
  });

  /* ── Price-Spike & Banlist Alert settings ──────────────────────── */
  function syncAlertInputs() {
    const c = app.settingsCfg;
    if (el.settingsAlertMinMarket)    el.settingsAlertMinMarket.value    = Number(c.posAlertMinMarket ?? SETTINGS_DEFAULTS.posAlertMinMarket).toFixed(2);
    if (el.settingsAlertSpikePct)     el.settingsAlertSpikePct.value     = String(c.posAlertSpikePct ?? SETTINGS_DEFAULTS.posAlertSpikePct);
    if (el.settingsAlertSpikeDollars) el.settingsAlertSpikeDollars.value = Number(c.posAlertSpikeDollars ?? SETTINGS_DEFAULTS.posAlertSpikeDollars).toFixed(2);
    if (el.settingsAlertBuyoutRatio)  el.settingsAlertBuyoutRatio.value  = Number(c.posAlertBuyoutRatio ?? SETTINGS_DEFAULTS.posAlertBuyoutRatio).toFixed(2);
    if (el.settingsAlertSkipSealed)   el.settingsAlertSkipSealed.checked = Boolean(c.posAlertSkipSealed ?? SETTINGS_DEFAULTS.posAlertSkipSealed);
  }
  syncAlertInputs();

  const bindAlertNum = (inputEl, key, opts) => {
    bindNumSetting(inputEl, key, opts);
    inputEl?.addEventListener("change", () => {
      hooks.onInventoryLoaded?.({ isCached: true });
    });
  };

  bindAlertNum(el.settingsAlertMinMarket,    "posAlertMinMarket",    { min: 0.25, max: 1000, decimals: 2 });
  bindAlertNum(el.settingsAlertSpikePct,     "posAlertSpikePct",     { min: 5, max: 500, decimals: 0 });
  bindAlertNum(el.settingsAlertSpikeDollars, "posAlertSpikeDollars", { min: 0.25, max: 500, decimals: 2 });
  bindAlertNum(el.settingsAlertBuyoutRatio,  "posAlertBuyoutRatio",  { min: 1.1, max: 10, decimals: 2 });

  el.settingsAlertSkipSealed?.addEventListener("change", () => {
    const v = Boolean(el.settingsAlertSkipSealed.checked);
    app.settingsCfg.posAlertSkipSealed = v;
    saveSettings({ posAlertSkipSealed: v });
    hooks.onInventoryLoaded?.({ isCached: true });
  });

  el.settingsAlertReset?.addEventListener("click", () => {
    const patch = {
      posAlertMinMarket:    SETTINGS_DEFAULTS.posAlertMinMarket,
      posAlertSpikePct:     SETTINGS_DEFAULTS.posAlertSpikePct,
      posAlertSpikeDollars: SETTINGS_DEFAULTS.posAlertSpikeDollars,
      posAlertBuyoutRatio:  SETTINGS_DEFAULTS.posAlertBuyoutRatio,
      posAlertSkipSealed:   SETTINGS_DEFAULTS.posAlertSkipSealed,
    };
    Object.assign(app.settingsCfg, patch);
    saveSettings(patch);
    syncAlertInputs();
    hooks.onInventoryLoaded?.({ isCached: true });
  });

  el.settingsAlertOpenBtn?.addEventListener("click", () => {
    closeSettings();
    hooks.openAlertsModal?.();
  });

  /* ── Shopify settings ──────────────────────────────────────────── */
  initShopifySettingsUI(cfg);
}

/* ── Shopify settings block (called by initSettingsUI) ──────────────── */

async function initShopifySettingsUI(cfg) {
  // Show the extension ID in the redirect URI hint.
  const redirectUriEl = document.getElementById("settings-shopify-redirect-uri");
  if (redirectUriEl) {
    redirectUriEl.textContent = `https://${chrome.runtime.id}.chromiumapp.org/`;
  }

  // Restore persisted values into form fields.
  if (el.settingsShopifyEnabled)    el.settingsShopifyEnabled.checked   = Boolean(cfg.posShopifyEnabled);
  if (el.settingsShopifyShop)       el.settingsShopifyShop.value        = cfg.posShopifyShop || "";
  if (el.settingsShopifyClientId)   el.settingsShopifyClientId.value    = cfg.posShopifyClientId || "";
  if (el.settingsShopifyClientSecret) el.settingsShopifyClientSecret.value = cfg.posShopifyClientSecret || "";
  if (el.settingsShopifyLocationId) el.settingsShopifyLocationId.value  = cfg.posShopifyLocationId || "";

  // Load the full token record and configure the runtime module with all
  // credentials so auto-refresh has what it needs.
  const tokenData = await loadShopifyTokenData();
  setShopifyRuntimeConfig({
    shop:         cfg.posShopifyShop         || "",
    clientId:     cfg.posShopifyClientId     || "",
    clientSecret: cfg.posShopifyClientSecret || "",
    tokenData:    tokenData || undefined,
    locationId:   cfg.posShopifyLocationId   || "",
  });

  // Show/hide buttons based on current auth state.
  const updateAuthUI = (isConnected) => {
    if (el.settingsShopifyConnectBtn)    el.settingsShopifyConnectBtn.hidden    = isConnected;
    if (el.settingsShopifyDisconnectBtn) el.settingsShopifyDisconnectBtn.hidden = !isConnected;
    if (el.settingsShopifyTestBtn)       el.settingsShopifyTestBtn.hidden       = !isConnected;
    const locationCard = document.getElementById("settings-shopify-location-card");
    if (locationCard) locationCard.hidden = !isConnected;
  };

  const isConnected = Boolean(tokenData?.accessToken);
  updateAuthUI(isConnected);

  if (isConnected && cfg.posShopifyShop) {
    // Show expiry info so the user knows when re-auth is needed.
    if (tokenData.refreshTokenExpiresAt) {
      const days = Math.round((tokenData.refreshTokenExpiresAt - Date.now()) / 86_400_000);
      setShopifyStatus(days > 0 ? `Connected (re-auth in ~${days} days)` : "Connected", "ok");
    } else {
      setShopifyStatus("Connected", "ok");
    }
  }

  function setShopifyStatus(msg, variant = "") {
    if (!el.settingsShopifyStatus) return;
    el.settingsShopifyStatus.textContent = msg;
    el.settingsShopifyStatus.className   =
      "settings-status" + (variant ? ` settings-status--${variant}` : "");
  }

  // Persist text field changes immediately.
  el.settingsShopifyEnabled?.addEventListener("change", () => {
    const v = Boolean(el.settingsShopifyEnabled.checked);
    app.settingsCfg.posShopifyEnabled = v;
    saveSettings({ posShopifyEnabled: v });
  });

  el.settingsShopifyShop?.addEventListener("change", () => {
    const v = el.settingsShopifyShop.value.trim()
      .replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    el.settingsShopifyShop.value = v;
    app.settingsCfg.posShopifyShop = v;
    saveSettings({ posShopifyShop: v });
    setShopifyRuntimeConfig({ shop: v,
      clientId:     app.settingsCfg.posShopifyClientId     || "",
      clientSecret: app.settingsCfg.posShopifyClientSecret || "" });
  });

  el.settingsShopifyClientId?.addEventListener("change", () => {
    const v = el.settingsShopifyClientId.value.trim();
    app.settingsCfg.posShopifyClientId = v;
    saveSettings({ posShopifyClientId: v });
  });

  el.settingsShopifyClientSecret?.addEventListener("change", () => {
    const v = el.settingsShopifyClientSecret.value.trim();
    app.settingsCfg.posShopifyClientSecret = v;
    saveSettings({ posShopifyClientSecret: v });
  });

  el.settingsShopifyLocationId?.addEventListener("change", () => {
    const v = el.settingsShopifyLocationId.value.trim();
    app.settingsCfg.posShopifyLocationId = v;
    saveSettings({ posShopifyLocationId: v });
    setShopifyRuntimeConfig({ locationId: v,
      shop:         app.settingsCfg.posShopifyShop         || "",
      clientId:     app.settingsCfg.posShopifyClientId     || "",
      clientSecret: app.settingsCfg.posShopifyClientSecret || "" });
  });

  // Sync location select → manual ID field.
  el.settingsShopifyLocationSelect?.addEventListener("change", () => {
    const v = el.settingsShopifyLocationSelect.value;
    if (el.settingsShopifyLocationId) el.settingsShopifyLocationId.value = v;
    app.settingsCfg.posShopifyLocationId = v;
    saveSettings({ posShopifyLocationId: v });
    setShopifyRuntimeConfig({ locationId: v,
      shop:         app.settingsCfg.posShopifyShop         || "",
      clientId:     app.settingsCfg.posShopifyClientId     || "",
      clientSecret: app.settingsCfg.posShopifyClientSecret || "" });
  });

  // Connect button: run OAuth flow.
  el.settingsShopifyConnectBtn?.addEventListener("click", async () => {
    const shop         = el.settingsShopifyShop?.value.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const clientId     = el.settingsShopifyClientId?.value.trim();
    const clientSecret = el.settingsShopifyClientSecret?.value.trim();

    if (!shop)         { setShopifyStatus("Enter your shop domain first.", "err"); return; }
    if (!clientId)     { setShopifyStatus("Enter the Client ID first.", "err"); return; }
    if (!clientSecret) { setShopifyStatus("Enter the Client Secret first.", "err"); return; }

    setShopifyStatus("Authorizing…");
    el.settingsShopifyConnectBtn.disabled = true;
    try {
      const newTokenData = await shopifyConnect({ shop, clientId, clientSecret });
      // Runtime config already updated inside shopifyConnect; persist settings.
      app.settingsCfg.posShopifyShop         = shop;
      app.settingsCfg.posShopifyClientId     = clientId;
      app.settingsCfg.posShopifyClientSecret = clientSecret;
      saveSettings({ posShopifyShop: shop, posShopifyClientId: clientId, posShopifyClientSecret: clientSecret });
      updateAuthUI(true);
      const days = Math.round((newTokenData.refreshTokenExpiresAt - Date.now()) / 86_400_000);
      setShopifyStatus(`Authorized ✓ (re-auth in ~${days} days)`, "ok");
      showToast("Shopify connected successfully.", { variant: "ok" });
    } catch (err) {
      setShopifyStatus(`Authorization failed: ${err.message}`, "err");
    } finally {
      el.settingsShopifyConnectBtn.disabled = false;
    }
  });

  // Disconnect button.
  el.settingsShopifyDisconnectBtn?.addEventListener("click", async () => {
    await shopifyDisconnect();
    updateAuthUI(false);
    setShopifyStatus("Disconnected.");
    showToast("Shopify disconnected.", { variant: "info" });
  });

  // Test connection button.
  el.settingsShopifyTestBtn?.addEventListener("click", async () => {
    setShopifyStatus("Testing…");
    el.settingsShopifyTestBtn.disabled = true;
    try {
      const name = await testShopifyConnection();
      setShopifyStatus(`Connected to: ${name}`, "ok");
    } catch (err) {
      setShopifyStatus(`Connection failed: ${err.message}`, "err");
    } finally {
      el.settingsShopifyTestBtn.disabled = false;
    }
  });

  // Load locations button.
  el.settingsShopifyLocationsLoad?.addEventListener("click", async () => {
    el.settingsShopifyLocationsLoad.disabled = true;
    el.settingsShopifyLocationsLoad.textContent = "Loading…";
    try {
      const locations = await fetchShopifyLocations();
      if (!el.settingsShopifyLocationSelect) return;
      el.settingsShopifyLocationSelect.innerHTML =
        `<option value="">— Shopify default —</option>` +
        locations.map(loc =>
          `<option value="${esc(String(loc.id))}">${esc(loc.name)}</option>`
        ).join("");
      const savedLocId = app.settingsCfg.posShopifyLocationId || "";
      if (savedLocId) el.settingsShopifyLocationSelect.value = savedLocId;
    } catch (err) {
      setShopifyStatus(`Failed to load locations: ${err.message}`, "err");
    } finally {
      el.settingsShopifyLocationsLoad.disabled = false;
      el.settingsShopifyLocationsLoad.textContent = "Load Locations";
    }
  });

  /* ── Backfill section ──────────────────────────────────────────────── */

  // Helper: show the backfill card only when connected.
  const refreshBackfillCard = async () => {
    const isConn = Boolean((await loadShopifyTokenData())?.accessToken);
    if (el.settingsShopifyBackfillCard) el.settingsShopifyBackfillCard.hidden = !isConn;
    if (isConn) await refreshBackfillSummary();
  };

  const refreshBackfillSummary = async () => {
    if (!el.settingsShopifyBackfillSummary) return;
    try {
      const token = await getAuthToken(false);
      if (!token) {
        el.settingsShopifyBackfillSummary.textContent =
          "Google Sheets not authorized — connect Sheets first to see sync status.";
        return;
      }
      const syncedMap = await readShopifySyncedIds(token);
      el.settingsShopifyBackfillSummary.textContent =
        syncedMap.size > 0
          ? `${syncedMap.size} sale${syncedMap.size === 1 ? "" : "s"} already synced to Shopify (tracked in "Shopify Sync" sheet tab).`
          : `No sales synced yet. Sync history is stored in the "Shopify Sync" sheet tab.`;
    } catch {
      el.settingsShopifyBackfillSummary.textContent = "Could not read sync status from sheet.";
    }
  };

  await refreshBackfillCard();

  // Keep a cancel controller so the user can abort mid-run.
  let _backfillAbort = null;

  el.settingsShopifyBackfillBtn?.addEventListener("click", async () => {
    el.settingsShopifyBackfillBtn.disabled = true;
    if (el.settingsShopifyBackfillCancelBtn) el.settingsShopifyBackfillCancelBtn.hidden = false;
    if (el.settingsShopifyBackfillProgressWrap) el.settingsShopifyBackfillProgressWrap.hidden = false;
    if (el.settingsShopifyBackfillErrors)      el.settingsShopifyBackfillErrors.hidden = true;
    if (el.settingsShopifyBackfillProgress)    el.settingsShopifyBackfillProgress.value = 0;
    if (el.settingsShopifyBackfillProgressLbl) el.settingsShopifyBackfillProgressLbl.textContent = "Reading sheet…";

    _backfillAbort = new AbortController();

    try {
      // 1. Get a Google auth token.
      const token = await getAuthToken(false);
      if (!token) throw new Error("Google Sheets not authorized — re-connect in the Sheets tab first.");

      // 2. Read the Online Sales tab.
      const { onlineTab } = getSheetConfig();
      const rows = await sheetsReadTab(onlineTab || "Online Sales", token, { allowMissing: true });
      if (!rows.length) {
        setShopifyStatus("No rows found in the Online Sales tab.", "");
        return;
      }

      // 3. Read the Shopify Sync tab to find already-synced order numbers.
      const syncedMap = await readShopifySyncedIds(token);

      // 4. Parse rows into order objects.
      const orders = parseOnlineOrderRowsToOrders(rows);
      if (!orders.length) {
        setShopifyStatus("No valid orders found in the Online Sales tab.", "");
        return;
      }

      if (el.settingsShopifyBackfillProgressLbl) {
        const pending = orders.filter(o => !syncedMap.has(String(o.orderNumber))).length;
        el.settingsShopifyBackfillProgressLbl.textContent =
          `${orders.length} order${orders.length === 1 ? "" : "s"} in sheet, `
          + `${syncedMap.size} already synced, ${pending} to push. Starting…`;
      }

      // 5. Sync to Shopify with live progress updates.
      const result = await syncOnlineOrdersToShopify({
        orders,
        syncedIds: syncedMap,
        signal: _backfillAbort.signal,
        async onSynced(orderNumber, shopifyOrderNum, shopifyOrderId) {
          await appendShopifySyncEntry(orderNumber, shopifyOrderNum, token, shopifyOrderId);
        },
        onProgress({ done, total, synced, failed, skipped, currentId }) {
          const pct = total > 0 ? Math.round((done / total) * 100) : 0;
          if (el.settingsShopifyBackfillProgress) {
            el.settingsShopifyBackfillProgress.value = pct;
            el.settingsShopifyBackfillProgress.max   = 100;
          }
          const skippedNote = skipped > 0 ? `, ${skipped} already synced` : "";
          if (el.settingsShopifyBackfillProgressLbl) {
            el.settingsShopifyBackfillProgressLbl.textContent = done < total
              ? `Syncing ${done + 1} of ${total}${skippedNote}…`
              : `Done — ${synced} synced, ${failed} failed${skippedNote}.`;
          }
        },
      });

      // 4. Show results.
      const aborted = _backfillAbort.signal.aborted;
      const parts = [
        `${result.synced} sale${result.synced === 1 ? "" : "s"} synced`,
        result.skipped ? `${result.skipped} already synced (skipped)` : null,
        result.failed  ? `${result.failed} failed`                    : null,
        aborted        ? "— cancelled"                                : null,
      ].filter(Boolean).join(", ");

      setShopifyStatus(parts, result.failed ? "warn" : "ok");
      showToast(`Shopify backfill complete: ${parts}.`,
        { variant: result.failed ? "warn" : "ok", durationMs: 7000 });

      if (result.errors.length) {
        const lines = result.errors.slice(0, 10)
          .map(e => `• Sale ${e.id}: ${e.error}`).join("\n");
        if (el.settingsShopifyBackfillErrors) {
          el.settingsShopifyBackfillErrors.textContent =
            `Failed sales:\n${lines}${result.errors.length > 10 ? `\n…and ${result.errors.length - 10} more` : ""}`;
          el.settingsShopifyBackfillErrors.hidden = false;
        }
      }

      await refreshBackfillSummary();

    } catch (err) {
      setShopifyStatus(`Backfill error: ${err.message}`, "err");
      showToast(`Shopify backfill failed: ${err.message}`, { variant: "warn", durationMs: 7000 });
    } finally {
      _backfillAbort = null;
      el.settingsShopifyBackfillBtn.disabled = false;
      if (el.settingsShopifyBackfillCancelBtn) el.settingsShopifyBackfillCancelBtn.hidden = true;
    }
  });

  el.settingsShopifyBackfillCancelBtn?.addEventListener("click", () => {
    _backfillAbort?.abort();
    if (el.settingsShopifyBackfillCancelBtn) el.settingsShopifyBackfillCancelBtn.hidden = true;
    if (el.settingsShopifyBackfillProgressLbl) {
      el.settingsShopifyBackfillProgressLbl.textContent += " (cancelling…)";
    }
  });

  el.settingsShopifyBackfillResetBtn?.addEventListener("click", async () => {
    if (!confirm(
      'Clear the "Shopify Sync" sheet tab? The next backfill will re-push all sheet sales to Shopify.\n\n'
      + 'Note: this will not delete any orders already created in Shopify.'
    )) return;
    try {
      const token = await getAuthToken(false);
      if (!token) { setShopifyStatus("Google Sheets not authorized.", "err"); return; }
      await clearShopifySyncRecords(token);
      await refreshBackfillSummary();
      setShopifyStatus('Sync history cleared — "Shopify Sync" tab reset.', "");
    } catch (err) {
      setShopifyStatus(`Reset failed: ${err.message}`, "err");
    }
  });

  // Also refresh the backfill card whenever the user connects or disconnects.
  const _watchConnect = new MutationObserver(() => refreshBackfillCard());
  if (el.settingsShopifyConnectBtn)    _watchConnect.observe(el.settingsShopifyConnectBtn,    { attributes: true });
  if (el.settingsShopifyDisconnectBtn) _watchConnect.observe(el.settingsShopifyDisconnectBtn, { attributes: true });
}
