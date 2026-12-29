import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installBrowserEnv } from "./helpers/env.js";

const env = installBrowserEnv();

const {
  parseAllOrdersExportCSV,
  parseOrderExportCSV,
  parseOrderDetailProduct,
  buildOnlineOrderRows,
  buildCancelledOrderStub,
  buildCancelledOrderRows,
} = await import("../../src/api/ordersApi.js");
const { app, state, el, hooks } = await import("../../src/ui/posState.js");
const {
  getOrderConflict,
  sortOrderItems,
  refreshUnshippedOrders,
  startOrdersPolling,
  renderOrdersModalBody,
  buildOrdersPrintHtml,
  toggleOrderPulled,
  toggleOrderCollapsed,
  setAllOrdersCollapsed,
} = await import("../../src/ui/orderConflicts.js");

el.ordersRefreshBtn = env.getOrCreateEl("orders-refresh-btn");
el.ordersModal = env.getOrCreateEl("orders-modal");
el.ordersModalStatus = env.getOrCreateEl("orders-modal-status");
el.ordersModalList = env.getOrCreateEl("orders-modal-list");
el.ordersModalError = env.getOrCreateEl("orders-modal-error");
el.ordersBtn = env.getOrCreateEl("orders-btn");
el.ordersBadge = env.getOrCreateEl("orders-badge");
el.ordersSortSelect = env.getOrCreateEl("orders-sort-select");
el.ordersSearch = env.getOrCreateEl("orders-search");
el.ordersPulledCount = env.getOrCreateEl("orders-pulled-count");
el.ordersResetPulledBtn = env.getOrCreateEl("orders-reset-pulled-btn");
el.ordersCollapseAllBtn = env.getOrCreateEl("orders-collapse-all-btn");
el.ordersPrintBtn = env.getOrCreateEl("orders-print-btn");

const ORDERS_CSV = "\uFEFF" + [
  "Order #,Buyer Name,Order Date,Status,Product Amt,Shipping Amt,Total Amt",
  "ORD-100,Alice,2026-04-01,Ready to Ship,10.00,1.31,11.31",
  "ORD-101,Bob,2026-04-02,Shipped,5.00,0.00,5.00",
  "ORD-102,Carol,2026-04-03,Cancelled,8.00,0.00,8.00",
].join("\n");

beforeEach(() => {
  env.resetAll();
  app.sessionOk = true;
  app.isCheckingOut = false;
  app.inventory = new Map();
  app.settingsCfg = { ...app.settingsCfg, posSellerKey: "seller-123" };
  app.unshippedOrders = {
    items: [],
    orders: [],
    orderCount: 0,
    bySku: new Map(),
    byName: new Map(),
    source: "none",
    syncedAt: 0,
    error: "",
  };
  state.cart = [];
  hooks.loadInventory = async () => ({ ok: true });
  hooks.markSessionExpired = () => { app.sessionOk = false; };
});

