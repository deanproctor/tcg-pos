import {
  getProductLines,
  getProductLineVariants, buildBatchOptions, MTG_DEFAULT_OPTIONS,
  createScanBatch, getUploadUrls, uploadFileToS3,
  getBatchStatus, getMatchedBatchItems, getUnidentifiedBatchItems,
  deleteScanBatch, listScanBatches,
  downloadLiveExportCSV, parseLiveExportCSV,
  buildDeductionCSV, runDeductionPipeline,
  getProductSkus, searchProductCatalog
} from "./tcgApi.js";

"use strict";

/* ── Per-product-line configuration ────────────────────────────── */
const PRODUCT_LINE_CONFIGS = {
  1: {
    label:         "MTG",
    fallback:      "https://placehold.co/96x134/1c212e/94a3b8?text=MTG",
    foilTypes: {
      "Normal":      { mult:1.00, skuOff:0  },
      "Foil":        { mult:1.38, skuOff:10 },
      "Etched Foil": { mult:1.52, skuOff:20 },
      "Surge Foil":  { mult:1.75, skuOff:30 }
    },
    printIdToName: { 19:"Normal", 20:"Foil", 60:"Etched Foil" },
    searchMode:    "scryfall",
    setPlaceholder:"2XM",
    numPlaceholder:"0046",
    chips: [
      { set:"2XM", num:"0046", label:"2XM #0046" },
      { set:"CMM", num:"84",   label:"CMM #84" },
      { set:"LTR", num:"246",  label:"LTR #246" },
      { set:"MH3", num:"242",  label:"MH3 #242" }
    ]
  },
  4: {
    label:         "ONE",
    fallback:      "https://placehold.co/96x134/1c212e/94a3b8?text=ONE",
    foilTypes: {
      "Normal":        { mult:1.00, skuOff:0 },
      // skuOff for Alternate Art is product-line-specific; 0 means the inventory
      // secondary key (name|num|condition|printing) will be used instead.
      "Alternate Art": { mult:1.50, skuOff:0 }
    },
    printIdToName: {},     // populated at runtime from getProductLineVariants(4)
    searchMode:    "tcg-catalog",
    setPlaceholder:"OP01",
    numPlaceholder:"001",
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
// FOIL_TYPES is re-assigned on product-line switch; initialised to MTG.
let FOIL_TYPES = { ...PRODUCT_LINE_CONFIGS[1].foilTypes };
const MAX_QUEUE = 20;

function computeSku(baseSku, foilType, condition) {
  return Number(baseSku) + (FOIL_TYPES[foilType]?.skuOff ?? 0) + (CONDITIONS[condition]?.skuOff ?? 0);
}
function adjPrice(base, foilType, condition) {
  return Math.max(0.01, +( base * (FOIL_TYPES[foilType]?.mult ?? 1) * (CONDITIONS[condition]?.mult ?? 1) ).toFixed(2));
}
function fmt(n) { return "$" + (Number(n)||0).toFixed(2); }
function esc(s) {
  return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function normalizeNum(raw) { return String(raw||"").trim().replace(/^0+/,"").toLowerCase(); }

/* ── State ─────────────────────────────────────────────────────── */
let nextRowId   = 1;
let sessionOk   = false;
let productLineId = 1;          // Magic: The Gathering (see PRODUCT_LINE_CONFIGS)
let activeConfig  = PRODUCT_LINE_CONFIGS[1];
let batchOptions  = [];         // ql-api batch creation options (fetched at startup)
let lastBatchId   = null;       // most recent Roca Vision batch, for cleanup
let lastCsv       = "";
// productConditionId (string) → { qty: number, price: number }
let inventory     = new Map();  // populated from Live Export CSV at startup

/* ── TCGplayer SKU cache ────────────────────────────────────────── */
// conditionId → condition name (shared across all product lines)
const COND_ID_TO_NAME = {
  1: "Near Mint", 2: "Lightly Played", 3: "Moderately Played",
  4: "Heavily Played", 5: "Damaged"
};
// printingId → foilType name — re-assigned on product-line switch via getProductLineVariants()
let PRINT_ID_TO_NAME = { ...PRODUCT_LINE_CONFIGS[1].printIdToName };

// tcgplayerId (product ID) → Map<"condition|foilType", skuId>
// null means fetch failed; undefined means not yet attempted
const skuCache = new Map();

/** Build a Map<"condition|foilType", skuId> from a /catalog/products/{id}/skus response. */
function buildSkuMap(results) {
  const map = new Map();
  for (const r of (results ?? [])) {
    const condName  = COND_ID_TO_NAME[r.conditionId];
    const printName = PRINT_ID_TO_NAME[r.printingId];
    if (condName && printName) map.set(`${condName}|${printName}`, r.skuId);
  }
  return map;
}

/** Fetch and cache all condition/printing SKUs for a product. Returns Map or null on failure. */
async function fetchSkuMapForProduct(tcgplayerId) {
  if (!tcgplayerId) return null;
  if (skuCache.has(tcgplayerId)) return skuCache.get(tcgplayerId);
  try {
    const data    = await getProductSkus(tcgplayerId);
    const results = data?.results ?? (Array.isArray(data) ? data : []);
    const map     = buildSkuMap(results);
    skuCache.set(tcgplayerId, map);
    return map;
  } catch(e) {
    console.warn("[POS] getProductSkus failed for product", tcgplayerId, e);
    skuCache.set(tcgplayerId, null);
    return null;
  }
}

const state = {
  cameraActive: false,
  mediaStream:  null,
  queue:        [],             // {id, label, thumbImgUrl, file}
  isScanningBatch: false,
  verifyingRowId: null,
  cart: []
};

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
  manualModeBtn:     document.getElementById("manual-mode-scryfall")
};

/* ── Delegated image-error handler (MV3 CSP forbids onerror= attributes) ── */
document.addEventListener("error", e => {
  if (e.target.tagName === "IMG" && e.target.classList.contains("card-img-fallback")) {
    e.target.src = activeConfig?.fallback ||
                   "https://placehold.co/96x134/1c212e/94a3b8?text=TCG";
    e.target.onerror = null; // prevent loops if fallback also fails
  }
}, true /* capture — error doesn't bubble */);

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
  } catch (e) {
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
  const opts = Object.keys(FOIL_TYPES).map(f => `<option>${esc(f)}</option>`).join("");
  el.manualFoil.innerHTML  = opts;
  el.verifyFoil.innerHTML  = opts;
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
  FOIL_TYPES    = { ...cfg.foilTypes };

  // Update pill label and manual-mode indicator
  el.productLineTxt.textContent = cfg.label;
  if (el.manualModeBtn) {
    el.manualModeBtn.textContent = newId === 1 ? "Live Scryfall" : "TCGplayer Catalog";
  }

  // Update set/num placeholders
  el.manualSet.placeholder = cfg.setPlaceholder;
  el.manualNum.placeholder = cfg.numPlaceholder;
  el.verifySet.placeholder  = cfg.setPlaceholder;
  el.verifyNum.placeholder  = cfg.numPlaceholder;

  updateFoilSelects();
  updateChips();

  // Reload batch options and printing-id map from API
  try {
    const variants   = await getProductLineVariants(newId);
    batchOptions     = buildBatchOptions(variants);
    // Rebuild PRINT_ID_TO_NAME from the Printing option in variants
    const printOpt   = variants?.options?.find(o =>
      o.title?.toLowerCase() === "printing");
    if (printOpt?.values?.length) {
      PRINT_ID_TO_NAME = {};
      for (const v of printOpt.values) PRINT_ID_TO_NAME[v.id] = v.description;
    } else {
      PRINT_ID_TO_NAME = { ...cfg.printIdToName };
    }
  } catch {
    batchOptions     = [];
    PRINT_ID_TO_NAME = { ...cfg.printIdToName };
  }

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
      const batch = await createScanBatch({ productLineId, options: batchOptions, name:"POS Scan" });
      lastBatchId = batch.id;
      el.scannerStatus.textContent = `Batch ${batch.id} created. Uploading frames to S3…`;

      const realFiles = frames.map(f => f.file || new File(
        [new Uint8Array(300)], `sim-${f.label}.jpg`, { type:"image/jpeg" }
      ));
      const { uploadUrls } = await getUploadUrls(batch.id, realFiles, batchOptions);
      for (let i = 0; i < uploadUrls.length; i++) {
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
      while (Date.now() < deadline) {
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
        await sleep(2000);
      }

      // Fetch matched items
      const matchedResp      = await getMatchedBatchItems(batch.id, { pageSize:100 });
      const unidentifiedResp = await getUnidentifiedBatchItems(batch.id);
      const matched      = matchedResp.results    || [];
      const unidentified = unidentifiedResp.results || [];

      // Log the first raw item so we can verify the field names
      if (matched.length) console.log("[POS matched item]", JSON.stringify(matched[0], null, 2));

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
      for (const item of unidentified) {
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

/* ── Scryfall manual lookup ─────────────────────────────────────── */
async function searchScryfall(setCode, cardNum, cardName) {
  const parts = [];
  if (setCode.trim()) parts.push(`set:${setCode.trim().toLowerCase()}`);
  if (cardNum.trim())  parts.push(`cn:${normalizeNum(cardNum)}`);
  if (cardName.trim()) parts.push(cardName.trim());
  const q = parts.length ? parts.join(" ") : "is:commander usd>10";
  const res = await fetch(`https://api.scryfall.com/cards/search?unique=prints&q=${encodeURIComponent(q)}`);
  if (!res.ok) { if (res.status===404) return []; throw new Error(`Scryfall ${res.status}`); }
  const data = await res.json();
  return (data.data||[]).slice(0,12).map(card => {
    const usd = parseFloat(card.prices?.usd || card.prices?.usd_foil || "1") || 1;
    const img = card.image_uris?.small || card.card_faces?.[0]?.image_uris?.small ||
                `https://placehold.co/96x134/1c212e/94a3b8?text=${(card.set||"MTG").toUpperCase()}`;
    return {
      name:        card.name,
      set:         (card.set||"").toUpperCase(),
      setName:     card.set_name||"",
      num:         card.collector_number||"0",
      tcgplayerId: card.tcgplayer_id || null,   // TCGplayer product ID (not SKU)
      baseSku:     0,                           // 0 = Scryfall item; real SKU resolved via inventory secondary key
      marketPrice: usd,
      img
    };
  });
}

function addCardToCartWithFlash(card, foilType, condition) {
  const row = {
    rowId: nextRowId++, ...card,
    condition, foilType, qty:1, lowConfidence:false, flash:true
  };
  state.cart.unshift(row);
  const pricing = resolvePrice(row);
  el.manualStatus.textContent =
    `Added ${card.name} · SKU ${pricing.sku || "(not in inventory)"} · ${fmt(pricing.unitPrice)} ` +
    `(${pricing.source === "market" ? "Market" : "Seller"})`;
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
  if (!setCode && !cardNum && !cardName) {
    el.manualStatus.textContent = "Enter Set Code, Card #, or Name.";
    return;
  }

  let results;
  try {
    if (activeConfig.searchMode === "scryfall") {
      el.manualStatus.textContent = "Querying Scryfall…";
      results = await searchScryfall(setCode, cardNum, cardName);
    } else {
      el.manualStatus.textContent = "Querying TCGplayer catalog…";
      results = await searchProductCatalog(setCode, cardNum, cardName, productLineId);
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
  el.trayTitle.textContent = `${results.length} matches — click to add as ${foilType} / ${condition}`;
  el.manualResultsGrid._results = results;
  el.manualResultsGrid.innerHTML = results.map((c,i) => {
    // Pass name + num so resolvePrice can use the secondary inventory key
    const p = resolvePrice({ baseSku:c.baseSku, name:c.name, num:c.num, marketPrice:c.marketPrice, foilType, condition });
    const badge = `<span style="color:var(--${p.source==="market"?"amber":"green"});font-weight:700;">` +
                  `${fmt(p.unitPrice)}</span>`;
    const skuLabel = p.sku ? String(p.sku) : "(not in inventory)";
    return `<div class="result-card" data-idx="${i}">
      <img class="card-img-fallback" src="${esc(c.img)}" />
      <div class="result-meta">
        <strong>${esc(c.name)}</strong>
        <span style="color:var(--muted)">${esc(c.set)} #${esc(c.num)}</span>
        ${badge}<span style="color:var(--muted);font-size:10px">SKU ${skuLabel}</span>
      </div></div>`;
  }).join("");
  el.manualTray.classList.add("open");
  el.manualStatus.textContent = `${results.length} printings found.`;
}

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
function resolvePrice(item) {
  // Determine SKU:
  //   • Scryfall items have baseSku === 0; real SKU comes from the inventory
  //     secondary-key lookup below once the card name + number are known.
  //   • Scan items have baseSku === productConditionId (the actual TCGplayer SKU).
  const sku0 = computeSku(item.baseSku, item.foilType, item.condition);
  const marketPrice = adjPrice(item.marketPrice, item.foilType, item.condition);

  // Primary lookup — works for scan-pipeline items
  let inv = inventory.get(String(sku0));
  let sku = sku0;

  // Secondary lookup — for Scryfall-sourced items (baseSku === 0) that weren't
  // found by the primary key.  Key format: "cardName|number|condition|foilType"
  if (!inv && item.baseSku === 0 && item.name && item.num) {
    const secKey = `${item.name}|${item.num}|${item.condition}|${item.foilType}`;
    inv = inventory.get(secKey);
    if (inv?.skuId) sku = inv.skuId;   // use real SKU for deduction CSV
  }

  if (inv && inv.price > 0) {
    return { sku, unitPrice: inv.price, marketPrice, listedPrice: inv.price, stock: inv.qty, source: "listed" };
  }
  return { sku, unitPrice: marketPrice, marketPrice, listedPrice: null, stock: null, source: "market" };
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

    return `<div class="cart-row${item.flash?" flash":""}" data-row-id="${item.rowId}">
      <div class="card-art">
        <img class="card-img-fallback" src="${esc(item.img)}" />
      </div>
      <div class="card-info">
        <div class="card-name" title="${esc(item.name)}">${esc(item.name)}</div>
        <div class="card-meta"><span>${esc(item.set)} #${esc(item.num)}</span><span>SKU: ${p.sku}</span></div>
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
        <button class="btn-remove" data-action="remove" data-id="${item.rowId}">×</button>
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
  if (action === "inc")    { state.cart[idx].qty += 1; renderCart(); }
  if (action === "dec")    { state.cart[idx].qty -= 1; if (state.cart[idx].qty <= 0) state.cart.splice(idx,1); renderCart(); }
  if (action === "remove") { state.cart.splice(idx,1); renderCart(); }
  if (action === "verify") { openVerifyModal(rowId); }
});
el.cartList.addEventListener("change", e => {
  const tgt = e.target.closest("[data-action]"); if (!tgt) return;
  const item = state.cart.find(r => r.rowId === Number(tgt.dataset.id)); if (!item) return;
  if (tgt.dataset.action === "condition") item.condition = tgt.value;
  if (tgt.dataset.action === "foilType")  item.foilType  = tgt.value;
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
    let results;
    if (activeConfig.searchMode === "scryfall") {
      el.verifyStatus.textContent = "Querying Scryfall…";
      results = await searchScryfall(el.verifySet.value, el.verifyNum.value, el.verifyName.value);
    } else {
      el.verifyStatus.textContent = "Querying TCGplayer catalog…";
      results = await searchProductCatalog(
        el.verifySet.value, el.verifyNum.value, el.verifyName.value, productLineId);
    }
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
          <span style="color:var(--muted)">${esc(c.set)} #${esc(c.num)}</span>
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
  Object.assign(row, { name:c.name, set:c.set, num:c.num, baseSku:c.baseSku,
                       marketPrice:c.marketPrice, img:c.img,
                       foilType:el.verifyFoil.value, lowConfidence:false, flash:true });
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
      const { csv, moveToLiveFailed: mtlf } = await runDeductionPipeline(deductItems, (step, state_, detail) => {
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

    // Step 4 — delete scan batch if we have one
    setStep(el.step4, "running", "Running…");
    if (lastBatchId) {
      try { await deleteScanBatch(lastBatchId); lastBatchId = null; }
      catch { /* batch already gone */ }
    }
    setStep(el.step4, "done", "✓ Done");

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
  await checkSession();

  // Populate foil-type selects and chips for the initial product line (MTG)
  updateFoilSelects();
  updateChips();

  // Load scan batch options from ql-api; fall back to hardcoded MTG defaults
  if (sessionOk) {
    try {
      const variants = await getProductLineVariants(productLineId);
      batchOptions = buildBatchOptions(variants);
      // Populate PRINT_ID_TO_NAME from the Printing option in variants
      const printOpt = variants?.options?.find(o =>
        o.title?.toLowerCase() === "printing");
      if (printOpt?.values?.length) {
        PRINT_ID_TO_NAME = {};
        for (const v of printOpt.values) PRINT_ID_TO_NAME[v.id] = v.description;
      }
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
