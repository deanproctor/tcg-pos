/**
 * stockAdjust.js — Edit Inventory modal (update quantity or change condition / printing).
 *
 * Lets counter staff update on-hand quantities or re-assign copies to a different
 * condition and/or printing directly through TCGplayer's Pricing Hub pipeline.
 */

import { placeholderSvgDataUri, toPosFoilType, toTcgVariant } from "../api/httpHelpers.js";
import { runStockAdjustmentPipeline } from "../api/pricingApi.js";
import { fetchProductMarketPricing } from "../api/qlApi.js";
import {
  app, el, hooks,
  getRowProductLineId, getRowProductLineConfig,
  getConditionsForProductLine, getFoilTypesForProductLine, renderConditionBadge,
  markSessionExpired, pushModal, popModal, fmt, esc, iconSvg,
} from "./posState.js";
import { adjPrice, applyOptimisticStockAdjustment } from "./pricing.js";

let _ctx            = null;
let _mode           = "adjust"; // "adjust" | "recondition"
let _submitting     = false;
let _lastCsv        = "";
let _refreshTimer   = null;
let _marketInfo     = null;
let _savedOnce      = false;

/* ── Target SKU resolution for Change Condition / Printing mode ──────────── */

function getAvailableTargetConditions() {
  const plId = getRowProductLineId(_ctx?.card);
  const base = Object.keys(getConditionsForProductLine(plId));
  const list = _marketInfo?.conditions?.length ? _marketInfo.conditions : base;
  const out  = [...list];
  if (_ctx?.condition && !out.includes(_ctx.condition)) out.unshift(_ctx.condition);
  return out;
}

function getAvailableTargetPrintings() {
  const plId = getRowProductLineId(_ctx?.card);
  const base = Object.keys(getFoilTypesForProductLine(plId));
  const list = _marketInfo?.variants?.length
    ? [...new Set(_marketInfo.variants.map(toPosFoilType))]
    : base;
  const out = [...list];
  if (_ctx?.foilType && !out.includes(_ctx.foilType)) out.unshift(_ctx.foilType);
  return out.length ? out : ["Normal"];
}

function resolveTargetSkuInfo(targetCond, targetFoil) {
  if (!_ctx || !targetCond || !targetFoil) {
    return { sku: 0, stock: 0, price: 0, priceSource: "none" };
  }
  const skuMap    = _marketInfo?.skuMap    || _ctx.skuMap    || {};
  const skuPrices = _marketInfo?.skuPrices || _ctx.skuPrices || {};
  const tcgVar    = toTcgVariant(targetFoil);
  let sku = skuMap[`${targetCond}|${tcgVar}`]
         || skuMap[`${targetCond}|${targetFoil}`]
         || 0;

  let invEntry = sku > 0 ? app.inventory.get(String(sku)) : null;
  if (!invEntry && _ctx.card?.name && app.inventory.nameIndex) {
    const siblings = app.inventory.nameIndex.get(_ctx.card.name.toLowerCase()) || [];
    invEntry = siblings.find(e =>
      e.condition.toLowerCase() === targetCond.toLowerCase() &&
      e.foilType.toLowerCase() === targetFoil.toLowerCase() &&
      (!_ctx.card.setName || !e.setName || e.setName === _ctx.card.setName) &&
      (!_ctx.card.num || !e.number || e.number === _ctx.card.num)
    ) || null;
    if (invEntry?.skuId && !sku) sku = invEntry.skuId;
  }

  const stock = invEntry ? (Number(invEntry.qty) || 0) : 0;
  if (invEntry?.price > 0) {
    return { sku, stock, price: invEntry.price, priceSource: "listed" };
  }
  if (sku > 0 && skuPrices[sku] != null) {
    return { sku, stock, price: Number(skuPrices[sku]), priceSource: "market" };
  }
  const est = adjPrice(_ctx.marketPrice || _ctx.listedPrice || 0, targetFoil, targetCond, _ctx.card);
  return { sku, stock, price: est || 0.01, priceSource: "est" };
}

/* ── Live preview & validation ───────────────────────────────────────────── */

