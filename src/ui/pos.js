/**
 * pos.js — thin POS entry point & coordinator.
 * Wires session checks, product-line switching, hover preview, image fallback,
 * global keyboard shortcuts, drawer resize, startup bootstrap, and test hook.
 */
import {
  placeholderSvgDataUri, isPlaceholderImg, getProductIdCache,
} from "../api/httpHelpers.js";
import { getCachedThumbnailObjectUrl, isCacheableThumbnailUrl } from "../api/thumbnailCache.js";
import { parseLiveExportCSV, buildDeductionCSV, buildStockAdjustmentCSV, getUniqueInventoryEntries } from "../api/pricingApi.js";
import { classifyMtgColor } from "../api/mtgMetaCache.js";
import { buildProductDisplayList } from "../api/displaysEngine.js";
import {
  getProductLineVariants, buildBatchOptions,
  MTG_DEFAULT_OPTIONS, fetchMpProductLineFacets,
} from "../api/qlApi.js";
import { setSheetConfig }   from "./sheetsIntegration.js";
import { initHistoryModal } from "./historyModal.js";
import {
  app, state, el, hooks, PRODUCT_LINE_CONFIGS, ALL_PRODUCTS_CONFIG,
  getProductLineConfigById, conditionsByPl,
  getConditionsForProductLine, getFoilTypesForProductLine,
  mergeProductLineMetadata, persistCart,
  focusManualSearch, pushModal, popModal, popTopModal, hasOpenModal, showToast, esc,
} from "./posState.js";
import {
  checkSession, checkSheetsConnection, enableConnectionGate,
  markSheetsDisconnected, markSheetsConnected, initConnectionGate,
} from "./connectionGate.js";
import { computeSku, resolvePrice, computeCartTotals, hydrateRowMarketPricing } from "./pricing.js";
import { renderCart, renderHeldCartsBar, updateTotals, initCartEvents, findMatchingCartRow } from "./cart.js";
import { fetchCatalogResults, initSearchEvents, parseSmartSearchQuery } from "./search.js";
import {
  setScannerCollapsed, updateScannerAvailability, captureFrame,
  renderQueue, initScannerEvents,
} from "./scanner.js";
import { initVerifyModal } from "./verifyModal.js";
import { finishAndClear, initCheckoutEvents } from "./checkout.js";
import {
  loadInventory, loadScryfallSets, loadCatalogSets,
  stampInventoryFromProductCache, syncMissingInventoryImages,
  initInventoryRefreshUI, startInventoryPolling, refreshInventoryIfStale,
} from "./inventorySync.js";
import {
  loadAllSettings, saveSettings, applyFoilMults, initSettingsUI, refreshSettingsMetadataUI,
} from "./settings.js";
import {
  initOrderConflictsUI, refreshUnshippedOrders, refreshOrdersIfStale,
  startOrdersPolling, closeOrdersModal, getOrderConflict, renderOrdersModalBody,
} from "./orderConflicts.js";
import {
  initPriceCheckUI, openPriceCheckModal, closePriceCheckModal,
} from "./priceCheck.js";
import { initStockAdjustUI } from "./stockAdjust.js";
import {
  initRepriceUI, closeRepriceApplyModal,
} from "./repriceModal.js";
import {
  initDisplaysUI, refreshDisplaysIfOpen,
} from "./displaysModal.js";
import {
  initPruneUI, openPruneModal,
} from "./pruneModal.js";
import {
  initBatchRemoveUI, openBatchRemoveModal, refreshBatchRemoveIfOpen,
} from "./batchRemoveModal.js";
import {
  initToolHelp, isToolHelpOpen, openToolHelp, closeToolHelp, TOOL_HELP_CONTENT,
} from "./toolHelp.js";
import { initStoreCreditModal } from "./storeCreditModal.js";
import {
  initCustomersModal, openCustomersModal, closeCustomersModal,
} from "./customersModal.js";
import { initBuyListEvents } from "./buyList.js";

let _plSwitchSeq     = 0;
let _scanSwitchSeq   = 0;

function openHelpModal() {
  if (!el.helpModal) return;
  el.helpModal.classList.add("open");
  pushModal(el.helpModal, { onClose: closeHelpModal });
}

function closeHelpModal() {
  if (!el.helpModal) return;
  el.helpModal.classList.remove("open");
  popModal(el.helpModal);
}

/* ── Workspace Shell Navigation ─────────────────────────────────── */
const WORKSPACE_VIEWS = ["register", "orders", "customers", "history", "inventory", "settings"];

