import {
  getProductLines,
  getProductLineVariants, buildBatchOptions, MTG_DEFAULT_OPTIONS,
  createScanBatch, getUploadUrls, uploadFileToS3,
  getBatchStatus, getMatchedBatchItems, getUnidentifiedBatchItems,
  deleteScanBatch,
  downloadLiveExportCSV, parseLiveExportCSV,
  buildDeductionCSV, runDeductionPipeline,
  searchSellerInventory, searchInventoryMap, searchMpCatalog,
  scryfallCardLookup, scryfallImageUrl, scryfallSearch, scryfallSetLookup, fetchScryfallSets,
  tcgMarketPriceLookup, tcgSkuMarketPrices,
} from "../api/tcgApi.js";
import { appendSaleToSheets, setSheetConfig, testSheetConnection } from "./sheetsIntegration.js";
import { initHistoryModal }    from "./historyModal.js";

"use strict";

/* ── Per-product-line configuration ────────────────────────────── */
const PRODUCT_LINE_CONFIGS = {
  1: {
    label:            "MTG",
    qlProductLineId:  1,       // ql-api / Roca Vision product line ID
    fallback:         "https://placehold.co/96x134/1c212e/94a3b8?text=MTG",
    // The MTG API collapses Etched/Surge Foil into "Nontraditional Foil", which
    // is too coarse for per-printing pricing.  overridePrintings:true keeps the
    // FOIL_TYPES dropdown driven by printingConfig instead of the API list.
    // PRINT_ID_TO_NAME is still built from the API so SKU lookup works correctly.
    overridePrintings: true,
    printingConfig: {
      "Normal":              { mult:1.00, skuOff:0  },
      "Foil":                { mult:1.38, skuOff:10 },
      "Nontraditional Foil": { mult:1.38, skuOff:10 }
    },
    showSetCode:     true,
    // Must match the "Product Line" column in the live export CSV exactly.
    productLineName: "Magic",
    mpProductLineSlug: "magic",   // mp-search-api.tcgplayer.com productLineName filter value
    categoryId:      1,
    setPlaceholder:  "2XM",
    numPlaceholder:  "0046",
    chips: []
  },
  3: {
    label:            "PKM",
    qlProductLineId:  3,
    fallback:         "https://placehold.co/96x134/1c212e/94a3b8?text=PKM",
    overridePrintings: false,
    printingConfig: {
      "Normal":           { mult:1.00, skuOff:0 },
      "Reverse Holofoil": { mult:1.50, skuOff:0 },
      "Holofoil":         { mult:1.75, skuOff:0 }
    },
    showSetCode:     true,
    // Must match the "Product Line" column in the live export CSV exactly.
    productLineName: "Pokemon",
    mpProductLineSlug: "pokemon",  // mp-search-api.tcgplayer.com productLineName filter value
    categoryId:      3,
    setPlaceholder:  "SVI",
    numPlaceholder:  "001",
    chips: []
  },
  4: {
    label:            "ONE",
    qlProductLineId:  4,
    fallback:         "https://placehold.co/96x134/1c212e/94a3b8?text=ONE",
    // ONE's live API returns "Foil" and "Textured Foil" rather than the product's
    // actual printing names ("Alternate Art", "Jolly Roger Foil"), so we override
    // with the config directly — same reason MTG uses overridePrintings.
    overridePrintings: true,
    printingConfig: {
      "Normal":           { mult:1.00, skuOff:0 },
      "Alternate Art":    { mult:1.50, skuOff:0 },
      "Jolly Roger Foil": { mult:1.75, skuOff:0 }
    },
    showSetCode:     false,
    showFoilSelect:  false,
    productLineName: "One Piece Card Game",
    categoryId:      68,
    // mpProductLineSlug: number-only dash-format searches (e.g. "OP18-081") use the
    // marketplace search API (mp-search-api.tcgplayer.com) which indexes collector
    // numbers directly.  The admin catalog FTS only matches product names, so
    // "OP18-081" only found cards already in the seller's inventory.
    mpProductLineSlug: "one-piece-card-game",
    setPlaceholder:  "OP01",
    numPlaceholder:  "001",
    chips: []
  },
  89: {
    label:            "RFT",
    qlProductLineId:  null,    // Riftbound not yet in Roca Vision ql-api; scanning not supported
    fallback:         "https://placehold.co/96x134/1c212e/94a3b8?text=RFT",
    // Riftbound SKUs are distinct per printing — no sequential skuOff applies.
    // Both Normal and Foil are assigned unique SKU IDs by TCGplayer directly.
    overridePrintings: true,
    // Riftbound uses rarity-based condition tiers in the CSV alongside standard
    // Near Mint / Foil.  Epic, Showcase, and Rare are condition-printing combos
    // TCGplayer assigns to Riftbound premium cards; they appear as the full
    // "Condition" column value (not appended to a base condition like MTG Foil).
    printingConfig: {
      "Normal":   { mult:1.00, skuOff:0 },
      "Foil":     { mult:1.50, skuOff:0 },
      "Epic":     { mult:3.00, skuOff:0 },
      "Showcase": { mult:2.00, skuOff:0 },
      "Rare":     { mult:1.25, skuOff:0 }
    },
    showSetCode:     false,
    showFoilSelect:  false,
    // The productLineName must match the "Product Line" column in the live export CSV exactly.
    // Note: the marketplace API returns "Riftbound: League of Legends Trading Card Game" (with colon)
    // but the live export CSV uses "Riftbound League of Legends Trading Card Game" (no colon).
    productLineName: "Riftbound League of Legends Trading Card Game",
    // mpProductLineSlug: when set, number-only searches use the marketplace search API
    // (mp-search-api.tcgplayer.com) which indexes by collector number, instead of the
    // admin catalog FTS which only searches product names.
    mpProductLineSlug: "riftbound-league-of-legends-trading-card-game",
    categoryId:      89,
    setPlaceholder:  "",
    numPlaceholder:  "045/298",
    chips: []
  }
};

/* ── Constants ─────────────────────────────────────────────────── */
const CONDITIONS = {
  "Near Mint":         { short:"NM",  mult:1.00, skuOff:0  },
  "Lightly Played":    { short:"LP",  mult:0.90, skuOff:1  },
  "Moderately Played": { short:"MP",  mult:0.78, skuOff:2  },
  "Heavily Played":    { short:"HP",  mult:0.65, skuOff:3  },
  "Damaged":           { short:"DMG", mult:0.50, skuOff:4  }
};
// FOIL_TYPES is re-assigned on product-line switch; initialised to MTG fallback.
let FOIL_TYPES = { ...PRODUCT_LINE_CONFIGS[1].printingConfig };
const MAX_QUEUE = 20;

/**
 * Builds a foilTypes map for a cart row.
 * If availableVariants is provided (from the TCGplayer details API), only include
 * printing options that the product actually has — e.g. if a card is Normal-only,
 * foil options are excluded so the user can't accidentally select them.
 * Falls back to the full FOIL_TYPES for the active product line.
 */
function buildFoilTypes(availableVariants) {
  if (!availableVariants?.length) return { ...FOIL_TYPES };
  // Map TCGplayer variant names → POS foilType keys
  // TCGplayer: "Normal", "Foil", "Etched", "Reverse Holofoil", "Holofoil", etc.
  const variantToPOS = {
    "Normal":          "Normal",
    "Foil":            "Foil",
    "Etched":          "Etched Foil",
    "Surge Foil":      "Surge Foil",
    "Reverse Holofoil":"Reverse Holofoil",
    "Holofoil":        "Holofoil",
  };
  const allowed = new Set(availableVariants.map(v => variantToPOS[v] ?? v));
  const filtered = {};
  for (const [k, v] of Object.entries(FOIL_TYPES)) {
    if (allowed.has(k)) filtered[k] = v;
  }
  // Always fall back to full FOIL_TYPES if nothing matched (unknown variant names)
  return Object.keys(filtered).length ? filtered : { ...FOIL_TYPES };
}

function computeSku(baseSku, foilType, condition) {
  if (Number(baseSku) !== 0) return Number(baseSku);
  return (FOIL_TYPES[foilType]?.skuOff ?? 0) + (CONDITIONS[condition]?.skuOff ?? 0);
}
function adjPrice(base, foilType, condition) {
  if (!base) return 0;
  return Math.max(0.01, +( base * (FOIL_TYPES[foilType]?.mult ?? 1) * (CONDITIONS[condition]?.mult ?? 1) ).toFixed(2));
}
function fmt(n) { return "$" + (Number(n)||0).toFixed(2); }
function esc(s) {
  return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ── State ─────────────────────────────────────────────────────── */
let nextRowId   = 1;
let sessionOk   = false;
let _verifyTrapCleanup   = null;
let _checkoutTrapCleanup = null;
let productLineId = 1;          // Magic: The Gathering (see PRODUCT_LINE_CONFIGS)
let activeConfig  = PRODUCT_LINE_CONFIGS[1];
let batchOptions  = [];         // ql-api batch creation options (fetched at startup)
let pendingBatchIds = [];       // all Roca Vision batch IDs created this session, for cleanup
let _searchSeq      = 0;        // incremented on each new manual search to cancel stale ones
let lastCsv       = "";
// productConditionId (string) → { qty: number, price: number }
let inventory     = new Map();  // populated from Live Export CSV at startup
// Scryfall sets catalogue — loaded at startup, used for set-code resolution and typeahead.
let scryfallSets    = [];          // [{code, name, type}], all MTG sets
let setCodeByName   = new Map();   // name.toLowerCase() → "LTR"
let setNameByCode   = new Map();   // "LTR" → "The Lord of the Rings: Tales of Middle-earth"

// resolvePrice cache — keyed by "rowId|condition|foilType", cleared when inventory changes
const _priceCache = new Map();

const state = {
  cameraActive: false,
  mediaStream:  null,
  queue:        [],             // {id, label, thumbImgUrl, file}
  isScanningBatch: false,
  verifyingRowId: null,
  cart: []
};

function persistCart() {
  // Strip the flash flag before saving; File objects in state.queue are not in cart.
  const toSave = state.cart.map(r => ({ ...r, flash: false }));
  chrome.storage.session.set({ posCart: toSave }).catch(() => {});
}

/* ── DOM refs ───────────────────────────────────────────────────── */
const el = {
  sessionPill:    document.getElementById("session-pill"),
  sessionPillTxt: document.getElementById("session-pill-text"),
  productLinePill: document.getElementById("product-line-pill"),
  productLineTxt:  document.getElementById("product-line-text"),
  camStatus:      document.getElementById("cam-status"),
  webcam:         document.getElementById("webcam"),
  camPlaceholder: document.getElementById("cam-placeholder"),
  cameraStage:    document.getElementById("camera-stage"),
  cardReticle:    document.getElementById("card-reticle"),
  toggleCamBtn:   document.getElementById("toggle-cam-btn"),
  captureBtn:     document.getElementById("capture-btn"),
  queueCount:     document.getElementById("queue-count"),
  queueThumbs:    document.getElementById("queue-thumbs"),
  sendBatchBtn:   document.getElementById("send-batch-btn"),
  clearQueueBtn:  document.getElementById("clear-queue-btn"),
  inventoryStatus: document.getElementById("inventory-status"),
  scannerStatus:  document.getElementById("scanner-status"),
  creditInput:    document.getElementById("credit-input"),
  taxInput:       document.getElementById("tax-input"),
  manualForm:     document.getElementById("manual-add-form"),
  manualSet:      document.getElementById("manual-set"),
  manualNum:      document.getElementById("manual-num"),
  manualName:     document.getElementById("manual-name"),
  manualFoil:     document.getElementById("manual-foil"),
  manualFoilWrap: document.getElementById("manual-foil-wrap"),
  manualCond:     document.getElementById("manual-cond"),
  manualStatus:   document.getElementById("manual-status"),
  manualTray:     document.getElementById("manual-results-tray"),
  trayTitle:      document.getElementById("tray-title"),
  traySort:       document.getElementById("tray-sort"),
  closeTrayBtn:   document.getElementById("close-tray-btn"),
  manualResultsGrid: document.getElementById("manual-results-grid"),
  cartList:       document.getElementById("cart-list"),
  totalItems:     document.getElementById("total-items"),
  totalSubtotal:  document.getElementById("total-subtotal"),
  totalCredit:    document.getElementById("total-credit"),
  totalTax:       document.getElementById("total-tax"),
  totalGrand:     document.getElementById("total-grand"),
  checkoutBtn:    document.getElementById("checkout-btn"),
  verifyModal:    document.getElementById("verify-modal"),
  verifyModalTitle: document.getElementById("verify-modal-title"),
  closeVerifyBtn: document.getElementById("close-verify-btn"),
  verifyForm:     document.getElementById("verify-form"),
  verifySet:      document.getElementById("verify-set"),
  verifyNum:      document.getElementById("verify-num"),
  verifyName:     document.getElementById("verify-name"),
  verifyFoil:     document.getElementById("verify-foil"),
  verifyStatus:   document.getElementById("verify-status"),
  verifyResults:  document.getElementById("verify-results"),
  checkoutModal:  document.getElementById("checkout-modal"),
  closeCheckoutX: document.getElementById("close-checkout-x"),
  pipelineStatus: document.getElementById("pipeline-status"),
  checkoutError:  document.getElementById("checkout-error"),
  step1: document.getElementById("step-1"),
  step2: document.getElementById("step-2"),
  step3: document.getElementById("step-3"),
  step4: document.getElementById("step-4"),
  csvRowCount:    document.getElementById("csv-row-count"),
  csvPreview:     document.getElementById("csv-preview"),
  copyCsvBtn:        document.getElementById("copy-csv-btn"),
  finishCheckoutBtn: document.getElementById("finish-checkout-btn"),
  confirmModal:      document.getElementById("confirm-modal"),
  confirmCancelBtn:  document.getElementById("confirm-cancel-btn"),
  confirmProceedBtn: document.getElementById("confirm-proceed-btn"),
  chipsContainer:    document.getElementById("chip-container"),
  manualSetWrap:     document.getElementById("manual-set-wrap"),
  btnTokenToggle:    document.getElementById("btn-token-toggle"),
  btnInStockToggle:  document.getElementById("btn-instock-toggle"),
  verifySetWrap:     document.getElementById("verify-set-wrap"),
  clearCartBtn:      document.getElementById("clear-cart-btn"),
  settingsBtn:       document.getElementById("settings-btn"),
  settingsPane:      document.getElementById("settings-pane"),
  settingsOverlay:   document.getElementById("settings-overlay"),
  closeSettingsBtn:  document.getElementById("close-settings-btn"),
  themeDarkBtn:      document.getElementById("theme-dark-btn"),
  themeLightBtn:     document.getElementById("theme-light-btn"),
  // ── Settings controls ──
  settingsDefaultPL:   document.getElementById("settings-default-pl"),
  settingsDefaultCond: document.getElementById("settings-default-cond"),
  settingsDefaultFoil: document.getElementById("settings-default-foil"),
  settingsTaxRate:     document.getElementById("settings-tax-rate"),
  settingsSheetId:     document.getElementById("settings-sheet-id"),
  settingsSheetTab:    document.getElementById("settings-sheet-tab"),
  settingsTestSheets:  document.getElementById("settings-test-sheets"),
  settingsSheetsStatus:document.getElementById("settings-sheets-status"),
  settingsReloadInv:   document.getElementById("settings-reload-inv"),
  settingsInvStatus:   document.getElementById("settings-inv-status"),
  settingsSellerKey:   document.getElementById("settings-seller-key"),
  settingsMultsCont:   document.getElementById("settings-mults-container"),
  settingsHistPageSize:document.getElementById("settings-hist-page-size"),
};

// ── Focus trap for modals ────────────────────────────────────────────
function trapFocus(modalEl) {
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
    } else {
      if (document.activeElement === last)  { e.preventDefault(); first.focus(); }
    }
  }
  modalEl.addEventListener("keydown", handler);
  first.focus();
  return () => modalEl.removeEventListener("keydown", handler);
}

/* ── Card hover preview ─────────────────────────────────────────────────── */
{
  const previewEl  = document.getElementById("card-preview");
  const previewImg = document.getElementById("card-preview-img");

  // Returns the img element if it is a card thumbnail, otherwise null.
  function cardImgFromTarget(t) {
    if (t.tagName !== "IMG") return null;
    if (t.classList.contains("card-img-fallback")) return t;
    if (t.closest(".card-art")) return t;
    return null;
  }

  // Upgrade to the largest available source resolution.
  // TCGplayer's API vends Image200 / Image75 / Image400 — there is no _1000w
  // variant on their CDN and requesting it returns 403.  Use _400w as the
  // hover-preview target and step down to _200w as the fallback so the error
  // handler has somewhere meaningful to go without re-requesting the same URL.
  function getLargeSrc(src) {
    if (!src) return src;
    if (src.includes("tcgplayer-cdn"))     return src.replace(/_\d+w\./, "_400w.");
    if (src.includes("cards.scryfall.io")) return src.replace("/small/", "/normal/");
    return src;
  }

  function getFallbackSrc(src) {
    if (!src) return src;
    if (src.includes("tcgplayer-cdn")) return src.replace(/_\d+w\./, "_200w.");
    return src;
  }

  function positionPreview(clientX, clientY) {
    const pw = 360, ph = 504, margin = 14;
    const x  = (clientX + margin + pw > window.innerWidth)
      ? clientX - pw - margin
      : clientX + margin;
    const y  = Math.max(8, Math.min(clientY - ph / 2, window.innerHeight - ph - 8));
    previewEl.style.left = x + "px";
    previewEl.style.top  = y + "px";
  }

  previewImg.addEventListener("error", () => {
    const fb = previewImg.dataset.fallback;
    if (fb && previewImg.src !== fb) previewImg.src = fb;
  });

  document.addEventListener("mouseover", e => {
    const img = cardImgFromTarget(e.target);
    if (!img || !img.src || img.src.includes("placehold.co")) {
      previewEl.style.display = "none";
      return;
    }
    previewImg.src           = getLargeSrc(img.src);
    previewImg.dataset.fallback = getFallbackSrc(img.src);
    previewEl.style.display  = "block";
    positionPreview(e.clientX, e.clientY);
  }, true);

  document.addEventListener("mouseout", e => {
    if (cardImgFromTarget(e.target)) previewEl.style.display = "none";
  }, true);

  document.addEventListener("mousemove", e => {
    if (previewEl.style.display !== "none") positionPreview(e.clientX, e.clientY);
  });
}

/* ── Delegated image-error handler (MV3 CSP forbids onerror= attributes) ── */
document.addEventListener("error", e => {
  if (e.target.tagName === "IMG" && e.target.classList.contains("card-img-fallback")) {
    e.target.src = activeConfig?.fallback ||
                   "https://placehold.co/96x134/1c212e/94a3b8?text=TCG";
    e.target.onerror = null; // prevent loops if fallback also fails
  }
}, true /* capture — error doesn't bubble */);

/* ── Build FOIL_TYPES from product-line variants ────────────────────────── */
function applyVariants(variants, cfg) {
  const printOpt = variants?.options?.find(o =>
    o.title?.toLowerCase() === "printing");

  if (cfg.overridePrintings || !printOpt?.values?.length) {
    // Use printingConfig directly for FOIL_TYPES (e.g. MTG, where the API
    // collapses Etched/Surge Foil into "Nontraditional Foil").
    FOIL_TYPES = { ...cfg.printingConfig };
  } else {
    // Build FOIL_TYPES from API printing names; printingConfig supplies mult/skuOff.
    FOIL_TYPES = {};
    for (const v of printOpt.values) {
      FOIL_TYPES[v.description] = cfg.printingConfig?.[v.description] ?? { mult:1.0, skuOff:0 };
    }
  }
}

