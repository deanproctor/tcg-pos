/**
 * buyList.js
 * Buy-mode: collect cards to purchase from customers, display market value
 * and offer prices (cash / store credit), then upload bought cards to
 * TCGplayer inventory and log the transaction to Google Sheets.
 */
import { runStockAdjustmentPipeline } from "../api/pricingApi.js";
import {
  app, state, el, hooks,
  getRowProductLineId, getRowProductLineConfig,
  buildFoilTypes, buildConditionOptions,
  invalidateRowPriceCache, renderProductLineBadge, persistBuyList, persistHeldBuys,
  esc, fmt, showToast, roundCents, pushModal, popModal, iconSvg, buildTcgUrl,
} from "./posState.js";
import {
  resolvePrice, hydrateRowMarketPricing, applyOptimisticStockAdjustment,
} from "./pricing.js";
import { showConfirmModal } from "./checkout.js";
import { appendBuyRecordsToSheetsWithRetry, appendCreditEntryWithRetry } from "./sheetsIntegration.js";
import { placeholderSvgDataUri } from "../api/httpHelpers.js";

let _buyPipelineActive = false;
let _postBuyInvTimer   = null;
let _buyAutoCloseTimer = null;
let _lastBuyCsv        = "";
let _buySucceeded      = false;

function cancelBuyAutoClose() {
  if (_buyAutoCloseTimer) {
    clearTimeout(_buyAutoCloseTimer);
    _buyAutoCloseTimer = null;
  }
}

export function clearBuyFlashForRowIds(rowIds) {
  const idSet = new Set(rowIds);
  setTimeout(() => {
    for (const r of state.buyList) {
      if (idSet.has(r.rowId)) {
        r.flash = false;
        el.buyList?.querySelector(`.buy-row[data-row-id="${r.rowId}"]`)?.classList.remove("flash");
      }
    }
  }, 1100);
}

/* ── Shared badge & payout helpers ────────────────────────────────── */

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

function getRowBuyPrices(row) {
  const cashRate   = Number(app.settingsCfg?.posBuyCashRate)   || 0.55;
  const creditRate = Number(app.settingsCfg?.posBuyCreditRate) || 0.70;
  const p          = resolvePrice(row);
  const market     = p.marketPrice || 0;
  const cashUnit   = row.cashOverride   != null ? row.cashOverride   : roundCents(market * cashRate);
  const creditUnit = row.creditOverride != null ? row.creditOverride : roundCents(market * creditRate);
  return { p, market, cashUnit, creditUnit, cashRate, creditRate };
}

function syncActiveModeBadge() {
  const buyQty  = state.buyList.reduce((s, r) => s + r.qty, 0);
  const sellQty = state.cart.reduce((s, r) => s + r.qty, 0);
  if (el.buyTabCount) {
    el.buyTabCount.textContent   = String(buyQty);
    el.buyTabCount.style.display = buyQty > 0 ? "" : "none";
  }
  if (el.sellTabCount) {
    el.sellTabCount.textContent   = String(sellQty);
    el.sellTabCount.style.display = sellQty > 0 ? "" : "none";
  }
  if (el.cartCountBadge) {
    const activeQty = state.isBuyMode ? buyQty : sellQty;
    el.cartCountBadge.textContent   = `${activeQty} item${activeQty === 1 ? "" : "s"}`;
    el.cartCountBadge.style.display = activeQty > 0 ? "" : "none";
  }
}

function updateCompleteBuyState() {
  if (!el.completeBuyBtn) return;
  const isEmpty  = state.buyList.length === 0;
  const isCredit = state.buyPayoutMethod === "credit";
  const missingCustomer = isCredit && !app.buyCustomer?.id;
  el.completeBuyBtn.disabled = isEmpty || _buyPipelineActive || missingCustomer;
  if (el.buyCustomerRequiredHint) {
    el.buyCustomerRequiredHint.style.display = missingCustomer ? "" : "none";
  }
  if (el.buyCustomerLookupBtn) {
    el.buyCustomerLookupBtn.classList.toggle("btn-primary", missingCustomer);
  }
}

function renderBuyCustomer() {
  if (!el.buyCustomerRow) return;
  const showRow = state.buyPayoutMethod === "credit";
  el.buyCustomerRow.style.display = showRow ? "flex" : "none";
  if (showRow) {
    const cust = app.buyCustomer;
    if (el.buyCustomerPill && el.buyCustomerLookupBtn) {
      if (cust?.id) {
        if (el.buyCustomerName)    el.buyCustomerName.textContent    = cust.name || cust.phone || "Customer";
        if (el.buyCustomerBalance) el.buyCustomerBalance.textContent = Number.isFinite(Number(cust.balance))
          ? `Bal: ${fmt(Math.max(0, Number(cust.balance)))}`
          : "";
        el.buyCustomerPill.style.display    = "";
        el.buyCustomerLookupBtn.textContent = "Change";
      } else {
        el.buyCustomerPill.style.display    = "none";
        el.buyCustomerLookupBtn.textContent = "Select Customer";
      }
    }
  }
  updateCompleteBuyState();
}

export function setBuyPayout(method) {
  state.buyPayoutMethod = method === "credit" ? "credit" : "cash";
  const isCredit = state.buyPayoutMethod === "credit";
  el.buyPayoutCashBtn?.classList.toggle("active", !isCredit);
  el.buyPayoutCashBtn?.setAttribute("aria-checked", String(!isCredit));
  el.buyPayoutCreditBtn?.classList.toggle("active", isCredit);
  el.buyPayoutCreditBtn?.setAttribute("aria-checked", String(isCredit));
  el.buyTotalCashItem?.classList.toggle("grand", !isCredit);
  el.buyTotalCreditItem?.classList.toggle("grand", isCredit);
  if (el.completeBuyBtn) {
    el.completeBuyBtn.textContent = isCredit ? "Complete Buy & Issue Credit" : "Complete Buy (Cash)";
  }
  renderBuyCustomer();
  renderBuyList();
}

/* ── Mode toggle ───────────────────────────────────────────────────── */

function syncModeSignifiers(isBuy) {
  el.mainLayout?.setAttribute("data-mode", isBuy ? "buy" : "sell");
  el.viewRegister?.setAttribute("data-mode", isBuy ? "buy" : "sell");
  el.appShell?.setAttribute("data-mode", isBuy ? "buy" : "sell");
  if (el.cartColTitle)  el.cartColTitle.textContent = isBuy ? "Customer Buy List" : "Active Checkout Cart";
  if (el.scannerTargetPill) {
    el.scannerTargetPill.textContent = isBuy ? "→ Buy List" : "→ Sell Cart";
    el.scannerTargetPill.classList.toggle("target-pill--buy", isBuy);
    el.scannerTargetPill.classList.toggle("target-pill--sell", !isBuy);
  }
  if (el.pcModeBadge) {
    el.pcModeBadge.textContent = isBuy ? "Buy Mode" : "Sell Mode";
    el.pcModeBadge.classList.toggle("target-pill--buy", isBuy);
    el.pcModeBadge.classList.toggle("target-pill--sell", !isBuy);
  }
  const sub = document.querySelector(".search-empty-sub");
  if (sub) {
    sub.textContent = isBuy
      ? "Enter a card name, collector number, or set code above. Click any result to add it to the buy list on the right."
      : "Enter a card name, collector number, or set code above. Matching cards appear here — click any result to add it to the cart on the right.";
  }
}

