/**
 * posState.js — shared POS application state, DOM refs, dynamic product-line
 * metadata (conditions & printings), and small UI/set utilities.
 *
 * Leaf module: imports only from src/api/* so all other UI modules can depend
 * on it without circular imports.
 */
import { placeholderSvgDataUri, toPosFoilType } from "../api/httpHelpers.js";
import { registerBaseConditions } from "../api/pricingApi.js";

/* ── Fallback condition metadata (used only when SKU market price is absent) ── */
export const DEFAULT_CONDITION_META = {
  "Near Mint":         { short: "NM",   mult: 1.00, skuOff: 0 },
  "Lightly Played":    { short: "LP",   mult: 0.90, skuOff: 1 },
  "Moderately Played": { short: "MP",   mult: 0.78, skuOff: 2 },
  "Heavily Played":    { short: "HP",   mult: 0.65, skuOff: 3 },
  "Damaged":           { short: "DMG",  mult: 0.50, skuOff: 4 },
  "Unopened":          { short: "SEAL", mult: 1.00, skuOff: 0 },
};

const STANDARD_SEED_CONDITIONS = [
  "Near Mint", "Lightly Played", "Moderately Played", "Heavily Played", "Damaged",
];

export function shortConditionLabel(condName) {
  const c = String(condName || "").trim();
  if (!c) return "NM";
  if (DEFAULT_CONDITION_META[c]) return DEFAULT_CONDITION_META[c].short;
  const words = c.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return words.map(w => w[0]).join("").toUpperCase().slice(0, 4);
  return c.slice(0, 4).toUpperCase();
}

export function buildConditionEntry(condName) {
  const c = String(condName || "").trim();
  if (DEFAULT_CONDITION_META[c]) return { ...DEFAULT_CONDITION_META[c] };
  return { short: shortConditionLabel(c), mult: 1.0, skuOff: 0 };
}

export function conditionBadgeClass(condName) {
  const short = shortConditionLabel(condName).toLowerCase();
  if (short === "nm")  return "cond-badge cond-badge--nm";
  if (short === "lp")  return "cond-badge cond-badge--lp";
  if (short === "mp")  return "cond-badge cond-badge--mp";
  if (short === "hp")  return "cond-badge cond-badge--hp";
  if (short === "dmg") return "cond-badge cond-badge--dmg";
  return "cond-badge";
}

export function renderConditionBadge(condName) {
  const label = String(condName || "Near Mint").trim() || "Near Mint";
  return `<span class="${conditionBadgeClass(label)}" title="${esc(label)}">${esc(shortConditionLabel(label))}</span>`;
}

