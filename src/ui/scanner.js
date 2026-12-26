/**
 * scanner.js — collapsible webcam scanner sidebar, camera lifecycle,
 * frame capture queue, and Roca Vision batch identification pipeline.
 */
import { toPosFoilType } from "../api/httpHelpers.js";
import {
  createScanBatch, getUploadUrls, uploadFileToS3,
  getBatchStatus, getMatchedBatchItems, getUnidentifiedBatchItems,
  deleteScanBatch,
} from "../api/qlApi.js";
import {
  app, state, el, hooks, MAX_QUEUE, PRODUCT_LINE_CONFIGS,
  markSessionExpired, persistCart, persistBuyList, sleep,
} from "./posState.js";
import { showConfirmModal } from "./checkout.js";
import { resolvePrice, hydrateRowMarketPricing } from "./pricing.js";
import { renderCart, clearFlashForRowIds } from "./cart.js";
import { saveSettings } from "./settings.js";

/* ── Collapsible scanner sidebar ────────────────────────────────── */
export function setScannerCollapsed(collapsed, { persist = true } = {}) {
  state.scannerCollapsed = Boolean(collapsed);
  if (state.scannerCollapsed && state.cameraActive) stopCamera();
  el.mainLayout?.classList.toggle("scanner-collapsed", state.scannerCollapsed);
  el.scannerSidebar?.setAttribute("aria-hidden", String(state.scannerCollapsed));
  if (el.scannerSidebar) el.scannerSidebar.inert = state.scannerCollapsed;
  el.toggleScannerBtn?.classList.toggle("pill-active", !state.scannerCollapsed);
  el.toggleScannerBtn?.setAttribute("aria-expanded", String(!state.scannerCollapsed));
  if (persist) {
    app.settingsCfg.posScannerCollapsed = state.scannerCollapsed;
    saveSettings({ posScannerCollapsed: state.scannerCollapsed });
  }
}

function getScanConfig() {
  return PRODUCT_LINE_CONFIGS[app.scanProductLineId] || PRODUCT_LINE_CONFIGS[1];
}

export function updateScannerAvailability() {
  const scanCfg   = getScanConfig();
  const supported = scanCfg?.qlProductLineId != null;
  el.scannerPlTabs?.querySelectorAll(".pl-quick-tab").forEach(btn => {
    const active = Number(btn.dataset.scanPlid) === app.scanProductLineId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  el.scannerUnsupported?.classList.toggle("visible", !supported);
  if (!supported && state.cameraActive) stopCamera();
  if (el.toggleCamBtn) el.toggleCamBtn.disabled = !supported;
  if (el.captureBtn)   el.captureBtn.disabled   = !supported || state.isScanningBatch || (!state.cameraActive && !window.__POS_TEST_MODE);
  renderQueue();
}

/* ── Webcam & capture ───────────────────────────────────────────── */
export async function toggleCamera() {
  const scanCfg = getScanConfig();
  if (scanCfg.qlProductLineId == null) {
    el.scannerStatus.textContent = `${scanCfg.label} does not support card scanning.`;
    return;
  }
  if (state.cameraActive) { stopCamera(); return; }
  if (!navigator.mediaDevices?.getUserMedia) {
    el.scannerStatus.textContent = window.__POS_TEST_MODE
      ? "Webcam API unavailable — press Space for a simulated frame."
      : "Webcam API unavailable in this browser.";
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 1920 } },
      audio: false,
    });
    state.mediaStream = stream;
    state.cameraActive = true;
    el.webcam.srcObject = stream;
    el.webcam.style.display = "block";
    el.camPlaceholder.style.display = "none";
    el.cardReticle.style.display    = "";
    el.toggleCamBtn.textContent = "Disable Camera";
    el.camStatus.textContent = "Live";
    el.camStatus.classList.add("cam-status--live");
    el.scannerStatus.textContent = "Webcam active. Fit card inside the brackets, then press Space.";
    renderQueue();
  } catch {
    el.scannerStatus.textContent = window.__POS_TEST_MODE
      ? "Camera denied — press Space for simulated frames."
      : "Camera permission denied — allow webcam access to scan cards.";
  }
}

export function stopCamera() {
  state.mediaStream?.getTracks().forEach(t => t.stop());
  state.mediaStream  = null;
  state.cameraActive = false;
  el.webcam.srcObject = null;
  el.webcam.style.display         = "none";
  el.camPlaceholder.style.display = "";
  el.cardReticle.style.display    = "none";
  el.toggleCamBtn.textContent = "Enable Camera";
  el.camStatus.textContent = "Standby";
  el.camStatus.classList.remove("cam-status--live");
  renderQueue();
}

