import {
  getProductLines,
  getProductLineVariants, buildBatchOptions, MTG_DEFAULT_OPTIONS,
  createScanBatch, getUploadUrls, uploadFileToS3,
  getBatchStatus, getMatchedBatchItems, getUnidentifiedBatchItems,
  deleteScanBatch,
  downloadLiveExportCSV, parseLiveExportCSV,
  buildDeductionCSV, runDeductionPipeline,
  searchSellerInventory, searchInventoryMap,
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
    overridePrintings: false,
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

function computeSku(baseSku, foilType, condition) {
  if (Number(baseSku) !== 0) return Number(baseSku);
  return (FOIL_TYPES[foilType]?.skuOff ?? 0) + (CONDITIONS[condition]?.skuOff ?? 0);
}
function adjPrice(base, foilType, condition) {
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
  chipsContainer:    document.getElementById("chip-container"),
  manualSetWrap:     document.getElementById("manual-set-wrap"),
  btnTokenToggle:    document.getElementById("btn-token-toggle"),
  btnInStockToggle:  document.getElementById("btn-instock-toggle"),
  verifySetWrap:     document.getElementById("verify-set-wrap")
};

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

el.sessionPill.addEventListener("click", () => {
  chrome.tabs.create({ url: "https://sellerportal.tcgplayer.com/scan-identify" });
  el.scannerStatus.textContent = "Opened Seller Portal — log in and return here.";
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

  // Re-render cart rows so foil-type selects use the new options
  renderCart();
  el.scannerStatus.textContent = `Switched to ${cfg.label}. Ready.`;
}

el.productLinePill?.addEventListener("click", async () => {
  const ids     = Object.keys(PRODUCT_LINE_CONFIGS).map(Number);
  const nextId  = ids[(ids.indexOf(productLineId) + 1) % ids.length];
  await switchProductLine(nextId);
});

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
        f.thumbImgUrl
          ? `<div class="thumb"><img src="${f.thumbImgUrl}" style="width:100%;height:100%;object-fit:cover;"/></div>`
          : `<div class="thumb">${f.label}</div>`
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
      el.scannerStatus.textContent = "Creating Roca Vision scan batch…";
      if (activeConfig.qlProductLineId == null) {
        el.scannerStatus.textContent = `${activeConfig.label} does not support Roca Vision scanning.`;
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
      el.sendBatchBtn.textContent = "Polling Roca Vision…";
      el.scannerStatus.textContent = "Roca Vision processing… (up to 60 s)";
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
          `Roca Vision processing… ${processed}/${total} (up to 60 s)`;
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
          qty:          1,
          confidence:   item.confidence  || "Unknown",
          // "Good" and "High" are both valid Roca Vision outcomes; only warn below that
          lowConfidence: !["high","good"].includes((item.confidence || "").toLowerCase()),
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
          qty: 1, lowConfidence: true, flash: true
        };
        state.cart.unshift(row);
        newIds.push(row.rowId);
      }

      el.scannerStatus.textContent =
        `Roca Vision: ${matched.length} matched, ${unidentified.length} unidentified.`;
      state.queue = [];
      state.isScanningBatch = false;
      el.sendBatchBtn.textContent = "Send Batch to Scan & Identify";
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
          foilType:Math.random()<.25?"Foil":"Normal", qty:1,
          lowConfidence:Math.random()<.3, flash:true
        };
        state.cart.unshift(row);
        newIds.push(row.rowId);
      }
      el.scannerStatus.textContent = `Simulated Roca Vision: ${frames.length} cards matched.`;
      state.queue = [];
      state.isScanningBatch = false;
      el.sendBatchBtn.textContent = "Send Batch to Scan & Identify";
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
    el.sendBatchBtn.textContent = "Send Batch to Scan & Identify";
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
  const resolvedFoil = foilType  || (card.variantTags?.[0]) || "Normal";
  const resolvedCond = condition || "Near Mint";
  const row = {
    rowId: nextRowId++, ...card,
    condition: resolvedCond, foilType: resolvedFoil, qty:1, lowConfidence:false, flash:true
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

  let results;
  try {
    el.manualStatus.textContent = "Searching…";
    const mySeq = ++_searchSeq;  // capture sequence; stale searches exit early

    // Run catalog search and inventory scan in parallel.
    // All product lines use the TCGplayer catalog API.
    // Token toggle appends " Token" to the search name so TCGplayer filters to tokens.
    const searchName = isToken && cardName ? `${cardName} Token` : isToken ? "Token" : cardName;
    const catalogPromise = searchSellerInventory(searchName, cardNum, activeConfig.categoryId);

    const invPromise = inventory.size > 0
      ? Promise.resolve(searchInventoryMap(inventory, cardNum, cardName, setCode, isToken))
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
    // baseNameKey: strips variant parens from name and ★ from num for loose matching
    // e.g. "Sanguinary Priest (Surge Foil)|53" → "sanguinary priest|53"
    //      "Sanguinary Priest|53★"             → "sanguinary priest|53"
    const baseNameKey = c => {
      const baseName = c.name.replace(/\s*\([^)]+\)\s*$/, "").trim();
      return `${baseName}|${bareNum(c.num)}`.toLowerCase();
    };

    // Build two lookups from catalog results:
    //   catalogByKey: exact dedup key (preserves ★) — primary lookup
    //   catalogByBareKey: base name + bareNum — fallback for inventory entries like
    //     "Sanguinary Priest (Surge Foil)|53" matching "Sanguinary Priest|53★"
    const catalogByKey     = new Map(catalogRaw.map(c => [dedupKey(c), c]));
    const catalogByBareKey = new Map(catalogRaw.map(c => [baseNameKey(c), c]));

    // For inventory hits with no matching catalog entry, fetch real images.
    // For Scryfall mode: do a targeted Scryfall search by name.
    // For TCGplayer mode: use the TCGplayer catalog API.
    const invNeedingImages = invRaw.filter(c =>
      !catalogByKey.has(dedupKey(c)) && !catalogByBareKey.has(baseNameKey(c))
    );
    if (invNeedingImages.length > 0) {
      // Search per unique name+num pair so basic lands (many sets, same name) each
      // get the right printing image (TCGplayer returns images directly).
      const uniquePairs = [...new Map(invNeedingImages.map(c => [baseNameKey(c), c])).values()];
      const extraResults = (await Promise.all(
        uniquePairs.map(c => {
          // Convert inventory product name to a plain-text search query:
          // "Forest (Samuele Bandini)" → "Forest Samuele Bandini"
          // "Forest (0276) - Full Art" → "Forest  - Full Art" → "Forest Full Art"
          // Strip number-only parens like (5) or (276) since they confuse the search.
          const searchName = c.name
            .replace(/\(\d[^)]*\)/g, "")        // remove (number...) groups
            .replace(/[()]/g, " ")               // replace remaining parens with spaces
            .replace(/\s+/g, " ").trim();
          const num = bareNum(c.num.split(" // ")[0]);
          return searchSellerInventory(searchName, num, activeConfig.categoryId).catch(() => []);
        })
      )).flat();
      if (_searchSeq !== mySeq) return;  // newer search started during image fetch
      for (const ec of extraResults) {
        if (!catalogByKey.has(dedupKey(ec)))        catalogByKey.set(dedupKey(ec), ec);
        if (!catalogByBareKey.has(baseNameKey(ec))) catalogByBareKey.set(baseNameKey(ec), ec);
      }
    }

    // Enrich inventory results with catalog images where available.
    const invEnriched = invRaw.map(c => {
      const hit = catalogByKey.get(dedupKey(c))
               ?? catalogByKey.get(firstFaceKey(c))
               ?? catalogByBareKey.get(baseNameKey(c));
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
    const catalogOnly = catalogRaw.filter(c =>
      !invKeys.has(dedupKey(c)) && !invBareKeys.has(baseNameKey(c))
    );

    // Sort inventory hits by stock qty descending so the most-stocked card is first.
    invEnriched.sort((a, b) => {
      const pa = resolvePrice({ baseSku: a.baseSku, name: a.name, num: a.num, marketPrice: a.marketPrice, foilType, condition });
      const pb = resolvePrice({ baseSku: b.baseSku, name: b.name, num: b.num, marketPrice: b.marketPrice, foilType, condition });
      return (pb.stock ?? 0) - (pa.stock ?? 0);
    });

    results = inStockOnly
      ? invEnriched                                  // only inventory hits
      : [...invEnriched, ...catalogOnly];            // everything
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
}

el.btnTokenToggle.addEventListener("click", () => {
  el.btnTokenToggle.classList.toggle("active");
});

el.btnInStockToggle.addEventListener("click", () => {
  el.btnInStockToggle.classList.toggle("active");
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
  const _result = { sku, unitPrice: marketPrice, marketPrice, listedPrice: null, stock: null, source: "market" };
  if (item.rowId) _priceCache.set(_cacheKey, _result);
  return _result;
}

/* ── Cart rendering ─────────────────────────────────────────────── */
function renderCart() {
  if (!state.cart.length) {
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
    const priceBadge = p.source === "listed"
      ? `<span class="price-badge listed">Listed</span>`
      : `<span class="price-badge fallback">Market</span>`;

    const tcgUrl = item.tcgplayerId
      ? `https://www.tcgplayer.com/product/${item.tcgplayerId}`
      : null;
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
        ${Object.keys(FOIL_TYPES).map(f=>
          `<option${item.foilType===f?" selected":""}>${f}</option>`).join("")}
      </select>
      <div class="qty-control">
        <button data-action="dec" data-id="${item.rowId}">−</button>
        <span class="qty-val">${item.qty}</span>
        <button data-action="inc" data-id="${item.rowId}">+</button>
        <button class="btn-remove" data-action="remove" data-id="${item.rowId}" title="Remove">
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
        <div class="price-main">${fmt(p.unitPrice)}</div>
        ${priceBadge}
      </div>
      <div class="price-col">
        <div class="price-main">${fmt(lineTotal)}</div>
        <div class="price-sub">Line Total</div>
      </div>
    </div>`;
  }).join("");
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
  if (action === "remove") { state.cart.splice(idx,1); persistCart(); renderCart(); }
  if (action === "verify") { openVerifyModal(rowId); }
});
el.cartList.addEventListener("change", e => {
  const tgt = e.target.closest("[data-action]"); if (!tgt) return;
  const item = state.cart.find(r => r.rowId === Number(tgt.dataset.id)); if (!item) return;
  _priceCache.delete(`${item.rowId}|${item.condition}|${item.foilType}`); // old key
  if (tgt.dataset.action === "condition") item.condition = tgt.value;
  if (tgt.dataset.action === "foilType")  item.foilType  = tgt.value;
  // The new key will be populated on next resolvePrice call
  persistCart();
  renderCart();
});
el.creditInput.addEventListener("input", updateTotals);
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
  runVerifyLookup();
}
function closeVerifyModal() {
  el.verifyModal.classList.remove("open");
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
  if (!window.confirm(_confirmMsg)) return;

  el.checkoutModal.classList.add("open");
  el.closeCheckoutX.disabled    = true;
  el.copyCsvBtn.disabled        = true;
  el.finishCheckoutBtn.disabled = true;
  el.checkoutError.classList.remove("visible");
  el.pipelineStatus.textContent = "Running invisible Seller Portal deduction pipeline…";
  el.csvPreview.textContent     = "TCGplayer Id,Add to Quantity,TCG Marketplace Price";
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
          : "Sale complete — inventory deducted with live prices preserved.")
      : "Sale complete — no TCGplayer inventory to deduct (items not listed online).";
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
  state.cart = [];
  chrome.storage.session.remove("posCart").catch(() => {});
  el.creditInput.value = "0.00";
  renderCart();
  el.checkoutModal.classList.remove("open");
  el.scannerStatus.textContent = "Transaction complete. Cart cleared.";
}

el.checkoutBtn.addEventListener("click", runCheckoutPipeline);
el.copyCsvBtn.addEventListener("click", copyCsvToClipboard);
el.finishCheckoutBtn.addEventListener("click", finishAndClear);
el.closeCheckoutX.addEventListener("click", () => el.checkoutModal.classList.remove("open"));

/* ── Inventory load ─────────────────────────────────────────────── */
async function loadInventory() {
  try {
    el.scannerStatus.textContent = "Loading live inventory…";
    const csv = await downloadLiveExportCSV();
    inventory = parseLiveExportCSV(csv);
    _priceCache.clear();
    el.scannerStatus.textContent =
      `Inventory loaded — ${inventory.size} SKUs. Ready.`;
    renderCart();   // refresh price/stock badges if cart already has items
  } catch (e) {
    console.warn("[POS] Inventory load failed:", e.message);
    el.scannerStatus.textContent =
      "Inventory unavailable — prices will show Market rate. " + e.message;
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
    el.scannerStatus.textContent = "Session expired — please log into TCGplayer.";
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

