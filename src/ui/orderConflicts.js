/**
 * orderConflicts.js — Unshipped Online Order Conflict Warning system.
 *
 * Tracks reserved quantities from unshipped TCGplayer online orders synced live
 * from Seller Portal, indexes them by SKU and card identity for O(1) lookups
 * during search, cart rendering, price check, and checkout confirmation, and
 * drives the "Online Orders" modal + header pill.
 */

import { numMatches } from "../api/httpHelpers.js";
import { fetchUnshippedOnlineOrders } from "../api/ordersApi.js";
import {
  app, state, el, hooks,
  setsCompatible, renderConditionBadge, trapFocus, esc,
} from "./posState.js";
import { resolvePrice } from "./pricing.js";

const POLL_INTERVAL_MS    = 5 * 60 * 1000; // 5 minutes
const PULLED_STORAGE_KEY  = "posPulledOrderItems";

let _pollTimer            = null;
let _syncInFlight         = false;
let _modalTrapCleanup     = null;
let _pulledOrderKeys      = new Set();
let _pulledLoaded         = false;

function orderItemPullKey(it) {
  return `${it.orderNumber || ""}|${it.skuId || 0}|${(it.cardName || it.rawProductName || "").toLowerCase()}`;
}

async function ensurePulledKeysLoaded() {
  if (_pulledLoaded) return;
  _pulledLoaded = true;
  try {
    const saved = await chrome.storage.session.get(PULLED_STORAGE_KEY);
    if (Array.isArray(saved?.[PULLED_STORAGE_KEY])) {
      _pulledOrderKeys = new Set(saved[PULLED_STORAGE_KEY]);
    }
  } catch { /* ignore */ }
}

function savePulledKeys() {
  try {
    chrome.storage.session.set({ [PULLED_STORAGE_KEY]: [..._pulledOrderKeys] }).catch(() => {});
  } catch { /* ignore */ }
}

/* ── Index builders & O(1) conflict lookup ───────────────────────────────── */

function buildReservationIndex(items) {
  const bySku     = new Map();
  const byName    = new Map();
  const orderNums = new Set();

  const mergeIntoBucket = (bucket, item) => {
    bucket.qty += item.qty;
    if (item.orderNumber) bucket.orderNumbers.add(item.orderNumber);
    bucket.items.push(item);
  };

  for (const item of items || []) {
    if (!(item.qty > 0)) continue;
    if (item.orderNumber) orderNums.add(item.orderNumber);

    if (item.skuId > 0) {
      const k = String(item.skuId);
      if (!bySku.has(k)) {
        bySku.set(k, { qty: 0, orderNumbers: new Set(), items: [] });
      }
      mergeIntoBucket(bySku.get(k), item);
    }

    const nameKey = (item.cardName || item.rawProductName || "").trim().toLowerCase();
    if (nameKey) {
      if (!byName.has(nameKey)) byName.set(nameKey, []);
      byName.get(nameKey).push(item);
    }
  }

  return {
    items:      items || [],
    bySku,
    byName,
    orderCount: orderNums.size,
    totalUnits: (items || []).reduce((s, i) => s + (i.qty || 0), 0),
  };
}

function setOrderState({ items, orders = [], source, syncedAt, orderCount = null, error = "" }) {
  const idx = buildReservationIndex(items);
  app.unshippedOrders = {
    ...idx,
    orders,
    orderCount: orderCount != null ? Math.max(orderCount, idx.orderCount) : idx.orderCount,
    source,
    syncedAt,
    error,
  };
  updateOrdersHeaderPill();
  hooks.renderCart();
  hooks.rerenderSearchTray?.();
}

/**
 * Checks whether a card (search result, cart row, or price-check row) has any
 * copies reserved by an unshipped online TCGplayer order.
 *
 * Returns null if no conflict, or:
 *   { reservedQty: number, orderNumbers: string[], source: string }
 */
