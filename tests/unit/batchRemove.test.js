import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installBrowserEnv } from "./helpers/env.js";

const env = installBrowserEnv();

const {
  getScanBatchSummaries,
  getAllScanBatches,
  getAllMatchedBatchItems,
} = await import("../../src/api/qlApi.js");
const {
  parseLiveExportCSV,
  runStockAdjustmentPipeline,
} = await import("../../src/api/pricingApi.js");
const { app, state, el } = await import("../../src/ui/posState.js");
const {
  extractBatchItemSku,
  extractBatchItemProductId,
  normalizeBatchItem,
  resolveExpectedProductLineName,
  matchBatchItemToInventory,
  aggregateBatchMatches,
  computeRemoveQty,
  buildBatchRemovalAdjustments,
  loadBatches,
  initBatchRemoveUI,
} = await import("../../src/ui/batchRemoveModal.js");

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Wire DOM elements used by batchRemoveModal & showConfirmModal
const batchIds = [
  "batch-remove-btn",
  "batch-remove-modal",
  "close-batch-remove-btn",
  "batch-remove-select",
  "batch-remove-refresh-btn",
  "batch-remove-mode-bar",
  "batch-remove-filter-bar",
  "batch-remove-search",
  "batch-remove-error",
  "batch-remove-warning",
  "batch-remove-summary",
  "batch-remove-content",
  "batch-remove-status",
  "batch-remove-delete-chk",
  "batch-remove-export-btn",
  "batch-remove-submit-btn",
  "confirm-modal",
  "confirm-cancel-btn",
  "confirm-proceed-btn",
];
for (const id of batchIds) {
  env.getOrCreateEl(id);
}
const confirmTitle = env.getOrCreateEl("confirm-modal-title");
const confirmBody = env.getOrCreateEl("confirm-modal-body");
el.batchRemoveBtn = env.getOrCreateEl("batch-remove-btn");
el.batchRemoveModal = env.getOrCreateEl("batch-remove-modal");
el.closeBatchRemoveBtn = env.getOrCreateEl("close-batch-remove-btn");
el.batchRemoveSelect = env.getOrCreateEl("batch-remove-select");
el.batchRemoveRefreshBtn = env.getOrCreateEl("batch-remove-refresh-btn");
el.batchRemoveModeBar = env.getOrCreateEl("batch-remove-mode-bar");
el.batchRemoveFilterBar = env.getOrCreateEl("batch-remove-filter-bar");
el.batchRemoveSearch = env.getOrCreateEl("batch-remove-search");
el.batchRemoveError = env.getOrCreateEl("batch-remove-error");
el.batchRemoveWarning = env.getOrCreateEl("batch-remove-warning");
el.batchRemoveSummary = env.getOrCreateEl("batch-remove-summary");
el.batchRemoveContent = env.getOrCreateEl("batch-remove-content");
el.batchRemoveStatus = env.getOrCreateEl("batch-remove-status");
el.batchRemoveDeleteChk = env.getOrCreateEl("batch-remove-delete-chk");
el.batchRemoveExportBtn = env.getOrCreateEl("batch-remove-export-btn");
el.batchRemoveSubmitBtn = env.getOrCreateEl("batch-remove-submit-btn");
el.confirmModal = env.getOrCreateEl("confirm-modal");
el.confirmCancelBtn = env.getOrCreateEl("confirm-cancel-btn");
el.confirmProceedBtn = env.getOrCreateEl("confirm-proceed-btn");

initBatchRemoveUI();

beforeEach(() => {
  env.resetAll();
  app.sessionOk = true;
  app.inventory = new Map();
  app.unshippedOrders = null;
  app.priceCache.clear();
  state.activeView = "inventory";
  state.activeInvTab = "batch-remove";
  el.batchRemoveDeleteChk.checked = false;
  el.batchRemoveSearch.value = "";
  el.batchRemoveError.textContent = "";
  el.batchRemoveError.classList.remove("visible");
  el.batchRemoveWarning.textContent = "";
  el.batchRemoveWarning.hidden = true;
  el.batchRemoveStatus.textContent = "";
  el.batchRemoveSummary.textContent = "";
  el.batchRemoveContent.innerHTML = "";
  confirmTitle.textContent = "";
  confirmBody.innerHTML = "";
  env.window.__POS_TEST_MODE = true;
});

