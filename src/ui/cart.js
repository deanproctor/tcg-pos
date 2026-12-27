/**
 * cart.js — cart rendering, line-item actions, undo toast, price overrides,
 * and totals updates.
 */
import { placeholderSvgDataUri } from "../api/httpHelpers.js";
import {
  app, state, el, hooks,
  getRowProductLineConfig, getRowProductLineId,
  productLineColorClass, renderProductLineBadge,
  buildConditionOptions, buildFoilTypes,
  invalidateRowPriceCache, persistCart, persistHeldCarts,
  showToast, roundCents, fmt, esc, iconSvg, buildTcgUrl,
} from "./posState.js";
import { resolvePrice, computeCartTotals, hydrateRowMarketPricing } from "./pricing.js";
import { getOrderConflict, renderConflictBadge, updateOrdersHeaderPill } from "./orderConflicts.js";

const SHORT_COND_LABELS = {
  "Near Mint":         "NM",
  "Lightly Played":    "LP",
  "Moderately Played": "MP",
  "Heavily Played":    "HP",
  "Damaged":           "DMG",
  "Unopened":          "Sealed",
};
function shortCondLabel(c) {
  return SHORT_COND_LABELS[c] || c;
}

/** Clear flash class on specific cart rows without tearing down the DOM. */
export function clearFlashForRowIds(rowIds) {
  const idSet = new Set(rowIds);
  setTimeout(() => {
    for (const r of state.cart) {
      if (idSet.has(r.rowId)) {
        r.flash = false;
        el.cartList.querySelector(`.cart-row[data-row-id="${r.rowId}"]`)?.classList.remove("flash");
      }
    }
  }, 1100);
}

/**
 * Finds an existing cart row representing the exact same card, condition, and printing
 * (ignoring flagged low-confidence rows or rows with custom price overrides).
 */
export function findMatchingCartRow(card, resolvedFoil, resolvedCond, resolvedSku = 0) {
  const cardPid  = Math.round(Number(card?.tcgplayerId)) || 0;
  const cardPlId = card?.productLineId != null ? Number(card.productLineId) : getRowProductLineId(card);
  const nameLow  = String(card?.name || "").trim().toLowerCase();
  const setLow   = String(card?.set || card?.setName || "").trim().toLowerCase();
  const numLow   = String(card?.num || "").trim().toLowerCase();

  for (const r of state.cart) {
    if (r.lowConfidence || r.priceOverride != null) continue;
    if ((r.foilType || "Normal") !== (resolvedFoil || "Normal")) continue;
    if ((r.condition || "Near Mint") !== (resolvedCond || "Near Mint")) continue;

    if (resolvedSku > 0) {
      const rp = resolvePrice(r);
      if (rp.sku === resolvedSku) return r;
    }
    const rPid = Math.round(Number(r.tcgplayerId)) || 0;
    if (cardPid > 0 && rPid > 0 && cardPid === rPid) return r;

    if (
      nameLow &&
      String(r.name || "").trim().toLowerCase() === nameLow &&
      Number(r.productLineId) === cardPlId &&
      String(r.set || r.setName || "").trim().toLowerCase() === setLow &&
      String(r.num || "").trim().toLowerCase() === numLow
    ) {
      return r;
    }
  }
  return null;
}