function switchWorkspaceView(viewName, { subTab = null, settingsTab = null, openAction = null } = {}) {
  const target = WORKSPACE_VIEWS.includes(viewName) ? viewName : "register";
  closeToolHelp();
  state.activeView = target;

  // Toggle workspace panels using .active
  const map = {
    register:  el.viewRegister,
    orders:    el.ordersModal,
    customers: el.customersModal,
    history:   document.getElementById("history-modal"),
    inventory: el.viewInventory,
    settings:  el.settingsPane,
  };
  for (const [name, viewEl] of Object.entries(map)) {
    if (!viewEl) continue;
    const active = name === target;
    viewEl.classList.toggle("active", active);
    if (name === "settings") {
      const overGate = active && Boolean(el.connectionGateModal?.classList.contains("open"));
      viewEl.classList.toggle("settings-over-gate", overGate);
      if (active) {
        viewEl.removeAttribute("aria-hidden");
        el.settingsBtn?.setAttribute("aria-expanded", "true");
      } else {
        viewEl.setAttribute("aria-hidden", "true");
        el.settingsBtn?.setAttribute("aria-expanded", "false");
      }
    }
  }

  // Update left rail active button state
  el.appNavRail?.querySelectorAll("[data-nav-view]").forEach(btn => {
    const active = btn.dataset.navView === target;
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });

  if (target === "inventory") {
    const tab = subTab || state.activeInvTab || "reprice";
    state.activeInvTab = tab;
    switchInventorySubTab(tab, { openAction });
  }
  if (target === "settings" && settingsTab) {
    hooks.openSettingsTab?.(settingsTab);
  }
  if (target === "register") {
    setTimeout(() => { if (!hasOpenModal()) focusManualSearch(); }, 20);
  }
}
hooks.switchView = switchWorkspaceView;

function switchInventorySubTab(tab, { openAction = null } = {}) {
  const valid = ["reprice", "displays", "prune", "batch-remove"].includes(tab) ? tab : "reprice";
  state.activeInvTab = valid;
  const subviews = {
    reprice:        el.repriceModal,
    displays:       el.displaysModal,
    prune:          el.pruneModal,
    "batch-remove": el.batchRemoveModal,
  };
  const btns = {
    reprice:        el.repriceBtn,
    displays:       el.displaysBtn,
    prune:          el.pruneBtn,
    "batch-remove": el.batchRemoveBtn,
  };
  for (const [k, viewEl] of Object.entries(subviews)) {
    const active = k === valid;
    viewEl?.classList.toggle("active", active);
    if ((k === "prune" || k === "batch-remove") && viewEl) {
      if (active) viewEl.removeAttribute("hidden");
      else viewEl.setAttribute("hidden", "");
    }
    btns[k]?.classList.toggle("active", active);
    btns[k]?.setAttribute("aria-selected", String(active));
  }
  openAction?.();
}

/* ── Dynamic select builders ────────────────────────────────────── */
function updateConditionSelects() {
  const condNames = Object.keys(app.conditions);
  const optsHtml  = `<option value="">Any</option>` +
    condNames.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("");

  const prevManual = el.manualCond.value;
  el.manualCond.innerHTML = optsHtml;
  if ([...el.manualCond.options].some(o => o.value === prevManual)) el.manualCond.value = prevManual;

  if (el.settingsDefaultCond) {
    const allConds = new Set(condNames);
    for (const map of conditionsByPl.values()) {
      for (const c of Object.keys(map)) allConds.add(c);
    }
    const prevSetting = el.settingsDefaultCond.value || app.settingsCfg.posDefaultCond || "";
    el.settingsDefaultCond.innerHTML = `<option value="">Any</option>` +
      [...allConds].map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    if ([...el.settingsDefaultCond.options].some(o => o.value === prevSetting)) {
      el.settingsDefaultCond.value = prevSetting;
    }
  }
}

function updateFoilSelects() {
  const opts = `<option value="">Any</option>` +
    Object.keys(app.foilTypes).map(f => {
      const label = f.startsWith("- ") ? f.slice(2) : f;
      return `<option value="${esc(f)}">${esc(label)}</option>`;
    }).join("");
  const prevManual = el.manualFoil.value;
  const prevVerify = el.verifyFoil.value;
  el.manualFoil.innerHTML = opts;
  el.verifyFoil.innerHTML = opts;
  if ([...el.manualFoil.options].some(o => o.value === prevManual)) el.manualFoil.value = prevManual;
  if ([...el.verifyFoil.options].some(o => o.value === prevVerify)) el.verifyFoil.value = prevVerify;
}

hooks.onMetadataChanged = ({ plId, condChanged, foilChanged }) => {
  if (condChanged) updateConditionSelects();
  if (foilChanged) {
    if (plId === app.productLineId || app.productLineId === 0) updateFoilSelects();
    refreshSettingsMetadataUI();
  }
};

/* ── Product-line switching & API metadata hydration ────────────── */
function applyVariants(variants, plId = app.productLineId) {
  const options  = variants?.options ?? [];
  const printOpt = options.find(o => o.title?.toLowerCase() === "printing");
  const condOpt  = options.find(o => o.title?.toLowerCase() === "condition");

  mergeProductLineMetadata(plId, {
    conditions: (condOpt?.values  ?? []).map(v => v.description).filter(Boolean),
    printings:  (printOpt?.values ?? []).map(v => v.description).filter(Boolean),
  });

  if (Number(plId) === app.productLineId || app.productLineId === 0) {
    app.foilTypes  = { ...getFoilTypesForProductLine(app.productLineId) };
    app.conditions = { ...getConditionsForProductLine(app.productLineId) };
  }
}