/* ── Session check ──────────────────────────────────────────────── */
async function checkSession() {
  try {
    // A lightweight ql-api call that always returns 200 when logged in
    const lines = await getProductLines();
    if (Array.isArray(lines) && lines.length) {
      sessionOk = true;
      el.sessionPill.classList.remove("expired");
      el.sessionPillTxt.textContent = "Seller Portal Connected";
      // Reflect the active product line label from the API
      const match = lines.find(l => l.id === productLineId);
      el.productLineTxt.textContent = match?.label || activeConfig.label;
    } else {
      throw new Error("empty");
    }
  } catch {
    sessionOk = false;
    el.sessionPill.classList.add("expired");
    el.sessionPillTxt.textContent = "Session Expired — Click to Re-Auth";
  }
}

el.sessionPill.addEventListener("click", async () => {
  if (!sessionOk) {
    chrome.tabs.create({ url: "https://store.tcgplayer.com/admin" });
    el.scannerStatus.textContent = "Opened Seller Portal — log in and return to this tab.";
    // Poll for re-authentication every 8 seconds (up to ~3 minutes)
    let attempts = 0;
    const maxAttempts = 22;
    const poll = setInterval(async () => {
      attempts++;
      try {
        await checkSession();
        if (sessionOk) {
          clearInterval(poll);
          el.inventoryStatus.textContent = "Re-authenticated.";
          el.scannerStatus.textContent = "Session restored — reloading inventory…";
          loadInventory();
        } else if (attempts >= maxAttempts) {
          clearInterval(poll);
          el.scannerStatus.textContent = "Auto-check stopped. Click the pill again after logging in.";
        }
      } catch { /* ignore poll errors */ }
    }, 8000);
  }
});

/* ── Product-line switching ─────────────────────────────────────── */

/** Repopulate both foil-type <select> elements from the active FOIL_TYPES map. */
function updateFoilSelects() {
  const opts = `<option value="">Any</option>` +
    Object.keys(FOIL_TYPES).map(f => `<option>${esc(f)}</option>`).join("");
  el.manualFoil.innerHTML = opts;
  el.verifyFoil.innerHTML = opts;
}

/** Rebuild the quick-chip strip from PRODUCT_LINE_CONFIGS[productLineId].chips. */
function updateChips() {
  if (!el.chipsContainer) return;
  const chips = activeConfig.chips ?? [];
  if (!chips.length) {
    el.chipsContainer.style.display = "none";
    return;
  }
  el.chipsContainer.style.display = "";
  el.chipsContainer.innerHTML = chips.map(c =>
    `<span class="chip" data-set="${esc(c.set)}" data-num="${esc(c.num)}">${esc(c.label)}</span>`
  ).join("");
}

/**
 * Switch the active product line.  Reloads batch options, FOIL_TYPES,
 * and input placeholders.  Existing cart items are unaffected — each
 * row carries its own foilTypes snapshot from when it was added.
 * PRINT_ID_TO_NAME and updates all relevant UI elements.
 */
async function switchProductLine(newId) {
  const cfg = PRODUCT_LINE_CONFIGS[newId];
  if (!cfg) return;

  productLineId = newId;
  activeConfig  = cfg;

  el.productLineTxt.textContent = cfg.label;

  // Show/hide the Set Code field — not used for ONE catalog search
  const showSet = cfg.showSetCode === true;
  el.manualSetWrap.style.display = showSet ? "" : "none";
  el.verifySetWrap.style.display = showSet ? "" : "none";
  el.manualForm.style.gridTemplateColumns = showSet
    ? "" : "84px 1fr 118px 140px 72px 80px 56px";

  // Show/hide the Printing (foil) field — not applicable for ONE and Riftbound
  const showFoil = cfg.showFoilSelect !== false;
  if (el.manualFoilWrap) el.manualFoilWrap.style.display = showFoil ? "" : "none";
  if (!showFoil) el.manualFoil.value = "";   // clear so it never filters inventory

  // Token toggle only applies to MTG
  const tokenField = document.getElementById("token-toggle-field");
  if (tokenField) tokenField.style.display = (newId === 1) ? "" : "none";

  // Update set/num placeholders
  el.manualSet.placeholder = cfg.setPlaceholder;
  el.manualNum.placeholder = cfg.numPlaceholder;
  el.verifySet.placeholder  = cfg.setPlaceholder;
  el.verifyNum.placeholder  = cfg.numPlaceholder;

  // Reload batch options + build FOIL_TYPES/PRINT_ID_TO_NAME from API
  if (cfg.qlProductLineId != null) {
    try {
      const variants = await getProductLineVariants(cfg.qlProductLineId);
      batchOptions   = buildBatchOptions(variants);
      applyVariants(variants, cfg);
    } catch {
      batchOptions = [];
      applyVariants(null, cfg);
    }
  } else {
    // No ql-api support (e.g. Riftbound) — skip batch options, use config fallback
    batchOptions = [];
    applyVariants(null, cfg);
  }

  updateFoilSelects();
  updateChips();
  _priceCache.clear();

  renderCart();
  el.scannerStatus.textContent = `Switched to ${cfg.label}. Ready.`;
}

{
  const switcher   = document.getElementById("pl-switcher");
  const dropdown   = document.getElementById("pl-dropdown");
  const pill       = el.productLinePill;

  function openDropdown() {
    // Mark active option
    dropdown.querySelectorAll(".pl-option").forEach(opt => {
      opt.classList.toggle("active", Number(opt.dataset.plid) === productLineId);
    });
    dropdown.classList.add("open");
    pill.setAttribute("aria-expanded", "true");
  }
  function closeDropdown() {
    dropdown.classList.remove("open");
    pill.setAttribute("aria-expanded", "false");
  }

  pill.addEventListener("click", e => {
    e.stopPropagation();
    dropdown.classList.contains("open") ? closeDropdown() : openDropdown();
  });

  dropdown.addEventListener("click", async e => {
    const opt = e.target.closest(".pl-option");
    if (!opt) return;
    closeDropdown();
    const newId = Number(opt.dataset.plid);
    if (newId === productLineId) return;

    // Warn before switching when the cart has items.  Using the styled modal
    // (not window.confirm) keeps the browser — and CDP — non-blocking.
    if (state.cart.length > 0) {
      const newCfg = PRODUCT_LINE_CONFIGS[newId];
      const bodyHtml =
        `Switch to <strong>${newCfg?.label ?? newId}</strong>?<br><br>` +
        `Your ${state.cart.length} cart item(s) will remain but may not price ` +
        `correctly under the new product line.`;
      const ok = await showConfirmModal(bodyHtml,
        { title: "Switch Product Line", proceedLabel: "Switch" });
      if (!ok) return;
    }
    await switchProductLine(newId);
  });

  document.addEventListener("click", () => closeDropdown());
}

/* ── Webcam & capture ───────────────────────────────────────────── */
async function toggleCamera() {
  if (state.cameraActive) { stopCamera(); return; }
  if (!navigator.mediaDevices?.getUserMedia) {
    el.scannerStatus.textContent = "Webcam API unavailable — press Space for a simulated frame.";
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode:"environment", width:{ideal:1280}, height:{ideal:1920} }, audio:false
    });
    state.mediaStream = stream;
    state.cameraActive = true;
    el.webcam.srcObject = stream;
    el.webcam.style.display = "block";
    el.camPlaceholder.style.display = "none";
    el.cardReticle.style.display    = "";
    el.toggleCamBtn.textContent = "Disable Camera";
    el.camStatus.textContent = "Live";
    el.scannerStatus.textContent = "Webcam active. Fit card inside the brackets, then press Space.";
  } catch {
    el.scannerStatus.textContent = "Camera denied — press Space for simulated frames.";
  }
}

function stopCamera() {
  state.mediaStream?.getTracks().forEach(t => t.stop());
  state.mediaStream = null;
  state.cameraActive = false;
  el.webcam.srcObject = null;
  el.webcam.style.display    = "none";
  el.camPlaceholder.style.display = "";
  el.cardReticle.style.display    = "none";
  el.toggleCamBtn.textContent = "Enable Camera";
  el.camStatus.textContent = "Standby";
}

/**
 * Captures the webcam frame cropped to exactly the reticle bounding box.
 *
 * object-fit:cover math:
 *   The video is scaled so that it covers the entire stage, potentially
 *   clipping left/right or top/bottom. We reverse that transform to map
 *   the reticle's display-coordinate rectangle back into source-video pixels.
 */
function captureFrame() {
  if (state.isScanningBatch) return;
  if (state.queue.length >= MAX_QUEUE) {
    el.scannerStatus.textContent = "Queue full (20/20). Send batch first.";
    return;
  }
  const idx = state.queue.length + 1;
  let thumbImgUrl = null;
  let file = null;

  if (state.cameraActive && el.webcam.videoWidth > 0) {
    try {
      const stageRect   = el.cameraStage.getBoundingClientRect();
      const reticleRect = el.cardReticle.getBoundingClientRect();

      const dispW = stageRect.width;
      const dispH = stageRect.height;
      const vidW  = el.webcam.videoWidth;
      const vidH  = el.webcam.videoHeight;

      // object-fit:cover: scale factor that fills the display rect
      const scale  = Math.max(dispW / vidW, dispH / vidH);

      // How many source pixels are hidden on each side by the cover crop
      const clipX  = (vidW * scale - dispW) / 2;
      const clipY  = (vidH * scale - dispH) / 2;

      // Reticle position in display-space (relative to stage)
      const rx = reticleRect.left - stageRect.left;
      const ry = reticleRect.top  - stageRect.top;
      const rw = reticleRect.width;
      const rh = reticleRect.height;

      // Map back to source-video pixels
      const srcX = (rx + clipX) / scale;
      const srcY = (ry + clipY) / scale;
      const srcW = rw / scale;
      const srcH = rh / scale;

      // Output at card resolution — 720 px wide, proportional height
      const outW = 720;
      const outH = Math.round(outW * rh / rw);

      const canvas = document.createElement("canvas");
      canvas.width  = outW;
      canvas.height = outH;
      canvas.getContext("2d").drawImage(
        el.webcam,
        srcX, srcY, srcW, srcH,   // source crop (video pixels)
        0, 0, outW, outH           // destination (output canvas)
      );

      thumbImgUrl = canvas.toDataURL("image/jpeg", 0.88);
      const arr = Uint8Array.from(atob(thumbImgUrl.split(",")[1]), c => c.charCodeAt(0));
      file = new File([arr], `scan-${idx}.jpg`, { type: "image/jpeg" });

      // Brief green flash on the reticle as visual feedback
      el.cardReticle.classList.add("flash-capture");
      setTimeout(() => el.cardReticle.classList.remove("flash-capture"), 200);

    } catch (e) {
      console.error("Capture error:", e);
      thumbImgUrl = null;
    }
  }

  state.queue.push({ id: Date.now() + idx, label:`#${idx}`, thumbImgUrl, file });
  el.scannerStatus.textContent = `Frame #${idx} queued (${
    state.cameraActive ? `cropped ${
      file ? Math.round(file.size/1024)+"KB" : "?"} JPEG` : "simulated"}).`;
  renderQueue();
}

function renderQueue() {
  el.queueCount.textContent = `${state.queue.length} / ${MAX_QUEUE}`;
  el.sendBatchBtn.disabled  = state.queue.length === 0 || state.isScanningBatch;
  el.clearQueueBtn.disabled = state.queue.length === 0 || state.isScanningBatch;
  el.queueThumbs.innerHTML = state.queue.length === 0
    ? `<div class="thumb">—</div>`
    : state.queue.map(f =>
        `<div class="thumb">${
          f.thumbImgUrl
            ? `<img src="${f.thumbImgUrl}" style="width:100%;height:100%;object-fit:cover;"/>`
            : f.label
        }<button class="thumb-remove" data-qid="${f.id}" title="Remove from queue" aria-label="Remove ${f.label} from queue">\u00d7</button></div>`
      ).join("");
}

/* ── Roca Vision batch upload ───────────────────────────────────── */
async function sendBatchToRocaVision() {
  if (!state.queue.length || state.isScanningBatch) return;
  if (!sessionOk) {
    el.scannerStatus.textContent = "Session expired — click the red pill to re-authenticate.";
    return;
  }

  const frames = state.queue.slice();
  const hasRealFiles = frames.some(f => f.file);
  state.isScanningBatch = true;
  el.sendBatchBtn.disabled = true;
  el.sendBatchBtn.textContent = `Uploading ${frames.length} frame(s)…`;

  try {
    if (hasRealFiles) {
      /* ── LIVE PATH: real ql-api calls ── */
      el.scannerStatus.textContent = "Creating scan batch…";
      if (activeConfig.qlProductLineId == null) {
        el.scannerStatus.textContent = `${activeConfig.label} does not support card scanning.`;
        return;
      }
      const batch = await createScanBatch({ productLineId: activeConfig.qlProductLineId, options: batchOptions, name:"POS Scan" });
      pendingBatchIds.push(batch.id);
      el.scannerStatus.textContent = `Batch ${batch.id} created. Uploading frames to S3…`;

      const realFiles = frames.map(f => f.file || new File(
        [new Uint8Array(300)], `sim-${f.label}.jpg`, { type:"image/jpeg" }
      ));
      const { uploadUrls } = await getUploadUrls(batch.id, realFiles, batchOptions);
      // Sequential uploads intentional: shows per-frame progress and avoids
      // hammering the S3 presigned-URL rate limit.
      for (let i = 0; i < uploadUrls.length; i++) {
        // eslint-disable-next-line no-await-in-loop
        await uploadFileToS3(uploadUrls[i].url, realFiles[i]);
        el.scannerStatus.textContent = `Uploaded ${i+1}/${realFiles.length} frames…`;
      }

      // Poll for Roca Vision results.
      // For LiveCapture batches, totalBatchImportItems may stay 0 (it's an Import-wizard
      // field). Fall back to comparing identifiedCount + unidentifiedCount against the
      // number of files we actually uploaded.
      el.sendBatchBtn.textContent = "Identifying cards…";
      el.scannerStatus.textContent = "Identifying cards… (up to 60 s)";
      const uploadedCount = realFiles.length;
      const deadline = Date.now() + 60_000;
      // Polling loop — sequential awaits are required by design.
      while (Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        const status = await getBatchStatus(batch.id);
        const processed = (status.identifiedCount ?? 0) + (status.unidentifiedCount ?? 0);
        // Use totalBatchImportItems when > 0 (Import flow); fall back to uploadedCount.
        const total = status.totalBatchImportItems > 0
          ? status.totalBatchImportItems
          : uploadedCount;
        const done = processed >= total && total > 0;
        el.scannerStatus.textContent =
          `Identifying cards… ${processed}/${total} (up to 60 s)`;
        if (done) break;
        // eslint-disable-next-line no-await-in-loop
        await sleep(2000);
      }

      // Fetch matched items
      const matchedResp      = await getMatchedBatchItems(batch.id, { pageSize:100 });
      const unidentifiedResp = await getUnidentifiedBatchItems(batch.id);
      const matched      = matchedResp.results    || [];
      const unidentified = unidentifiedResp.results || [];

      // Add matched items to cart.
      // Response is FLAT — no activeSku nesting. All fields are top-level.
      // Confirmed field names from live API response:
      //   name, setAbbreviation, cardNumber, productConditionId,
      //   marketPrice, condition, printing, imageUrl, confidence
      const newIds = [];
      for (const item of matched) {
        const row = {
          rowId:        nextRowId++,
          name:         item.name        || item.productName  || "Unknown Card",
          set:          item.setAbbreviation || item.setCode  || "???",
          num:          item.cardNumber  || item.collectorsNumber || item.number || "0",
          baseSku:      item.productConditionId || 0,
          tcgplayerId:  item.productId   || item.productCatalogId || item.catalogProductId || null,
          marketPrice:  item.marketPrice || item.pricing      || 0,
          img:          item.imageUrl    || item.image        || "",
          condition:    item.condition   || "Near Mint",
          foilType:     item.printing    || item.printingName || "Normal",
          foilTypes:    { ...FOIL_TYPES },
          qty:          1,
          // item.confidence may arrive as a numeric score (0–1) from some API versions;
          // always coerce to string so render code can call .toLowerCase() safely.
          confidence:    String(item.confidence ?? "Unknown"),
          // "Good" and "High" are both valid Roca Vision outcomes; only warn below that.
          lowConfidence: !["high","good"].includes(String(item.confidence ?? "").toLowerCase()),
          flash:         true
        };
        state.cart.unshift(row);
        newIds.push(row.rowId);
      }

      // Add unidentified as flagged placeholders
      for (const _item of unidentified) {
        const row = {
          rowId: nextRowId++,
          name: "⚠ Unidentified Card",
          set: "???", num: "0", baseSku: 0, marketPrice: 0,
          img: "", condition:"Near Mint", foilType:"Normal",
          foilTypes: { ...FOIL_TYPES },
          qty: 1, lowConfidence: true, flash: true
        };
        state.cart.unshift(row);
        newIds.push(row.rowId);
      }

      el.scannerStatus.textContent =
        `Scan complete: ${matched.length} matched, ${unidentified.length} unidentified.`;
      state.queue = [];
      state.isScanningBatch = false;
      el.sendBatchBtn.textContent = "Identify Cards";
      renderQueue();
      persistCart();
      renderCart();
      setTimeout(() => {
        state.cart.forEach(r => { if (newIds.includes(r.rowId)) r.flash = false; });
        renderCart();
      }, 1100);

    } else {
      /* ── SIMULATED PATH: no webcam files queued ── */
      await sleep(1200);
      const DEMO = [
        { name:"Dockside Extortionist",set:"2X2",num:"107",baseSku:6151000,marketPrice:71.20,img:"" },
        { name:"Cyclonic Rift",         set:"2XM",num:"0046",baseSku:4231800,marketPrice:35.40,img:"" },
        { name:"The One Ring",           set:"LTR",num:"246", baseSku:7045200,marketPrice:82.50,img:"" }
      ];
      const newIds = [];
      for (const c of frames.map(() => DEMO[Math.floor(Math.random()*DEMO.length)])) {
        const row = {
          rowId:nextRowId++, ...c, condition:"Near Mint",
          foilType:Math.random()<.25?"Foil":"Normal",
          foilTypes: { ...FOIL_TYPES },
          qty:1, lowConfidence:Math.random()<.3, flash:true
        };
        state.cart.unshift(row);
        newIds.push(row.rowId);
      }
      el.scannerStatus.textContent = `Simulated scan: ${frames.length} cards matched.`;
      state.queue = [];
      state.isScanningBatch = false;
      el.sendBatchBtn.textContent = "Identify Cards";
      renderQueue();
      renderCart();
      setTimeout(() => {
        state.cart.forEach(r => { if (newIds.includes(r.rowId)) r.flash = false; });
        renderCart();
      }, 1100);
    }
  } catch (err) {
    state.isScanningBatch = false;
    el.sendBatchBtn.disabled = false;
    el.sendBatchBtn.textContent = "Identify Cards";
    if (err.message === "SessionExpired") {
      sessionOk = false;
      el.sessionPill.classList.add("expired");
      el.sessionPillTxt.textContent = "Session Expired — Click to Re-Auth";
    }
    // Surface the API error body when available (e.g. 400 validation details)
    const detail = err.body
      ? ` — ${JSON.stringify(err.body).substring(0, 600)}`
      : "";
    el.scannerStatus.textContent = `Scan error: ${err.message}${detail}`;
    console.error("[POS scan error]", err, err.body);
  }
}