function updatePreview() {
  if (!_ctx) return;
  const submitBtn = el.saSubmitBtn;
  const preview   = el.saPreview;
  if (!submitBtn || !preview) return;

  if (_mode === "adjust") {
    const actual       = Math.max(0, Math.trunc(Number(el.saActualQty.value) || 0));
    const delta        = actual - _ctx.stock;
    const origPrice    = Number(_ctx.listedPrice) || 0;
    const price        = Math.max(0.01, Number(el.saPrice.value) || origPrice || 0.01);
    const priceChanged = _ctx.stock > 0 && Math.abs(price - origPrice) >= 0.005;

    if (delta === 0 && !priceChanged) {
      if (_ctx.stock === 0 && Math.abs(price - origPrice) >= 0.005) {
        preview.innerHTML = `<span style="color:var(--amber)">Cannot update listed price while quantity is 0 — increase quantity to list this SKU.</span>`;
      } else {
        preview.innerHTML = `<span style="color:var(--muted)">Change the quantity or listed price above to update your TCGplayer inventory.</span>`;
      }
      submitBtn.disabled = true;
      return;
    }
    if (delta === 0 && priceChanged) {
      preview.innerHTML =
        `<div class="sa-summary-head">Price Update Summary</div>` +
        `<div class="sa-summary-row">` +
        `${renderConditionBadge(_ctx.condition)} <span class="variant-tag">${esc(_ctx.foilType)}</span>` +
        `<span><strong>${fmt(origPrice)} → ${fmt(price)}</strong></span>` +
        `<span style="color:var(--muted)">(qty stays ${_ctx.stock})</span>` +
        `</div>`;
      submitBtn.disabled = _submitting;
      return;
    }
    const signStr  = delta > 0 ? `+${delta}` : String(delta);
    const deltaCls = delta < 0 ? "sa-delta--rem" : "sa-delta--add";
    preview.innerHTML =
      `<div class="sa-summary-head">Inventory Update Summary</div>` +
      `<div class="sa-summary-row">` +
      `${renderConditionBadge(_ctx.condition)} <span class="variant-tag">${esc(_ctx.foilType)}</span>` +
      `<span><strong>${_ctx.stock} → ${actual}</strong></span>` +
      `<span class="sa-delta ${deltaCls}">${signStr}</span>` +
      `<span style="color:var(--muted)">@ ${fmt(price)}</span>` +
      `</div>`;
    submitBtn.disabled = _submitting;
    return;
  }

  // Change Condition / Printing mode
  const moveQty     = Math.trunc(Number(el.saMoveQty.value) || 0);
  const targetCond  = el.saTargetCond?.value || _ctx.condition;
  const targetFoil  = el.saTargetFoil?.value || _ctx.foilType;
  const sameVariant = targetCond === _ctx.condition && targetFoil === _ctx.foilType;

  if (_ctx.stock <= 0) {
    preview.innerHTML = `<span style="color:var(--amber)">No copies are currently in stock to update.</span>`;
    submitBtn.disabled = true;
    return;
  }
  if (sameVariant) {
    preview.innerHTML = `<span style="color:var(--muted)">Select a different condition or printing above.</span>`;
    submitBtn.disabled = true;
    return;
  }
  if (moveQty <= 0 || moveQty > _ctx.stock) {
    preview.innerHTML = `<span style="color:var(--red)">Enter a number of copies between 1 and ${_ctx.stock}.</span>`;
    submitBtn.disabled = true;
    return;
  }

  const targetInfo  = resolveTargetSkuInfo(targetCond, targetFoil);
  const targetPrice = Math.max(0.01, Number(el.saTargetPrice.value) || targetInfo.price || 0.01);

  if (!targetInfo.sku) {
    preview.innerHTML =
      `<span style="color:var(--amber)">Could not find a TCGplayer listing for <strong>${esc(targetCond)} (${esc(targetFoil)})</strong>.</span>`;
    submitBtn.disabled = true;
    return;
  }

  preview.innerHTML =
    `<div class="sa-summary-head">Inventory Update Summary</div>` +
    `<div class="sa-summary-row">` +
    `<span class="sa-summary-tag">From</span>` +
    `${renderConditionBadge(_ctx.condition)} <span class="variant-tag">${esc(_ctx.foilType)}</span>` +
    `<span><strong>${_ctx.stock} → ${_ctx.stock - moveQty}</strong></span>` +
    `<span class="sa-delta sa-delta--rem">−${moveQty}</span>` +
    `</div>` +
    `<div class="sa-summary-row">` +
    `<span class="sa-summary-tag">To</span>` +
    `${renderConditionBadge(targetCond)} <span class="variant-tag">${esc(targetFoil)}</span>` +
    `<span><strong>${targetInfo.stock} → ${targetInfo.stock + moveQty}</strong></span>` +
    `<span class="sa-delta sa-delta--add">+${moveQty}</span>` +
    `<span style="color:var(--muted)">@ <strong>${fmt(targetPrice)}</strong></span>` +
    `</div>`;
  submitBtn.disabled = _submitting;
}