async function hydrateProductLineMetadata(plId) {
  const cfg = PRODUCT_LINE_CONFIGS[plId];
  if (!cfg) return { variants: null, facets: null };

  const [variantsRes, facetsRes] = await Promise.allSettled([
    cfg.qlProductLineId != null && app.sessionOk
      ? getProductLineVariants(cfg.qlProductLineId)
      : Promise.resolve(null),
    cfg.mpProductLineSlug
      ? fetchMpProductLineFacets(cfg.mpProductLineSlug)
      : Promise.resolve(null),
  ]);

  const variants = variantsRes.status === "fulfilled" ? variantsRes.value : null;
  const facets   = facetsRes.status   === "fulfilled" ? facetsRes.value   : null;

  if (variants) applyVariants(variants, plId);
  if (facets && (facets.conditions?.length || facets.printings?.length)) {
    mergeProductLineMetadata(plId, {
      conditions: facets.conditions,
      printings:  facets.printings,
    });
  }
  return { variants, facets };
}

function syncProductLineUI(cfg, newId) {
  el.plQuickTabs?.querySelectorAll(".pl-quick-tab").forEach(btn => {
    const active = Number(btn.dataset.plid) === newId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });

  const showSet = cfg.showSetCode === true;
  el.manualSetWrap.style.display = showSet ? "" : "none";
  el.verifySetWrap.style.display = showSet ? "" : "none";
  if (!showSet) el.manualSet.value = "";

  const showFoil = cfg.showFoilSelect !== false;
  if (el.manualFoilWrap) el.manualFoilWrap.classList.toggle("field-disabled", !showFoil);
  if (el.manualFoil) {
    el.manualFoil.disabled = !showFoil;
    el.manualFoil.title = showFoil ? "" : "Printing filter not used for this game";
  }
  if (!showFoil) el.manualFoil.value = "";

  el.manualSet.placeholder = cfg.setPlaceholder;
  el.manualNum.placeholder = cfg.numPlaceholder;
  el.verifySet.placeholder = cfg.setPlaceholder;
  el.verifyNum.placeholder = cfg.numPlaceholder;

  updateScannerAvailability();
}

async function switchScanProductLine(newScanId, { persist = true } = {}) {
  const cfg = PRODUCT_LINE_CONFIGS[newScanId];
  if (!cfg || cfg.qlProductLineId == null) return;

  const mySeq = ++_scanSwitchSeq;
  app.scanProductLineId = Number(newScanId);
  if (persist) {
    app.settingsCfg.posScanPL = app.scanProductLineId;
    saveSettings({ posScanPL: app.scanProductLineId });
  }
  updateScannerAvailability();
  el.scannerStatus.textContent = `Scanner set to ${cfg.label}. Ready.`;

  const { variants } = await hydrateProductLineMetadata(app.scanProductLineId);
  if (_scanSwitchSeq !== mySeq) return;
  app.batchOptions = variants
    ? buildBatchOptions(variants)
    : (app.scanProductLineId === 1 ? MTG_DEFAULT_OPTIONS : []);
}
hooks.switchScanProductLine = switchScanProductLine;

async function switchProductLine(newId) {
  const id  = Number(newId);
  const cfg = id === 0 ? ALL_PRODUCTS_CONFIG : PRODUCT_LINE_CONFIGS[id];
  if (!cfg) return;

  const mySwitchSeq = ++_plSwitchSeq;
  app.productLineId = id;
  app.activeConfig  = cfg;
  app.conditions    = { ...getConditionsForProductLine(id) };
  app.foilTypes     = { ...getFoilTypesForProductLine(id) };

  syncProductLineUI(cfg, id);
  updateConditionSelects();
  updateFoilSelects();
  app.priceCache.clear();
  renderCart();
  hooks.refreshSearchOnFilterChange?.();

  // Keep scanner synced when user picks a scannable game tab — only when queue is empty
  if (cfg.qlProductLineId != null && id !== app.scanProductLineId && state.queue.length === 0) {
    switchScanProductLine(id).catch(() => {});
  }

  if (id === 0) return;

  const { variants } = await hydrateProductLineMetadata(id);
  if (_plSwitchSeq !== mySwitchSeq) return;

  if (cfg.qlProductLineId != null && id === app.scanProductLineId) {
    app.batchOptions = variants ? buildBatchOptions(variants) : [];
  }
  app.conditions = { ...getConditionsForProductLine(id) };
  app.foilTypes  = { ...getFoilTypesForProductLine(id) };
  updateConditionSelects();
  updateFoilSelects();
  app.priceCache.clear();
  renderCart();
  hooks.refreshSearchOnFilterChange?.();
}
hooks.switchProductLine = switchProductLine;

/* ── Product-line quick tabs ────────────────────────────────────── */
el.plQuickTabs?.addEventListener("click", async e => {
  const tab = e.target.closest(".pl-quick-tab");
  if (!tab) return;
  const newId = Number(tab.dataset.plid);
  if (newId !== app.productLineId) await switchProductLine(newId);
});