export function addCardToCartWithFlash(card, foilType, condition) {
  const rowPlId      = card.productLineId != null ? Number(card.productLineId) : getRowProductLineId(card);
  const foilTypesMap = buildFoilTypes(card.availableVariants, rowPlId);
  const firstVariant = Object.keys(foilTypesMap)[0] ?? "Normal";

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

  const probe = {
    ...card,
    productLineId: rowPlId,
    condition:     resolvedCond,
    foilType:      resolvedFoil,
  };
  const probePrice = resolvePrice(probe);
  const existing   = findMatchingCartRow(probe, resolvedFoil, resolvedCond, probePrice.sku);

  if (existing) {
    existing.qty += 1;
    existing.flash = true;
    const pricing = resolvePrice(existing);
    el.manualStatus.textContent =
      `Incremented ${existing.name} (×${existing.qty}) · SKU ${pricing.sku > 0 ? pricing.sku : "(not in inventory)"} · ${fmt(pricing.unitPrice)}`;
    persistCart();
    renderCart();
    hooks.rerenderSearchTray?.();
    clearFlashForRowIds([existing.rowId]);
    return existing;
  }

  const row = {
    rowId: app.nextRowId++,
    ...card,
    productLineId: rowPlId,
    condition: resolvedCond,
    foilType:  resolvedFoil,
    qty: 1,
    lowConfidence: false,
    flash: true,
  };
  state.cart.unshift(row);
  const pricing = resolvePrice(row);
  el.manualStatus.textContent =
    `Added ${card.name} · SKU ${pricing.sku > 0 ? pricing.sku : "(not in inventory)"} · ${fmt(pricing.unitPrice)} ` +
    `(${pricing.source === "listed" ? "Seller" : "Market"})`;
  persistCart();
  renderCart();
  hooks.rerenderSearchTray?.();
  if (row.tcgplayerId && pricing.source === "market") hydrateRowMarketPricing(row);
  clearFlashForRowIds([row.rowId]);
  return row;
}

export function updateTotals() {
  const { itemCount, subtotal, credit, tax, grand } = computeCartTotals();
  el.totalItems.textContent                   = String(itemCount);
  el.totalSubtotal.textContent                = fmt(subtotal);
  el.totalSubtotal.dataset.raw                = String(subtotal);
  el.totalCredit.textContent                  = "-" + fmt(credit);
  el.totalTax.textContent                     = fmt(tax);
  el.totalGrand.textContent                   = fmt(grand);
  el.checkoutBtn.disabled                     = itemCount === 0 || app.isCheckingOut;
  if (el.sellTabCount) {
    el.sellTabCount.textContent   = String(itemCount);
    el.sellTabCount.style.display = itemCount > 0 ? "" : "none";
  }
  if (el.cartCountBadge && !state.isBuyMode) {
    el.cartCountBadge.textContent   = `${itemCount} item${itemCount === 1 ? "" : "s"}`;
    el.cartCountBadge.style.display = itemCount > 0 ? "" : "none";
  }
  if (el.scUnlinkedWarn) {
    el.scUnlinkedWarn.style.display = (credit > 0 && !app.storeCreditCustomer?.id) ? "" : "none";
  }
  hooks.renderCreditCustomerPill();
}

export function renderHeldCartsBar() {
  if (!el.heldCartsBar) return;
  if (!state.heldCarts?.length) {
    el.heldCartsBar.style.display = "none";
    el.heldCartsBar.innerHTML = "";
    return;
  }
  el.heldCartsBar.style.display = "flex";
  el.heldCartsBar.innerHTML =
    `<span class="held-carts-label">Held:</span>` +
    state.heldCarts.map((h, i) => `
      <span class="held-cart-pill">
        <button type="button" class="held-cart-pill-resume" data-hold-resume="${esc(h.id)}" title="Resume held cart (${esc(h.preview || "")})">
          #${i + 1} · ${h.itemCount} item${h.itemCount === 1 ? "" : "s"} · ${fmt(h.grand)}
        </button>
        <button type="button" class="held-cart-pill-del" data-hold-del="${esc(h.id)}" title="Discard held cart" aria-label="Discard held cart #${i + 1}">×</button>
      </span>`).join("");
}