describe("qlApi scan batch helpers", () => {
  it("getScanBatchSummaries posts payload and normalizes batch summaries", async () => {
    let seenBody = null;
    env.setFetch(async (url, opts) => {
      assert.equal(url, "https://ql-api.tcgplayer.com/search/batch/summaries");
      assert.equal(opts.method, "POST");
      seenBody = JSON.parse(opts.body);
      return jsonRes({
        paging: { pageIndex: 0, pageSize: 25, hasNextPage: false, totalRecords: 1 },
        batchSummaries: [
          {
            id: 518950,
            externalId: "uuid-518950",
            name: "MTG-20261227",
            createdAt: "2026-12-28T01:55:14Z",
            productLineAbbreviation: "MTG",
            totalItemCount: 12,
            totalPrice: 45.5,
            unidentifiedItemsCount: 1,
          },
        ],
      });
    });

    const res = await getScanBatchSummaries({ pageIndex: 0, pageSize: 25, search: "  MTG  " });
    assert.deepEqual(seenBody, {
      pageIndex: 0,
      pageSize: 25,
      sortBy: "CreatedAt",
      isAscending: false,
      filters: [],
      search: "MTG",
    });
    assert.equal(res.totalRecords, 1);
    assert.equal(res.batches.length, 1);
    assert.equal(res.batches[0].id, 518950);
    assert.equal(res.batches[0].externalId, "uuid-518950");
    assert.equal(res.batches[0].totalItemCount, 12);
    assert.equal(res.batches[0].unidentifiedItemsCount, 1);
  });

  it("getAllScanBatches paginates and deduplicates across pages", async () => {
    const pages = [];
    env.setFetch(async (_url, opts) => {
      const body = JSON.parse(opts.body);
      pages.push(body.pageIndex);
      if (body.pageIndex === 0) {
        return jsonRes({
          paging: { pageIndex: 0, pageSize: 2, hasNextPage: true, totalRecords: 3 },
          batchSummaries: [
            { id: 10, name: "B10", totalItemCount: 5 },
            { id: 11, name: "B11", totalItemCount: 2 },
          ],
        });
      }
      return jsonRes({
        paging: { pageIndex: 1, pageSize: 2, hasNextPage: false, totalRecords: 3 },
        batchSummaries: [
          { id: 11, name: "B11-dup", totalItemCount: 2 },
          { id: 12, name: "B12", totalItemCount: 8 },
        ],
      });
    });

    const res = await getAllScanBatches({ pageSize: 2 });
    assert.deepEqual(pages, [0, 1]);
    assert.equal(res.totalRecords, 3);
    assert.deepEqual(res.batches.map(b => b.id), [10, 11, 12]);
  });

  it("getAllMatchedBatchItems uses 1-based pagination, attaches activeSku, and deduplicates batchItemId", async () => {
    const pagesSeen = [];
    const progress = [];
    env.setFetch(async (url, opts) => {
      assert.equal(url, "https://ql-api.tcgplayer.com/search/batch/99/matched-items");
      const body = JSON.parse(opts.body);
      pagesSeen.push(body.page);
      if (body.page === 1) {
        return jsonRes({
          totalResults: 3,
          meta: { next: 2 },
          results: [
            {
              batchItemId: 1,
              name: "Sol Ring",
              productCatalogId: "cat-1",
              skus: [
                { productCatalogId: "cat-0", printingName: "Normal" },
                { productCatalogId: "cat-1", printingName: "Foil" },
              ],
            },
            { batchItemId: 2, name: "Lightning Bolt", productCatalogId: "cat-2", skus: [] },
          ],
        });
      }
      return jsonRes({
        totalResults: 3,
        meta: { next: null },
        results: [
          { batchItemId: 2, name: "Lightning Bolt Dup" },
          { batchItemId: 3, name: "Counterspell", productCatalogId: "cat-3", skus: [{ productCatalogId: "cat-3", printingName: "Etched" }] },
        ],
      });
    });

    const res = await getAllMatchedBatchItems(99, {
      pageSize: 2,
      onProgress: p => progress.push(p),
    });
    assert.deepEqual(pagesSeen, [1, 2]);
    assert.equal(res.totalResults, 3);
    assert.deepEqual(res.items.map(i => i.batchItemId), [1, 2, 3]);
    assert.equal(res.items[0].activeSku?.printingName, "Foil");
    assert.equal(res.items[1].activeSku, null);
    assert.equal(res.items[2].activeSku?.printingName, "Etched");
    assert.equal(progress.length, 2);
  });
});