export function getOrderConflict(item, resolvedPrice = null) {
  const store = app.unshippedOrders;
  if (!store || !store.items?.length) return null;

  const sku = Number(
    resolvedPrice?.sku || item?.inventorySkuId || item?.baseSku || item?.skuId || 0
  );

  // 1. Direct numeric SKU match (exact across set, condition, printing)
  if (sku > 0 && store.bySku.has(String(sku))) {
    const hit = store.bySku.get(String(sku));
    return {
      reservedQty:  hit.qty,
      orderNumbers: [...hit.orderNumbers],
      source:       store.source,
    };
  }

  // 2. Fallback card-identity match (essential for Pull Sheet CSVs lacking SKU IDs)
  const nameKey = String(item?.name || item?.cardName || "").trim().toLowerCase();
  if (!nameKey) return null;
  const candidates = store.byName.get(nameKey);
  if (!candidates?.length) return null;

  const itemNum  = String(item?.num || item?.number || "").trim();
  const itemCond = String(item?.condition || "").trim().toLowerCase();
  const itemFoil = String(item?.foilType  || "").trim().toLowerCase();
  const itemPl   = String(item?.productLine || "").trim().toLowerCase();

  let reservedQty = 0;
  const orderNums = new Set();

  for (const res of candidates) {
    if (itemPl && res.productLine && res.productLine.toLowerCase() !== itemPl) continue;
    if (itemNum && res.number && !numMatches(res.number, itemNum)) continue;
    if (itemCond && res.condition && res.condition.toLowerCase() !== itemCond) continue;
    if (itemFoil && res.foilType && res.foilType.toLowerCase() !== itemFoil) continue;
    if (!setsCompatible(item, res)) continue;

    reservedQty += res.qty;
    if (res.orderNumber) orderNums.add(res.orderNumber);
  }

  if (reservedQty <= 0) return null;
  return {
    reservedQty,
    orderNumbers: [...orderNums],
    source:       store.source,
  };
}

/**
 * Returns all cart items currently overlapping an unshipped online order.
 * Used by header pill alert state and checkout confirmation warning.
 */
export function getCartOrderConflicts() {
  const out = [];
  for (const row of state.cart) {
    const p = resolvePrice(row);
    const conflict = getOrderConflict(row, p);
    if (conflict) {
      out.push({ row, pricing: p, conflict });
    }
  }
  return out;
}

/**
 * Renders a compact conflict badge HTML string for search cards or cart rows.
 */
export function renderConflictBadge(conflict, stock = null, cartQty = 0) {
  if (!conflict) return "";
  const ordersLabel = conflict.orderNumbers.length
    ? conflict.orderNumbers.slice(0, 3).map(n => `#${n}`).join(", ") +
      (conflict.orderNumbers.length > 3 ? ` +${conflict.orderNumbers.length - 3}` : "")
    : "Online Order";
  const overbooked = stock != null && (cartQty + conflict.reservedQty > stock);
  const title =
    `${conflict.reservedQty} cop${conflict.reservedQty === 1 ? "y" : "ies"} reserved for unshipped online order(s): ` +
    `${conflict.orderNumbers.join(", ") || "Online Order"}` +
    (overbooked ? ` — exceeds current stock (${stock})!` : "");
  return `<span class="badge-order-conflict${overbooked ? " badge-order-conflict--severe" : ""}" title="${esc(title)}">` +
    `⚠ ${conflict.reservedQty} online (${esc(ordersLabel)})</span>`;
}

/* ── Header pill & modal UI ──────────────────────────────────────────────── */

export function updateOrdersHeaderPill() {
  const pill = el.ordersPill;
  const text = el.ordersPillText;
  if (!pill || !text) return;

  const store     = app.unshippedOrders;
  const conflicts = getCartOrderConflicts();

  pill.classList.remove("pill-warn", "pill-danger", "pill-active");

  if (conflicts.length > 0) {
    pill.classList.add("pill-danger");
    text.textContent = `Orders (${conflicts.length} conflict${conflicts.length === 1 ? "" : "s"}!)`;
  } else if (store?.orderCount > 0 || store?.totalUnits > 0) {
    pill.classList.add("pill-warn");
    text.textContent = `Orders (${store.orderCount} Ready)`;
  } else {
    text.textContent = "Online Orders";
  }

  try {
    chrome.runtime?.sendMessage?.({
      type:  "SET_UNSHIPPED_BADGE",
      count: Number(store?.orderCount) || 0,
    })?.catch?.(() => {});
  } catch { /* ignore */ }
}

