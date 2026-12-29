/**
 * posState.js — shared POS application state, DOM refs, dynamic product-line
 * metadata (conditions & printings), and small UI/set utilities.
 *
 * Leaf module: imports only from src/api/* so all other UI modules can depend
 * on it without circular imports.
 */
import { placeholderSvgDataUri, toPosFoilType, toTcgVariant } from "../api/httpHelpers.js";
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
    showSetCode:       true,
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
    showSetCode:       true,
    showFoilSelect:    false,
    productLineName:   "Riftbound League of Legends Trading Card Game",
    mpProductLineSlug: "riftbound-league-of-legends-trading-card-game",
    categoryId:        89,
    setPlaceholder:    "OGN",
    numPlaceholder:    "045/298",
  },
};

export const SUPPORTED_MP_SLUGS = Object.values(PRODUCT_LINE_CONFIGS)
  .map(c => c.mpProductLineSlug)
  .filter(Boolean);

export const SUPPORTED_PL_NAMES = Object.values(PRODUCT_LINE_CONFIGS)
  .map(c => c.productLineName)
  .filter(Boolean);

/** Unified "All Products" search config (productLineId = 0, scoped to supported games). */
export const ALL_PRODUCTS_CONFIG = {
  label:             "ALL",
  qlProductLineId:   null,
  fallback:          placeholderSvgDataUri("TCG"),
  overridePrintings: false,
  printingConfig:    { "Normal": { mult: 1.00, skuOff: 0 } },
  showSetCode:       true,
  showFoilSelect:    true,
  productLineName:   "",
  mpProductLineSlug: SUPPORTED_MP_SLUGS,
  categoryId:        0,
  setPlaceholder:    "Set",
  numPlaceholder:    "125/192",
};

export function getProductLineConfigById(plId) {
  const id = Number(plId);
  if (id === 0) return ALL_PRODUCTS_CONFIG;
  return PRODUCT_LINE_CONFIGS[id] || ALL_PRODUCTS_CONFIG;
}

export const SETTINGS_DEFAULTS = {
  posTheme:                "light",
  posScannerCollapsed:     true,
  posSheetId:              "135zI2id5QMKjwcY_UiB9h2D7AKC960VaaLRtihCmi9w",
  posSheetTab:             "In-Store Sales",
  posSheetOnlineTab:       "Online Sales",
  posSheetSummaryTab:      "Summary",
  posSheetCreditTab:       "Store Credit",
  posSheetCustomersTab:    "Customers",
  posSheetBuysTab:         "Card Buys",
  posBuyCashRate:          0.55,
  posBuyCreditRate:        0.70,
  posTaxRate:              7,
  posDefaultCond:          "",
  posDefaultFoil:          { "0": "", "1": "", "3": "", "4": "", "89": "" },
  posDefaultPL:            0,
  posScanPL:               1,
  posHistPageSize:         15,
  posSellerKey:                 "",
  posRepriceCost:               0.55,
  posRepriceProfit:             0.40,
  posRepriceShipping:           0.82,
  posRepriceBuyerShipping:      0.00,
  posRepriceCategory:           "",
  posRepriceMinPrice:           0.15,
  posRepriceSkipSealed:         true,
  posRepriceHotCutoff:          12,
  posRepriceDeadProfit:         0.20,
  posRepriceMaxDropPct:         25,
  posRepriceTrackedThreshold:   50,
  posRepriceTrackedShipping:    10.00,
  posRepriceSub5CartAvg:        10.00,
  posRepriceLiveCheck:          true,
  posRepriceLiveCheckMinMarket: 3.00,
  posAlertMinMarket:            3.00,
  posAlertSpikePct:             35,
  posAlertSpikeDollars:         2.00,
  posAlertBuyoutRatio:          1.50,
  posAlertSkipSealed:           true,
  // Shopify sync settings
  posShopifyEnabled:   false,
  posShopifyShop:      "",   // e.g. "mystore.myshopify.com"
  posShopifyClientId:  "",
  posShopifyClientSecret: "",
  posShopifyLocationId: "",   // optional Shopify location ID
  posFoilMults: {
    "1":  { "Foil": 1.38, "Nontraditional Foil": 1.38, "Etched Foil": 1.38 },
    "3":  { "Reverse Holofoil": 1.50, "Holofoil": 1.75 },
    "4":  { "Alternate Art": 1.50, "Jolly Roger Foil": 1.75 },
    "89": { "Foil": 1.50, "Epic": 3.00, "Showcase": 2.00, "Rare": 1.25 },
  },
};

export const LOCAL_ONLY_SETTINGS_KEYS = Object.freeze([
  "posSheetId",
  "posScannerCollapsed",
  "posShopifyClientSecret",
]);