/* ── Card hover preview & delegated image fallback ──────────────── */
{
  const previewEl  = document.getElementById("card-preview");
  const previewImg = document.getElementById("card-preview-img");

  const cardImgFromTarget = t => (t.tagName === "IMG" && (t.classList.contains("card-img-fallback") || t.closest(".card-art"))) ? t : null;
  const getLargeSrc = src => {
    if (!src) return src;
    if (src.includes("tcgplayer-cdn")) return src.replace(/_\d+w\./, "_400w.");
    if (src.includes("product-images.tcgplayer.com/fit-in/")) return src.replace(/\/fit-in\/\d+x\d+\//, "/fit-in/400x558/");
    if (src.includes("cards.scryfall.io")) return src.replace("/small/", "/normal/");
    return src;
  };
  const getFallbackSrc = src => {
    if (!src) return src;
    if (src.includes("tcgplayer-cdn")) return src.replace(/_\d+w\./, "_200w.");
    if (src.includes("product-images.tcgplayer.com/fit-in/")) return src.replace(/\/fit-in\/\d+x\d+\//, "/fit-in/200x279/");
    return src;
  };
  const positionPreview = (clientX, clientY) => {
    const pw = 360, ph = 504, margin = 14;
    const x = (clientX + margin + pw > window.innerWidth) ? clientX - pw - margin : clientX + margin;
    const y = Math.max(8, Math.min(clientY - ph / 2, window.innerHeight - ph - 8));
    previewEl.style.left = x + "px";
    previewEl.style.top  = y + "px";
  };

  previewImg.addEventListener("error", () => {
    const fb = previewImg.dataset.fallback;
    if (fb && previewImg.src !== fb) previewImg.src = fb;
  });
  let _previewTimer = null;
  const clearPreviewTimer = () => {
    if (_previewTimer) { clearTimeout(_previewTimer); _previewTimer = null; }
  };
  const showPreviewForImg = (img, clientX, clientY) => {
    const baseSrc = img ? (img.dataset.fbApplied ? img.src : (img.dataset.origSrc || img.src)) : "";
    if (!img || isPlaceholderImg(baseSrc)) { previewEl.style.display = "none"; return; }
    previewImg.src              = getLargeSrc(baseSrc);
    previewImg.dataset.fallback = getFallbackSrc(baseSrc);
    previewEl.style.display     = "block";
    positionPreview(clientX, clientY);
  };
  document.addEventListener("mouseover", e => {
    const img = cardImgFromTarget(e.target);
    clearPreviewTimer();
    if (!img) { previewEl.style.display = "none"; return; }
    const cx = e.clientX, cy = e.clientY;
    _previewTimer = setTimeout(() => {
      _previewTimer = null;
      showPreviewForImg(img, cx, cy);
    }, 180);
  }, true);
  document.addEventListener("mouseout", e => {
    if (cardImgFromTarget(e.target)) {
      clearPreviewTimer();
      previewEl.style.display = "none";
    }
  }, true);
  document.addEventListener("scroll", () => {
    clearPreviewTimer();
    previewEl.style.display = "none";
  }, true);
  document.addEventListener("mousedown", () => {
    clearPreviewTimer();
    previewEl.style.display = "none";
  }, true);
  document.addEventListener("mousemove", e => {
    if (previewEl.style.display !== "none") positionPreview(e.clientX, e.clientY);
  });

  const hydrateThumbnailImg = img => {
    if (!img || img.tagName !== "IMG" || img.dataset.fbApplied) return;
    const src = img.getAttribute("src") || "";
    if (!isCacheableThumbnailUrl(src) || img.dataset.origSrc === src) return;
    img.dataset.origSrc = src;
    getCachedThumbnailObjectUrl(src).then(cachedSrc => {
      if (!cachedSrc || cachedSrc === src) return;
      if (img.dataset.origSrc === src && !img.dataset.fbApplied && img.getAttribute("src") === src) {
        img.src = cachedSrc;
      }
    }).catch(() => {});
  };

  if (typeof MutationObserver !== "undefined" && document.body) {
    const thumbObserver = new MutationObserver(mutations => {
      for (const m of mutations) {
        if (m.type === "attributes" && m.attributeName === "src") {
          if (m.target.classList?.contains("card-img-fallback")) hydrateThumbnailImg(m.target);
          continue;
        }
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === "IMG" && node.classList?.contains("card-img-fallback")) {
            hydrateThumbnailImg(node);
          } else if (node.querySelectorAll) {
            node.querySelectorAll("img.card-img-fallback").forEach(hydrateThumbnailImg);
          }
        }
      }
    });
    thumbObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
  }
}

document.addEventListener("error", e => {
  if (e.target.tagName === "IMG" && e.target.classList.contains("card-img-fallback")) {
    if (e.target.dataset.fbApplied) return;
    e.target.dataset.fbApplied = "1";
    const rowPlId = Number(e.target.dataset.plid);
    const cfg     = (rowPlId && PRODUCT_LINE_CONFIGS[rowPlId]) || app.activeConfig;
    e.target.src  = cfg?.fallback || placeholderSvgDataUri("TCG");
  }
}, true);

