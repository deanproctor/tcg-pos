/**
 * cart.js — cart rendering, line-item actions, undo toast, price overrides,
 * and totals updates.
 */
import { placeholderSvgDataUri, toTcgVariant } from "../api/httpHelpers.js";
import {
  app, state, el, hooks,
  getRowProductLineConfig, getRowProductLineId,
  productLineColorClass, renderProductLineBadge,
  buildConditionOptions, buildFoilTypes,
  invalidateRowPriceCache, persistCart, roundCents, fmt, esc,
} from "./posState.js";
import { resolvePrice, computeCartTotals, hydrateRowMarketPricing } from "./pricing.js";
import { getOrderConflict, renderConflictBadge, updateOrdersHeaderPill } from "./orderConflicts.js";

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
  if (row.tcgplayerId && pricing.source === "market") hydrateRowMarketPricing(row);
  clearFlashForRowIds([row.rowId]);
}

export function updateTotals() {
  const { itemCount, subtotal, credit, tax, grand } = computeCartTotals();
  el.totalItems.textContent    = String(itemCount);
  el.totalSubtotal.textContent = fmt(subtotal);
  el.totalCredit.textContent   = "-" + fmt(credit);
  el.totalTax.textContent      = fmt(tax);
  el.totalGrand.textContent    = fmt(grand);
  el.checkoutBtn.disabled      = itemCount === 0 || app.isCheckingOut;
}