export const SHARED_SETTINGS_KEYS = Object.freeze(
  Object.keys(SETTINGS_DEFAULTS)
    .filter(k => !LOCAL_ONLY_SETTINGS_KEYS.includes(k))
    .sort()
);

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
  nextRowId:         1,
  sessionOk:         false,
  sheetsOk:          false,
  productLineId:     0,
  activeConfig:      ALL_PRODUCTS_CONFIG,
  scanProductLineId: 1,
  conditions:        makeSeedConditions(),
  foilTypes:         { ...ALL_PRODUCTS_CONFIG.printingConfig },
  batchOptions:      [],
  pendingBatchIds:   [],
  searchSeq:         0,
  isCheckingOut:     false,
  lastCsv:           "",
  inventory:         new Map(),
  priceCache:        new Map(),
  scryfallSets:         [],
  setCodeByName:        new Map(),
  setNameByCode:        new Map(),
  catalogSetsByPl:      new Map(),
  catalogSetNameByCode: new Map(),
  catalogSetCodeByName: new Map(),
  settingsCfg:          { ...SETTINGS_DEFAULTS },
  unshippedOrders:      null,
  inventoryLoadedAt:    0,
  storeCreditCustomer:  null, // null | { id?:string, name:string, phone:string, email?:string, notes?:string, balance?:number }
  buyCustomer:          null, // null | { id?:string, name:string, phone:string, balance?:number }
};

export const state = {
  cameraActive:     false,
  mediaStream:      null,
  scannerCollapsed: true,
  queue:            [],
  isScanningBatch:  false,
  verifyingRowId:   null,
  cart:             [],
  heldCarts:        [],
  buyList:          [],
  heldBuys:         [],
  isBuyMode:        false,
  buyPayoutMethod:  "cash",
  activeView:       "register",
  activeInvTab:     "reprice",
  repriceReturnTo:  false,
};

/** Cross-module callback registry (avoids circular imports). */
export const hooks = {
  renderCart:               () => {},
  updateTotals:             () => {},
  openVerifyModal:          () => {},
  onMetadataChanged:        () => {},
  switchProductLine:        () => {},
  switchScanProductLine:    () => {},
  loadInventory:            () => {},
  startInventoryPolling:    () => {},
  refreshInventoryIfStale:  () => {},
  refreshUnshippedOrders:   () => {},
  startOrdersPolling:       () => {},
  refreshOrdersIfStale:     () => {},
  markSessionExpired:       () => {},
  markSheetsDisconnected:   () => {},
  markSheetsConnected:      () => {},
  checkSheetsConnection:    () => {},
  rerenderSearchTray:       () => {},
  openPriceCheckModal:      () => {},
  refreshOpenPriceCheck:    () => {},
  openStockAdjustModal:     () => {},
  openSettingsTab:          () => {},
  openRepriceModal:         () => {},
  onInventoryLoaded:        () => {},
  onSheetsTabsLoaded:       () => {},
  openDisplaysModal:        () => {},
  refreshDisplaysIfOpen:    () => {},
  openBatchRemoveModal:     () => {},
  refreshBatchRemoveIfOpen: () => {},
  renderCreditCustomerPill: () => {},
  invalidateCustomersCaches:() => {},
  clearStoreCreditCustomer: () => {},
  openCustomersModal:       null,
  refreshSheetsQueueUI:     null,
  pauseGateFocusTrap:       null,
  resumeGateFocusTrap:      null,
  openStoreCreditPicker:    null,
  syncInStockForMode:       null,
  refreshSearchOnFilterChange: null,
  toggleBuyMode:            null,
  setPriceCheckPl:          null,
  switchView:               null,
  // Buy list
  renderBuyList:            () => {},
  updateBuyTotals:          () => {},
  addCardToBuyList:         null,
  openCustomerInWorkspace:  null,
  openRepriceFromSettings:  null,
};

/* ── DOM references ─────────────────────────────────────────────── */
const $ = id => document.getElementById(id);