/* ── Global keyboard shortcuts ──────────────────────────────────── */
function anyModalOrPaneOpen() {
  if (hasOpenModal()) return true;
  if (state.activeView !== "register") return true;
  return [
    "connection-gate-modal", "verify-modal", "checkout-modal", "confirm-modal",
    "price-check-modal", "stock-adjust-modal", "help-modal",
    "reprice-apply-modal", "store-credit-modal", "buy-modal",
  ].some(id => document.getElementById(id)?.classList.contains("open"));
}

window.addEventListener("keydown", e => {
  const tag     = e.target?.tagName || "";
  const inInput = ["INPUT", "TEXTAREA", "SELECT"].includes(tag);

  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    const plByDigit = { Digit0: 0, Digit1: 1, Digit2: 3, Digit3: 4, Digit4: 89 };
    if (el.priceCheckModal?.classList.contains("open")) {
      if (plByDigit[e.code] !== undefined) {
        e.preventDefault();
        hooks.setPriceCheckPl?.(plByDigit[e.code]);
        return;
      }
    }
    if (plByDigit[e.code] !== undefined && !anyModalOrPaneOpen()) {
      e.preventDefault();
      switchProductLine(plByDigit[e.code]);
      return;
    }
    if (e.code === "KeyB" && !anyModalOrPaneOpen()) {
      e.preventDefault();
      hooks.toggleBuyMode?.();
      return;
    }
    if (e.code === "KeyS" && !anyModalOrPaneOpen()) {
      e.preventDefault();
      closeToolHelp();
      setScannerCollapsed(!state.scannerCollapsed);
      return;
    }

    const toggleViewShortcut = (viewName, openTrigger) => {
      if (hasOpenModal()) return;
      e.preventDefault();
      closeToolHelp();
      if (state.activeView === viewName) {
        switchWorkspaceView("register");
      } else {
        openTrigger?.();
      }
    };

    const toggleModalOrPane = (modalEl, onClose, onOpen) => {
      e.preventDefault();
      closeToolHelp();
      if (modalEl?.classList.contains("open")) onClose?.();
      else if (!hasOpenModal()) onOpen?.();
    };

    if (e.code === "KeyP") {
      toggleModalOrPane(el.priceCheckModal, closePriceCheckModal, openPriceCheckModal);
      return;
    }
    if (e.code === "KeyR") {
      if (hasOpenModal()) return;
      e.preventDefault();
      closeToolHelp();
      if (state.activeView === "inventory" && state.activeInvTab === "reprice") switchWorkspaceView("register");
      else el.repriceBtn?.click();
      return;
    }
    if (e.code === "KeyD") {
      if (hasOpenModal()) return;
      e.preventDefault();
      closeToolHelp();
      if (state.activeView === "inventory" && state.activeInvTab === "displays") switchWorkspaceView("register");
      else el.displaysBtn?.click();
      return;
    }
    if (e.code === "KeyN") {
      if (hasOpenModal()) return;
      e.preventDefault();
      closeToolHelp();
      if (state.activeView === "inventory" && state.activeInvTab === "prune") switchWorkspaceView("register");
      else openPruneModal();
      return;
    }
    if (e.code === "KeyM") {
      if (hasOpenModal()) return;
      e.preventDefault();
      closeToolHelp();
      if (state.activeView === "inventory" && state.activeInvTab === "batch-remove") switchWorkspaceView("register");
      else openBatchRemoveModal();
      return;
    }
    if (e.code === "KeyO") {
      toggleViewShortcut("orders", () => el.ordersPill?.click());
      return;
    }
    if (e.code === "KeyH") {
      toggleViewShortcut("history", () => document.getElementById("history-btn")?.click());
      return;
    }
    if (e.code === "KeyU") {
      toggleViewShortcut("customers", openCustomersModal);
      return;
    }
    if (e.code === "Comma") {
      if (hasOpenModal() && !el.connectionGateModal?.classList.contains("open")) return;
      e.preventDefault();
      closeToolHelp();
      if (state.activeView === "settings") el.closeSettingsBtn?.click();
      else el.settingsBtn?.click();
      return;
    }
    if (e.code === "KeyI" && !anyModalOrPaneOpen()) {
      e.preventDefault();
      el.btnInStockToggle?.click();
      return;
    }
    if (e.code === "KeyK" && !anyModalOrPaneOpen()) {
      e.preventDefault();
      if (state.isBuyMode) {
        el.buyCustomerLookupBtn?.click();
      } else {
        el.creditInput?.focus();
        el.creditInput?.select();
      }
      return;
    }
    if (e.code === "Backspace" && !anyModalOrPaneOpen()) {
      if (state.isBuyMode && state.buyList.length > 0) {
        e.preventDefault();
        el.clearBuyBtn?.click();
        return;
      }
      if (!state.isBuyMode && state.cart.length > 0) {
        e.preventDefault();
        el.clearCartBtn?.click();
        return;
      }
    }
  }

  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === "Enter") {
    if (!anyModalOrPaneOpen()) {
      if (state.isBuyMode && el.completeBuyBtn && !el.completeBuyBtn.disabled) {
        e.preventDefault();
        el.completeBuyBtn.click();
        return;
      }
      if (!state.isBuyMode && el.checkoutBtn && !el.checkoutBtn.disabled) {
        e.preventDefault();
        el.checkoutBtn.click();
        return;
      }
    }
  }

  if (e.key === "?" && !inInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (el.helpModal?.classList.contains("open")) {
      e.preventDefault();
      closeHelpModal();
      return;
    }
    if (!hasOpenModal()) {
      e.preventDefault();
      openHelpModal();
      return;
    }
  }

  if (e.key === "/" && !inInput && !anyModalOrPaneOpen()) {
    e.preventDefault();
    el.manualName.focus();
    el.manualName.select();
    return;
  }

  if (e.key === "Escape") {
    if (isToolHelpOpen())                                { closeToolHelp({ restoreFocus: true }); return; }
    if (popTopModal())                                   return;
    if (state.activeView === "settings")                 { el.closeSettingsBtn?.click(); return; }
    if (state.activeView === "orders")                   { closeOrdersModal(); return; }
    if (state.activeView === "customers")                { closeCustomersModal(); return; }
    if (state.activeView === "history")                  { document.getElementById("close-history-btn")?.click(); return; }
    if (state.activeView === "inventory") {
      if (el.repriceApplyModal?.classList.contains("open")) { closeRepriceApplyModal(); return; }
      if (state.activeInvTab === "displays") el.closeDisplaysBtn?.click();
      else if (state.activeInvTab === "prune") el.closePruneBtn?.click();
      else if (state.activeInvTab === "batch-remove") el.closeBatchRemoveBtn?.click();
      else el.closeRepriceBtn?.click();
      return;
    }
    if (el.manualTray.classList.contains("open")) {
      el.manualTray.classList.remove("open");
      focusManualSearch();
      return;
    }
  }

  if (e.code !== "Space") return;
  if (state.scannerCollapsed || PRODUCT_LINE_CONFIGS[app.scanProductLineId]?.qlProductLineId == null) return;
  if (anyModalOrPaneOpen() || inInput || tag === "BUTTON" || e.target?.closest(".result-card")) return;
  e.preventDefault();
  captureFrame();
});

