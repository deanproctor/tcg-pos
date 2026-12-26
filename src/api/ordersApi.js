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
import { TOTAL_FEE_PERCENTAGE, TCG_FLAT_FEE } from "./repriceEngine.js";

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
 * Parses every row of the CSV returned by
 * POST https://order-management-api.tcgplayer.com/orders/export?api-version=2.0
 */
export function parseAllOrdersExportCSV(csvText) {
  const lines = String(csvText || "").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length < 2) return [];

  const headers = splitCsvLine(lines[0]).map(h => h.trim().toLowerCase());
  const iOrder  = headers.indexOf("order #");
  const iBuyer  = headers.indexOf("buyer name");
  const iDate   = headers.indexOf("order date");
  const iStatus = headers.indexOf("status");
  const iProd   = headers.indexOf("product amt");
  const iShip   = headers.indexOf("shipping amt");
  const iTotal  = headers.indexOf("total amt");

  if (iOrder < 0 || iStatus < 0) return [];

  const all = [];
  for (let n = 1; n < lines.length; n++) {
    const raw = lines[n].trim();
    if (!raw) continue;
    const cols        = splitCsvLine(raw);
    const status      = (cols[iStatus] || "").trim();
    const orderNumber = (cols[iOrder] || "").trim();
    if (!orderNumber) continue;

    all.push({
      orderNumber,
      buyerName:   iBuyer >= 0 ? (cols[iBuyer] || "").trim() : "",
      orderDate:   iDate  >= 0 ? (cols[iDate]  || "").trim() : "",
      status,
      productAmt:  iProd  >= 0 ? (parseFloat(cols[iProd])  || 0) : 0,
      shippingAmt: iShip  >= 0 ? (parseFloat(cols[iShip])  || 0) : 0,
      totalAmt:    iTotal >= 0 ? (parseFloat(cols[iTotal]) || 0) : 0,
    });
  }
  return all;
}

/**
 * Returns only unshipped ("Ready to Ship") order summaries from an export CSV.
 */
export function parseOrderExportCSV(csvText) {
  return parseAllOrdersExportCSV(csvText).filter(o => UNSHIPPED_STATUS_RE.test(o.status));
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

  // Extract the collector number that TCGplayer appends to the product name
  // before the condition suffix, e.g. "Xander's Lounge - 260" or "Plains (251)".
  let number = "";
  const mp  = rawProductName.match(/\((\d[\d/]*)\)\s*$/);
  // Allow single-digit trailing numbers ([\d/]* not +) and #-prefixed alphanumeric IDs
  const md  = !mp ? rawProductName.match(/ - #?(\d[\d/]*)\s*$/) : null;
  const mda = !mp && !md ? rawProductName.match(/ - #([A-Za-z]\w*[-/]\w+)\s*$/) : null;
  if (mp)  number = mp[1];
  else if (md)  number = md[1];
  else if (mda) number = mda[1];

  const cardName = cleanCatalogName(rawProductName, number) || rawProductName;

  return {
    skuId,
    productId,
    cardName,
    rawProductName,
    number,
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

async function fetchOrdersExportCsvText(sellerKey = "", {
  searchRange = "LastThreeMonths",
  from        = 0,
  size        = 1000,
  signal      = null,
} = {}) {
  const key = String(sellerKey || "").trim();
  if (!key) {
    return { ok: false, csvText: "", authFailed: false, reason: "TCGplayer seller key not set (check Settings or open Seller Portal)" };
  }

  const tzOffsetHours = -Math.round(new Date().getTimezoneOffset() / 60);
  const url = `${ORDER_MGMT_BASE}/orders/export?api-version=2.0`;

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
            searchRange,
            filters:     { sellerKey: key },
            sortBy:      [{ sortingType: "orderDate", direction: "descending" }],
            from,
            size,
          },
          timezoneOffset: tzOffsetHours,
        }),
      },
      { timeoutMs: 15_000, maxRetries: 1, signal, limiter: ordersLimiter }
    );

    if (r.status === 401 || r.status === 403) {
      return { ok: false, csvText: "", authFailed: true, reason: `HTTP ${r.status} from orders export` };
    }
    if (!r.ok) {
      return { ok: false, csvText: "", authFailed: false, reason: `Orders export failed (HTTP ${r.status})` };
    }
    return { ok: true, csvText: await r.text(), authFailed: false, reason: "" };
  } catch (err) {
    return {
      ok:         false,
      csvText:    "",
      authFailed: false,
      reason:     err?.message || "Network error fetching orders export",
    };
  }
}