export const el = {
  // App shell & navigation rail
  appShell:             $("app-shell"),
  appNavRail:           $("app-nav-rail"),
  navRegisterBtn:       $("nav-register-btn"),
  navInventoryBtn:      $("nav-inventory-btn"),
  viewRegister:         $("view-register"),
  viewInventory:        $("view-inventory"),
  mainLayout:           $("main-layout"),
  scannerSidebar:       $("scanner-sidebar"),
  scannerTargetPill:    $("scanner-target-pill"),
  cancelScanBtn:        $("cancel-scan-btn"),
  toggleScannerBtn:     $("toggle-scanner-btn"),
  collapseScannerBtn:   $("collapse-scanner-btn"),
  scannerUnsupported:   $("scanner-unsupported-banner"),
  scannerPlTabs:        $("scanner-pl-tabs"),
  plQuickTabs:          $("pl-quick-tabs"),
  cartCol:              $("cart-col"),
  cartColTitle:         $("cart-col-title"),
  cartCountBadge:       $("cart-count-badge"),
  sellTabCount:         $("sell-tab-count"),
  buyTabCount:          $("buy-tab-count"),
  heldCartsBar:         $("held-carts-bar"),
  holdCartBtn:          $("hold-cart-btn"),
  heldBuysBar:          $("held-buys-bar"),
  holdBuyBtn:           $("hold-buy-btn"),
  scUnlinkedWarn:       $("sc-unlinked-warn"),
  toastStack:           $("toast-stack"),
  pcPlTabs:             $("pc-pl-tabs"),
  pcModeBadge:          $("pc-mode-badge"),
  ordersSortSelect:     $("orders-sort-select"),
  ordersPrintBtn:       $("orders-print-btn"),
  ordersPrintRoot:      $("orders-print-root"),
  ordersPulledCount:    $("orders-pulled-count"),
  ordersResetPulledBtn: $("orders-reset-pulled-btn"),
  ordersCollapseAllBtn: $("orders-collapse-all-btn"),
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
  gateContinueOfflineBtn: $("gate-continue-offline-btn"),
  gateSheetsMsg:        $("gate-sheets-msg"),
  sheetsQueuePill:      $("sheets-queue-pill"),
  sheetsQueuePillText:  $("sheets-queue-pill-text"),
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
  manualForm:           $("manual-add-form"),
  manualSet:            $("manual-set"),
  manualNum:            $("manual-num"),
  manualName:           $("manual-name"),
  manualFoil:           $("manual-foil"),
  manualFoilWrap:       $("manual-foil-wrap"),
  manualCond:           $("manual-cond"),
  manualFilterModeHint: $("manual-filter-mode-hint"),
  manualStatus:         $("manual-status"),
  manualTray:           $("manual-results-tray"),
  trayTitle:            $("tray-title"),
  traySort:             $("tray-sort"),
  closeTrayBtn:         $("close-tray-btn"),
  manualResultsGrid:    $("manual-results-grid"),
  trayFooter:           $("tray-footer"),
  trayLoadMoreBtn:      $("tray-load-more-btn"),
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
  verifyScanPreview:    $("verify-scan-preview"),
  verifyScanImg:        $("verify-scan-img"),
  verifyScanCaption:    $("verify-scan-caption"),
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
  btnInStockToggle:     $("btn-instock-toggle"),
  verifySetWrap:        $("verify-set-wrap"),
  clearCartBtn:         $("clear-cart-btn"),
  settingsBtn:          $("settings-btn"),
  settingsPane:         $("settings-pane"),
  closeSettingsBtn:     $("close-settings-btn"),
  settingsNav:          $("settings-nav"),
  themeDarkBtn:         $("theme-dark-btn"),
  themeLightBtn:        $("theme-light-btn"),
  settingsDefaultPL:    $("settings-default-pl"),
  settingsDefaultCond:  $("settings-default-cond"),
  settingsDefaultFoil:  $("settings-default-foil"),
  settingsTaxRate:      $("settings-tax-rate"),
  settingsSheetId:         $("settings-sheet-id"),
  settingsSheetTab:        $("settings-sheet-tab"),
  settingsSheetOnlineTab:  $("settings-sheet-online-tab"),
  settingsSheetSummaryTab: $("settings-sheet-summary-tab"),
  settingsTestSheets:      $("settings-test-sheets"),
  settingsRefreshTabs:     $("settings-refresh-tabs"),
  settingsSheetsStatus:         $("settings-sheets-status"),
  settingsSyncSharedBtn:        $("settings-sync-shared-btn"),
  settingsSharedSyncStatus:     $("settings-shared-sync-status"),
  settingsSyncOnlineSheets:     $("settings-sync-online-sheets"),
  settingsBackfillOnlineSheets: $("settings-backfill-online-sheets"),
  settingsCancelOnlineSheets:   $("settings-cancel-online-sheets"),
  settingsOnlineSheetsStatus:   $("settings-online-sheets-status"),
  settingsRetryQueueSummary:    $("settings-retry-queue-summary"),
  settingsRetryQueueBtn:        $("settings-retry-queue-btn"),
  settingsRetryQueueStatus:     $("settings-retry-queue-status"),
  settingsReloadInv:    $("settings-reload-inv"),
  settingsInvStatus:    $("settings-inv-status"),
  settingsSyncImages:   $("settings-sync-images"),
  settingsSyncStatus:   $("settings-sync-status"),
  settingsSellerKey:    $("settings-seller-key"),
  settingsMultsCont:    $("settings-mults-container"),
  settingsHistPageSize: $("settings-hist-page-size"),
  // Reprice settings inputs
  settingsRepriceCost:               $("settings-reprice-cost"),
  settingsRepriceProfit:             $("settings-reprice-profit"),
  settingsRepriceShipping:           $("settings-reprice-shipping"),
  settingsRepriceBuyerShip:          $("settings-reprice-buyer-shipping"),
  settingsRepriceCategory:           $("settings-reprice-category"),
  settingsRepriceMinPrice:           $("settings-reprice-min-price"),
  settingsRepriceSkipSealed:         $("settings-reprice-skip-sealed"),
  settingsRepriceHotCutoff:          $("settings-reprice-hot-cutoff"),
  settingsRepriceDeadProfit:         $("settings-reprice-dead-profit"),
  settingsRepriceMaxDropPct:         $("settings-reprice-max-drop-pct"),
  settingsRepriceTrackedThreshold:   $("settings-reprice-tracked-threshold"),
  settingsRepriceTrackedShipping:    $("settings-reprice-tracked-shipping"),
  settingsRepriceSub5CartAvg:        $("settings-reprice-sub5-cart-avg"),
  settingsRepriceLiveCheck:          $("settings-reprice-live-check"),
  settingsRepriceLiveCheckMinMarket: $("settings-reprice-live-check-min-market"),
  settingsRepriceReset:            $("settings-reprice-reset"),
  settingsRepriceOpenBtn:          $("settings-reprice-open-btn"),
  settingsSavedPill:               $("settings-saved-pill"),
  settingsReturnRepriceBtn:        $("settings-return-reprice-btn"),
  // Reprice modal
  repriceBtn:               $("reprice-btn"),
  repriceModal:             $("reprice-modal"),
  closeRepriceBtn:          $("close-reprice-btn"),
  repriceConfigSummary:     $("reprice-config-summary"),
  repriceSummaryLine:       $("reprice-summary-line"),
  repriceEditSettingsBtn:   $("reprice-edit-settings-btn"),
  repriceRunBtn:            $("reprice-run-btn"),
  repriceCancelBtn:         $("reprice-cancel-btn"),
  repriceStatus:            $("reprice-status"),
  repriceError:             $("reprice-error"),
  repriceKpis:              $("reprice-kpis"),
  repriceFilterInput:       $("reprice-filter-input"),
  repriceQuickFilters:      $("reprice-quick-filters"),
  repriceTableWrap:         $("reprice-table-wrap"),
  repriceDownloadBtn:       $("reprice-download-btn"),
  repriceVelocityBtn:       $("reprice-velocity-btn"),
  repriceApplyBtn:          $("reprice-apply-btn"),
  // Reprice apply pipeline modal
  repriceApplyModal:        $("reprice-apply-modal"),
  repriceApplyCloseX:       $("reprice-apply-close-x"),
  repriceApplySummary:      $("reprice-apply-summary"),
  repriceApplyStatus:       $("reprice-apply-status"),
  repriceApplyError:        $("reprice-apply-error"),
  repriceApplyCancelBtn:    $("reprice-apply-cancel-btn"),
  repriceApplyConfirmBtn:   $("reprice-apply-confirm-btn"),
  repriceStep1:             $("reprice-step-1"),
  repriceStep2:             $("reprice-step-2"),
  repriceStep3:             $("reprice-step-3"),
  repriceStep4:             $("reprice-step-4"),
  // Online Orders conflict workspace & nav button
  ordersPill:           $("orders-pill"),
  ordersPillText:       $("orders-pill-text"),
  ordersPillBadge:      $("orders-pill-badge"),
  ordersModal:          $("orders-modal"),
  closeOrdersBtn:       $("close-orders-btn"),
  ordersRefreshBtn:     $("orders-refresh-btn"),
  ordersSearch:         $("orders-search"),
  ordersModalError:     $("orders-modal-error"),
  ordersModalStatus:    $("orders-modal-status"),
  ordersModalList:      $("orders-modal-list"),
  // Quick Price-Check modal
  priceCheckBtn:        $("price-check-btn"),
  priceCheckModal:      $("price-check-modal"),
  closePriceCheckBtn:   $("close-price-check-btn"),
  pcForm:               $("pc-form"),
  pcSetWrap:            $("pc-set-wrap"),
  pcSet:                $("pc-set"),
  pcNum:                $("pc-num"),
  pcName:               $("pc-name"),
  pcClearBtn:           $("pc-clear-btn"),
  pcStatus:             $("pc-status"),
  pcResultsList:        $("pc-results-list"),
  pcDetail:             $("pc-detail"),
  // Edit Inventory modal
  stockAdjustModal:     $("stock-adjust-modal"),
  saCloseBtn:           $("sa-close-btn"),
  saCardSummary:        $("sa-card-summary"),
  saTabAdjust:          $("sa-tab-adjust"),
  saTabRecond:          $("sa-tab-recond"),
  saAdjustPanel:        $("sa-adjust-panel"),
  saRecondPanel:        $("sa-recond-panel"),
  saActualQty:          $("sa-actual-qty"),
  saQuickZero:          $("sa-quick-zero"),
  saQuickDec:           $("sa-quick-dec"),
  saQuickInc:           $("sa-quick-inc"),
  saPrice:              $("sa-price"),
  saMoveQty:            $("sa-move-qty"),
  saMoveDec:            $("sa-move-dec"),
  saMoveInc:            $("sa-move-inc"),
  saMoveMaxHint:        $("sa-move-max-hint"),
  saTargetCond:         $("sa-target-cond"),
  saTargetFoil:         $("sa-target-foil"),
  saTargetPrice:        $("sa-target-price"),
  saTargetHint:         $("sa-target-hint"),
  saPreview:            $("sa-preview"),
  saStatus:             $("sa-status"),
  saError:              $("sa-error"),
  saCsvWrap:            $("sa-csv-wrap"),
  saCsvPreview:         $("sa-csv-preview"),
  saCopyCsvBtn:         $("sa-copy-csv-btn"),
  saSubmitBtn:          $("sa-submit-btn"),
  saDoneBtn:            $("sa-done-btn"),
  saForm:               $("sa-form"),
  // Card Displays modal & header button
  displaysBtn:                  $("displays-btn"),
  displaysModal:                $("displays-modal"),
  displaysSummaryChip:          $("displays-summary-chip"),
  closeDisplaysBtn:             $("close-displays-btn"),
  displaysPlTabs:               $("displays-pl-tabs"),
  displaysMtgBar:               $("displays-mtg-bar"),
  displaysColorPills:           $("displays-color-pills"),
  displaysColorMode:            $("displays-color-mode"),
  displaysSyncColorsBtn:        $("displays-sync-colors-btn"),
  displaysSearch:               $("displays-search"),
  displaysSort:                 $("displays-sort"),
  displaysMinPresets:           $("displays-min-presets"),
  displaysMinPrice:             $("displays-min-price"),
  displaysExcludeSealed:        $("displays-exclude-sealed"),
  displaysStatus:               $("displays-status"),
  displaysError:                $("displays-error"),
  displaysContent:              $("displays-content"),
  displaysPrintBtn:             $("displays-print-btn"),
  displaysExportBtn:            $("displays-export-btn"),
  displaysPrintRoot:            $("displays-print-root"),
  displaysStaplesToggle:        $("displays-staples-toggle"),
  displaysSyncStaplesBtn:       $("displays-sync-staples-btn"),
  displaysStaplesStatus:        $("displays-staples-status"),
  // Prune Inventory modal
  pruneBtn:              $("prune-btn"),
  pruneModal:            $("prune-modal"),
  closePruneBtn:         $("close-prune-btn"),
  pruneGameSelect:       $("prune-game-select"),
  pruneThresholdInput:   $("prune-threshold-input"),
  prunePresetsBar:       $("prune-presets-bar"),
  pruneNoPriceChk:       $("prune-no-price-chk"),
  pruneSearch:           $("prune-search"),
  pruneSort:             $("prune-sort"),
  pruneSummary:          $("prune-summary"),
  pruneContent:          $("prune-content"),
  pruneStatus:           $("prune-status"),
  pruneRemoveBtn:        $("prune-remove-btn"),
  pruneExportBtn:        $("prune-export-btn"),
  prunePrintBtn:         $("prune-print-btn"),
  prunePrintRoot:        $("prune-print-root"),
  // Remove Scan Batch sub-view
  batchRemoveBtn:        $("batch-remove-btn"),
  batchRemoveModal:      $("batch-remove-modal"),
  closeBatchRemoveBtn:   $("close-batch-remove-btn"),
  batchRemoveSelect:     $("batch-remove-select"),
  batchRemoveRefreshBtn: $("batch-remove-refresh-btn"),
  batchRemoveModeBar:    $("batch-remove-mode-bar"),
  batchRemoveFilterBar:  $("batch-remove-filter-bar"),
  batchRemoveSearch:     $("batch-remove-search"),
  batchRemoveError:      $("batch-remove-error"),
  batchRemoveWarning:    $("batch-remove-warning"),
  batchRemoveSummary:    $("batch-remove-summary"),
  batchRemoveContent:    $("batch-remove-content"),
  batchRemoveStatus:     $("batch-remove-status"),
  batchRemoveDeleteChk:  $("batch-remove-delete-chk"),
  batchRemoveExportBtn:  $("batch-remove-export-btn"),
  batchRemoveSubmitBtn:  $("batch-remove-submit-btn"),
  // Manage Customers modal
  customersPill:      $("customers-pill"),
  customersModal:     $("customers-modal"),
  // Store Credit modal
  storeCreditBtn:         $("store-credit-btn"),
  storeCreditModal:       $("store-credit-modal"),
  // Keyboard Shortcuts Help modal
  helpBtn:              $("help-btn"),
  helpModal:            $("help-modal"),
  closeHelpBtn:         $("close-help-btn"),
  toolHelpPopover:      $("tool-help-popover"),
  // Settings — credit / customers / buys tabs
  settingsSheetCreditTab:    $("settings-sheet-credit-tab"),
  settingsSheetCustomersTab: $("settings-sheet-customers-tab"),
  settingsSheetBuysTab:      $("settings-sheet-buys-tab"),
  settingsBuyCashRate:       $("settings-buy-cash-rate"),
  settingsBuyCreditRate:     $("settings-buy-credit-rate"),
  // Buy list panel
  sellModeBtn:               $("sell-mode-btn"),
  buyModeBtn:                $("buy-mode-btn"),
  cartColSellContent:        $("cart-col-sell-content"),
  cartColBuyContent:         $("cart-col-buy-content"),
  buyList:                   $("buy-list"),
  buyTotalItems:             $("buy-total-items"),
  buyTotalMarket:            $("buy-total-market"),
  buyTotalCash:              $("buy-total-cash"),
  buyTotalCredit:            $("buy-total-credit"),
  buyTotalCashItem:          $("buy-total-cash-item"),
  buyTotalCreditItem:        $("buy-total-credit-item"),
  buyPayoutCashBtn:          $("buy-payout-cash-btn"),
  buyPayoutCreditBtn:        $("buy-payout-credit-btn"),
  buyCustomerRow:            $("buy-customer-row"),
  buyCustomerPill:           $("buy-customer-pill"),
  buyCustomerName:           $("buy-customer-name"),
  buyCustomerBalance:        $("buy-customer-balance"),
  buyCustomerClearBtn:       $("buy-customer-clear-btn"),
  buyCustomerLookupBtn:      $("buy-customer-lookup-btn"),
  buyCustomerRequiredHint:   $("buy-customer-required-hint"),
  completeBuyBtn:            $("complete-buy-btn"),
  clearBuyBtn:               $("clear-buy-btn"),
  // Buy pipeline modal
  buyModal:                  $("buy-modal"),
  closeBuyX:                 $("close-buy-x"),
  buyPipelineStatus:         $("buy-pipeline-status"),
  buyError:                  $("buy-error"),
  buyCsvDisclosure:          $("buy-csv-disclosure"),
  buyCsvRowCount:            $("buy-csv-row-count"),
  buyCsvPreview:             $("buy-csv-preview"),
  buyCopyCsvBtn:             $("buy-copy-csv-btn"),
  finishBuyBtn:              $("finish-buy-btn"),
  buySkippedWarning:         $("buy-skipped-warning"),
  // Settings — Shopify tab
  settingsShopifyEnabled:        $("settings-shopify-enabled"),
  settingsShopifyShop:           $("settings-shopify-shop"),
  settingsShopifyClientId:       $("settings-shopify-client-id"),
  settingsShopifyClientSecret:   $("settings-shopify-client-secret"),
  settingsShopifyLocationId:     $("settings-shopify-location-id"),
  settingsShopifyConnectBtn:     $("settings-shopify-connect-btn"),
  settingsShopifyDisconnectBtn:  $("settings-shopify-disconnect-btn"),
  settingsShopifyTestBtn:        $("settings-shopify-test-btn"),
  settingsShopifyStatus:         $("settings-shopify-status"),
  settingsShopifyLocationsLoad:  $("settings-shopify-locations-load"),
  settingsShopifyLocationSelect: $("settings-shopify-location-select"),
  // Settings — Shopify backfill
  settingsShopifyBackfillCard:        $("settings-shopify-backfill-card"),
  settingsShopifyBackfillBtn:         $("settings-shopify-backfill-btn"),
  settingsShopifyBackfillCancelBtn:   $("settings-shopify-backfill-cancel-btn"),
  settingsShopifyBackfillResetBtn:    $("settings-shopify-backfill-reset-btn"),
  settingsShopifyBackfillSummary:     $("settings-shopify-backfill-summary"),
  settingsShopifyBackfillProgressWrap:$("settings-shopify-backfill-progress-wrap"),
  settingsShopifyBackfillProgress:    $("settings-shopify-backfill-progress"),
  settingsShopifyBackfillProgressLbl: $("settings-shopify-backfill-progress-label"),
  settingsShopifyBackfillErrors:      $("settings-shopify-backfill-errors"),
};

