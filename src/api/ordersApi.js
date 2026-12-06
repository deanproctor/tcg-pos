/**
 * ordersApi.js — Unshipped TCGplayer Seller Portal order fetching.
 *
 * Uses the verified Seller Portal Order Management v2.0 endpoints:
 *   1. POST https://order-management-api.tcgplayer.com/orders/export?api-version=2.0
 *      → CSV of recent orders; filtered to "Ready to Ship" / unshipped statuses
 *   2. GET  https://order-management-api.tcgplayer.com/orders/{orderNumber}?api-version=2.0
 *      → JSON order detail with exact `products[].skuId`, `productId`, `quantity`, and `name`
 */

import {
  fetchWithRetry, createRateLimiter, cleanCatalogName,
} from "./httpHelpers.js";
import { splitConditionPrinting } from "./pricingApi.js";

const ORDER_MGMT_BASE = "https://order-management-api.tcgplayer.com";
const ordersLimiter   = createRateLimiter({ concurrency: 3, minIntervalMs: 100 });

const UNSHIPPED_STATUS_RE = /ready\s*to\s*ship|unshipped|processing|pending\s*fulfillment/i;

/* ── CSV parser (RFC 4180 quoted fields) ─────────────────────────────────── */

function splitCsvLine(line) {
  const out = [];
  let field = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { field += '"'; i++; }
      else inQ = !inQ;
    } else if (c === "," && !inQ) {
      out.push(field);
      field = "";
    } else {
      field += c;
    }
  }
  out.push(field);
  return out;
}

/**
 * Parses the CSV returned by
 * POST https://order-management-api.tcgplayer.com/orders/export?api-version=2.0
 *
 * Columns:
 *   Order #,Buyer Name,Order Date,Status,Shipping Type,Product Amt,Shipping Amt,Total Amt,Buyer Paid,Carrier Information
 *
 * Returns only unshipped ("Ready to Ship") order summaries.
 */
export function parseOrderExportCSV(csvText) {
  const lines = String(csvText || "").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length < 2) return [];

  const headers = splitCsvLine(lines[0]).map(h => h.trim().toLowerCase());
  const iOrder  = headers.indexOf("order #");
  const iBuyer  = headers.indexOf("buyer name");
  const iDate   = headers.indexOf("order date");
  const iStatus = headers.indexOf("status");
  const iTotal  = headers.indexOf("total amt");

  if (iOrder < 0 || iStatus < 0) return [];

  const ready = [];
  for (let n = 1; n < lines.length; n++) {
    const raw = lines[n].trim();
    if (!raw) continue;
    const cols   = splitCsvLine(raw);
    const status = (cols[iStatus] || "").trim();
    if (!UNSHIPPED_STATUS_RE.test(status)) continue;

    const orderNumber = (cols[iOrder] || "").trim();
    if (!orderNumber) continue;

    ready.push({
      orderNumber,
      buyerName: iBuyer >= 0 ? (cols[iBuyer] || "").trim() : "",
      orderDate: iDate  >= 0 ? (cols[iDate]  || "").trim() : "",
      status,
      totalAmt:  iTotal >= 0 ? (parseFloat(cols[iTotal]) || 0) : 0,
    });
  }
  return ready;
}

/* ── Order detail product parser (/orders/{orderNumber}?api-version=2.0) ─── */

/**
 * Parses a product entry from GET /orders/{orderNumber}?api-version=2.0:
 *   {
 *     name: "One Piece Card Game - One Piece Promotion Cards: DON!! Card (World United) (Nami) - Near Mint Foil",
 *     quantity: 1,
 *     productId: "735329",
 *     skuId: "9679402",
 *     unitPrice: 6.31
 *   }
 */
export function parseOrderDetailProduct(prod, orderNumber, buyerName = "") {
  const qty = Number(prod?.quantity ?? 0) || 0;
  if (qty <= 0) return null;

  const skuId     = parseInt(prod?.skuId, 10) || 0;
  const productId = parseInt(prod?.productId, 10) || 0;
  const fullName  = String(prod?.name || "").trim();
  if (!skuId && !fullName) return null;

  // Format: "<ProductLine> - <SetName>: <ProductName> - <Condition [Printing]>"
  let productLine    = "";
  let setName        = "";
  let rawProductName = fullName;
  let condition      = "Near Mint";
  let foilType       = "Normal";

  const lastDash = fullName.lastIndexOf(" - ");
  let mainPart = fullName;
  if (lastDash > 0) {
    const condSuffix = fullName.slice(lastDash + 3).trim();
    const split = splitConditionPrinting(condSuffix);
    condition = split.condition;
    foilType  = split.foilType;
    mainPart  = fullName.slice(0, lastDash).trim();
  }

  const firstDash = mainPart.indexOf(" - ");
  let setAndCard = mainPart;
  if (firstDash > 0) {
    productLine = mainPart.slice(0, firstDash).trim();
    setAndCard  = mainPart.slice(firstDash + 3).trim();
  }

  const lastColon = setAndCard.lastIndexOf(": ");
  if (lastColon > 0) {
    setName        = setAndCard.slice(0, lastColon).trim();
    rawProductName = setAndCard.slice(lastColon + 2).trim();
  } else {
    rawProductName = setAndCard;
  }

  const cardName = cleanCatalogName(rawProductName, "") || rawProductName;

  return {
    skuId,
    productId,
    cardName,
    rawProductName,
    number:      "",
    setName,
    productLine,
    condition,
    foilType,
    qty,
    unitPrice:   Number(prod?.unitPrice) || 0,
    orderNumber: String(orderNumber || "Online"),
    buyerName:   String(buyerName || ""),
  };
}

