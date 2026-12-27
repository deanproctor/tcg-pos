import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { installBrowserEnv } from "./helpers/env.js";

installBrowserEnv();

const {
  classifyMtgType,
  discoverInventoryProductLines,
  buildProductDisplayList,
  buildDisplayCsv,
} = await import("../../src/api/displaysEngine.js");
const { parseSmartSearchQuery } = await import("../../src/ui/search.js");

describe("displaysEngine", () => {
  it("classifyMtgType maps type lines to canonical buckets", () => {
    assert.equal(classifyMtgType("Legendary Planeswalker — Jace"), "planeswalker");
    assert.equal(classifyMtgType("Artifact Creature — Construct"), "artifact");
    assert.equal(classifyMtgType("Enchantment — Aura"), "enchantment");
    assert.equal(classifyMtgType("Creature — Goblin"), "creature");
    assert.equal(classifyMtgType("Instant"), "instant");
    assert.equal(classifyMtgType("Sorcery"), "sorcery");
    assert.equal(classifyMtgType("Basic Land — Island"), "land");
    assert.equal(classifyMtgType("Battle — Siege"), "other");
  });

  it("discoverInventoryProductLines keeps configured lines first and adds discovered extras", () => {
    const entries = [
      { productLine: "Magic", qty: 3 },
      { productLine: "Flesh and Blood", qty: 2 },
      { productLine: "Flesh and Blood", qty: 0 },
    ];
    const configured = {
      1: { label: "MTG", productLineName: "Magic" },
      3: { label: "PKM", productLineName: "Pokemon" },
    };
    const lines = discoverInventoryProductLines(entries, configured);
    assert.equal(lines[0].label, "MTG");
    assert.equal(lines[0].count, 1);
    assert.equal(lines[1].label, "PKM");
    assert.equal(lines[1].count, 0);
    assert.ok(lines.some(l => l.productLineName === "Flesh and Blood" && l.totalQty === 2));
  });

  it("buildProductDisplayList filters sealed/minPrice, sorts descending, and builds CSV", () => {
    const entries = [
      { skuId: 1, productLine: "Magic", cardName: "Shock", setName: "M21", setCode: "M21", number: "159", condition: "Near Mint", foilType: "Normal", qty: 2, price: 1.0, marketPrice: 0.8 },
      { skuId: 2, productLine: "Magic", cardName: "Ragavan", setName: "MH2", setCode: "MH2", number: "138", condition: "Near Mint", foilType: "Foil", qty: 1, price: 50.0, marketPrice: 48.0 },
      { skuId: 3, productLine: "Magic", cardName: "MH2 Box", setName: "MH2", setCode: "MH2", number: "", condition: "Unopened", foilType: "Normal", qty: 1, price: 200.0, marketPrice: 190.0 },
    ];

    const res = buildProductDisplayList(entries, {
      productLineId: 1,
      productLineName: "Magic",
      sortBy: "listed",
      minPrice: 5.0,
      excludeSealed: true,
      mtgSectionMode: "set",
    });

    assert.equal(res.isMtg, true);
    assert.equal(res.summary.skuCount, 1);
    assert.equal(res.summary.totalQty, 1);
    assert.equal(res.sections.length, 1);
    assert.equal(res.sections[0].items[0].cardName, "Ragavan");

    const csv = buildDisplayCsv(res);
    assert.ok(csv.startsWith("Rank,Set,Product Line,Card Name"));
    assert.ok(csv.includes("Ragavan"));
    assert.ok(!csv.includes("Shock"));
  });
});

describe("parseSmartSearchQuery", () => {
  const knownSetCodes = new Set(["LTR", "MH3", "CMM", "OP05"]);

  it("parses set + number, reversed number + set, and name + set + foil + condition", () => {
    assert.deepEqual(
      parseSmartSearchQuery("LTR 46", { knownSetCodes }),
      { cardName: "", setCode: "LTR", cardNum: "46", condition: "", foilType: "" }
    );
    assert.deepEqual(
      parseSmartSearchQuery("46 LTR", { knownSetCodes }),
      { cardName: "", setCode: "LTR", cardNum: "46", condition: "", foilType: "" }
    );
    assert.deepEqual(
      parseSmartSearchQuery("sol ring cmm foil lp", { knownSetCodes }),
      { cardName: "sol ring", setCode: "CMM", cardNum: "", condition: "Lightly Played", foilType: "Foil" }
    );
    assert.deepEqual(
      parseSmartSearchQuery("OP05-112", { knownSetCodes }),
      { cardName: "", setCode: "", cardNum: "OP05-112", condition: "", foilType: "" }
    );
  });

  it("respects explicit field overrides and maps foil to Holofoil when appropriate", () => {
    assert.deepEqual(
      parseSmartSearchQuery("pikachu foil", {
        availableFoils: ["Normal", "Holofoil", "Reverse Holofoil"],
        condition: "Near Mint",
      }),
      { cardName: "pikachu", setCode: "", cardNum: "", condition: "Near Mint", foilType: "Holofoil" }
    );
  });
});