/* ── Product-line seed configs (extended dynamically from APIs + CSV) ── */
export const PRODUCT_LINE_CONFIGS = {
  1: {
    label:             "MTG",
    qlProductLineId:   1,
    fallback:          placeholderSvgDataUri("MTG"),
    overridePrintings: false,
    printingConfig: {
      "Normal":              { mult: 1.00, skuOff: 0  },
      "Foil":                { mult: 1.38, skuOff: 10 },
      "Nontraditional Foil": { mult: 1.38, skuOff: 10 },
      "Etched Foil":         { mult: 1.38, skuOff: 0  },
    },
    showSetCode:       true,
    productLineName:   "Magic",
    mpProductLineSlug: "magic",
    categoryId:        1,
    setPlaceholder:    "2XM",
    numPlaceholder:    "0046",
  },
  3: {
    label:             "PKM",
    qlProductLineId:   3,
    fallback:          placeholderSvgDataUri("PKM"),
    overridePrintings: false,
    printingConfig: {
      "Normal":           { mult: 1.00, skuOff: 0 },
      "Reverse Holofoil": { mult: 1.50, skuOff: 0 },
      "Holofoil":         { mult: 1.75, skuOff: 0 },
    },
    showSetCode:       true,
    productLineName:   "Pokemon",
    mpProductLineSlug: "pokemon",
    categoryId:        3,
    setPlaceholder:    "SVI",
    numPlaceholder:    "001",
  },
  4: {
    label:             "ONE",
    qlProductLineId:   4,
    fallback:          placeholderSvgDataUri("ONE"),
    overridePrintings: false,
    printingConfig: {
      "Normal":           { mult: 1.00, skuOff: 0 },
      "Alternate Art":    { mult: 1.50, skuOff: 0 },
      "Jolly Roger Foil": { mult: 1.75, skuOff: 0 },
    },
    showSetCode:       false,
    showFoilSelect:    false,
    productLineName:   "One Piece Card Game",
    categoryId:        68,
    mpProductLineSlug: "one-piece-card-game",
    setPlaceholder:    "OP01",
    numPlaceholder:    "001",
  },
  89: {
    label:             "RFT",
    qlProductLineId:   null,
    fallback:          placeholderSvgDataUri("RFT"),
    overridePrintings: false,
    printingConfig: {
      "Normal":   { mult: 1.00, skuOff: 0 },
      "Foil":     { mult: 1.50, skuOff: 0 },
      "Epic":     { mult: 3.00, skuOff: 0 },
      "Showcase": { mult: 2.00, skuOff: 0 },
      "Rare":     { mult: 1.25, skuOff: 0 },
    },
    showSetCode:       false,
    showFoilSelect:    false,
    productLineName:   "Riftbound League of Legends Trading Card Game",
    mpProductLineSlug: "riftbound-league-of-legends-trading-card-game",
    categoryId:        89,
    setPlaceholder:    "",
    numPlaceholder:    "045/298",
  },
};

export const SETTINGS_DEFAULTS = {
  posTheme:            "light",
  posScannerCollapsed: false,
  posSheetId:          "135zI2id5QMKjwcY_UiB9h2D7AKC960VaaLRtihCmi9w",
  posSheetTab:         "Sheet1",
  posTaxRate:          7,
  posDefaultCond:      "",
  posDefaultFoil:      { "1": "", "3": "", "4": "", "89": "" },
  posDefaultPL:        1,
  posHistPageSize:     10,
  posSellerKey:        "",
  posFoilMults: {
    "1":  { "Foil": 1.38, "Nontraditional Foil": 1.38, "Etched Foil": 1.38 },
    "3":  { "Reverse Holofoil": 1.50, "Holofoil": 1.75 },
    "4":  { "Alternate Art": 1.50, "Jolly Roger Foil": 1.75 },
    "89": { "Foil": 1.50, "Epic": 3.00, "Showcase": 2.00, "Rare": 1.25 },
  },
};

export const MAX_QUEUE = 20;

function makeSeedConditions() {
  const obj = {};
  for (const name of STANDARD_SEED_CONDITIONS) obj[name] = buildConditionEntry(name);
  return obj;
}

export const conditionsByPl = new Map(
  Object.keys(PRODUCT_LINE_CONFIGS).map(id => [Number(id), makeSeedConditions()])
);
export const foilTypesByPl = new Map(
  Object.entries(PRODUCT_LINE_CONFIGS).map(([id, cfg]) => [Number(id), { ...cfg.printingConfig }])
);

/** Mutable runtime state shared across UI modules. */
export const app = {
  nextRowId:       1,
  sessionOk:       false,
  sheetsOk:        false,
  productLineId:   1,
  activeConfig:    PRODUCT_LINE_CONFIGS[1],
  conditions:      makeSeedConditions(),
  foilTypes:       { ...PRODUCT_LINE_CONFIGS[1].printingConfig },
  batchOptions:    [],
  pendingBatchIds: [],
  searchSeq:       0,
  isCheckingOut:   false,
  lastCsv:         "",
  inventory:       new Map(),
  priceCache:      new Map(),
  scryfallSets:    [],
  setCodeByName:   new Map(),
  setNameByCode:   new Map(),
  settingsCfg:     { ...SETTINGS_DEFAULTS },
};