export function captureFrame() {
  if (state.isScanningBatch || getScanConfig().qlProductLineId == null) return;
  if (!(state.cameraActive && el.webcam.videoWidth > 0) && !window.__POS_TEST_MODE) {
    el.scannerStatus.textContent = "Enable the webcam first before capturing card frames.";
    el.toggleCamBtn?.focus();
    return;
  }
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

      const scale = Math.max(dispW / vidW, dispH / vidH);
      const clipX = (vidW * scale - dispW) / 2;
      const clipY = (vidH * scale - dispH) / 2;

      const rx = reticleRect.left - stageRect.left;
      const ry = reticleRect.top  - stageRect.top;
      const rw = reticleRect.width;
      const rh = reticleRect.height;

      const srcX = (rx + clipX) / scale;
      const srcY = (ry + clipY) / scale;
      const srcW = rw / scale;
      const srcH = rh / scale;

      const outW = 720;
      const outH = Math.round(outW * rh / rw);

      const canvas = document.createElement("canvas");
      canvas.width  = outW;
      canvas.height = outH;
      canvas.getContext("2d").drawImage(el.webcam, srcX, srcY, srcW, srcH, 0, 0, outW, outH);

      thumbImgUrl = canvas.toDataURL("image/jpeg", 0.88);
      const arr = Uint8Array.from(atob(thumbImgUrl.split(",")[1]), c => c.charCodeAt(0));
      file = new File([arr], `scan-${idx}.jpg`, { type: "image/jpeg" });

      el.cardReticle.classList.add("flash-capture");
      setTimeout(() => el.cardReticle.classList.remove("flash-capture"), 200);
    } catch (e) {
      console.error("Capture error:", e);
      thumbImgUrl = null;
    }
  }

  state.queue.push({ id: Date.now() + idx, label: `#${idx}`, thumbImgUrl, file });
  el.scannerStatus.textContent = `Frame #${idx} queued (${
    state.cameraActive ? `cropped ${file ? Math.round(file.size / 1024) + "KB" : "?"} JPEG` : "simulated"}).`;
  renderQueue();
}