export function renderCart() {
  if (!state.cart.length) {
    if (el.clearCartBtn) el.clearCartBtn.style.display = "none";
    el.cartList.innerHTML = `<div style="text-align:center;color:var(--muted);padding:48px 20px;font-size:13px;">
      Cart is empty — scan cards or use the Manual Add bar above.</div>`;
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
      ? `<button class="badge-warn" data-action="verify" data-id="${item.rowId}">⚠ ${esc(item.confidence ?? "Low")} Confidence · Click to Verify</button>`
      : confLevel === "good" || confLevel === "high"
        ? `<span class="badge-ok">✓ ${esc(item.confidence)} Confidence</span>`
        : "";

    const stockBadge = p.stock != null
      ? p.stock > 0
        ? totalSkuQ > p.stock
          ? `<span class="badge-warn">In Stock: ${p.stock} (deducting ${p.stock})</span>`
          : `<span class="badge-ok">In Stock: ${p.stock}</span>`
        : `<span class="badge-warn">Listed · 0 in stock</span>`
      : app.inventory.size > 0
        ? `<span class="badge-not-listed">Not in inventory</span>`
        : `<span class="badge-not-listed">Inventory not loaded</span>`;

    const orderConflict = getOrderConflict(item, p);
    const conflictBadge = renderConflictBadge(orderConflict, p.stock, totalSkuQ);
    const fixStockBtn   = p.sku > 0
      ? `<button type="button" class="badge-fix-btn" data-action="fixStock" data-id="${item.rowId}" title="Fix ghost inventory or re-condition SKU ${p.sku}">✎ Fix Stock</button>`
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
      : `<div class="price-main" style="cursor:pointer" title="Click to override price"
              data-action="startOverride" data-id="${item.rowId}">${fmt(p.unitPrice)}</div>`;

    const pid = Math.round(Number(item.tcgplayerId));
    const tcgUrl = pid > 0
      ? (() => {
          const params = new URLSearchParams({ Language: "English" });
          if (item.condition) params.set("Condition", item.condition);
          params.set("page", "1");
          if (item.foilType)  params.set("Printing", toTcgVariant(item.foilType));
          return `https://www.tcgplayer.com/product/${pid}?${params}`;
        })()
      : null;

    const rowPlId   = getRowProductLineId(item);
    const rowCfg    = getRowProductLineConfig(item);
    const condOpts  = buildConditionOptions(item);
    const foilOpts  = buildFoilTypes(item.availableVariants, item);
    const rowImgSrc = item.img || rowCfg?.fallback || placeholderSvgDataUri(rowCfg?.label || "TCG");

    return `<div class="cart-row ${productLineColorClass(item)}${item.flash ? " flash" : ""}${orderConflict ? " cart-row--order-conflict" : ""}" data-row-id="${item.rowId}">
      <div class="card-art">${tcgUrl
        ? `<a href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer" tabindex="-1" title="View on TCGplayer">
             <img class="card-img-fallback" data-plid="${rowPlId}" src="${esc(rowImgSrc)}" />
           </a>`
        : `<img class="card-img-fallback" data-plid="${rowPlId}" src="${esc(rowImgSrc)}" />`}
      </div>
      <div class="card-info">
        <div class="card-name" title="${esc(item.name)}">
          ${renderProductLineBadge(item)}
          <span class="card-name-text">${esc(item.name)}</span>
        </div>
        <div class="card-meta"><span>${esc(item.set)}${item.num ? ` #${esc(item.num)}` : ""}</span><span>SKU: ${p.sku > 0 ? p.sku : "—"}</span></div>
        <div class="badge-row">${confBadge}${stockBadge}${conflictBadge}${fixStockBtn}</div>
      </div>
      <select data-action="condition" data-id="${item.rowId}" aria-label="Condition for ${esc(item.name)}">
        ${Object.keys(condOpts).map(c =>
          `<option value="${esc(c)}"${item.condition === c ? " selected" : ""}>${esc(c)}</option>`).join("")}
      </select>
      <select data-action="foilType" data-id="${item.rowId}" aria-label="Printing for ${esc(item.name)}">
        ${Object.keys(foilOpts).map(f =>
          `<option value="${esc(f)}"${item.foilType === f ? " selected" : ""}>${esc(f)}</option>`).join("")}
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
  updateOrdersHeaderPill();
  updateTotals();
}

export function initCartEvents() {
  hooks.renderCart   = renderCart;
  hooks.updateTotals = updateTotals;

  el.cartList.addEventListener("click", e => {
    const tgt = e.target.closest("[data-action]"); if (!tgt) return;
    const { action, id } = tgt.dataset;
    const rowId = Number(id);
    const idx = state.cart.findIndex(r => r.rowId === rowId);
    if (idx === -1) return;

    if (action === "inc") { state.cart[idx].qty += 1; persistCart(); renderCart(); }
    if (action === "dec") {
      state.cart[idx].qty -= 1;
      if (state.cart[idx].qty <= 0) {
        invalidateRowPriceCache(state.cart[idx].rowId);
        state.cart.splice(idx, 1);
      }
      persistCart();
      renderCart();
    }
    if (action === "remove") {
      const removed = state.cart.splice(idx, 1)[0];
      invalidateRowPriceCache(removed.rowId);
      persistCart();
      renderCart();
      const toast = document.createElement("div");
      toast.className = "undo-toast";
      toast.innerHTML = `Removed <strong>${esc(removed.name)}</strong> — <button class="undo-toast-btn">Undo</button>`;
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
    if (action === "verify") { hooks.openVerifyModal(rowId); }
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
    const item = state.cart.find(r => r.rowId === Number(tgt.dataset.id)); if (!item) return;
    invalidateRowPriceCache(item.rowId);
    if (tgt.dataset.action === "condition") item.condition = tgt.value;
    if (tgt.dataset.action === "foilType")  item.foilType  = tgt.value;
    if (tgt.dataset.action === "priceOverride") {
      const v = parseFloat(tgt.value);
      item.priceOverride = isNaN(v) || v < 0 ? 0 : +v.toFixed(2);
    }
    persistCart();
    renderCart();
    if ((tgt.dataset.action === "condition" || tgt.dataset.action === "foilType") &&
        item.tcgplayerId && (!item.skuMap || !item.skuPrices) && !resolvePrice(item).listedPrice) {
      hydrateRowMarketPricing(item);
    }
  });

  el.cartList.addEventListener("keydown", e => {
    if (e.key !== "Enter") return;
    const tgt = e.target.closest("[data-action='priceOverride']"); if (!tgt) return;
    e.preventDefault();
    tgt.dispatchEvent(new Event("change", { bubbles: true }));
    tgt.blur();
  });

  el.creditInput.addEventListener("focus", () => { el.creditInput.select(); });
  el.creditInput.addEventListener("input", () => { updateTotals(); });
  el.creditInput.addEventListener("change", () => {
    const v = parseFloat(el.creditInput.value);
    el.creditInput.value = isNaN(v) || v < 0 ? "0.00" : v.toFixed(2);
    updateTotals();
  });
  el.creditInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); el.creditInput.blur(); }
  });
}