export const state = {
  cameraActive:     false,
  mediaStream:      null,
  scannerCollapsed: false,
  queue:            [],
  isScanningBatch:  false,
  verifyingRowId:   null,
  cart:             [],
};

/** Cross-module callback registry (avoids circular imports). */
export const hooks = {
  renderCart:             () => {},
  updateTotals:           () => {},
  openVerifyModal:        () => {},
  onMetadataChanged:      () => {},
  switchProductLine:      () => {},
  loadInventory:          () => {},
  markSessionExpired:     () => {},
  markSheetsDisconnected: () => {},
  markSheetsConnected:    () => {},
  checkSheetsConnection:  () => {},
};

/* ── DOM references ─────────────────────────────────────────────── */
const $ = id => document.getElementById(id);

export const el = {
  mainLayout:           $("main-layout"),
  scannerSidebar:       $("scanner-sidebar"),
  toggleScannerBtn:     $("toggle-scanner-btn"),
  collapseScannerBtn:   $("collapse-scanner-btn"),
  scannerUnsupported:   $("scanner-unsupported-banner"),
  plQuickTabs:          $("pl-quick-tabs"),
  connectionGateModal:  $("connection-gate-modal"),
  gateTcgpCard:         $("gate-tcgp-card"),
  gateTcgpBadge:        $("gate-tcgp-badge"),
  gateTcgpBody:         $("gate-tcgp-body"),
  gateOpenTcgpBtn:      $("gate-open-tcgp-btn"),
  gateRecheckTcgpBtn:   $("gate-recheck-tcgp-btn"),
  gateTcgpMsg:          $("gate-tcgp-msg"),
  gateSheetsCard:       $("gate-sheets-card"),
  gateSheetsBadge:      $("gate-sheets-badge"),
  gateSheetsBody:       $("gate-sheets-body"),
  gateAuthSheetsBtn:    $("gate-auth-sheets-btn"),
  gateOpenSettingsBtn:  $("gate-open-settings-btn"),
  gateSheetsMsg:        $("gate-sheets-msg"),
  camStatus:            $("cam-status"),
  webcam:               $("webcam"),
  camPlaceholder:       $("cam-placeholder"),
  cameraStage:          $("camera-stage"),
  cardReticle:          $("card-reticle"),
  toggleCamBtn:         $("toggle-cam-btn"),
  captureBtn:           $("capture-btn"),
  queueCount:           $("queue-count"),
  queueThumbs:          $("queue-thumbs"),
  sendBatchBtn:         $("send-batch-btn"),
  clearQueueBtn:        $("clear-queue-btn"),
  inventoryStatus:      $("inventory-status"),
  scannerStatus:        $("scanner-status"),
  creditInput:          $("credit-input"),
  taxInput:             $("tax-input"),
  manualForm:           $("manual-add-form"),
  manualSet:            $("manual-set"),
  manualNum:            $("manual-num"),
  manualName:           $("manual-name"),
  manualFoil:           $("manual-foil"),
  manualFoilWrap:       $("manual-foil-wrap"),
  manualCond:           $("manual-cond"),
  manualStatus:         $("manual-status"),
  manualTray:           $("manual-results-tray"),
  trayTitle:            $("tray-title"),
  traySort:             $("tray-sort"),
  closeTrayBtn:         $("close-tray-btn"),
  manualResultsGrid:    $("manual-results-grid"),
  cartList:             $("cart-list"),
  totalItems:           $("total-items"),
  totalSubtotal:        $("total-subtotal"),
  totalCredit:          $("total-credit"),
  totalTax:             $("total-tax"),
  totalGrand:           $("total-grand"),
  checkoutBtn:          $("checkout-btn"),
  verifyModal:          $("verify-modal"),
  verifyModalTitle:     $("verify-modal-title"),
  closeVerifyBtn:       $("close-verify-btn"),
  verifyForm:           $("verify-form"),
  verifySet:            $("verify-set"),
  verifyNum:            $("verify-num"),
  verifyName:           $("verify-name"),
  verifyFoil:           $("verify-foil"),
  verifyStatus:         $("verify-status"),
  verifyResults:        $("verify-results"),
  checkoutModal:        $("checkout-modal"),
  closeCheckoutX:       $("close-checkout-x"),
  pipelineStatus:       $("pipeline-status"),
  checkoutError:        $("checkout-error"),
  step1:                $("step-1"),
  step2:                $("step-2"),
  step3:                $("step-3"),
  step4:                $("step-4"),
  csvRowCount:          $("csv-row-count"),
  csvPreview:           $("csv-preview"),
  copyCsvBtn:           $("copy-csv-btn"),
  finishCheckoutBtn:    $("finish-checkout-btn"),
  confirmModal:         $("confirm-modal"),
  confirmCancelBtn:     $("confirm-cancel-btn"),
  confirmProceedBtn:    $("confirm-proceed-btn"),
  manualSetWrap:        $("manual-set-wrap"),
  btnTokenToggle:       $("btn-token-toggle"),
  btnInStockToggle:     $("btn-instock-toggle"),
  verifySetWrap:        $("verify-set-wrap"),
  clearCartBtn:         $("clear-cart-btn"),
  settingsBtn:          $("settings-btn"),
  settingsPane:         $("settings-pane"),
  settingsOverlay:      $("settings-overlay"),
  closeSettingsBtn:     $("close-settings-btn"),
  themeDarkBtn:         $("theme-dark-btn"),
  themeLightBtn:        $("theme-light-btn"),
  settingsDefaultPL:    $("settings-default-pl"),
  settingsDefaultCond:  $("settings-default-cond"),
  settingsDefaultFoil:  $("settings-default-foil"),
  settingsTaxRate:      $("settings-tax-rate"),
  settingsSheetId:      $("settings-sheet-id"),
  settingsSheetTab:     $("settings-sheet-tab"),
  settingsTestSheets:   $("settings-test-sheets"),
  settingsSheetsStatus: $("settings-sheets-status"),
  settingsReloadInv:    $("settings-reload-inv"),
  settingsInvStatus:    $("settings-inv-status"),
  settingsSyncImages:   $("settings-sync-images"),
  settingsSyncStatus:   $("settings-sync-status"),
  settingsSellerKey:    $("settings-seller-key"),
  settingsMultsCont:    $("settings-mults-container"),
  settingsHistPageSize: $("settings-hist-page-size"),
};

