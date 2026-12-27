import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installBrowserEnv } from "./helpers/env.js";

const env = installBrowserEnv();

const {
  splitConditionPrinting,
  registerBaseConditions,
  parseLiveExportCSV,
  buildDeductionCSV,
  buildStockAdjustmentCSV,
} = await import("../../src/api/pricingApi.js");
const { app, state, el } = await import("../../src/ui/posState.js");
const { computeCartTotals, estimateMarketPrice } = await import("../../src/ui/pricing.js");

// Wire minimal DOM elements read by computeCartTotals
el.creditInput = env.getOrCreateEl("credit-input");
el.creditInput.value = "0.00";

beforeEach(() => {
  env.resetAll();
  state.cart = [];
  app.inventory = new Map();
  app.priceCache.clear();
  app.storeCreditCustomer = null;
  app.settingsCfg = { ...app.settingsCfg, posTaxRate: 0 };
  el.creditInput.value = "0.00";
});

describe("pricingApi", () => {
  it("splitConditionPrinting separates base condition and printing/foil variants", () => {
    registerBaseConditions(["Near Mint", "Lightly Played", "Moderately Played", "Heavily Played", "Damaged", "Unopened"]);

    assert.deepEqual(splitConditionPrinting("Near Mint"), { condition: "Near Mint", foilType: "Normal" });
    assert.deepEqual(splitConditionPrinting("Lightly Played Foil"), { condition: "Lightly Played", foilType: "Foil" });
    assert.deepEqual(splitConditionPrinting("Near Mint Reverse Holofoil"), { condition: "Near Mint", foilType: "Reverse Holofoil" });
    assert.deepEqual(splitConditionPrinting("Near Mint Etched"), { condition: "Near Mint", foilType: "Etched Foil" });
    assert.deepEqual(splitConditionPrinting("Showcase"), { condition: "Near Mint", foilType: "Showcase" });
    assert.deepEqual(splitConditionPrinting(""), { condition: "Near Mint", foilType: "Normal" });
  });

  it("parseLiveExportCSV strips BOM and indexes SKUs, quantities, and metadata", () => {
    const csv = "\uFEFF" + [
      "TCGplayer Id,Product Line,Set Name,Product Name,Title,Number,Rarity,Condition,Total Quantity,TCG Market Price,TCG Marketplace Price,Photo URL",
      "12345,Magic,Modern Horizons 3,Lightning Bolt,Lightning Bolt,100,U,Near Mint Foil,4,2.50,3.00,",
      "12346,Magic,Modern Horizons 3,Island,Island,250,C,Near Mint,0,0.25,0.49,",
    ].join("\n");

    const map = parseLiveExportCSV(csv);
    assert.equal(map.skuCount, 1);
    assert.equal(map.inStockSkuCount, 1);
    assert.equal(map.zeroQtyExcluded, 1);
    assert.equal(map.totalCards, 4);

    const bolt = map.get("12345");
    assert.ok(bolt);
    assert.equal(bolt.qty, 4);
    assert.equal(bolt.price, 3.0);
    assert.equal(bolt.marketPrice, 2.5);
    assert.equal(bolt.condition, "Near Mint");
    assert.equal(bolt.foilType, "Foil");
  });

  it("buildDeductionCSV aggregates duplicate SKUs, clamps to maxStock, and uses listedPrice", () => {
    const { csv, rows, clamped } = buildDeductionCSV([
      { sku: 1001, qty: 2, unitPrice: 1.00, listedPrice: 2.50, maxStock: 3 },
      { sku: 1001, qty: 3, unitPrice: 1.00, listedPrice: 2.50, maxStock: 3 },
      { sku: 1002, qty: 1, unitPrice: 4.00, listedPrice: 4.00, maxStock: 0 },
      { sku: 0,    qty: 1, unitPrice: 5.00, listedPrice: 5.00, maxStock: 5 },
    ]);

    assert.equal(rows.size, 1);
    assert.equal(rows.get("1001").qty, 3);
    assert.equal(clamped.length, 2);
    assert.deepEqual(clamped[0], { sku: "1001", requested: 5, deducted: 3 });
    assert.deepEqual(clamped[1], { sku: "1002", requested: 1, deducted: 0 });
    assert.ok(csv.includes("1001,-3,2.50"));
    assert.ok(!csv.includes("1002,"));
  });

  it("buildStockAdjustmentCSV aggregates signed deltas and omits net-zero unless allowZeroDelta", () => {
    const { csv, rows } = buildStockAdjustmentCSV([
      { sku: 2001, deltaQty: 3, price: 1.25 },
      { sku: 2001, deltaQty: -1, price: 1.50 },
      { sku: 2002, deltaQty: 2, price: 2.00 },
      { sku: 2002, deltaQty: -2, price: 2.00 },
      { sku: 2003, deltaQty: 0, price: 3.00, allowZeroDelta: true },
    ]);

    assert.equal(rows.size, 2);
    assert.ok(csv.includes("2001,+2,1.50"));
    assert.ok(!csv.includes("2002,"));
    assert.ok(csv.includes("2003,0,3.00"));
  });
});

describe("pricing.js", () => {
  it("computeCartTotals reads tax rate from app.settingsCfg.posTaxRate and taxes net after credit", () => {
    app.settingsCfg.posTaxRate = 10;
    el.creditInput.value = "2.00";
    state.cart = [
      { rowId: 1, name: "Card A", productLineId: 1, qty: 2, condition: "Near Mint", foilType: "Normal", marketPrice: 5.00, baseSku: 0 },
    ];

    const t = computeCartTotals();
    assert.equal(t.itemCount, 2);
    assert.equal(t.subtotal, 10.00);
    assert.equal(t.credit, 2.00);
    assert.equal(t.net, 8.00);
    assert.equal(t.taxPct, 10);
    assert.equal(t.tax, 0.80);
    assert.equal(t.grand, 8.80);
  });

  it("computeCartTotals clamps tax to [0, 20] and caps credit at linked customer balance", () => {
    app.settingsCfg.posTaxRate = 50;
    app.storeCreditCustomer = { id: "C1", name: "Alice", balance: 3.00 };
    el.creditInput.value = "99.00";
    state.cart = [
      { rowId: 1, name: "Card A", productLineId: 1, qty: 1, condition: "Near Mint", foilType: "Normal", marketPrice: 10.00, baseSku: 0 },
    ];

    const t = computeCartTotals();
    assert.equal(t.taxPct, 20);
    assert.equal(t.credit, 3.00);
    assert.equal(t.net, 7.00);
    assert.equal(t.tax, 1.40);
    assert.equal(t.grand, 8.40);
  });

  it("estimateMarketPrice returns positive rounded estimate", () => {
    const p = estimateMarketPrice({ marketPrice: 10, productLineId: 1 }, "Foil", "Lightly Played");
    assert.ok(typeof p === "number" && p > 0);
  });
});