/**
 * Lightweight count of currently unshipped ("Ready to Ship") orders from the
 * Seller Portal export CSV (single request, no per-order detail calls).
 */
export async function fetchUnshippedOrderCount(sellerKey = "", { signal = null } = {}) {
  const exp = await fetchOrdersExportCsvText(sellerKey, {
    searchRange: "LastThreeMonths",
    from:        0,
    size:        1000,
    signal,
  });
  if (!exp.ok) {
    return {
      ok:         false,
      count:      0,
      authFailed: exp.authFailed,
      reason:     exp.reason,
    };
  }
  return {
    ok:         true,
    count:      parseOrderExportCSV(exp.csvText).length,
    authFailed: false,
    reason:     "",
  };
}

/**
 * Fetches currently unshipped ("Ready to Ship") Seller Portal orders.
 * Returns: { ok, orders, items, orderCount, source, reason, authFailed }
 */
export async function fetchUnshippedOnlineOrders(sellerKey = "", { signal = null } = {}) {
  const exp = await fetchOrdersExportCsvText(sellerKey, { signal });
  if (!exp.ok) {
    return {
      ok:         false,
      orders:     [],
      items:      [],
      orderCount: 0,
      source:     "none",
      authFailed: exp.authFailed,
      reason:     exp.reason,
    };
  }

  const readyOrders = parseOrderExportCSV(exp.csvText);
  if (readyOrders.length === 0) {
    return { ok: true, orders: [], items: [], orderCount: 0, source: "live", authFailed: false, reason: "" };
  }

  // Line items are NOT fetched here — they are hydrated lazily via
  // fetchOrderLineItemsAll so there is no cap and page load is not blocked.
  return {
    ok:         true,
    orders:     readyOrders,
    items:      [],
    orderCount: readyOrders.length,
    source:     "live",
    authFailed: false,
    reason:     "",
  };
}

/**
 * Progressively fetch line items for every order in `orders`, calling
 * `onItemsFetched(items, done, total)` as each one resolves.  Concurrency
 * is managed by ordersLimiter (defined on fetchOrderLineItems).  Passes
 * `signal` through so callers can cancel in-flight requests.
 */
export async function fetchOrderLineItemsAll(orders, { onItemsFetched = null, signal = null } = {}) {
  const total = orders.length;
  let done = 0;
  await Promise.all(
    orders.map(async ord => {
      const items = await fetchOrderLineItems(ord.orderNumber, ord.buyerName, { signal });
      done += 1;
      if (!signal?.aborted) onItemsFetched?.(items, done, total);
    })
  );
}