describe("pricingApi runStockAdjustmentPipeline chunking", () => {
  it("chunks > 400 rows into multiple uploadexportcsv calls and calls finalize/movetolive once", async () => {
    const calls = [];
    env.setFetch(async (url, opts) => {
      const path = new URL(url).pathname;
      calls.push({ path, body: opts?.body || "" });
      if (path === "/admin/pricing/initializeexportcsv") {
        return jsonRes({ StagedPricingUploadId: 777 });
      }
      if (path === "/admin/pricing/uploadexportcsv") {
        return jsonRes({ Success: true });
      }
      if (path === "/admin/pricing/finalizeexportcsv") {
        return jsonRes({ Success: true });
      }
      if (path.endsWith("/negotiate")) {
        return jsonRes({ ConnectionId: "conn-1", ConnectionToken: "tok-1" });
      }
      if (path.endsWith("/start")) {
        return jsonRes({});
      }
      if (path === "/admin/pricing/movetolive") {
        return jsonRes({ Success: true });
      }
      return jsonRes({});
    });

    const adjustments = Array.from({ length: 450 }, (_, i) => ({
      sku: 10000 + i,
      deltaQty: -1,
      price: 1.5,
    }));

    const res = await runStockAdjustmentPipeline(adjustments);
    assert.equal(res.stagedPricingUploadId, 777);
    assert.equal(res.moveToLiveFailed, false);

    const uploads = calls.filter(c => c.path === "/admin/pricing/uploadexportcsv");
    assert.equal(uploads.length, 2);

    const finalize = calls.filter(c => c.path === "/admin/pricing/finalizeexportcsv");
    assert.equal(finalize.length, 1);
    assert.ok(finalize[0].body.includes("productCount=450"));

    const moves = calls.filter(c => c.path === "/admin/pricing/movetolive");
    assert.equal(moves.length, 1);
  });
});