function renderOrdersModalBody() {
  const store  = app.unshippedOrders;
  const status = el.ordersModalStatus;
  const body   = el.ordersModalList;
  if (!status || !body) return;

  const timeStr = store?.syncedAt
    ? new Date(store.syncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : "";

  if (store?.source === "live") {
    status.textContent =
      `Live sync (${timeStr}): ${store.orderCount} unshipped order${store.orderCount === 1 ? "" : "s"}, ` +
      `${store.totalUnits} reserved card${store.totalUnits === 1 ? "" : "s"}.`;
  } else if (store?.error) {
    status.textContent = `Live order sync unavailable (${store.error}).`;
  } else {
    status.textContent = "No unshipped online orders loaded yet. Click Refresh Live Orders.";
  }

  if (!store?.items?.length) {
    if (store?.orders?.length) {
      body.innerHTML = `
        <div style="font-size:12px;color:var(--muted);margin-bottom:8px">
          Found <strong>${store.orders.length}</strong> Ready-to-Ship order${store.orders.length === 1 ? "" : "s"}.
        </div>
        <table class="pc-table">
          <thead>
            <tr>
              <th>Order #</th>
              <th>Buyer</th>
              <th>Date</th>
              <th>Status</th>
              <th style="text-align:right">Total</th>
            </tr>
          </thead>
          <tbody>
            ${store.orders.map(o => `
              <tr>
                <td><a class="pc-ext-link" href="https://sellerportal.tcgplayer.com/orders/${esc(encodeURIComponent(o.orderNumber))}" target="_blank" rel="noopener noreferrer">${esc(o.orderNumber)} ↗</a></td>
                <td>${esc(o.buyerName || "—")}</td>
                <td style="color:var(--muted)">${esc(o.orderDate || "—")}</td>
                <td><span class="badge-order-conflict">${esc(o.status)}</span></td>
                <td style="text-align:right;font-variant-numeric:tabular-nums">$${(Number(o.totalAmt) || 0).toFixed(2)}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>`;
      return;
    }
    body.innerHTML = `<div class="history-empty">No unshipped online order items active.</div>`;
    return;
  }

  if (el.ordersPulledCount) {
    const totalCount  = store?.items?.length || 0;
    const pulledCount = (store?.items || []).filter(it => _pulledOrderKeys.has(orderItemPullKey(it))).length;
    el.ordersPulledCount.textContent = totalCount > 0 ? `Pulled: ${pulledCount} / ${totalCount}` : "";
  }

  const sortMode = el.ordersSortSelect?.value || "order";
  const sortedItems = sortMode === "pullsheet"
    ? [...store.items].sort((a, b) => {
        const invA = a.skuId ? app.inventory.get(String(a.skuId)) : null;
        const invB = b.skuId ? app.inventory.get(String(b.skuId)) : null;
        const plA = (invA?.productLine || a.productLine || "").toLowerCase();
        const plB = (invB?.productLine || b.productLine || "").toLowerCase();
        if (plA !== plB) return plA.localeCompare(plB);
        const setA = (invA?.setName || a.setName || "").toLowerCase();
        const setB = (invB?.setName || b.setName || "").toLowerCase();
        if (setA !== setB) return setA.localeCompare(setB);
        const numA = invA?.number || a.number || "";
        const numB = invB?.number || b.number || "";
        const numCmp = numA.localeCompare(numB, undefined, { numeric: true });
        if (numCmp !== 0) return numCmp;
        return (invA?.cardName || a.cardName || "").localeCompare(invB?.cardName || b.cardName || "");
      })
    : store.items;

  body.innerHTML = `
    <table class="pc-table">
      <thead>
        <tr>
          <th style="width:28px">Pull</th>
          <th>Card</th>
          <th>Set / #</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Qty</th>
          <th>Order</th>
        </tr>
      </thead>
      <tbody>
        ${sortedItems.map(it => {
          const invMatch = it.skuId ? app.inventory.get(String(it.skuId)) : null;
          const displayName = invMatch?.cardName || it.cardName || it.rawProductName;
          const displaySet  = invMatch?.setName  || it.setName  || "—";
          const displayNum  = invMatch?.number   || it.number   || "";
          const pullKey     = orderItemPullKey(it);
          const isPulled    = _pulledOrderKeys.has(pullKey);
          const orderCell   = it.orderNumber
            ? `<a class="pc-ext-link" href="https://sellerportal.tcgplayer.com/orders/${esc(encodeURIComponent(it.orderNumber))}" target="_blank" rel="noopener noreferrer">${esc(it.orderNumber)} ↗</a>`
            : "—";
          return `
          <tr class="${isPulled ? "orders-row--pulled" : ""}">
            <td><input type="checkbox" class="orders-pull-chk" data-pull-key="${esc(pullKey)}" ${isPulled ? "checked" : ""} aria-label="Mark ${esc(displayName)} pulled" /></td>
            <td><strong>${esc(displayName)}</strong>${it.skuId ? `<div style="font-size:10px;color:var(--muted)">SKU ${it.skuId}</div>` : ""}</td>
            <td style="color:var(--muted)">${esc(displaySet)}${displayNum ? ` #${esc(displayNum)}` : ""}</td>
            <td>${renderConditionBadge(it.condition)} <span style="font-size:11px;color:var(--muted)">${esc(it.foilType || "Normal")}</span></td>
            <td style="text-align:right;font-weight:700;color:var(--amber)">${it.qty}</td>
            <td style="font-family:monospace;font-size:11px">${orderCell}</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>`;
}

export async function openOrdersModal() {
  if (!el.ordersModal) return;
  await ensurePulledKeysLoaded();
  renderOrdersModalBody();
  el.ordersModal.classList.add("open");
  _modalTrapCleanup = trapFocus(el.ordersModal);
}

export function closeOrdersModal() {
  if (!el.ordersModal) return;
  el.ordersModal.classList.remove("open");
  if (_modalTrapCleanup) { _modalTrapCleanup(); _modalTrapCleanup = null; }
}

/* ── Live sync & polling ─────────────────────────────────────────────────── */

export async function refreshUnshippedOrders() {
  if (_syncInFlight || !app.sessionOk) return;
  _syncInFlight = true;
  if (el.ordersRefreshBtn) {
    el.ordersRefreshBtn.disabled = true;
    el.ordersRefreshBtn.textContent = "Checking…";
  }

  try {
    let sellerKey = (app.settingsCfg?.posSellerKey || "").trim();
    if (!sellerKey) {
      try {
        const resp = await chrome.runtime.sendMessage({ type: "GET_TCGP_SELLER_KEY" });
        if (resp?.sellerKey) {
          sellerKey = resp.sellerKey.trim();
          app.settingsCfg.posSellerKey = sellerKey;
        }
      } catch { /* background may not respond in test mode */ }
    }

    const res = await fetchUnshippedOnlineOrders(sellerKey);
    if (res.ok) {
      setOrderState({
        items:      res.items,
        orders:     res.orders || [],
        orderCount: res.orderCount,
        source:     "live",
        syncedAt:   Date.now(),
        error:      "",
      });
    } else {
      setOrderState({
        items:    [],
        orders:   [],
        source:   "none",
        syncedAt: Date.now(),
        error:    res.reason || "Endpoint not available",
      });
    }
  } finally {
    _syncInFlight = false;
    if (el.ordersRefreshBtn) {
      el.ordersRefreshBtn.disabled = false;
      el.ordersRefreshBtn.textContent = "Refresh Live Orders";
    }
    if (el.ordersModal?.classList.contains("open")) {
      renderOrdersModalBody();
    }
  }
}

export function startOrdersPolling() {
  if (_pollTimer) clearInterval(_pollTimer);
  _pollTimer = setInterval(() => {
    if (document.visibilityState === "visible" && app.sessionOk && !window.__POS_TEST_MODE) {
      refreshUnshippedOrders().catch(() => {});
    }
  }, POLL_INTERVAL_MS);
}

export function initOrderConflictsUI() {
  app.unshippedOrders = buildReservationIndex([]);
  app.unshippedOrders.orders   = [];
  app.unshippedOrders.source   = "none";
  app.unshippedOrders.syncedAt = 0;
  app.unshippedOrders.error    = "";

  el.ordersPill?.addEventListener("click", openOrdersModal);
  el.closeOrdersBtn?.addEventListener("click", closeOrdersModal);
  el.ordersModal?.addEventListener("click", e => {
    if (e.target === el.ordersModal) closeOrdersModal();
  });

  el.ordersRefreshBtn?.addEventListener("click", () => {
    refreshUnshippedOrders();
  });

  el.ordersSortSelect?.addEventListener("change", renderOrdersModalBody);

  el.ordersResetChecksBtn?.addEventListener("click", () => {
    _pulledOrderKeys.clear();
    savePulledKeys();
    renderOrdersModalBody();
  });

  el.ordersModalList?.addEventListener("change", e => {
    const chk = e.target?.closest(".orders-pull-chk");
    if (!chk) return;
    const key = chk.dataset.pullKey;
    if (!key) return;
    if (chk.checked) _pulledOrderKeys.add(key);
    else _pulledOrderKeys.delete(key);
    savePulledKeys();
    renderOrdersModalBody();
  });
}
