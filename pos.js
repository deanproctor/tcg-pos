import {
  getProductLines,
  getProductLineVariants, buildBatchOptions, MTG_DEFAULT_OPTIONS,
  createScanBatch, getUploadUrls, uploadFileToS3,
  getBatchStatus, getMatchedBatchItems, getUnidentifiedBatchItems,
  deleteScanBatch,
  downloadLiveExportCSV, parseLiveExportCSV,
  buildDeductionCSV, runDeductionPipeline,
  searchSellerInventory, searchInventoryMap,
  scryfallCardLookup, scryfallImageUrl, scryfallSearch, scryfallSetLookup,
  tcgMarketPriceLookup, tcgSkuMarketPrices,
} from "./tcgApi.js";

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
    productLineName: "One Piece Card Game",
    categoryId:      68,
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
    // The productLineName must match the "Product Line" column in the live export CSV exactly.
    productLineName: "Riftbound League of Legends Trading Card Game",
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
  manualCond:     document.getElementById("manual-cond"),
  manualStatus:   document.getElementById("manual-status"),
  manualTray:     document.getElementById("manual-results-tray"),
  trayTitle:      document.getElementById("tray-title"),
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
  // TCGplayer CDN: try _1000w first; onerror falls back to _400w.
  function getLargeSrc(src) {
    if (!src) return src;
    if (src.includes("tcgplayer-cdn"))     return src.replace(/_\d+w\./, "_1000w.");
    if (src.includes("cards.scryfall.io")) return src.replace("/small/", "/normal/");
    return src;
  }

  function getFallbackSrc(src) {
    if (!src) return src;
    if (src.includes("tcgplayer-cdn")) return src.replace(/_\d+w\./, "_400w.");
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
          confidence:   item.confidence  || "Unknown",
          // "Good" and "High" are both valid Roca Vision outcomes; only warn below that.
          // item.confidence may arrive as a numeric score (0–1) from some API versions,
          // so coerce to string before calling toLowerCase.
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
  // If the user left printing/condition as "Any", resolve to the best in-stock
  // match from inventory, otherwise default to Normal / Near Mint.
  const foilTypesMap  = buildFoilTypes(card.availableVariants);
  // Resolve foilType: use explicitly passed value if available in this product's
  // variants, otherwise fall back to the first available variant (usually Normal).
  const firstVariant  = Object.keys(foilTypesMap)[0] ?? "Normal";
  const resolvedFoil  = (foilType && foilTypesMap[foilType])
    ? foilType
    : (card.variantTags?.find(t => foilTypesMap[t]) ?? firstVariant);
  const resolvedCond  = condition || "Near Mint";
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

async function handleManualSubmit(e) {
  if (e) e.preventDefault();
  const setCode   = el.manualSet.value.trim();
  const cardNum   = el.manualNum.value.trim();
  const cardName  = el.manualName.value.trim();
  const foilType  = el.manualFoil.value;
  const condition = el.manualCond.value;
  const isToken   = el.btnTokenToggle.classList.contains("active");
  const inStockOnly = el.btnInStockToggle.classList.contains("active");
  if (!setCode && !cardNum && !cardName) {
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
    }

    // ── Scryfall set-only lookup (MTG, set code given, no collector number) ──
    // When only a set code is typed with no card number the card lookup above is
    // skipped and sfSetName stays "".  Without the full set name ("Tempest") the
    // inventory filter's substring check can never match the CSV's "Set Name"
    // column — "TMP" is not a substring of "Tempest".  A lightweight /sets/{code}
    // call resolves the full name so both the inventory filter and the catalog
    // set-filter below work correctly.
    if (setCode && !cardNum && activeConfig.categoryId === 1 /* MTG */ && !sfSetName) {
      el.manualStatus.textContent = "Searching Scryfall…";
      sfSetName = await scryfallSetLookup(setCode);
      if (_searchSeq !== mySeq) return;
    }

    // Resolved search inputs: Scryfall name overrides an empty name field, but
    // the user's explicit name is kept if they typed one (Scryfall is a fallback).
    // When token mode is on, only use the Scryfall name if the card Scryfall found
    // is itself a token — otherwise the name would be a regular card name and
    // "Blue Ward Token" would match nothing (or worse, a wrong card).
    const sfIsToken   = /\btoken\b/i.test(sfCard?.type_line ?? "");
    resolvedName          = cardName || (sfIsToken ? sfCard?.name : "") || "";
    const resolvedSetName = sfSetName || setCode;    // prefer full set name for inventory filter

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
      const tokenSetCode  = "t" + setCode.toLowerCase();
      const sfTokenCards  = await scryfallSearch(`type:token set:${tokenSetCode}`);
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
    const catalogPromise =
      // ── Case A: no name, number only ─────────────────────────────────────────
      // Parallel queries for stripped ("46") and zero-padded ("0046") number forms.
      paddedNum
      ? Promise.all([
          searchSellerInventory(searchName, cardNum,   activeConfig.categoryId, catalogLimit),
          searchSellerInventory(searchName, paddedNum, activeConfig.categoryId, catalogLimit, true),
        ]).then(([a, b]) => mergeCatalog([a, b]))
      // ── Case B: set + name, no number (MTG) ──────────────────────────────────
      // For each collector number Scryfall found in the set, query TCGplayer with
      // "251 plains" (stripped number + name).  TCGplayer product names embed the
      // collector number without zero-padding ("Plains (251)", not "Plains (0251)"),
      // so "251 plains" returns 11 matches; "0251 plains" returns 0.
      // The broad name-only query ("plains") is intentionally omitted — with 982
      // "plains" in TCGplayer, alphabetical page 1 of 100 never reaches #251.
      : sfSetNums.length
      ? Promise.all(sfSetNums.map(num =>
          searchSellerInventory(searchName, num, activeConfig.categoryId, catalogLimit, true)
        )).then(mergeCatalog)
      // ── Case C: name + plain integer number ───────────────────────────────────
      // Dual query: (1) name-only → finds Syndicate Enforcer via TCGplayer FTS;
      //             (2) padded-number+name → finds "Plains (0251)" specifically.
      : altNumForNameQuery
      ? Promise.all([
          searchSellerInventory(searchName, cardNum,            activeConfig.categoryId, catalogLimit),
          searchSellerInventory(searchName, altNumForNameQuery, activeConfig.categoryId, catalogLimit, true),
        ]).then(([a, b]) => mergeCatalog([a, b]))
      // ── Case D: single query (name only, or no useful alternate number form) ──
      // ── Case E: token set browse — token+setCode, no name/number ─────────────
      // sfTokenNames lists every distinct token name in the companion Scryfall set
      // (e.g. ttrk → ["Officer","Borg","Klingon Warrior",…]).  One TCGplayer query
      // per name fires with the token name as searchValue only (cardName="") so the
      // client-side substring filter doesn't reject double-sided token product names
      // like "Ape // Officer (0008) Double-Sided Token" where "Officer Token" is not
      // a contiguous substring.  The post-merge isToken filter still guarantees
      // only token products survive.
      : sfTokenNames.length
      ? Promise.all(sfTokenNames.map(name =>
          searchSellerInventory("", "", activeConfig.categoryId, catalogLimit, false, `${name} Token`)
        )).then(mergeCatalog)
      : searchSellerInventory(searchName, cardNum, activeConfig.categoryId, catalogLimit);

    const invPromise = inventory.size > 0
      ? Promise.resolve(searchInventoryMap(inventory, cardNum, resolvedName, resolvedSetName, isToken, activeConfig.productLineName))
      : Promise.resolve([]);

    const [catalogRaw, invRaw] = await Promise.all([catalogPromise, invPromise]);
    if (_searchSeq !== mySeq) return;  // newer search started; discard stale results

    // Key helpers — defined here so they're available throughout the merge logic.
    const dedupKey    = c => `${c.name}|${normNum(c.num)}`.toLowerCase();
    const _invDedupKey = c => `${c.name}|${normNum(c.num)}|${(c.variantTags||[]).join(",")}`.toLowerCase(); // reserved for future variant-aware dedup
    // firstFaceKey: matches DFC tokens "A // B|4 // 17" → "A|4"
    const firstFaceKey = c => {
      const firstName = c.name.includes(" // ") ? c.name.split(" // ")[0].trim() : c.name;
      const firstNum  = c.num.includes(" // ")  ? c.num.split(" // ")[0].trim()  : c.num;
      return `${firstName}|${bareNum(firstNum)}`.toLowerCase();
    };
    // baseNameKey: strips the trailing paren variant from name + normalises num.
    // e.g. "Sanguinary Priest (Surge Foil)|53" → "sanguinary priest|53"
    //      "Sanguinary Priest|53★"             → "sanguinary priest|53"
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
    const invNeedingImages = invRaw.filter(c =>
      !catalogByKey.has(dedupKey(c)) &&
      !catalogByKey.has(firstFaceKey(c)) &&
      !catalogByBareKey.has(baseNameKey(c))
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
        uniquePairs.map(c => {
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
          // Three-pass targeted search strategy:
          //
          // Pass 1 — stripped name + zero-padded num prepended to SearchValue.
          //   "0561 Island (Surge Foil)"
          //   includeNumInQuery=true preserves the zero-padding that TCGplayer's
          //   full-text engine needs to match "(0561)" in a product name.
          //
          // Pass 2 — stripped name, no num in SearchValue; num applied client-side.
          //   "Island (Surge Foil)"  then filter to num 561
          //   Handles products where prepending the number confuses the search engine.
          //
          // Pass 3 — exact product name from the inventory CSV, no num constraint.
          //   "Island (0561) (Surge Foil)"
          //   TCGplayer ranks exact product-name matches at the top, so this reliably
          //   finds keyword-variant items (Surge Foil, Showcase, Borderless) that sit
          //   beyond the first-page of results for a broad name query.
          //   Only attempted when c.name differs from the stripped searchName.
          return searchSellerInventory(searchName, num, activeConfig.categoryId, undefined, true)
            .catch(() => [])
            .then(async hits => {
              if (hits.length > 0) return hits;
              if (!searchName) return hits;

              // Pass 2: name-only query, client-side num filter.
              const nameOnly = await searchSellerInventory(searchName, "", activeConfig.categoryId)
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

              // Pass 3: exact product name — only when it differs from searchName.
              if (!c.name || c.name.trim() === searchName) return filtered;
              return searchSellerInventory(c.name.trim(), "", activeConfig.categoryId)
                .catch(() => []);
            });
        })
      )).flat();
      if (_searchSeq !== mySeq) return;  // newer search started during image fetch
      for (const ec of extraResults) {
        if (!catalogByKey.has(dedupKey(ec)))           catalogByKey.set(dedupKey(ec), ec);
        if (!catalogByBareKey.has(baseNameKey(ec)))    catalogByBareKey.set(baseNameKey(ec), ec);
        if (!catalogByCoreKey.has(coreNameKey(ec)))    catalogByCoreKey.set(coreNameKey(ec), ec);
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
      if (!hit) return c;
      // Keep the inventory result's own variantTags (they come from the CSV foilType
      // and are authoritative).  Only take image, tcgplayerId, setName from the catalog.
      return { ...c, img: hit.img, tcgplayerId: hit.tcgplayerId, setName: hit.setName || c.setName };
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

    // Sort inventory hits by stock qty descending so the most-stocked card is first.
    invEnriched.sort((a, b) => {
      const pa = resolvePrice({ baseSku: a.baseSku, name: a.name, num: a.num, marketPrice: a.marketPrice, foilType, condition });
      const pb = resolvePrice({ baseSku: b.baseSku, name: b.name, num: b.num, marketPrice: b.marketPrice, foilType, condition });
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
      const sfTokenCards = await scryfallSearch(`type:token set:${tokenSetCode}`);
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
      const pa = resolvePrice({ baseSku: a.baseSku, name: a.name, num: a.num, marketPrice: a.marketPrice, foilType, condition });
      const pb = resolvePrice({ baseSku: b.baseSku, name: b.name, num: b.num, marketPrice: b.marketPrice, foilType, condition });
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
  el.trayTitle.textContent = `${results.length} matches — click to add`;
  el.manualResultsGrid._results = results;
  el.manualResultsGrid.innerHTML = results.map((c,i) => {
    const p = resolvePrice({ baseSku:c.baseSku, name:c.name, num:c.num, marketPrice:c.marketPrice, foilType, condition });
    const inStock  = p.stock != null && p.stock > 0;
    const badge    = `<span style="color:var(--${inStock ? "green" : "amber"});font-weight:700;">${fmt(p.unitPrice)}</span>`;
    const stockBadge = inStock
      ? `<span style="color:var(--green);font-size:10px">✓ ${p.stock} in stock</span>`
      : `<span style="color:var(--muted);font-size:10px">not in inventory</span>`;
    const skuLabel = (p.sku != null && p.sku !== 0) ? `SKU ${p.sku}` : "";
    // Variant tag chips
    const foilTags    = ["Foil","Surge Foil","Etched Foil","Nontraditional Foil","Holofoil","Reverse Holofoil","Jolly Roger Foil"];
    const specialTags = ["Showcase","Borderless","Extended Art","Alternate Art","Serialized","Double Rainbow","Gold-Stamped"];
    const tags = (c.variantTags || []);
    const tagHtml = tags.length
      ? `<div class="variant-tags">${tags.map(t => {
          const cls = foilTags.includes(t) ? "variant-tag--foil" : specialTags.includes(t) ? "variant-tag--special" : "";
          return `<span class="variant-tag ${cls}">${esc(t)}</span>`;
        }).join("")}</div>`
      : "";
    return `<div class="result-card${inStock ? " result-card--in-stock" : ""}" data-idx="${i}">
      <img class="card-img-fallback" src="${esc(c.img)}" />
      <div class="result-meta">
        <strong>${esc(c.name)}</strong>
        <span style="color:var(--muted)">${esc(c.set)} #${esc(c.num)}${c.setName ? ` · ${esc(c.setName)}` : ""}</span>
        ${tagHtml}${badge} ${stockBadge}${skuLabel ? ` <span style="color:var(--muted);font-size:10px">${esc(skuLabel)}</span>` : ""}
      </div></div>`;
  }).join("");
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
      const list = el.manualResultsGrid._results ?? [];
      const imgs = el.manualResultsGrid.querySelectorAll(".card-img-fallback");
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
        r.img = url;                     // keep _results in sync for the preview handler
        if (imgs[i]) imgs[i].src = url;  // update live DOM <img> without re-rendering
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
      for (const ft of foilsToTry) {
        const secKey = `${nameLow}|${item.num}|${dropCond}|${ft}`.toLowerCase();
        hit = inventory.get(secKey);
        if (hit) break;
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
    const confLevel = (item.confidence || "").toLowerCase();
    const confBadge = item.lowConfidence
      ? `<button class="badge-warn" data-action="verify" data-id="${item.rowId}">⚠ ${esc(item.confidence || "Low")} Confidence · Click to Verify</button>`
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
el.taxInput.addEventListener("input", updateTotals);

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
    if (deductItems.length === 0) {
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

/* ── Google Sheets ────────────────────────────────────────────────── */
const SHEET_ID  = "135zI2id5QMKjwcY_UiB9h2D7AKC960VaaLRtihCmi9w";
const SHEET_TAB = "Sheet1";
const SHEET_COLS = ["Date","Sale ID","Card","Set","Set Name","#","Foil","Condition","Qty","Unit Price","Line Total","SKU"];

/** Obtain a Google OAuth token silently; throws if not yet authorized. */
function getAuthToken(interactive = false) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken(
      { interactive, scopes: ["https://www.googleapis.com/auth/spreadsheets"] },
      token => {
        const err = chrome.runtime.lastError?.message;
        if (err || !token) reject(new Error(err || "No token"));
        else resolve(token);
      }
    );
  });
}

/** Evict the stale cached token then get a fresh one interactively. */
async function refreshAuthToken() {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive: false,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"] }, old => {
      const evict = old
        ? cb => chrome.identity.removeCachedAuthToken({ token: old }, cb)
        : cb => cb();
      evict(() => {
        chrome.identity.getAuthToken({ interactive: true,
          scopes: ["https://www.googleapis.com/auth/spreadsheets"] }, token => {
          const err = chrome.runtime.lastError?.message;
          if (err || !token) reject(new Error(err || "No token"));
          else resolve(token);
        });
      });
    });
  });
}

