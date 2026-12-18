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
import { analyzeInventorySpikes, analyzeInventoryBanlist } from "../api/alertsEngine.js";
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
  focusManualSearch, trapFocus, showToast, esc,
} from "./posState.js";
import {
  checkSession, checkSheetsConnection, enableConnectionGate,
  markSheetsDisconnected, markSheetsConnected, initConnectionGate,
} from "./connectionGate.js";
import { computeSku, resolvePrice, computeCartTotals, hydrateRowMarketPricing } from "./pricing.js";
import { renderCart, renderHeldCartsBar, updateTotals, initCartEvents, findMatchingCartRow } from "./cart.js";
import { fetchCatalogResults, initSearchEvents } from "./search.js";
import {
  setScannerCollapsed, updateScannerAvailability, captureFrame,
  renderQueue, initScannerEvents,
} from "./scanner.js";
import { closeVerifyModal, initVerifyModal } from "./verifyModal.js";
import { finishAndClear, initCheckoutEvents } from "./checkout.js";
import {
  loadInventory, loadScryfallSets, loadCatalogSets,
  stampInventoryFromProductCache, syncMissingInventoryImages, initInventoryRefreshUI,
} from "./inventorySync.js";
import {
  loadAllSettings, saveSettings, applyFoilMults, initSettingsUI, refreshSettingsMetadataUI,
} from "./settings.js";
import {
  initOrderConflictsUI, refreshUnshippedOrders,
  startOrdersPolling, closeOrdersModal, getOrderConflict,
} from "./orderConflicts.js";
import {
  initPriceCheckUI, openPriceCheckModal, closePriceCheckModal,
} from "./priceCheck.js";
import {
  initStockAdjustUI, closeStockAdjustModal,
} from "./stockAdjust.js";
import {
  initRepriceUI, closeRepriceModal, closeRepriceApplyModal,
} from "./repriceModal.js";
import {
  initAlertsUI, closeAlertsModal, refreshAlerts,
} from "./alertsModal.js";
import {
  initDisplaysUI, closeDisplaysModal, refreshDisplaysIfOpen,
} from "./displaysModal.js";
import {
  initPruneUI, closePruneModal, openPruneModal,
} from "./pruneModal.js";
import {
  initToolHelp, isToolHelpOpen, openToolHelp, closeToolHelp, TOOL_HELP_CONTENT,
} from "./toolHelp.js";
import {
  initStoreCreditModal, closeStoreCreditModal,
} from "./storeCreditModal.js";
import {
  initCustomersModal, openCustomersModal, closeCustomersModal,
} from "./customersModal.js";

let _plSwitchSeq     = 0;
let _scanSwitchSeq   = 0;
let _helpTrapCleanup = null;

function openHelpModal() {
  if (!el.helpModal) return;
  el.helpModal.classList.add("open");
  _helpTrapCleanup = trapFocus(el.helpModal);
}

