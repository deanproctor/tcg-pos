import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installBrowserEnv, createMockElement } from "./helpers/env.js";

const env = installBrowserEnv();

// Pre-register DOM elements captured by posState.js at import time
const elementIds = [
  "cart-col", "cart-col-title", "cart-list", "cart-count-badge", "sell-tab-count", "buy-tab-count",
  "clear-cart-btn", "hold-cart-btn", "held-carts-bar", "credit-input",
  "total-items", "total-subtotal", "total-credit", "total-tax", "total-grand", "checkout-btn",
  "buy-list", "held-buys-bar", "hold-buy-btn", "clear-buy-btn", "complete-buy-btn",
  "buy-payout-cash-btn", "buy-payout-credit-btn",
  "buy-customer-row", "buy-customer-pill", "buy-customer-name", "buy-customer-balance",
  "buy-customer-clear-btn", "buy-customer-lookup-btn", "buy-customer-required-hint",
  "buy-total-items", "buy-total-market", "buy-total-cash", "buy-total-credit",
  "buy-total-cash-item", "buy-total-credit-item",
  "inventory-status", "connection-gate-modal",
  "gate-tcgp-card", "gate-tcgp-badge", "gate-tcgp-body", "gate-tcgp-msg",
  "gate-sheets-card", "gate-sheets-badge", "gate-sheets-body", "gate-sheets-msg",
  "toast-stack", "btn-instock-toggle", "manual-cond", "manual-foil",
];
for (const id of elementIds) env.getOrCreateEl(id);

const { app, state, el, hooks } = await import("../../src/ui/posState.js");
const { renderCart, initCartEvents } = await import("../../src/ui/cart.js");
const { renderBuyList, setBuyPayout, updateBuyTotals, initBuyListEvents } = await import("../../src/ui/buyList.js");
const { loadInventory, refreshInventoryIfStale, startInventoryPolling } = await import("../../src/ui/inventorySync.js");
const { checkSession, enableConnectionGate } = await import("../../src/ui/connectionGate.js");
const {
  ALARM_UNSHIPPED_BADGE,
  ALARM_AUTO_SYNC_ONLINE,
  handleBackgroundAlarm,
} = await import("../../src/background.js");

initCartEvents();
initBuyListEvents();

beforeEach(() => {
  env.resetAll();
  state.cart = [];
  state.heldCarts = [];
  state.buyList = [];
  state.heldBuys = [];
  state.buyPayoutMethod = "cash";
  app.buyCustomer = null;
  app.inventory = new Map();
  app.inventoryLoadedAt = 0;
  app.priceCache.clear();
  app.sessionOk = true;
  app.isCheckingOut = false;
  app.settingsCfg = {
    ...app.settingsCfg,
    posTaxRate: 0,
    posBuyCashRate: 0.55,
    posBuyCreditRate: 0.70,
    posSellerKey: "",
  };
  el.creditInput.value = "0.00";
  el.cartList.innerHTML = "";
  el.buyList.innerHTML = "";
  el.holdCartBtn.style.display = "none";
  el.clearCartBtn.style.display = "none";
});