/* ── Resize handle: search workspace ↔ cart sidebar ─────────────── */
(function initDrawerResize() {
  const handle     = document.getElementById("drawer-resize-handle");
  const mainLayout = el.mainLayout || document.getElementById("main-layout");
  const cartColEl  = el.cartCol    || document.getElementById("cart-col");
  if (!handle || !mainLayout || !cartColEl) return;

  let dragging = false, startX = 0, startW = 0;
  const beginDrag = clientX => {
    dragging = true;
    startX   = clientX;
    startW   = cartColEl.getBoundingClientRect().width;
    document.body.style.userSelect = "none";
    handle.classList.add("dragging");
  };
  const moveDrag = clientX => {
    if (!dragging) return;
    const scannerW = state.scannerCollapsed ? 0 : (el.scannerSidebar?.getBoundingClientRect().width || 0);
    const navW = el.appNavRail?.getBoundingClientRect().width || 0;
    const maxW = Math.min(640, Math.max(340, Math.round(window.innerWidth - navW - scannerW - 440)));
    const newW = Math.max(340, Math.min(startW + (startX - clientX), maxW));
    mainLayout.style.setProperty("--cart-width", `${newW}px`);
  };
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    handle.classList.remove("dragging");
  };

  handle.addEventListener("mousedown", e => { beginDrag(e.clientX); document.body.style.cursor = "ew-resize"; e.preventDefault(); });
  document.addEventListener("mousemove", e => moveDrag(e.clientX));
  document.addEventListener("mouseup", endDrag);
  handle.addEventListener("touchstart", e => { beginDrag(e.touches[0].clientX); e.preventDefault(); }, { passive: false });
  document.addEventListener("touchmove", e => { if (dragging) { moveDrag(e.touches[0].clientX); e.preventDefault(); } }, { passive: false });
  document.addEventListener("touchend", endDrag);
  handle.addEventListener("dblclick", () => { mainLayout.style.removeProperty("--cart-width"); });
})();

/* ── Wire sub-modules & bootstrap ───────────────────────────────── */
initConnectionGate();
initOrderConflictsUI();
initPriceCheckUI();
initStockAdjustUI();
initRepriceUI();
initDisplaysUI();
hooks.refreshDisplaysIfOpen = refreshDisplaysIfOpen;
initPruneUI();
initBatchRemoveUI();
initCartEvents();
initBuyListEvents();
initInventoryRefreshUI();
initToolHelp();

/* ── Left navigation rail bindings ──────────────────────────────── */
el.navRegisterBtn?.addEventListener("click", () => switchWorkspaceView("register"));
el.navInventoryBtn?.addEventListener("click", () => {
  const tab = state.activeInvTab || "reprice";
  if (tab === "displays") el.displaysBtn?.click();
  else if (tab === "prune") openPruneModal();
  else if (tab === "batch-remove") openBatchRemoveModal();
  else el.repriceBtn?.click();
});