el.toggleCamBtn.addEventListener("click", toggleCamera);
el.captureBtn.addEventListener("click", captureFrame);
el.sendBatchBtn.addEventListener("click", sendBatchToRocaVision);
el.clearQueueBtn.addEventListener("click", () => {
  state.queue = [];
  el.scannerStatus.textContent = "Queue cleared.";
  renderQueue();
});
el.queueThumbs.addEventListener("click", e => {
  const btn = e.target.closest(".thumb-remove");
  if (!btn || state.isScanningBatch) return;
  const qid = Number(btn.dataset.qid);
  state.queue = state.queue.filter(f => f.id !== qid);
  renderQueue();
});
window.addEventListener("keydown", e => {
  if (e.code !== "Space") return;
  const tag = e.target?.tagName || "";
  const modalOpen = ["verify-modal","checkout-modal"].some(id =>
    document.getElementById(id).classList.contains("open"));
  if (modalOpen || ["INPUT","TEXTAREA","SELECT","BUTTON"].includes(tag)) return;
  e.preventDefault();
  captureFrame();
});

function addCardToCartWithFlash(card, foilType, condition) {
  const foilTypesMap  = buildFoilTypes(card.availableVariants);
  const firstVariant  = Object.keys(foilTypesMap)[0] ?? "Normal";

  // Inventory items carry condition and foilType from the CSV — those are the
  // actual attributes of the physical card being sold, so they take precedence
  // over the form defaults.  For catalog-only results the form values (or the
  // variant-tag / first-variant fallback chain) are used as before.
  let resolvedFoil, resolvedCond;
  if (card.fromInventory) {
    resolvedFoil = card.foilType  || "Normal";
    resolvedCond = card.condition || "Near Mint";
  } else {
    resolvedFoil = (foilType && foilTypesMap[foilType])
      ? foilType
      : (card.variantTags?.find(t => foilTypesMap[t]) ?? firstVariant);
    resolvedCond = condition || "Near Mint";
  }
  const row = {
    rowId: nextRowId++, ...card,
    condition: resolvedCond, foilType: resolvedFoil,
    // foilTypes snapshot intentionally omitted — renderCart calls buildFoilTypes()
    // at render time so the dropdown always reflects the current product line.
    qty:1, lowConfidence:false, flash:true
  };
  state.cart.unshift(row);
  const pricing = resolvePrice(row);
  el.manualStatus.textContent =
    `Added ${card.name} · SKU ${(pricing.sku != null && pricing.sku !== 0) ? pricing.sku : "(not in inventory)"} · ${fmt(pricing.unitPrice)} ` +
    `(${pricing.source === "market" ? "Market" : "Seller"})`;
  persistCart();
  renderCart();
  setTimeout(() => { row.flash = false; renderCart(); }, 1100);
}

// ── Render (or re-render) the results tray with the current sort order ──────
function renderTrayResults() {
  const results   = el.manualResultsGrid._results   || [];
  const foilType  = el.manualResultsGrid._foilType  || "";
  const condition = el.manualResultsGrid._condition || "";
  const sortKey   = el.traySort ? el.traySort.value : "stock";

  const foilTags    = ["Foil","Surge Foil","Etched Foil","Nontraditional Foil","Holofoil","Reverse Holofoil","Jolly Roger Foil"];
  const specialTags = ["Showcase","Borderless","Extended Art","Alternate Art","Serialized","Double Rainbow","Gold-Stamped"];

  const sorted = [...results].sort((a, b) => {
    if (sortKey === "name") return (a.name||"").localeCompare(b.name||"");
    if (sortKey === "set") {
      const sd = (a.set||"").localeCompare(b.set||"");
      return sd !== 0 ? sd : (a.num||"").localeCompare(b.num||"", undefined, { numeric: true });
    }
    const pa = resolvePrice({ baseSku:a.baseSku, name:a.name, num:a.num, marketPrice:a.marketPrice,
                               foilType:a.foilType||foilType, condition:a.condition||condition });
    const pb = resolvePrice({ baseSku:b.baseSku, name:b.name, num:b.num, marketPrice:b.marketPrice,
                               foilType:b.foilType||foilType, condition:b.condition||condition });
    if (sortKey === "price-asc")  return pa.unitPrice - pb.unitPrice;
    if (sortKey === "price-desc") return pb.unitPrice - pa.unitPrice;
    // default "stock": higher stock count first
    return (pb.stock ?? 0) - (pa.stock ?? 0);
  });

  el.trayTitle.textContent = `${results.length} match${results.length === 1 ? "" : "es"} — click to add`;
  el.manualResultsGrid.innerHTML = sorted.map(c => {
    const origIdx    = results.indexOf(c);
    const p          = resolvePrice({ baseSku:c.baseSku, name:c.name, num:c.num, marketPrice:c.marketPrice,
                                      foilType:c.foilType||foilType, condition:c.condition||condition });
    const inStock    = p.stock != null && p.stock > 0;
    const badge      = `<span style="color:var(--${inStock?"green":"amber"});font-weight:700;">${fmt(p.unitPrice)}</span>`;
    const stockBadge = inStock
      ? `<span style="color:var(--green);font-size:10px">✓ ${p.stock} in stock</span>`
      : `<span style="color:var(--muted);font-size:10px">not in inventory</span>`;
    const skuLabel   = (p.sku != null && p.sku !== 0) ? `SKU ${p.sku}` : "";
    const tags       = c.variantTags || [];
    const tagHtml    = tags.length
      ? `<div class="variant-tags">${tags.map(t => {
          const cls = foilTags.includes(t) ? "variant-tag--foil" : specialTags.includes(t) ? "variant-tag--special" : "";
          return `<span class="variant-tag ${cls}">${esc(t)}</span>`;
        }).join("")}</div>`
      : "";
    return `<div class="result-card${inStock?" result-card--in-stock":""}" data-idx="${origIdx}">
      <img class="card-img-fallback" src="${esc(c.img)}" />
      <div class="result-meta">
        <strong>${esc(c.name)}</strong>
        <span style="color:var(--muted)">${esc(c.set)} #${esc(c.num)}${c.setName?` · ${esc(c.setName)}`:""}</span>
        ${tagHtml}${badge} ${stockBadge}${skuLabel?` <span style="color:var(--muted);font-size:10px">${esc(skuLabel)}</span>`:""}
      </div></div>`;
  }).join("");
}