describe("batchRemoveModal pure matching and aggregation helpers", () => {
  it("normalizes QL items, cleans collector numbers, maps foil types, and extracts numeric IDs safely", () => {
    const item = {
      batchItemId: 42,
      name: "Lightning Bolt - 100",
      cardNumber: "100",
      setName: "Modern Horizons 3",
      setAbbreviation: "MH3",
      condition: "Near Mint",
      productLineId: 1,
      productLineName: "Magic The Gathering TCG",
      productCatalogId: "00000000-guid-not-numeric",
      productId: 551234,
      activeSku: { printingName: "Etched", languageName: "English" },
    };

    assert.equal(extractBatchItemSku(item), 0);
    assert.equal(extractBatchItemProductId(item), 551234);

    const norm = normalizeBatchItem(item);
    assert.equal(norm.cardName, "Lightning Bolt");
    assert.equal(norm.foilType, "Etched Foil");
    assert.equal(norm.qty, 1);
    assert.equal(resolveExpectedProductLineName(norm), "Magic");
  });

  it("matches by direct SKU, skuMapByProductId, and identity across QL vs CSV productLine names, and reports alt matches", () => {
    const inv = parseLiveExportCSV([
      "TCGplayer Id,Product Line,Set Name,Product Name,Number,Condition,Total Quantity,TCG Market Price,TCG Marketplace Price",
      "101,Magic,Modern Horizons 3,Lightning Bolt,100,Near Mint,4,1.00,1.25",
      "102,Magic,Modern Horizons 3,Sol Ring,200,Lightly Played,2,2.00,2.50",
      "103,Magic,Modern Horizons 3,Counterspell,300,Near Mint Foil,3,3.00,3.50",
    ].join("\n"));

    // 1. Direct SKU
    const mSku = matchBatchItemToInventory(
      normalizeBatchItem({ name: "Anything", productConditionId: 101 }),
      inv
    );
    assert.equal(mSku.matchMethod, "sku");
    assert.equal(mSku.entry?.skuId, 101);

    // 2. skuMapByProductId
    const skuMapByPid = new Map([[9001, { "Near Mint|Foil": 103 }]]);
    const mMap = matchBatchItemToInventory(
      normalizeBatchItem({ name: "Counterspell", productId: 9001, condition: "Near Mint", printing: "Foil" }),
      inv,
      skuMapByPid
    );
    assert.equal(mMap.matchMethod, "skuMap");
    assert.equal(mMap.entry?.skuId, 103);

    // 3. Identity across QL "Magic The Gathering TCG" -> CSV "Magic"
    const mIdent = matchBatchItemToInventory(
      normalizeBatchItem({
        name: "Lightning Bolt",
        cardNumber: "100",
        setName: "Modern Horizons 3",
        condition: "Near Mint",
        printing: "Normal",
        productLineId: 1,
        productLineName: "Magic The Gathering TCG",
      }),
      inv
    );
    assert.equal(mIdent.matchMethod, "identity");
    assert.equal(mIdent.entry?.skuId, 101);

    // 4. Unmatched exact condition reports altInventoryMatches
    const mAlt = matchBatchItemToInventory(
      normalizeBatchItem({
        name: "Sol Ring",
        cardNumber: "200",
        setName: "Modern Horizons 3",
        condition: "Near Mint",
        printing: "Normal",
        productLineId: 1,
        productLineName: "Magic The Gathering TCG",
      }),
      inv
    );
    assert.equal(mAlt.entry, null);
    assert.equal(mAlt.matchMethod, "none");
    assert.deepEqual(mAlt.altInventoryMatches, [
      { condition: "Lightly Played", foilType: "Normal", qty: 2 },
    ]);
  });

  it("aggregates duplicates, flags clamping and conflicts, and computes scanned vs all adjustments", () => {
    const inv = parseLiveExportCSV([
      "TCGplayer Id,Product Line,Set Name,Product Name,Number,Condition,Total Quantity,TCG Market Price,TCG Marketplace Price",
      "101,Magic,Modern Horizons 3,Lightning Bolt,100,Near Mint,2,1.00,1.25",
      "102,Magic,Modern Horizons 3,Sol Ring,200,Near Mint,5,2.00,2.50",
    ].join("\n"));

    const rawItems = [
      { batchItemId: 1, productConditionId: 101 },
      { batchItemId: 2, productConditionId: 101 },
      { batchItemId: 3, productConditionId: 101 }, // 3 scanned, 2 in stock -> clamped
      { batchItemId: 4, productConditionId: 102 }, // 1 scanned, 5 in stock
      { batchItemId: 5, name: "Ghost Card", setName: "Alpha", cardNumber: "1", condition: "Near Mint", printing: "Normal" },
      { batchItemId: 6, name: "Ghost Card", setName: "Alpha", cardNumber: "1", condition: "Near Mint", printing: "Normal" },
    ];

    const agg = aggregateBatchMatches(rawItems, inv, {
      conflictFn: e => (e.skuId === 102 ? { orderNumber: "ORD-99" } : null),
    });

    assert.equal(agg.totalScannedCards, 6);
    assert.equal(agg.matchedRows.length, 2);
    assert.equal(agg.unmatchedRows.length, 1);
    assert.equal(agg.unmatchedRows[0].batchQty, 2);

    const bolt = agg.matchedRows.find(r => r.skuId === 101);
    const ring = agg.matchedRows.find(r => r.skuId === 102);
    assert.equal(bolt.batchQty, 3);
    assert.equal(bolt.clamped, true);
    assert.equal(ring.conflict?.orderNumber, "ORD-99");

    assert.equal(computeRemoveQty(bolt, "scanned"), 2);
    assert.equal(computeRemoveQty(ring, "scanned"), 1);
    assert.equal(computeRemoveQty(ring, "all"), 5);

    const adjScanned = buildBatchRemovalAdjustments(agg.matchedRows, new Set(), "scanned");
    assert.equal(adjScanned.totalCopies, 3);
    assert.deepEqual(adjScanned.adjustments, [
      { sku: 101, deltaQty: -2, price: 1.25 },
      { sku: 102, deltaQty: -1, price: 2.5 },
    ]);

    const adjAllExcl = buildBatchRemovalAdjustments(agg.matchedRows, new Set(["101"]), "all");
    assert.equal(adjAllExcl.totalCopies, 5);
    assert.deepEqual(adjAllExcl.adjustments, [
      { sku: 102, deltaQty: -5, price: 2.5 },
    ]);
  });
});