hooks.onInventoryLoaded = (_opts = {}) => {
  refreshDisplaysIfOpen();
  refreshBatchRemoveIfOpen();
  hooks.rerenderSearchTray?.();
  hooks.refreshOpenPriceCheck?.();
  if (el.ordersModal?.classList.contains("active")) {
    renderOrdersModalBody();
  }
};

el.helpBtn?.addEventListener("click", openHelpModal);
el.closeHelpBtn?.addEventListener("click", closeHelpModal);
el.helpModal?.addEventListener("click", e => {
  if (e.target === el.helpModal) closeHelpModal();
});
initSearchEvents();
initScannerEvents();
initVerifyModal();
initCheckoutEvents();
initHistoryModal(
  null,
  () => app.settingsCfg.posHistPageSize || 15, // fallback matches SETTINGS_DEFAULTS
  connected => {
    if (connected) markSheetsConnected();
    else markSheetsDisconnected("Google Sheets authorization required.");
  },
  {
    onOpen:  () => switchWorkspaceView("history"),
    onClose: () => switchWorkspaceView("register"),
  }
);

(async () => {
  app.settingsCfg = await loadAllSettings();

  if (!app.settingsCfg.posSellerKey) {
    try {
      const { sellerKey } = await chrome.runtime.sendMessage({ type: "GET_TCGP_SELLER_KEY" });
      if (sellerKey) app.settingsCfg.posSellerKey = sellerKey;
    } catch { /* background may not be ready yet */ }
  }

  applyFoilMults(app.settingsCfg.posFoilMults);
  setScannerCollapsed(true, { persist: false });

  const savedPL = app.settingsCfg.posDefaultPL != null ? Number(app.settingsCfg.posDefaultPL) : 0;
  app.productLineId = (savedPL === 0 || PRODUCT_LINE_CONFIGS[savedPL]) ? savedPL : 0;
  app.activeConfig  = getProductLineConfigById(app.productLineId);
  app.conditions    = { ...getConditionsForProductLine(app.productLineId) };
  app.foilTypes     = { ...getFoilTypesForProductLine(app.productLineId) };

  const savedScanPL = Number(app.settingsCfg.posScanPL) || 1;
  app.scanProductLineId = PRODUCT_LINE_CONFIGS[savedScanPL]?.qlProductLineId != null
    ? savedScanPL
    : (PRODUCT_LINE_CONFIGS[app.productLineId]?.qlProductLineId != null ? app.productLineId : 1);

  syncProductLineUI(app.activeConfig, app.productLineId);
  setSheetConfig(app.settingsCfg.posSheetId, app.settingsCfg.posSheetTab, {
    onlineTab:    app.settingsCfg.posSheetOnlineTab,
    summaryTab:   app.settingsCfg.posSheetSummaryTab,
    creditTab:    app.settingsCfg.posSheetCreditTab,
    customersTab: app.settingsCfg.posSheetCustomersTab,
    buysTab:      app.settingsCfg.posSheetBuysTab,
  });

  try {
    const saved = await chrome.storage.session.get(["posCart", "posHeldCarts", "posBuyList", "posHeldBuys"]);
    if (Array.isArray(saved.posHeldCarts)) {
      state.heldCarts = saved.posHeldCarts;
      renderHeldCartsBar();
    }
    if (Array.isArray(saved.posHeldBuys)) {
      state.heldBuys = saved.posHeldBuys;
      hooks.renderBuyList?.();
    }
    if (saved.posCart && Array.isArray(saved.posCart) && saved.posCart.length) {
      state.cart    = saved.posCart;
      app.nextRowId = Math.max(app.nextRowId, Math.max(0, ...state.cart.map(r => Number(r.rowId) || 0)) + 1);
      showToast(`Restored ${saved.posCart.length} cart item(s) from previous session.`, {
        variant:    "info",
        durationMs: 3200,
      });
    }
    if (Array.isArray(saved.posBuyList) && saved.posBuyList.length) {
      state.buyList = saved.posBuyList;
      app.nextRowId = Math.max(app.nextRowId, Math.max(0, ...state.buyList.map(r => Number(r.rowId) || 0)) + 1);
      hooks.renderBuyList?.();
      hooks.updateBuyTotals?.();
      showToast(`Restored ${saved.posBuyList.length} buy list item(s) from previous session.`, {
        variant:    "info",
        durationMs: 3200,
      });
    }
  } catch { /* storage not available */ }

  updateConditionSelects();
  updateFoilSelects();

  const savedFoil = (app.settingsCfg.posDefaultFoil || {})[String(app.productLineId)] ?? "";
  if (app.activeConfig.showFoilSelect !== false && [...el.manualFoil.options].some(o => o.value === savedFoil)) {
    el.manualFoil.value = savedFoil;
  }
  el.manualCond.value = app.settingsCfg.posDefaultCond ?? "";

  renderQueue();
  renderCart();
  initSettingsUI();
  initStoreCreditModal();
  initCustomersModal();

  loadScryfallSets();
  loadCatalogSets();

  if (!window.__POS_TEST_MODE) {
    chrome.runtime?.sendMessage?.({ type: "ENSURE_BACKGROUND_ALARMS" })?.catch?.(() => {});
    chrome.runtime?.onMessage?.addListener((msg, _sender, respond) => {
      if (msg?.type === "POS_BACKGROUND_TICK") {
        if (app.sessionOk) {
          if (msg.unshippedCount != null && msg.unshippedCount !== (app.unshippedOrders?.orderCount ?? -1)) {
            refreshUnshippedOrders({ forceFull: false }).catch(() => {});
          } else {
            refreshOrdersIfStale(4 * 60 * 1000);
          }
          refreshInventoryIfStale(msg.reason === "auto-sync" ? 60_000 : 10 * 60 * 1000);
        }
        respond?.({ ok: true });
      }
      return false;
    });
  }

  const [tcgpOk] = await Promise.all([
    checkSession(),
    checkSheetsConnection(),
  ]);
  enableConnectionGate();

  if (tcgpOk) {
    loadInventory();
    if (!window.__POS_TEST_MODE) {
      startInventoryPolling();
      refreshUnshippedOrders().catch(() => {});
      startOrdersPolling();
    }
    const hydrateTargetId = app.productLineId > 0 ? app.productLineId : app.scanProductLineId;
    hydrateProductLineMetadata(hydrateTargetId).then(({ variants }) => {
      app.batchOptions = variants
        ? buildBatchOptions(variants)
        : (app.scanProductLineId === 1 ? MTG_DEFAULT_OPTIONS : []);
      if (app.activeConfig.showFoilSelect !== false && [...el.manualFoil.options].some(o => o.value === savedFoil)) {
        el.manualFoil.value = savedFoil;
      }
      if (app.settingsCfg.posDefaultCond && [...el.manualCond.options].some(o => o.value === app.settingsCfg.posDefaultCond)) {
        el.manualCond.value = app.settingsCfg.posDefaultCond;
      }
    }).catch(() => {
      app.batchOptions = app.scanProductLineId === 1 ? MTG_DEFAULT_OPTIONS : [];
    });
  } else {
    app.batchOptions = MTG_DEFAULT_OPTIONS;
    el.inventoryStatus.textContent = "Session expired — please sign into TCGplayer.";
    for (const r of state.cart) {
      if (!r.fromInventory && r.tcgplayerId && !r.skuPrices) hydrateRowMarketPricing(r);
    }
  }
})();