async function handleManualSubmit(e) {
  if (e) e.preventDefault();
  const setCode   = el.manualSet.value.trim();
  const cardNum   = el.manualNum.value.trim();
  const cardName  = el.manualName.value.trim();
  const foilType  = (activeConfig.showFoilSelect === false) ? "" : el.manualFoil.value;
  const condition = el.manualCond.value;
  const isToken   = el.btnTokenToggle.classList.contains("active");
  const inStockOnly = el.btnInStockToggle.classList.contains("active");
  if (!setCode && !cardNum && !cardName && !(inStockOnly && condition)) {
    el.manualStatus.textContent = "Enter Set Code, Card #, or Name.";
    return;
  }

  // Hoisted so the Scryfall background enrichment block (after the try/catch) can
  // reference them — `const` inside a try block is block-scoped and not visible outside.
  let mySeq       = 0;
  let sfCard      = null;
  let resolvedName = "";

  let results;
  try {
    el.manualStatus.textContent = "Searching…";
    mySeq = ++_searchSeq;  // capture sequence; stale searches exit early

    // ── Scryfall pre-resolution (MTG set + number only) ───────────────────────
    // When a set code and collector number are both provided for MTG, Scryfall
    // uniquely identifies the exact printing.  We use it to:
    //   1. Resolve the canonical card name so the TCGplayer catalog search
    //      finds the right card even when the name field was left empty.
    //   2. Obtain the full set name ("Double Masters 2022") so the inventory
    //      map filter can match against the CSV's "Set Name" column — the set
    //      CODE ("2XM") alone never matches the full set name in the CSV.
    //   3. Provide a high-quality image fallback (cards.scryfall.io) for any
    //      result that the TCGplayer catalog returns without an image.
    let sfImg     = "";
    let sfSetName = "";   // full set name, e.g. "Double Masters 2022"
    if (setCode && cardNum && activeConfig.categoryId === 1 /* MTG */) {
      el.manualStatus.textContent = "Searching Scryfall…";
      sfCard    = await scryfallCardLookup(setCode, cardNum);
      if (_searchSeq !== mySeq) return;
      sfImg     = sfCard ? scryfallImageUrl(sfCard) : "";
      sfSetName = sfCard?.set_name ?? "";
      // The card-level lookup can return null if the collector number format
      // doesn't match what Scryfall stores (e.g. "0046" vs "46") or on any
      // transient network failure.  In that case sfSetName stays "" which
      // disables both the inventory set filter and the catalog setNameFilter —
      // causing unfiltered results from every set.  Fall back to a set-level
      // lookup so the full name ("Double Masters") is always resolved from the
      // code when it isn't coming from the card object.
      if (!sfSetName) {
        sfSetName = await scryfallSetLookup(setCode);
        if (_searchSeq !== mySeq) return;
      }
    }

    // ── Scryfall set-only lookup (MTG, set code given, no collector number) ──
    // When only a set code is typed with no card number the card lookup above is
    // skipped and sfSetName stays "".  Without the full set name ("Tempest") the
    // inventory filter's substring check can never match the CSV's "Set Name"
    // column — "TMP" is not a substring of "Tempest".  A lightweight /sets/{code}
    // call resolves the full name so both the inventory filter and the catalog
    // set-filter below work correctly.
    // Skip when no card name is given — set-code-only browse (Case F) resolves the
    // set via the TCGplayer mp-search setCode filter and doesn't need sfSetName.
    // Case B (name + set, no number) still needs sfSetName for sfSetNums enumeration.
    if (setCode && !cardNum && resolvedName && activeConfig.categoryId === 1 /* MTG */ && !sfSetName) {
      el.manualStatus.textContent = "Searching Scryfall…";
      sfSetName = await scryfallSetLookup(setCode);
      if (_searchSeq !== mySeq) return;
    }

    // Resolved search inputs: Scryfall name overrides an empty name field, but
    // the user's explicit name is kept if they typed one (Scryfall is a fallback).
    // In normal mode, always use the Scryfall-resolved name — the set+number lookup
    // uniquely identifies the card, so using its name makes the TCGplayer query
    // specific rather than a broad number-only sweep across all sets.
    // In token mode, only use the Scryfall name when the card Scryfall found is
    // itself a token — if the set+number resolves to a regular card its name would
    // produce zero token results (or worse, add the wrong card).
    const sfIsToken  = /\btoken\b/i.test(sfCard?.type_line ?? "");
    resolvedName     = cardName
      || (isToken ? (sfIsToken ? sfCard?.name : "") : sfCard?.name)
      || "";
    // Only pass a confirmed full set name to the inventory filter.
    // If Scryfall failed or returned nothing, use "" (no set filter) rather than the
    // raw set abbreviation ("TMP"), which is not a substring of the full name ("Tempest")
    // and would silently exclude every inventory item in that set.
    // Use the pre-loaded set table as a cheap fallback before the per-request
    // Scryfall lookup.  For in-stock-only searches the catalog call is skipped
    // entirely, so this avoids a network round-trip just to get a set name that
    // we already have from the startup fetch.
    const resolvedSetName = sfSetName || (setCode ? setNameByCode.get(setCode.toUpperCase()) || "" : "");

    // Run catalog search and inventory scan in parallel.
    // Token toggle appends " Token" to the search name so TCGplayer filters to tokens.
    const searchName = isToken && resolvedName
      ? `${resolvedName} Token`
      : isToken ? "Token" : resolvedName;

    // TCGplayer's catalog endpoint does a full-text search on product names, not on
    // the Number field.  When name is empty a bare number like "46" only finds cards
    // that happen to embed "46" in their product name (e.g. art cards, "(46/54)").
    // Modern sets use zero-padded collector numbers in product names ("Ransom Note (0046)"),
    // so a second query with the zero-padded form recovers those.
    // Both queries are run in parallel and merged, with duplicates removed by tcgplayerId.
    // (When a name was resolved from Scryfall this fallback is not needed — skip it.)
    //
    // altNum: returns the OTHER direction of a number (pad ↔ strip).
    //   "46"   → "0046"  "046"  → "46"  "0046" → "46"
    //   Returns null for non-numeric / slash / dash formats.
    const altNum = (n) => {
      if (!n || n.includes("/") || n.includes("-")) return null;
      const stripped = n.replace(/^0+/, "");
      if (!stripped || !/^\d+$/.test(stripped)) return null;
      if (n.startsWith("0")) return stripped;                       // "046" → "46"
      // TCGplayer currently uses 4-digit zero-padding in product names ("Island (0046)").
      // Update this padStart width if TCGplayer changes their convention.
      return stripped.padStart(4, "0");                             // "46"  → "0046"
    };
    // ensurePadded: ALWAYS returns the zero-padded form, regardless of input direction.
    //   "251"  → "0251"   "0251" → "0251"   "80" → "0080"   "0080" → "0080"
    // This is the right tool for the second catalog query: we want the searchValue to
    // contain the padded form so TCGplayer matches "Plains (0251)" or "Island (0046)".
    // altNum("0251") = "251" (stripped), which would cause the second query to repeat
    // the first — the user would still have to type "0251" manually to find the card.
    const ensurePadded = (n) => {
      if (!n || n.includes("/") || n.includes("-")) return null;
      const stripped = n.replace(/^0+/, "");
      if (!stripped || !/^\d+$/.test(stripped)) return null;
      if (n.startsWith("0")) return n;                              // "0251" → "0251" (keep)
      // Same 4-digit convention as altNum above.
      return stripped.padStart(4, "0");                             // "251"  → "0251"
    };

    // For number-only searches: run a parallel query with the zero-padded form so
    // TCGplayer's full-text search matches "Island (0046)".  ensurePadded ensures the
    // padded form is preserved inside searchSellerInventory (includeNumInQuery=true).
    const paddedNum = !searchName ? ensurePadded(cardNum) : null;

    // When name + number are both given, Q2 includes the stripped collector number in
    // the search string so TCGplayer's full-text search matches product names that embed
    // it: "251 plains" → 11 results all at #251 (Plains from DTK, BFZ, etc.);
    // "0251 plains" → 0 results (product names use "Plains (251)", not "Plains (0251)").
    // Leading zeros are stripped regardless of what the user typed so "0251" and "251"
    // both produce the same effective Q2 query ("251 plains").
    const altNumForNameQuery = (() => {
      if (!searchName || !cardNum || cardNum.includes("/") || cardNum.includes("-")) return null;
      const stripped = cardNum.replace(/^0+(\d)/, "$1");
      if (!stripped || !/^\d+$/.test(stripped)) return null;
      return stripped;   // e.g. "251", "80", "46"
    })();

    // When a set code and card name are given but no number (MTG only), Scryfall
    // can enumerate all collector numbers for that card name in that set.  Targeted
    // per-number queries then reliably find each printing; a broad name search
    // ("plains") would return 100+ alphabetical results none from the right set.
    let sfSetNums = [];
    if (setCode && searchName && !cardNum && sfSetName && activeConfig.categoryId === 1 /* MTG */ && !isToken) {
      el.manualStatus.textContent = "Searching Scryfall…";
      const sfNameCards = await scryfallSearch(`!"${cardName}" set:${setCode.toLowerCase()}`);
      if (_searchSeq !== mySeq) return;
      sfSetNums = sfNameCards.map(sf => sf.collector_number).filter(Boolean);
    }

    // When token mode is on with a set code but no name/number, Scryfall's companion
    // token set ("t" + setCode, e.g. "ttrk" for Star Trek) lists every token in that
    // set.  We collect the unique token names and fire one TCGplayer query per name so
    // the full token list is returned with set-name filtering applied afterwards.
    let sfTokenNames = [];
    if (isToken && setCode && !cardNum && !cardName) {
      el.manualStatus.textContent = "Searching Scryfall…";
      // Scryfall stores tokens in a companion set named "t" + main-set-code (e.g. "ttrk"
      // for the Star Trek main set "trk").  If the set code arriving here is already the
      // token companion (e.g. the scanner returned "ttrk" directly from a Scryfall lookup),
      // prepending "t" again gives a bogus code like "tttrk".  Try the prefixed form first;
      // fall back to the code itself when that returns nothing.
      const tokenSetCode  = "t" + setCode.toLowerCase();
      let   sfTokenCards  = await scryfallSearch(`type:token set:${tokenSetCode}`);
      if (!sfTokenCards.length) {
        sfTokenCards = await scryfallSearch(`type:token set:${setCode.toLowerCase()}`);
      }
      if (_searchSeq !== mySeq) return;
      sfTokenNames = [...new Set(sfTokenCards.map(sf => sf.name).filter(Boolean))];
    }

    // Helper: flatten and deduplicate multiple result arrays by tcgplayerId.
    const mergeCatalog = lists => {
      const seen = new Map();
      for (const c of lists.flat()) {
        const key = c.tcgplayerId ?? `${c.name}|${c.num}`;
        if (!seen.has(key)) seen.set(key, c);
      }
      return [...seen.values()];
    };

    // When a set name was resolved (e.g. "Tempest"), fetch up to 100 results so
    // the target set is not pushed off the first page (default 25, alphabetical).
    const catalogLimit = sfSetName ? 100 : 25;
    // Use mp-search-api.tcgplayer.com for all catalog lookups when the active
    // product line has a known slug (confirmed empirically for all four games).
    // Falls back to searchSellerInventory for games without a slug.
    const mpSlug    = activeConfig.mpProductLineSlug || "";
    const sellerKey = settingsCfg.posSellerKey       || "";
    const catalogPromise =
      // ── In-stock-only mode: inventory is already fully loaded in memory, so
      // there is nothing the TCGplayer catalog search can contribute for a
      // specific card/number lookup — every result it would return gets discarded
      // at the merge step anyway.  Skip straight to an empty array and let the
      // targeted invNeedingImages passes supply images for any inventory hit.
      //
      // Exception: set-code-only browse (!searchName && !cardNum).  In that case
      // Case F runs a paginated mp-search filtered to the set, and those results
      // are the ONLY source of catalog images.  Skipping them forces every
      // inventory item through individual searchSellerInventory enrichment calls
      // (up to 3 calls × N items — hundreds of requests for a large set).
      (inStockOnly && inventory.size > 0 && (searchName || cardNum))
      ? Promise.resolve([])
      // ── Case A: no name, number only ─────────────────────────────────────────
      // Parallel queries for stripped ("46") and zero-padded ("0046") number forms.
      : paddedNum
      ? (mpSlug
          ? Promise.all([
              searchMpCatalog(cardNum,   mpSlug, cardNum,   searchName, catalogLimit, "", false, sellerKey),
              searchMpCatalog(paddedNum, mpSlug, paddedNum, searchName, catalogLimit, "", false, sellerKey),
            ]).then(([a, b]) => mergeCatalog([a, b]))
          : Promise.all([
              searchSellerInventory(searchName, cardNum,   activeConfig.categoryId, catalogLimit),
              searchSellerInventory(searchName, paddedNum, activeConfig.categoryId, catalogLimit, true),
            ]).then(([a, b]) => mergeCatalog([a, b])))
      // ── Case A-slash: slash-format number, no name (e.g. "077/298") ──────────
      // All product lines now have mpProductLineSlug; mp-search indexes collector
      // numbers directly so "077/298" is a reliable exact match.  The admin-catalog
      // fallback (two queries for leading-zero variants) is kept for any future game
      // added to the config before its slug is confirmed.
      : (cardNum.includes("/") && !searchName)
      ? (mpSlug
          ? searchMpCatalog(cardNum.trim(), mpSlug, cardNum.trim(), "", catalogLimit, "", false, sellerKey)
          : (() => {
              const stripped = cardNum.trim().replace(/^0+(\d)/, "$1");
              const queries  = [searchSellerInventory("", cardNum.trim(), activeConfig.categoryId, catalogLimit)];
              if (stripped !== cardNum.trim())
                queries.push(searchSellerInventory("", stripped, activeConfig.categoryId, catalogLimit));
              return Promise.all(queries).then(lists => mergeCatalog(lists));
            })())
      // ── Case A-dash: dash-format number only (e.g. "OP18-081") ──────────────
      : (cardNum.includes("-") && !searchName && mpSlug)
      ? searchMpCatalog(cardNum.trim(), mpSlug, cardNum.trim(), "", catalogLimit, "", false, sellerKey)
      // ── Case B: set + name, no number (MTG) ──────────────────────────────────
      // For each collector number Scryfall found in the set, fire one mp-search
      // query per number.  mp-search text-searches the product name ("251 plains")
      // and applies a client-side num filter — same precision as the admin catalog,
      // no authentication required.
      : sfSetNums.length
      ? (async () => {
          // Limit to 6 concurrent requests to avoid overwhelming the API.
          const tasks = sfSetNums.map(num => () =>
            mpSlug
              ? searchMpCatalog(searchName, mpSlug, num, searchName, catalogLimit, "", false, sellerKey)
              : searchSellerInventory(searchName, num, activeConfig.categoryId, catalogLimit, true));
          const results = [];
          for (let i = 0; i < tasks.length; i += 6) {
            const batch = await Promise.all(tasks.slice(i, i + 6).map(t => t()));
            results.push(...batch);
          }
          return mergeCatalog(results);
        })()
      // ── Case F: set-code-only browse (no name, no number) ───────────────────
      // setCode is passed as a native keyword filter; no Scryfall lookup needed.
      // Paginate at 50/page (API hard cap confirmed by curl).
      : (!searchName && !cardNum && setCode && mpSlug)
      ? (async () => {
          const PAGE_SIZE = 50;
          const MAX_PAGES = 20;
          const all       = [];
          for (let page = 0; page < MAX_PAGES; page++) {
            const chunk = await searchMpCatalog(
              "", mpSlug, "", "", PAGE_SIZE,
              // With in-stock = off we want every card in the set, not only the
              // seller's listed products.  Pass sellerKey only when inStockOnly
              // is true so the API scopes to the seller's live listings.
              "", !inStockOnly, inStockOnly ? sellerKey : "",
              page * PAGE_SIZE,
              setCode.toUpperCase(),
            );
            all.push(...chunk);
            if (chunk.length < PAGE_SIZE) break;
          }
          return all;
        })()
      // ── Case C: name + plain integer number ───────────────────────────────────
      : altNumForNameQuery
      ? (mpSlug
          ? Promise.all([
              searchMpCatalog(searchName, mpSlug, cardNum,            searchName, catalogLimit, "", false, sellerKey),
              searchMpCatalog(searchName, mpSlug, altNumForNameQuery, searchName, catalogLimit, "", false, sellerKey),
            ]).then(([a, b]) => mergeCatalog([a, b]))
          : Promise.all([
              searchSellerInventory(searchName, cardNum,            activeConfig.categoryId, catalogLimit),
              searchSellerInventory(searchName, altNumForNameQuery, activeConfig.categoryId, catalogLimit, true),
            ]).then(([a, b]) => mergeCatalog([a, b])))
      // ── Case D: single query (name only, or no useful alternate number form) ──
      // ── Case E: token set browse ──────────────────────────────────────────────
      // sfTokenNames lists every distinct token name in the companion Scryfall set.
      // One query per name, with the token name as the full search value so the
      // client-side filter doesn't reject DFC token product names.
      : sfTokenNames.length
      ? (mpSlug
          ? Promise.all(sfTokenNames.map(name =>
              searchMpCatalog(`${name} Token`, mpSlug, "", `${name} Token`, catalogLimit, "", false, sellerKey)
            )).then(mergeCatalog)
          : Promise.all(sfTokenNames.map(name =>
              searchSellerInventory("", "", activeConfig.categoryId, catalogLimit, false, `${name} Token`)
            )).then(mergeCatalog))
      : (mpSlug
          ? searchMpCatalog(searchName, mpSlug, cardNum, searchName, catalogLimit, "", false, sellerKey)
          : searchSellerInventory(searchName, cardNum, activeConfig.categoryId, catalogLimit));

    const invPromise = inventory.size > 0
      ? Promise.resolve(searchInventoryMap(inventory, cardNum, resolvedName, resolvedSetName, isToken, activeConfig.productLineName, inStockOnly ? condition : "", inStockOnly ? foilType : "", setCode.toUpperCase(), !inStockOnly))
      : Promise.resolve([]);

    const [catalogRaw, invRaw] = await Promise.all([catalogPromise, invPromise]);
    if (_searchSeq !== mySeq) return;  // newer search started; discard stale results

    // Key helpers — defined here so they're available throughout the merge logic.
    const dedupKey    = c => `${c.name}|${normNum(c.num)}`.toLowerCase();
    // firstFaceKey: matches DFC tokens "A // B|4 // 17" → "A|4"
    const firstFaceKey = c => {
      const firstName = c.name.includes(" // ") ? c.name.split(" // ")[0].trim() : c.name;
      const firstNum  = c.num.includes(" // ")  ? c.num.split(" // ")[0].trim()  : c.num;
      return `${firstName}|${bareNum(firstNum)}`.toLowerCase();
    };
    // baseNameKey: strips only the LAST parenthetical suffix from the name.
    // "Sanguinary Priest (Surge Foil)|53" → "sanguinary priest|53"
    // "Sauron (Borderless) (Surge Foil)|53" → "sauron (borderless)|53"
    // This is intentional: each distinct catalog variant should map to its own key
    // so that "Sauron (Borderless)" and "Sauron (Borderless) (Surge Foil)" stay separate.
    // coreNameKey (which strips ALL parens) is the last-resort fallback.
    const baseNameKey = c => {
      const baseName = c.name.replace(/\s*\([^)]+\)\s*$/, "").trim();
      return `${baseName}|${bareNum(c.num)}`.toLowerCase();
    };
    // coreNameKey: strips ALL paren groups and any " - Variant" suffix so that a
    // catalog entry "Forest (254) - Full Art" matches inventory item "Forest" #254.
    // This is a last-resort fallback; it is intentionally lossy.
    const coreNameKey = c => {
      const cn = c.name
        .replace(/\s*\([^)]+\)/g, "")    // strip ALL paren groups
        .replace(/\s*-\s+\S.*$/, "")     // strip " - Variant suffix"
        .trim();
      return `${cn}|${bareNum(c.num)}`.toLowerCase();
    };

    // Build two lookups from catalog results:
    //   catalogByKey: exact dedup key (preserves ★) — primary lookup
    //   catalogByKey:     exact name+num — precise match
    //   catalogByBareKey: base name (trailing paren stripped) + bareNum — fallback for variants
    //   catalogByCoreKey: lossy core name + bareNum — last-resort dedup only, NOT for image enrichment
    //                     ("forest|5" matches both "Forest - Full Art (5)" and "Forest (Samuele Bandini)")
    const catalogByKey     = new Map(catalogRaw.map(c => [dedupKey(c), c]));
    const catalogByBareKey = new Map(catalogRaw.map(c => [baseNameKey(c), c]));
    const catalogByCoreKey = new Map();
    for (const c of catalogRaw) {
      const ck = coreNameKey(c);
      if (!catalogByCoreKey.has(ck)) catalogByCoreKey.set(ck, c);
    }

    // Only trigger the per-item targeted image search for inventory hits that have
    // no *precise* catalog match.  coreNameKey is intentionally excluded here —
    // it is too lossy ("forest|5" matches "Forest - Full Art (5)" and
    // "Forest (Samuele Bandini)" equally) and would prevent the targeted search
    // from firing for the Samuele Bandini card.
    const _hasImg = entry => entry?.img && !entry.img.includes("placehold.co");
    const invNeedingImages = invRaw.filter(c =>
      // No catalog match at all, OR the match exists but has no real image
      // (e.g. mp-search results return product metadata but no image URL).
      (!catalogByKey.has(dedupKey(c)) &&
       !catalogByKey.has(firstFaceKey(c)) &&
       !catalogByBareKey.has(baseNameKey(c)) &&
       !catalogByCoreKey.has(coreNameKey(c))) ||
      (!_hasImg(catalogByKey.get(dedupKey(c))) &&
       !_hasImg(catalogByKey.get(firstFaceKey(c))) &&
       !_hasImg(catalogByBareKey.get(baseNameKey(c))) &&
       !_hasImg(catalogByCoreKey.get(coreNameKey(c))))
    );
    if (invNeedingImages.length > 0) {
      // Search per unique name+num pair so basic lands (many sets, same name) each
      // get the right printing image (TCGplayer returns images directly).
      // Deduplicate by dedupKey (not baseNameKey) so that two inventory items with the
      // same base name but different full names — e.g. "Forest (0286)" and "Forest (B)"
      // both with num 286 — each get their own targeted catalog search.  Using baseNameKey
      // here would collapse them to one entry and run only the last one's search.
      const uniquePairs = [...new Map(invNeedingImages.map(c => [dedupKey(c), c])).values()];
      const extraResults = (await Promise.all(
        uniquePairs.map(async c => {
          // Convert inventory product name to a plain-text search query:
          // "Forest (Samuele Bandini)" → "Forest Samuele Bandini"
          // "Forest (0276) - Full Art" → "Forest  - Full Art" → "Forest Full Art"
          // Strip number-only parens like (5) or (276) since they confuse the search.
          const searchName = c.name
            .replace(/\s*\(\d[^)]*\)\s*/g, " ")  // remove (number...) groups: (0561), (0276)
            // Named paren groups like "(Surge Foil)", "(Showcase)", "(Borderless)" are
            // kept — they ARE part of the TCGplayer product name and improve search accuracy.
            .replace(/\s+/g, " ").trim();
          // MTG products embed a zero-padded collector number in the product name
          // ("Island (0284)", "Mountain (0276) - Full Art").  TCGplayer's catalog
          // text search matches "(0284)" against "0284" but NOT against "284", so
          // we must preserve the leading zero in the search value.
          // Extract it only when the paren group is an all-digit string starting with 0
          // (e.g. "(0284)" → "0284") and confirmed by c.num after stripping its own zeros.
          const paddedMatch = c.name.match(/\(0(\d+)\)/);
          const num = (() => {
            if (paddedMatch) {
              const padded   = "0" + paddedMatch[1];
              const stripped = paddedMatch[1].replace(/^0+/, "") || "0";
              const cStripped = String(c.num || "").split("/")[0].replace(/^0+/, "") || "0";
              if (stripped === cStripped) return padded;   // "0284" confirmed by num "284"
            }
            return bareNum(c.num.split(" // ")[0]);
          })();
          // mp-search: text search on the stripped name, client-side num filter,
          // and optional setCode term filter to narrow results.
          // The mp-search result includes a productId from which we construct a CDN
          // image URL — no additional admin-catalog round-trip needed.
          //
          // The setCode on an inventory item may not match the TCGplayer product's
          // actual setCode (e.g. the seller stored TRC cards under set "TRK").
          // Strategy: try with c.setCode first; if nothing comes back, retry without
          // the set filter so the name + collector number alone identifies the card.
          if (mpSlug) {
            const hits = await searchMpCatalog(
              searchName || c.name.trim(), mpSlug,
              num, searchName,
              10, "", false, sellerKey, 0,
              c.setCode || "",
            ).catch(() => []);
            if (hits.length > 0) return hits;
            // Fallback: no set filter — works when inventory setCode doesn't match
            // the TCGplayer product's actual setCode (e.g. TRC card stored as TRK).
            return searchMpCatalog(
              searchName || c.name.trim(), mpSlug,
              num, searchName,
              10, "", false, sellerKey, 0,
              "",  // no setCode restriction
            ).catch(() => []);
          }

          // Admin-catalog fallback (games without an mpProductLineSlug).
          // Three-pass strategy to find the right product and its Image200 URL.
          //
          // Pass 1 — stripped name + zero-padded num prepended to SearchValue.
          // Pass 2 — stripped name, no num in SearchValue; num applied client-side.
          // Pass 3 — exact product name from the inventory CSV, no num constraint.
          return searchSellerInventory(searchName, num, activeConfig.categoryId, undefined, true, "", {}, false)
            .catch(() => [])
            .then(async hits => {
              if (hits.length > 0) return hits;
              if (!searchName) return hits;

              const nameOnly = await searchSellerInventory(searchName, "", activeConfig.categoryId, undefined, false, "", {}, false)
                .catch(() => []);
              const normN = s => s.replace(/^0+/, "") || "0";
              const filtered = (() => {
                if (!num) return nameOnly;
                const qNorm = normN(num.toUpperCase());
                return nameOnly.filter(h => {
                  const pNum  = (h.num || "").toUpperCase();
                  const pBase = pNum.includes("/") ? pNum.split("/")[0] : pNum;
                  return normN(pNum) === qNorm || normN(pBase) === qNorm;
                });
              })();
              if (filtered.length > 0) return filtered;

              if (!c.name || c.name.trim() === searchName) return filtered;
              return searchSellerInventory(c.name.trim(), "", activeConfig.categoryId, undefined, false, "", {}, false)
                .catch(() => []);
            });
        })
      )).flat();
      if (_searchSeq !== mySeq) return;  // newer search started during image fetch
      for (const ec of extraResults) {
        // Unconditionally overwrite a no-image entry so targeted-search results
        // (which carry proper Image200 URLs) replace mp-search stubs (no image).
        const overwrite = r => !r || !_hasImg(r);
        if (overwrite(catalogByKey.get(dedupKey(ec))))        catalogByKey.set(dedupKey(ec), ec);
        if (overwrite(catalogByBareKey.get(baseNameKey(ec)))) catalogByBareKey.set(baseNameKey(ec), ec);
        if (overwrite(catalogByCoreKey.get(coreNameKey(ec)))) catalogByCoreKey.set(coreNameKey(ec), ec);
      }
    }

    // Enrich inventory results with catalog images.
    // Try precise matches first, then the targeted-search results (now in catalogByKey
    // via dedupKey), then fall back to catalogByCoreKey only as a last resort.
    const invEnriched = invRaw.map(c => {
      const hit = catalogByKey.get(dedupKey(c))
               ?? catalogByKey.get(firstFaceKey(c))
               ?? catalogByBareKey.get(baseNameKey(c))
               ?? catalogByCoreKey.get(coreNameKey(c));
      if (!hit) {
        // No catalog match — resolve the set code from the Scryfall sets table if
        // available (inventory CSV has no set-code column, only the full set name).
        const resolvedSet = setCodeByName.get((c.setName || "").toLowerCase()) || c.set;
        return resolvedSet !== c.set ? { ...c, set: resolvedSet } : c;
      }
      // Keep the inventory result's own variantTags (they come from the CSV foilType
      // and are authoritative).  Take image, tcgplayerId, and setName from the catalog.
      //
      // Set code: prefer the Scryfall-derived code already on c.set (e.g. "LTC")
      // when it looks like a real code (non-numeric).  TCGplayer's SetAbbreviation
      // uses internal codes like "COMM" for all Commander sets regardless of the
      // actual set, so we must not let hit.set overwrite a good Scryfall code.
      const setFromScryfall = c.set && isNaN(c.set);  // "LTC" → true, "102" → false
      // Set name: when we have a reliable Scryfall-derived set code, derive the
      // display name from setNameByCode rather than trusting hit.setName.  The
      // targeted catalog search is set-agnostic and can return a product from a
      // *different* set that shares the same name and collector number (e.g. Island
      // #275 appears in both LTR and Foundations; TCGplayer may return the Foundations
      // product first, whose setName "Foundations" would otherwise overwrite the LTR
      // inventory entry's set name, producing the misleading "LTR #275 · Foundations").
      const displaySetName = setFromScryfall
        ? (setNameByCode.get(c.set) || c.setName)   // canonical Scryfall name, or inventory original
        : (hit.setName || c.setName);               // no reliable code — trust catalog hit
      return { ...c, img: hit.img, tcgplayerId: hit.tcgplayerId,
               set: setFromScryfall ? c.set
                                    : (hit.set || setCodeByName.get((c.setName || "").toLowerCase()) || c.set),
               setName: displaySetName };
    });

    // Merge: inventory hits first (in-stock, sorted by qty desc), then catalog
    // results not already covered.  Out-of-stock catalog results still appear so
    // the user can find cards they may have miscounted or want to add at market price.
    // Suppress catalog results that are already covered by inventory —
    // check both exact dedupKey and loose baseNameKey so "53★" is suppressed
    // when inventory already has "53" (same card, different printing notation).
    const invKeys     = new Set(invRaw.map(dedupKey));
    const invBareKeys = new Set(invRaw.map(baseNameKey));
    // When a full set name was resolved (via Scryfall), restrict catalog results
    // to that set.  Without this, a search for TMP + "Counterspell" shows cards
    // from every set that prints Counterspell — the catalog API has no set filter
    // and always returns results sorted alphabetically across all sets.
    const setNameFilter = sfSetName ? sfSetName.toLowerCase() : "";
    const catalogOnly = catalogRaw.filter(c => {
      if (invKeys.has(dedupKey(c)) || invBareKeys.has(baseNameKey(c))) return false;
      if (setNameFilter && !(c.setName || "").toLowerCase().includes(setNameFilter)) return false;
      return true;
    });

    // ── Catalog image enrichment ──────────────────────────────────────────────
    // searchMpCatalog results carry a CDN image URL constructed from productId,
    // so catalogNeedingImages is usually empty.  The fallback below handles any
    // edge cases (e.g. a product with no productId) for games without mpSlug.
    const catalogNeedingImages = catalogOnly.filter(c => !_hasImg(c));
    if (catalogNeedingImages.length > 0) {
      const uniqueCatPairs = [...new Map(catalogNeedingImages.map(c => [dedupKey(c), c])).values()];
      const catExtraResults = (await Promise.all(
        uniqueCatPairs.map(async c => {
          const searchName = c.name
            .replace(/\s*\(\d[^)]*\)\s*/g, " ")
            .replace(/\s+/g, " ").trim();
          const num = (() => {
            const paddedMatch = c.name.match(/\(0(\d+)\)/);
            if (paddedMatch) {
              const padded    = "0" + paddedMatch[1];
              const stripped  = paddedMatch[1].replace(/^0+/, "") || "0";
              const cStripped = String(c.num || "").split("/")[0].replace(/^0+/, "") || "0";
              if (stripped === cStripped) return padded;
            }
            return bareNum((c.num || "").split(" // ")[0]);
          })();

          if (mpSlug) {
            const hits = await searchMpCatalog(
              searchName || c.name.trim(), mpSlug,
              num, searchName,
              10, "", false, sellerKey, 0,
              c.setCode || "",
            ).catch(() => []);
            if (hits.length > 0) return hits;
            return searchMpCatalog(
              searchName || c.name.trim(), mpSlug,
              num, searchName,
              10, "", false, sellerKey, 0,
              "",
            ).catch(() => []);
          }

          // Admin-catalog fallback for games without mpSlug.
          return searchSellerInventory(searchName, num, activeConfig.categoryId, undefined, true, "", {}, false)
            .catch(() => [])
            .then(async hits => {
              if (hits.length > 0) return hits;
              if (!searchName) return hits;
              const nameOnly = await searchSellerInventory(searchName, "", activeConfig.categoryId, undefined, false, "", {}, false)
                .catch(() => []);
              const normN = s => s.replace(/^0+/, "") || "0";
              const filtered = (() => {
                if (!num) return nameOnly;
                const qNorm = normN(num.toUpperCase());
                return nameOnly.filter(h => {
                  const pNum  = (h.num || "").toUpperCase();
                  const pBase = pNum.includes("/") ? pNum.split("/")[0] : pNum;
                  return normN(pNum) === qNorm || normN(pBase) === qNorm;
                });
              })();
              if (filtered.length > 0) return filtered;
              if (!c.name || c.name.trim() === searchName) return filtered;
              return searchSellerInventory(c.name.trim(), "", activeConfig.categoryId, undefined, false, "", {}, false)
                .catch(() => []);
            });
        })
      )).flat();
      if (_searchSeq !== mySeq) return;
      // Patch catalogOnly in-place: replace imageless stubs with enriched hits.
      const catExtraByKey  = new Map(catExtraResults.map(c => [dedupKey(c),    c]));
      const catExtraByBase = new Map(catExtraResults.map(c => [baseNameKey(c), c]));
      for (let i = 0; i < catalogOnly.length; i++) {
        if (_hasImg(catalogOnly[i])) continue;
        const hit = catExtraByKey.get(dedupKey(catalogOnly[i]))
                 ?? catExtraByBase.get(baseNameKey(catalogOnly[i]));
        if (hit && _hasImg(hit)) {
          catalogOnly[i] = { ...catalogOnly[i], img: hit.img, tcgplayerId: hit.tcgplayerId };
        }
      }
    }

    // Sort inventory hits by stock qty descending so the most-stocked card is first.
    invEnriched.sort((a, b) => {
      const pa = resolvePrice({ baseSku: a.baseSku, name: a.name, num: a.num, marketPrice: a.marketPrice, foilType: a.foilType || foilType, condition: a.condition || condition });
      const pb = resolvePrice({ baseSku: b.baseSku, name: b.name, num: b.num, marketPrice: b.marketPrice, foilType: b.foilType || foilType, condition: b.condition || condition });
      return (pb.stock ?? 0) - (pa.stock ?? 0);
    });

    results = inStockOnly
      ? invEnriched                                  // only inventory hits
      : [...invEnriched, ...catalogOnly];            // everything

    // When the token toggle is on, discard any result whose name does not
    // contain "token" (case-insensitive).  The search name already includes
    // " Token" so TCGplayer filters mostly correctly, but a card at the same
    // collector number in the same set can still slip through if TCGplayer's
    // full-text search scores it higher than the actual token.
    // Token heuristic: relies on "token" appearing in the TCGplayer product name.
    // This works for MTG and One Piece.  Product lines where token-equivalent items
    // don't use "token" in their name would be incorrectly excluded — this is an
    // acceptable trade-off for current supported product lines.
    if (isToken) {
      results = results.filter(r => (r.name || "").toLowerCase().includes("token"));
    }

    // Apply Scryfall image as fallback for any result that has no TCGplayer image.
    // This covers the common case where the seller doesn't have the specific printing
    // listed yet but the user wants to identify/price it from a set+number scan.
    if (sfImg) {
      for (const r of results) {
        if (!r.img || r.img.includes("placehold.co")) r.img = sfImg;
      }
    }

    // Token image enrichment: TCGplayer frequently has no images for tokens.
    // Scryfall stores tokens in a companion set named "t" + main-set-code (e.g. "ttrk"
    // for Star Trek tokens).  When token mode is on and any result is missing an image,
    // fetch all tokens for that companion set and match by collector number.
    if (isToken && setCode && results.some(r => !r.img || r.img.includes("placehold.co"))) {
      const tokenSetCode = "t" + setCode.toLowerCase();
      let   sfTokenCards = await scryfallSearch(`type:token set:${tokenSetCode}`);
      if (!sfTokenCards.length) {
        sfTokenCards = await scryfallSearch(`type:token set:${setCode.toLowerCase()}`);
      }
      if (_searchSeq !== mySeq) return;
      if (sfTokenCards.length) {
        // Build map: stripped collector number → image URL.
        // A token's collector_number may be "15" or "015" — normalise to stripped form.
        const stripNum = n => String(n || "").replace(/^0+(\d)/, "$1");
        const sfImgByNum = new Map(
          sfTokenCards.map(sf => [stripNum(sf.collector_number), scryfallImageUrl(sf)])
        );
        for (const r of results) {
          if (r.img && !r.img.includes("placehold.co")) continue;  // already has image
          // TCGplayer double-sided token num format: "3 // 8" — try each part.
          const numParts = String(r.num || "").split(/\s*\/\/\s*/);
          for (const part of numParts) {
            const img = sfImgByNum.get(stripNum(part));
            if (img) { r.img = img; break; }
          }
        }
      }
    }

    // Sort: in-stock results first (stock qty descending), then out-of-stock.
    // This is especially important for token set browses (Case E) where inventory
    // hits may come through catalogOnly rather than invEnriched (because token
    // product names like "Ape // Officer (0008) Double-Sided Token" don't dedup
    // cleanly against plain inventory keys).
    results.sort((a, b) => {
      const pa = resolvePrice({ baseSku: a.baseSku, name: a.name, num: a.num, marketPrice: a.marketPrice, foilType: a.foilType || foilType, condition: a.condition || condition });
      const pb = resolvePrice({ baseSku: b.baseSku, name: b.name, num: b.num, marketPrice: b.marketPrice, foilType: b.foilType || foilType, condition: b.condition || condition });
      const sa = pa.stock ?? 0;
      const sb = pb.stock ?? 0;
      if (sb !== sa) return sb - sa;   // higher stock first
      return 0;                        // preserve relative order otherwise
    });

    // If Scryfall identified the card but no TCGplayer listings or inventory entries
    // exist for it, synthesise a single result from the Scryfall data so the cashier
    // still sees the correct card identity and image.  Scryfall's prices.usd is
    // sourced from TCGplayer market data so it is an appropriate price fallback.
    // Guard: when token mode is on, don't synthesise a result from a non-token sfCard —
    // that would add a regular card to the cart.
    if (results.length === 0 && sfCard && (!isToken || sfIsToken)) {
      const sfPrice = parseFloat(sfCard.prices?.usd ?? sfCard.prices?.usd_foil ?? 0) || 0;
      results = [{
        name:          sfCard.name,
        num:           sfCard.collector_number,
        set:           sfCard.set.toUpperCase(),
        setName:       sfCard.set_name,
        tcgplayerId:   null,
        baseSku:       0,
        marketPrice:   sfPrice,
        img:           sfImg,
        fromInventory: false,
        variantTags:   [],
        fromScryfall:  true,
      }];
    }
  } catch(err) {
    el.manualStatus.textContent = `Lookup error: ${err.message}`;
    return;
  }

  if (!results.length) {
    el.manualTray.classList.remove("open");
    el.manualStatus.textContent = "No matches found.";
    return;
  }
  if (results.length === 1) {
    el.manualTray.classList.remove("open");
    addCardToCartWithFlash(results[0], foilType, condition);
    el.manualSet.value = el.manualNum.value = el.manualName.value = "";
    return;
  }
  el.manualResultsGrid._results   = results;
  el.manualResultsGrid._foilType  = foilType;
  el.manualResultsGrid._condition = condition;
  renderTrayResults();
  el.manualTray.classList.add("open");
  el.manualStatus.textContent = `${results.length} matches found.`;

  // ── Background Scryfall image enrichment (MTG only) ─────────────────────
  // After the tray renders with whatever images the TCGplayer catalog returned,
  // fire a Scryfall search for every unique Oracle name in the results that
  // still has a placeholder image.  When results come back we patch the <img>
  // src attributes and the _results data array so the preview handler also
  // picks up real images.  The sequence guard ensures a stale enrichment from
  // a previous search never overwrites a newer one.
  if (activeConfig.categoryId === 1 /* MTG */ && resolvedName) {
    const enrichSeq   = mySeq;
    const searchName  = sfCard?.name ?? resolvedName; // prefer canonical Scryfall name

    ;(async () => {
      // Group results that still need an image by their base Oracle name
      // (strip the parenthetical variant suffix TCGplayer appends, e.g. "(Borderless)").
      const stripParen = n => n.replace(/\s*\([^)]*\)\s*$/, "").trim();
      const needsImg   = (el.manualResultsGrid._results ?? [])
        .filter(r => !r.img || r.img.includes("placehold.co"));

      if (!needsImg.length) return;

      // Build the set of base names, then fetch one Scryfall page per unique name.
      // For typical MTG searches all results share one base name (one Scryfall call).
      const baseNames = [...new Set(needsImg.map(r => stripParen(r.name)))];
      const sfCards   = (await Promise.all(
        baseNames.map(n => scryfallSearch(`!"${n}"`))
      )).flat();

      if (_searchSeq !== enrichSeq || !sfCards.length) return;

      // Build two lookups from the Scryfall results:
      //
      //   nameMap:  "oracle_name/collector_number" → image URL
      //             Uses the Oracle name (no parentheticals) so it matches both
      //             inventory items (bare name) and catalog items ("Name (Borderless)").
      //
      //   setMap:   "scryfall_set_code/collector_number" → image URL
      //             Secondary match for the rare case where two sets have the same
      //             oracle name + number (e.g. basic lands).  TCGplayer's `set` field
      //             on catalog results often matches Scryfall's lowercase set code.
      //
      // We prefer nameMap because TCGplayer's `c.set` for inventory items is
      // derived from the collector number (e.g. "149" for MTG) and doesn't match
      // Scryfall's actual set code, so setMap alone would miss them.
      // Three lookup tiers, most specific to least:
      //
      //   nameMap:     "oracle_name/collector_number" → image URL
      //                Works when Scryfall's collector_number matches TCGplayer's Number field
      //                (true for modern sets, may differ for pre-numbering-era sets).
      //
      //   setMap:      "scryfall_set_code/collector_number" → image URL
      //                Secondary match for catalog results whose `set` happens to match
      //                Scryfall's lowercase set code.
      //
      //   nameOnly:    "oracle_name" → image URL (newest printing's image)
      //                Last resort for old cards where TCGplayer's internal numbering
      //                doesn't match Scryfall's collector number at all — the user at
      //                least sees a recognisable card image instead of a placeholder.
      //
      // We prefer nameMap because TCGplayer's `c.set` on inventory items is derived
      // from the collector number string ("149" → set "149") and doesn't match Scryfall.
      const nameMap  = new Map();
      const setMap   = new Map();
      const nameOnly = new Map();
      const normN = n => String(n).replace(/^0+(\d)/, "$1");
      for (const sf of sfCards) {
        const img = scryfallImageUrl(sf);
        if (!img) continue;
        const oracleName = sf.name.toLowerCase();
        const sfNum = normN(sf.collector_number);
        const nk = `${oracleName}/${sfNum}`;
        if (!nameMap.has(nk))   nameMap.set(nk, img);        // newest-first (order=released)
        setMap.set(`${sf.set}/${sfNum}`, img);
        if (!nameOnly.has(oracleName)) nameOnly.set(oracleName, img); // first = newest
      }

      // Patch any result that still has a placeholder image.
      // Look up the DOM <img> by data-idx so sort order doesn't cause mismatches.
      const list = el.manualResultsGrid._results ?? [];
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (r.img && !r.img.includes("placehold.co")) continue;
        // Strip trailing parenthetical variant suffix so "Lightning Bolt (Borderless)"
        // matches Scryfall's Oracle name "Lightning Bolt".
        const baseName  = r.name.replace(/\s*\([^)]+\)\s*$/, "").trim().toLowerCase();
        // Strip leading zeros from both the result num and the Scryfall collector number
        // so "005" matches Scryfall's "5", and "0046" matches "46".
        const normN = n => String(n).replace(/^0+(\d)/, "$1");
        const rNum  = normN(r.num);
        const url = nameMap.get(`${baseName}/${rNum}`)
                 ?? setMap.get(`${(r.set ?? "").toLowerCase()}/${rNum}`)
                 ?? nameOnly.get(baseName);  // last resort: any image of this card
        if (!url) continue;
        r.img = url;  // keep _results in sync for the preview handler
        // Find the <img> by data-idx regardless of current sort order
        const domCard = el.manualResultsGrid.querySelector(`[data-idx="${i}"]`);
        if (domCard) domCard.querySelector(".card-img-fallback").src = url;
      }
    })().catch(() => {});
  }
}