describe("cart.js compact 2-line rows, inline qty & hold/resume", () => {
  it("renders compact 2-line row with short condition label and inline qty button", () => {
    state.cart = [{
      rowId: 1, name: "Lightning Bolt", set: "MH3", setName: "Modern Horizons 3",
      num: "100", productLineId: 1, baseSku: 0, condition: "Near Mint", foilType: "Normal",
      qty: 2, marketPrice: 1.50,
    }];
    renderCart();
    assert.ok(el.cartList.innerHTML.includes("cart-row-top"));
    assert.ok(el.cartList.innerHTML.includes("cart-row-bottom"));
    assert.ok(el.cartList.innerHTML.includes(">NM<"));
    assert.ok(el.cartList.innerHTML.includes('data-action="editQty"'));
    assert.equal(el.holdCartBtn.style.display, "");
  });

  it("supports inline numeric qty edit commit on Enter", () => {
    state.cart = [{
      rowId: 7, name: "Sol Ring", set: "CMM", setName: "Commander Masters",
      num: "410", productLineId: 1, baseSku: 0, condition: "Near Mint", foilType: "Normal",
      qty: 1, marketPrice: 2.00,
    }];
    const qtyBtn = createMockElement("button");
    qtyBtn.dataset.action = "editQty";
    qtyBtn.dataset.id = "7";
    const rowWrap = createMockElement("div");
    rowWrap.appendChild(qtyBtn);

    el.cartList.dispatchEvent({ type: "click", target: qtyBtn });
    const inp = rowWrap.children[0];
    assert.equal(inp.tagName, "INPUT");
    inp.value = "4";
    el.cartList.dispatchEvent({ type: "keydown", key: "Enter", target: inp });
    assert.equal(state.cart[0].qty, 4);
  });

  it("holds and resumes a cart cleanly", () => {
    state.cart = [{
      rowId: 9, name: "Counterspell", set: "MH2", num: "267",
      productLineId: 1, baseSku: 0, condition: "Lightly Played", foilType: "Normal",
      qty: 1, marketPrice: 1.00,
    }];
    el.holdCartBtn.click();
    assert.equal(state.cart.length, 0);
    assert.equal(state.heldCarts.length, 1);

    const resumeBtn = createMockElement("button");
    resumeBtn.dataset.holdResume = String(state.heldCarts[0].id);
    el.heldCartsBar.dispatchEvent({ type: "click", target: resumeBtn });
    assert.equal(state.cart.length, 1);
    assert.equal(state.cart[0].name, "Counterspell");
    assert.equal(state.heldCarts.length, 0);
  });
});

describe("buyList.js Cash/Credit math, customer gate, inline qty & hold/resume", () => {
  it("computes Cash/Credit offers and gates Store Credit checkout on linked customer", () => {
    state.buyList = [{
      rowId: 1, name: "Fetch Land", set: "MH2", num: "244",
      productLineId: 1, baseSku: 0, condition: "Near Mint", foilType: "Normal",
      qty: 2, marketPrice: 10.00,
    }];
    setBuyPayout("cash");
    updateBuyTotals();
    assert.equal(el.buyTotalMarket.textContent, "$20.00");
    assert.equal(el.buyTotalCash.textContent, "$11.00");
    assert.equal(el.buyTotalCredit.textContent, "$14.00");
    assert.equal(el.completeBuyBtn.disabled, false);

    setBuyPayout("credit");
    assert.equal(el.completeBuyBtn.disabled, true, "credit payout must require customer");
    app.buyCustomer = { id: "C1", name: "Alice", balance: 0 };
    setBuyPayout("credit");
    updateBuyTotals();
    assert.equal(el.completeBuyBtn.disabled, false);
  });

  it("renders compact 2-line buy rows and supports inline qty editing", () => {
    state.buyList = [{
      rowId: 12, name: "Ragavan", set: "MH2", num: "138",
      productLineId: 1, baseSku: 0, condition: "Near Mint", foilType: "Normal",
      qty: 1, marketPrice: 40.00,
    }];
    renderBuyList();
    assert.ok(el.buyList.innerHTML.includes("buy-pricing-inline"));
    assert.ok(el.buyList.innerHTML.includes('data-action="buy-editQty"'));

    const qtyBtn = createMockElement("button");
    qtyBtn.dataset.action = "buy-editQty";
    qtyBtn.dataset.id = "12";
    const rowWrap = createMockElement("div");
    rowWrap.appendChild(qtyBtn);

    el.buyList.dispatchEvent({ type: "click", target: qtyBtn });
    const inp = rowWrap.children[0];
    assert.equal(inp.tagName, "INPUT");
    inp.value = "3";
    el.buyList.dispatchEvent({ type: "keydown", key: "Enter", target: inp });
    assert.equal(state.buyList[0].qty, 3);
  });
});