/* ── Test hook (activated only when test runner sets window.__POS_TEST_MODE) ── */
if (window.__POS_TEST_MODE) {
  window.__posTest = {
    get computeSku()                     { return computeSku; },
    get nextRowId()                      { return app.nextRowId; },
    get persistCart()                    { return persistCart; },
    get pendingBatchIds()                { return app.pendingBatchIds; },
    get _searchSeq()                     { return app.searchSeq; },
    get _priceCache()                    { return app.priceCache; },
    get inventory()                      { return app.inventory; },
    get sessionOk()                      { return app.sessionOk; },
    get sheetsOk()                       { return app.sheetsOk; },
    get state()                          { return state; },
    get settingsCfg()                    { return app.settingsCfg; },
    get PRODUCT_LINE_CONFIGS()           { return PRODUCT_LINE_CONFIGS; },
    get parseLiveExportCSV()             { return parseLiveExportCSV; },
    get buildDeductionCSV()              { return buildDeductionCSV; },
    get resolvePrice()                   { return resolvePrice; },
    get computeCartTotals()              { return computeCartTotals; },
    get fetchCatalogResults()            { return fetchCatalogResults; },
    get parseSmartSearchQuery()          { return parseSmartSearchQuery; },
    get stampInventoryFromProductCache() { return stampInventoryFromProductCache; },
    get syncMissingInventoryImages()     { return syncMissingInventoryImages; },
    get getProductIdCache()              { return getProductIdCache; },
    get switchProductLine()              { return switchProductLine; },
    get setScannerCollapsed()            { return setScannerCollapsed; },
    get loadInventory()                  { return loadInventory; },
    get finishAndClear()                 { return finishAndClear; },
    get renderCart()                     { return renderCart; },
    get updateTotals()                   { return updateTotals; },
    get FOIL_TYPES()                     { return app.foilTypes; },
    get CONDITIONS()                     { return app.conditions; },
    get buildStockAdjustmentCSV()        { return buildStockAdjustmentCSV; },
    get getOrderConflict()               { return getOrderConflict; },
    get unshippedOrders()                { return app.unshippedOrders; },
    get scanProductLineId()              { return app.scanProductLineId; },
    set scanProductLineId(v)             { app.scanProductLineId = v; },
    get getUniqueInventoryEntries()      { return getUniqueInventoryEntries; },
    get buildProductDisplayList()        { return buildProductDisplayList; },
    get classifyMtgColor()               { return classifyMtgColor; },
    get findMatchingCartRow()            { return findMatchingCartRow; },
    get TOOL_HELP_CONTENT()              { return TOOL_HELP_CONTENT; },
    get openToolHelp()                   { return openToolHelp; },
    get closeToolHelp()                  { return closeToolHelp; },
  };
}
