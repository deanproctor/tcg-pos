/**
 * orderConflicts.js — Unshipped Online Order Conflict Warning system.
 *
 * Tracks reserved quantities from unshipped TCGplayer online orders synced live
 * from Seller Portal, indexes them by SKU and card identity for O(1) lookups
 * during search, cart rendering, price check, and checkout confirmation, and
 * drives the "Online Orders" modal + header pill.
 */

import { numMatches, productImageUrl, placeholderSvgDataUri } from "../api/httpHelpers.js";
import { fetchUnshippedOnlineOrders } from "../api/ordersApi.js";
import { fetchMpProductColorInfo } from "../api/qlApi.js";
import {
  MTG_COLOR_BUCKETS, loadMtgMetaCache, getMtgMeta, classifyMtgColor,
  recordTcgProductColors, syncMtgMetadataForEntries,
} from "../api/mtgMetaCache.js";
import {
  app, state, el, hooks,
  setsCompatible, renderConditionBadge, trapFocus, fmt, esc,
  getRowProductLineId, buildTcgUrl,
} from "./posState.js";
import { resolvePrice } from "./pricing.js";

const POLL_INTERVAL_MS    = 5 * 60 * 1000; // 5 minutes
const PULLED_STORAGE_KEY  = "posPulledOrderItems";

const COLOR_SORT_RANK = new Map(MTG_COLOR_BUCKETS.map((b, i) => [b.key, i]));
const COLOR_BUCKET_BY_KEY = new Map(MTG_COLOR_BUCKETS.map(b => [b.key, b]));

let _pollTimer            = null;
let _syncInFlight         = false;
let _modalTrapCleanup     = null;
let _pulledOrderKeys      = new Set();
let _pulledLoaded         = false;
const _extraColorByPid    = new Map();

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

/**
 * Extracts a collector number embedded in a TCGplayer raw product name.
 * Handles: "Plains (251)", "Pikachu (025/198)", "Erika - 027/298"
 */