describe("ordersApi parsers & builders", () => {
  it("parseAllOrdersExportCSV and parseOrderExportCSV handle BOM and filter Ready to Ship", () => {
    const all = parseAllOrdersExportCSV(ORDERS_CSV);
    assert.equal(all.length, 3);
    assert.equal(all[0].orderNumber, "ORD-100");
    assert.equal(all[0].totalAmt, 11.31);

    const unshipped = parseOrderExportCSV(ORDERS_CSV);
    assert.equal(unshipped.length, 1);
    assert.equal(unshipped[0].orderNumber, "ORD-100");
  });

  it("parseOrderDetailProduct splits product line, set, card name, condition, and foil", () => {
    const item = parseOrderDetailProduct({
      name: "Magic - Modern Horizons 3: Lightning Bolt - Near Mint Foil",
      quantity: 2,
      productId: "555111",
      skuId: "999222",
      unitPrice: 3.5,
    }, "ORD-100", "Alice");

    assert.ok(item);
    assert.equal(item.productLine, "Magic");
    assert.equal(item.setName, "Modern Horizons 3");
    assert.equal(item.condition, "Near Mint");
    assert.equal(item.foilType, "Foil");
    assert.equal(item.qty, 2);
    assert.equal(item.skuId, 999222);
    assert.equal(item.productId, 555111);
    assert.equal(parseOrderDetailProduct({ name: "Zero", quantity: 0 }, "ORD-100"), null);
  });

  it("buildOnlineOrderRows puts shipping/fees/net only on row 0 and marks Sealed", () => {
    const order = { orderNumber: "ORD-100", orderDate: "2026-04-01", status: "Shipped", shippingAmt: 1.31, totalAmt: 11.31 };
    const rows = buildOnlineOrderRows(order, [
      { productLine: "Magic", rawProductName: "Lightning Bolt", setName: "MH3", condition: "Near Mint", foilType: "Normal", qty: 1, unitPrice: 5.0, skuId: 11 },
      { productLine: "Magic", rawProductName: "MH3 Box - Unopened", setName: "MH3", condition: "Unopened", foilType: "Normal", qty: 1, unitPrice: 5.0, skuId: 12 },
    ]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0][9], "Single");
    assert.equal(rows[0][14], 1.31);
    assert.equal(rows[1][9], "Sealed");
    assert.equal(rows[1][14], "");
  });

  it("buildCancelledOrderStub & buildCancelledOrderRows leave Type col J blank", () => {
    const order = { orderNumber: "ORD-102", orderDate: "2026-04-03", status: "Cancelled", shippingAmt: 0, totalAmt: 8.0 };
    const stub = buildCancelledOrderStub(order);
    assert.equal(stub.length, 17);
    assert.equal(stub[2], "Cancelled");
    assert.equal(stub[9], "");

    const rows = buildCancelledOrderRows(order, [
      { productLine: "Magic", cardName: "Shock", setName: "M21", condition: "Near Mint", foilType: "Normal", qty: 1, unitPrice: 8.0, skuId: 33 },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0][9], "");
    assert.deepEqual(buildCancelledOrderRows(order, []), [stub]);
  });
});