/* ── Product-line resolution & dynamic metadata merging ─────────── */

export function getRowProductLineConfig(item) {
  if (item?.productLineId != null && PRODUCT_LINE_CONFIGS[item.productLineId]) {
    return PRODUCT_LINE_CONFIGS[item.productLineId];
  }
  if (item?.productLine) {
    const low = String(item.productLine).trim().toLowerCase();
    for (const cfg of Object.values(PRODUCT_LINE_CONFIGS)) {
      if (cfg.productLineName.toLowerCase() === low) return cfg;
    }
  }
  return app.activeConfig;
}

export function getRowProductLineId(item) {
  if (item?.productLineId != null && PRODUCT_LINE_CONFIGS[item.productLineId]) {
    return Number(item.productLineId);
  }
  if (item?.productLine) {
    const low = String(item.productLine).trim().toLowerCase();
    for (const [idStr, cfg] of Object.entries(PRODUCT_LINE_CONFIGS)) {
      if (cfg.productLineName.toLowerCase() === low) return Number(idStr);
    }
  }
  return app.productLineId;
}

export function getConditionsForProductLine(plId) {
  if (plId != null) {
    const id = Number(plId);
    if (conditionsByPl.has(id)) return conditionsByPl.get(id);
  }
  return app.conditions;
}