function setMode(mode) {
  _mode = mode;
  el.saTabAdjust?.classList.toggle("active", mode === "adjust");
  el.saTabAdjust?.setAttribute("aria-selected", String(mode === "adjust"));
  el.saTabRecond?.classList.toggle("active", mode === "recondition");
  el.saTabRecond?.setAttribute("aria-selected", String(mode === "recondition"));
  if (el.saAdjustPanel) el.saAdjustPanel.style.display = mode === "adjust" ? "" : "none";
  if (el.saRecondPanel) el.saRecondPanel.style.display = mode === "recondition" ? "" : "none";
  updatePreview();
}

function populateTargetSelects() {
  if (el.saTargetCond) {
    const prevCond = el.saTargetCond.value;
    const condOpts = getAvailableTargetConditions();
    el.saTargetCond.innerHTML = condOpts.map(c =>
      `<option value="${esc(c)}">${esc(c)}</option>`
    ).join("");
    if (prevCond && condOpts.includes(prevCond)) el.saTargetCond.value = prevCond;
    else if (_ctx?.condition && condOpts.includes(_ctx.condition)) el.saTargetCond.value = _ctx.condition;
  }

  if (el.saTargetFoil) {
    const prevFoil = el.saTargetFoil.value;
    const foilOpts = getAvailableTargetPrintings();
    el.saTargetFoil.innerHTML = foilOpts.map(f =>
      `<option value="${esc(f)}">${esc(f)}</option>`
    ).join("");
    if (prevFoil && foilOpts.includes(prevFoil)) el.saTargetFoil.value = prevFoil;
    else if (_ctx?.foilType && foilOpts.includes(_ctx.foilType)) el.saTargetFoil.value = _ctx.foilType;
  }

  syncTargetPriceInput();
}

function syncTargetPriceInput() {
  if (!el.saTargetPrice || !el.saTargetCond) return;
  const targetCond = el.saTargetCond.value || _ctx?.condition;
  const targetFoil = el.saTargetFoil?.value || _ctx?.foilType || "Normal";
  const info       = resolveTargetSkuInfo(targetCond, targetFoil);
  el.saTargetPrice.value = (info.price || 0.01).toFixed(2);
  if (el.saTargetHint) {
    if (targetCond === _ctx?.condition && targetFoil === _ctx?.foilType) {
      el.saTargetHint.textContent = `Currently viewing ${_ctx.condition} (${_ctx.foilType}) · ${_ctx.stock} in stock.`;
    } else if (info.sku) {
      const priceLabel = info.priceSource === "listed" ? "your current listed price"
        : info.priceSource === "market" ? "TCGplayer market price" : "estimated price";
      el.saTargetHint.textContent = `Currently ${info.stock} in stock · prefilled from ${priceLabel}.`;
    } else {
      el.saTargetHint.textContent = "Checking TCGplayer catalog for this condition & printing…";
    }
  }
  updatePreview();
}

/* ── Submit to Pricing Hub pipeline ──────────────────────────────────────── */

function buildCardMeta(condition, foilType) {
  return {
    cardName:       _ctx.card?.name || "",
    rawProductName: _ctx.card?.rawProductName || _ctx.card?.name || "",
    number:         _ctx.card?.num || "",
    condition,
    foilType,
    setName:        _ctx.card?.setName || "",
    productLine:    _ctx.card?.productLine || getRowProductLineConfig(_ctx.card)?.productLineName || "",
    tcgplayerId:    _ctx.card?.tcgplayerId || null,
    img:            _ctx.card?.img || "",
    setCode:        _ctx.card?.set || "",
  };
}