el.btnTokenToggle.addEventListener("click", () => {
  el.btnTokenToggle.classList.toggle("active");
  el.btnTokenToggle.setAttribute("aria-pressed", String(el.btnTokenToggle.classList.contains("active")));
});

el.btnInStockToggle.addEventListener("click", () => {
  el.btnInStockToggle.classList.toggle("active");
  el.btnInStockToggle.setAttribute("aria-pressed", String(el.btnInStockToggle.classList.contains("active")));
});

el.traySort?.addEventListener("change", () => {
  if ((el.manualResultsGrid._results?.length ?? 0) > 1) renderTrayResults();
});

el.manualForm.addEventListener("submit", handleManualSubmit);
el.closeTrayBtn.addEventListener("click", () => el.manualTray.classList.remove("open"));
// Chip clicks — delegated so the chip list can be rebuilt on product-line switch
el.chipsContainer?.addEventListener("click", e => {
  const chip = e.target.closest(".chip");
  if (!chip) return;
  el.manualSet.value  = chip.dataset.set  || "";
  el.manualNum.value  = chip.dataset.num  || "";
  el.manualName.value = chip.dataset.name || "";
  handleManualSubmit();
});
el.manualResultsGrid.addEventListener("click", e => {
  const card = e.target.closest("[data-idx]");
  if (!card) return;
  const list = el.manualResultsGrid._results || [];
  addCardToCartWithFlash(list[+card.dataset.idx], el.manualFoil.value, el.manualCond.value);
  el.manualTray.classList.remove("open");
});

/* ── Pricing resolution ─────────────────────────────────────────── */
// Normalise a card number for dedup: strip leading "T" (token prefix) and
// leading zeros so "T010", "010", "10" all collapse to "10".
// Does NOT strip ★ or * — those distinguish surge foil variants (53★ ≠ 53).
const normNum = n => String(n || "")
  .replace(/^t/i, "")
  .replace(/^0+/, "")
  || "0";

// Strip trailing non-alphanumeric suffixes (★ * † etc.) for loose matching only.
const bareNum = n => normNum(n).replace(/[^\w/-]+$/, "");

function resolvePrice(item) {
  const _cacheKey = `${item.rowId}|${item.condition}|${item.foilType}`;
  if (item.rowId && _priceCache.has(_cacheKey)) return _priceCache.get(_cacheKey);

  // Price override — user-set value takes precedence over everything.
  if (item.priceOverride != null) {
    let sku0o = computeSku(item.baseSku, item.foilType, item.condition);
    if (!sku0o && item.skuMap) {
      const posToTcg = { "Normal":"Normal","Foil":"Foil","Etched Foil":"Etched",
        "Surge Foil":"Surge Foil","Reverse Holofoil":"Reverse Holofoil","Holofoil":"Holofoil" };
      const tcgVariant = posToTcg[item.foilType] ?? item.foilType ?? "Normal";
      sku0o = item.skuMap[`${item.condition}|${tcgVariant}`] ?? sku0o;
    }
    return { sku: sku0o, unitPrice: item.priceOverride, marketPrice: item.priceOverride,
             listedPrice: null, stock: null, source: "override" };
  }

  // Determine SKU:
  //   • Scryfall items have baseSku === 0; real SKU comes from the inventory
  //     secondary-key lookup below once the card name + number are known.
  //   • Scan items have baseSku === productConditionId (the actual TCGplayer SKU).
  const sku0 = computeSku(item.baseSku, item.foilType, item.condition);
  const marketPrice = adjPrice(item.marketPrice, item.foilType, item.condition);

  // Primary lookup — works for scan-pipeline items
  let inv = inventory.get(String(sku0));
  let sku = sku0;

  // Secondary lookup — for catalog-search items (baseSku === 0).
  // Key format: "cardName|number|condition|foilType" (all lowercase)
  if (!inv && item.baseSku === 0 && item.name) {
    const nameLow    = item.name.toLowerCase();
    const namePrefix = `${nameLow}|`;

    // Build the list of foilTypes to try:
    //   • inventory-sourced results carry their own foilType in variantTags
    //   • blank foilType ("Any") means try all inventory entries for this name+num
    const invFoilType = (item.fromInventory && item.variantTags?.length)
      ? item.variantTags[0] : null;
    const dropFoil = item.foilType || "";   // "" = Any (not selected)
    const foilsToTry = invFoilType
      ? [...new Set([invFoilType, dropFoil, "Normal"].filter(Boolean))]
      : dropFoil
        ? [dropFoil]       // specific foil selected — only try that
        : null;            // null = try all (Any)

    // Build the list of conditions to try:
    const dropCond = item.condition || "";  // "" = Any (not selected)

    let hit = null;

    if (foilsToTry && dropCond) {
      // Both condition and foilType known — try exact keys.
      // Also try with the number normalised (leading zeros stripped) so that
      // a catalog item.num "046/83" matches an inventory key built from CSV "46/83".
      const numNorm = normNum(item.num || "");
      for (const ft of foilsToTry) {
        const secKey = `${nameLow}|${item.num}|${dropCond}|${ft}`.toLowerCase();
        hit = inventory.get(secKey);
        if (hit) break;
        // Try normalised number if it differs
        if (numNorm !== (item.num || "").toLowerCase()) {
          const normKey = `${nameLow}|${numNorm}|${dropCond}|${ft}`.toLowerCase();
          hit = inventory.get(normKey);
          if (hit) break;
        }
      }
    } else {
      // At least one is "Any" — scan inventory for best matching entry.
      for (const [k, v] of inventory) {
        if (!k.startsWith(namePrefix)) continue;
        const parts = k.split("|");
        if (parts.length < 4) continue;
        const [, kNum, kCond, kFoil] = parts;
        // Number must match exactly (for non-fromInventory items)
        if (!item.fromInventory && normNum(kNum) !== normNum(item.num || "")) continue;
        // If condition is selected, filter to it
        if (dropCond && kCond !== dropCond.toLowerCase()) continue;
        // If foil is selected, filter to it
        if (dropFoil && kFoil !== dropFoil.toLowerCase()) continue;
        if (!hit || (v.qty > hit.qty) || (v.qty === hit.qty && v.price > hit.price)) hit = v;
      }
    }

    // Name-only fallback for inventory-sourced results when number doesn't match exactly
    // (e.g. Forest #301 from catalog vs Forest #347 in inventory — different set printings).
    if (!hit && item.fromInventory) {
      for (const [k, v] of inventory) {
        if (!k.startsWith(namePrefix)) continue;
        const parts = k.split("|");
        if (parts.length < 4) continue;
        const [, , kCond, kFoil] = parts;
        if (dropCond && kCond !== dropCond.toLowerCase()) continue;
        if (dropFoil && kFoil !== dropFoil.toLowerCase()) continue;
        if (!hit || (v.qty > hit.qty) || (v.qty === hit.qty && v.price > hit.price)) hit = v;
      }
    }

    inv = hit;
    if (inv?.skuId) sku = inv.skuId;
  }

  if (inv && inv.price > 0) {
    const _result = { sku, unitPrice: inv.price, marketPrice, listedPrice: inv.price, stock: inv.qty, source: "listed" };
    if (item.rowId) _priceCache.set(_cacheKey, _result);
    return _result;
  }
  // For catalog-only cards (not in inventory), resolve the real TCGplayer SKU ID
  // from the skuMap attached by the details API fetch, keyed by condition|variant.
  if (!inv && item.skuMap) {
    // TCGplayer variant names differ from POS foilType labels; map them back
    const posToTcg = {
      "Normal":          "Normal",
      "Foil":            "Foil",
      "Etched Foil":     "Etched",
      "Surge Foil":      "Surge Foil",
      "Reverse Holofoil":"Reverse Holofoil",
      "Holofoil":        "Holofoil",
    };
    const tcgVariant = posToTcg[item.foilType] ?? item.foilType ?? "Normal";
    const skuKey = `${item.condition}|${tcgVariant}`;
    const realSku = item.skuMap[skuKey];
    if (realSku) sku = realSku;
  }

  const _result = { sku, unitPrice: marketPrice, marketPrice, listedPrice: null, stock: null, source: "market" };
  if (item.rowId) _priceCache.set(_cacheKey, _result);
  return _result;
}