describe("batchRemoveModal UI & pipeline integration", () => {
  const sampleInvCsv = [
    "TCGplayer Id,Product Line,Set Name,Product Name,Number,Condition,Total Quantity,TCG Market Price,TCG Marketplace Price",
    "101,Magic,Modern Horizons 3,Lightning Bolt,100,Near Mint,4,1.00,1.25",
    "102,Magic,Modern Horizons 3,Sol Ring,200,Near Mint,2,2.00,2.50",
  ].join("\n");

  function installBatchFetch({ moveToLiveSuccess = true, onDelete = null, onUpload = null } = {}) {
    env.setFetch(async (url, opts) => {
      const u = new URL(url);
      if (u.pathname === "/search/batch/summaries") {
        return jsonRes({
          paging: { pageIndex: 0, pageSize: 100, hasNextPage: false, totalRecords: 1 },
          batchSummaries: [
            {
              id: 500,
              externalId: "ext-uuid-500",
              name: "Test Batch",
              productLineAbbreviation: "MTG",
              totalItemCount: 2,
              unidentifiedItemsCount: 0,
            },
          ],
        });
      }
      if (u.pathname === "/search/batch/500/matched-items") {
        return jsonRes({
          totalResults: 2,
          meta: { next: null },
          results: [
            { batchItemId: 1, name: "Lightning Bolt", cardNumber: "100", setName: "Modern Horizons 3", condition: "Near Mint", printing: "Normal", productLineId: 1, productConditionId: 101 },
            { batchItemId: 2, name: "Sol Ring", cardNumber: "200", setName: "Modern Horizons 3", condition: "Near Mint", printing: "Normal", productLineId: 1, productConditionId: 102 },
          ],
        });
      }
      if (u.pathname === "/admin/pricing/initializeexportcsv") {
        return jsonRes({ StagedPricingUploadId: 901 });
      }
      if (u.pathname === "/admin/pricing/uploadexportcsv") {
        onUpload?.(opts?.body || "");
        return jsonRes({ Success: true });
      }
      if (u.pathname === "/admin/pricing/finalizeexportcsv") {
        return jsonRes({ Success: true });
      }
      if (u.pathname.endsWith("/negotiate")) {
        return jsonRes({ ConnectionId: "c1", ConnectionToken: "t1" });
      }
      if (u.pathname.endsWith("/start")) {
        return jsonRes({});
      }
      if (u.pathname === "/admin/pricing/movetolive") {
        return moveToLiveSuccess
          ? jsonRes({ Success: true })
          : jsonRes({ Success: false });
      }
      if (u.pathname.startsWith("/batch/") && opts?.method === "DELETE") {
        onDelete?.(u.pathname);
        return new Response(null, { status: 204 });
      }
      return jsonRes({});
    });
  }

  async function submitAndConfirm() {
    el.batchRemoveSubmitBtn.click();
    await new Promise(r => setTimeout(r, 15));
    el.confirmProceedBtn.click();
    await new Promise(r => setTimeout(r, 30));
  }

  it("default-unchecks online-order conflict SKUs and skips DELETE when checkbox is unchecked", async () => {
    app.inventory = parseLiveExportCSV(sampleInvCsv);
    app.unshippedOrders = {
      items: [{ skuId: 102, cardName: "Sol Ring", orderNumber: "ORD-42", qty: 1 }],
      bySku: new Map([["102", { qty: 1, orderNumbers: new Set(["ORD-42"]) }]]),
      byName: new Map(),
      source: "live",
    };
    const deleted = [];
    let uploadBody = "";
    installBatchFetch({
      onDelete: p => deleted.push(p),
      onUpload: b => { uploadBody = b; },
    });

    await loadBatches();
    assert.ok(el.batchRemoveWarning.innerHTML.includes("reserved in unshipped online orders"));
    // Only non-conflict SKU 101 should be selected
    assert.ok(el.batchRemoveSubmitBtn.textContent.includes("Remove 1 copy (1 SKU)"));

    el.batchRemoveDeleteChk.checked = false;
    await submitAndConfirm();

    assert.ok(uploadBody.includes("101"));
    assert.ok(!uploadBody.includes("102"));
    assert.equal(deleted.length, 0);
    assert.equal(app.inventory.get("101").qty, 3);
    assert.equal(app.inventory.get("102").qty, 2);
  });

  it("deletes scan batch using externalId when checkbox is checked and Move to Live succeeds", async () => {
    app.inventory = parseLiveExportCSV(sampleInvCsv);
    const deleted = [];
    installBatchFetch({ moveToLiveSuccess: true, onDelete: p => deleted.push(p) });

    await loadBatches();
    el.batchRemoveDeleteChk.checked = true;
    await submitAndConfirm();

    assert.deepEqual(deleted, ["/batch/ext-uuid-500"]);
    assert.equal(el.batchRemoveDeleteChk.checked, false);
    assert.ok(el.batchRemoveStatus.textContent.includes("deleted"));
  });

  it("does NOT delete scan batch when Move to Live fails", async () => {
    app.inventory = parseLiveExportCSV(sampleInvCsv);
    const deleted = [];
    installBatchFetch({ moveToLiveSuccess: false, onDelete: p => deleted.push(p) });

    await loadBatches();
    el.batchRemoveDeleteChk.checked = true;
    await submitAndConfirm();

    assert.equal(deleted.length, 0);
    assert.ok(el.batchRemoveStatus.textContent.includes("NOT deleted"));
  });
});