export function enterBuyMode() {
  if (state.isBuyMode) return;
  state.isBuyMode = true;
  syncModeSignifiers(true);
  el.cartColSellContent?.setAttribute("aria-hidden", "true");
  el.cartColSellContent?.classList.remove("mode-panel--active");
  el.cartColBuyContent?.removeAttribute("aria-hidden");
  el.cartColBuyContent?.classList.add("mode-panel--active");
  el.sellModeBtn?.classList.remove("mode-toggle-btn--active");
  el.sellModeBtn?.setAttribute("aria-selected", "false");
  el.buyModeBtn?.classList.add("mode-toggle-btn--active");
  el.buyModeBtn?.setAttribute("aria-selected", "true");
  syncActiveModeBadge();
  hooks.syncInStockForMode?.(true);
  hooks.rerenderSearchTray?.();
}

export function exitBuyMode() {
  if (!state.isBuyMode) return;
  state.isBuyMode = false;
  syncModeSignifiers(false);
  el.cartColSellContent?.removeAttribute("aria-hidden");
  el.cartColSellContent?.classList.add("mode-panel--active");
  el.cartColBuyContent?.setAttribute("aria-hidden", "true");
  el.cartColBuyContent?.classList.remove("mode-panel--active");
  el.sellModeBtn?.classList.add("mode-toggle-btn--active");
  el.sellModeBtn?.setAttribute("aria-selected", "true");
  el.buyModeBtn?.classList.remove("mode-toggle-btn--active");
  el.buyModeBtn?.setAttribute("aria-selected", "false");
  syncActiveModeBadge();
  hooks.syncInStockForMode?.(false);
  hooks.rerenderSearchTray?.();
}

/* ── Buy-list row management ───────────────────────────────────────── */

function findMatchingBuyRow(card, foilType, condition) {
  const ft  = foilType  || "Normal";
  const cnd = condition || "Near Mint";
  const pid = Math.round(Number(card?.tcgplayerId)) || 0;
  const pli = getRowProductLineId(card);
  return state.buyList.find(r => {
    if ((r.foilType  || "Normal")    !== ft)  return false;
    if ((r.condition || "Near Mint") !== cnd) return false;
    if (pid > 0 && Math.round(Number(r.tcgplayerId)) > 0) {
      return pid === Math.round(Number(r.tcgplayerId));
    }
    return (
      String(r.name || "").trim().toLowerCase() === String(card?.name || "").trim().toLowerCase() &&
      String(r.set  || "").trim().toLowerCase() === String(card?.set  || "").trim().toLowerCase() &&
      String(r.num  || "").trim().toLowerCase() === String(card?.num  || "").trim().toLowerCase() &&
      Number(r.productLineId) === pli
    );
  });
}

export function addCardToBuyList(card, foilType, condition) {
  const ft  = foilType  || "Normal";
  const cnd = condition || app.settingsCfg?.posDefaultCond || "Near Mint";

  // Accumulate quantity if same card/cond/foil (without custom overrides) already in list
  const existing = findMatchingBuyRow(card, ft, cnd);
  if (existing && existing.cashOverride == null && existing.creditOverride == null) {
    existing.qty++;
    existing.flash = true;
    invalidateRowPriceCache(existing.rowId);
    persistBuyList();
    renderBuyList();
    updateBuyTotals();
    hooks.rerenderSearchTray?.();
    const { cashUnit, creditUnit } = getRowBuyPrices(existing);
    const activeOffer = state.buyPayoutMethod === "credit" ? creditUnit : cashUnit;
    if (el.manualStatus) {
      el.manualStatus.textContent = `Incremented ${existing.name} in buy list (×${existing.qty}) · ${fmt(activeOffer)} ${state.buyPayoutMethod === "credit" ? "cr" : "cash"} ea.`;
    }
    clearBuyFlashForRowIds([existing.rowId]);
    return existing;
  }

  const rowId = app.nextRowId++;
  const row = {
    rowId,
    name:                card.name        || "",
    set:                 card.set         || "",
    setName:             card.setName     || "",
    num:                 card.num         || "",
    foilType:            ft,
    condition:           cnd,
    qty:                 1,
    tcgplayerId:         card.tcgplayerId || null,
    productLine:         card.productLine || "",
    productLineId:       getRowProductLineId(card),
    img:                 card.img         || "",
    baseSku:             card.baseSku         || null,
    inventorySkuId:      card.inventorySkuId  || null,
    skuPrices:           card.skuPrices       ? { ...card.skuPrices }  : null,
    skuMap:              card.skuMap          ? { ...card.skuMap }     : null,
    availableVariants:   card.availableVariants   || null,
    availableConditions: card.availableConditions || null,
    marketPrice:         card.marketPrice    || null,
    _pricingLoading:     false,
    flash:               true,
  };

  state.buyList.unshift(row);
  persistBuyList();
  renderBuyList();
  updateBuyTotals();
  hooks.rerenderSearchTray?.();
  if (el.buyList) el.buyList.scrollTop = 0;

  const { cashUnit, creditUnit } = getRowBuyPrices(row);
  const activeOffer = state.buyPayoutMethod === "credit" ? creditUnit : cashUnit;
  if (el.manualStatus) {
    el.manualStatus.textContent = `Added ${card.name} to buy list · ${activeOffer > 0 ? fmt(activeOffer) : "pricing…"} ${state.buyPayoutMethod === "credit" ? "cr" : "cash"}`;
  }
  clearBuyFlashForRowIds([row.rowId]);

  // Kick off SKU/pricing hydration if not already available
  if (!row.skuMap || !row.skuPrices) {
    hydrateRowMarketPricing(row);
  }
  return row;
}

function removeBuyRow(rowId, { withUndo = true } = {}) {
  const idx = state.buyList.findIndex(r => r.rowId === rowId);
  if (idx < 0) return;
  const removed = state.buyList.splice(idx, 1)[0];
  invalidateRowPriceCache(rowId);
  persistBuyList();
  renderBuyList();
  updateBuyTotals();
  hooks.rerenderSearchTray?.();
  if (withUndo && removed) {
    showToast(
      `Removed <strong>${esc(removed.name)}</strong> from buy list`,
      {
        variant:     "warn",
        durationMs:  4500,
        extraClass:  "undo-toast",
        isHtml:      true,
        actionLabel: "Undo",
        actionClass: "undo-toast-btn",
        onAction: () => {
          removed.qty = Math.max(1, removed.qty || 1);
          state.buyList.splice(idx, 0, removed);
          persistBuyList();
          renderBuyList();
          updateBuyTotals();
          hooks.rerenderSearchTray?.();
        },
      }
    );
  }
}

function doClearBuyList() {
  state.buyList.forEach(r => invalidateRowPriceCache(r.rowId));
  state.buyList = [];
  persistBuyList();
  renderBuyList();
  updateBuyTotals();
  hooks.rerenderSearchTray?.();
}

/* ── Rendering ─────────────────────────────────────────────────────── */