/* ── Cart rendering ─────────────────────────────────────────────── */
function renderCart() {
  if (!state.cart.length) {
    if (el.clearCartBtn) el.clearCartBtn.style.display = "none";
    el.cartList.innerHTML = `<div style="text-align:center;color:var(--muted);padding:48px 20px;font-size:13px;">
      Cart is empty — scan cards or use the Manual Add bar above.</div>`;
    updateTotals(); return;
  }
  el.cartList.innerHTML = state.cart.map(item => {
    const p = resolvePrice(item);
    const lineTotal = p.unitPrice * item.qty;

    // Confidence badge
    const confLevel = String(item.confidence ?? "").toLowerCase();
    const confBadge = item.lowConfidence
      ? `<button class="badge-warn" data-action="verify" data-id="${item.rowId}">⚠ ${esc(item.confidence ?? "Low")} Confidence · Click to Verify</button>`
      : confLevel === "good" || confLevel === "high"
        ? `<span class="badge-ok">✓ ${esc(item.confidence)} Confidence</span>`
        : "";

    // Inventory / stock badge
    const stockBadge = p.source === "listed"
      ? p.stock > 0
        ? `<span class="badge-ok">In Stock: ${p.stock}</span>`
        : `<span class="badge-warn">Listed · 0 in stock</span>`
      : inventory.size > 0
        ? `<span class="badge-not-listed">Not in inventory</span>`
        : `<span class="badge-not-listed">Inventory not loaded</span>`;

    // Price source badge
    const priceBadge = p.source === "override"
      ? `<span class="price-badge override">Override</span>`
      : p.source === "listed"
        ? `<span class="price-badge listed">Listed</span>`
        : `<span class="price-badge fallback">Market</span>`;

    // Price display — inline input when override is active, plain text otherwise
    const priceDisplay = item.priceOverride != null
      ? `<div class="price-override-wrap">
           <span style="font-size:12px;color:var(--muted)">$</span>
           <input class="price-override-input" type="number" min="0" step="0.01"
                  data-action="priceOverride" data-id="${item.rowId}"
                  value="${item.priceOverride.toFixed(2)}"
                  aria-label="Price override for ${esc(item.name)}" />
           <button class="price-override-clear" data-action="clearOverride" data-id="${item.rowId}"
                   title="Clear price override" aria-label="Clear override">×</button>
         </div>`
      : `<div class="price-main" style="cursor:pointer" title="Click to override price"
              data-action="startOverride" data-id="${item.rowId}">${fmt(p.unitPrice)}</div>`;

    const tcgUrl = (() => {
      if (!item.tcgplayerId) return null;
      // Map POS condition values → TCGplayer Condition param
      const condMap = {
        "Near Mint":          "Near Mint",
        "Lightly Played":     "Lightly Played",
        "Moderately Played":  "Moderately Played",
        "Heavily Played":     "Heavily Played",
        "Damaged":            "Damaged",
      };
      // Map POS foilType values → TCGplayer Printing param
      const printMap = {
        "Normal":                   "Normal",
        "Foil":                     "Foil",
        "Etched Foil":              "Etched",
        "Surge Foil":               "Foil",
        "Reverse Holofoil":         "Reverse Holofoil",
        "Holofoil":                 "Holofoil",
        "Nontraditional Foil":      "Foil",
      };
      const params = new URLSearchParams({ Language: "English" });
      const cond  = condMap[item.condition]  ?? item.condition;
      const print = printMap[item.foilType]  ?? item.foilType;
      if (cond)  params.set("Condition", cond);
      params.set("page", "1");
      if (print) params.set("Printing",  print);
      return `https://www.tcgplayer.com/product/${item.tcgplayerId}?${params}`;
    })();
    return `<div class="cart-row${item.flash?" flash":""}" data-row-id="${item.rowId}">
      <div class="card-art">${tcgUrl
        ? `<a href="${tcgUrl}" target="_blank" tabindex="-1" title="View on TCGplayer">
             <img class="card-img-fallback" src="${esc(item.img)}" />
           </a>`
        : `<img class="card-img-fallback" src="${esc(item.img)}" />`}
      </div>
      <div class="card-info">
        <div class="card-name" title="${esc(item.name)}">${esc(item.name)}</div>
        <div class="card-meta"><span>${esc(item.set)} #${esc(item.num)}</span><span>SKU: ${(p.sku != null && p.sku !== 0) ? p.sku : "—"}</span></div>
        <div class="badge-row">${confBadge}${stockBadge}</div>
      </div>
      <select data-action="condition" data-id="${item.rowId}">
        ${Object.keys(CONDITIONS).map(c=>
          `<option${item.condition===c?" selected":""}>${c}</option>`).join("")}
      </select>
      <select data-action="foilType" data-id="${item.rowId}">
        ${Object.keys(buildFoilTypes(item.availableVariants)).map(f=>
          `<option${item.foilType===f?" selected":""}>${f}</option>`).join("")}
      </select>
      <div class="qty-control">
        <button data-action="dec" data-id="${item.rowId}" aria-label="Decrease quantity">−</button>
        <span class="qty-val">${item.qty}</span>
        <button data-action="inc" data-id="${item.rowId}" aria-label="Increase quantity">+</button>
        <button class="btn-remove" data-action="remove" data-id="${item.rowId}" title="Remove" aria-label="Remove ${esc(item.name)} from cart">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"
               style="pointer-events:none">
            <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/>
            <path d="M10 11v6"/><path d="M14 11v6"/>
            <path d="M9 6V4h6v2"/>
          </svg>
        </button>
      </div>
      <div class="price-col">
        ${priceDisplay}
        ${priceBadge}
      </div>
      <div class="price-col">
        <div class="price-main">${fmt(lineTotal)}</div>
        <div class="price-sub">Line Total</div>
      </div>
    </div>`;
  }).join("");
  if (el.clearCartBtn) el.clearCartBtn.style.display = state.cart.length ? "" : "none";
  updateTotals();
}

function updateTotals() {
  const itemCount = state.cart.reduce((s,r) => s + r.qty, 0);
  const subtotal  = state.cart.reduce((s,r) => s + resolvePrice(r).unitPrice * r.qty, 0);
  const credit    = Math.min(subtotal, Math.max(0, parseFloat(el.creditInput.value)||0));
  const net       = subtotal - credit;
  const taxPct    = Math.min(20, Math.max(0, parseFloat(el.taxInput.value)||0));
  const tax       = net * (taxPct / 100);
  el.totalItems.textContent    = String(itemCount);
  el.totalSubtotal.textContent = fmt(subtotal);
  el.totalCredit.textContent   = "-" + fmt(credit);
  el.totalTax.textContent      = fmt(tax);
  el.totalGrand.textContent    = fmt(net + tax);
  el.checkoutBtn.disabled      = itemCount === 0;
}

el.cartList.addEventListener("click", e => {
  const tgt = e.target.closest("[data-action]"); if (!tgt) return;
  const { action, id } = tgt.dataset;
  const rowId = Number(id);
  const idx = state.cart.findIndex(r => r.rowId === rowId);
  if (idx === -1) return;
  if (action === "inc")    { state.cart[idx].qty += 1; persistCart(); renderCart(); }
  if (action === "dec")    { state.cart[idx].qty -= 1; if (state.cart[idx].qty <= 0) state.cart.splice(idx,1); persistCart(); renderCart(); }
  if (action === "remove") {
    const removed = state.cart.splice(idx, 1)[0];
    persistCart();
    renderCart();
    const toast = document.createElement("div");
    toast.className = "undo-toast";
    toast.innerHTML = `Removed <strong>${removed.name}</strong> — <button class="undo-toast-btn">Undo</button>`;
    el.cartList.prepend(toast);
    const timer = setTimeout(() => toast.remove(), 4000);
    toast.querySelector(".undo-toast-btn").addEventListener("click", () => {
      clearTimeout(timer);
      toast.remove();
      state.cart.splice(idx, 0, removed);
      persistCart();
      renderCart();
    });
    return;
  }
  if (action === "verify")       { openVerifyModal(rowId); }
  if (action === "startOverride") {
    // Enter override mode: set override to current unit price and re-render
    const item = state.cart[idx];
    item.priceOverride = resolvePrice(item).unitPrice;
    _priceCache.delete(`${item.rowId}|${item.condition}|${item.foilType}`);
    persistCart(); renderCart();
    // Focus the input that just appeared
    const input = el.cartList.querySelector(
      `[data-action="priceOverride"][data-id="${rowId}"]`);
    if (input) { input.focus(); input.select(); }
    return;
  }
  if (action === "clearOverride") {
    state.cart[idx].priceOverride = null;
    _priceCache.delete(`${state.cart[idx].rowId}|${state.cart[idx].condition}|${state.cart[idx].foilType}`);
    persistCart(); renderCart();
  }
});
el.cartList.addEventListener("change", e => {
  const tgt = e.target.closest("[data-action]"); if (!tgt) return;
  const item = state.cart.find(r => r.rowId === Number(tgt.dataset.id)); if (!item) return;
  _priceCache.delete(`${item.rowId}|${item.condition}|${item.foilType}`); // old key
  if (tgt.dataset.action === "condition")     item.condition = tgt.value;
  if (tgt.dataset.action === "foilType")      item.foilType  = tgt.value;
  if (tgt.dataset.action === "priceOverride") {
    const v = parseFloat(tgt.value);
    item.priceOverride = isNaN(v) || v < 0 ? 0 : +v.toFixed(2);
    _priceCache.delete(`${item.rowId}|${item.condition}|${item.foilType}`);
  }
  // The new key will be populated on next resolvePrice call
  persistCart();
  renderCart();
});
// Commit price override on Enter key without blurring (blur triggers change which re-renders)
el.cartList.addEventListener("keydown", e => {
  if (e.key !== "Enter") return;
  const tgt = e.target.closest("[data-action='priceOverride']"); if (!tgt) return;
  e.preventDefault();
  tgt.dispatchEvent(new Event("change", { bubbles: true }));
  tgt.blur();
});
// Apply credit when the user commits the value (blur or Enter), not on every keystroke.
// This prevents the totals from recalculating mid-entry (e.g. while typing "1.5" the
// display would flash through "$1.00", "$1.00", "$1.50" as digits are entered).
el.creditInput.addEventListener("focus",  () => { el.creditInput.select(); });
el.creditInput.addEventListener("change", () => {
  // Normalise to a valid non-negative number; fall back to 0.00 on garbage input.
  const v = parseFloat(el.creditInput.value);
  el.creditInput.value = isNaN(v) || v < 0 ? "0.00" : v.toFixed(2);
  updateTotals();
});
el.creditInput.addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); el.creditInput.blur(); }
});
// taxInput is a hidden input driven by settings; no direct user interaction.

/* ── Verify Flagged Card Modal ──────────────────────────────────── */
function openVerifyModal(rowId) {
  state.verifyingRowId = rowId;
  const row = state.cart.find(r => r.rowId === rowId);
  el.verifyModalTitle.textContent = row ? `Verify: ${row.name}` : "Verify Flagged Card";
  el.verifySet.value  = row?.set  || "";
  el.verifyNum.value  = "";
  el.verifyName.value = row?.name || "";
  el.verifyFoil.value = row?.foilType || "Normal";
  el.verifyModal.classList.add("open");
  _verifyTrapCleanup = trapFocus(el.verifyModal);
  runVerifyLookup();
}
function closeVerifyModal() {
  el.verifyModal.classList.remove("open");
  if (_verifyTrapCleanup) { _verifyTrapCleanup(); _verifyTrapCleanup = null; }
  state.verifyingRowId = null;
}
async function runVerifyLookup() {
  const row = state.cart.find(r => r.rowId === state.verifyingRowId);
  el.verifyStatus.textContent = "Looking up…";
  el.verifyResults.innerHTML = "";
  try {
    el.verifyStatus.textContent = "Searching…";
    const results = await searchSellerInventory(
      el.verifyName.value, el.verifyNum.value, activeConfig.categoryId);
    el.verifyStatus.textContent = results.length
      ? `${results.length} match(es) — click to replace.`
      : "No matches. Try clearing a field.";
    el.verifyResults._results = results;
    el.verifyResults.innerHTML = results.map((c,i) => {
      const p = resolvePrice({ baseSku:c.baseSku, marketPrice:c.marketPrice,
                               foilType:el.verifyFoil.value, condition:row?.condition||"Near Mint" });
      return `<div class="result-card" data-vidx="${i}">
        <img class="card-img-fallback" src="${esc(c.img)}" />
        <div class="result-meta">
          <strong>${esc(c.name)}</strong>
          <span style="color:var(--muted)">${esc(c.set)} #${esc(c.num)}${c.setName ? ` · ${esc(c.setName)}` : ""}</span>
          <span style="color:var(--amber);font-weight:700">${fmt(p.unitPrice)}</span>
          <span style="color:var(--muted);font-size:10px">SKU ${p.sku}</span>
        </div></div>`;
    }).join("");
  } catch(err) {
    el.verifyStatus.textContent = `Lookup error: ${err.message}`;
  }
}
el.closeVerifyBtn.addEventListener("click", closeVerifyModal);
el.verifyModal.addEventListener("click", e => { if (e.target === el.verifyModal) closeVerifyModal(); });
el.verifyForm.addEventListener("submit", e => { e.preventDefault(); runVerifyLookup(); });
el.verifyFoil.addEventListener("change", runVerifyLookup);
el.verifyResults.addEventListener("click", e => {
  const card = e.target.closest("[data-vidx]"); if (!card) return;
  const c    = (el.verifyResults._results||[])[+card.dataset.vidx]; if (!c) return;
  const row  = state.cart.find(r => r.rowId === state.verifyingRowId); if (!row) return;
  _priceCache.delete(`${row.rowId}|${row.condition}|${row.foilType}`);
  Object.assign(row, { name:c.name, set:c.set, num:c.num, baseSku:c.baseSku,
                       marketPrice:c.marketPrice, img:c.img,
                       foilType:el.verifyFoil.value, lowConfidence:false, flash:true });
  persistCart();
  renderCart();
  setTimeout(() => { row.flash = false; renderCart(); }, 1100);
  closeVerifyModal();
});

/* ── Checkout pipeline ──────────────────────────────────────────── */
function showConfirmModal(bodyHtml, { title = "Confirm Sale", proceedLabel = "Complete Sale" } = {}) {
  return new Promise(resolve => {
    document.getElementById("confirm-modal-body").innerHTML = bodyHtml;
    document.getElementById("confirm-modal-title").textContent = title;
    const backdrop = document.getElementById("confirm-modal");
    const proceedBtn = document.getElementById("confirm-proceed-btn");
    proceedBtn.textContent = proceedLabel;
    const cancelBtn  = document.getElementById("confirm-cancel-btn");
    backdrop.classList.add("open");
    const _confirmTrapCleanup = trapFocus(backdrop);
    function cleanup(result) {
      backdrop.classList.remove("open");
      _confirmTrapCleanup();
      proceedBtn.removeEventListener("click", onProceed);
      cancelBtn.removeEventListener("click", onCancel);
      backdrop.removeEventListener("click", onBackdrop);
      resolve(result);
    }
    function onProceed()  { cleanup(true); }
    function onCancel()   { cleanup(false); }
    function onBackdrop(e) { if (e.target === backdrop) cleanup(false); }
    proceedBtn.addEventListener("click", onProceed);
    cancelBtn.addEventListener("click", onCancel);
    backdrop.addEventListener("click", onBackdrop);
  });
}

function setStep(el_, mode, label) {
  el_.classList.remove("running","done","error");
  if (mode) el_.classList.add(mode);
  el_.querySelector(".step-status").textContent = label;
}

async function runCheckoutPipeline() {
  if (!state.cart.length) return;
  if (!sessionOk) {
    el.scannerStatus.textContent = "Session expired — click the red pill to re-authenticate.";
    return;
  }

  // Confirm before touching live inventory — this is irreversible
  const _confirmCount    = state.cart.reduce((s, r) => s + r.qty, 0);
  const _confirmSubtotal = state.cart.reduce((s, r) => s + resolvePrice(r).unitPrice * r.qty, 0);
  const _deductCount     = state.cart.map(row => resolvePrice(row)).filter(p => p.source === "listed").length;
  const _confirmMsg = _deductCount > 0
    ? `Complete sale?\n\n${_confirmCount} item${_confirmCount === 1 ? "" : "s"} — ${fmt(_confirmSubtotal)}\n\nThis will deduct ${_deductCount} SKU${_deductCount === 1 ? "" : "s"} from your live TCGplayer inventory.`
    : `Complete sale?\n\n${_confirmCount} item${_confirmCount === 1 ? "" : "s"} — ${fmt(_confirmSubtotal)}\n\n(No items are listed in your TCGplayer inventory — no deduction will occur.)`;
  const _bodyHtml = _confirmMsg.replace(/\n\n/g, "<br><br>").replace(/\n/g, "<br>");
  const _confirmed = await showConfirmModal(_bodyHtml);
  if (!_confirmed) return;

  el.checkoutModal.classList.add("open");
  _checkoutTrapCleanup = trapFocus(el.checkoutModal);
  el.closeCheckoutX.disabled    = true;
  el.copyCsvBtn.disabled        = true;
  el.finishCheckoutBtn.disabled = true;
  el.checkoutError.classList.remove("visible");
  el.pipelineStatus.textContent = "Processing sale…";
  el.csvPreview.textContent     = "TCGplayer Id,Add to Quantity,TCG Marketplace Price";
  el.csvPreview.style.display   = "none";   // reset disclosure from any previous run
  const _csvDisc = document.getElementById("csv-disclosure");
  if (_csvDisc) {
    _csvDisc.querySelector("span").textContent = "▶ Audit CSV";
    _csvDisc.setAttribute("aria-expanded", "false");
  }
  el.csvRowCount.textContent    = "Preparing…";
  ["step-1","step-2","step-3","step-4"].forEach(id =>
    setStep(document.getElementById(id), "", "Pending"));

  // Build cart items in the shape runDeductionPipeline expects.
  // Only deduct items that are actually in your live inventory (source === "listed").
  // Cards not in inventory have nothing to deduct — movetolive 500s on empty uploads.
  const cartItems = state.cart.map(row => {
    const p = resolvePrice(row);
    return { sku: p.sku, unitPrice: p.unitPrice, qty: row.qty, source: p.source };
  });
  const deductItems  = cartItems.filter(i => i.source === "listed");
  const skippedItems = cartItems.filter(i => i.source !== "listed");

  let moveToLiveFailed = false;   // hoisted so the status message below can read it

  try {
    if (window.__POS_TEST_MODE) {
      // In test mode skip all live-inventory mutations so that test runs do not
      // alter TCGplayer stock counts.  Show the pipeline UI in a "skipped" state
      // so tests that assert on step elements still pass.
      ["step-1","step-2","step-3","step-4"].forEach(id =>
        setStep(document.getElementById(id), "done", "✓ TEST — skipped"));
      el.pipelineStatus.textContent = "TEST MODE — deduction skipped.";
      lastCsv = "";
      el.csvPreview.textContent = "(test mode — no CSV generated)";
      el.csvRowCount.textContent = "0 rows";
    } else if (deductItems.length === 0) {
      // No listed items — skip the entire import pipeline gracefully
      const skippedMsg = `Skipped (${skippedItems.length} item${skippedItems.length===1?"":"s"} not in inventory)`;
      setStep(el.step1, "done", `✓ ${skippedMsg}`);
      setStep(el.step2, "done", "✓ Skipped");
      setStep(el.step3, "done", "✓ Skipped");
      el.pipelineStatus.textContent =
        `No TCGplayer inventory to deduct — ${skippedItems.length} item${skippedItems.length===1?"":"s"} not listed online.`;
      lastCsv = "";
      el.csvPreview.textContent = "(nothing to deduct — no items in TCGplayer inventory)";
      el.csvRowCount.textContent = "0 rows";
    } else {
      const { moveToLiveFailed: mtlf } = await runDeductionPipeline(deductItems, (step, state_, _detail) => {
        const stepEl = el[`step${step}`];
        setStep(stepEl, state_, state_ === "done" ? "✓ Done" : state_ === "error" ? "✗ Error" : "Running…");
        if (step === 1 && state_ === "done") {
          const { csv: c, rows } = buildDeductionCSV(deductItems);
          lastCsv = c;
          el.csvPreview.textContent = c;
          el.csvRowCount.textContent = `${rows.size} unique SKU row${rows.size===1?"":"s"}`
            + (skippedItems.length ? ` (+${skippedItems.length} not listed, skipped)` : "");
        }
      });
      moveToLiveFailed = mtlf;

      // If movetolive returned a 500 (SignalR notification failure), staging
      // already succeeded — flag step 3 and prompt the user to finish manually.
      if (moveToLiveFailed) {
        setStep(el.step3, "done", "⚠ Staged — needs Move to Live");
      }
    }

    // Step 4 — delete all pending scan batches (serial: each is independent but we
    // must keep the loop simple; eslint-disable for the intentional sequential pattern)
    setStep(el.step4, "running", "Running…");
    for (const bid of pendingBatchIds) {
      // eslint-disable-next-line no-await-in-loop
      try { await deleteScanBatch(bid); } catch { /* already gone */ }
    }
    pendingBatchIds = [];
    setStep(el.step4, "done", "✓ Done");

    // Silently reload inventory in the background so stock counts are fresh next transaction
    loadInventory().catch(() => {});

    el.pipelineStatus.textContent = deductItems.length
      ? (moveToLiveFailed
          ? "Staged successfully — open TCGplayer Pricing Manager and click Move to Live to finish."
          : "Sale complete. Live listings updated.")
      : "Sale complete. No live listing changes needed.";
  } catch(err) {
    // Find the last running step and mark it as error
    for (const stepEl of [el.step1,el.step2,el.step3,el.step4]) {
      if (stepEl.classList.contains("running")) setStep(stepEl, "error", "✗ Error");
    }
    el.checkoutError.textContent = `Error: ${err.message}`;
    el.checkoutError.classList.add("visible");
    el.pipelineStatus.textContent = "Pipeline failed — see error above.";

    if (err.message === "SessionExpired") {
      sessionOk = false;
      el.sessionPill.classList.add("expired");
      el.sessionPillTxt.textContent = "Session Expired — Click to Re-Auth";
    }
  }

  el.closeCheckoutX.disabled    = false;
  el.copyCsvBtn.disabled        = !lastCsv;
  el.finishCheckoutBtn.disabled = false;
}