/** Low-level append: POST rows to the sheet, return rows written. */
async function sheetsAppend(rows, token) {
  if (!rows.length) return 0;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/`
    + `${encodeURIComponent(SHEET_TAB)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const resp = await fetch(url, {
    method:  "POST",
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    body:    JSON.stringify({ values: rows }),
  });
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
  return (await resp.json()).updates?.updatedRows ?? rows.length;
}

/** Read all data rows from the sheet (skips header). Returns array of row arrays. */
async function sheetsReadAll(token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/`
    + encodeURIComponent(SHEET_TAB);
  const resp = await fetch(url, { headers: { "Authorization": `Bearer ${token}` } });
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
  const rows = (await resp.json()).values || [];
  // Skip header row (first row where col 0 === "Date")
  if (rows.length && rows[0][0] === "Date") return rows.slice(1);
  return rows;
}

/**
 * Write the header row if A1 is empty. Runs at most once per page load
 * (session-scoped flag), and only if A1 is actually empty.
 */
let _headerEnsured = false;
async function ensureSheetsHeader(token) {
  if (_headerEnsured) return;
  const url  = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/`
    + encodeURIComponent(SHEET_TAB + "!A1");
  const resp = await fetch(url, { headers: { "Authorization": `Bearer ${token}` } });
  if (resp.ok) {
    const a1 = ((await resp.json()).values?.[0]?.[0] || "").toString().trim();
    if (a1 === "Date") { _headerEnsured = true; return; }
  }
  await sheetsAppend([SHEET_COLS], token);
  _headerEnsured = true;
}

/** Convert a sale record into sheet row arrays (one per line item). */
function saleToRows(record) {
  const dateStr = new Date(record.ts).toLocaleString("en-US", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: true,
  });
  return record.items.map(item => [
    dateStr, String(record.id),
    item.name, item.set || "", item.setName || "", item.num || "",
    item.foilType || "", item.condition || "",
    item.qty, item.unitPrice,
    parseFloat((item.unitPrice * item.qty).toFixed(2)),
    item.sku || "",
  ]);
}