export function renderCart() {
  el.cartCol?.classList.toggle("cart-empty", !state.cart.length);
  renderHeldCartsBar();

  if (!state.cart.length) {
    if (el.clearCartBtn)   el.clearCartBtn.style.display   = "none";
    if (el.holdCartBtn)    el.holdCartBtn.style.display    = "none";
    el.cartList.innerHTML = `<div class="cart-empty-state">
      <div class="cart-empty-icon">${iconSvg("shoppingCart", "ui-icon ui-icon--lg")}</div>
      <div class="cart-empty-title">Cart is empty</div>
      <div class="cart-empty-sub">Scan cards with the webcam or search on the left to begin a sale.</div>
      <div class="cart-empty-hints">
        <span><kbd>/</kbd> Search</span>
        <span><kbd>Alt+P</kbd> Price Check</span>
        <span><kbd>Alt+S</kbd> Scanner</span>
      </div>
    </div>`;
    updateOrdersHeaderPill();
    updateTotals();
    return;
  }

  const pricedRows  = state.cart.map(item => ({ item, p: resolvePrice(item) }));
  const skuTotalQty = new Map();
  for (const { item, p } of pricedRows) {
    if (p.sku > 0) skuTotalQty.set(p.sku, (skuTotalQty.get(p.sku) || 0) + item.qty);
  }

  el.cartList.innerHTML = pricedRows.map(({ item, p }) => {
    const lineTotal = roundCents(p.unitPrice * item.qty);
    const totalSkuQ = p.sku > 0 ? (skuTotalQty.get(p.sku) || item.qty) : item.qty;

    const confLevel = String(item.confidence ?? "").toLowerCase();
    const confBadge = item.lowConfidence
      ? `<button class="badge-warn" data-action="verify" data-id="${item.rowId}">${iconSvg("alert", "ui-icon ui-icon--sm")} ${esc(item.confidence ?? "Low")} Confidence · Click to Verify</button>`
      : confLevel === "good" || confLevel === "high"
        ? `<span class="badge-ok">${iconSvg("check", "ui-icon ui-icon--sm")} ${esc(item.confidence)} Confidence</span>`
        : "";

    const isInStock   = p.stock != null && p.stock > 0 && totalSkuQ <= p.stock;
    const isStockWarn = p.stock != null && (p.stock <= 0 || totalSkuQ > p.stock);
    const isUnlisted  = p.stock == null;

    const stockBadge = isInStock
      ? `<span class="badge-ok">${iconSvg("check", "ui-icon ui-icon--sm")} In Stock: ${p.stock}</span>`
      : isStockWarn
        ? p.stock > 0
          ? `<span class="badge-warn">In Stock: ${p.stock} (deducting ${p.stock})</span>`
          : `<span class="badge-warn">Listed · 0 in stock</span>`
        : app.inventory.size > 0
          ? `<span class="badge-not-listed">Not in inventory</span>`
          : `<span class="badge-not-listed">Inventory not loaded</span>`;

    const orderConflict = getOrderConflict(item, p);
    const conflictBadge = renderConflictBadge(orderConflict, p.stock, totalSkuQ);
    const priceCheckBtn = `<button type="button" class="badge-fix-btn badge-fix-btn--icon" data-action="priceCheck" data-id="${item.rowId}" title="Inspect all conditions &amp; printing prices" aria-label="Check prices for ${esc(item.name)}">${iconSvg("dollar", "ui-icon ui-icon--sm")}</button>`;
    const fixStockBtn   = p.sku > 0
      ? `<button type="button" class="badge-fix-btn badge-fix-btn--icon" data-action="fixStock" data-id="${item.rowId}" title="Edit inventory quantity, condition, or printing (SKU ${p.sku})" aria-label="Edit inventory for ${esc(item.name)}">${iconSvg("sliders", "ui-icon ui-icon--sm")}</button>`
      : "";

    const priceBadge = p.source === "override"
      ? `<span class="price-badge override">Override</span>`
      : p.source === "listed"
        ? `<span class="price-badge listed">Listed</span>`
        : p.priceExact
          ? `<span class="price-badge fallback">Market</span>`
          : `<span class="price-badge fallback" title="Estimated via multiplier (exact SKU market price unavailable)">Est. Market</span>`;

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
      : `<div class="price-main price-editable" title="Click to override price"
              data-action="startOverride" data-id="${item.rowId}">${fmt(p.unitPrice)}<span class="price-edit-hint" aria-hidden="true">${iconSvg("edit", "ui-icon ui-icon--sm")}</span></div>`;

    const pid    = Math.round(Number(item.tcgplayerId));
    const tcgUrl = buildTcgUrl(pid, { condition: item.condition, foilType: item.foilType });

    const rowPlId   = getRowProductLineId(item);
    const rowCfg    = getRowProductLineConfig(item);
    const condOpts  = buildConditionOptions(item);
    const foilOpts  = buildFoilTypes(item.availableVariants, item);
    const rowImgSrc = item.img || rowCfg?.fallback || placeholderSvgDataUri(rowCfg?.label || "TCG");
    const hasBadges = Boolean(confBadge || stockBadge || conflictBadge || priceCheckBtn || fixStockBtn);

    const stockRowClass = isInStock
      ? " cart-row--in-stock"
      : isStockWarn
        ? " cart-row--stock-warn"
        : isUnlisted
          ? " cart-row--unlisted"
          : "";

    return `<div class="cart-row ${productLineColorClass(item)}${stockRowClass}${item.flash ? " flash" : ""}${orderConflict ? " cart-row--order-conflict" : ""}" data-row-id="${item.rowId}">
      <div class="cart-row-top">
        <div class="card-art">${tcgUrl
          ? `<a href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer" tabindex="-1" title="View on TCGplayer">
               <img class="card-img-fallback" data-plid="${rowPlId}" src="${esc(rowImgSrc)}" />
             </a>`
          : `<img class="card-img-fallback" data-plid="${rowPlId}" src="${esc(rowImgSrc)}" />`}
        </div>
        <div class="card-info">
          <div class="card-name" title="${esc(item.name)}${p.sku > 0 ? ` · SKU ${p.sku}` : ""}">
            ${renderProductLineBadge(item)}
            <span class="card-name-text">${esc(item.name)}</span>
            <span class="card-meta-inline">${esc(item.set)}${item.num ? ` #${esc(item.num)}` : ""}</span>
          </div>
          ${hasBadges ? `<div class="badge-row">${confBadge}${stockBadge}${conflictBadge}<span class="cart-row-micro-actions">${priceCheckBtn}${fixStockBtn}</span></div>` : ""}
        </div>
        <div class="cart-remove-col">
          <button class="btn-remove" data-action="remove" data-id="${item.rowId}" title="Remove" aria-label="Remove ${esc(item.name)} from cart">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"
                 style="pointer-events:none">
              <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/>
              <path d="M10 11v6"/><path d="M14 11v6"/>
              <path d="M9 6V4h6v2"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="cart-row-bottom">
        <div class="cart-row-controls">
          <select class="cart-pill-select" data-action="condition" data-id="${item.rowId}" title="${esc(item.condition)}" aria-label="Condition for ${esc(item.name)}">
            ${Object.keys(condOpts).map(c =>
              `<option value="${esc(c)}"${item.condition === c ? " selected" : ""}>${esc(shortCondLabel(c))}</option>`).join("")}
          </select>
          <select class="cart-pill-select" data-action="foilType" data-id="${item.rowId}" title="${esc(item.foilType)}" aria-label="Printing for ${esc(item.name)}">
            ${Object.keys(foilOpts).map(f =>
              `<option value="${esc(f)}"${item.foilType === f ? " selected" : ""}>${esc(f)}</option>`).join("")}
          </select>
          <div class="qty-control">
            <button type="button" data-action="dec" data-id="${item.rowId}" aria-label="Decrease quantity">−</button>
            <button type="button" class="qty-val qty-val--btn" data-action="editQty" data-id="${item.rowId}" title="Click to enter quantity" aria-label="Edit quantity (${item.qty}) for ${esc(item.name)}">${item.qty}</button>
            <button type="button" data-action="inc" data-id="${item.rowId}" aria-label="Increase quantity">+</button>
          </div>
        </div>
        <div class="cart-row-price-cluster">
          <div class="price-col price-col--unit">
            ${priceDisplay}
            ${priceBadge}
          </div>
          ${item.qty > 1 ? `<span class="cart-line-total" title="Line total">${fmt(lineTotal)}</span>` : ""}
        </div>
      </div>
    </div>`;
  }).join("");

  if (el.clearCartBtn) el.clearCartBtn.style.display = state.cart.length ? "" : "none";
  if (el.holdCartBtn)  el.holdCartBtn.style.display  = state.cart.length ? "" : "none";
  updateOrdersHeaderPill();
  updateTotals();
}

export function initCartEvents() {
  hooks.renderCart   = renderCart;
  hooks.updateTotals = updateTotals;

  const removeCartRowWithUndo = (idx, { restoreQty = null } = {}) => {
    const removed = state.cart.splice(idx, 1)[0];
    if (!removed) return;
    invalidateRowPriceCache(removed.rowId);
    persistCart();
    renderCart();
    hooks.rerenderSearchTray?.();
    showToast(
      `Removed <strong>${esc(removed.name)}</strong>`,
      {
        variant:     "warn",
        durationMs:  4500,
        extraClass:  "undo-toast",
        isHtml:      true,
        actionLabel: "Undo",
        actionClass: "undo-toast-btn",
        onAction: () => {
          if (restoreQty != null) removed.qty = restoreQty;
          state.cart.splice(idx, 0, removed);
          persistCart();
          renderCart();
          hooks.rerenderSearchTray?.();
        },
      }
    );
  };

  const commitCartQtyInput = inputEl => {
    if (!inputEl || inputEl.dataset.committed === "1") return;
    inputEl.dataset.committed = "1";
    const rowId = Number(inputEl.dataset.id);
    const idx = state.cart.findIndex(r => r.rowId === rowId);
    if (idx === -1) { renderCart(); return; }
    const n = parseInt(inputEl.value, 10);
    if (Number.isNaN(n) || n < 0) {
      renderCart();
      return;
    }
    if (n === 0) {
      const prevQty = state.cart[idx].qty;
      removeCartRowWithUndo(idx, { restoreQty: prevQty > 0 ? prevQty : 1 });
      return;
    }
    state.cart[idx].qty = Math.min(999, n);
    persistCart();
    renderCart();
    hooks.rerenderSearchTray?.();
  };

  el.cartList.addEventListener("click", e => {
    const tgt = e.target.closest("[data-action]"); if (!tgt) return;
    const { action, id } = tgt.dataset;
    const rowId = Number(id);
    const idx = state.cart.findIndex(r => r.rowId === rowId);
    if (idx === -1) return;

    if (action === "editQty") {
      const item = state.cart[idx];
      const input = document.createElement("input");
      input.type = "number";
      input.className = "qty-inline-input";
      input.min = "0";
      input.max = "999";
      input.step = "1";
      input.dataset.action = "qtyInput";
      input.dataset.id = String(rowId);
      input.value = String(item.qty);
      input.setAttribute("aria-label", `Quantity for ${item.name}`);
      tgt.replaceWith(input);
      input.focus();
      input.select();
      return;
    }
    if (action === "inc") { state.cart[idx].qty += 1; persistCart(); renderCart(); hooks.rerenderSearchTray?.(); }
    if (action === "dec") {
      state.cart[idx].qty -= 1;
      if (state.cart[idx].qty <= 0) {
        removeCartRowWithUndo(idx, { restoreQty: 1 });
        return;
      }
      persistCart();
      renderCart();
      hooks.rerenderSearchTray?.();
    }
    if (action === "remove") {
      removeCartRowWithUndo(idx);
      return;
    }
    if (action === "verify") { hooks.openVerifyModal(rowId); }
    if (action === "priceCheck") {
      const item = state.cart[idx];
      if (item) hooks.openPriceCheckModal?.(item);
      return;
    }
    if (action === "fixStock") {
      const item = state.cart[idx];
      const p    = resolvePrice(item);
      if (p.sku > 0) {
        hooks.openStockAdjustModal?.({
          card:        item,
          sku:         p.sku,
          condition:   item.condition || "Near Mint",
          foilType:    item.foilType  || "Normal",
          stock:       p.stock ?? 0,
          listedPrice: p.listedPrice ?? p.unitPrice,
          marketPrice: p.marketPrice,
          skuMap:      item.skuMap,
          skuPrices:   item.skuPrices,
        });
      }
      return;
    }
    if (action === "startOverride") {
      const item = state.cart[idx];
      item.priceOverride = resolvePrice(item).unitPrice;
      invalidateRowPriceCache(item.rowId);
      persistCart();
      renderCart();
      const input = el.cartList.querySelector(`[data-action="priceOverride"][data-id="${rowId}"]`);
      if (input) { input.focus(); input.select(); }
      return;
    }
    if (action === "clearOverride") {
      state.cart[idx].priceOverride = null;
      invalidateRowPriceCache(state.cart[idx].rowId);
      persistCart();
      renderCart();
    }
  });

  el.cartList.addEventListener("change", e => {
    const tgt = e.target.closest("[data-action]"); if (!tgt) return;
    if (tgt.dataset.action === "qtyInput") {
      commitCartQtyInput(tgt);
      return;
    }
    const item = state.cart.find(r => r.rowId === Number(tgt.dataset.id)); if (!item) return;
    invalidateRowPriceCache(item.rowId);
    if (tgt.dataset.action === "condition") item.condition = tgt.value;
    if (tgt.dataset.action === "foilType")  item.foilType  = tgt.value;
    if (tgt.dataset.action === "priceOverride") {
      const v = parseFloat(tgt.value);
      // Invalid or non-positive input reverts to null (falls back to live price)
      // rather than storing 0, which would silently sell the item for free.
      item.priceOverride = (isNaN(v) || v <= 0) ? null : +v.toFixed(2);
    }
    persistCart();
    renderCart();
    hooks.rerenderSearchTray?.();
    if ((tgt.dataset.action === "condition" || tgt.dataset.action === "foilType") &&
        item.tcgplayerId && (!item.skuMap || !item.skuPrices) && !resolvePrice(item).listedPrice) {
      hydrateRowMarketPricing(item);
    }
  });

  const holdActiveCart = ({ silent = false } = {}) => {
    if (!state.cart.length) return false;
    const { itemCount, grand } = computeCartTotals();
    const creditVal = parseFloat(el.creditInput?.value) || 0;
    const snapshot = {
      id:        `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      heldAt:    Date.now(),
      itemCount,
      grand,
      credit:    creditVal,
      storeCreditCustomer: app.storeCreditCustomer ? { ...app.storeCreditCustomer } : null,
      preview:   state.cart[0]?.name || "",
      items:     state.cart.map(({ _pricingLoading, ...r }) => ({ ...r, flash: false })),
    };
    state.heldCarts = [snapshot, ...(state.heldCarts || [])].slice(0, 8);
    state.cart = [];
    app.storeCreditCustomer = null;
    app.priceCache.clear();
    if (el.creditInput) el.creditInput.value = "0.00";
    persistCart();
    persistHeldCarts();
    renderCart();
    hooks.renderCreditCustomerPill?.();
    hooks.rerenderSearchTray?.();
    if (!silent) {
      showToast(`Cart held (${itemCount} item${itemCount === 1 ? "" : "s"} · ${fmt(grand)})`, {
        variant:    "info",
        durationMs: 2600,
      });
    }
    return true;
  };

  el.holdCartBtn?.addEventListener("click", () => holdActiveCart());

  el.heldCartsBar?.addEventListener("click", e => {
    const delBtn = e.target.closest("[data-hold-del]");
    if (delBtn) {
      const id = delBtn.dataset.holdDel;
      const idx = state.heldCarts.findIndex(h => h.id === id);
      if (idx === -1) return;
      const removed = state.heldCarts.splice(idx, 1)[0];
      persistHeldCarts();
      renderHeldCartsBar();
      showToast(
        `Discarded held cart (${removed.itemCount} item${removed.itemCount === 1 ? "" : "s"} · ${fmt(removed.grand)})`,
        {
          variant:     "warn",
          durationMs:  4500,
          extraClass:  "undo-toast",
          actionLabel: "Undo",
          actionClass: "undo-toast-btn",
          onAction: () => {
            state.heldCarts.splice(Math.min(idx, state.heldCarts.length), 0, removed);
            persistHeldCarts();
            renderHeldCartsBar();
          },
        }
      );
      return;
    }
    const resBtn = e.target.closest("[data-hold-resume]");
    if (!resBtn) return;
    const id = resBtn.dataset.holdResume;
    const idx = state.heldCarts.findIndex(h => h.id === id);
    if (idx === -1) return;
    const target = state.heldCarts.splice(idx, 1)[0];
    if (state.cart.length > 0) holdActiveCart({ silent: true });
    state.cart = (target.items || []).map(r => ({ ...r, rowId: app.nextRowId++, flash: false }));
    app.storeCreditCustomer = target.storeCreditCustomer ? { ...target.storeCreditCustomer } : null;
    app.priceCache.clear();
    if (el.creditInput) el.creditInput.value = (Number(target.credit) || 0).toFixed(2);
    persistCart();
    persistHeldCarts();
    renderCart();
    hooks.renderCreditCustomerPill?.();
    hooks.rerenderSearchTray?.();
    showToast(`Resumed held cart (${target.itemCount} item${target.itemCount === 1 ? "" : "s"})`, {
      variant:    "info",
      durationMs: 2200,
    });
  });

  el.cartList.addEventListener("focusout", e => {
    const tgt = e.target.closest("[data-action='qtyInput']");
    if (tgt) commitCartQtyInput(tgt);
  });

  el.cartList.addEventListener("keydown", e => {
    const qtyInp = e.target.closest("[data-action='qtyInput']");
    if (qtyInp) {
      if (e.key === "Enter") {
        e.preventDefault();
        commitCartQtyInput(qtyInp);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        qtyInp.dataset.committed = "1";
        renderCart();
      }
      return;
    }
    if (e.key !== "Enter") return;
    const tgt = e.target.closest("[data-action='priceOverride']"); if (!tgt) return;
    e.preventDefault();
    tgt.dispatchEvent(new Event("change", { bubbles: true }));
    tgt.blur();
  });

  el.creditInput.addEventListener("focus", () => { el.creditInput.select(); });
  el.creditInput.addEventListener("input", () => { updateTotals(); });
  el.creditInput.addEventListener("change", () => {
    let v = parseFloat(el.creditInput.value);
    if (isNaN(v) || v < 0) v = 0;
    const maxBal = Number(app.storeCreditCustomer?.balance);
    if (app.storeCreditCustomer && Number.isFinite(maxBal) && maxBal >= 0 && v > maxBal + 0.001) {
      v = Math.max(0, maxBal);
      showToast(`Store credit capped at available balance (${fmt(v)}).`, {
        variant:    "warn",
        durationMs: 3200,
      });
    }
    el.creditInput.value = v.toFixed(2);
    updateTotals();
  });
  el.creditInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); el.creditInput.blur(); }
  });
}
