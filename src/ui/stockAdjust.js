/**
 * stockAdjust.js — Inline Stock Correction ("Ghost Inventory" Fix) & Re-Conditioning modal.
 *
 * Lets counter staff fix mismatched shelf quantities (e.g., TCGplayer says 2 NM,
 * binder only has 1) or atomically re-grade stock (e.g., -1 NM, +1 LP) directly
 * through TCGplayer's Pricing Hub pipeline without leaving the POS.
 */

import { placeholderSvgDataUri, toTcgVariant } from "../api/httpHelpers.js";
import { runStockAdjustmentPipeline } from "../api/pricingApi.js";
import { fetchProductMarketPricing } from "../api/qlApi.js";
import {
  app, el, hooks,
  getRowProductLineId, getRowProductLineConfig,
  getConditionsForProductLine, renderConditionBadge,
  markSessionExpired, trapFocus, fmt, esc,
} from "./posState.js";
import { adjPrice, applyOptimisticStockAdjustment } from "./pricing.js";

let _ctx            = null;
let _mode           = "adjust"; // "adjust" | "recondition"
let _submitting     = false;
let _lastCsv        = "";
let _trapCleanup    = null;
let _refreshTimer   = null;
let _marketInfo     = null;

/* ── Target SKU resolution for Re-Condition mode ─────────────────────────── */

function getAvailableTargetConditions() {
  const plId = getRowProductLineId(_ctx?.card);
  const base = Object.keys(getConditionsForProductLine(plId));
  const list = _marketInfo?.conditions?.length ? _marketInfo.conditions : base;
  return list.filter(c => c !== _ctx?.condition);
}