async function submitStockAdjustment() {
  if (_submitting || !_ctx) return;
  if (!app.sessionOk) {
    el.saError.textContent = "Seller Portal session expired — sign in first.";
    el.saError.classList.add("visible");
    markSessionExpired();
    return;
  }

  const adjustments = [];
  const sourcePrice = _mode === "adjust"
    ? Math.max(0.01, Number(el.saPrice.value) || _ctx.listedPrice || 0.01)
    : Math.max(0.01, Number(_ctx.listedPrice) || 0.01);

  if (_mode === "adjust") {
    const actual       = Math.max(0, Math.trunc(Number(el.saActualQty.value) || 0));
    const delta        = actual - _ctx.stock;
    const origPrice    = Number(_ctx.listedPrice) || 0;
    const priceChanged = _ctx.stock > 0 && Math.abs(sourcePrice - origPrice) >= 0.005;
    if (delta === 0 && !priceChanged) return;
    adjustments.push({
      sku:            _ctx.sku,
      deltaQty:       delta,
      price:          sourcePrice,
      allowZeroDelta: delta === 0,
      meta:           buildCardMeta(_ctx.condition, _ctx.foilType),
    });
  } else {
    const moveQty     = Math.trunc(Number(el.saMoveQty.value) || 0);
    const targetCond  = el.saTargetCond?.value || _ctx.condition;
    const targetFoil  = el.saTargetFoil?.value || _ctx.foilType || "Normal";
    if (targetCond === _ctx.condition && targetFoil === _ctx.foilType) return;
    const targetInfo  = resolveTargetSkuInfo(targetCond, targetFoil);
    const targetPrice = Math.max(0.01, Number(el.saTargetPrice.value) || targetInfo.price || 0.01);
    if (moveQty <= 0 || moveQty > _ctx.stock || !targetInfo.sku) return;

    adjustments.push({ sku: _ctx.sku, deltaQty: -moveQty, price: sourcePrice });
    adjustments.push({
      sku:      targetInfo.sku,
      deltaQty: moveQty,
      price:    targetPrice,
      meta:     buildCardMeta(targetCond, targetFoil),
    });
  }

  _submitting = true;
  el.saSubmitBtn.disabled = true;
  el.saCloseBtn.disabled  = true;
  el.saError.classList.remove("visible");
  el.saStatus.textContent = "Saving changes to TCGplayer…";

  try {
    let moveToLiveFailed = false;
    if (window.__POS_TEST_MODE) {
      _lastCsv = "(test mode — skipped)";
    } else {
      const res = await runStockAdjustmentPipeline(adjustments, (step, st, detail) => {
        if (step === 1 && st === "done" && detail?.csv) _lastCsv = detail.csv;
        if (step === 2 && st === "running") el.saStatus.textContent = "Uploading inventory update to TCGplayer…";
        if (step === 3 && st === "running") el.saStatus.textContent = "Applying changes to live listings…";
      });
      moveToLiveFailed = res.moveToLiveFailed;
    }

    applyOptimisticStockAdjustment(adjustments);
    const updatedEntry = app.inventory.get(String(_ctx.sku));
    if (updatedEntry) {
      _ctx.stock = updatedEntry.qty;
      if (updatedEntry.price > 0) _ctx.listedPrice = updatedEntry.price;
    }

    hooks.renderCart();
    hooks.renderBuyList?.();
    hooks.rerenderSearchTray?.();
    hooks.refreshOpenPriceCheck?.();
    hooks.refreshDisplaysIfOpen?.();

    if (el.saCsvPreview && _lastCsv) {
      el.saCsvPreview.textContent = _lastCsv;
      el.saCsvWrap.style.display  = "";
    }

    if (moveToLiveFailed) {
      el.saStatus.innerHTML =
        `${iconSvg("alert", "ui-icon ui-icon--sm")} Staged in TCGplayer, but Move to Live did not confirm. Open Pricing Manager and click Move to Live.`;
    } else {
      el.saStatus.innerHTML =
        `${iconSvg("check", "ui-icon ui-icon--sm")} Live inventory updated on TCGplayer.`;
    }

    // Refresh authoritative CSV export after TCGplayer commits the staged batch
    if (!window.__POS_TEST_MODE) {
      if (_refreshTimer) clearTimeout(_refreshTimer);
      _refreshTimer = setTimeout(() => {
        _refreshTimer = null;
        hooks.loadInventory()?.catch?.(() => {});
      }, 6000);
    }

    renderHeaderCard();
    if (el.saMoveMaxHint) el.saMoveMaxHint.textContent = `(of ${_ctx.stock} in stock)`;
    if (_mode === "adjust") el.saActualQty.value = String(_ctx.stock);
    else el.saMoveQty.max = String(Math.max(1, _ctx.stock));
    syncTargetPriceInput();
    _savedOnce = true;
    if (el.saDoneBtn) el.saDoneBtn.hidden = false;
  } catch (err) {
    el.saError.textContent = `Save failed: ${err.message}`;
    el.saError.classList.add("visible");
    el.saStatus.textContent = "No changes were saved.";
    if (err.message === "SessionExpired") markSessionExpired();
  } finally {
    _submitting = false;
    el.saCloseBtn.disabled = false;
    updatePreview();
  }
}