function copyCsvToClipboard() {
  if (!lastCsv) return;
  navigator.clipboard.writeText(lastCsv).then(() => {
    el.copyCsvBtn.textContent = "Copied!";
    setTimeout(() => { el.copyCsvBtn.textContent = "Copy CSV"; }, 1400);
  }).catch(() => {
    el.pipelineStatus.textContent = "Clipboard blocked — select CSV text above to copy manually.";
  });
}

function finishAndClear() {
  // Build sale record from the cart before wiping it.
  const items = state.cart.map(row => {
    const p = resolvePrice(row);
    return {
      name:      row.name,
      set:       row.set,
      setName:   row.setName   || "",
      num:       row.num       || "",
      foilType:  row.foilType  || "Normal",
      condition: row.condition || "Near Mint",
      qty:       row.qty,
      unitPrice: p.unitPrice,
      sku:       p.sku,
    };
  });
  const record = {
    id:        String(Date.now()),
    ts:        new Date().toISOString(),
    total:     items.reduce((s, i) => s + i.unitPrice * i.qty, 0),
    itemCount: items.reduce((s, i) => s + i.qty, 0),
    items,
  };

  // Write to the sheet in the background.
  // Skipped in test mode so that test runs do not append rows to the live
  // sales-history spreadsheet.
  if (!window.__POS_TEST_MODE) {
    appendSaleToSheets(record).then(result => {
      if (result?.noAuth || result?.needsReauth) {
        el.scannerStatus.textContent = "Transaction complete. \u26a0 Open History to re-authorize Sheets.";
        // Flip the history pill to the error state so it's visible immediately
        const pill = document.getElementById("sheets-status-pill");
        if (pill) {
          pill.classList.remove("checking");
          pill.classList.add("expired");
          const dot  = document.getElementById("sheets-status-dot");
          const txt  = document.getElementById("sheets-status-text");
          if (dot) dot.className = "dot";
          if (txt) txt.textContent = "Re-authorize";
        }
      }
    }).catch(err => console.warn("[POS] Sheets write error:", err));
  }

  state.cart = [];
  chrome.storage.session.remove("posCart").catch(() => {});
  el.creditInput.value = "0.00";
  renderCart();
  if (_checkoutTrapCleanup) { _checkoutTrapCleanup(); _checkoutTrapCleanup = null; }
  el.checkoutModal.classList.remove("open");
  el.scannerStatus.textContent = "Transaction complete. Cart cleared.";
  // Reload inventory so stock counts are current for the next transaction.
  loadInventory().catch(() => {});
}


document.getElementById("csv-disclosure")?.addEventListener("click", () => {
  const pre = el.csvPreview;
  const disc = document.getElementById("csv-disclosure");
  const open = pre.style.display !== "none";
  pre.style.display = open ? "none" : "";
  disc.querySelector("span").textContent = open ? "▶ Audit CSV" : "▼ Audit CSV";
  disc.setAttribute("aria-expanded", String(!open));
});

el.clearCartBtn?.addEventListener("click", async () => {
  if (!state.cart.length) return;
  const total = state.cart.reduce((s, r) => s + r.qty, 0);
  const ok = await showConfirmModal(
    `<span style="white-space:nowrap">Clear all <strong>${total}</strong> item(s) from the cart?</span><br><small style="color:var(--muted)">This cannot be undone.</small>`,
    { title: "Clear Cart", proceedLabel: "Clear Cart" }
  );
  if (!ok) return;
  state.cart = [];
  chrome.storage.session.remove("posCart").catch(() => {});
  renderCart();
});

/* ── History modal ───────────────────────────────────────────────── */
initHistoryModal(trapFocus, () => settingsCfg.posHistPageSize || 10);


el.checkoutBtn.addEventListener("click", runCheckoutPipeline);
el.copyCsvBtn.addEventListener("click", copyCsvToClipboard);
el.finishCheckoutBtn.addEventListener("click", finishAndClear);
el.closeCheckoutX.addEventListener("click", () => {
  if (_checkoutTrapCleanup) { _checkoutTrapCleanup(); _checkoutTrapCleanup = null; }
  el.checkoutModal.classList.remove("open");
});

/* ── Set-code typeahead ─────────────────────────────────────────── */
// Set types that are unlikely to be useful in a retail POS — purely digital sets,
// art series, tokens, etc.  Everything else (expansions, commander, masters, …) shows.
const _TYPEAHEAD_SKIP_TYPES = new Set(["token", "memorabilia", "minigame"]);

function initSetTypeahead() {
  const input = el.manualSet;
  if (!input || !scryfallSets.length) return;

  // Build the filtered + sorted list once: expansions first, then everything else,
  // alphabetically within each group.
  const usable = scryfallSets
    .filter(s => !_TYPEAHEAD_SKIP_TYPES.has(s.type))
    .sort((a, b) => {
      const rank = t => t === "expansion" ? 0 : t === "core" ? 1 : t === "masters" ? 2 : 3;
      const dr = rank(a.type) - rank(b.type);
      return dr !== 0 ? dr : a.name.localeCompare(b.name);
    });

  // Create the dropdown container and anchor it inside #manual-set-wrap.
  const wrap = document.getElementById("manual-set-wrap");
  wrap.style.position = "relative";
  const list = document.createElement("ul");
  list.id        = "set-typeahead-list";
  list.className = "set-typeahead-list";
  list.hidden    = true;
  wrap.appendChild(list);

  let activeIdx = -1;
  let picking   = false;

  function show(matches) {
    activeIdx = -1;
    list.innerHTML = matches.slice(0, 10).map((s, i) =>
      `<li class="set-typeahead-item" data-idx="${i}" data-code="${s.code}" role="option">`+
        `<span class="sta-code">${s.code}</span>`+
        `<span class="sta-name">${s.name}</span>`+
      `</li>`
    ).join("");
    list.hidden = matches.length === 0;
  }

  function pick(code) {
    input.value = code;
    list.hidden = true;
    activeIdx   = -1;
    // Trigger any change listeners so the form knows the field updated.
    // Guard with `picking` so the input listener doesn't reopen the list.
    picking = true;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    picking = false;
  }

  function highlight(idx) {
    [...list.querySelectorAll(".set-typeahead-item")].forEach((el, i) => {
      el.classList.toggle("set-typeahead-item--active", i === idx);
    });
  }

  input.addEventListener("input", () => {
    if (picking) return;
    const q = input.value.trim().toLowerCase();
    if (!q) { list.hidden = true; return; }
    const matches = usable.filter(s => s.code.toLowerCase().startsWith(q));
    show(matches);
  });

  input.addEventListener("keydown", e => {
    if (list.hidden) return;
    const items = list.querySelectorAll(".set-typeahead-item");
    if (e.key === "ArrowDown")  { e.preventDefault(); activeIdx = Math.min(activeIdx + 1, items.length - 1); highlight(activeIdx); }
    else if (e.key === "ArrowUp")    { e.preventDefault(); activeIdx = Math.max(activeIdx - 1, 0); highlight(activeIdx); }
    else if (e.key === "Enter" && activeIdx >= 0) { e.preventDefault(); pick(items[activeIdx].dataset.code); }
    else if (e.key === "Escape")     { list.hidden = true; }
  });

  input.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 150));

  list.addEventListener("mousedown", e => {
    const item = e.target.closest("[data-code]");
    if (item) { e.preventDefault(); pick(item.dataset.code); }
  });
}

/* ── Card-name typeahead (from in-stock inventory) ──────────────── */
function initCardNameTypeahead() {
  const input = el.manualName;
  if (!input) return;

  const wrap = input.closest(".field") || input.parentElement;
  wrap.style.position = "relative";
  const list = document.createElement("ul");
  list.id        = "name-typeahead-list";
  list.className = "set-typeahead-list";   // reuse the same dropdown CSS
  list.setAttribute("role", "listbox");
  list.hidden = true;
  wrap.appendChild(list);

  let activeIdx = -1;
  let picking   = false;

  const normN = s => s.replace(/^0+(\d)/, "$1");

  function getMatches(q) {
    if (!q || !inventory?.nameIndex) return [];

    // Read every active filter from the form at call-time so the intersection
    // updates live as other fields are filled in.
    const plQ       = activeConfig.productLineName.trim().toLowerCase();
    const inStockOn = el.btnInStockToggle.classList.contains("active");

    // Set filter: only apply when the entered code resolves to a known set name.
    const setCode   = el.manualSet.value.trim().toUpperCase();
    const setNameQ  = setCode ? (setNameByCode.get(setCode) || "").toLowerCase() : "";

    // Number filter: normalise once.
    const rawNum    = el.manualNum.value.trim();
    const numQ      = rawNum ? normN(rawNum.toLowerCase()) : "";

    // Condition / foilType: honour only when in-stock mode is active (they are
    // form defaults otherwise and shouldn't silently narrow the suggestions).
    const condQ     = inStockOn ? el.manualCond.value.trim().toLowerCase() : "";
    const foilQ     = (inStockOn && activeConfig.showFoilSelect !== false) ? el.manualFoil.value.trim().toLowerCase() : "";

    const out = [];
    for (const [nameLower, entries] of inventory.nameIndex) {
      if (!nameLower.startsWith(q)) continue;

      const hasMatch = entries.some(e => {
        if (e.qty <= 0) return false;                                      // always in-stock only
        if (plQ && e.productLine && e.productLine.toLowerCase() !== plQ) return false;
        if (setNameQ && (!e.setName || e.setName.toLowerCase() !== setNameQ)) return false;
        if (numQ) {
          const eNum    = normN(e.number.toLowerCase());
          const eBase   = e.number.includes("/")
            ? normN(e.number.split("/")[0].toLowerCase()) : eNum;
          const eSuffix = e.number.includes("-")
            ? normN(e.number.split("-").slice(-1)[0].toLowerCase()) : null;
          if (eNum !== numQ && eBase !== numQ && eSuffix !== numQ) return false;
        }
        if (condQ && e.condition.toLowerCase() !== condQ) return false;
        if (foilQ && e.foilType.toLowerCase()  !== foilQ) return false;
        return true;
      });

      if (hasMatch) out.push(entries[0].cardName);
    }
    out.sort((a, b) => a.localeCompare(b));
    return out.slice(0, 10);
  }

  function show(matches) {
    activeIdx = -1;
    list.innerHTML = matches.map((name, i) =>
      `<li class="set-typeahead-item" data-idx="${i}" data-name="${name.replace(/"/g,"&quot;")}" role="option">`+
        `<span class="sta-name" style="color:var(--text)">${name}</span>`+
      `</li>`
    ).join("");
    list.hidden = matches.length === 0;
  }

  function pick(name) {
    input.value = name;
    list.hidden = true;
    activeIdx   = -1;
    // Guard with `picking` so the input listener doesn't reopen the list.
    picking = true;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    picking = false;
  }

  function highlight(idx) {
    [...list.querySelectorAll(".set-typeahead-item")].forEach((el, i) =>
      el.classList.toggle("set-typeahead-item--active", i === idx)
    );
  }

  input.addEventListener("input", () => {
    if (picking) return;
    const q = input.value.trim().toLowerCase();
    show(q ? getMatches(q) : []);
  });

  input.addEventListener("keydown", e => {
    if (list.hidden) return;
    const items = list.querySelectorAll(".set-typeahead-item");
    if      (e.key === "ArrowDown") { e.preventDefault(); activeIdx = Math.min(activeIdx + 1, items.length - 1); highlight(activeIdx); }
    else if (e.key === "ArrowUp")   { e.preventDefault(); activeIdx = Math.max(activeIdx - 1, 0); highlight(activeIdx); }
    else if (e.key === "Enter" && activeIdx >= 0) { e.preventDefault(); pick(items[activeIdx].dataset.name); }
    else if (e.key === "Escape")    { list.hidden = true; }
  });

  input.addEventListener("blur",  () => setTimeout(() => { list.hidden = true; }, 150));
  list.addEventListener("mousedown", e => {
    const item = e.target.closest("[data-name]");
    if (item) { e.preventDefault(); pick(item.dataset.name); }
  });
}

/* ── Set-code enrichment ────────────────────────────────────────── */
// Walk every inventory entry (via nameIndex) and stamp _setCode using the
// pre-loaded setCodeByName table.  Called after EITHER load completes so we
// enrich as soon as both sources are available, regardless of which arrives first.
//
// TCGplayer and Scryfall use different set-name conventions — the matching
// requires several strategies beyond a direct lookup:
//
//   Direct       "Modern Masters 2017"              → "MM3"
//   UB prefix    "Universes Beyond: LTR"            → strip "Universes Beyond: " → "LTR"
//   Commander    "Commander: Adventures in…"         → reorder to "Adventures in… Commander"
//                but Scryfall sometimes shortens the name ("Tales of Middle-earth Commander"
//                instead of "The Lord of the Rings: Tales of Middle-earth Commander"), so
//                we fall back to a substring match against every Scryfall Commander set.
function enrichInventoryWithSetCodes() {
  if (!inventory?.nameIndex || !setCodeByName.size) return;

  // Build once: Scryfall commander sets with their base name (minus " Commander").
  // Used for the fuzzy Commander fallback.
  const scryfallCmdSets = scryfallSets
    .filter(s => s.type === "commander")
    .map(s => ({ code: s.code, base: s.name.toLowerCase().replace(/\s+commander$/i, "").trim() }));

  function resolveCode(tcgName) {
    const lc = tcgName.toLowerCase();

    // 1. Direct match.
    let code = setCodeByName.get(lc);
    if (code) return code;

    // 2. Strip "Universes Beyond: " prefix.
    const ubStripped = lc.replace(/^universes beyond:\s*/i, "");
    code = setCodeByName.get(ubStripped);
    if (code) return code;
    // 2b. UB-stripped name has no direct Scryfall match — the full set name may
    //     append " Commander" that TCGplayer's export omits.  Run the same fuzzy
    //     commander-set scan used in step 3b.
    //     e.g. "Universes Beyond: Warhammer 40,000" → ubStripped = "warhammer 40,000"
    //          → matches scryfallCmdSets entry with base "warhammer 40,000" → "40K".
    if (ubStripped !== lc) {
      for (const cs of scryfallCmdSets) {
        if (ubStripped.includes(cs.base)) return cs.code;
      }
    }

    // 3. "Commander: X" sets.
    const cmdM = tcgName.match(/^Commander:\s*(.+)$/i);
    if (cmdM) {
      const baseNorm = cmdM[1].toLowerCase().replace(/^universes beyond:\s*/i, "");
      // 3a. Try re-ordered name "X Commander".
      code = setCodeByName.get(baseNorm + " commander");
      if (code) return code;
      // 3b. Fuzzy: find the Scryfall commander set whose short base name is a
      //     substring of our (possibly longer) TCGplayer base name.
      for (const cs of scryfallCmdSets) {
        if (baseNorm.includes(cs.base)) return cs.code;
      }
    }

    // 4. Last-resort fuzzy: any IP-named commander set whose base name appears
    //    as a substring of tcgName.  Covers bare names like "Warhammer 40,000"
    //    that carry no recognisable prefix.  Excludes year-keyed sets whose base
    //    name starts with "commander" (e.g. "Commander 2016") to avoid false
    //    positives against unrelated product names.
    for (const cs of scryfallCmdSets) {
      if (!cs.base.startsWith("commander") && lc.includes(cs.base)) return cs.code;
    }

    return "";
  }

  for (const entries of inventory.nameIndex.values()) {
    for (const e of entries) {
      if (!e._setCode && e.setName) {
        e._setCode = resolveCode(e.setName);
      }
    }
  }
}

/* ── Scryfall sets catalogue ────────────────────────────────────── */
async function loadScryfallSets() {
  try {
    const sets = await fetchScryfallSets();
    scryfallSets = sets;
    for (const s of sets) {
      setCodeByName.set(s.name.toLowerCase(), s.code);
      setNameByCode.set(s.code, s.name);
    }
    enrichInventoryWithSetCodes();
    initSetTypeahead();
  } catch (e) {
    console.warn("[POS] Scryfall sets load failed:", e.message);
  }
}

/* ── Inventory load ─────────────────────────────────────────────── */
let _cardNameTypeaheadInited = false;
async function loadInventory() {
  try {
    el.inventoryStatus.textContent = "Loading inventory…";
    const csv = await downloadLiveExportCSV();
    inventory = parseLiveExportCSV(csv);
    _priceCache.clear();
    enrichInventoryWithSetCodes();
    el.inventoryStatus.textContent = `Inventory: ${inventory.size} SKUs loaded`;
    if (!_cardNameTypeaheadInited) { initCardNameTypeahead(); _cardNameTypeaheadInited = true; }
    renderCart();   // refresh price/stock badges if cart already has items
  } catch (e) {
    console.warn("[POS] Inventory load failed:", e.message);
    el.inventoryStatus.textContent = "Inventory unavailable — Market prices used";
  }
}