function closeHelpModal() {
  if (!el.helpModal) return;
  el.helpModal.classList.remove("open");
  if (_helpTrapCleanup) { _helpTrapCleanup(); _helpTrapCleanup = null; }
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
  if (el.manualFoilWrap) el.manualFoilWrap.style.display = showFoil ? "" : "none";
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

  // Keep scanner synced when user picks a scannable game tab, without disabling it on All/RFT
  if (cfg.qlProductLineId != null && id !== app.scanProductLineId) {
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
  document.addEventListener("mouseover", e => {
    const img = cardImgFromTarget(e.target);
    const baseSrc = img ? (img.dataset.fbApplied ? img.src : (img.dataset.origSrc || img.src)) : "";
    if (!img || isPlaceholderImg(baseSrc)) { previewEl.style.display = "none"; return; }
    previewImg.src              = getLargeSrc(baseSrc);
    previewImg.dataset.fallback = getFallbackSrc(baseSrc);
    previewEl.style.display     = "block";
    positionPreview(e.clientX, e.clientY);
  }, true);
  document.addEventListener("mouseout", e => {
    if (cardImgFromTarget(e.target)) previewEl.style.display = "none";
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
  return [
    "connection-gate-modal", "verify-modal", "checkout-modal", "confirm-modal",
    "history-modal", "settings-pane", "price-check-modal", "stock-adjust-modal",
    "orders-modal", "help-modal", "reprice-modal", "reprice-apply-modal",
    "alerts-modal", "displays-modal", "store-credit-modal", "customers-modal",
  ].some(id => document.getElementById(id)?.classList.contains("open"));
}

window.addEventListener("keydown", e => {
  const tag     = e.target?.tagName || "";
  const inInput = ["INPUT", "TEXTAREA", "SELECT"].includes(tag);

  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    const plByDigit = { Digit0: 0, Digit1: 1, Digit2: 3, Digit3: 4, Digit4: 89 };
    if (plByDigit[e.code] !== undefined) { e.preventDefault(); switchProductLine(plByDigit[e.code]); return; }
    if (e.code === "KeyS") { e.preventDefault(); closeToolHelp(); setScannerCollapsed(!state.scannerCollapsed); return; }

    const toggleModalOrPane = (modalEl, onClose, onOpen) => {
      e.preventDefault();
      closeToolHelp();
      if (modalEl?.classList.contains("open")) onClose?.();
      else if (!anyModalOrPaneOpen()) onOpen?.();
    };

    if (e.code === "KeyP") {
      toggleModalOrPane(el.priceCheckModal, closePriceCheckModal, openPriceCheckModal);
      return;
    }
    if (e.code === "KeyR") {
      toggleModalOrPane(el.repriceModal, closeRepriceModal, () => el.repriceBtn?.click());
      return;
    }
    if (e.code === "KeyD") {
      toggleModalOrPane(el.displaysModal, closeDisplaysModal, () => el.displaysBtn?.click());
      return;
    }
    if (e.code === "KeyA") {
      toggleModalOrPane(el.alertsModal, closeAlertsModal, () => el.alertsPill?.click());
      return;
    }
    if (e.code === "KeyO") {
      toggleModalOrPane(el.ordersModal, closeOrdersModal, () => el.ordersPill?.click());
      return;
    }
    if (e.code === "KeyH") {
      toggleModalOrPane(
        document.getElementById("history-modal"),
        () => document.getElementById("close-history-footer-btn")?.click(),
        () => document.getElementById("history-btn")?.click()
      );
      return;
    }
    if (e.code === "KeyU") {
      toggleModalOrPane(el.customersModal, closeCustomersModal, openCustomersModal);
      return;
    }
    if (e.code === "KeyN") {
      toggleModalOrPane(el.pruneModal, closePruneModal, openPruneModal);
      return;
    }
    if (e.code === "Comma") {
      toggleModalOrPane(
        el.settingsPane,
        () => el.closeSettingsBtn?.click(),
        () => el.settingsBtn?.click()
      );
      return;
    }
    if (e.code === "KeyI" && !anyModalOrPaneOpen()) {
      e.preventDefault();
      el.btnInStockToggle?.click();
      return;
    }
    if (e.code === "KeyK" && !anyModalOrPaneOpen()) {
      e.preventDefault();
      el.creditInput?.focus();
      el.creditInput?.select();
      return;
    }
    if (e.code === "Backspace" && !anyModalOrPaneOpen() && state.cart.length > 0) {
      e.preventDefault();
      el.clearCartBtn?.click();
      return;
    }
  }

  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === "Enter") {
    if (!anyModalOrPaneOpen() && el.checkoutBtn && !el.checkoutBtn.disabled) {
      e.preventDefault();
      el.checkoutBtn.click();
      return;
    }
  }

  if (e.key === "?" && !inInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (el.helpModal?.classList.contains("open")) {
      e.preventDefault();
      closeHelpModal();
      return;
    }
    if (!anyModalOrPaneOpen()) {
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
    if (el.helpModal?.classList.contains("open"))        { closeHelpModal(); return; }
    if (el.repriceApplyModal?.classList.contains("open")) { closeRepriceApplyModal(); return; }
    if (el.priceCheckModal?.classList.contains("open"))  { closePriceCheckModal(); return; }
    if (el.stockAdjustModal?.classList.contains("open")) { closeStockAdjustModal(); return; }
    if (el.repriceModal?.classList.contains("open"))     { closeRepriceModal(); return; }
    if (el.alertsModal?.classList.contains("open"))      { closeAlertsModal(); return; }
    if (el.displaysModal?.classList.contains("open"))    { closeDisplaysModal(); return; }
    if (el.pruneModal?.classList.contains("open"))       { closePruneModal(); return; }
    if (el.ordersModal?.classList.contains("open"))      { closeOrdersModal(); return; }
    if (el.storeCreditModal?.classList.contains("open")) { closeStoreCreditModal(); return; }
    if (el.customersModal?.classList.contains("open"))   { closeCustomersModal(); return; }
    if (document.getElementById("history-modal")?.classList.contains("open")) {
      document.getElementById("close-history-footer-btn")?.click();
      return;
    }
    if (el.settingsPane?.classList.contains("open"))     { el.closeSettingsBtn?.click(); return; }
    if (el.confirmModal.classList.contains("open"))      { el.confirmCancelBtn.click(); return; }
    if (el.verifyModal.classList.contains("open"))       { closeVerifyModal(); return; }
    if (el.checkoutModal.classList.contains("open") && !el.closeCheckoutX.disabled) {
      el.closeCheckoutX.click();
      return;
    }
    if (el.manualTray.classList.contains("open")) {
      el.manualTray.classList.remove("open");
      focusManualSearch();
      return;
    }
    if (el.toolsMenuPopover?.classList.contains("open")) {
      el.toolsMenuPopover.classList.remove("open");
      el.toolsMenuBtn?.setAttribute("aria-expanded", "false");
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
    const maxW = Math.min(640, Math.round(window.innerWidth * 0.55));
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
initAlertsUI();
initDisplaysUI();
initPruneUI();
initCartEvents();
initInventoryRefreshUI();
initToolHelp();

/* ── Header Tools ▾ dropdown ────────────────────────────────────── */
{
  const closeToolsMenu = () => {
    if (!el.toolsMenuPopover?.classList.contains("open")) return;
    closeToolHelp({ onlyIfAnchoredIn: el.toolsMenuPopover });
    el.toolsMenuPopover?.classList.remove("open");
    el.toolsMenuBtn?.setAttribute("aria-expanded", "false");
  };
  el.toolsMenuBtn?.addEventListener("click", e => {
    e.stopPropagation();
    const opening = !el.toolsMenuPopover?.classList.contains("open");
    if (!opening) closeToolHelp({ onlyIfAnchoredIn: el.toolsMenuPopover });
    el.toolsMenuPopover?.classList.toggle("open", opening);
    el.toolsMenuBtn?.setAttribute("aria-expanded", String(opening));
  });
  el.toolsMenuPopover?.addEventListener("click", e => {
    if (e.target.closest(".tools-menu-item")) closeToolsMenu();
  });
  document.addEventListener("click", e => {
    if (!e.target.closest("#tools-menu-wrap") && !e.target.closest("#tool-help-popover")) {
      closeToolsMenu();
    }
  });
}

hooks.onInventoryLoaded = ({ isCached } = {}) => {
  refreshAlerts({ updateBaseline: !isCached }).catch(() => {});
  refreshDisplaysIfOpen();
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
  trapFocus,
  () => app.settingsCfg.posHistPageSize || 10,
  connected => {
    if (connected) markSheetsConnected();
    else markSheetsDisconnected("Google Sheets authorization required.");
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
  });

  try {
    const saved = await chrome.storage.session.get(["posCart", "posHeldCarts"]);
    if (Array.isArray(saved.posHeldCarts)) {
      state.heldCarts = saved.posHeldCarts;
      renderHeldCartsBar();
    }
    if (saved.posCart && Array.isArray(saved.posCart) && saved.posCart.length) {
      state.cart    = saved.posCart;
      app.nextRowId = Math.max(0, ...state.cart.map(r => Number(r.rowId) || 0)) + 1;
      showToast(`Restored ${saved.posCart.length} cart item(s) from previous session.`, {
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
  el.taxInput.value   = (Number(app.settingsCfg.posTaxRate) || 0).toFixed(1);

  renderQueue();
  renderCart();
  initSettingsUI();
  initStoreCreditModal();
  initCustomersModal();

  loadScryfallSets();
  loadCatalogSets();

  const [tcgpOk] = await Promise.all([
    checkSession(),
    checkSheetsConnection(),
  ]);
  enableConnectionGate();

  if (tcgpOk) {
    loadInventory();
    if (!window.__POS_TEST_MODE) {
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
    get PRODUCT_LINE_CONFIGS()           { return PRODUCT_LINE_CONFIGS; },
    get parseLiveExportCSV()             { return parseLiveExportCSV; },
    get buildDeductionCSV()              { return buildDeductionCSV; },
    get resolvePrice()                   { return resolvePrice; },
    get computeCartTotals()              { return computeCartTotals; },
    get fetchCatalogResults()            { return fetchCatalogResults; },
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
    get analyzeInventorySpikes()         { return analyzeInventorySpikes; },
    get analyzeInventoryBanlist()        { return analyzeInventoryBanlist; },
    get buildProductDisplayList()        { return buildProductDisplayList; },
    get classifyMtgColor()               { return classifyMtgColor; },
    get findMatchingCartRow()            { return findMatchingCartRow; },
    get TOOL_HELP_CONTENT()              { return TOOL_HELP_CONTENT; },
    get openToolHelp()                   { return openToolHelp; },
    get closeToolHelp()                  { return closeToolHelp; },
  };
}