export function getFoilTypesForProductLine(plId) {
  if (plId != null) {
    const id = Number(plId);
    if (foilTypesByPl.has(id)) return foilTypesByPl.get(id);
    if (PRODUCT_LINE_CONFIGS[id]?.printingConfig) return PRODUCT_LINE_CONFIGS[id].printingConfig;
  }
  return app.foilTypes;
}

export function mergeProductLineMetadata(plId, { conditions = [], printings = [] } = {}) {
  const id  = Number(plId);
  const cfg = PRODUCT_LINE_CONFIGS[id];
  if (!cfg) return false;

  let condChanged = false;
  let foilChanged = false;

  if (conditions.length) {
    const condMap = conditionsByPl.get(id) ?? makeSeedConditions();
    const newlyAdded = [];
    for (const raw of conditions) {
      const name = String(raw || "").trim();
      if (!name || name in condMap) continue;
      condMap[name] = buildConditionEntry(name);
      newlyAdded.push(name);
      condChanged = true;
    }
    conditionsByPl.set(id, condMap);
    if (newlyAdded.length) registerBaseConditions(newlyAdded);
    if (id === app.productLineId) app.conditions = { ...condMap };
  }

  if (printings.length) {
    const foilMap    = foilTypesByPl.get(id) ?? { ...cfg.printingConfig };
    const savedMults = app.settingsCfg?.posFoilMults?.[String(id)] ?? {};
    for (const raw of printings) {
      const name = toPosFoilType(raw);
      if (!name) continue;
      if (!(name in foilMap)) {
        const mult  = Number(savedMults[name]) || cfg.printingConfig?.[name]?.mult || 1.0;
        const entry = { mult, skuOff: cfg.printingConfig?.[name]?.skuOff ?? 0 };
        foilMap[name] = entry;
        cfg.printingConfig[name] = { ...entry };
        foilChanged = true;
      } else if (!(name in cfg.printingConfig)) {
        cfg.printingConfig[name] = { ...foilMap[name] };
      }
    }
    foilTypesByPl.set(id, foilMap);
    if (id === app.productLineId) app.foilTypes = { ...foilMap };
  }

  if (condChanged || foilChanged) {
    hooks.onMetadataChanged({ plId: id, condChanged, foilChanged });
  }
  return condChanged || foilChanged;
}

export function buildConditionOptions(item) {
  const plId = getRowProductLineId(item);
  const base = getConditionsForProductLine(plId);
  const list = item?.availableConditions?.length ? item.availableConditions : Object.keys(base);
  const out  = {};
  for (const name of list) {
    const clean = String(name || "").trim();
    if (clean) out[clean] = base[clean] ?? buildConditionEntry(clean);
  }
  if (item?.condition && !(item.condition in out)) {
    out[item.condition] = base[item.condition] ?? buildConditionEntry(item.condition);
  }
  return Object.keys(out).length ? out : { ...base };
}

export function buildFoilTypes(availableVariants, rowOrPlId = null) {
  const row  = (rowOrPlId && typeof rowOrPlId === "object") ? rowOrPlId : null;
  const plId = rowOrPlId == null ? null : row ? getRowProductLineId(row) : Number(rowOrPlId);
  const base = getFoilTypesForProductLine(plId);
  let out;
  if (!availableVariants?.length) {
    out = { ...base };
  } else {
    const allowed    = [...new Set(availableVariants.map(toPosFoilType))];
    const allowedSet = new Set(allowed);
    out = {};
    for (const [k, v] of Object.entries(base)) {
      if (allowedSet.has(k)) out[k] = v;
    }
    for (const k of allowed) {
      if (!(k in out)) out[k] = { mult: 1.0, skuOff: 0 };
    }
    if (!Object.keys(out).length) out = { ...base };
  }
  if (row?.foilType && !(row.foilType in out)) {
    out[row.foilType] = base[row.foilType] ?? { mult: 1.0, skuOff: 0 };
  }
  return out;
}

/* ── Shared formatting, storage, focus & set helpers ────────────── */

