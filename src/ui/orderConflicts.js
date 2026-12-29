/**
 * orderConflicts.js — Unshipped Online Order Conflict Warning system.
 *
 * Tracks reserved quantities from unshipped TCGplayer online orders synced live
 * from Seller Portal, indexes them by SKU and card identity for O(1) lookups
 * during search, cart rendering, price check, and checkout confirmation, and
 * drives the "Online Orders" modal + header pill.
 */

import { numMatches, productImageUrl, placeholderSvgDataUri } from "../api/httpHelpers.js";
import { fetchUnshippedOnlineOrders, fetchOrderLineItemsAll } from "../api/ordersApi.js";
import { fetchMpProductColorInfo, fetchProductSetInfo } from "../api/qlApi.js";
import {
  MTG_COLOR_BUCKETS, loadMtgMetaCache, getMtgMeta, classifyMtgColor,
  recordTcgProductColors, syncMtgMetadataForEntries,
} from "../api/mtgMetaCache.js";
import {
  app, state, el, hooks,
  setsCompatible, renderConditionBadge, fmt, esc,
  getRowProductLineId, buildTcgUrl,
} from "./posState.js";
import { resolvePrice } from "./pricing.js";

const POLL_INTERVAL_MS        = 5 * 60 * 1000; // 5 minutes
const ORDERS_STALE_CATCHUP_MS = 2 * 60 * 1000; // 2 minutes
const PULLED_STORE_KEY        = "posPulledOrderItems";
const COLLAPSED_STORE_KEY     = "posCollapsedOrders";

const COLOR_SORT_RANK = new Map(MTG_COLOR_BUCKETS.map((b, i) => [b.key, i]));
const COLOR_BUCKET_BY_KEY = new Map(MTG_COLOR_BUCKETS.map(b => [b.key, b]));

let _pollTimer            = null;
let _visibilityBound      = false;
let _syncInFlight         = false;
let _hydrateController    = null;   // AbortController for the in-progress line-item hydration
let _hydratedCount        = 0;      // orders whose line items have been fetched so far
let _hydratedTotal        = 0;      // total orders to hydrate in the current cycle
const _extraColorByPid    = new Map();

