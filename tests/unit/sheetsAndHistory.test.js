import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installBrowserEnv } from "./helpers/env.js";

const env = installBrowserEnv();

const {
  SHEETS_RETRY_QUEUE_KEY,
  SETTINGS_TAB,
  setSheetConfig,
  quoteSheetTab,
  saleToRows,
  computeCustomerBalance,
  enqueueFailedSale,
  enqueueFailedBuy,
  enqueueFailedCreditEntry,
  getPendingSaleQueue,
  flushPendingSaleQueue,
  settingsToSheetRows,
  sheetRowsToSettings,
  readSharedSettings,
  writeSharedSettings,
} = await import("../../src/ui/sheetsIntegration.js");
const {
  SETTINGS_DEFAULTS,
  LOCAL_ONLY_SETTINGS_KEYS,
  SHARED_SETTINGS_KEYS,
} = await import("../../src/ui/posState.js");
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

describe("shared settings via Google Sheets", () => {
  it("excludes local-only keys and round-trips primitives and nested objects cleanly", () => {
    for (const k of LOCAL_ONLY_SETTINGS_KEYS) {
      assert.equal(SHARED_SETTINGS_KEYS.includes(k), false, `${k} must stay local-only`);
    }
    assert.equal(LOCAL_ONLY_SETTINGS_KEYS.includes("posSheetId"), true);
    assert.equal(LOCAL_ONLY_SETTINGS_KEYS.includes("posScannerCollapsed"), true);
    assert.equal(LOCAL_ONLY_SETTINGS_KEYS.includes("posShopifyClientSecret"), true);

    const sample = {
      ...SETTINGS_DEFAULTS,
      posSheetId: "SECRET-SHEET-ID",
      posShopifyClientSecret: "shpss_secret",
      posTheme: "dark",
      posTaxRate: 8.25,
      posRepriceSkipSealed: false,
      posDefaultFoil: { ...SETTINGS_DEFAULTS.posDefaultFoil, "1": "Foil" },
      posFoilMults: {
        ...SETTINGS_DEFAULTS.posFoilMults,
        "1": { ...SETTINGS_DEFAULTS.posFoilMults["1"], Foil: 1.45 },
      },
    };
    const rows = settingsToSheetRows(sample, {
      sharedKeys: SHARED_SETTINGS_KEYS,
      nowIso: "2026-04-15T12:00:00.000Z",
    });

    assert.deepEqual(rows[0], ["Key", "Value", "Updated At"]);
    const keysWritten = rows.slice(1).map(r => r[0]);
    assert.equal(keysWritten.includes("posSheetId"), false);
    assert.equal(keysWritten.includes("posShopifyClientSecret"), false);
    assert.equal(keysWritten.includes("posScannerCollapsed"), false);

    // Primitives stay human-readable (no extra JSON quotes around strings)
    const themeRow = rows.find(r => r[0] === "posTheme");
    assert.equal(themeRow[1], "dark");
    const taxRow = rows.find(r => r[0] === "posTaxRate");
    assert.equal(taxRow[1], 8.25);
    const skipRow = rows.find(r => r[0] === "posRepriceSkipSealed");
    assert.equal(skipRow[1], false);

    const parsed = sheetRowsToSettings(rows, SETTINGS_DEFAULTS, SHARED_SETTINGS_KEYS);
    assert.equal(parsed.settings.posTheme, "dark");
    assert.equal(parsed.settings.posTaxRate, 8.25);
    assert.equal(parsed.settings.posRepriceSkipSealed, false);
    assert.equal(parsed.settings.posDefaultFoil["1"], "Foil");
    assert.equal(parsed.settings.posFoilMults["1"].Foil, 1.45);
    assert.equal(parsed.settings.posFoilMults["3"].Holofoil, 1.75);
    assert.equal(parsed.updatedAtByKey.posTheme, "2026-04-15T12:00:00.000Z");
  });

  it("coerces manual spreadsheet edits, ignores invalid numbers, and preserves unknown future keys", () => {
    const rows = [
      ["Key", "Value", "Updated At"],
      ["posTaxRate", "8.5", "2026-04-01T00:00:00.000Z"],
      ["posRepriceSkipSealed", "false", "2026-04-01T00:00:00.000Z"],
      ["posBuyCashRate", "not-a-number", "2026-04-01T00:00:00.000Z"],
      ["posSheetId", "should-be-ignored", "2026-04-01T00:00:00.000Z"],
      ["posFutureSetting", "abc", "2026-04-02T00:00:00.000Z"],
    ];
    const parsed = sheetRowsToSettings(rows, SETTINGS_DEFAULTS, SHARED_SETTINGS_KEYS);
    assert.equal(parsed.settings.posTaxRate, 8.5);
    assert.equal(parsed.settings.posRepriceSkipSealed, false);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.settings, "posBuyCashRate"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.settings, "posSheetId"), false);
    assert.deepEqual(parsed.unknownRows, [
      ["posSheetId", "should-be-ignored", "2026-04-01T00:00:00.000Z"],
      ["posFutureSetting", "abc", "2026-04-02T00:00:00.000Z"],
    ]);
  });

  it("writeSharedSettings auto-creates the Settings tab on 400 and patch-merges without clobbering remote keys", async () => {
    const origFetch = globalThis.fetch;
    let tabExists = false;
    let storedRows = [];
    const calls = [];

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = (init.method || "GET").toUpperCase();
      calls.push({ url: u, method });

      if (method === "POST" && u.includes(":batchUpdate")) {
        const body = JSON.parse(init.body || "{}");
        assert.equal(body.requests[0].addSheet.properties.title, SETTINGS_TAB);
        tabExists = true;
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (method === "PUT" && u.includes("/values/")) {
        const body = JSON.parse(init.body || "{}");
        storedRows = body.values;
        return new Response(JSON.stringify({ updatedRows: body.values.length }), { status: 200 });
      }
      if (method === "GET" && u.includes("/values/")) {
        if (!tabExists) return new Response("Tab not found", { status: 400 });
        return new Response(JSON.stringify({ values: storedRows }), { status: 200 });
      }
      return new Response("Unexpected request", { status: 500 });
    };

    try {
      setSheetConfig("SHEET-SHARED-TEST-1", "In-Store Sales");
      const missing = await readSharedSettings("tok", {
        defaults: SETTINGS_DEFAULTS,
        sharedKeys: SHARED_SETTINGS_KEYS,
      });
      assert.equal(missing.exists, false);
      assert.equal(missing.count, 0);

      // First write creates the tab, writes header, and seeds all shared keys.
      const seedRes = await writeSharedSettings({}, { ...SETTINGS_DEFAULTS, posTaxRate: 7.5 }, "tok", {
        defaults: SETTINGS_DEFAULTS,
        sharedKeys: SHARED_SETTINGS_KEYS,
        seedAll: true,
      });
      assert.equal(seedRes.ok, true);
      assert.equal(tabExists, true);
      assert.equal(storedRows[0][0], "Key");
      assert.equal(storedRows.length, SHARED_SETTINGS_KEYS.length + 1);
      assert.equal(storedRows.find(r => r[0] === "posTaxRate")[1], 7.5);

      // Simulate another POS modifying posTaxRate + adding a future setting key,
      // and freeze timestamps to confirm untouched keys retain their Updated At.
      const oldTs = "2026-01-01T00:00:00.000Z";
      storedRows = storedRows.map(r => {
        if (r[0] === "Key") return r;
        if (r[0] === "posTaxRate") return ["posTaxRate", 9.0, oldTs];
        return [r[0], r[1], oldTs];
      });
      storedRows.push(["posFutureFlag", true, oldTs]);

      const patchRes = await writeSharedSettings(
        { posBuyCashRate: 0.60 },
        { ...SETTINGS_DEFAULTS, posTaxRate: 7.5, posBuyCashRate: 0.60 },
        "tok",
        { defaults: SETTINGS_DEFAULTS, sharedKeys: SHARED_SETTINGS_KEYS }
      );
      assert.equal(patchRes.mergedSettings.posTaxRate, 9.0);
      assert.equal(patchRes.mergedSettings.posBuyCashRate, 0.60);

      const taxRow = storedRows.find(r => r[0] === "posTaxRate");
      const buyRow = storedRows.find(r => r[0] === "posBuyCashRate");
      const futureRow = storedRows.find(r => r[0] === "posFutureFlag");
      assert.equal(taxRow[1], 9.0);
      assert.equal(taxRow[2], oldTs);
      assert.equal(buyRow[1], 0.60);
      assert.notEqual(buyRow[2], oldTs);
      assert.deepEqual(futureRow, ["posFutureFlag", true, oldTs]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