async function fetchOrderLineItems(orderNumber, buyerName = "", { signal = null } = {}) {
  try {
    const r = await fetchWithRetry(
      `${ORDER_MGMT_BASE}/orders/${encodeURIComponent(orderNumber)}?api-version=2.0`,
      {
        credentials: "include",
        headers:     { "Accept": "application/json, text/plain, */*" },
      },
      { timeoutMs: 10_000, maxRetries: 1, signal, limiter: ordersLimiter }
    );
    if (!r.ok) return [];
    const data = await r.json().catch(() => null);
    if (!data || !Array.isArray(data.products)) return [];
    const items = [];
    for (const prod of data.products) {
      const parsed = parseOrderDetailProduct(prod, orderNumber, data.buyerName || buyerName);
      if (parsed) items.push(parsed);
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * Fetches currently unshipped ("Ready to Ship") Seller Portal orders via:
 *   1. POST https://order-management-api.tcgplayer.com/orders/export?api-version=2.0
 *   2. GET  https://order-management-api.tcgplayer.com/orders/{orderNumber}?api-version=2.0
 *
 * Returns: { ok, orders, items, orderCount, source, reason, authFailed }
 */
export async function fetchUnshippedOnlineOrders(sellerKey = "", { signal = null } = {}) {
  const key = String(sellerKey || "").trim();
  if (!key) {
    return {
      ok:         false,
      orders:     [],
      items:      [],
      orderCount: 0,
      source:     "none",
      authFailed: false,
      reason:     "TCGplayer seller key not set (check Settings or open Seller Portal)",
    };
  }

  const tzOffsetHours = -Math.round(new Date().getTimezoneOffset() / 60);
  const url = `${ORDER_MGMT_BASE}/orders/export?api-version=2.0`;

  let csvText = "";
  try {
    const r = await fetchWithRetry(
      url,
      {
        method:      "POST",
        credentials: "include",
        headers: {
          "Accept":       "application/json, text/plain, */*",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          searchOrdersRequestModel: {
            searchRange: "LastThreeMonths",
            filters:     { sellerKey: key },
            sortBy:      [{ sortingType: "orderDate", direction: "descending" }],
            from:        0,
            size:        1000,
          },
          timezoneOffset: tzOffsetHours,
        }),
      },
      { timeoutMs: 15_000, maxRetries: 1, signal, limiter: ordersLimiter }
    );

    if (r.status === 401 || r.status === 403) {
      return {
        ok:         false,
        orders:     [],
        items:      [],
        orderCount: 0,
        source:     "none",
        authFailed: true,
        reason:     `HTTP ${r.status} from orders export`,
      };
    }
    if (!r.ok) {
      return {
        ok:         false,
        orders:     [],
        items:      [],
        orderCount: 0,
        source:     "none",
        authFailed: false,
        reason:     `Orders export failed (HTTP ${r.status})`,
      };
    }
    csvText = await r.text();
  } catch (err) {
    return {
      ok:         false,
      orders:     [],
      items:      [],
      orderCount: 0,
      source:     "none",
      authFailed: false,
      reason:     err?.message || "Network error fetching orders export",
    };
  }

  const readyOrders = parseOrderExportCSV(csvText);
  if (readyOrders.length === 0) {
    return {
      ok:         true,
      orders:     [],
      items:      [],
      orderCount: 0,
      source:     "live",
      authFailed: false,
      reason:     "",
    };
  }

  // Fetch exact SKU line items for each Ready-to-Ship order in parallel (rate-limited, capped at 40)
  const itemLists = await Promise.all(
    readyOrders.slice(0, 40).map(ord => fetchOrderLineItems(ord.orderNumber, ord.buyerName, { signal }))
  );
  const items = itemLists.flat();

  return {
    ok:         true,
    orders:     readyOrders,
    items,
    orderCount: readyOrders.length,
    source:     "live",
    authFailed: false,
    reason:     "",
  };
}