export function renderHeldBuysBar() {
  if (!el.heldBuysBar) return;
  if (!state.heldBuys?.length) {
    el.heldBuysBar.style.display = "none";
    el.heldBuysBar.innerHTML = "";
    return;
  }
  el.heldBuysBar.style.display = "flex";
  el.heldBuysBar.innerHTML =
    `<span class="held-carts-label">Held:</span>` +
    state.heldBuys.map((h, i) => `
      <span class="held-cart-pill">
        <button type="button" class="held-cart-pill-resume" data-hold-buy-resume="${esc(h.id)}" title="Resume held buy list (${esc(h.preview || "")})">
          #${i + 1} · ${h.itemCount} item${h.itemCount === 1 ? "" : "s"} · ${fmt(h.payoutTotal)}
        </button>
        <button type="button" class="held-cart-pill-del" data-hold-buy-del="${esc(h.id)}" title="Discard held buy list" aria-label="Discard held buy list #${i + 1}">×</button>
      </span>`).join("");
}

export function renderBuyList() {
  if (!el.buyList) return;
  renderHeldBuysBar();

  const list    = state.buyList;
  const isEmpty = list.length === 0;
  const isCreditMode = state.buyPayoutMethod === "credit";

  if (el.clearBuyBtn) el.clearBuyBtn.style.display = isEmpty ? "none" : "";
  if (el.holdBuyBtn)  el.holdBuyBtn.style.display  = isEmpty ? "none" : "";
  updateCompleteBuyState();

  if (isEmpty) {
    el.buyList.innerHTML = `<div class="cart-empty-state">
      <div class="cart-empty-icon">${iconSvg("shoppingCart", "ui-icon ui-icon--lg")}</div>
      <div class="cart-empty-title">Buy list is empty</div>
      <div class="cart-empty-sub">Search for cards on the left or scan with the webcam to build a buy list.</div>
    </div>`;
    return;
  }

  el.buyList.innerHTML = list.map(row => {
    const { p, market, cashUnit: cashOffer, creditUnit: creditOffer } = getRowBuyPrices(row);
    const isLoading   = row._pricingLoading;
    const hasPrice    = market > 0;
    const rowCfg      = getRowProductLineConfig(row);
    const rowPlId     = getRowProductLineId(row);
    const imgSrc      = row.img || rowCfg?.fallback || placeholderSvgDataUri(rowCfg?.label || "TCG");
    const plBadge     = renderProductLineBadge(row);
    const pid         = Math.round(Number(row.tcgplayerId));
    const tcgUrl      = buildTcgUrl(pid, { condition: row.condition, foilType: row.foilType });

    const condOpts = buildConditionOptions(row);
    const condSel  = `<select class="cart-pill-select" data-action="buy-condition" data-id="${row.rowId}" title="${esc(row.condition)}" aria-label="Condition for ${esc(row.name)}">
      ${Object.keys(condOpts).map(c =>
        `<option value="${esc(c)}"${row.condition === c ? " selected" : ""}>${esc(shortCondLabel(c))}</option>`
      ).join("")}
    </select>`;

    const foilMap  = buildFoilTypes(row.availableVariants || null, row);
    const foilSel  = `<select class="cart-pill-select" data-action="buy-foilType" data-id="${row.rowId}" title="${esc(row.foilType)}" aria-label="Printing for ${esc(row.name)}">
      ${Object.keys(foilMap).map(f =>
        `<option value="${esc(f)}"${row.foilType === f ? " selected" : ""}>${esc(f)}</option>`
      ).join("")}
    </select>`;

    const confBadge = row.lowConfidence
      ? `<button class="badge-warn" data-action="buy-verify" data-id="${row.rowId}">${iconSvg("alert", "ui-icon ui-icon--sm")} ${esc(row.confidence ?? "Low")} Confidence · Click to Verify</button>`
      : "";

    const stockBadge = p.stock != null && p.stock > 0
      ? `<span class="badge-ok">${iconSvg("check", "ui-icon ui-icon--sm")} In Stock: ${p.stock}</span>`
      : p.stock === 0
        ? `<span class="badge-warn">Listed · 0 in stock</span>`
        : app.inventory.size > 0
          ? `<span class="badge-not-listed">Not in inventory</span>`
          : "";

    const priceCheckBtn = `<button type="button" class="badge-fix-btn badge-fix-btn--icon" data-action="buy-priceCheck" data-id="${row.rowId}" title="Inspect all conditions &amp; printing prices" aria-label="Check prices for ${esc(row.name)}">${iconSvg("dollar", "ui-icon ui-icon--sm")}</button>`;

    const skuLine = p.sku > 0
      ? ""
      : isLoading
        ? `<span class="muted-text" style="font-size:10px">Loading…</span>`
        : `<span class="buy-no-sku" title="No TCGplayer SKU found — will be skipped during inventory upload">No SKU</span>`;

    const marketDisplay = hasPrice
      ? `<div class="price-main">${fmt(market)}</div><div class="price-sub">Mkt</div>`
      : `<div class="price-main muted-text">—</div><div class="price-sub">Mkt</div>`;

    const cashLineNote = row.qty > 1 && (hasPrice || row.cashOverride != null)
      ? ` · ${fmt(roundCents(cashOffer * row.qty))}` : "";
    const creditLineNote = row.qty > 1 && (hasPrice || row.creditOverride != null)
      ? ` · ${fmt(roundCents(creditOffer * row.qty))}` : "";

    const cashDisplay = row.cashOverride != null
      ? `<div class="price-override-wrap">
           <span style="font-size:11px;color:var(--muted)">$</span>
           <input class="price-override-input" type="number" min="0" step="0.01"
                  data-action="buy-cashOverride" data-id="${row.rowId}"
                  value="${row.cashOverride.toFixed(2)}"
                  aria-label="Cash offer override for ${esc(row.name)}" />
           <button class="price-override-clear" data-action="buy-clearCashOverride" data-id="${row.rowId}"
                   title="Clear cash offer override" aria-label="Clear cash override">×</button>
         </div><div class="price-sub">Cash*${cashLineNote}</div>`
      : `<div class="price-main buy-cash-price price-editable" title="Click to override cash offer"
              data-action="buy-startCashOverride" data-id="${row.rowId}">${hasPrice ? fmt(cashOffer) : "—"}<span class="price-edit-hint" aria-hidden="true">${iconSvg("edit", "ui-icon ui-icon--sm")}</span></div><div class="price-sub">Cash${cashLineNote}</div>`;

    const creditDisplay = row.creditOverride != null
      ? `<div class="price-override-wrap">
           <span style="font-size:11px;color:var(--muted)">$</span>
           <input class="price-override-input" type="number" min="0" step="0.01"
                  data-action="buy-creditOverride" data-id="${row.rowId}"
                  value="${row.creditOverride.toFixed(2)}"
                  aria-label="Credit offer override for ${esc(row.name)}" />
           <button class="price-override-clear" data-action="buy-clearCreditOverride" data-id="${row.rowId}"
                   title="Clear credit offer override" aria-label="Clear credit override">×</button>
         </div><div class="price-sub">Cr*${creditLineNote}</div>`
      : `<div class="price-main buy-credit-price price-editable" title="Click to override credit offer"
              data-action="buy-startCreditOverride" data-id="${row.rowId}">${hasPrice ? fmt(creditOffer) : "—"}<span class="price-edit-hint" aria-hidden="true">${iconSvg("edit", "ui-icon ui-icon--sm")}</span></div><div class="price-sub">Cr${creditLineNote}</div>`;

    return `<div class="cart-row buy-row${row.flash ? " flash" : ""}" data-row-id="${row.rowId}">
      <div class="cart-row-top">
        <div class="card-art">${tcgUrl
          ? `<a href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer" tabindex="-1" title="View on TCGplayer">
               <img class="card-img-fallback" data-plid="${rowPlId}" src="${esc(imgSrc)}" alt="" />
             </a>`
          : `<img class="card-img-fallback" data-plid="${rowPlId}" src="${esc(imgSrc)}" alt="" />`}
        </div>
        <div class="card-info">
          <div class="card-name" title="${esc(row.name)}${p.sku > 0 ? ` · SKU ${p.sku}` : ""}">
            ${plBadge}
            <span class="card-name-text">${esc(row.name)}</span>
            <span class="card-meta-inline">${esc(row.set)}${row.num ? ` #${esc(row.num)}` : ""}</span>
          </div>
          <div class="badge-row">${confBadge}${stockBadge}${skuLine}<span class="cart-row-micro-actions">${priceCheckBtn}</span></div>
        </div>
        <div class="cart-remove-col">
          <button class="btn-remove" data-action="buy-remove" data-id="${row.rowId}" title="Remove from buy list" aria-label="Remove ${esc(row.name)} from buy list">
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
      <div class="cart-row-bottom cart-row-bottom--buy">
        <div class="cart-row-controls">
          ${condSel}
          ${foilSel}
          <div class="qty-control">
            <button type="button" data-action="buy-dec" data-id="${row.rowId}" aria-label="Decrease quantity">−</button>
            <button type="button" class="qty-val qty-val--btn" data-action="buy-editQty" data-id="${row.rowId}" title="Click to enter quantity" aria-label="Edit quantity (${row.qty}) for ${esc(row.name)}">${row.qty}</button>
            <button type="button" data-action="buy-inc" data-id="${row.rowId}" aria-label="Increase quantity">+</button>
          </div>
        </div>
        <div class="buy-pricing-inline">
          <div class="price-col price-col--unit">${marketDisplay}</div>
          <div class="price-col price-col--unit${!isCreditMode ? " buy-price--active" : " buy-price--muted"}">${cashDisplay}</div>
          <div class="price-col price-col--total${isCreditMode ? " buy-price--active" : " buy-price--muted"}">${creditDisplay}</div>
        </div>
      </div>
    </div>`;
  }).join("");
}

export function updateBuyTotals() {
  let totalQty = 0, totalMarket = 0, totalCash = 0, totalCredit = 0;
  for (const row of state.buyList) {
    const { market, cashUnit, creditUnit } = getRowBuyPrices(row);
    totalQty    += row.qty;
    totalMarket = roundCents(totalMarket + roundCents(market     * row.qty));
    totalCash   = roundCents(totalCash   + roundCents(cashUnit   * row.qty));
    totalCredit = roundCents(totalCredit + roundCents(creditUnit * row.qty));
  }

  if (el.buyTotalItems)  el.buyTotalItems.textContent  = String(totalQty);
  if (el.buyTotalMarket) el.buyTotalMarket.textContent = fmt(totalMarket);
  if (el.buyTotalCash)   el.buyTotalCash.textContent   = fmt(totalCash);
  if (el.buyTotalCredit) el.buyTotalCredit.textContent = fmt(totalCredit);
  syncActiveModeBadge();
}

/* ── Event delegation (buy list actions) ──────────────────────────── */

function commitBuyQtyInput(inputEl) {
  if (!inputEl || inputEl.dataset.committed === "1") return;
  inputEl.dataset.committed = "1";
  const rowId = Number(inputEl.dataset.id);
  const row   = state.buyList.find(r => r.rowId === rowId);
  if (!row) { renderBuyList(); return; }
  const n = parseInt(inputEl.value, 10);
  if (Number.isNaN(n) || n < 0) {
    renderBuyList();
    return;
  }
  if (n === 0) {
    removeBuyRow(rowId);
    return;
  }
  row.qty = Math.min(999, n);
  invalidateRowPriceCache(rowId);
  persistBuyList();
  renderBuyList();
  updateBuyTotals();
  hooks.rerenderSearchTray?.();
}

function handleBuyListClick(e) {
  const editQtyBtn = e.target.closest("[data-action='buy-editQty']");
  if (editQtyBtn) {
    const rowId = Number(editQtyBtn.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (!row) return;
    const input = document.createElement("input");
    input.type = "number";
    input.className = "qty-inline-input";
    input.min = "0";
    input.max = "999";
    input.step = "1";
    input.dataset.action = "buy-qtyInput";
    input.dataset.id = String(rowId);
    input.value = String(row.qty);
    input.setAttribute("aria-label", `Quantity for ${row.name}`);
    editQtyBtn.replaceWith(input);
    input.focus();
    input.select();
    return;
  }
  const pcBtn = e.target.closest("[data-action='buy-priceCheck']");
  if (pcBtn) {
    const rowId = Number(pcBtn.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) hooks.openPriceCheckModal?.(row);
    return;
  }
  const verifyBtn = e.target.closest("[data-action='buy-verify']");
  if (verifyBtn) {
    const rowId = Number(verifyBtn.dataset.id);
    if (rowId) hooks.openVerifyModal?.(rowId);
    return;
  }
  const removeBtn = e.target.closest("[data-action='buy-remove']");
  if (removeBtn) {
    const rowId = Number(removeBtn.dataset.id);
    if (rowId) removeBuyRow(rowId);
    return;
  }
  const startCash = e.target.closest("[data-action='buy-startCashOverride']");
  if (startCash) {
    const rowId = Number(startCash.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) {
      row.cashOverride = getRowBuyPrices(row).cashUnit;
      persistBuyList();
      renderBuyList();
      const inp = el.buyList.querySelector(`[data-action='buy-cashOverride'][data-id='${rowId}']`);
      if (inp) { inp.focus(); inp.select(); }
    }
    return;
  }
  const clearCash = e.target.closest("[data-action='buy-clearCashOverride']");
  if (clearCash) {
    const rowId = Number(clearCash.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) { row.cashOverride = null; persistBuyList(); renderBuyList(); updateBuyTotals(); }
    return;
  }
  const startCredit = e.target.closest("[data-action='buy-startCreditOverride']");
  if (startCredit) {
    const rowId = Number(startCredit.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) {
      row.creditOverride = getRowBuyPrices(row).creditUnit;
      persistBuyList();
      renderBuyList();
      const inp = el.buyList.querySelector(`[data-action='buy-creditOverride'][data-id='${rowId}']`);
      if (inp) { inp.focus(); inp.select(); }
    }
    return;
  }
  const clearCredit = e.target.closest("[data-action='buy-clearCreditOverride']");
  if (clearCredit) {
    const rowId = Number(clearCredit.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) { row.creditOverride = null; persistBuyList(); renderBuyList(); updateBuyTotals(); }
    return;
  }
  const decBtn = e.target.closest("[data-action='buy-dec']");
  if (decBtn) {
    const rowId = Number(decBtn.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) {
      row.qty = Math.max(0, row.qty - 1);
      if (row.qty === 0) removeBuyRow(rowId);
      else { invalidateRowPriceCache(rowId); persistBuyList(); renderBuyList(); updateBuyTotals(); hooks.rerenderSearchTray?.(); }
    }
    return;
  }
  const incBtn = e.target.closest("[data-action='buy-inc']");
  if (incBtn) {
    const rowId = Number(incBtn.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) {
      row.qty++;
      invalidateRowPriceCache(rowId);
      persistBuyList();
      renderBuyList();
      updateBuyTotals();
      hooks.rerenderSearchTray?.();
    }
    return;
  }
}

function handleBuyListChange(e) {
  const qtyInp = e.target.closest("[data-action='buy-qtyInput']");
  if (qtyInp) {
    commitBuyQtyInput(qtyInp);
    return;
  }
  const cashOvr = e.target.closest("[data-action='buy-cashOverride']");
  if (cashOvr) {
    const row = state.buyList.find(r => r.rowId === Number(cashOvr.dataset.id));
    if (row) {
      const v = parseFloat(cashOvr.value);
      row.cashOverride = (isNaN(v) || v <= 0) ? null : roundCents(v);
      persistBuyList();
      renderBuyList();
      updateBuyTotals();
    }
    return;
  }
  const credOvr = e.target.closest("[data-action='buy-creditOverride']");
  if (credOvr) {
    const row = state.buyList.find(r => r.rowId === Number(credOvr.dataset.id));
    if (row) {
      const v = parseFloat(credOvr.value);
      row.creditOverride = (isNaN(v) || v <= 0) ? null : roundCents(v);
      persistBuyList();
      renderBuyList();
      updateBuyTotals();
    }
    return;
  }
  const condSel = e.target.closest("[data-action='buy-condition']");
  if (condSel) {
    const rowId = Number(condSel.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) {
      row.condition = condSel.value;
      invalidateRowPriceCache(rowId);
      persistBuyList();
      renderBuyList();
      updateBuyTotals();
      hooks.rerenderSearchTray?.();
    }
    return;
  }
  const foilSel = e.target.closest("[data-action='buy-foilType']");
  if (foilSel) {
    const rowId = Number(foilSel.dataset.id);
    const row   = state.buyList.find(r => r.rowId === rowId);
    if (row) {
      row.foilType = foilSel.value;
      invalidateRowPriceCache(rowId);
      persistBuyList();
      renderBuyList();
      updateBuyTotals();
      hooks.rerenderSearchTray?.();
    }
    return;
  }
}

/* ── Buy pipeline modal helpers ───────────────────────────────────── */

function setStepStatus(id, status, msg = null) {
  const stepEl = document.getElementById(id);
  if (!stepEl) return;
  stepEl.classList.remove("running", "done", "error", "skipped");
  if (status && status !== "pending") stepEl.classList.add(status);
  const statusEl = stepEl.querySelector(".step-status");
  if (!statusEl) return;
  statusEl.className = "step-status";
  if (status === "running") {
    statusEl.classList.add("step-status--running");
    statusEl.textContent = "Running…";
  } else if (status === "done") {
    statusEl.classList.add("step-status--done");
    statusEl.textContent = "✓ Done";
  } else if (status === "error") {
    statusEl.classList.add("step-status--error");
    statusEl.textContent = msg || "Error";
  } else if (status === "skipped") {
    statusEl.classList.add("step-status--muted");
    statusEl.textContent = "Skipped";
  } else {
    statusEl.classList.add("step-status--pending");
    statusEl.textContent = "Pending";
  }
}

function openBuyModal() {
  if (!el.buyModal) return;
  cancelBuyAutoClose();
  _buySucceeded = false;
  _lastBuyCsv   = "";
  el.buyModal.classList.add("open");
  el.buyModal.removeAttribute("aria-hidden");
  ["buy-step-1","buy-step-2","buy-step-3","buy-step-4"].forEach(id => setStepStatus(id, "pending"));
  if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Preparing…";
  if (el.buyError)          { el.buyError.textContent = ""; el.buyError.style.display = "none"; }
  if (el.buySkippedWarning) { el.buySkippedWarning.textContent = ""; el.buySkippedWarning.style.display = "none"; }
  if (el.buyCsvPreview)     { el.buyCsvPreview.textContent = "TCGplayer Id,Add to Quantity,TCG Marketplace Price"; el.buyCsvPreview.style.display = "none"; }
  if (el.buyCsvDisclosure)  {
    const sp = el.buyCsvDisclosure.querySelector("span");
    if (sp) sp.textContent = "▶ Audit CSV";
    el.buyCsvDisclosure.setAttribute("aria-expanded", "false");
  }
  if (el.buyCsvRowCount)    el.buyCsvRowCount.textContent = "Preparing…";
  if (el.buyCopyCsvBtn)     el.buyCopyCsvBtn.disabled = true;
  if (el.finishBuyBtn)      { el.finishBuyBtn.disabled = true; el.finishBuyBtn.textContent = "Done"; }
  if (el.closeBuyX)         el.closeBuyX.disabled    = true;
  pushModal(el.buyModal, {
    canClose: () => !_buyPipelineActive,
    onClose:  closeBuyModal,
  });
}

export function closeBuyModal() {
  if (!el.buyModal || _buyPipelineActive) return;
  cancelBuyAutoClose();
  el.buyModal.classList.remove("open");
  el.buyModal.setAttribute("aria-hidden", "true");
  popModal(el.buyModal);
}

function copyBuyCsvToClipboard() {
  if (!_lastBuyCsv) return;
  navigator.clipboard.writeText(_lastBuyCsv).then(() => {
    if (el.buyCopyCsvBtn) {
      el.buyCopyCsvBtn.textContent = "Copied!";
      setTimeout(() => { if (el.buyCopyCsvBtn) el.buyCopyCsvBtn.textContent = "Copy CSV"; }, 1400);
    }
  }).catch(() => {
    if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Clipboard blocked — select CSV text above to copy manually.";
  });
}

function generateBuyId() {
  const now = new Date();
  return `BUY-${now.getFullYear()}${String(now.getMonth()+1).padStart(2,"0")}${String(now.getDate()).padStart(2,"0")}-${String(now.getHours()).padStart(2,"0")}${String(now.getMinutes()).padStart(2,"0")}${String(now.getSeconds()).padStart(2,"0")}`;
}

/* ── Buy pipeline ─────────────────────────────────────────────────── */

async function runBuyPipeline() {
  if (_buyPipelineActive) return;
  if (!state.buyList.length) return;

  const isCredit = state.buyPayoutMethod === "credit";
  if (isCredit && !app.buyCustomer?.id) {
    showToast("Select a customer before completing a Store Credit buy.", { variant: "warn", durationMs: 3600 });
    el.buyCustomerLookupBtn?.focus();
    return;
  }

  const cashRate   = Number(app.settingsCfg?.posBuyCashRate)   || 0.55;
  const creditRate = Number(app.settingsCfg?.posBuyCreditRate) || 0.70;
  let totalQty = 0, totalMarket = 0, totalCash = 0, totalCredit = 0, validSkuRows = 0, skippedCount = 0;
  const unpricedRows = [];
  for (const row of state.buyList) {
    const { p, market, cashUnit, creditUnit } = getRowBuyPrices(row);
    totalQty    += row.qty;
    totalMarket = roundCents(totalMarket + roundCents(market     * row.qty));
    totalCash   = roundCents(totalCash   + roundCents(cashUnit   * row.qty));
    totalCredit = roundCents(totalCredit + roundCents(creditUnit * row.qty));
    if (p.sku > 0 && market > 0) {
      validSkuRows++;
    } else if (p.sku > 0 && market <= 0) {
      unpricedRows.push(row.name || `SKU ${p.sku}`);
      skippedCount++;
    } else {
      skippedCount++;
    }
  }

  const payoutSummary = isCredit
    ? `<strong>Store Credit Offer: ${fmt(totalCredit)}</strong>`
    : `<strong>Cash Offer: ${fmt(totalCash)}</strong>`;
  const creditNote = isCredit && app.buyCustomer?.id
    ? `<div class="sa-summary-row" style="margin-top:8px">Will automatically issue <strong>${fmt(totalCredit)}</strong> store credit to <strong>${esc(app.buyCustomer.name || app.buyCustomer.phone)}</strong>.</div>`
    : "";
  const unpricedNote = unpricedRows.length > 0
    ? `<div class="warning-box" style="margin-top:8px"><strong>${unpricedRows.length} card${unpricedRows.length !== 1 ? "s" : ""} missing Market Price</strong> (${esc(unpricedRows.slice(0, 5).join(", "))}${unpricedRows.length > 5 ? "…" : ""}) will be <strong>skipped</strong> from live TCGplayer upload so they are never listed for $0.01.</div>`
    : "";
  const noSkuCount = skippedCount - unpricedRows.length;
  const skipNote = noSkuCount > 0
    ? `<div class="warning-box" style="margin-top:8px">${noSkuCount} card${noSkuCount !== 1 ? "s" : ""} without TCGplayer SKUs will be skipped during live inventory upload.</div>`
    : "";

  const confirmed = await showConfirmModal(
    `${totalQty} item${totalQty !== 1 ? "s" : ""} · Market ${fmt(totalMarket)}<br>` +
    `${payoutSummary}<br><br>` +
    `This will add <strong>${validSkuRows} SKU${validSkuRows !== 1 ? "s" : ""}</strong> to your live TCGplayer inventory <strong>listed at Market Price</strong> and log the buy to Google Sheets.` +
    creditNote + unpricedNote + skipNote,
    {
      title:        "Confirm Card Buy",
      proceedLabel: isCredit && app.buyCustomer?.id ? "Complete Buy & Issue Credit" : "Complete Buy",
      focusCancel:  false,
    }
  );
  if (!confirmed) return;

  _buyPipelineActive = true;
  openBuyModal();

  // ── Step 1: Build adjustments ──
  setStepStatus("buy-step-1", "running");
  if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Building inventory additions…";

  const adjustments = [];
  const skippedRows = [];

  for (const row of state.buyList) {
    const p      = resolvePrice(row);
    const sku    = p.sku;
    const market = p.marketPrice || 0;
    if (!sku || sku <= 0 || market <= 0) {
      skippedRows.push(row);
      continue;
    }
    adjustments.push({
      sku,
      deltaQty: row.qty,
      price:    Math.max(0.01, roundCents(market)),
      meta: {
        cardName:       row.name,
        rawProductName: row.name,
        number:         row.num        || "",
        condition:      row.condition  || "Near Mint",
        foilType:       row.foilType   || "Normal",
        setName:        row.setName    || "",
        productLine:    row.productLine || "",
        tcgplayerId:    row.tcgplayerId || null,
        img:            row.img        || "",
        setCode:        row.set        || "",
      },
    });
  }

  if (adjustments.length === 0) {
    setStepStatus("buy-step-1", "error", "No priced SKUs found");
    if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Could not complete buy.";
    if (el.buyError) {
      el.buyError.textContent =
        "No cards with valid TCGplayer SKUs and Market Prices were found. Wait for pricing to load or remove unpriced rows, then retry.";
      el.buyError.style.display = "";
    }
    setStepStatus("buy-step-2", "skipped");
    setStepStatus("buy-step-3", "skipped");
    setStepStatus("buy-step-4", "skipped");
    if (el.closeBuyX)  el.closeBuyX.disabled  = false;
    _buyPipelineActive = false;
    return;
  }

  if (skippedRows.length) {
    if (el.buySkippedWarning) {
      el.buySkippedWarning.textContent =
        `⚠ ${skippedRows.length} card${skippedRows.length !== 1 ? "s" : ""} skipped (no TCGplayer SKU): ` +
        skippedRows.map(r => r.name).join(", ");
      el.buySkippedWarning.style.display = "";
    }
  }

  setStepStatus("buy-step-1", "done");

  // ── Steps 2 & 3: Run TCGplayer pipeline ──
  if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Submitting to TCGplayer…";
  let moveToLiveFailed = false;

  try {
    const res = await runStockAdjustmentPipeline(adjustments, (step, status, detail) => {
      if (step === 1 && status === "done" && detail?.csv) {
        _lastBuyCsv = detail.csv;
        if (el.buyCsvPreview) el.buyCsvPreview.textContent = detail.csv;
        if (el.buyCsvRowCount) {
          el.buyCsvRowCount.textContent = `${adjustments.length} SKU row${adjustments.length === 1 ? "" : "s"}`;
        }
      }
      if (step === 2) {
        if (status === "running") {
          setStepStatus("buy-step-2", "running");
          if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Submitting to TCGplayer…";
        } else if (status === "done") {
          setStepStatus("buy-step-2", "done");
        } else if (status === "error") {
          setStepStatus("buy-step-2", "error");
        }
      } else if (step === 3) {
        if (status === "running") {
          setStepStatus("buy-step-3", "running");
          if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Applying to live listings…";
        } else if (status === "done") {
          setStepStatus("buy-step-3", "done");
        } else if (status === "error") {
          setStepStatus("buy-step-3", "error");
        }
      }
    });
    moveToLiveFailed = Boolean(res?.moveToLiveFailed);
    if (!_lastBuyCsv && res?.csv) {
      _lastBuyCsv = res.csv;
      if (el.buyCsvPreview) el.buyCsvPreview.textContent = res.csv;
      if (el.buyCsvRowCount) {
        el.buyCsvRowCount.textContent = `${adjustments.length} SKU row${adjustments.length === 1 ? "" : "s"}`;
      }
    }
    if (moveToLiveFailed) setStepStatus("buy-step-3", "error", "Needs Move to Live");
  } catch (err) {
    if (err.message === "SessionExpired") hooks.markSessionExpired?.();
    setStepStatus("buy-step-2", "error", err.message);
    if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Error during TCGplayer submission.";
    if (el.buyError) { el.buyError.textContent = err.message; el.buyError.style.display = ""; }
    setStepStatus("buy-step-3", "skipped");
    setStepStatus("buy-step-4", "skipped");
    if (el.closeBuyX) el.closeBuyX.disabled = false;
    _buyPipelineActive = false;
    return;
  }

  // Snapshot list & customer, then IMMEDIATELY clear buy list on TCGplayer success
  // so pressing Esc / closing the modal can never double-buy already-uploaded cards.
  const buyCustomerSnapshot = app.buyCustomer ? { ...app.buyCustomer } : null;
  const enrichedItems = state.buyList.map(row => {
    const { p, market, cashUnit, creditUnit } = getRowBuyPrices(row);
    return {
      ...row,
      marketPrice: market,
      cashOffer:   cashUnit,
      creditOffer: creditUnit,
      sku:         p.sku || 0,
    };
  });

  // Apply optimistic inventory update (cards now exist in inventory at market price)
  applyOptimisticStockAdjustment(adjustments);
  _buySucceeded = true;
  doClearBuyList();
  app.buyCustomer = null;
  renderBuyCustomer();
  chrome.storage.session.remove("posBuyList").catch(() => {});

  // ── Step 4: Log to Google Sheets ──
  setStepStatus("buy-step-4", "running");
  if (el.buyPipelineStatus) el.buyPipelineStatus.textContent = "Logging to Google Sheets…";

  const buyId = generateBuyId();
  let hadSheetsWarning = false;

  try {
    const sheetsRes = await appendBuyRecordsToSheetsWithRetry(enrichedItems, {
      buyId,
      cashRate,
      creditRate,
      payoutMethod: state.buyPayoutMethod,
      customerName: buyCustomerSnapshot?.name || buyCustomerSnapshot?.phone || "",
    });
    let creditNote = "";
    if (isCredit && buyCustomerSnapshot?.id && totalCredit > 0) {
      const credRes = await appendCreditEntryWithRetry({
        customerId: buyCustomerSnapshot.id,
        type:       "Issue",
        amount:     totalCredit,
        saleId:     buyId,
        note:       "Card buy trade-in",
      });
      if (credRes?.ok) {
        hooks.invalidateCustomersCaches?.();
        creditNote = ` Issued ${fmt(totalCredit)} credit to ${buyCustomerSnapshot.name || buyCustomerSnapshot.phone}.`;
      } else {
        hadSheetsWarning = true;
        const w = `Store credit issue (${fmt(totalCredit)}) queued for retry.`;
        if (el.buySkippedWarning) {
          const prev = el.buySkippedWarning.textContent;
          el.buySkippedWarning.textContent = prev ? `${prev} · ${w}` : w;
          el.buySkippedWarning.style.display = "";
        }
      }
    }
    if (sheetsRes?.ok) {
      setStepStatus("buy-step-4", "done");
    } else {
      hadSheetsWarning = true;
      setStepStatus("buy-step-4", "error", "Queued for retry");
      const warn = sheetsRes?.noAuth || sheetsRes?.needsReauth
        ? "Google Sheets needs re-authorization — buy record queued for automatic retry."
        : `Sheets logging failed — buy record queued for automatic retry (${sheetsRes?.error || "will retry"}).`;
      if (el.buySkippedWarning) {
        const prev = el.buySkippedWarning.textContent;
        el.buySkippedWarning.textContent = prev ? `${prev} · ${warn}` : warn;
        el.buySkippedWarning.style.display = "";
      }
      if (sheetsRes?.noAuth || sheetsRes?.needsReauth) {
        hooks.markSheetsDisconnected?.("Google Sheets authorization expired — re-authorize to sync queued records.");
      }
    }
    if (creditNote && el.buyPipelineStatus) {
      el.buyPipelineStatus.textContent = `Buy complete! ${adjustments.length} SKU${adjustments.length !== 1 ? "s" : ""} added.${creditNote}`;
    }
  } catch (err) {
    hadSheetsWarning = true;
    setStepStatus("buy-step-4", "error", "Sheets error");
    const warn = `Sheets logging failed: ${err.message}`;
    if (el.buySkippedWarning) {
      const prev = el.buySkippedWarning.textContent;
      el.buySkippedWarning.textContent = prev ? `${prev} · ${warn}` : warn;
      el.buySkippedWarning.style.display = "";
    }
  }

  // Schedule authoritative inventory refresh after TCGplayer commits the staged batch
  if (!window.__POS_TEST_MODE) {
    if (_postBuyInvTimer) clearTimeout(_postBuyInvTimer);
    _postBuyInvTimer = setTimeout(() => {
      _postBuyInvTimer = null;
      hooks.loadInventory?.()?.catch?.(() => {});
    }, 6000);
  }

  // Complete
  const n = adjustments.length;
  if (el.buyPipelineStatus && !el.buyPipelineStatus.textContent.startsWith("Buy complete!")) {
    el.buyPipelineStatus.textContent = moveToLiveFailed
      ? `Staged ${n} SKU${n !== 1 ? "s" : ""} — open TCGplayer Pricing Manager and click Move to Live.`
      : `Buy complete! ${n} SKU${n !== 1 ? "s" : ""} added to inventory.`;
  }
  if (el.buyCopyCsvBtn) el.buyCopyCsvBtn.disabled = !_lastBuyCsv;
  if (el.finishBuyBtn)  { el.finishBuyBtn.disabled = false; el.finishBuyBtn.textContent = "Done"; }
  if (el.closeBuyX)     el.closeBuyX.disabled    = false;
  _buyPipelineActive = false;

  const isCleanSuccess = !window.__POS_TEST_MODE && !moveToLiveFailed && !skippedRows.length && !hadSheetsWarning;
  if (isCleanSuccess) {
    const toastSummary = isCredit
      ? `✓ Buy recorded · ${fmt(totalCredit)} credit · ${n} SKU${n !== 1 ? "s" : ""} added`
      : `✓ Buy recorded · ${fmt(totalCash)} cash · ${n} SKU${n !== 1 ? "s" : ""} added`;
    _buyAutoCloseTimer = setTimeout(() => {
      _buyAutoCloseTimer = null;
      if (!el.buyModal?.classList.contains("open")) return;
      closeBuyModal();
      showToast(toastSummary, {
        variant:     "success",
        durationMs:  4200,
        actionLabel: _lastBuyCsv ? "Copy CSV" : "",
        onAction:    _lastBuyCsv ? copyBuyCsvToClipboard : null,
      });
    }, 1400);
  }
}

function finishBuy() {
  cancelBuyAutoClose();
  if (!_buySucceeded) {
    doClearBuyList();
    app.buyCustomer = null;
    renderBuyCustomer();
    chrome.storage.session.remove("posBuyList").catch(() => {});
  }
  _buySucceeded = false;
  _buyPipelineActive = false;
  closeBuyModal();
}

/* ── Init ──────────────────────────────────────────────────────────── */

export function initBuyListEvents() {
  // Register hooks
  hooks.renderBuyList    = renderBuyList;
  hooks.updateBuyTotals  = updateBuyTotals;
  hooks.addCardToBuyList = addCardToBuyList;
  hooks.toggleBuyMode    = () => (state.isBuyMode ? exitBuyMode() : enterBuyMode());

  // Mode toggle buttons
  el.sellModeBtn?.addEventListener("click", exitBuyMode);
  el.buyModeBtn?.addEventListener("click",  enterBuyMode);

  // Payout toggle & customer picker
  el.buyPayoutCashBtn?.addEventListener("click",   () => setBuyPayout("cash"));
  el.buyPayoutCreditBtn?.addEventListener("click", () => setBuyPayout("credit"));
  el.buyCustomerLookupBtn?.addEventListener("click", () => {
    hooks.openStoreCreditPicker?.(cust => {
      app.buyCustomer = cust;
      renderBuyCustomer();
    });
  });
  el.buyCustomerClearBtn?.addEventListener("click", () => {
    app.buyCustomer = null;
    renderBuyCustomer();
  });

  // Buy list event delegation
  el.buyList?.addEventListener("click",  handleBuyListClick);
  el.buyList?.addEventListener("change", handleBuyListChange);
  el.buyList?.addEventListener("focusout", e => {
    const qtyInp = e.target.closest("[data-action='buy-qtyInput']");
    if (qtyInp) commitBuyQtyInput(qtyInp);
  });
  el.buyList?.addEventListener("keydown", e => {
    const qtyInp = e.target.closest("[data-action='buy-qtyInput']");
    if (qtyInp) {
      if (e.key === "Enter") {
        e.preventDefault();
        commitBuyQtyInput(qtyInp);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        qtyInp.dataset.committed = "1";
        renderBuyList();
      }
      return;
    }
    if (e.key !== "Enter") return;
    const tgt = e.target.closest("[data-action='buy-cashOverride'], [data-action='buy-creditOverride']");
    if (!tgt) return;
    e.preventDefault();
    tgt.dispatchEvent(new Event("change", { bubbles: true }));
    tgt.blur();
  });

  // Footer buttons
  el.completeBuyBtn?.addEventListener("click", runBuyPipeline);
  el.clearBuyBtn?.addEventListener("click", async () => {
    if (!state.buyList.length) return;
    const total = state.buyList.reduce((s, r) => s + r.qty, 0);
    const ok = await showConfirmModal(
      `<span style="white-space:nowrap">Clear all <strong>${total}</strong> item(s) from the buy list?</span><br><small style="color:var(--muted)">This cannot be undone.</small>`,
      { title: "Clear Buy List", proceedLabel: "Clear Buy List", danger: true, focusCancel: true }
    );
    if (ok) doClearBuyList();
  });

  // Hold Buy List parity
  const holdActiveBuyList = ({ silent = false } = {}) => {
    if (!state.buyList.length) return false;
    let itemCount = 0, payoutTotal = 0;
    const isCredit = state.buyPayoutMethod === "credit";
    for (const r of state.buyList) {
      const { cashUnit, creditUnit } = getRowBuyPrices(r);
      itemCount   += r.qty;
      payoutTotal  = roundCents(payoutTotal + roundCents((isCredit ? creditUnit : cashUnit) * r.qty));
    }
    const snapshot = {
      id:           `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      heldAt:       Date.now(),
      itemCount,
      payoutTotal,
      payoutMethod: state.buyPayoutMethod,
      buyCustomer:  app.buyCustomer ? { ...app.buyCustomer } : null,
      preview:      state.buyList[0]?.name || "",
      items:        state.buyList.map(({ _pricingLoading, ...r }) => ({ ...r, flash: false })),
    };
    state.heldBuys = [snapshot, ...(state.heldBuys || [])].slice(0, 8);
    state.buyList = [];
    app.buyCustomer = null;
    persistBuyList();
    persistHeldBuys();
    renderBuyCustomer();
    renderBuyList();
    updateBuyTotals();
    hooks.rerenderSearchTray?.();
    if (!silent) {
      showToast(`Buy list held (${itemCount} item${itemCount === 1 ? "" : "s"} · ${fmt(payoutTotal)})`, {
        variant:    "info",
        durationMs: 2600,
      });
    }
    return true;
  };

  el.holdBuyBtn?.addEventListener("click", () => holdActiveBuyList());
  el.heldBuysBar?.addEventListener("click", e => {
    const delBtn = e.target.closest("[data-hold-buy-del]");
    if (delBtn) {
      const id  = delBtn.dataset.holdBuyDel;
      const idx = state.heldBuys.findIndex(h => h.id === id);
      if (idx === -1) return;
      const removed = state.heldBuys.splice(idx, 1)[0];
      persistHeldBuys();
      renderHeldBuysBar();
      showToast(
        `Discarded held buy list (${removed.itemCount} item${removed.itemCount === 1 ? "" : "s"} · ${fmt(removed.payoutTotal)})`,
        {
          variant:     "warn",
          durationMs:  4500,
          extraClass:  "undo-toast",
          actionLabel: "Undo",
          actionClass: "undo-toast-btn",
          onAction: () => {
            state.heldBuys.splice(Math.min(idx, state.heldBuys.length), 0, removed);
            persistHeldBuys();
            renderHeldBuysBar();
          },
        }
      );
      return;
    }
    const resBtn = e.target.closest("[data-hold-buy-resume]");
    if (!resBtn) return;
    const id  = resBtn.dataset.holdBuyResume;
    const idx = state.heldBuys.findIndex(h => h.id === id);
    if (idx === -1) return;
    const target = state.heldBuys.splice(idx, 1)[0];
    if (state.buyList.length > 0) holdActiveBuyList({ silent: true });
    state.buyList   = (target.items || []).map(r => ({ ...r, rowId: app.nextRowId++, flash: false }));
    app.buyCustomer = target.buyCustomer ? { ...target.buyCustomer } : null;
    if (target.payoutMethod) setBuyPayout(target.payoutMethod);
    persistBuyList();
    persistHeldBuys();
    renderBuyCustomer();
    renderBuyList();
    updateBuyTotals();
    hooks.rerenderSearchTray?.();
    showToast(`Resumed held buy list (${target.itemCount} item${target.itemCount === 1 ? "" : "s"})`, {
      variant:    "info",
      durationMs: 2200,
    });
  });

  // Modal buttons
  el.buyCsvDisclosure?.addEventListener("click", () => {
    cancelBuyAutoClose();
    if (!el.buyCsvPreview) return;
    const open = el.buyCsvPreview.style.display !== "none";
    el.buyCsvPreview.style.display = open ? "none" : "";
    const sp = el.buyCsvDisclosure.querySelector("span");
    if (sp) sp.textContent = open ? "▶ Audit CSV" : "▼ Audit CSV";
    el.buyCsvDisclosure.setAttribute("aria-expanded", String(!open));
  });
  el.buyCopyCsvBtn?.addEventListener("click", () => {
    cancelBuyAutoClose();
    copyBuyCsvToClipboard();
  });
  el.finishBuyBtn?.addEventListener("click", finishBuy);
  el.closeBuyX?.addEventListener("click", () => {
    if (!_buyPipelineActive) closeBuyModal();
  });
  el.buyModal?.addEventListener("click", e => {
    if (e.target === el.buyModal && !_buyPipelineActive) closeBuyModal();
  });

  // Initial render
  syncModeSignifiers(Boolean(state.isBuyMode));
  setBuyPayout(state.buyPayoutMethod || "cash");
  renderBuyList();
  updateBuyTotals();
}