function loadPulledSet() {
  try {
    const raw = sessionStorage.getItem(PULLED_STORE_KEY);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch { return new Set(); }
}
const _pulledKeys = loadPulledSet();
function savePulledSet() {
  try { sessionStorage.setItem(PULLED_STORE_KEY, JSON.stringify([..._pulledKeys])); } catch { /* ignore */ }
}
function itemPullKey(it) {
  return `${it.orderNumber || ""}|${it.skuId || it.productId || it.cardName || ""}|${it.condition || ""}|${it.foilType || ""}`;
}

function loadCollapsedSet() {
  try {
    const raw = sessionStorage.getItem(COLLAPSED_STORE_KEY);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch { return new Set(); }
}
const _collapsedOrders = loadCollapsedSet();
function saveCollapsedSet() {
  try { sessionStorage.setItem(COLLAPSED_STORE_KEY, JSON.stringify([..._collapsedOrders])); } catch { /* ignore */ }
}

function getFilteredOrderItems() {
  const store = app.unshippedOrders;
  const items = store?.items || [];
  const q = (el.ordersSearch?.value || "").trim().toLowerCase();
  if (!q) return items;
  return items.filter(it => {
    const hay = `${it.cardName || ""} ${it.rawProductName || ""} ${it.setName || ""} ${it.setCode || ""} ${it.number || ""} ${it.orderNumber || ""} ${it.buyerName || ""} ${it.skuId || ""}`.toLowerCase();
    return hay.includes(q);
  });
}

function formatOrderProgressText(pulledCount, itemCount, totalQty) {
  const cardLabel = `${totalQty} card${totalQty === 1 ? "" : "s"}`;
  return itemCount > 0 && pulledCount === itemCount
    ? `✓ Pulled · ${cardLabel}`
    : `${pulledCount}/${itemCount} pulled · ${cardLabel}`;
}

function syncCollapseAllButton(visibleOrderNums = null) {
  if (!el.ordersCollapseAllBtn) return;
  const isGrouped = (el.ordersSortSelect?.value || "order") === "order";
  const orderNums = visibleOrderNums ?? [
    ...new Set(getFilteredOrderItems().map(it => it.orderNumber || "Online")),
  ];
  if (!isGrouped || !orderNums.length) {
    el.ordersCollapseAllBtn.hidden = true;
    return;
  }
  const allCollapsed = orderNums.every(n => _collapsedOrders.has(n));
  el.ordersCollapseAllBtn.hidden = false;
  el.ordersCollapseAllBtn.textContent = allCollapsed ? "Expand All" : "Collapse All";
}

function syncPulledToolbarCounts(filteredItems = null) {
  const items = filteredItems ?? getFilteredOrderItems();
  const pulledN = items.filter(it => _pulledKeys.has(itemPullKey(it))).length;
  if (el.ordersPulledCount) {
    el.ordersPulledCount.textContent = items.length ? `${pulledN} / ${items.length} pulled` : "";
  }
  if (el.ordersResetPulledBtn) {
    el.ordersResetPulledBtn.hidden = _pulledKeys.size === 0;
  }
  if (el.ordersPrintBtn) {
    el.ordersPrintBtn.disabled = items.length === 0 || pulledN >= items.length;
  }
}

function syncOrderGroupHeader(tbody) {
  if (!tbody) return;
  const orderNum = tbody.dataset?.orderGroup || "";
  const itemChks = [...(tbody.querySelectorAll?.("[data-order-pull-key]") || [])];
  const itemCount = itemChks.length;
  const pulledCount = itemChks.filter(c => c.checked).length;
  const allPulled = itemCount > 0 && pulledCount === itemCount;
  const somePulled = pulledCount > 0 && pulledCount < itemCount;

  const hdrChk = tbody.querySelector?.("[data-order-pull-all]");
  if (hdrChk) {
    hdrChk.checked = allPulled;
    hdrChk.indeterminate = somePulled;
  }
  const hdrRow = tbody.querySelector?.(".orders-modal-order-hdr");
  hdrRow?.classList?.toggle("orders-modal-order-hdr--pulled", allPulled);

  const progEl = tbody.querySelector?.("[data-order-progress]");
  if (progEl) {
    const totalQty = Number(progEl.dataset?.totalQty)
      || (app.unshippedOrders?.items || [])
        .filter(it => (it.orderNumber || "Online") === orderNum)
        .reduce((s, it) => s + (Number(it.qty) || 0), 0);
    progEl.textContent = formatOrderProgressText(pulledCount, itemCount, totalQty);
    progEl.classList?.toggle("orders-hdr-progress--done", allPulled);
  }
}

/**
 * Marks or unmarks every item belonging to `orderNumber` as pulled and persists to sessionStorage.
 * Returns the updated count of matching items.
 */
export function toggleOrderPulled(orderNumber, pulled, items = app.unshippedOrders?.items || []) {
  const target = String(orderNumber || "Online");
  const matches = (items || []).filter(it => (it.orderNumber || "Online") === target);
  for (const it of matches) {
    const key = itemPullKey(it);
    if (pulled) _pulledKeys.add(key);
    else _pulledKeys.delete(key);
  }
  savePulledSet();
  if (el.ordersModalList) renderOrdersModalBody();
  else syncPulledToolbarCounts();
  return matches.length;
}

/**
 * Toggles collapsed state for a single order group and persists to sessionStorage.
 * Returns the new collapsed boolean.
 */
export function toggleOrderCollapsed(orderNumber) {
  const key = String(orderNumber || "Online");
  const nextCollapsed = !_collapsedOrders.has(key);
  if (nextCollapsed) _collapsedOrders.add(key);
  else _collapsedOrders.delete(key);
  saveCollapsedSet();
  if (el.ordersModalList) renderOrdersModalBody();
  else syncCollapseAllButton();
  return nextCollapsed;
}

/**
 * Collapses or expands every currently visible order group and persists to sessionStorage.
 */
export function setAllOrdersCollapsed(collapsed, orderNumbers = null) {
  const nums = orderNumbers ?? [
    ...new Set(getFilteredOrderItems().map(it => it.orderNumber || "Online")),
  ];
  for (const num of nums) {
    if (collapsed) _collapsedOrders.add(num);
    else _collapsedOrders.delete(num);
  }
  saveCollapsedSet();
  if (el.ordersModalList) renderOrdersModalBody();
  else syncCollapseAllButton(nums);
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
 * Incrementally merge newly-fetched line items into the live order state without
 * a full rebuild.  Called by startHydration as each order resolves.
 */
function mergeOrderItems(newItems) {
  if (!newItems.length) return;
  const store = app.unshippedOrders;
  for (const item of newItems) {
    if (!(item.qty > 0)) continue;
    store.items.push(item);
    store.totalUnits += item.qty;
    if (item.skuId > 0) {
      const k = String(item.skuId);
      if (!store.bySku.has(k)) store.bySku.set(k, { qty: 0, orderNumbers: new Set(), items: [] });
      const bucket = store.bySku.get(k);
      bucket.qty += item.qty;
      if (item.orderNumber) bucket.orderNumbers.add(item.orderNumber);
      bucket.items.push(item);
    }
    const nameKey = (item.cardName || item.rawProductName || "").trim().toLowerCase();
    if (nameKey) {
      if (!store.byName.has(nameKey)) store.byName.set(nameKey, []);
      store.byName.get(nameKey).push(item);
    }
  }
}

/**
 * Start a background task that fetches line items for every order in `orders`,
 * updating the reservation index incrementally as each one resolves.
 * Any previously running hydration is cancelled first.
 */
function startHydration(orders, { initialDone = 0, total = orders.length } = {}) {
  if (_hydrateController) _hydrateController.abort();
  _hydrateController = null;
  _hydratedCount     = initialDone;
  _hydratedTotal     = total;

  if (!orders.length) {
    if (el.ordersModal?.classList.contains("active")) {
      _updateHydrationStatusBar();
    }
    return;
  }

  _hydrateController = new AbortController();
  const { signal } = _hydrateController;

  fetchOrderLineItemsAll(orders, {
    signal,
    onItemsFetched: (items, done, _total) => {
      if (signal.aborted) return;
      _hydratedCount = initialDone + done;
      mergeOrderItems(items);
      updateOrdersHeaderPill();
      hooks.renderCart();
      hooks.rerenderSearchTray?.();
      // Refresh the modal status bar if it is currently open.
      if (el.ordersModal?.classList.contains("active")) {
        _updateHydrationStatusBar();
        // Full table re-render only on completion (re-rendering 45× is wasteful).
        if (_hydratedCount === _hydratedTotal) {
          renderOrdersModalBody();
          hydrateOrderItemColors(app.unshippedOrders.items).catch(() => {});
          hydrateOrderItemSetCodes(app.unshippedOrders.items).catch(() => {});
        }
      }
    },
  }).catch(() => {});
}

/** Write the loading-progress line into the modal status bar. */
function _updateHydrationStatusBar() {
  const status = el.ordersModalStatus;
  if (!status) return;
  const store   = app.unshippedOrders;
  const timeStr = store?.syncedAt
    ? new Date(store.syncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : "";
  if (_hydratedCount < _hydratedTotal) {
    status.textContent =
      `Live sync (${timeStr}): ${store.orderCount} order${store.orderCount === 1 ? "" : "s"} — ` +
      `loading details ${_hydratedCount}\u202f/\u202f${_hydratedTotal}\u2026`;
  } else {
    const u = store.totalUnits;
    status.textContent =
      `Live sync (${timeStr}): ${store.orderCount} unshipped order${store.orderCount === 1 ? "" : "s"}, ` +
      `${u} reserved card${u === 1 ? "" : "s"}.`;
  }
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
  return `<button type="button" class="badge-order-conflict${overbooked ? " badge-order-conflict--severe" : ""}" data-order-conflict-query="${esc(conflict.orderNumbers[0] || "")}" title="${esc(title)} (click to view in Online Orders)">` +
    `⚠ ${conflict.reservedQty} online (${esc(ordersLabel)})</button>`;
}

/* ── Header pill & modal UI ──────────────────────────────────────────────── */

export function updateOrdersHeaderPill() {
  const pill  = el.ordersPill;
  const text  = el.ordersPillText;
  const badge = el.ordersPillBadge;
  if (!pill || !text) return;

  const store     = app.unshippedOrders;
  const conflicts = getCartOrderConflicts();

  pill.classList.remove("pill-warn", "pill-danger", "pill-active");
  pill.title = "View unshipped online orders (Alt+O)";
  text.textContent = "Orders";

  if (badge) {
    badge.classList.remove("nav-badge--warn", "nav-badge--danger");
    badge.style.display = "";
    if (conflicts.length > 0) {
      pill.classList.add("pill-danger");
      pill.title = `${conflicts.length} active cart conflict${conflicts.length === 1 ? "" : "s"} with unshipped online orders`;
      badge.textContent = `${conflicts.length}!`;
      badge.classList.add("nav-badge--danger");
      badge.hidden = false;
    } else if (store?.error) {
      pill.classList.add("pill-warn");
      pill.title = `Order sync error: ${store.error}`;
      badge.textContent = store.orderCount > 0 ? String(store.orderCount) : "!";
      badge.classList.add("nav-badge--warn");
      badge.hidden = false;
    } else if (store?.orderCount > 0) {
      badge.textContent = String(store.orderCount);
      badge.classList.add("nav-badge--warn");
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  try {
    chrome.runtime?.sendMessage?.({
      type:  "SET_UNSHIPPED_BADGE",
      count: Number(store?.orderCount) || 0,
    })?.catch?.(() => {});
  } catch { /* ignore */ }
}

/**
 * Extracts a collector number embedded in a TCGplayer raw product name.
 * Handles: "Plains (251)", "Pikachu (025/198)", "Erika - 027/298"
 */
function extractOrderItemNumber(name) {
  if (!name) return "";
  // Trailing parenthesised pure-digit number: (251) or (025/198)
  const mp = name.match(/\((\d[\d/]*)\)\s*$/);
  if (mp) return mp[1];
  // Trailing " - 027/298" or " - #6" (single digit, [\d/]* not +)
  const md = name.match(/ - #?(\d[\d/]*)\s*$/);
  if (md) return md[1];
  // Trailing " - #EB03-041" style alphanumeric collector ID (# required to avoid false matches)
  const mda = name.match(/ - #([A-Za-z]\w*[-/]\w+)\s*$/);
  if (mda) return mda[1];
  return "";
}

/**
 * Resolves the display set-code + card number for an order line item.
 * Prefers the matched inventory entry, falls back to the app set-code maps
 * (populated at inventory load time) keyed by the parsed set name.
 */
function resolveOrderSetDisplay(it, invMatch) {
  const num = invMatch?.number || it.number
    || extractOrderItemNumber(it.rawProductName)
    || extractOrderItemNumber(it.cardName) || "";
  return num || "—";
}

/**
 * Resolves the set code (e.g. "LCI", "MH3") for an order line item.
 *
 * Priority:
 *  1. _setCode / _tcgSetCode already resolved on the inventory entry
 *  2. Each of setCodeByName and catalogSetCodeByName tried against a cascade of
 *     normalised variants of the set name (both invMatch.setName and it.setName).
 *
 * Normalisations applied to each raw set name:
 *  "Universes Beyond: X"  → "X"
 *  "Commander: X"         → "X Commander"  (Scryfall format for Commander precon sets)
 *  "Promo Pack: X"        → "X Promos"
 *  "X Reprints" / "X Kit" → "X"            (e.g. "The List Reprints" → "The List")
 *  "X"                    → "Magic X"      (e.g. "Origins" → "Magic Origins")
 */
// TCGplayer set names that differ from Scryfall's canonical name in ways that
// cannot be derived by rule (e.g. numeric ordinal vs. written ordinal).
const _TCG_SET_ALIASES = {
  "10th edition": "tenth edition",
  "media promos": "media and collaboration promos",
};

function resolveOrderSetCode(it, invMatch) {
  // Fastest path: set by hydrateOrderItemSetCodes after the API call.
  if (it.setCode) return it.setCode.toUpperCase();
  const code = invMatch?._setCode || invMatch?._tcgSetCode || "";
  if (code) return code.toUpperCase();

  function candidates(raw) {
    if (!raw) return [];
    const lc = raw.toLowerCase().trim();
    const list = [lc];
    // Known TCGplayer → Scryfall renames
    if (_TCG_SET_ALIASES[lc]) list.push(_TCG_SET_ALIASES[lc]);
    // "Universes Beyond: X" → "X"
    const ubs = lc.replace(/^universes beyond:\s*/, "");
    if (ubs !== lc) list.push(ubs);
    // "Commander: X" → "X Commander"
    const cmdStripped = lc.replace(/^commander:\s*/, "");
    if (cmdStripped !== lc) list.push(cmdStripped + " commander");
    // "Promo Pack: X" → "X Promos"
    const ppStripped = lc.replace(/^promo pack:\s*/, "");
    if (ppStripped !== lc) list.push(ppStripped + " promos");
    // Strip trailing " Reprints" / " Kit"
    const trailStripped = lc.replace(/\s+(?:reprints?|kit)$/i, "");
    if (trailStripped !== lc) list.push(trailStripped);
    // Strip colons (e.g. "EB03: Extra Booster…" → "eb03 extra booster…" in catalogSetCodeByName)
    const noColon = lc.replace(/:\s*/g, " ").replace(/\s+/g, " ").trim();
    if (noColon !== lc) list.push(noColon);
    // "X" → "Magic X"
    list.push("magic " + lc);
    return list;
  }

  for (const rawName of [invMatch?.setName, it.setName]) {
    for (const c of candidates(rawName)) {
      const v = app.setCodeByName.get(c) || app.catalogSetCodeByName.get(c) || "";
      if (v) return v.toUpperCase();
    }
  }
  return "";
}

/** Resolves display unit price for an unshipped order line item. */
export function resolveOrderItemPrice(it, invMatch = null) {
  const unit = Number(it?.unitPrice);
  if (unit > 0) return unit;
  return Number(invMatch?.price) || 0;
}

/** Resolves normalized color `{ key, label }` for an unshipped order line item. */
export function resolveOrderItemColor(it, invMatch = null, extraColorByPid = _extraColorByPid) {
  const pl          = String(invMatch?.productLine || it?.productLine || "").trim().toLowerCase();
  const pid         = Math.round(Number(it?.productId || invMatch?.tcgplayerId)) || 0;
  const displayName = invMatch?.cardName || it?.cardName || it?.rawProductName || "";

  if (pl.startsWith("magic")) {
    const meta = getMtgMeta({
      tcgplayerId:    pid,
      cardName:       displayName,
      rawProductName: it?.rawProductName || "",
    });
    if (meta) {
      const key    = classifyMtgColor(meta);
      const bucket = COLOR_BUCKET_BY_KEY.get(key);
      if (bucket) {
        // Scryfall stores all lands with an empty colors array, so they look
        // "colorless" in v3-format cache entries.  When Scryfall says colorless,
        // allow a TCGplayer override (which knows "Land" vs "Colorless") to take
        // precedence before we commit to returning colorless.
        if (key === "colorless" && pid > 0 && extraColorByPid?.has(pid)) {
          const extra = extraColorByPid.get(pid);
          if (extra) return extra;
        }
        return { key: bucket.key, label: bucket.label };
      }
    }
  }

  if (pid > 0 && extraColorByPid?.has(pid)) {
    const extra = extraColorByPid.get(pid);
    if (extra) return extra;
  }

  return { key: "unclassified", label: "—" };
}

/** Sorts unshipped order items by `order` (default: By Order → Color → Card), `color`, `price_color`, or `pullsheet`. */
export function sortOrderItems(items, {
  sortMode        = "order",
  inventory       = app.inventory,
  extraColorByPid = _extraColorByPid,
} = {}) {
  const list = Array.isArray(items) ? items : [];
  const invGet = sku => (sku && inventory?.get ? inventory.get(String(sku)) : null);

  const compareByColorThenCard = (a, b) => {
    const invA  = invGet(a.skuId);
    const invB  = invGet(b.skuId);
    const colA  = resolveOrderItemColor(a, invA, extraColorByPid);
    const colB  = resolveOrderItemColor(b, invB, extraColorByPid);
    const rankA = colA.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colA.key) ?? 100);
    const rankB = colB.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colB.key) ?? 100);
    if (rankA !== rankB) return rankA - rankB;
    if (colA.label !== colB.label) return colA.label.localeCompare(colB.label);
    return (invA?.cardName || a.cardName || "").localeCompare(invB?.cardName || b.cardName || "");
  };

  if (sortMode === "order") {
    const orderIdx = new Map();
    for (const it of list) {
      const k = it.orderNumber || "Online";
      if (!orderIdx.has(k)) orderIdx.set(k, orderIdx.size);
    }
    return [...list].sort((a, b) => {
      const idxA = orderIdx.get(a.orderNumber || "Online") ?? 0;
      const idxB = orderIdx.get(b.orderNumber || "Online") ?? 0;
      if (idxA !== idxB) return idxA - idxB;
      return compareByColorThenCard(a, b);
    });
  }

  if (sortMode === "color") {
    return [...list].sort(compareByColorThenCard);
  }

  if (sortMode === "pullsheet") {
    return [...list].sort((a, b) => {
      const invA = invGet(a.skuId);
      const invB = invGet(b.skuId);
      const plA = (invA?.productLine || a.productLine || "").toLowerCase();
      const plB = (invB?.productLine || b.productLine || "").toLowerCase();
      if (plA !== plB) return plA.localeCompare(plB);
      const setA = (invA?.setName || a.setName || "").toLowerCase();
      const setB = (invB?.setName || b.setName || "").toLowerCase();
      if (setA !== setB) return setA.localeCompare(setB);
      return (invA?.cardName || a.cardName || "").localeCompare(invB?.cardName || b.cardName || "");
    });
  }

  // Default: Price descending -> Color -> Card name
  return [...list].sort((a, b) => {
    const invA   = invGet(a.skuId);
    const invB   = invGet(b.skuId);
    const centsA = Math.round(resolveOrderItemPrice(a, invA) * 100);
    const centsB = Math.round(resolveOrderItemPrice(b, invB) * 100);
    if (centsA !== centsB) return centsB - centsA;

    const colA  = resolveOrderItemColor(a, invA, extraColorByPid);
    const colB  = resolveOrderItemColor(b, invB, extraColorByPid);
    const rankA = colA.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colA.key) ?? 100);
    const rankB = colB.key === "unclassified" ? 999 : (COLOR_SORT_RANK.get(colB.key) ?? 100);
    if (rankA !== rankB) return rankA - rankB;
    if (colA.label !== colB.label) return colA.label.localeCompare(colB.label);

    return (invA?.cardName || a.cardName || "").localeCompare(invB?.cardName || b.cardName || "");
  });
}

let _metaSyncTriggered = false;

async function hydrateOrderItemColors(items) {
  if (!Array.isArray(items) || !items.length) return;
  const { metaByKey } = await loadMtgMetaCache();

  // The Scryfall metadata cache is the only reliable source for type_line data
  // (which is how lands are distinguished from colorless cards).  If the cache
  // is empty — e.g. after a STORE_VERSION bump — trigger a sync now and re-run
  // hydration once it has data.  The sync is a no-op if the data is already
  // fresh (<7 days), so the overhead on subsequent calls is negligible.
  const cacheEmpty = !metaByKey?.byPid || Object.keys(metaByKey.byPid).length === 0;
  if (cacheEmpty && !_metaSyncTriggered) {
    _metaSyncTriggered = true;
    const entries = app.inventory ? [...app.inventory.values()] : [];
    syncMtgMetadataForEntries(entries)
      .then(() => hydrateOrderItemColors(items))
      .catch(() => {})
      .finally(() => { _metaSyncTriggered = false; });
    // Fall through with the empty cache so TCGplayer fetches still run in
    // parallel; the sync re-run will override with correct isLand data.
  }

  const pendingByPid = new Map();
  for (const it of items) {
    const invMatch = it?.skuId ? app.inventory?.get?.(String(it.skuId)) : null;
    const pid      = Math.round(Number(it?.productId || invMatch?.tcgplayerId)) || 0;
    // Only skip if we already have a *definitive* (non-null) colour from a prior fetch.
    // A stored null means the previous TCGplayer call returned nothing; allow a retry.
    const hasDefinitive = _extraColorByPid.has(pid) && _extraColorByPid.get(pid) !== null;
    if (!(pid > 0) || hasDefinitive || pendingByPid.has(pid)) continue;
    const resolved = resolveOrderItemColor(it, invMatch, _extraColorByPid);
    const pl = String(invMatch?.productLine || it?.productLine || "").trim().toLowerCase();
    // Queue unclassified cards, and also MTG cards that resolved as "colorless" via
    // Scryfall metadata — Scryfall stores lands as colorless (empty colors array), so we
    // let TCGplayer's customAttributes.color be the tiebreaker ("Land" vs "Colorless").
    if (resolved.key === "unclassified" ||
        (resolved.key === "colorless" && pl.startsWith("magic"))) {
      pendingByPid.set(pid, pl);
    }
  }

  if (!pendingByPid.size) {
    if (el.ordersModal?.classList.contains("active")) renderOrdersModalBody();
    return;
  }

  const mtgToRecord = [];
  await Promise.all([...pendingByPid.entries()].map(async ([pid, pl]) => {
    const res = await fetchMpProductColorInfo(pid);
    _extraColorByPid.set(pid, res?.info ?? null);
    if (pl.startsWith("magic") && res?.mtgCodes?.length) {
      mtgToRecord.push({ productId: pid, colors: res.mtgCodes });
    }
  }));

  if (mtgToRecord.length) recordTcgProductColors(mtgToRecord);
  if (el.ordersModal?.classList.contains("active")) renderOrdersModalBody();
}

/**
 * Populates `it.setCode` and fills gaps in `it.number` for every order item by
 * calling the mp-search-api product-details endpoint.
 *
 * This runs alongside hydrateOrderItemColors; because both use the same
 * _productColorInfoCache via fetchMpProductColorInfo, sold-out items (the main
 * source of missing set codes) have their response already cached by the colour
 * hydration pass and cost zero extra network requests here.
 */
async function hydrateOrderItemSetCodes(items) {
  if (!Array.isArray(items) || !items.length) return;
  const work = [];
  for (const it of items) {
    if (it.setCode) continue;             // already resolved (e.g. from a prior run)
    // Items matched in inventory already have _setCode set by enrichInventoryWithSetCodes;
    // skip them to avoid redundant rate-limited API calls that compete with colour hydration.
    const invMatch = it.skuId ? app.inventory?.get?.(String(it.skuId)) : null;
    const hasInvCode = !!(invMatch?._setCode || invMatch?._tcgSetCode);
    if (hasInvCode) {
      it.setCode = (invMatch._setCode || invMatch._tcgSetCode).toUpperCase();
      if (!it.number && invMatch.number) it.number = invMatch.number;
      continue;
    }
    const pid = Math.round(Number(it.productId)) || 0;
    if (pid > 0) work.push(it);
  }
  if (!work.length) return;
  await Promise.all(work.map(async it => {
    try {
      const info = await fetchProductSetInfo(it.productId);
      if (!info) return;
      if (info.setCode)              it.setCode = info.setCode;
      if (!it.number && info.number) it.number  = info.number;
    } catch { /* non-fatal */ }
  }));
  if (el.ordersModal?.classList.contains("active")) renderOrdersModalBody();
}

export function renderOrdersModalBody() {
  const store  = app.unshippedOrders;
  const status = el.ordersModalStatus;
  const body   = el.ordersModalList;
  const errBox = el.ordersModalError;
  if (!status || !body) return;

  if (errBox) {
    if (store?.error) {
      errBox.textContent = store?.items?.length
        ? `Live order sync error: ${store.error}. Showing last-known orders.`
        : `Live order sync unavailable: ${store.error}.`;
      errBox.classList.add("visible");
    } else {
      errBox.textContent = "";
      errBox.classList.remove("visible");
    }
  }

  if (el.ordersPrintBtn) {
    el.ordersPrintBtn.disabled = !store?.items?.length;
  }

  if (store?.source === "live") {
    // Show loading progress while hydration is still running.
    _updateHydrationStatusBar();
  } else if (store?.source === "stale") {
    status.textContent = `Showing ${store.orderCount} cached order${store.orderCount === 1 ? "" : "s"} (${store.totalUnits} card${store.totalUnits === 1 ? "" : "s"}) — click Refresh Live Orders to retry.`;
  } else if (store?.error) {
    status.textContent = `Live order sync unavailable (${store.error}).`;
  } else {
    status.textContent = "No unshipped online orders loaded yet. Click Refresh Live Orders.";
  }

  if (!store?.items?.length) {
    syncCollapseAllButton([]);
    syncPulledToolbarCounts([]);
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

  const q = (el.ordersSearch?.value || "").trim().toLowerCase();
  const filteredItems = getFilteredOrderItems();
  syncPulledToolbarCounts(filteredItems);

  if (!filteredItems.length) {
    syncCollapseAllButton([]);
    body.innerHTML = `<div class="history-empty">No order items match "${esc(q)}".</div>`;
    return;
  }

  const sortMode    = el.ordersSortSelect?.value || "order";
  const sortedItems = sortOrderItems(filteredItems, { sortMode });
  const isGrouped   = sortMode === "order";

  const makeItemRow = it => {
    const pullKey     = itemPullKey(it);
    const isPulled    = _pulledKeys.has(pullKey);
    const invMatch    = it.skuId ? app.inventory.get(String(it.skuId)) : null;
    const displayName = invMatch?.cardName || it.cardName || it.rawProductName;
    const displaySet  = resolveOrderSetDisplay(it, invMatch);
    const displayCode = resolveOrderSetCode(it, invMatch);
    const displaySetNum = displayCode && !displaySet.toUpperCase().startsWith(displayCode)
      ? `${displayCode} ${displaySet}` : displaySet;
    const pid       = it.productId || (invMatch?.tcgplayerId || 0);
    const plId      = getRowProductLineId(invMatch || it) || 0;
    const tSrc      = pid > 0 ? productImageUrl(pid) : placeholderSvgDataUri("TCG");
    const price     = resolveOrderItemPrice(it, invMatch);
    const color     = resolveOrderItemColor(it, invMatch, _extraColorByPid);
    const colorCell = color.key === "unclassified"
      ? `<span style="color:var(--muted)">—</span>`
      : `<span class="orders-color-chip display-color-pill--${esc(color.key)}"><span class="display-color-dot"></span><span>${esc(color.label)}</span></span>`;
    const tcgUrl    = buildTcgUrl(pid, { condition: it.condition, foilType: it.foilType });
    const orderNumCell = !isGrouped
      ? `<td style="white-space:nowrap;font-size:11px"><a href="https://sellerportal.tcgplayer.com/orders/${esc(encodeURIComponent(it.orderNumber || ""))}" target="_blank" rel="noopener noreferrer" class="orders-card-link" title="${esc(it.buyerName || "")}">${esc(it.orderNumber || "Online")} ↗</a></td>`
      : "";
    const rowClasses = [
      it.qty > 1 ? "orders-row--multi" : "",
      isPulled ? "orders-row--pulled" : "",
    ].filter(Boolean).join(" ");
    return `
      <tr${rowClasses ? ` class="${rowClasses}"` : ""}>
        <td style="text-align:center;width:28px"><input type="checkbox" data-order-pull-key="${esc(pullKey)}" ${isPulled ? "checked" : ""} aria-label="Mark ${esc(displayName)} as pulled" /></td>
        <td style="padding:2px 4px 2px 2px"><img class="orders-thumb card-img-fallback" data-plid="${plId}" src="${esc(tSrc)}" alt="" loading="lazy" /></td>
        <td>${tcgUrl ? `<a href="${esc(tcgUrl)}" target="_blank" rel="noreferrer" class="orders-card-link"><strong>${esc(displayName)}</strong></a>` : `<strong>${esc(displayName)}</strong>`}</td>
        <td style="color:var(--muted);white-space:nowrap;font-size:11px">${esc(displaySetNum)}</td>
        <td>${colorCell}</td>
        <td>${renderConditionBadge(it.condition)} <span style="font-size:11px;color:var(--muted)">${esc(it.foilType || "Normal")}</span></td>
        ${orderNumCell}
        <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700">${price > 0 ? fmt(price) : "—"}</td>
        <td style="text-align:right;font-weight:700;color:var(--amber)">${it.qty}</td>
      </tr>`;
  };

  if (isGrouped) {
    const byOrder = new Map();
    for (const it of sortedItems) {
      const k = it.orderNumber || "Online";
      if (!byOrder.has(k)) byOrder.set(k, { orderNumber: k, buyerName: it.buyerName || "", items: [] });
      byOrder.get(k).items.push(it);
    }

    body.innerHTML = `
      <table class="pc-table">
        <thead>
          <tr>
            <th style="width:28px"></th>
            <th style="width:38px"></th>
            <th>Card</th>
            <th>#</th>
            <th>Color</th>
            <th>Cond / Print</th>
            <th style="text-align:right">Price</th>
            <th style="text-align:right">Qty</th>
          </tr>
        </thead>
        ${[...byOrder.values()].map(o => {
          const itemCount   = o.items.length;
          const totalQty    = o.items.reduce((s, it) => s + (Number(it.qty) || 0), 0);
          const pulledCount = o.items.filter(it => _pulledKeys.has(itemPullKey(it))).length;
          const allPulled   = itemCount > 0 && pulledCount === itemCount;
          const somePulled  = pulledCount > 0 && pulledCount < itemCount;
          const isCollapsed = _collapsedOrders.has(o.orderNumber);
          const progText    = formatOrderProgressText(pulledCount, itemCount, totalQty);
          return `
          <tbody class="orders-group-tbody${isCollapsed ? " orders-group-tbody--collapsed" : ""}" data-order-group="${esc(o.orderNumber)}">
            <tr class="orders-modal-order-hdr${allPulled ? " orders-modal-order-hdr--pulled" : ""}" data-order-header="${esc(o.orderNumber)}">
              <td style="text-align:center;width:28px">
                <input type="checkbox" data-order-pull-all="${esc(o.orderNumber)}" ${allPulled ? "checked" : ""}${somePulled ? ' data-indeterminate="1"' : ""} aria-label="Mark entire order ${esc(o.orderNumber)} as pulled" title="Mark entire order as pulled" />
              </td>
              <td colspan="7">
                <div class="orders-hdr-bar">
                  <div class="orders-hdr-main">
                    <button type="button" class="orders-collapse-btn" data-order-toggle="${esc(o.orderNumber)}" aria-expanded="${String(!isCollapsed)}" aria-label="${isCollapsed ? "Expand" : "Collapse"} order ${esc(o.orderNumber)}" title="${isCollapsed ? "Expand order" : "Collapse order"}">
                      <span class="orders-collapse-chevron" aria-hidden="true">▾</span>
                    </button>
                    <a href="https://sellerportal.tcgplayer.com/orders/${esc(encodeURIComponent(o.orderNumber))}" target="_blank" rel="noopener noreferrer" class="orders-card-link">${esc(o.orderNumber)} ↗</a>${o.buyerName ? ` — ${esc(o.buyerName)}` : ""}
                  </div>
                  <div class="orders-hdr-meta">
                    <span class="orders-hdr-progress${allPulled ? " orders-hdr-progress--done" : ""}" data-order-progress="${esc(o.orderNumber)}" data-total-qty="${totalQty}">${esc(progText)}</span>
                  </div>
                </div>
              </td>
            </tr>
            ${o.items.map(makeItemRow).join("")}
          </tbody>`;
        }).join("")}
      </table>`;

    body.querySelectorAll?.('input[data-order-pull-all][data-indeterminate="1"]').forEach(chk => {
      chk.indeterminate = true;
    });
    syncCollapseAllButton([...byOrder.keys()]);
  } else {
    syncCollapseAllButton([]);
    body.innerHTML = `
      <table class="pc-table">
        <thead>
          <tr>
            <th style="width:28px"></th>
            <th style="width:38px"></th>
            <th>Card</th>
            <th>#</th>
            <th>Color</th>
            <th>Cond / Print</th>
            <th>Order #</th>
            <th style="text-align:right">Price</th>
            <th style="text-align:right">Qty</th>
          </tr>
        </thead>
        <tbody>
          ${sortedItems.map(makeItemRow).join("")}
        </tbody>
      </table>`;
  }
}

export async function openOrdersModal(filterQuery = "") {
  if (!el.ordersModal) return;
  if (el.ordersSearch) {
    el.ordersSearch.value = typeof filterQuery === "string" ? filterQuery : "";
  }
  renderOrdersModalBody();
  hooks.switchView?.("orders");
  if (!window.__POS_TEST_MODE && app.sessionOk) {
    refreshOrdersIfStale(ORDERS_STALE_CATCHUP_MS);
  }
  // If hydration is already complete, kick off color/set enrichment immediately.
  // If still running, startHydration's completion callback handles it.
  if (_hydratedCount >= _hydratedTotal && _hydratedTotal > 0) {
    const _items = app.unshippedOrders?.items || [];
    hydrateOrderItemColors(_items).catch(() => {});
    hydrateOrderItemSetCodes(_items).catch(() => {});
  }
}

export function closeOrdersModal() {
  if (!el.ordersModal) return;
  hooks.switchView?.("register");
}

/* ── Live sync & polling ─────────────────────────────────────────────────── */

export async function refreshUnshippedOrders({ forceFull = false } = {}) {
  if (_syncInFlight || !app.sessionOk) return;
  _syncInFlight = true;
  if (el.ordersRefreshBtn) {
    el.ordersRefreshBtn.disabled = true;
    el.ordersRefreshBtn.textContent = "Checking…";
  }

  try {
    const prev = app.unshippedOrders;
    const hadLivePrev = prev?.source === "live";
    const prevOrderNums = new Set((prev?.orders || []).map(o => o.orderNumber).filter(Boolean));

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
      const nextOrders = res.orders || [];
      const nextOrderNums = new Set(nextOrders.map(o => o.orderNumber).filter(Boolean));
      const ordersChanged = hadLivePrev && (
        prevOrderNums.size !== nextOrderNums.size
        || [...nextOrderNums].some(n => !prevOrderNums.has(n))
      );

      let reusableItems = [];
      let ordersToHydrate = nextOrders;
      if (!forceFull && hadLivePrev && Array.isArray(prev?.items)) {
        reusableItems = prev.items.filter(it => nextOrderNums.has(it.orderNumber));
        const hydratedOrderNums = new Set(reusableItems.map(it => it.orderNumber));
        ordersToHydrate = nextOrders.filter(o => !hydratedOrderNums.has(o.orderNumber));
      }

      setOrderState({
        items:      reusableItems,
        orders:     nextOrders,
        orderCount: res.orderCount,
        source:     "live",
        syncedAt:   Date.now(),
        error:      "",
      });
      // startHydration fetches only missing line items incrementally (or all on
      // forceFull/cold load) without blocking the UI.
      startHydration(ordersToHydrate, {
        initialDone: nextOrders.length - ordersToHydrate.length,
        total:       nextOrders.length,
      });

      if (ordersChanged && !app.isCheckingOut && !window.__POS_TEST_MODE) {
        hooks.loadInventory?.({ manual: false, silent: true })?.catch?.(() => {});
      }
    } else {
      const hasPrev = Boolean(prev?.items?.length || prev?.orders?.length);
      setOrderState({
        items:      hasPrev ? prev.items : [],
        orders:     hasPrev ? prev.orders : [],
        orderCount: hasPrev ? prev.orderCount : 0,
        source:     hasPrev ? "stale" : "none",
        syncedAt:   hasPrev ? (prev.syncedAt || 0) : Date.now(),
        error:      res.reason || "Endpoint not available",
      });
      if (res.authFailed) {
        hooks.markSessionExpired?.();
      }
    }
  } finally {
    _syncInFlight = false;
    if (el.ordersRefreshBtn) {
      el.ordersRefreshBtn.disabled = false;
      el.ordersRefreshBtn.textContent = "Refresh Live Orders";
    }
    if (el.ordersModal?.classList.contains("active")) {
      renderOrdersModalBody();
    }
  }
}

export function refreshOrdersIfStale(maxAgeMs = ORDERS_STALE_CATCHUP_MS) {
  if (window.__POS_TEST_MODE || !app.sessionOk || _syncInFlight) return;
  const lastSynced = Number(app.unshippedOrders?.syncedAt) || 0;
  const needsSync = !lastSynced
    || app.unshippedOrders?.source !== "live"
    || (Date.now() - lastSynced) >= maxAgeMs;
  if (needsSync) {
    refreshUnshippedOrders({ forceFull: false }).catch(() => {});
  }
}

export function startOrdersPolling() {
  if (_pollTimer) clearInterval(_pollTimer);
  _pollTimer = setInterval(() => {
    if (app.sessionOk && !window.__POS_TEST_MODE) {
      refreshUnshippedOrders({ forceFull: false }).catch(() => {});
    }
  }, POLL_INTERVAL_MS);

  if (!_visibilityBound && !window.__POS_TEST_MODE) {
    _visibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshOrdersIfStale(ORDERS_STALE_CATCHUP_MS);
    });
    window.addEventListener("focus", () => {
      refreshOrdersIfStale(ORDERS_STALE_CATCHUP_MS);
    });
  }
}