/* ── Product-line resolution & dynamic metadata merging ─────────── */

export function resolveProductLineIdFromName(nameOrSlug) {
  const low = String(nameOrSlug || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  if (!low) return 0;
  for (const [idStr, cfg] of Object.entries(PRODUCT_LINE_CONFIGS)) {
    const plName = cfg.productLineName.toLowerCase();
    const plSlug = cfg.mpProductLineSlug.toLowerCase();
    if (low === plName || low === plSlug) return Number(idStr);
  }
  if (low.startsWith("magic"))     return 1;
  if (low.startsWith("pokemon"))   return 3;
  if (low.startsWith("one piece")) return 4;
  if (low.startsWith("riftbound")) return 89;
  return 0;
}

export function getProductLineBadgeLabel(item) {
  const plId = getRowProductLineId(item);
  if (plId && PRODUCT_LINE_CONFIGS[plId]) return PRODUCT_LINE_CONFIGS[plId].label;
  const raw = String(item?.productLine || "").trim();
  if (!raw) return "TCG";
  const words = raw.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return words.map(w => w[0]).join("").toUpperCase().slice(0, 4);
  return raw.slice(0, 4).toUpperCase();
}

export function productLineColorClass(itemOrPlId) {
  const id = (itemOrPlId && typeof itemOrPlId === "object")
    ? getRowProductLineId(itemOrPlId)
    : Number(itemOrPlId);
  if (id === 1)  return "pl--mtg";
  if (id === 3)  return "pl--pkm";
  if (id === 4)  return "pl--one";
  if (id === 89) return "pl--rft";
  if (id === 0)  return "pl--all";
  return "pl--other";
}

export function renderProductLineBadge(item) {
  return `<span class="pl-badge ${productLineColorClass(item)}">${esc(getProductLineBadgeLabel(item))}</span>`;
}

export function getRowProductLineConfig(item) {
  const id = getRowProductLineId(item);
  if (id > 0 && PRODUCT_LINE_CONFIGS[id]) return PRODUCT_LINE_CONFIGS[id];
  if (app.productLineId > 0 && PRODUCT_LINE_CONFIGS[app.productLineId]) {
    return PRODUCT_LINE_CONFIGS[app.productLineId];
  }
  return ALL_PRODUCTS_CONFIG;
}

export function getRowProductLineId(item) {
  const id = Number(item?.productLineId);
  if (id > 0 && PRODUCT_LINE_CONFIGS[id]) return id;
  const bySlug = resolveProductLineIdFromName(item?.productLineUrlName);
  if (bySlug > 0) return bySlug;
  const byName = resolveProductLineIdFromName(item?.productLine);
  if (byName > 0) return byName;
  const catId = Number(item?.categoryId);
  if (catId > 0) {
    for (const [idStr, cfg] of Object.entries(PRODUCT_LINE_CONFIGS)) {
      if (cfg.categoryId === catId) return Number(idStr);
    }
  }
  return app.productLineId > 0 ? app.productLineId : 0;
}

export function getConditionsForProductLine(plId) {
  const id = plId != null ? Number(plId) : app.productLineId;
  if (id === 0) {
    const merged = makeSeedConditions();
    for (const map of conditionsByPl.values()) {
      for (const [k, v] of Object.entries(map)) {
        if (!(k in merged)) merged[k] = v;
      }
    }
    return merged;
  }
  if (conditionsByPl.has(id)) return conditionsByPl.get(id);
  return app.conditions;
}

export function getFoilTypesForProductLine(plId) {
  const id = plId != null ? Number(plId) : app.productLineId;
  if (id === 0) {
    const merged = { "Normal": { mult: 1.00, skuOff: 0 } };
    for (const map of foilTypesByPl.values()) {
      for (const [k, v] of Object.entries(map)) {
        if (!(k in merged)) merged[k] = v;
      }
    }
    return merged;
  }
  if (foilTypesByPl.has(id)) return foilTypesByPl.get(id);
  if (PRODUCT_LINE_CONFIGS[id]?.printingConfig) return PRODUCT_LINE_CONFIGS[id].printingConfig;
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
    if (id === app.productLineId || app.productLineId === 0) {
      app.conditions = { ...getConditionsForProductLine(app.productLineId) };
    }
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
    if (id === app.productLineId || app.productLineId === 0) {
      app.foilTypes = { ...getFoilTypesForProductLine(app.productLineId) };
    }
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

/* ── Shared inline SVG icon registry (stroke-based 24×24 Lucide style) ── */
export const UI_ICONS = {
  dollar:       '<line x1="12" y1="2" x2="12" y2="22"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
  camera:       '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  package:      '<path d="M16.5 9.4 7.55 4.24"/><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.29 7 12 12 20.71 7"/><line x1="12" y1="22" x2="12" y2="12"/>',
  zap:          '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  wrench:       '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  tag:          '<path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/><path d="M7 7h.01"/>',
  layers:       '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  receipt:      '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/>',
  help:         '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  settings:     '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  pin:          '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  pause:        '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>',
  edit:         '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
  trending:     '<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/>',
  flame:        '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
  check:        '<polyline points="20 6 9 17 4 12"/>',
  alert:        '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  x:            '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  rotateCcw:    '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  shoppingCart: '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
  chevronRight: '<polyline points="9 18 15 12 9 6"/>',
  refresh:      '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  sliders:      '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
  bell:         '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  table:        '<path d="M12 3v18"/><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  moon:         '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  sun:          '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  printer:      '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect width="12" height="8" x="6" y="14"/>',
  users:        '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  trash:        '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
};

export function iconSvg(name, cls = "ui-icon") {
  const body = UI_ICONS[name];
  if (!body) return "";
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

/* ── Shared formatting, storage, focus & set helpers ────────────── */

export function roundCents(n) { return Math.round((Number(n) || 0) * 100) / 100; }
export function fmt(n)        { return "$" + (Number(n) || 0).toFixed(2); }
export function esc(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
export function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * Build a TCGplayer product detail URL.
 * Returns null when pid is falsy so callers can fall back to a search URL.
 */
export function buildTcgUrl(pid, { condition = null, foilType = null } = {}) {
  const p = Math.round(Number(pid));
  if (!(p > 0)) return null;
  const params = new URLSearchParams({ Language: "English" });
  if (condition) params.set("Condition", condition);
  if (foilType)  params.set("Printing", toTcgVariant(foilType));
  params.set("page", "1");
  return `https://www.tcgplayer.com/product/${p}?${params}`;
}

export function persistCart() {
  const toSave = state.cart.map(({ _pricingLoading, ...r }) => ({ ...r, flash: false }));
  chrome.storage.session.set({ posCart: toSave }).catch(() => {});
}

export function persistBuyList() {
  const toSave = state.buyList.map(({ _pricingLoading, ...r }) => ({ ...r, flash: false }));
  chrome.storage.session.set({ posBuyList: toSave }).catch(() => {});
}

export function persistHeldCarts() {
  chrome.storage.session.set({ posHeldCarts: state.heldCarts }).catch(() => {});
}

export function persistHeldBuys() {
  chrome.storage.session.set({ posHeldBuys: state.heldBuys }).catch(() => {});
}

/**
 * Displays a floating non-blocking toast in `#toast-stack` with optional action button.
 */
export function showToast(
  message,
  {
    variant     = "info",
    durationMs  = 4000,
    actionLabel = "",
    actionClass = "",
    onAction    = null,
    extraClass  = "",
    isHtml      = false,
  } = {}
) {
  const host = el.toastStack || document.getElementById("toast-stack") || document.body;
  if (!host) return { el: null, dismiss: () => {} };

  const toast = document.createElement("div");
  toast.className = `pos-toast pos-toast--${variant}${extraClass ? ` ${extraClass}` : ""}`;
  toast.setAttribute("role", variant === "error" ? "alert" : "status");

  const msgEl = document.createElement("span");
  msgEl.className = "pos-toast-msg";
  if (isHtml) msgEl.innerHTML = message;
  else msgEl.textContent = String(message ?? "");
  toast.appendChild(msgEl);

  let timer = null;
  const dismiss = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    toast.remove();
  };

  if (actionLabel && typeof onAction === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = actionClass || "pos-toast-action";
    btn.textContent = actionLabel;
    btn.addEventListener("click", () => {
      dismiss();
      onAction();
    });
    toast.appendChild(btn);
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "pos-toast-close";
  closeBtn.setAttribute("aria-label", "Dismiss notification");
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", dismiss);
  toast.appendChild(closeBtn);

  while (host.children.length >= 3) {
    host.firstElementChild?.remove();
  }
  host.appendChild(toast);
  if (durationMs > 0) {
    timer = setTimeout(dismiss, durationMs);
  }
  return { el: toast, dismiss };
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
  const prevFocused = document.activeElement;
  const FOCUSABLE_SEL =
    'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const getFocusable = () =>
    [...modalEl.querySelectorAll(FOCUSABLE_SEL)].filter(
      node => node.offsetParent !== null || node === document.activeElement
    );

  function handler(e) {
    if (e.key !== "Tab") return;
    const focusable = getFocusable();
    if (!focusable.length) return;
    const first = focusable[0];
    const last  = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !modalEl.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !modalEl.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }

  modalEl.addEventListener("keydown", handler);
  const initial = getFocusable();
  if (initial.length) initial[0].focus();

  return () => {
    modalEl.removeEventListener("keydown", handler);
    if (
      prevFocused &&
      typeof prevFocused.focus === "function" &&
      prevFocused.isConnected &&
      prevFocused.getClientRects().length > 0 &&
      !document.querySelector(".modal-backdrop.open")
    ) {
      prevFocused.focus();
    }
  };
}

/* ── Centralized Modal Stack Manager ────────────────────────────── */
const _modalStack = []; // Array<{ modalEl, onClose, canClose, triggerEl, trapCleanup }>

function syncModalStackZIndexes() {
  for (let i = 0; i < _modalStack.length; i++) {
    const entry = _modalStack[i];
    if (!entry?.modalEl) continue;
    if (entry.modalEl.id === "confirm-modal") {
      entry.modalEl.style.zIndex = String(Math.max(1360, 1100 + i * 20 + 20));
    } else if (entry.modalEl.id === "connection-gate-modal") {
      entry.modalEl.style.zIndex = "1250";
    } else {
      entry.modalEl.style.zIndex = String(1100 + i * 20);
    }
  }
}

export function pushModal(modalEl, { onClose = null, canClose = () => true, triggerEl = null } = {}) {
  if (!modalEl) return () => {};
  const existingIdx = _modalStack.findIndex(m => m.modalEl === modalEl);
  if (existingIdx >= 0) {
    const prev = _modalStack.splice(existingIdx, 1)[0];
    prev.trapCleanup?.();
  }
  const prevTop = _modalStack[_modalStack.length - 1];
  if (prevTop?.trapCleanup) {
    prevTop.trapCleanup();
    prevTop.trapCleanup = null;
  }

  const entry = {
    modalEl,
    onClose,
    canClose,
    triggerEl: triggerEl || document.activeElement,
    trapCleanup: null,
  };
  _modalStack.push(entry);
  syncModalStackZIndexes();
  // Create a lightweight focus trap scoped strictly to this modal (without stealing focus restore).
  const FOCUSABLE_SEL =
    'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const installTrap = target => {
    const handler = e => {
      if (e.key !== "Tab") return;
      const focusable = [...target.querySelectorAll(FOCUSABLE_SEL)].filter(
        node => node.offsetParent !== null || node === document.activeElement
      );
      if (!focusable.length) return;
      const first = focusable[0];
      const last  = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !target.contains(active)) { e.preventDefault(); last.focus(); }
      } else if (active === last || !target.contains(active)) {
        e.preventDefault(); first.focus();
      }
    };
    target.addEventListener("keydown", handler);
    return () => target.removeEventListener("keydown", handler);
  };
  entry._installTrap = installTrap;
  entry.trapCleanup = installTrap(modalEl);
  const initial = [...modalEl.querySelectorAll(FOCUSABLE_SEL)].filter(n => n.offsetParent !== null);
  if (initial.length && !modalEl.contains(document.activeElement)) {
    initial[0].focus();
  }
  return () => popModal(modalEl);
}

export function popModal(modalEl) {
  const idx = _modalStack.findIndex(m => m.modalEl === modalEl);
  if (idx < 0) return;
  const entry = _modalStack.splice(idx, 1)[0];
  entry.trapCleanup?.();
  entry.trapCleanup = null;
  if (entry.modalEl) entry.modalEl.style.zIndex = "";
  syncModalStackZIndexes();

  // Re-arm trap on the new topmost modal if any
  const newTop = _modalStack[_modalStack.length - 1];
  if (newTop && !newTop.trapCleanup && newTop._installTrap) {
    newTop.trapCleanup = newTop._installTrap(newTop.modalEl);
  }
  const trig = entry.triggerEl;
  if (trig && typeof trig.focus === "function" && trig.isConnected && trig.getClientRects().length > 0) {
    if (!newTop || newTop.modalEl.contains(trig)) {
      trig.focus();
    } else {
      const fallback = newTop.modalEl.querySelector('button:not([disabled]), input:not([disabled])');
      fallback?.focus();
    }
  }
}

export function hasOpenModal() {
  return _modalStack.length > 0 || Boolean(document.querySelector(".modal-backdrop.open"));
}

export function popTopModal() {
  const top = _modalStack[_modalStack.length - 1];
  if (!top) return false;
  if (typeof top.canClose === "function" && !top.canClose()) return true;
  if (typeof top.onClose === "function") {
    top.onClose();
    return true;
  }
  return false;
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