export function roundCents(n) { return Math.round((Number(n) || 0) * 100) / 100; }
export function fmt(n)        { return "$" + (Number(n) || 0).toFixed(2); }
export function esc(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
export function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

export function persistCart() {
  const toSave = state.cart.map(({ _pricingLoading, ...r }) => ({ ...r, flash: false }));
  chrome.storage.session.set({ posCart: toSave }).catch(() => {});
}

export function invalidateRowPriceCache(rowId) {
  const prefix = `${rowId}|`;
  for (const k of app.priceCache.keys()) {
    if (k.startsWith(prefix)) app.priceCache.delete(k);
  }
}

export function markSessionExpired() {
  app.sessionOk = false;
  hooks.markSessionExpired();
}

export function clearManualInputs() {
  el.manualSet.value  = "";
  el.manualNum.value  = "";
  el.manualName.value = "";
}

export function focusManualSearch() {
  el.manualName.focus();
}

export function trapFocus(modalEl) {
  const focusable = modalEl.querySelectorAll(
    'a[href],button:not([disabled]),input,select,textarea,[tabindex]:not([tabindex="-1"])'
  );
  if (!focusable.length) return () => {};
  const first = focusable[0];
  const last  = focusable[focusable.length - 1];
  function handler(e) {
    if (e.key !== "Tab") return;
    if (e.shiftKey) {
      if (document.activeElement === first) { e.preventDefault(); last.focus(); }
    } else if (document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  }
  modalEl.addEventListener("keydown", handler);
  first.focus();
  return () => modalEl.removeEventListener("keydown", handler);
}

export function normSetToken(s) {
  return String(s || "").toLowerCase().replace(/^universes beyond:\s*/i, "").replace(/[^a-z0-9]/g, "");
}

/**
 * True when two items/entries refer to compatible sets (or neither has conflicting set info).
 * Handles Commander ("Modern Horizons 3 Commander" ↔ "Commander: Modern Horizons 3")
 * and Universes Beyond prefixes cleanly.
 */
export function setsCompatible(a, b) {
  const aCode = (a.set || a._setCode || a._tcgSetCode || "").toUpperCase();
  const bCode = (b.set || b._setCode || b._tcgSetCode || "").toUpperCase();
  if (aCode && bCode && aCode === bCode) return true;
  if (aCode && bCode && aCode.length <= 5 && bCode.length <= 5 && aCode !== bCode) {
    const aKnown = app.setNameByCode.has(aCode) || Boolean(a.setCode || a._tcgSetCode);
    const bKnown = app.setNameByCode.has(bCode) || Boolean(b.setCode || b._tcgSetCode);
    if (aKnown && bKnown) return false;
  }

  const stripCmd = s => normSetToken(s).replace(/^commander/, "").replace(/commander$/, "");
  const aName = normSetToken(a.setName);
  const bName = normSetToken(b.setName);
  if (aName && bName) {
    if (aName === bName || aName.includes(bName) || bName.includes(aName)) return true;
    const ac = stripCmd(a.setName), bc = stripCmd(b.setName);
    return Boolean(ac && bc && ac === bc);
  }

  if (aCode && bName) {
    const resolved = normSetToken(app.setNameByCode.get(aCode));
    if (resolved) {
      if (resolved === bName || resolved.includes(bName) || bName.includes(resolved)) return true;
      const rc = stripCmd(app.setNameByCode.get(aCode)), bc = stripCmd(b.setName);
      return Boolean(rc && bc && rc === bc);
    }
  }
  if (bCode && aName) {
    const resolved = normSetToken(app.setNameByCode.get(bCode));
    if (resolved) {
      if (resolved === aName || resolved.includes(aName) || aName.includes(resolved)) return true;
      const rc = stripCmd(app.setNameByCode.get(bCode)), ac = stripCmd(a.setName);
      return Boolean(rc && ac && rc === ac);
    }
  }

  return true;
}