/* ── Print pull sheet ─────────────────────────────────────────────────────── */

// CSS color-dot values used in the print sheet (need explicit values so they
// survive print background suppression via -webkit-print-color-adjust).
const _PRINT_DOT_COLOR = {
  white:     "#f8f8f8",
  blue:      "#3b82f6",
  black:     "#1e293b",
  red:       "#ef4444",
  green:     "#22c55e",
  gold:      "#f59e0b",
  colorless: "#94a3b8",
  land:      "#92754f",
  // Pokémon
  fire:      "#ef4444",
  water:     "#3b82f6",
  grass:     "#22c55e",
  lightning: "#facc15",
  psychic:   "#a855f7",
  fighting:  "#b45309",
  darkness:  "#1e293b",
  metal:     "#64748b",
  fairy:     "#ec4899",
  dragon:    "#d97706",
  // One Piece
  purple:    "#a855f7",
  yellow:    "#facc15",
};

export function buildOrdersPrintHtml() {
  const store = app.unshippedOrders;
  if (!store?.items?.length) return "<p>No unshipped orders to print.</p>";

  const q = (el.ordersSearch?.value || "").trim().toLowerCase();
  const filteredItems = getFilteredOrderItems();
  if (!filteredItems.length) return `<p>No unshipped order items match "${esc(q)}".</p>`;

  const unpulledItems = filteredItems.filter(it => !_pulledKeys.has(itemPullKey(it)));
  const pulledOmitted = filteredItems.length - unpulledItems.length;
  if (!unpulledItems.length) {
    return "<p>All matching unshipped order items have been marked as pulled.</p>";
  }

  const stamp           = new Date().toLocaleString();
  const sortMode        = el.ordersSortSelect?.value || "order";
  const sortedItems     = sortOrderItems(unpulledItems, { sortMode });
  const isGrouped       = sortMode === "order";
  const printOrderCount = new Set(unpulledItems.map(it => it.orderNumber || "Online")).size;
  const printUnits      = unpulledItems.reduce((s, it) => s + (Number(it.qty) || 0), 0);

  const makeRow = (it, rowNum) => {
    const invMatch = it.skuId ? app.inventory.get(String(it.skuId)) : null;
    const name     = invMatch?.cardName || it.cardName || it.rawProductName;
    const num      = resolveOrderSetDisplay(it, invMatch);
    const setCode  = resolveOrderSetCode(it, invMatch);
    // Skip prepending the code when the number already encodes it (e.g. "OP05-112")
    const setNum   = setCode && !num.toUpperCase().startsWith(setCode)
      ? `${setCode} ${num}` : num;
    const price    = resolveOrderItemPrice(it, invMatch);
    const color    = resolveOrderItemColor(it, invMatch, _extraColorByPid);
    const pid      = it.productId || (invMatch?.tcgplayerId || 0);
    const tcgUrl   = buildTcgUrl(pid, { condition: it.condition, foilType: it.foilType });
    const imgSrc   = pid > 0 ? productImageUrl(pid, "50x70") : "";
    const dotColor = color.key !== "unclassified" ? (_PRINT_DOT_COLOR[color.key] || "#94a3b8") : null;
    const colorCell = dotColor
      ? `<td><span style="display:inline-flex;align-items:center;gap:4px;white-space:nowrap">` +
        `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;` +
        `background:${dotColor};border:1px solid #0003;-webkit-print-color-adjust:exact;print-color-adjust:exact"></span>` +
        `${esc(color.label)}</span></td>`
      : `<td style="color:#94a3b8">—</td>`;
    const nameCell = tcgUrl
      ? `<a href="${esc(tcgUrl)}" style="color:inherit;text-decoration:underline"><strong>${esc(name)}</strong></a>`
      : `<strong>${esc(name)}</strong>`;
    const thumbCell = imgSrc
      ? `<td class="orders-print-thumb"><img src="${esc(imgSrc)}" alt="" /></td>`
      : `<td class="orders-print-thumb"></td>`;
    const orderColCell = !isGrouped
      ? `<td style="font-size:10px;white-space:nowrap">${esc(it.orderNumber || "Online")}</td>`
      : "";
    return `
      <tr${it.qty > 1 ? ` class="orders-row--multi"` : ""}>
        <td style="text-align:right;color:#64748b">${rowNum}</td>
        ${thumbCell}
        <td>${nameCell}</td>
        <td style="font-variant-numeric:tabular-nums;white-space:nowrap">${esc(setNum)}</td>
        ${colorCell}
        <td>${esc(it.condition)}${it.foilType && it.foilType !== "Normal" ? ` <em style="color:#64748b">${esc(it.foilType)}</em>` : ""}</td>
        ${orderColCell}
        <td style="text-align:right;font-variant-numeric:tabular-nums">${price > 0 ? fmt(price) : "—"}</td>
        <td style="text-align:right">${it.qty}</td>
      </tr>`;
  };

  let rowNum = 0;
  let tableContentHtml = "";
  let colgroupHtml = "";
  let theadHtml = "";

  if (isGrouped) {
    const byOrder = new Map();
    for (const it of sortedItems) {
      const k = it.orderNumber || "Online";
      if (!byOrder.has(k)) byOrder.set(k, { orderNumber: k, buyerName: it.buyerName || "", items: [] });
      byOrder.get(k).items.push(it);
    }

    colgroupHtml = `
      <colgroup>
        <col style="width:28px">
        <col style="width:36px">
        <col>
        <col style="width:66px">
        <col style="width:80px">
        <col style="width:110px">
        <col style="width:52px">
        <col style="width:28px">
      </colgroup>`;
    theadHtml = `
      <thead>
        <tr>
          <th style="text-align:right">#</th>
          <th></th>
          <th>Card</th>
          <th>Set / #</th>
          <th>Color</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Price</th>
          <th style="text-align:right">Qty</th>
        </tr>
      </thead>`;
    tableContentHtml = [...byOrder.values()].map(o => {
      const totalQty = o.items.reduce((s, it) => s + (it.qty || 0), 0);
      const totalVal = o.items.reduce((s, it) => {
        const inv = it.skuId ? app.inventory.get(String(it.skuId)) : null;
        return s + (resolveOrderItemPrice(it, inv) || 0) * (it.qty || 0);
      }, 0);
      const orderRows = o.items.map(it => makeRow(it, ++rowNum)).join("");
      return `
        <tbody>
          <tr class="print-order-hdr">
            <td colspan="8">
              <strong>Order ${esc(o.orderNumber)}</strong>${o.buyerName ? ` — ${esc(o.buyerName)}` : ""}
              <span style="font-weight:normal;margin-left:8px">${totalQty} card${totalQty === 1 ? "" : "s"} · ${fmt(totalVal)}</span>
            </td>
          </tr>
          ${orderRows}
        </tbody>`;
    }).join("");
  } else {
    colgroupHtml = `
      <colgroup>
        <col style="width:26px">
        <col style="width:34px">
        <col>
        <col style="width:64px">
        <col style="width:74px">
        <col style="width:98px">
        <col style="width:78px">
        <col style="width:50px">
        <col style="width:26px">
      </colgroup>`;
    theadHtml = `
      <thead>
        <tr>
          <th style="text-align:right">#</th>
          <th></th>
          <th>Card</th>
          <th>Set / #</th>
          <th>Color</th>
          <th>Cond / Print</th>
          <th>Order #</th>
          <th style="text-align:right">Price</th>
          <th style="text-align:right">Qty</th>
        </tr>
      </thead>`;
    tableContentHtml = `<tbody>${sortedItems.map(it => makeRow(it, ++rowNum)).join("")}</tbody>`;
  }

  const filterNote = q ? ` · Filtered: "${esc(q)}" (${filteredItems.length} of ${store.items.length} items)` : "";
  const pulledNote = pulledOmitted > 0
    ? ` · ${pulledOmitted} pulled item${pulledOmitted === 1 ? "" : "s"} omitted`
    : "";
  return `
    <div class="print-header">
      <h2 style="margin:0 0 4px">Magickal POS — Unshipped Online Orders Pull Sheet</h2>
      <div style="font-size:11px;color:#475569">
        Generated ${esc(stamp)} · ${printOrderCount} order${printOrderCount === 1 ? "" : "s"} · ${printUnits} card${printUnits === 1 ? "" : "s"} remaining${pulledNote}${filterNote}
      </div>
    </div>
    <table class="print-table orders-print-table">
      ${colgroupHtml}
      ${theadHtml}
      ${tableContentHtml}
    </table>`;
}