describe("orderConflicts", () => {
  it("getOrderConflict matches directly by SKU and falls back to card identity", () => {
    app.unshippedOrders = {
      source: "live",
      items: [{ orderNumber: "ORD-1", skuId: 500, qty: 2, cardName: "Sol Ring" }],
      orders: [],
      orderCount: 1,
      bySku: new Map([["500", { qty: 2, orderNumbers: new Set(["ORD-1"]) }]]),
      byName: new Map([["sol ring", [{ qty: 1, orderNumber: "ORD-2", productLine: "Magic", number: "100", condition: "Near Mint", foilType: "Normal", setName: "CMM" }]]]),
    };

    const skuHit = getOrderConflict({ name: "Sol Ring", baseSku: 500 });
    assert.equal(skuHit.reservedQty, 2);
    assert.deepEqual(skuHit.orderNumbers, ["ORD-1"]);

    const nameHit = getOrderConflict({
      name: "Sol Ring", baseSku: 0, productLine: "Magic",
      num: "100", condition: "Near Mint", foilType: "Normal", setName: "CMM",
    });
    assert.equal(nameHit.reservedQty, 1);
    assert.deepEqual(nameHit.orderNumbers, ["ORD-2"]);
  });

  it("sortOrderItems preserves order grouping in 'order' mode", () => {
    const items = [
      { orderNumber: "B", cardName: "Zebra", skuId: 1 },
      { orderNumber: "A", cardName: "Alpha", skuId: 2 },
      { orderNumber: "B", cardName: "Apple", skuId: 3 },
    ];
    const sorted = sortOrderItems(items, { sortMode: "order" });
    assert.deepEqual(sorted.map(i => i.orderNumber), ["B", "B", "A"]);
  });

  it("refreshUnshippedOrders reuses already-hydrated items and silently refreshes inventory when orders change", async () => {
    let silentInvCalls = 0;
    let detailFetches = 0;
    hooks.loadInventory = async opts => {
      if (opts?.silent) silentInvCalls++;
      return { ok: true };
    };

    app.unshippedOrders = {
      source: "live",
      orders: [{ orderNumber: "ORD-100", buyerName: "Alice", orderDate: "2026-04-01", status: "Ready to Ship" }],
      items: [{ orderNumber: "ORD-100", skuId: 111, cardName: "Bolt", qty: 1 }],
      orderCount: 1,
      bySku: new Map(),
      byName: new Map(),
      syncedAt: Date.now() - 10_000,
      error: "",
    };

    env.setFetch(async url => {
      const s = String(url);
      if (s.includes("/orders/export")) {
        return new Response(
          "Order #,Buyer Name,Order Date,Status,Product Amt,Shipping Amt,Total Amt\n" +
          "ORD-100,Alice,2026-04-01,Ready to Ship,5.00,0,5.00\n" +
          "ORD-200,Bob,2026-04-02,Ready to Ship,8.00,0,8.00\n",
          { status: 200, headers: { "Content-Type": "text/csv" } }
        );
      }
      if (s.includes("/orders/ORD-200")) {
        detailFetches++;
        return new Response(JSON.stringify({
          products: [{ name: "Magic - MH3: Island - Near Mint", quantity: 1, productId: "1", skuId: "222", unitPrice: 1.0 }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 200 });
    });

    await refreshUnshippedOrders({ forceFull: false });
    await new Promise(r => setTimeout(r, 250));

    assert.equal(detailFetches, 1, "should only hydrate the newly arrived order ORD-200");
    assert.equal(silentInvCalls, 1, "should trigger silent inventory refresh when order set changes");
    assert.equal(app.unshippedOrders.orderCount, 2);
    assert.ok(app.unshippedOrders.items.some(it => it.orderNumber === "ORD-100"));
    assert.ok(app.unshippedOrders.items.some(it => it.orderNumber === "ORD-200"));
  });

  it("refreshUnshippedOrders marks session expired on auth failure and startOrdersPolling runs while hidden", async () => {
    let expired = false;
    hooks.markSessionExpired = () => { expired = true; };

    env.setFetch(async () => new Response("Unauthorized", { status: 401 }));
    await refreshUnshippedOrders({ forceFull: true });
    assert.equal(expired, true);

    env.setHidden(true);
    env.intervals.length = 0;
    startOrdersPolling();
    assert.equal(env.intervals.length, 1);
  });

  it("supports marking an entire order as pulled and collapsing/expanding orders", () => {
    el.ordersSortSelect.value = "order";
    el.ordersSearch.value = "";
    app.unshippedOrders = {
      source: "live",
      orderCount: 2,
      totalUnits: 4,
      orders: [
        { orderNumber: "ORD-A", buyerName: "Alice", orderDate: "2026-04-01", status: "Ready to Ship" },
        { orderNumber: "ORD-B", buyerName: "Bob", orderDate: "2026-04-02", status: "Ready to Ship" },
      ],
      items: [
        { orderNumber: "ORD-A", buyerName: "Alice", skuId: 11, productId: 101, cardName: "Bolt", qty: 2, condition: "Near Mint", foilType: "Normal" },
        { orderNumber: "ORD-A", buyerName: "Alice", skuId: 12, productId: 102, cardName: "Shock", qty: 1, condition: "Near Mint", foilType: "Normal" },
        { orderNumber: "ORD-B", buyerName: "Bob", skuId: 21, productId: 201, cardName: "Island", qty: 1, condition: "Near Mint", foilType: "Normal" },
      ],
      bySku: new Map(),
      byName: new Map(),
      syncedAt: Date.now(),
      error: "",
    };

    renderOrdersModalBody();
    assert.equal(el.ordersCollapseAllBtn.hidden, false);
    assert.equal(el.ordersCollapseAllBtn.textContent, "Collapse All");
    assert.ok(el.ordersModalList.innerHTML.includes('data-order-pull-all="ORD-A"'));
    assert.ok(el.ordersModalList.innerHTML.includes('data-order-toggle="ORD-A"'));
    assert.equal(el.ordersPulledCount.textContent, "0 / 3 pulled");

    // Mark entire ORD-A pulled
    assert.equal(toggleOrderPulled("ORD-A", true), 2);
    assert.equal(el.ordersPulledCount.textContent, "2 / 3 pulled");
    assert.equal(el.ordersResetPulledBtn.hidden, false);
    assert.ok(el.ordersModalList.innerHTML.includes("orders-modal-order-hdr--pulled"));
    assert.ok(el.ordersModalList.innerHTML.includes("✓ Pulled · 3 cards"));
    assert.equal(JSON.parse(sessionStorage.getItem("posPulledOrderItems")).length, 2);

    // Collapse ORD-A — state persists in sessionStorage and renders collapsed class
    assert.equal(toggleOrderCollapsed("ORD-A"), true);
    assert.ok(el.ordersModalList.innerHTML.includes("orders-group-tbody--collapsed"));
    assert.ok(el.ordersModalList.innerHTML.includes('aria-expanded="false"'));
    assert.deepEqual(JSON.parse(sessionStorage.getItem("posCollapsedOrders")), ["ORD-A"]);

    // Unmark ORD-A while still collapsed
    toggleOrderPulled("ORD-A", false);
    assert.equal(el.ordersPulledCount.textContent, "0 / 3 pulled");
    assert.ok(el.ordersModalList.innerHTML.includes("0/2 pulled · 3 cards"));

    // Collapse All / Expand All updates button text and group classes
    setAllOrdersCollapsed(true);
    assert.equal(el.ordersCollapseAllBtn.textContent, "Expand All");
    setAllOrdersCollapsed(false);
    assert.equal(el.ordersCollapseAllBtn.textContent, "Collapse All");
    assert.ok(!el.ordersModalList.innerHTML.includes("orders-group-tbody--collapsed"));

    // Flat sort mode hides Collapse All and omits group headers
    el.ordersSortSelect.value = "color";
    renderOrdersModalBody();
    assert.equal(el.ordersCollapseAllBtn.hidden, true);
    assert.ok(!el.ordersModalList.innerHTML.includes("data-order-pull-all="));
  });

  it("omits pulled cards and fully-pulled orders from buildOrdersPrintHtml", () => {
    el.ordersSortSelect.value = "order";
    el.ordersSearch.value = "";
    app.unshippedOrders = {
      source: "live",
      orderCount: 2,
      totalUnits: 4,
      orders: [
        { orderNumber: "ORD-A", buyerName: "Alice", orderDate: "2026-04-01", status: "Ready to Ship" },
        { orderNumber: "ORD-B", buyerName: "Bob", orderDate: "2026-04-02", status: "Ready to Ship" },
      ],
      items: [
        { orderNumber: "ORD-A", buyerName: "Alice", skuId: 11, productId: 101, cardName: "Bolt", qty: 2, condition: "Near Mint", foilType: "Normal" },
        { orderNumber: "ORD-A", buyerName: "Alice", skuId: 12, productId: 102, cardName: "Shock", qty: 1, condition: "Near Mint", foilType: "Normal" },
        { orderNumber: "ORD-B", buyerName: "Bob", skuId: 21, productId: 201, cardName: "Island", qty: 1, condition: "Near Mint", foilType: "Normal" },
      ],
      bySku: new Map(),
      byName: new Map(),
      syncedAt: Date.now(),
      error: "",
    };

    // Pull entire ORD-A — print sheet should only include ORD-B
    toggleOrderPulled("ORD-A", true);
    assert.equal(el.ordersPrintBtn.disabled, false);
    const groupedHtml = buildOrdersPrintHtml();
    assert.ok(!groupedHtml.includes("ORD-A"));
    assert.ok(!groupedHtml.includes("Bolt"));
    assert.ok(!groupedHtml.includes("Shock"));
    assert.ok(groupedHtml.includes("ORD-B"));
    assert.ok(groupedHtml.includes("Island"));
    assert.ok(groupedHtml.includes("1 order · 1 card remaining"));
    assert.ok(groupedHtml.includes("2 pulled items omitted"));

    // Flat mode also omits pulled items
    el.ordersSortSelect.value = "color";
    const flatHtml = buildOrdersPrintHtml();
    assert.ok(!flatHtml.includes("ORD-A"));
    assert.ok(!flatHtml.includes("Bolt"));
    assert.ok(flatHtml.includes("Island"));

    // Pull remaining order — disables Print and shows all-pulled message
    toggleOrderPulled("ORD-B", true);
    assert.equal(el.ordersPrintBtn.disabled, true);
    assert.ok(buildOrdersPrintHtml().includes("All matching unshipped order items have been marked as pulled."));

    // Unpulling re-enables Print
    toggleOrderPulled("ORD-B", false);
    assert.equal(el.ordersPrintBtn.disabled, false);
  });
});