/**
 * Append a single sale record to the sheet.
 * Tries silently; on 401 evicts the stale token and surfaces a re-auth nudge.
 */
async function appendSaleToSheets(record) {
  let token;
  try { token = await getAuthToken(false); }
  catch { return { noAuth: true }; }
  try {
    await ensureSheetsHeader(token);
    await sheetsAppend(saleToRows(record), token);
    return { ok: true };
  } catch (err) {
    if (err.status === 401) {
      chrome.identity.removeCachedAuthToken({ token }, () => {});
      return { needsReauth: true };
    }
    throw err;
  }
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

  state.cart = [];
  chrome.storage.session.remove("posCart").catch(() => {});
  el.creditInput.value = "0.00";
  renderCart();
  if (_checkoutTrapCleanup) { _checkoutTrapCleanup(); _checkoutTrapCleanup = null; }
  el.checkoutModal.classList.remove("open");
  el.scannerStatus.textContent = "Transaction complete. Cart cleared.";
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
(function () {
  const PAGE_SIZE   = 10;   // transactions per page
  const modal       = document.getElementById("history-modal");
  const searchInput = document.getElementById("history-search");
  const resultsDiv  = document.getElementById("history-results");
  const countSpan   = document.getElementById("history-count");
  const openBtn        = document.getElementById("history-btn");
  const closeFtrBtn    = document.getElementById("close-history-footer-btn");
  const sheetsPill     = document.getElementById("sheets-status-pill");
  const sheetsStatusDot  = document.getElementById("sheets-status-dot");
  const sheetsStatusText = document.getElementById("sheets-status-text");
  let trapCleanup      = null;

  function setSheetsStatus(state) {
    // state: "checking" | "connected" | "error"
    sheetsPill.classList.remove("checking", "expired");
    sheetsStatusDot.className = "";
    if (state === "checking") {
      sheetsPill.classList.add("checking");
      sheetsStatusDot.className = "dot-blue";
      sheetsStatusText.textContent = "Checking\u2026";
      sheetsPill.title = "Google Sheets \u2014 checking connection";
    } else if (state === "connected") {
      sheetsStatusDot.className = "dot";   // green dot
      sheetsStatusText.textContent = "Sheets Connected";
      sheetsPill.title = "Google Sheets \u2014 connected";
    } else {
      sheetsPill.classList.add("expired");
      sheetsStatusDot.className = "dot";   // .expired .dot → red via CSS
      sheetsStatusText.textContent = "Re-authorize";
      sheetsPill.title = "Google Sheets \u2014 click to re-authorize";
    }
  }

  // All rows loaded from the sheet, as hit objects
  let allHits = [];
  // Map of saleId → hit[] (all rows in that transaction), built once after load
  let txnMap  = new Map();
  // The de-duped, sorted list of transactions shown; each entry = { saleId, ts, hits, matchHits }
  // matchHits: hits that matched the query (highlighted); hits: full transaction
  let txnList = [];
  let sortCol = "ts";
  let sortDir = -1;
  let page    = 0;
  // Track which saleIds are expanded { saleId: bool }
  const expanded = {};

  const DATA_COLS = [
    { key: "name",      label: "Card",       align: "left",  cellStyle: "" },
    { key: "set",       label: "Set",        align: "left",  cellStyle: "color:var(--muted)" },
    { key: "foilType",  label: "Foil",       align: "left",  cellStyle: "color:var(--muted)" },
    { key: "condition", label: "Condition",  align: "left",  cellStyle: "color:var(--muted)" },
    { key: "qty",       label: "Qty",        align: "right", cellStyle: "" },
    { key: "unitPrice", label: "Unit Price", align: "right", cellStyle: "" },
    { key: "lineTotal", label: "Line Total", align: "right", cellStyle: "color:var(--green)" },
  ];
  // Sortable header columns (transaction-level sort)
  const SORT_COLS = [
    { key: "ts",    label: "Date",        align: "left" },
    { key: "total", label: "Txn Total",   align: "right" },
    { key: "items", label: "Items",       align: "right" },
  ];
  const N_COLS = DATA_COLS.length + 1; // +1 for the expand-toggle column

  // Date=0, SaleID=1, Card=2, Set=3, SetName=4, Num=5,
  // Foil=6, Condition=7, Qty=8, UnitPrice=9, LineTotal=10, SKU=11
  function rowToHit(row) {
    return {
      ts:        row[0] || "",
      saleId:    row[1] || "",
      name:      row[2] || "",
      set:       row[3] || "",
      setName:   row[4] || "",
      num:       row[5] || "",
      foilType:  row[6] || "",
      condition: row[7] || "",
      qty:       Number(row[8])  || 0,
      unitPrice: Number(row[9])  || 0,
      lineTotal: Number(row[10]) || 0,
      sku:       row[11] || "",
    };
  }

  function cellHtml(h, key) {
    switch (key) {
      case "name":      return `<strong>${esc(h.name)}</strong>`;
      case "set":       return esc(h.set) + (h.num ? ` #${esc(h.num)}` : "");
      case "foilType":  return esc(h.foilType);
      case "condition": return esc(h.condition);
      case "qty":       return String(h.qty);
      case "unitPrice": return fmt(h.unitPrice);
      case "lineTotal": return fmt(h.lineTotal);
    }
    return "";
  }

  /** Build txnMap and txnList from allHits, applying query filter. */
  function buildTxnList(query) {
    const q = query.trim().toLowerCase();
    // Rebuild txnMap (always from full allHits)
    txnMap = new Map();
    for (const h of allHits) {
      if (!txnMap.has(h.saleId)) txnMap.set(h.saleId, []);
      txnMap.get(h.saleId).push(h);
    }
    // Build txnList: one entry per transaction that has >=1 match
    txnList = [];
    for (const [saleId, hits] of txnMap) {
      const matchHits = q ? hits.filter(h => h.name.toLowerCase().includes(q)) : hits.slice();
      if (!matchHits.length) continue;
      const total = hits.reduce((s, h) => s + h.lineTotal, 0);
      const ts    = hits[0].ts;   // all rows in a txn share the same ts
      txnList.push({ saleId, ts, hits, matchHits, total, itemCount: hits.length });
    }
    // Apply sort
    const col = sortCol, dir = sortDir;
    txnList.sort((a, b) => {
      const av = col === "ts" ? a.ts : col === "total" ? a.total : a.itemCount;
      const bv = col === "ts" ? b.ts : col === "total" ? b.total : b.itemCount;
      return av < bv ? -dir : av > bv ? dir : 0;
    });
  }

  function render() {
    const totalPages = Math.max(1, Math.ceil(txnList.length / PAGE_SIZE));
    page = Math.min(page, totalPages - 1);
    const pageTxns = txnList.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

    const q = searchInput.value.trim().toLowerCase();
    countSpan.textContent = txnList.length === txnMap.size
      ? `${allHits.length} item${allHits.length !== 1 ? "s" : ""} across ${txnMap.size} sale${txnMap.size !== 1 ? "s" : ""}`
      : `${txnList.length} matching sale${txnList.length !== 1 ? "s" : ""} (of ${txnMap.size})`;

    if (!txnList.length) {
      resultsDiv.innerHTML = allHits.length
        ? `<div class="history-empty">No results for \u201c${esc(searchInput.value.trim())}\u201d.</div>`
        : `<div class="history-empty">No sales recorded yet.</div>`;
      return;
    }

    // ── Sort header ───────────────────────────────────────────────
    const thHtml = `<th style="width:24px"></th>` + SORT_COLS.map(c => {
      const active  = c.key === sortCol;
      const arrow   = active ? (sortDir === 1 ? "\u2191" : "\u2193") : "\u21c5";
      const alignSt = c.align === "right" ? "text-align:right;" : "";
      return `<th class="history-th${active ? " history-th--active" : ""}" data-col="${c.key}" style="${alignSt}" colspan="${c.key === "ts" ? N_COLS - SORT_COLS.length : 1}">${esc(c.label)}<span class="history-sort-icon">${arrow}</span></th>`;
    }).join("");

    // ── Transaction rows ──────────────────────────────────────────
    const tbHtml = pageTxns.map(txn => {
      const isOpen   = !!expanded[txn.saleId];
      const matchIds = new Set(txn.matchHits.map((_, i) => i));
      // Transaction summary row
      const txnRow = `<tr class="history-txn-row${isOpen ? " open" : ""}" data-sale="${esc(txn.saleId)}">
        <td colspan="${N_COLS}">
          <span class="history-txn-toggle">\u25B6</span>
          <strong>${esc(txn.ts)}</strong>
          <span style="margin-left:12px;color:var(--muted)">
            ${txn.itemCount} item${txn.itemCount !== 1 ? "s" : ""}
            &nbsp;&middot;&nbsp;
            ${fmt(txn.total)}
            ${q ? `&nbsp;&middot;&nbsp;<span style="color:var(--accent)">${txn.matchHits.length} match${txn.matchHits.length !== 1 ? "es" : ""}</span>` : ""}
          </span>
        </td>
      </tr>`;
      // Data header (always rendered, hidden when closed)
      const dataHeader = `<tr class="history-sibling-row${isOpen ? "" : " hidden"}" data-sale="${esc(txn.saleId)}">
        ${DATA_COLS.map(c => {
          const alignSt = c.align === "right" ? "text-align:right;" : "";
          return `<th class="history-th" style="font-size:11px;${alignSt}cursor:default">${esc(c.label)}</th>`;
        }).join("")}<th></th>
      </tr>`;
      // Line item rows — matches highlighted
      const matchSaleIds = new Set(txn.matchHits.map(h => h.name));
      const itemRows = txn.hits.map(h => {
        const isMatch = q && matchSaleIds.has(h.name);
        return `<tr class="history-sibling-row${isMatch ? " history-match-row" : ""}${isOpen ? "" : " hidden"}" data-sale="${esc(txn.saleId)}">
          ${DATA_COLS.map(c => {
            const alignSt = c.align === "right" ? "text-align:right;" : "";
            return `<td style="${alignSt}${c.cellStyle}">${cellHtml(h, c.key)}</td>`;
          }).join("")}<td></td>
        </tr>`;
      }).join("");
      return txnRow + dataHeader + itemRows;
    }).join("");

    // ── Pagination ────────────────────────────────────────────────
    const pagerHtml = txnList.length > PAGE_SIZE
      ? `<div class="history-pager">
           <button class="btn-sm history-pager-btn" data-dir="-1"${page === 0 ? " disabled" : ""}>\u2190 Prev</button>
           <span>Page ${page + 1} of ${totalPages}</span>
           <button class="btn-sm history-pager-btn" data-dir="1"${page >= totalPages - 1 ? " disabled" : ""}>Next \u2192</button>
         </div>`
      : "";

    resultsDiv.innerHTML =
      `<table class="history-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table>${pagerHtml}`;

    // Sort-header clicks
    resultsDiv.querySelectorAll(".history-th[data-col]").forEach(th => {
      th.addEventListener("click", () => {
        const col = th.dataset.col;
        if (col === sortCol) { sortDir = -sortDir; }
        else { sortCol = col; sortDir = col === "ts" || col === "total" ? -1 : 1; }
        buildTxnList(searchInput.value);
        render();
      });
    });

    // Expand / collapse transaction rows
    resultsDiv.querySelectorAll(".history-txn-row").forEach(row => {
      row.addEventListener("click", () => {
        const id   = row.dataset.sale;
        expanded[id] = !expanded[id];
        const isNowOpen = expanded[id];
        row.classList.toggle("open", isNowOpen);
        resultsDiv.querySelectorAll(`.history-sibling-row[data-sale="${CSS.escape(id)}"]`)
          .forEach(r => r.classList.toggle("hidden", !isNowOpen));
      });
    });

    // Pagination clicks
    resultsDiv.querySelectorAll(".history-pager-btn").forEach(btn => {
      btn.addEventListener("click", () => { page += Number(btn.dataset.dir); render(); });
    });
  }

  async function loadAll() {
    setSheetsStatus("checking");
    let token;
    try { token = await getAuthToken(false); }
    catch {
      allHits = []; txnMap = new Map(); txnList = [];
      countSpan.textContent = "";
      setSheetsStatus("error");
      resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Not authorized \u2014 click <strong>Re-authorize</strong> in the header to connect.</div>`;
      return;
    }
    let rows;
    try { rows = await sheetsReadAll(token); }
    catch (err) {
      if (err.status === 401) {
        chrome.identity.removeCachedAuthToken({ token }, () => {});
        allHits = []; txnMap = new Map(); txnList = [];
        setSheetsStatus("error");
        resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Session expired \u2014 click <strong>Re-authorize</strong> in the header.</div>`;
        return;
      }
      throw err;
    }
    allHits = rows.map(rowToHit);
    setSheetsStatus("connected");
  }

  function applyFilter() {
    buildTxnList(searchInput.value);
    page = 0;
    render();
  }

  async function open() {
    modal.classList.add("open");
    trapCleanup = trapFocus(modal);
    searchInput.focus();
    resultsDiv.innerHTML = `<div class="history-empty">Loading\u2026</div>`;
    countSpan.textContent = "";
    await loadAll();
    sortCol = "ts"; sortDir = -1;
    applyFilter();
  }

  function close() {
    if (trapCleanup) { trapCleanup(); trapCleanup = null; }
    modal.classList.remove("open");
  }

  openBtn.addEventListener("click", open);
  closeFtrBtn.addEventListener("click", close);
  modal.addEventListener("click", e => { if (e.target === modal) close(); });
  modal.addEventListener("keydown", e => { if (e.key === "Escape") close(); });

  let _debounce = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(_debounce);
    _debounce = setTimeout(applyFilter, 200);
  });
  searchInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { clearTimeout(_debounce); applyFilter(); }
  });

  // ── Sheets status pill — click to re-authorize when in error state ──
  sheetsPill.addEventListener("click", async () => {
    if (!sheetsPill.classList.contains("expired")) return;  // only act when errored
    setSheetsStatus("checking");
    sheetsPill.classList.add("checking");   // disable while working
    try {
      await refreshAuthToken();
      _headerEnsured = false;
      await loadAll();
      sortCol = "ts"; sortDir = -1;
      applyFilter();
    } catch (err) {
      setSheetsStatus("error");
      console.warn("[POS] Re-auth failed:", err);
    }
  });
})();