function printOrdersModal() {
  if (!el.ordersPrintRoot) return;
  if (el.prunePrintRoot)    el.prunePrintRoot.innerHTML    = "";
  if (el.displaysPrintRoot) el.displaysPrintRoot.innerHTML = "";
  el.ordersPrintRoot.innerHTML = buildOrdersPrintHtml();
  // Wait for all card thumbnails to load (or fail) before opening the print
  // dialog — Chrome opens it synchronously, so images not yet decoded show blank.
  const imgs = [...el.ordersPrintRoot.querySelectorAll("img")];
  const ready = imgs.length
    ? Promise.all(imgs.map(img =>
        img.complete
          ? Promise.resolve()
          : new Promise(res => { img.onload = res; img.onerror = res; })
      ))
    : Promise.resolve();
  // 3-second safety cap so a blocked CDN image never hangs the button forever.
  Promise.race([ready, new Promise(res => setTimeout(res, 3000))])
    .then(() => window.print());
}

export function initOrderConflictsUI() {
  app.unshippedOrders = buildReservationIndex([]);
  app.unshippedOrders.orders   = [];
  app.unshippedOrders.source   = "none";
  app.unshippedOrders.syncedAt = 0;
  app.unshippedOrders.error    = "";

  el.ordersPill?.addEventListener("click", () => openOrdersModal());
  el.closeOrdersBtn?.addEventListener("click", closeOrdersModal);

  hooks.refreshUnshippedOrders = refreshUnshippedOrders;
  hooks.startOrdersPolling     = startOrdersPolling;
  hooks.refreshOrdersIfStale   = refreshOrdersIfStale;

  el.ordersRefreshBtn?.addEventListener("click", () => {
    refreshUnshippedOrders({ forceFull: true });
  });

  el.ordersSearch?.addEventListener("input", renderOrdersModalBody);
  el.ordersSortSelect?.addEventListener("change", renderOrdersModalBody);

  el.ordersPrintBtn?.addEventListener("click", printOrdersModal);
  el.ordersResetPulledBtn?.addEventListener("click", () => {
    _pulledKeys.clear();
    savePulledSet();
    renderOrdersModalBody();
  });
  el.ordersCollapseAllBtn?.addEventListener("click", () => {
    const orderNums = [...new Set(getFilteredOrderItems().map(it => it.orderNumber || "Online"))];
    if (!orderNums.length) return;
    const allCollapsed = orderNums.every(n => _collapsedOrders.has(n));
    setAllOrdersCollapsed(!allCollapsed, orderNums);
  });
  el.ordersModalList?.addEventListener("click", e => {
    const toggleBtn = e.target.closest("[data-order-toggle]");
    let orderNum = toggleBtn?.dataset?.orderToggle || "";
    let hdrRow = toggleBtn?.closest?.(".orders-modal-order-hdr") || null;

    if (!orderNum) {
      hdrRow = e.target.closest(".orders-modal-order-hdr");
      if (!hdrRow) return;
      if (e.target.closest("input, a, button")) return;
      orderNum = hdrRow.dataset?.orderHeader || "";
    }
    if (!orderNum) return;

    const nextCollapsed = !_collapsedOrders.has(orderNum);
    if (nextCollapsed) _collapsedOrders.add(orderNum);
    else _collapsedOrders.delete(orderNum);
    saveCollapsedSet();

    const tbody = hdrRow?.closest?.("tbody");
    if (tbody) {
      tbody.classList.toggle("orders-group-tbody--collapsed", nextCollapsed);
      const btn = tbody.querySelector?.("[data-order-toggle]");
      if (btn) {
        btn.setAttribute("aria-expanded", String(!nextCollapsed));
        btn.setAttribute("aria-label", `${nextCollapsed ? "Expand" : "Collapse"} order ${orderNum}`);
        btn.setAttribute("title", nextCollapsed ? "Expand order" : "Collapse order");
      }
      syncCollapseAllButton();
    } else {
      renderOrdersModalBody();
    }
  });
  el.ordersModalList?.addEventListener("change", e => {
    const allChk = e.target.closest("[data-order-pull-all]");
    if (allChk) {
      const orderNum = allChk.dataset.orderPullAll || "Online";
      const checked = Boolean(allChk.checked);
      allChk.indeterminate = false;
      const tbody = allChk.closest("tbody");
      const itemChks = tbody ? [...(tbody.querySelectorAll?.("[data-order-pull-key]") || [])] : [];
      if (itemChks.length) {
        for (const c of itemChks) {
          c.checked = checked;
          const k = c.dataset.orderPullKey;
          if (checked) _pulledKeys.add(k);
          else _pulledKeys.delete(k);
          c.closest("tr")?.classList.toggle("orders-row--pulled", checked);
        }
        savePulledSet();
        syncOrderGroupHeader(tbody);
        syncPulledToolbarCounts();
      } else {
        toggleOrderPulled(orderNum, checked);
      }
      return;
    }

    const chk = e.target.closest("[data-order-pull-key]");
    if (!chk) return;
    const key = chk.dataset.orderPullKey;
    if (chk.checked) _pulledKeys.add(key);
    else _pulledKeys.delete(key);
    savePulledSet();
    chk.closest("tr")?.classList.toggle("orders-row--pulled", chk.checked);
    syncOrderGroupHeader(chk.closest("tbody"));
    syncPulledToolbarCounts();
  });

  document.addEventListener("click", e => {
    const btn = e.target.closest("button.badge-order-conflict[data-order-conflict-query]");
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    openOrdersModal(btn.dataset.orderConflictQuery || "");
  });
}