/* ── Open / close & event wiring ─────────────────────────────────────────── */

function renderHeaderCard() {
  if (!_ctx || !el.saCardSummary) return;
  const plId   = getRowProductLineId(_ctx.card);
  const cfg    = getRowProductLineConfig(_ctx.card);
  const imgSrc = _ctx.card?.img || cfg?.fallback || placeholderSvgDataUri(cfg?.label || "TCG");

  el.saCardSummary.innerHTML = `
    <img class="sa-thumb card-img-fallback" data-plid="${plId}" src="${esc(imgSrc)}" />
    <div class="sa-meta">
      <div class="sa-name"><strong>${esc(_ctx.card?.name || "Card")}</strong></div>
      <div class="sa-sub">
        ${esc(_ctx.card?.set || "")}${_ctx.card?.num ? ` #${esc(_ctx.card.num)}` : ""}${_ctx.card?.setName ? ` · ${esc(_ctx.card.setName)}` : ""}
      </div>
      <div class="sa-badges">
        ${renderConditionBadge(_ctx.condition)}
        <span class="variant-tag">${esc(_ctx.foilType)}</span>
        <span class="badge-ok">In Stock: ${_ctx.stock}</span>
        <span style="font-size:11px;color:var(--muted)">SKU ${_ctx.sku}</span>
      </div>
    </div>`;
}

export async function openStockAdjustModal(ctx) {
  if (!el.stockAdjustModal || !ctx?.sku) return;

  const invEntry = app.inventory.get(String(ctx.sku));
  _ctx = {
    card:        ctx.card,
    sku:         Number(ctx.sku),
    condition:   ctx.condition || invEntry?.condition || "Near Mint",
    foilType:    ctx.foilType  || invEntry?.foilType  || "Normal",
    stock:       invEntry != null ? (Number(invEntry.qty) || 0) : (Number(ctx.stock) || 0),
    listedPrice: (invEntry?.price > 0 ? invEntry.price : Number(ctx.listedPrice)) || Number(ctx.marketPrice) || 0.01,
    marketPrice: Number(ctx.marketPrice) || Number(ctx.listedPrice) || 0,
    skuMap:      ctx.skuMap || ctx.card?.skuMap || null,
    skuPrices:   ctx.skuPrices || ctx.card?.skuPrices || null,
  };
  _marketInfo = ctx.card?._marketInfo || null;
  _lastCsv    = "";
  _savedOnce  = false;
  if (el.saDoneBtn) el.saDoneBtn.hidden = true;

  renderHeaderCard();
  el.saActualQty.value = String(_ctx.stock);
  el.saPrice.value     = _ctx.listedPrice.toFixed(2);
  el.saMoveQty.value   = "1";
  el.saMoveQty.max     = String(Math.max(1, _ctx.stock));
  if (el.saMoveMaxHint) el.saMoveMaxHint.textContent = `(of ${_ctx.stock} in stock)`;
  el.saStatus.textContent = "";
  el.saError.classList.remove("visible");
  if (el.saCsvWrap) el.saCsvWrap.style.display = "none";

  // Clear previous select values so they reset cleanly to _ctx.condition / _ctx.foilType
  if (el.saTargetCond) el.saTargetCond.innerHTML = "";
  if (el.saTargetFoil) el.saTargetFoil.innerHTML = "";
  populateTargetSelects();
  setMode("adjust");

  el.stockAdjustModal.classList.add("open");
  pushModal(el.stockAdjustModal, {
    canClose: () => !_submitting,
    onClose:  closeStockAdjustModal,
  });
  el.saActualQty.focus();
  el.saActualQty.select();

  // Lazily hydrate sibling condition & printing SKU IDs + market prices
  const pid = Number(_ctx.card?.tcgplayerId);
  if (pid > 0 && (!_marketInfo || !_ctx.skuMap)) {
    const info = await fetchProductMarketPricing(pid).catch(() => null);
    if (info && _ctx && el.stockAdjustModal.classList.contains("open")) {
      _marketInfo    = info;
      _ctx.skuMap    = info.skuMap;
      _ctx.skuPrices = info.skuPrices;
      populateTargetSelects();
    }
  }
}

export function closeStockAdjustModal() {
  if (!el.stockAdjustModal || _submitting) return;
  el.stockAdjustModal.classList.remove("open");
  popModal(el.stockAdjustModal);
}

export function initStockAdjustUI() {
  hooks.openStockAdjustModal = openStockAdjustModal;

  el.saCloseBtn?.addEventListener("click", closeStockAdjustModal);
  el.saDoneBtn?.addEventListener("click", closeStockAdjustModal);
  el.stockAdjustModal?.addEventListener("click", e => {
    if (e.target === el.stockAdjustModal && !_submitting) closeStockAdjustModal();
  });
  el.saForm?.addEventListener("submit", e => {
    e.preventDefault();
    if (!el.saSubmitBtn?.disabled) submitStockAdjustment();
    else if (_savedOnce) closeStockAdjustModal();
  });

  el.saTabAdjust?.addEventListener("click", () => setMode("adjust"));
  el.saTabRecond?.addEventListener("click", () => setMode("recondition"));

  el.saQuickZero?.addEventListener("click", () => { el.saActualQty.value = "0"; updatePreview(); });
  el.saQuickDec?.addEventListener("click",  () => {
    el.saActualQty.value = String(Math.max(0, (parseInt(el.saActualQty.value, 10) || 0) - 1));
    updatePreview();
  });
  el.saQuickInc?.addEventListener("click",  () => {
    el.saActualQty.value = String((parseInt(el.saActualQty.value, 10) || 0) + 1);
    updatePreview();
  });

  el.saMoveDec?.addEventListener("click", () => {
    const cur = parseInt(el.saMoveQty.value, 10) || 1;
    el.saMoveQty.value = String(Math.max(1, cur - 1));
    updatePreview();
  });
  el.saMoveInc?.addEventListener("click", () => {
    const max = Math.max(1, _ctx?.stock || 1);
    const cur = parseInt(el.saMoveQty.value, 10) || 1;
    el.saMoveQty.value = String(Math.min(max, cur + 1));
    updatePreview();
  });

  el.saActualQty?.addEventListener("input", updatePreview);
  el.saPrice?.addEventListener("input", updatePreview);
  el.saMoveQty?.addEventListener("input", updatePreview);
  el.saTargetCond?.addEventListener("change", syncTargetPriceInput);
  el.saTargetFoil?.addEventListener("change", syncTargetPriceInput);
  el.saTargetPrice?.addEventListener("input", updatePreview);

  el.saSubmitBtn?.addEventListener("click", submitStockAdjustment);
  el.saCopyCsvBtn?.addEventListener("click", () => {
    if (!_lastCsv) return;
    navigator.clipboard.writeText(_lastCsv).then(() => {
      el.saCopyCsvBtn.textContent = "Copied!";
      setTimeout(() => { el.saCopyCsvBtn.textContent = "Copy CSV"; }, 1400);
    }).catch(() => {});
  });
}