export function renderQueue() {
  const unsupported = getScanConfig().qlProductLineId == null;
  el.queueCount.textContent = `${state.queue.length} / ${MAX_QUEUE}`;
  if (el.captureBtn) {
    el.captureBtn.disabled = unsupported || state.isScanningBatch || (!state.cameraActive && !window.__POS_TEST_MODE);
  }
  el.sendBatchBtn.disabled  = unsupported || state.queue.length === 0 || state.isScanningBatch;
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
export async function sendBatchToRocaVision() {
  if (!state.queue.length || state.isScanningBatch) return;
  if (!app.sessionOk) {
    el.scannerStatus.textContent = "Seller Portal session expired — sign in to continue.";
    markSessionExpired();
    return;
  }
  const scanConfig   = getScanConfig();
  if (scanConfig.qlProductLineId == null) {
    el.scannerStatus.textContent = `${scanConfig.label} does not support card scanning.`;
    return;
  }

  const scanPlId      = app.scanProductLineId;
  const scanBatchOpt  = app.batchOptions;
  const targetBuyMode = Boolean(state.isBuyMode);
  const frames        = state.queue.slice();
  const realFiles     = frames.map(f => f.file).filter(Boolean);
  const hasRealFiles  = realFiles.length > 0;

  state.isScanningBatch = true;
  el.sendBatchBtn.textContent = `Uploading ${frames.length} frame(s)…`;
  if (el.cancelScanBtn) el.cancelScanBtn.hidden = false;
  let scanCancelled = false;
  const onCancelScan = () => { scanCancelled = true; };
  el.cancelScanBtn?.addEventListener("click", onCancelScan, { once: true });
  renderQueue();

  try {
    if (hasRealFiles) {
      el.scannerStatus.textContent = "Creating scan batch…";
      const batch = await createScanBatch({
        productLineId: scanConfig.qlProductLineId,
        options: scanBatchOpt,
        name: "POS Scan",
      });
      // externalId is the UUID used by DELETE /batch/:id; batch.id is the
      // numeric ID used by every other endpoint (status, search, upload).
      const batchDeleteId = batch.externalId ?? batch.id;
      app.pendingBatchIds.push(batchDeleteId);
      el.scannerStatus.textContent = `Batch ${batch.id} created. Uploading frames to S3…`;

      const { uploadUrls } = await getUploadUrls(batch.id, realFiles, scanBatchOpt);

      let uploadedDone = 0;
      let nextUpload   = 0;
      const UPLOAD_CONCURRENCY = Math.min(3, uploadUrls.length);
      await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, async () => {
        while (nextUpload < uploadUrls.length) {
          const idx    = nextUpload++;
          const u      = uploadUrls[idx];
          const keyIdx = u?.key != null && !isNaN(Number(u.key)) ? Number(u.key) : idx;
          const file   = realFiles[keyIdx] ?? realFiles[idx];
          // eslint-disable-next-line no-await-in-loop
          await uploadFileToS3(u.url, file);
          uploadedDone++;
          el.scannerStatus.textContent = `Uploaded ${uploadedDone}/${realFiles.length} frames…`;
        }
      }));

      el.sendBatchBtn.textContent  = "Identifying cards…";
      el.scannerStatus.textContent = "Identifying cards… (up to 60 s)";
      const uploadedCount = realFiles.length;
      const deadline      = Date.now() + 60_000;
      let timedOut        = true;
      await sleep(1500);
      while (Date.now() < deadline && !scanCancelled) {
        // eslint-disable-next-line no-await-in-loop
        const status    = await getBatchStatus(batch.id);
        const processed = (status.identifiedCount ?? 0) + (status.unidentifiedCount ?? 0);
        const total     = status.totalBatchImportItems > 0 ? status.totalBatchImportItems : uploadedCount;
        const done      = processed >= total && total > 0;
        el.scannerStatus.textContent = `Identifying cards… ${processed}/${total} (up to 60 s)`;
        if (done) { timedOut = false; break; }
        // eslint-disable-next-line no-await-in-loop
        await sleep(2000);
      }
      if (scanCancelled) {
        deleteScanBatch(batchDeleteId).catch(() => {});
        el.scannerStatus.textContent = "Scan cancelled. Queued frames kept.";
        state.isScanningBatch = false;
        el.sendBatchBtn.textContent = "Identify Cards";
        if (el.cancelScanBtn) el.cancelScanBtn.hidden = true;
        renderQueue();
        return;
      }

      const [matchedResp, unidentifiedResp] = await Promise.all([
        getMatchedBatchItems(batch.id, { pageSize: 100 }),
        getUnidentifiedBatchItems(batch.id),
      ]);
      // Delete the scan batch now that we have the results — fire-and-forget.
      deleteScanBatch(batchDeleteId).catch(() => {});
      const matched      = matchedResp.results      || [];
      const unidentified = unidentifiedResp.results || [];

      const newIds = [];
      for (const [mIdx, item] of matched.entries()) {
        const frameMeta   = frames.length === matched.length + unidentified.length ? frames[mIdx] : null;
        const scannedCond = item.condition || "Near Mint";
        const scannedFoil = toPosFoilType(item.printing || item.printingName || "Normal");
        const row = {
          rowId:            app.nextRowId++,
          productLineId:    scanPlId,
          name:             item.name            || item.productName      || "Unknown Card",
          set:              item.setAbbreviation || item.setCode          || "???",
          setName:          item.setName         || "",
          num:              item.cardNumber      || item.collectorsNumber || item.number || "0",
          baseSku:          item.productConditionId || 0,
          scannedCondition: scannedCond,
          scannedFoilType:  scannedFoil,
          tcgplayerId:      item.productId       || item.productCatalogId || item.catalogProductId || null,
          marketPrice:      item.marketPrice     || item.pricing          || 0,
          img:              item.imageUrl        || item.image            || "",
          scanThumb:        frameMeta?.thumbImgUrl || "",
          scanFrameLabel:   frameMeta?.label || "",
          condition:        scannedCond,
          foilType:         scannedFoil,
          qty:              1,
          confidence:       String(item.confidence ?? "Unknown"),
          lowConfidence:    !["high", "good"].includes(String(item.confidence ?? "").toLowerCase()),
          flash:            true,
        };
        if (targetBuyMode) {
          state.buyList.unshift(row);
          if (row.tcgplayerId) hydrateRowMarketPricing(row);
        } else {
          state.cart.unshift(row);
          if (row.tcgplayerId && resolvePrice(row).source === "market") hydrateRowMarketPricing(row);
        }
        newIds.push(row.rowId);
      }

      for (const [uIdx, _item] of unidentified.entries()) {
        const frameIdx  = matched.length + uIdx;
        const frameMeta = frames[frameIdx] || (unidentified.length === 1 && frames.length === 1 ? frames[0] : null);
        const row = {
          rowId: app.nextRowId++,
          productLineId: scanPlId,
          name: "⚠ Unidentified Card",
          set: "???", setName: "", num: "0", baseSku: 0, marketPrice: 0,
          img: "",
          scanThumb: frameMeta?.thumbImgUrl || "",
          scanFrameLabel: frameMeta?.label || "",
          condition: "Near Mint", foilType: "Normal",
          qty: 1, lowConfidence: true, flash: true,
        };
        if (targetBuyMode) state.buyList.unshift(row);
        else state.cart.unshift(row);
        newIds.push(row.rowId);
      }

      el.scannerStatus.textContent = timedOut
        ? `Scan timed out after 60 s: ${matched.length} matched, ${unidentified.length} unidentified (some frames may still be processing).`
        : `Scan complete: ${matched.length} matched, ${unidentified.length} unidentified.`;
      state.queue = [];
      state.isScanningBatch = false;
      el.sendBatchBtn.textContent = "Identify Cards";
      if (el.cancelScanBtn) el.cancelScanBtn.hidden = true;
      el.cancelScanBtn?.removeEventListener("click", onCancelScan);
      renderQueue();
      if (targetBuyMode) {
        persistBuyList();
        hooks.renderBuyList?.();
        hooks.updateBuyTotals?.();
      } else {
        persistCart();
        renderCart();
        clearFlashForRowIds(newIds);
      }
    } else if (!window.__POS_TEST_MODE) {
      state.isScanningBatch = false;
      el.sendBatchBtn.textContent = "Identify Cards";
      if (el.cancelScanBtn) el.cancelScanBtn.hidden = true;
      el.cancelScanBtn?.removeEventListener("click", onCancelScan);
      el.scannerStatus.textContent = "No webcam frames captured.";
      renderQueue();
      return;
    } else {
      await sleep(1200);
      const DEMO = [
        { name: "Dockside Extortionist", set: "2X2", num: "107",  baseSku: 6151000, marketPrice: 71.20, img: "" },
        { name: "Cyclonic Rift",         set: "2XM", num: "0046", baseSku: 4231800, marketPrice: 35.40, img: "" },
        { name: "The One Ring",          set: "LTR", num: "246",  baseSku: 7045200, marketPrice: 82.50, img: "" },
      ];
      const newIds = [];
      for (const c of frames.map(() => DEMO[Math.floor(Math.random() * DEMO.length)])) {
        const foil = Math.random() < .25 ? "Foil" : "Normal";
        const row = {
          rowId: app.nextRowId++, productLineId: scanPlId, ...c, condition: "Near Mint", foilType: foil,
          scannedCondition: "Near Mint", scannedFoilType: foil,
          qty: 1, lowConfidence: Math.random() < .3, flash: true,
        };
        if (targetBuyMode) state.buyList.unshift(row);
        else state.cart.unshift(row);
        newIds.push(row.rowId);
      }
      el.scannerStatus.textContent = `Simulated scan: ${frames.length} cards matched.`;
      state.queue = [];
      state.isScanningBatch = false;
      el.sendBatchBtn.textContent = "Identify Cards";
      if (el.cancelScanBtn) el.cancelScanBtn.hidden = true;
      el.cancelScanBtn?.removeEventListener("click", onCancelScan);
      renderQueue();
      if (targetBuyMode) {
        persistBuyList();
        hooks.renderBuyList?.();
        hooks.updateBuyTotals?.();
      } else {
        persistCart();
        renderCart();
        clearFlashForRowIds(newIds);
      }
    }
  } catch (err) {
    state.isScanningBatch = false;
    el.sendBatchBtn.textContent = "Identify Cards";
    if (el.cancelScanBtn) el.cancelScanBtn.hidden = true;
    el.cancelScanBtn?.removeEventListener("click", onCancelScan);
    renderQueue();
    if (err.message === "SessionExpired") markSessionExpired();
    const detail = err.body ? ` — ${JSON.stringify(err.body).substring(0, 600)}` : "";
    el.scannerStatus.textContent = `Scan error: ${err.message}${detail}`;
    console.error("[POS scan error]", err, err.body);
  }
}

export function initScannerEvents() {
  el.toggleScannerBtn?.addEventListener("click", () => setScannerCollapsed(!state.scannerCollapsed));
  el.collapseScannerBtn?.addEventListener("click", () => setScannerCollapsed(true));
  el.scannerPlTabs?.addEventListener("click", async e => {
    const tab = e.target.closest("[data-scan-plid]");
    if (!tab) return;
    const newId = Number(tab.dataset.scanPlid);
    if (newId === app.scanProductLineId) return;
    if (state.queue.length > 0) {
      const ok = await showConfirmModal(
        `<p>Switch scanner game and clear <strong>${state.queue.length}</strong> queued frame${state.queue.length === 1 ? "" : "s"}?</p>`,
        { title: "Switch Scan Game", proceedLabel: "Switch & Clear Queue", danger: true, focusCancel: true }
      );
      if (!ok) return;
      state.queue = [];
      renderQueue();
    }
    hooks.switchScanProductLine(newId);
  });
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
}