el.checkoutBtn.addEventListener("click", runCheckoutPipeline);
el.copyCsvBtn.addEventListener("click", copyCsvToClipboard);
el.finishCheckoutBtn.addEventListener("click", finishAndClear);
el.closeCheckoutX.addEventListener("click", () => {
  if (_checkoutTrapCleanup) { _checkoutTrapCleanup(); _checkoutTrapCleanup = null; }
  el.checkoutModal.classList.remove("open");
});

/* ── Inventory load ─────────────────────────────────────────────── */
async function loadInventory() {
  try {
    el.inventoryStatus.textContent = "Loading inventory…";
    const csv = await downloadLiveExportCSV();
    inventory = parseLiveExportCSV(csv);
    _priceCache.clear();
    el.inventoryStatus.textContent = `Inventory: ${inventory.size} SKUs loaded`;
    renderCart();   // refresh price/stock badges if cart already has items
  } catch (e) {
    console.warn("[POS] Inventory load failed:", e.message);
    el.inventoryStatus.textContent = "Inventory unavailable — Market prices used";
  }
}

/* ── Initialise ─────────────────────────────────────────────────── */
(async () => {
  // Restore cart from previous session if tab was accidentally closed
  try {
    const saved = await chrome.storage.session.get("posCart");
    if (saved.posCart && Array.isArray(saved.posCart) && saved.posCart.length) {
      state.cart = saved.posCart;
      el.scannerStatus.textContent = `Restored ${saved.posCart.length} cart item(s) from previous session.`;
    }
  } catch { /* storage not available in this context */ }

  await checkSession();

  // Populate foil-type selects and chips for the initial product line (MTG)
  updateFoilSelects();
  updateChips();

  // Load scan batch options from ql-api; fall back to hardcoded MTG defaults
  if (sessionOk) {
    try {
      const variants = await getProductLineVariants(activeConfig.qlProductLineId);
      batchOptions   = buildBatchOptions(variants);
      applyVariants(variants, activeConfig);
      updateFoilSelects();
    } catch {
      batchOptions = MTG_DEFAULT_OPTIONS;
    }
    // Load live inventory in parallel (non-blocking — cart still works without it)
    loadInventory();
  } else {
    batchOptions = MTG_DEFAULT_OPTIONS;
    el.inventoryStatus.textContent = "Session expired — please log into TCGplayer.";
  }

  renderQueue();
  renderCart();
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