function resolveTargetSkuInfo(targetCond) {
  if (!_ctx || !targetCond) return { sku: 0, stock: 0, price: 0, priceSource: "none" };
  const skuMap    = _marketInfo?.skuMap    || _ctx.skuMap    || {};
  const skuPrices = _marketInfo?.skuPrices || _ctx.skuPrices || {};
  const tcgVar    = toTcgVariant(_ctx.foilType || "Normal");
  let sku = skuMap[`${targetCond}|${tcgVar}`]
         || skuMap[`${targetCond}|${_ctx.foilType || "Normal"}`]
         || 0;

  // Also check app.inventory for a sibling entry with the same card/set/foil/targetCond
  let invEntry = sku > 0 ? app.inventory.get(String(sku)) : null;
  if (!invEntry && _ctx.card?.name && app.inventory.nameIndex) {
    const siblings = app.inventory.nameIndex.get(_ctx.card.name.toLowerCase()) || [];
    invEntry = siblings.find(e =>
      e.condition.toLowerCase() === targetCond.toLowerCase() &&
      e.foilType.toLowerCase() === (_ctx.foilType || "Normal").toLowerCase() &&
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
  const est = adjPrice(_ctx.marketPrice || _ctx.listedPrice || 0, _ctx.foilType || "Normal", targetCond, _ctx.card);
  return { sku, stock, price: est || 0.01, priceSource: "est" };
}

/* ── Live preview & validation ───────────────────────────────────────────── */

function updatePreview() {
  if (!_ctx) return;
  const submitBtn = el.saSubmitBtn;
  const preview   = el.saPreview;
  if (!submitBtn || !preview) return;

  if (_mode === "adjust") {
    const actual = Math.max(0, Math.trunc(Number(el.saActualQty.value) || 0));
    const delta  = actual - _ctx.stock;
    const price  = Math.max(0.01, Number(el.saPrice.value) || _ctx.listedPrice || 0.01);

    if (delta === 0) {
      preview.innerHTML = `<span style="color:var(--muted)">No quantity change (still <strong>${_ctx.stock}</strong>). Enter a different actual shelf count.</span>`;
      submitBtn.disabled = true;
      return;
    }
    const signStr = delta > 0 ? `+${delta}` : String(delta);
    const color   = delta < 0 ? "var(--red)" : "var(--green)";
    preview.innerHTML =
      `<div>Will submit 1 SKU update to TCGplayer Live Inventory:</div>` +
      `<div class="sa-preview-row">SKU <code>${_ctx.sku}</code> (${esc(_ctx.condition)} ${esc(_ctx.foilType)}): ` +
      `<strong>${_ctx.stock} → ${actual}</strong> (<strong style="color:${color}">Δ ${signStr}</strong>) @ <strong>${fmt(price)}</strong></div>`;
    submitBtn.disabled = _submitting;
    return;
  }

  // Re-condition mode
  const moveQty    = Math.trunc(Number(el.saMoveQty.value) || 0);
  const targetCond = el.saTargetCond.value;
  const targetInfo = resolveTargetSkuInfo(targetCond);
  const targetPrice = Math.max(0.01, Number(el.saTargetPrice.value) || targetInfo.price || 0.01);
  const sourcePrice = Math.max(0.01, Number(el.saPrice.value) || _ctx.listedPrice || 0.01);

  if (_ctx.stock <= 0) {
    preview.innerHTML = `<span style="color:var(--amber)">Current stock is 0 — nothing to move to another condition.</span>`;
    submitBtn.disabled = true;
    return;
  }
  if (moveQty <= 0 || moveQty > _ctx.stock) {
    preview.innerHTML = `<span style="color:var(--red)">Enter a quantity between 1 and ${_ctx.stock}.</span>`;
    submitBtn.disabled = true;
    return;
  }
  if (!targetInfo.sku) {
    preview.innerHTML =
      `<span style="color:var(--amber)">Target SKU ID for <strong>${esc(targetCond)}</strong> could not be resolved automatically ` +
      `(card needs a TCGplayer product ID). Use Adjust Quantity instead.</span>`;
    submitBtn.disabled = true;
    return;
  }

  preview.innerHTML =
    `<div>Will submit 2 atomic SKU updates to TCGplayer Live Inventory:</div>` +
    `<div class="sa-preview-row">1. SKU <code>${_ctx.sku}</code> (${esc(_ctx.condition)}): ` +
    `<strong>${_ctx.stock} → ${_ctx.stock - moveQty}</strong> (<strong style="color:var(--red)">Δ -${moveQty}</strong>) @ ${fmt(sourcePrice)}</div>` +
    `<div class="sa-preview-row">2. SKU <code>${targetInfo.sku}</code> (${esc(targetCond)}): ` +
    `<strong>${targetInfo.stock} → ${targetInfo.stock + moveQty}</strong> (<strong style="color:var(--green)">Δ +${moveQty}</strong>) @ <strong>${fmt(targetPrice)}</strong></div>`;
  submitBtn.disabled = _submitting;
}

function setMode(mode) {
  _mode = mode;
  el.saTabAdjust?.classList.toggle("active", mode === "adjust");
  el.saTabRecond?.classList.toggle("active", mode === "recondition");
  if (el.saAdjustPanel) el.saAdjustPanel.style.display = mode === "adjust" ? "" : "none";
  if (el.saRecondPanel) el.saRecondPanel.style.display = mode === "recondition" ? "" : "none";
  updatePreview();
}

function populateTargetCondSelect() {
  if (!el.saTargetCond) return;
  const prev = el.saTargetCond.value;
  const opts = getAvailableTargetConditions();
  el.saTargetCond.innerHTML = opts.map(c =>
    `<option value="${esc(c)}">${esc(c)}</option>`
  ).join("");
  if (prev && opts.includes(prev)) el.saTargetCond.value = prev;
  syncTargetPriceInput();
}

function syncTargetPriceInput() {
  if (!el.saTargetPrice || !el.saTargetCond) return;
  const info = resolveTargetSkuInfo(el.saTargetCond.value);
  el.saTargetPrice.value = (info.price || 0.01).toFixed(2);
  if (el.saTargetHint) {
    el.saTargetHint.textContent = info.sku
      ? `Target SKU ${info.sku} · current stock ${info.stock} · prefilled from ${info.priceSource === "listed" ? "your listed price" : info.priceSource === "market" ? "TCGplayer market" : "estimate"}`
      : "Resolving target SKU…";
  }
  updatePreview();
}

/* ── Submit to Pricing Hub pipeline ──────────────────────────────────────── */

async function submitStockAdjustment() {
  if (_submitting || !_ctx) return;
  if (!app.sessionOk) {
    el.saError.textContent = "Seller Portal session expired — sign in first.";
    el.saError.classList.add("visible");
    markSessionExpired();
    return;
  }

  const adjustments = [];
  const sourcePrice = Math.max(0.01, Number(el.saPrice.value) || _ctx.listedPrice || 0.01);

  if (_mode === "adjust") {
    const actual = Math.max(0, Math.trunc(Number(el.saActualQty.value) || 0));
    const delta  = actual - _ctx.stock;
    if (delta === 0) return;
    adjustments.push({ sku: _ctx.sku, deltaQty: delta, price: sourcePrice });
  } else {
    const moveQty    = Math.trunc(Number(el.saMoveQty.value) || 0);
    const targetCond = el.saTargetCond.value;
    const targetInfo = resolveTargetSkuInfo(targetCond);
    const targetPrice = Math.max(0.01, Number(el.saTargetPrice.value) || targetInfo.price || 0.01);
    if (moveQty <= 0 || moveQty > _ctx.stock || !targetInfo.sku) return;

    adjustments.push({ sku: _ctx.sku, deltaQty: -moveQty, price: sourcePrice });
    adjustments.push({
      sku:      targetInfo.sku,
      deltaQty: moveQty,
      price:    targetPrice,
      meta: {
        cardName:       _ctx.card?.name || "",
        rawProductName: _ctx.card?.rawProductName || _ctx.card?.name || "",
        number:         _ctx.card?.num || "",
        condition:      targetCond,
        foilType:       _ctx.foilType || "Normal",
        setName:        _ctx.card?.setName || "",
        productLine:    _ctx.card?.productLine || getRowProductLineConfig(_ctx.card)?.productLineName || "",
        tcgplayerId:    _ctx.card?.tcgplayerId || null,
        img:            _ctx.card?.img || "",
        setCode:        _ctx.card?.set || "",
      },
    });
  }

  _submitting = true;
  el.saSubmitBtn.disabled = true;
  el.saCloseBtn.disabled  = true;
  el.saError.classList.remove("visible");
  el.saStatus.textContent = "Submitting stock correction to TCGplayer…";

  try {
    let moveToLiveFailed = false;
    if (window.__POS_TEST_MODE) {
      _lastCsv = "(test mode — skipped)";
    } else {
      const res = await runStockAdjustmentPipeline(adjustments, (step, st, detail) => {
        if (step === 1 && st === "done" && detail?.csv) _lastCsv = detail.csv;
        if (step === 2 && st === "running") el.saStatus.textContent = "Staging adjustment in TCGplayer Pricing Hub…";
        if (step === 3 && st === "running") el.saStatus.textContent = "Applying adjustment to Live listings…";
      });
      moveToLiveFailed = res.moveToLiveFailed;
    }

    applyOptimisticStockAdjustment(adjustments);
    const updatedEntry = app.inventory.get(String(_ctx.sku));
    if (updatedEntry) _ctx.stock = updatedEntry.qty;

    hooks.renderCart();
    hooks.rerenderSearchTray?.();
    hooks.refreshOpenPriceCheck?.();

    if (el.saCsvPreview && _lastCsv) {
      el.saCsvPreview.textContent = _lastCsv;
      el.saCsvWrap.style.display  = "";
    }

    if (moveToLiveFailed) {
      el.saStatus.textContent =
        "⚠ Staged in TCGplayer, but Move to Live did not confirm. Open Pricing Manager and click Move to Live.";
    } else {
      el.saStatus.textContent = "✓ Live inventory updated on TCGplayer.";
    }

    // Refresh authoritative CSV export after TCGplayer commits the staged batch
    if (!window.__POS_TEST_MODE) {
      if (_refreshTimer) clearTimeout(_refreshTimer);
      _refreshTimer = setTimeout(() => {
        _refreshTimer = null;
        hooks.loadInventory()?.catch?.(() => {});
      }, 6000);
    }

    // Update header stock badge inside modal
    renderHeaderCard();
    if (_mode === "adjust") el.saActualQty.value = String(_ctx.stock);
    else el.saMoveQty.max = String(Math.max(1, _ctx.stock));
    updatePreview();
  } catch (err) {
    el.saError.textContent = `Stock update failed: ${err.message}`;
    el.saError.classList.add("visible");
    el.saStatus.textContent = "No changes were committed.";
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
        <span class="badge-ok">Current Stock: ${_ctx.stock}</span>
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

  renderHeaderCard();
  el.saActualQty.value    = String(Math.max(0, _ctx.stock - 1));
  el.saPrice.value        = _ctx.listedPrice.toFixed(2);
  el.saMoveQty.value      = "1";
  el.saMoveQty.max        = String(Math.max(1, _ctx.stock));
  el.saStatus.textContent = "Correct ghost stock or move copies to their actual condition.";
  el.saError.classList.remove("visible");
  if (el.saCsvWrap) el.saCsvWrap.style.display = "none";

  populateTargetCondSelect();
  setMode("adjust");

  el.stockAdjustModal.classList.add("open");
  _trapCleanup = trapFocus(el.stockAdjustModal);
  el.saActualQty.focus();
  el.saActualQty.select();

  // Lazily hydrate sibling condition SKU IDs + market prices for Re-Condition tab
  const pid = Number(_ctx.card?.tcgplayerId);
  if (pid > 0 && (!_marketInfo || !_ctx.skuMap)) {
    const info = await fetchProductMarketPricing(pid).catch(() => null);
    if (info && _ctx && el.stockAdjustModal.classList.contains("open")) {
      _marketInfo    = info;
      _ctx.skuMap    = info.skuMap;
      _ctx.skuPrices = info.skuPrices;
      populateTargetCondSelect();
    }
  }
}

export function closeStockAdjustModal() {
  if (!el.stockAdjustModal || _submitting) return;
  el.stockAdjustModal.classList.remove("open");
  if (_trapCleanup) { _trapCleanup(); _trapCleanup = null; }
}

export function initStockAdjustUI() {
  hooks.openStockAdjustModal = openStockAdjustModal;

  el.saCloseBtn?.addEventListener("click", closeStockAdjustModal);
  el.stockAdjustModal?.addEventListener("click", e => {
    if (e.target === el.stockAdjustModal && !_submitting) closeStockAdjustModal();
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

  el.saActualQty?.addEventListener("input", updatePreview);
  el.saPrice?.addEventListener("input", updatePreview);
  el.saMoveQty?.addEventListener("input", updatePreview);
  el.saTargetCond?.addEventListener("change", syncTargetPriceInput);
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
