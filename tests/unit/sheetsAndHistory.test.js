import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installBrowserEnv } from "./helpers/env.js";

const env = installBrowserEnv();

const {
  SHEETS_RETRY_QUEUE_KEY,
  quoteSheetTab,
  saleToRows,
  computeCustomerBalance,
  enqueueFailedSale,
  enqueueFailedBuy,
  enqueueFailedCreditEntry,
  getPendingSaleQueue,
  flushPendingSaleQueue,
} = await import("../../src/ui/sheetsIntegration.js");
const { buildSummaryGrid, computeSub5CartStats } = await import("../../src/ui/sheetsAnalytics.js");
const {
  parseSortableTimestamp,
  rowToInStoreHit,
  rowToOnlineHit,
  rowToBuyHit,
  groupAndFilterTxns,
} = await import("../../src/ui/historyModal.js");
const { parseOnlineOrderRowsToOrders } = await import("../../src/api/shopifyApi.js");

beforeEach(() => {
  env.resetAll();
});

describe("sheetsIntegration", () => {
  it("quoteSheetTab escapes single quotes", () => {
    assert.equal(quoteSheetTab("In-Store Sales"), "'In-Store Sales'");
    assert.equal(quoteSheetTab("Bob's Tab"), "'Bob''s Tab'");
  });

  it("saleToRows puts credit, tax, total, and customerId only on the first row", () => {
    const rows = saleToRows({
      id: "1700000000000",
      ts: 1700000000000,
      credit: 1.5,
      tax: 0.7,
      total: 10.2,
      customerId: "C123",
      items: [
        { name: "Bolt", set: "MH3", num: "1", foilType: "Normal", condition: "Near Mint", qty: 2, unitPrice: 3.0, sku: 111 },
        { name: "Shock", set: "M21", num: "2", foilType: "Foil", condition: "Lightly Played", qty: 1, unitPrice: 5.0, sku: 222 },
      ],
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[0][10], 6);
    assert.equal(rows[0][12], 1.5);
    assert.equal(rows[0][13], 0.7);
    assert.equal(rows[0][14], 10.2);
    assert.equal(rows[0][15], "C123");
    assert.equal(rows[1][12], "");
    assert.equal(rows[1][15], "");
  });

  it("computeCustomerBalance isolates by customerId and supports legacy name/phone fallback", () => {
    const ledger = [
      { customerId: "C1", name: "Alice", phone: "555-1111", type: "Issue", amount: 20 },
      { customerId: "C1", name: "Alice", phone: "555-1111", type: "Redeem", amount: 5.5 },
      { customerId: "C1", name: "Alice", phone: "555-1111", type: "Adjust", amount: -1.25 },
      { customerId: "C2", name: "Alice Twin", phone: "555-1111", type: "Issue", amount: 100 },
      { customerId: "", name: "Bob", phone: "555-2222", type: "Issue", amount: 10 },
    ];
    assert.equal(computeCustomerBalance(ledger, "Alice", "555-1111", "C1").balance, 13.25);
    assert.equal(computeCustomerBalance(ledger, "Bob", "", "").balance, 10);
  });

  it("enqueue helpers deduplicate records and flushPendingSaleQueue exits cleanly when queue empty", async () => {
    const sale = { id: "S1", ts: Date.now(), items: [{ name: "Sol Ring", qty: 1, unitPrice: 2.0 }] };
    await enqueueFailedSale(sale, "offline");
    await enqueueFailedSale(sale, "offline");
    await enqueueFailedBuy([{ name: "Mox", qty: 1, marketPrice: 50, cashOffer: 25, creditOffer: 35 }], { buyId: "B1" }, "offline");
    await enqueueFailedBuy([{ name: "Mox", qty: 1, marketPrice: 50, cashOffer: 25, creditOffer: 35 }], { buyId: "B1" }, "offline");
    await enqueueFailedCreditEntry({ customerId: "C1", type: "Issue", saleId: "B1", amount: 35 }, "offline");
    await enqueueFailedCreditEntry({ customerId: "C1", type: "Issue", saleId: "B1", amount: 35 }, "offline");

    const q = await getPendingSaleQueue();
    assert.equal(q.length, 3);

    await env.chrome.storage.local.remove(SHEETS_RETRY_QUEUE_KEY);
    const flushEmpty = await flushPendingSaleQueue({ interactive: false });
    assert.deepEqual(flushEmpty, { ok: true, flushed: 0, remaining: 0, needsReauth: false });
  });
});

describe("sheetsAnalytics", () => {
  it("buildSummaryGrid generates formula matrix referencing configured tabs", () => {
    const grid = buildSummaryGrid("POS Sales", new Date("2026-04-01"), "Web Orders");
    assert.ok(Array.isArray(grid) && grid.length >= 20);
    const joined = JSON.stringify(grid);
    assert.ok(joined.includes("'POS Sales'"));
    assert.ok(joined.includes("'Web Orders'"));
  });

  it("computeSub5CartStats excludes cancelled/sealed orders and aggregates qualifying carts", () => {
    const today = new Date().toISOString().slice(0, 10);
    const rows = [
      [today, "O1", "Shipped", "TCGplayer", "Magic", "Card1", "MH3", "NM", "Normal", "Single", 2, 2.00, 4.00, "1", 0],
      [today, "O1", "Shipped", "TCGplayer", "Magic", "Card2", "MH3", "NM", "Normal", "Single", 1, 6.00, 6.00, "2", ""],
      [today, "O2", "Cancelled", "TCGplayer", "Magic", "Card3", "MH3", "NM", "Normal", "", 3, 2.00, 6.00, "3", 0],
      [today, "O3", "Shipped", "TCGplayer", "Magic", "Box", "MH3", "Unopened", "Normal", "Sealed", 1, 4.00, 4.00, "4", 0],
    ];
    const stats = computeSub5CartStats(rows);
    assert.ok(stats && typeof stats === "object");
    assert.equal(stats.sampleSize, 1);
    assert.equal(stats.rawAvgCart, 10);
    assert.equal(stats.avgCart, null, "below 5-order minimum returns null avgCart");

    // With 5+ qualifying free-ship orders, mode becomes free_ship and avgCart is populated
    const enoughRows = [];
    for (let i = 1; i <= 5; i++) {
      enoughRows.push(
        [today, `F${i}`, "Shipped", "TCGplayer", "Magic", "Card1", "MH3", "NM", "Normal", "Single", 2, 2.00, 4.00, "1", 0],
        [today, `F${i}`, "Shipped", "TCGplayer", "Magic", "Card2", "MH3", "NM", "Normal", "Single", 1, 6.00, 6.00, "2", ""],
      );
    }
    const richStats = computeSub5CartStats(enoughRows);
    assert.equal(richStats.mode, "free_ship");
    assert.equal(richStats.avgCart, 10);
  });
});

describe("historyModal & shopifyApi pure helpers", () => {
  it("parseSortableTimestamp prefers numeric epoch saleId and handles ISO date strings", () => {
    assert.equal(parseSortableTimestamp("ignored", "1700000000123"), 1700000000123);
    const isoTs = parseSortableTimestamp("2026-04-15", "ORD-1");
    assert.ok(isoTs > 0);
    assert.equal(parseSortableTimestamp("not-a-date", "ORD-1"), 0);
  });

  it("row mappers and groupAndFilterTxns group, filter by channel, and search text", () => {
    const inStore = rowToInStoreHit(["2026-04-15", "1700000000500", "Lightning Bolt", "MH3", "Modern Horizons 3", "100", "Normal", "Near Mint", "2", "3.00", "6.00", "11", "0", "0", "6.00"], 2);
    const online = rowToOnlineHit(["2026-04-15", "ORD-99", "Shipped", "TCGplayer", "Magic", "Sol Ring", "CMM", "Near Mint", "Normal", "Single", "1", "2.00", "2.00", "22", "1.31", "0.60", "2.71"]);
    const buy = rowToBuyHit(["2026-04-15", "BUY-7", "Black Lotus", "LEA", "Alpha", "232", "Normal", "Near Mint", "1", "100.00", "55.00", "70.00", "33", "Store Credit", "Alice"]);

    assert.equal(buy.unitPrice, 70);
    assert.equal(buy.payoutLabel, "Store Credit");

    const all = groupAndFilterTxns([inStore, online, buy]);
    assert.equal(all.txnList.length, 3);

    const onlyOnline = groupAndFilterTxns([inStore, online, buy], { channelFilter: "online" });
    assert.equal(onlyOnline.txnList.length, 1);
    assert.equal(onlyOnline.txnList[0].saleId, "ORD-99");

    const searched = groupAndFilterTxns([inStore, online, buy], { query: "lotus" });
    assert.equal(searched.txnList.length, 1);
    assert.equal(searched.txnList[0].saleId, "BUY-7");
  });

  it("parseOnlineOrderRowsToOrders groups line items under each orderNumber", () => {
    const orders = parseOnlineOrderRowsToOrders([
      ["2026-04-15", "ORD-1", "Shipped", "TCGplayer", "Magic", "Bolt", "MH3", "Near Mint", "Foil", "Single", "2", "3.00", "6.00", "11", "1.31", "1.00", "6.31"],
      ["2026-04-15", "ORD-1", "Shipped", "TCGplayer", "Magic", "Shock", "M21", "Lightly Played", "Normal", "Single", "1", "1.00", "1.00", "12", "", "", ""],
    ]);
    assert.equal(orders.length, 1);
    assert.equal(orders[0].orderNumber, "ORD-1");
    assert.equal(orders[0].items.length, 2);
    assert.equal(orders[0].shipping, 1.31);
    assert.equal(orders[0].items[0].printing, "Foil");
  });
});