describe("inventorySync, connectionGate & background", () => {
  const SAMPLE_CSV = [
    "TCGplayer Id,Product Line,Set Name,Product Name,Title,Number,Rarity,Condition,Total Quantity,TCG Market Price,TCG Marketplace Price,Photo URL",
    "501,Magic,MH3,Bolt,Bolt,100,U,Near Mint,2,1.00,1.50,",
  ].join("\n");

  it("loadInventory loads CSV silently and refreshInventoryIfStale respects checkout guard", async () => {
    let csvFetches = 0;
    env.setFetch(async url => {
      if (String(url).includes("DownloadMyExportCSV")) {
        csvFetches++;
        return new Response(SAMPLE_CSV, { status: 200, headers: { "Content-Type": "text/csv" } });
      }
      return new Response("{}", { status: 200 });
    });

    const res = await loadInventory({ manual: false, silent: true });
    assert.equal(res.ok, true);
    assert.equal(csvFetches, 1);

    app.inventoryLoadedAt = Date.now() - 60 * 60 * 1000;
    app.isCheckingOut = true;
    refreshInventoryIfStale(1000);
    assert.equal(csvFetches, 1, "must skip auto-refresh while checkout is in flight");

    app.isCheckingOut = false;
    startInventoryPolling();
    assert.equal(env.intervals.length, 1);
  });

  it("checkSession reloads inventory and restarts pollers on reconnect", async () => {
    let reloaded = false;
    let invPolled = false;
    let ordersPolled = false;
    hooks.loadInventory = async () => { reloaded = true; return { ok: true }; };
    hooks.startInventoryPolling = () => { invPolled = true; };
    hooks.startOrdersPolling = () => { ordersPolled = true; };
    hooks.refreshUnshippedOrders = async () => {};

    enableConnectionGate();
    app.sessionOk = false;
    app.inventory.set("501", { qty: 2, price: 1.5 });
    env.setFetch(async url => {
      if (String(url).includes("/catalog/product-lines")) {
        return new Response(JSON.stringify([{ id: 1, name: "Magic" }]), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    const ok = await checkSession();
    assert.equal(ok, true);
    assert.equal(reloaded, true);
    assert.equal(invPolled, true);
    assert.equal(ordersPolled, true);
  });

  it("background ENSURE_BACKGROUND_ALARMS registers alarms and sellerportal cookie fallback resolves sellerKey", async () => {
    const resp = await new Promise(resolve => {
      env.chrome.runtime.onMessage.fire({ type: "ENSURE_BACKGROUND_ALARMS" }, {}, resolve);
    });
    assert.deepEqual(resp, { ok: true });
    assert.ok(env.alarmsStore.has(ALARM_UNSHIPPED_BADGE));
    assert.ok(env.alarmsStore.has(ALARM_AUTO_SYNC_ONLINE));

    env.setCookies([{ name: "LastSeller", value: "portal-key-99", domain: "sellerportal.tcgplayer.com" }]);
    const keyResp = await new Promise(resolve => {
      env.chrome.runtime.onMessage.fire({ type: "GET_TCGP_SELLER_KEY" }, {}, resolve);
    });
    assert.deepEqual(keyResp, { sellerKey: "portal-key-99" });

    // Trigger alarm handler cleanly with mocked endpoints
    const sentToTabs = [];
    env.chrome.tabs.query = async () => [{ id: 42 }];
    env.chrome.tabs.sendMessage = async (_id, msg) => { sentToTabs.push(msg); };
    env.setFetch(async () => new Response(JSON.stringify({ totalItems: 3 }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    await handleBackgroundAlarm({ name: ALARM_UNSHIPPED_BADGE });
    assert.ok(sentToTabs.some(m => m.type === "POS_BACKGROUND_TICK" && m.reason === "unshipped-badge"));
  });
});
