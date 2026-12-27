import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  REPRICE_DEFAULTS,
  TCG_COMMISSION_CAP,
  TCG_FLAT_FEE,
  calcTcgFees,
  getHotTxnThreshold,
  computeRoiFloor,
  calculatePricingAndMetrics,
  listInStockRows,
  runRepriceAnalysis,
} from "../../src/api/repriceEngine.js";

const CSV_HEADER = [
  "TCGplayer Id",
  "Product Line",
  "Set Name",
  "Product Name",
  "Title",
  "Number",
  "Rarity",
  "Condition",
  "Total Quantity",
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "TCG Marketplace Price",
  "Photo URL",
].join(",");

function row({
  sku = 1001,
  pl = "Magic",
  set = "Modern Horizons 3",
  name = "Lightning Bolt",
  num = "100",
  cond = "Near Mint",
  qty = 2,
  market = 10.0,
  lowShip = 10.5,
  low = 9.0,
  old = 11.0,
} = {}) {
  return [
    sku, pl, set, name, name, num, "Rare", cond,
    qty, market.toFixed(2), "0.00", lowShip.toFixed(2), low.toFixed(2), old.toFixed(2), "",
  ].join(",");
}

describe("repriceEngine", () => {
  it("calcTcgFees applies commission, processing with tax, flat fee, and $75 commission cap", () => {
    const std = calcTcgFees(100);
    assert.ok(Math.abs(std.commission - 10.75) < 1e-6);
    assert.ok(Math.abs(std.processing - (100 * 0.025 * 1.07 + TCG_FLAT_FEE)) < 1e-6);
    assert.ok(Math.abs(std.total - (std.commission + std.processing)) < 1e-6);

    const capped = calcTcgFees(1000);
    assert.equal(capped.commission, TCG_COMMISSION_CAP);
    assert.ok(capped.total > TCG_COMMISSION_CAP);

    const zero = calcTcgFees(-5);
    assert.equal(zero.commission, 0);
    assert.ok(Math.abs(zero.processing - TCG_FLAT_FEE) < 1e-6);
  });

  it("getHotTxnThreshold scales across price brackets", () => {
    const base = REPRICE_DEFAULTS.hotCutoff;
    assert.equal(getHotTxnThreshold(2.0, base), Math.max(1, Math.round(base * 2.4)));
    assert.equal(getHotTxnThreshold(10.0, base), base);
    assert.equal(getHotTxnThreshold(50.0, base), Math.max(1, Math.round(base * 0.48)));
    assert.equal(getHotTxnThreshold(200.0, base), Math.max(1, Math.round(base * 0.2)));
  });

  it("computeRoiFloor returns strictly positive ordered floors across brackets", () => {
    const f = computeRoiFloor({ marketPrice: 20, roi: 0.4, buyerShipping: 0 });
    assert.ok(f.sub5 > 0 && f.mid > 0 && f.tracked > 0);
    assert.ok(f.tracked > f.mid, "tracked floor should exceed standard PWE floor");

    const withBuyerShip = computeRoiFloor({ marketPrice: 20, roi: 0.4, buyerShipping: 1.31 });
    assert.ok(withBuyerShip.mid < f.mid, "buyer shipping lowers required item listing price");
  });

  it("calculatePricingAndMetrics classifies velocity tiers and honors minPrice/maxDropPct", () => {
    const hot = calculatePricingAndMetrics({
      marketPrice: 10,
      lowPriceWithShipping: 10.5,
      oldPrice: 12,
      txn30: 100,
    });
    assert.equal(hot.tier, "hot");
    assert.ok(hot.listingPrice >= REPRICE_DEFAULTS.minPrice);

    const dead = calculatePricingAndMetrics({
      marketPrice: 10,
      lowPriceWithShipping: 9.0,
      oldPrice: 12,
      txn30: 0,
      maxDropPct: 10,
    });
    assert.equal(dead.tier, "dead");
    assert.equal(dead.guardrailed, false, "dead-velocity SKUs intentionally bypass maxDropPct guardrail");

    const guarded = calculatePricingAndMetrics({
      marketPrice: 10,
      lowPriceWithShipping: 9.0,
      oldPrice: 12,
      txn30: 2,
      maxDropPct: 10,
    });
    assert.equal(guarded.tier, "standard");
    assert.equal(guarded.guardrailed, true);
    assert.ok(guarded.listingPrice >= 12 * 0.9 - 0.01, `expected max drop cap, got ${guarded.listingPrice}`);

    const penny = calculatePricingAndMetrics({
      marketPrice: 0.10,
      lowPriceWithShipping: 0.15,
      oldPrice: 0.25,
      minPrice: 0.49,
    });
    assert.ok(penny.listingPrice >= 0.49);
  });

  it("listInStockRows strips BOM and filters out zero-qty or zero-market rows", () => {
    const csv = "\uFEFF" + [
      CSV_HEADER,
      row({ sku: 101, qty: 3, market: 5.5 }),
      row({ sku: 102, qty: 0, market: 5.5 }),
      row({ sku: 103, qty: 2, market: 0 }),
      row({ sku: 104, qty: 1, market: 12.0, pl: "Pokemon" }),
    ].join("\n");

    const rows = listInStockRows(csv);
    assert.deepEqual(rows.map(r => r.sku), [101, 104]);
    assert.equal(rows[0].qty, 3);
    assert.equal(rows[1].productLine, "Pokemon");
  });

  it("runRepriceAnalysis validates required columns, filters category/sealed, and emits priceChanges", () => {
    assert.throws(() => runRepriceAnalysis(""), /empty or invalid/i);
    assert.throws(() => runRepriceAnalysis("TCGplayer Id,Product Name\n1,Test\n"), /missing required column/i);

    const csv = [
      CSV_HEADER,
      row({ sku: 201, name: "Ragavan", qty: 1, market: 40, lowShip: 42, old: 55 }),
      row({ sku: 202, name: "Booster Box", cond: "Unopened", qty: 1, market: 120, lowShip: 125, old: 130 }),
      row({ sku: 203, name: "Pikachu", pl: "Pokemon", qty: 1, market: 5, lowShip: 6, old: 8 }),
    ].join("\n");

    const res = runRepriceAnalysis(csv, {
      category: "magic",
      skipSealed: true,
      maxDropPct: 0,
      velocityBySku: new Map([["201", { txn30: 25, sold30: 25 }]]),
    });

    assert.equal(res.processedCount, 1);
    assert.equal(res.sealedSkippedCount, 1);
    assert.equal(res.categoryFilteredCount, 1);
    assert.ok(Array.isArray(res.changes));
    assert.ok(res.repricedCsv.includes("Velocity Tier"));
  });
});