function normalizeOrderIsoDate(orderDateStr) {
  const ts = Date.parse(String(orderDateStr || "").trim());
  if (Number.isNaN(ts)) return String(orderDateStr || "").trim();
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Serializes one order + its parsed line items into `Online Sales` tab rows.
 * Order-level shipping, estimated TCG fees, and estimated net payout are written
 * on row 0 of each order so column sums and order counts stay exact.
 */
/**
 * Builds a single-row "stub" for a cancelled or refunded order.
 * Stored in the Online Sales tab so the Summary sheet can count them by date.
 * Columns D-Q are intentionally blank so they are excluded from all revenue
 * and fee SUMIFS (which gate on Q!="" for active orders).
 */
export function buildCancelledOrderStub(order) {
  const dateStr = normalizeOrderIsoDate(order.orderDate);
  return [
    dateStr,                              // A: Date
    String(order.orderNumber || ""),      // B: Order #
    String(order.status      || "Cancelled"), // C: Status  ← used for COUNTIFS
    "TCGplayer",                          // D: Channel
    "", "", "", "", "", "",               // E-J
    "", "", "", "", "", "", "",           // K-Q
  ];
}

/**
 * Builds full product-line rows for a cancelled or refunded order.
 *
 * Structurally identical to buildOnlineOrderRows, but with one key difference:
 * Type (column J, index 9) is intentionally left blank.  Every SUMIFS/SUMPRODUCT
 * formula in the Summary tab that totals revenue filters by J = "Single" or
 * J = "Sealed" (or the wildcard J="*" which only matches non-empty strings), so
 * blank-J rows are naturally excluded from all revenue totals.  The only formula
 * that could inadvertently pick up M values without a J gate is "30d Online Gross",
 * which sheetsAnalytics.js now guards with ISERROR(FIND("Canc",C)).
 *
 * Falls back to buildCancelledOrderStub when items is empty (API returned nothing
 * for this order — too old, rate-limited, etc.).
 */
export function buildCancelledOrderRows(order, items) {
  if (!Array.isArray(items) || !items.length) return [buildCancelledOrderStub(order)];
  const dateStr  = normalizeOrderIsoDate(order.orderDate);
  const shipAmt  = +(Number(order.shippingAmt) || 0).toFixed(2);
  const totalAmt = +(Number(order.totalAmt)    || 0).toFixed(2);
  const estFees  = +((totalAmt * TOTAL_FEE_PERCENTAGE) + TCG_FLAT_FEE).toFixed(2);
  const estNet   = +(totalAmt - estFees).toFixed(2);

  return items.map((item, idx) => {
    const lineTotal = +((Number(item.unitPrice) || 0) * (Number(item.qty) || 0)).toFixed(2);
    return [
      dateStr,
      String(order.orderNumber || ""),
      String(order.status || "Cancelled"),
      "TCGplayer",
      String(item.productLine || ""),
      String(item.rawProductName || item.cardName || ""),
      String(item.setName || ""),
      String(item.condition || ""),
      String(item.foilType || "Normal"),
      "",                              // J: Type — blank so J-filtered SUMIFS exclude these rows
      Number(item.qty) || 0,
      +(Number(item.unitPrice) || 0).toFixed(2),
      lineTotal,
      item.skuId || "",
      idx === 0 ? shipAmt : "",
      idx === 0 ? estFees : "",
      idx === 0 ? estNet  : "",
    ];
  });
}

export function buildOnlineOrderRows(order, items) {
  if (!Array.isArray(items) || !items.length) return [];
  const dateStr  = normalizeOrderIsoDate(order.orderDate);
  const shipAmt  = +(Number(order.shippingAmt) || 0).toFixed(2);
  const totalAmt = +(Number(order.totalAmt) || 0).toFixed(2);
  const estFees  = +((totalAmt * TOTAL_FEE_PERCENTAGE) + TCG_FLAT_FEE).toFixed(2);
  const estNet   = +(totalAmt - estFees).toFixed(2);

  return items.map((item, idx) => {
    const isSealed = /-\s*unopened$/i.test(String(item.rawProductName || "").trim())
      || String(item.condition || "").toLowerCase() === "unopened";
    const lineTotal = +((Number(item.unitPrice) || 0) * (Number(item.qty) || 0)).toFixed(2);
    return [
      dateStr,
      String(order.orderNumber || ""),
      String(order.status || ""),
      "TCGplayer",
      String(item.productLine || ""),
      String(item.rawProductName || item.cardName || ""),
      String(item.setName || ""),
      String(item.condition || ""),
      String(item.foilType || "Normal"),
      isSealed ? "Sealed" : "Single",
      Number(item.qty) || 0,
      +(Number(item.unitPrice) || 0).toFixed(2),
      lineTotal,
      item.skuId || "",
      idx === 0 ? shipAmt : "",
      idx === 0 ? estFees : "",
      idx === 0 ? estNet  : "",
    ];
  });
}

/**
 * Fetches active online orders for `searchRange` ("LastThreeMonths" or "LastTwoYears"),
 * paginating the export endpoint when >1,000 rows exist, skips cancelled/refunded
 * and any `Order #` already present in `existingOrderNumbers`, fetches line-item
 * details in sequential batches (checkpointing via `onBatch` when provided),
 * and returns formatted rows / totals for the `Online Sales` tab.
 */
export async function fetchOnlineOrdersForSync(sellerKey = "", {
  existingOrderNumbers = new Set(),
  searchRange          = "LastThreeMonths",
  onProgress           = null,
  onBatch              = null,
  batchSize            = 100,
  signal               = null,
} = {}) {
  const PAGE_SIZE = 1000;
  const MAX_PAGES = 20;
  const seenOrderNumbers = new Set();
  const allUniqueOrders  = [];

  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE;
    // eslint-disable-next-line no-await-in-loop
    const exp = await fetchOrdersExportCsvText(sellerKey, {
      searchRange,
      from,
      size: PAGE_SIZE,
      signal,
    });
    if (!exp.ok) {
      return {
        ok:                false,
        totalActiveOrders: 0,
        skippedExisting:   0,
        newOrdersCount:    0,
        rows:              [],
        totalRowsCount:    0,
        authFailed:        exp.authFailed,
        reason:            exp.reason,
      };
    }

    const rawPageOrders = parseAllOrdersExportCSV(exp.csvText);
    let newUniqueOnPage = 0;
    for (const ord of rawPageOrders) {
      if (!seenOrderNumbers.has(ord.orderNumber)) {
        seenOrderNumbers.add(ord.orderNumber);
        allUniqueOrders.push(ord);
        newUniqueOnPage++;
      }
    }

    onProgress?.({ phase: "export", page: page + 1, fetched: allUniqueOrders.length });

    // Stop if this page wasn't full or the server returned no new orders (e.g. ignored `from`)
    if (rawPageOrders.length < PAGE_SIZE || newUniqueOnPage === 0) break;
  }

  const allActive    = allUniqueOrders.filter(o => !/cancel|refund/i.test(o.status));
  const allCancelled = allUniqueOrders.filter(o =>  /cancel|refund/i.test(o.status));
  const pending      = allActive.filter(o => !existingOrderNumbers.has(o.orderNumber));
  const skippedExisting = allActive.length - pending.length;

  // Build rows for cancelled/refunded orders not yet in the sheet.
  // For each one we try to fetch line items from the order-detail API; if that
  // succeeds we write full product rows (Type column J intentionally blank so they
  // are excluded from all revenue SUMIFS that filter on J).  If the API returns
  // nothing (order too old, rate-limited, etc.) we fall back to a stub row.
  const newCancelledOrders  = allCancelled.filter(o => !existingOrderNumbers.has(o.orderNumber));
  const cancelledRowArrays  = await Promise.all(
    newCancelledOrders.map(async ord => {
      const items = await fetchOrderLineItems(ord.orderNumber, ord.buyerName, { signal });
      return items.length > 0
        ? buildCancelledOrderRows(ord, items)
        : [buildCancelledOrderStub(ord)];
    })
  );
  const cancelledStubs = cancelledRowArrays.flat();

  // Sort oldest -> newest so Google Sheet grows chronologically
  pending.sort((a, b) => (Date.parse(a.orderDate) || 0) - (Date.parse(b.orderDate) || 0));

  let done = 0;
  const total = pending.length;
  onProgress?.({ phase: "details", done: 0, total, skippedExisting });

  const step = Math.max(1, batchSize);
  const allRows = [];
  let totalRowsCount = 0;

  for (let i = 0; i < pending.length; i += step) {
    const chunk = pending.slice(i, i + step);
    // eslint-disable-next-line no-await-in-loop
    const chunkRowArrays = await Promise.all(chunk.map(async ord => {
      const items = await fetchOrderLineItems(ord.orderNumber, ord.buyerName, { signal });
      done++;
      onProgress?.({ phase: "details", done, total, skippedExisting });
      return buildOnlineOrderRows(ord, items);
    }));

    const chunkRows = chunkRowArrays.flat();
    totalRowsCount += chunkRows.length;

    if (onBatch) {
      if (chunkRows.length > 0) {
        // eslint-disable-next-line no-await-in-loop
        await onBatch(chunkRows, { ordersDone: done, totalOrders: total });
      }
    } else {
      allRows.push(...chunkRows);
    }
  }

  return {
    ok:                true,
    totalActiveOrders: allActive.length,
    skippedExisting,
    newOrdersCount:    pending.length,
    rows:              allRows,
    totalRowsCount,
    cancelledStubs,
    authFailed:        false,
    reason:            "",
  };
}