function extractOrderItemNumber(name) {
  if (!name) return "";
  // Trailing parenthesised number, possibly with /total: (251) or (025/198)
  const mp = name.match(/\((\d[\d/]*)\)\s*$/);
  if (mp) return mp[1];
  // Trailing " - 027/298" or " - #027/298" (TCGplayer sometimes doubles with #-prefix)
  const md = name.match(/ - #?(\d[\d/]+)\s*$/);
  if (md) return md[1];
  return "";
}

/**
 * Resolves the display set-code + card number for an order line item.
 * Prefers the matched inventory entry, falls back to the app set-code maps
 * (populated at inventory load time) keyed by the parsed set name.
 */
function resolveOrderSetDisplay(it, invMatch) {
  const num = invMatch?.number || it.number || extractOrderItemNumber(it.rawProductName) || "";
  return num || "—";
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

/** Sorts unshipped order items by `price_color` (default), `pullsheet`, or `order`. */
export function sortOrderItems(items, {
  sortMode        = "price_color",
  inventory       = app.inventory,
  extraColorByPid = _extraColorByPid,
} = {}) {
  const list = Array.isArray(items) ? items : [];
  if (sortMode === "order") return list;

  const invGet = sku => (sku && inventory?.get ? inventory.get(String(sku)) : null);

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
    if (el.ordersModal?.classList.contains("open")) renderOrdersModalBody();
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
  if (el.ordersModal?.classList.contains("open")) renderOrdersModalBody();
}

export function renderOrdersModalBody() {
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

  const sortMode = el.ordersSortSelect?.value || "price_color";
  const sortedItems = sortOrderItems(store.items, { sortMode });

  body.innerHTML = `
    <table class="pc-table">
      <thead>
        <tr>
          <th style="width:28px">Pull</th>
          <th style="width:38px"></th>
          <th>Card</th>
          <th>#</th>
          <th>Color</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Price</th>
          <th style="text-align:right">Qty</th>
        </tr>
      </thead>
      <tbody>
        ${sortedItems.map(it => {
          const invMatch    = it.skuId ? app.inventory.get(String(it.skuId)) : null;
          const displayName = invMatch?.cardName || it.cardName || it.rawProductName;
          const displaySet  = resolveOrderSetDisplay(it, invMatch);
          const pid         = it.productId || (invMatch?.tcgplayerId || 0);
          const plId        = getRowProductLineId(invMatch || it) || 0;
          const tSrc        = pid > 0 ? productImageUrl(pid) : placeholderSvgDataUri("TCG");
          const price       = resolveOrderItemPrice(it, invMatch);
          const color       = resolveOrderItemColor(it, invMatch, _extraColorByPid);
          const pullKey     = orderItemPullKey(it);
          const isPulled    = _pulledOrderKeys.has(pullKey);
          const colorCell   = color.key === "unclassified"
            ? `<span style="color:var(--muted)">—</span>`
            : `<span class="orders-color-chip display-color-pill--${esc(color.key)}"><span class="display-color-dot"></span><span>${esc(color.label)}</span></span>`;
          const tcgUrl      = buildTcgUrl(pid, { condition: it.condition, foilType: it.foilType });
          return `
          <tr class="${isPulled ? "orders-row--pulled" : ""}">
            <td><input type="checkbox" class="orders-pull-chk" data-pull-key="${esc(pullKey)}" ${isPulled ? "checked" : ""} aria-label="Mark ${esc(displayName)} pulled" /></td>
            <td style="padding:2px 4px 2px 2px"><img class="orders-thumb card-img-fallback" data-plid="${plId}" src="${esc(tSrc)}" alt="" loading="lazy" /></td>
            <td>${tcgUrl ? `<a href="${esc(tcgUrl)}" target="_blank" rel="noreferrer" class="orders-card-link"><strong>${esc(displayName)}</strong></a>` : `<strong>${esc(displayName)}</strong>`}${it.skuId ? `<div style="font-size:10px;color:var(--muted)">SKU ${it.skuId}</div>` : ""}</td>
            <td style="color:var(--muted);white-space:nowrap;font-size:11px">${esc(displaySet)}</td>
            <td>${colorCell}</td>
            <td>${renderConditionBadge(it.condition)} <span style="font-size:11px;color:var(--muted)">${esc(it.foilType || "Normal")}</span></td>
            <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700">${price > 0 ? fmt(price) : "—"}</td>
            <td style="text-align:right;font-weight:700;color:var(--amber)">${it.qty}</td>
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
  hydrateOrderItemColors(app.unshippedOrders?.items).catch(() => {});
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
      hydrateOrderItemColors(res.items).catch(() => {});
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

function buildOrdersPrintHtml() {
  const store = app.unshippedOrders;
  if (!store?.items?.length) return "<p>No unshipped orders to print.</p>";

  const stamp     = new Date().toLocaleString();
  const sortMode  = el.ordersSortSelect?.value || "price_color";
  const sortedItems = sortOrderItems(store.items, { sortMode });

  // Group by order number, preserving sort order
  const byOrder = new Map();
  for (const it of sortedItems) {
    const k = it.orderNumber || "Online";
    if (!byOrder.has(k)) byOrder.set(k, { orderNumber: k, buyerName: it.buyerName || "", items: [] });
    byOrder.get(k).items.push(it);
  }

  const makeRow = (it, rowNum) => {
    const invMatch = it.skuId ? app.inventory.get(String(it.skuId)) : null;
    const name     = invMatch?.cardName || it.cardName || it.rawProductName;
    const num      = resolveOrderSetDisplay(it, invMatch);
    const price    = resolveOrderItemPrice(it, invMatch);
    const color    = resolveOrderItemColor(it, invMatch, _extraColorByPid);
    const pid      = it.productId || (invMatch?.tcgplayerId || 0);
    const tcgUrl   = buildTcgUrl(pid, { condition: it.condition, foilType: it.foilType });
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
    return `
      <tr>
        <td style="text-align:right;color:#64748b">${rowNum}</td>
        <td>${nameCell}</td>
        <td style="font-variant-numeric:tabular-nums">${esc(num)}</td>
        ${colorCell}
        <td>${esc(it.condition)}${it.foilType && it.foilType !== "Normal" ? ` <em style="color:#64748b">${esc(it.foilType)}</em>` : ""}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums">${price > 0 ? fmt(price) : "—"}</td>
        <td style="text-align:right">${it.qty}</td>
      </tr>`;
  };

  // Build one flat <tbody> per order (each preceded by a spanning header row)
  // so a single <colgroup> keeps every column aligned across the whole sheet.
  let rowNum = 0;
  const tbodies = [...byOrder.values()].map(o => {
    const totalQty = o.items.reduce((s, it) => s + (it.qty || 0), 0);
    const totalVal = o.items.reduce((s, it) => {
      const inv = it.skuId ? app.inventory.get(String(it.skuId)) : null;
      return s + (resolveOrderItemPrice(it, inv) || 0) * (it.qty || 0);
    }, 0);
    const orderRows = o.items.map(it => makeRow(it, ++rowNum)).join("");
    return `
      <tbody>
        <tr class="print-order-hdr">
          <td colspan="7">
            <strong>Order ${esc(o.orderNumber)}</strong>${o.buyerName ? ` — ${esc(o.buyerName)}` : ""}
            <span style="font-weight:normal;margin-left:8px">${totalQty} card${totalQty === 1 ? "" : "s"} · ${fmt(totalVal)}</span>
          </td>
        </tr>
        ${orderRows}
      </tbody>`;
  }).join("");

  return `
    <div class="print-header">
      <h2 style="margin:0 0 4px">Magickal POS — Unshipped Online Orders Pull Sheet</h2>
      <div style="font-size:11px;color:#475569">
        Generated ${esc(stamp)} · ${store.orderCount} order${store.orderCount === 1 ? "" : "s"} · ${store.totalUnits} reserved card${store.totalUnits === 1 ? "" : "s"}
      </div>
    </div>
    <table class="print-table orders-print-table">
      <colgroup>
        <col style="width:28px">
        <col>
        <col style="width:44px">
        <col style="width:80px">
        <col style="width:110px">
        <col style="width:52px">
        <col style="width:28px">
      </colgroup>
      <thead>
        <tr>
          <th style="text-align:right">#</th>
          <th>Card</th>
          <th>#</th>
          <th>Color</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Price</th>
          <th style="text-align:right">Qty</th>
        </tr>
      </thead>
      ${tbodies}
    </table>`;
}

function printOrdersModal() {
  if (!el.ordersPrintRoot) return;
  el.ordersPrintRoot.innerHTML = buildOrdersPrintHtml();
  window.print();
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

  el.ordersPrintBtn?.addEventListener("click", printOrdersModal);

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