/* ── Settings ───────────────────────────────────────────────────── */

// Default values for every persisted setting.
// posFoilMults mirrors the mult fields in PRODUCT_LINE_CONFIGS.
const SETTINGS_DEFAULTS = {
  posTheme:        "light",
  posSheetId:      "135zI2id5QMKjwcY_UiB9h2D7AKC960VaaLRtihCmi9w",
  posSheetTab:     "Sheet1",
  posTaxRate:      7,
  posDefaultCond:  "",
  posDefaultFoil:  { "1":"","3":"","4":"","89":"" },
  posDefaultPL:    1,
  posHistPageSize: 10,
  posSellerKey:    "",   // TCGplayer seller key (e.g. "f25b4f42") — restricts mp-search to this seller
  posFoilMults: {
    "1":  { "Foil":1.38, "Nontraditional Foil":1.38 },
    "3":  { "Reverse Holofoil":1.50, "Holofoil":1.75 },
    "4":  { "Alternate Art":1.50, "Jolly Roger Foil":1.75 },
    "89": { "Foil":1.50, "Epic":3.00, "Showcase":2.00, "Rare":1.25 },
  },
};

// Live settings — read on startup, updated by initSettingsUI()
let settingsCfg = { ...SETTINGS_DEFAULTS };

async function loadAllSettings() {
  try {
    const stored = await chrome.storage.local.get(null);
    const cfg = { ...SETTINGS_DEFAULTS };
    for (const key of Object.keys(SETTINGS_DEFAULTS)) {
      if (stored[key] !== undefined) cfg[key] = stored[key];
    }
    // Deep-merge foil mults and default-foil (stored objects may be partial)
    cfg.posFoilMults   = { ...SETTINGS_DEFAULTS.posFoilMults,   ...(stored.posFoilMults   || {}) };
    cfg.posDefaultFoil = { ...SETTINGS_DEFAULTS.posDefaultFoil, ...(stored.posDefaultFoil || {}) };
    return cfg;
  } catch { return { ...SETTINGS_DEFAULTS }; }
}

function saveSettings(partial) {
  try { chrome.storage.local.set(partial).catch(() => {}); } catch (_) { /* storage unavailable */ }
}

/** Apply foil multipliers from settings to PRODUCT_LINE_CONFIGS. */
function applyFoilMults(mults) {
  for (const [plIdStr, printings] of Object.entries(mults || {})) {
    const plCfg = PRODUCT_LINE_CONFIGS[Number(plIdStr)];
    if (!plCfg) continue;
    for (const [printing, mult] of Object.entries(printings)) {
      if (plCfg.printingConfig[printing]) {
        plCfg.printingConfig[printing].mult = Number(mult) || plCfg.printingConfig[printing].mult;
      }
    }
  }
}

/** Populate the settings-pane foil dropdown for a given product line. */
function updateSettingsFoilOptions(plId) {
  const plCfg = PRODUCT_LINE_CONFIGS[plId] || PRODUCT_LINE_CONFIGS[1];
  el.settingsDefaultFoil.innerHTML =
    `<option value="">Any</option>` +
    Object.keys(plCfg.printingConfig).map(k => `<option value="${k}">${k}</option>`).join("");
  const saved = (settingsCfg.posDefaultFoil || {})[String(plId)] ?? "";
  el.settingsDefaultFoil.value = saved;
}

/** Fill the settings pane fields from the current cfg, then wire all listeners. */
function initSettingsUI() {
  const cfg = settingsCfg;

  // ── Populate fields ──────────────────────────────────────────────
  el.settingsSheetId.value      = cfg.posSheetId;
  el.settingsSheetTab.value     = cfg.posSheetTab;
  el.settingsTaxRate.value      = (Number(cfg.posTaxRate) || 0).toFixed(1);
  el.settingsDefaultCond.value  = cfg.posDefaultCond;
  el.settingsDefaultPL.value    = String(cfg.posDefaultPL);
  el.settingsHistPageSize.value = String(cfg.posHistPageSize || 10);
  el.settingsSellerKey.value    = cfg.posSellerKey || "";
  updateSettingsFoilOptions(Number(el.settingsDefaultPL.value));

  // ── Foil multiplier inputs (generated) ───────────────────────────
  const multInputs = new Map();  // "plId:printing" → <input>
  el.settingsMultsCont.innerHTML = "";
  for (const [plIdStr, plCfg] of Object.entries(PRODUCT_LINE_CONFIGS)) {
    const nonNormal = Object.entries(plCfg.printingConfig)
      .filter(([k]) => k !== "Normal");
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
        (cfg.posFoilMults?.[plIdStr]?.[printing] ?? pcfg.mult).toFixed(2)
      );
      grid.appendChild(span);
      grid.appendChild(inp);
      multInputs.set(`${plIdStr}:${printing}`, inp);
    }
    details.appendChild(grid);
    el.settingsMultsCont.appendChild(details);
  }

  // ── Theme ────────────────────────────────────────────────────────
  function applyTheme(theme) {
    if (theme === "light") document.documentElement.setAttribute("data-theme","light");
    else                   document.documentElement.removeAttribute("data-theme");
    el.themeDarkBtn.classList.toggle("active",   theme !== "light");
    el.themeDarkBtn.setAttribute("aria-pressed", String(theme !== "light"));
    el.themeLightBtn.classList.toggle("active",  theme === "light");
    el.themeLightBtn.setAttribute("aria-pressed",String(theme === "light"));
    settingsCfg.posTheme = theme;
    saveSettings({ posTheme: theme });
  }
  applyTheme(cfg.posTheme);
  el.themeDarkBtn.addEventListener("click",  () => applyTheme("dark"));
  el.themeLightBtn.addEventListener("click", () => applyTheme("light"));

  // ── Open / close ─────────────────────────────────────────────────
  function openSettings() {
    el.settingsPane.classList.add("open");
    el.settingsOverlay.classList.add("open");
    el.settingsPane.removeAttribute("aria-hidden");
    el.settingsBtn.setAttribute("aria-expanded","true");
    el.closeSettingsBtn.focus();
  }
  function closeSettings() {
    el.settingsPane.classList.remove("open");
    el.settingsOverlay.classList.remove("open");
    el.settingsPane.setAttribute("aria-hidden","true");
    el.settingsBtn.setAttribute("aria-expanded","false");
    el.settingsBtn.focus();
  }
  el.settingsBtn.addEventListener("click", openSettings);
  el.closeSettingsBtn.addEventListener("click", closeSettings);
  el.settingsOverlay.addEventListener("click", closeSettings);
  el.settingsPane.addEventListener("keydown", e => { if (e.key==="Escape") closeSettings(); });

  // ── Default product line ─────────────────────────────────────────
  el.settingsDefaultPL.addEventListener("change", async () => {
    const newPL = Number(el.settingsDefaultPL.value);
    settingsCfg.posDefaultPL = newPL;
    saveSettings({ posDefaultPL: newPL });
    updateSettingsFoilOptions(newPL);
    // Also switch the active product line immediately
    if (newPL !== productLineId) await switchProductLine(newPL);
    // After switch, restore foil default for the new PL
    const savedFoil = (settingsCfg.posDefaultFoil || {})[String(newPL)] ?? "";
    if ([...el.manualFoil.options].some(o => o.value === savedFoil))
      el.manualFoil.value = savedFoil;
    updateSettingsFoilOptions(newPL);  // re-sync after switch
  });

  // ── Default condition ────────────────────────────────────────────
  el.settingsDefaultCond.addEventListener("change", () => {
    const v = el.settingsDefaultCond.value;
    settingsCfg.posDefaultCond = v;
    saveSettings({ posDefaultCond: v });
    el.manualCond.value = v;
  });

  // ── Default foil ─────────────────────────────────────────────────
  el.settingsDefaultFoil.addEventListener("change", () => {
    const plId = String(el.settingsDefaultPL.value);
    const v    = el.settingsDefaultFoil.value;
    settingsCfg.posDefaultFoil = { ...(settingsCfg.posDefaultFoil || {}), [plId]: v };
    saveSettings({ posDefaultFoil: settingsCfg.posDefaultFoil });
    // Apply to search bar if this is the active PL
    if (Number(plId) === productLineId &&
        [...el.manualFoil.options].some(o => o.value === v))
      el.manualFoil.value = v;
  });

  // ── Default tax rate ─────────────────────────────────────────────
  el.settingsTaxRate.addEventListener("change", () => {
    const v = Math.min(20, Math.max(0, parseFloat(el.settingsTaxRate.value) || 0));
    el.settingsTaxRate.value = v.toFixed(1);
    settingsCfg.posTaxRate = v;
    saveSettings({ posTaxRate: v });
    el.taxInput.value = v.toFixed(1);
    updateTotals();
  });

  // ── Sheets ID / Tab ──────────────────────────────────────────────
  function saveSheetConfig() {
    const id  = el.settingsSheetId.value.trim();
    const tab = el.settingsSheetTab.value.trim() || "Sheet1";
    settingsCfg.posSheetId  = id;
    settingsCfg.posSheetTab = tab;
    saveSettings({ posSheetId: id, posSheetTab: tab });
    setSheetConfig(id, tab);
  }
  el.settingsSheetId.addEventListener("blur",  saveSheetConfig);
  el.settingsSheetTab.addEventListener("blur", saveSheetConfig);

  // ── Test Sheets connection ───────────────────────────────────────
  el.settingsTestSheets.addEventListener("click", async () => {
    saveSheetConfig();
    el.settingsSheetsStatus.textContent = "Testing…";
    el.settingsSheetsStatus.className   = "settings-status";
    el.settingsTestSheets.disabled = true;
    try {
      const { getAuthToken } = await import("./sheetsIntegration.js");
      const token = await getAuthToken(false);
      const info = await testSheetConnection(
        el.settingsSheetId.value.trim(),
        el.settingsSheetTab.value.trim() || "Sheet1",
        token
      );
      if (info.tabFound) {
        el.settingsSheetsStatus.textContent = `✓ "${info.title}"`;
        el.settingsSheetsStatus.className   = "settings-status settings-status--ok";
      } else {
        const tabs = info.tabs.slice(0,3).join(", ");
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

  // ── Reload inventory ─────────────────────────────────────────────
  el.settingsReloadInv.addEventListener("click", async () => {
    el.settingsInvStatus.textContent = "Reloading…";
    el.settingsInvStatus.className   = "settings-status";
    el.settingsReloadInv.disabled = true;
    try {
      await loadInventory();
      const skus = inventory.size;
      el.settingsInvStatus.textContent = `✓ ${skus.toLocaleString()} SKUs`;
      el.settingsInvStatus.className   = "settings-status settings-status--ok";
    } catch {
      el.settingsInvStatus.textContent = "Failed — check session";
      el.settingsInvStatus.className   = "settings-status settings-status--err";
    } finally {
      el.settingsReloadInv.disabled = false;
    }
  });

  // ── Seller key ───────────────────────────────────────────────────
  el.settingsSellerKey.addEventListener("change", () => {
    const v = el.settingsSellerKey.value.trim();
    settingsCfg.posSellerKey = v;
    saveSettings({ posSellerKey: v });
  });

  // ── Foil multipliers ─────────────────────────────────────────────
  function saveAllMults() {
    const mults = {};
    for (const [key, inp] of multInputs) {
      const [plIdStr, printing] = key.split(/:(.+)/);
      const v = Math.max(0.5, Math.min(10, parseFloat(inp.value) || 1));
      inp.value = v.toFixed(2);
      if (!mults[plIdStr]) mults[plIdStr] = {};
      mults[plIdStr][printing] = v;
      // Update live config
      const plCfg = PRODUCT_LINE_CONFIGS[Number(plIdStr)];
      if (plCfg?.printingConfig?.[printing])
        plCfg.printingConfig[printing].mult = v;
    }
    settingsCfg.posFoilMults = mults;
    saveSettings({ posFoilMults: mults });
    _priceCache.clear();
  }
  for (const inp of multInputs.values()) {
    inp.addEventListener("change", saveAllMults);
  }

  // ── History page size ────────────────────────────────────────────
  el.settingsHistPageSize.addEventListener("change", () => {
    const v = Math.max(5, Math.min(100, parseInt(el.settingsHistPageSize.value) || 10));
    el.settingsHistPageSize.value = String(v);
    settingsCfg.posHistPageSize = v;
    saveSettings({ posHistPageSize: v });
  });
}

/* ── Initialise ─────────────────────────────────────────────────── */
(async () => {
  // 1. Load all persisted settings and apply early side-effects
  settingsCfg = await loadAllSettings();

  // Auto-detect the TCGplayer seller key from the LastSeller cookie if the
  // user hasn't manually set one.  TCGplayer writes this cookie whenever the
  // browser visits a seller's store page, so it's available without any extra
  // login step.  It is used as the effective seller key for all mp-search
  // requests so that "in stock = on" searches are automatically scoped to that
  // seller's live listings, not the entire TCGplayer marketplace.
  if (!settingsCfg.posSellerKey) {
    try {
      const { sellerKey } = await chrome.runtime.sendMessage({ type: "GET_TCGP_SELLER_KEY" });
      if (sellerKey) settingsCfg.posSellerKey = sellerKey;
    } catch { /* background may not be ready yet — ignore */ }
  }

  // Apply foil multipliers before any pricing call
  applyFoilMults(settingsCfg.posFoilMults);

  // Apply saved product line (direct state mutation — no cart warning, no inv reload yet)
  const savedPL = Number(settingsCfg.posDefaultPL) || 1;
  if (savedPL !== 1 && PRODUCT_LINE_CONFIGS[savedPL]) {
    productLineId = savedPL;
    activeConfig  = PRODUCT_LINE_CONFIGS[savedPL];
    FOIL_TYPES    = { ...activeConfig.printingConfig };
    el.productLineTxt.textContent = activeConfig.label;
    const showSet = activeConfig.showSetCode === true;
    el.manualSetWrap.style.display = showSet ? "" : "none";
    el.verifySetWrap.style.display = showSet ? "" : "none";
    el.manualSet.placeholder = activeConfig.setPlaceholder;
    el.manualNum.placeholder = activeConfig.numPlaceholder;
    const tokenField = document.getElementById("token-toggle-field");
    if (tokenField) tokenField.style.display = (savedPL === 1) ? "" : "none";
  }

  // Apply Sheets config
  setSheetConfig(settingsCfg.posSheetId, settingsCfg.posSheetTab);

  // 2. Restore cart from previous session
  try {
    const saved = await chrome.storage.session.get("posCart");
    if (saved.posCart && Array.isArray(saved.posCart) && saved.posCart.length) {
      state.cart = saved.posCart;
      el.scannerStatus.textContent = `Restored ${saved.posCart.length} cart item(s) from previous session.`;
    }
  } catch { /* storage not available in this context */ }

  await checkSession();

  // 3. Populate foil-type selects and chips for the active product line
  updateFoilSelects();
  updateChips();
  // Hide printing select for product lines where it doesn't apply
  if (activeConfig.showFoilSelect === false) {
    if (el.manualFoilWrap) el.manualFoilWrap.style.display = "none";
    el.manualFoil.value = "";
  }

  // 4. Apply UI defaults from settings (after selects are populated)
  const savedFoil = (settingsCfg.posDefaultFoil || {})[String(productLineId)] ?? "";
  if (activeConfig.showFoilSelect !== false && [...el.manualFoil.options].some(o => o.value === savedFoil))
    el.manualFoil.value = savedFoil;
  el.manualCond.value  = settingsCfg.posDefaultCond ?? "";
  el.taxInput.value    = (Number(settingsCfg.posTaxRate) || 0).toFixed(1);

  // 5. Load scan batch options from ql-api; fall back to hardcoded MTG defaults
  if (sessionOk) {
    try {
      const variants = await getProductLineVariants(activeConfig.qlProductLineId);
      batchOptions   = buildBatchOptions(variants);
      applyVariants(variants, activeConfig);
      updateFoilSelects();
      // Re-apply foil default after variants update regenerated the select
      if (activeConfig.showFoilSelect !== false && [...el.manualFoil.options].some(o => o.value === savedFoil))
        el.manualFoil.value = savedFoil;
    } catch {
      batchOptions = MTG_DEFAULT_OPTIONS;
    }
    loadInventory();
    loadScryfallSets();
  } else {
    batchOptions = MTG_DEFAULT_OPTIONS;
    el.inventoryStatus.textContent = "Session expired — please log into TCGplayer.";
  }

  renderQueue();
  renderCart();

  // 6. Init settings pane UI (event listeners + DOM population)
  initSettingsUI();
})();

// ── Resize handle: search drawer ↕ cart ──────────────────────────────────────
(function initDrawerResize() {
  const handle      = document.getElementById("drawer-resize-handle");
  const manualBarEl = document.querySelector(".manual-bar");
  if (!handle || !manualBarEl) return;

  let dragging = false, startY = 0, startH = 0;
  const MIN_H = 72;

  function beginDrag(clientY) {
    dragging = true;
    startY   = clientY;
    startH   = manualBarEl.getBoundingClientRect().height;
    document.body.style.userSelect = "none";
    handle.classList.add("dragging");
  }
  function moveDrag(clientY) {
    if (!dragging) return;
    const delta = clientY - startY;
    const maxH  = window.innerHeight * 0.72;
    const newH  = Math.max(MIN_H, Math.min(startH + delta, maxH));
    manualBarEl.style.height = newH + "px";
  }
  function endDrag() {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor     = "";
    document.body.style.userSelect = "";
    handle.classList.remove("dragging");
  }

  handle.addEventListener("mousedown", e => {
    beginDrag(e.clientY);
    document.body.style.cursor = "ns-resize";
    e.preventDefault();
  });
  document.addEventListener("mousemove", e => moveDrag(e.clientY));
  document.addEventListener("mouseup",   endDrag);

  handle.addEventListener("touchstart", e => {
    beginDrag(e.touches[0].clientY);
    e.preventDefault();
  }, { passive: false });
  document.addEventListener("touchmove", e => {
    if (dragging) { moveDrag(e.touches[0].clientY); e.preventDefault(); }
  }, { passive: false });
  document.addEventListener("touchend", endDrag);

  // Double-click to reset to natural (auto) height
  handle.addEventListener("dblclick", () => { manualBarEl.style.height = ""; });
})();

// ── Test hook (activated only when test runner sets window.__POS_TEST_MODE) ──
// In normal use this block never executes; it is NOT on the hot path.
// The CDP test suite injects __POS_TEST_MODE via Page.addScriptToEvaluateOnNewDocument
// before reload, so module-private state becomes inspectable during test runs.
if (window.__POS_TEST_MODE) {
  window.__posTest = {
    get computeSku()           { return computeSku; },
    get persistCart()          { return persistCart; },
    get pendingBatchIds()      { return pendingBatchIds; },
    get _searchSeq()           { return _searchSeq; },
    get _priceCache()          { return _priceCache; },
    get inventory()            { return inventory; },
    get sessionOk()            { return sessionOk; },
    get state()                { return state; },
    get PRODUCT_LINE_CONFIGS() { return PRODUCT_LINE_CONFIGS; },
    get parseLiveExportCSV()   { return parseLiveExportCSV; },
    get resolvePrice()         { return resolvePrice; },
    get switchProductLine()    { return switchProductLine; },
    get loadInventory()        { return loadInventory; },
    get finishAndClear()       { return finishAndClear; },
    get renderCart()           { return renderCart; },
    get updateTotals()         { return updateTotals; },
    get FOIL_TYPES()           { return FOIL_TYPES; },
    get CONDITIONS()           { return CONDITIONS; },
  };
}

