/**
 * verifyModal.js — Verify Flagged Card modal for low-confidence camera scans.
 */
import { stripLeadingZeros } from "../api/httpHelpers.js";
import { searchInventoryMap } from "../api/pricingApi.js";
import { searchMpCatalog } from "../api/qlApi.js";
import {
  app, state, el, hooks,
  getRowProductLineConfig, getRowProductLineId, buildFoilTypes,
  invalidateRowPriceCache, persistCart, persistBuyList, pushModal, popModal, renderConditionBadge, fmt, esc, roundCents,
} from "./posState.js";
import { resolvePrice, hydrateRowMarketPricing } from "./pricing.js";
import { renderCart, clearFlashForRowIds } from "./cart.js";
import { itemDedupKey, createCatalogMatcher, hasRealImg } from "./search.js";
import { initVerifyTypeahead } from "./typeahead.js";

let _verifySeq = 0;

function findVerifyingRow(rowId) {
  const cartRow = state.cart.find(r => r.rowId === rowId);
  if (cartRow) return { row: cartRow, list: "cart" };
  const buyRow = state.buyList.find(r => r.rowId === rowId);
  if (buyRow) return { row: buyRow, list: "buyList" };
  return { row: null, list: null };
}

export function openVerifyModal(rowId) {
  state.verifyingRowId = rowId;
  const { row }  = findVerifyingRow(rowId);
  const rowCfg   = getRowProductLineConfig(row);
  const rowFoils = buildFoilTypes(null, row);

  el.verifyModalTitle.textContent = row ? `Verify: ${row.name}` : "Verify Flagged Card";
  el.verifySetWrap.style.display  = rowCfg.showSetCode === true ? "" : "none";
  el.verifySet.placeholder        = rowCfg.setPlaceholder;
  el.verifyNum.placeholder        = rowCfg.numPlaceholder;
  el.verifyFoil.innerHTML = `<option value="">Any</option>` +
    Object.keys(rowFoils).map(f => `<option value="${esc(f)}">${esc(f)}</option>`).join("");
  el.verifySet.value  = (row?.set && row.set !== "???") ? row.set : "";
  el.verifyNum.value  = (row?.num && row.num !== "0")   ? row.num : "";
  el.verifyName.value = (row?.name && !row.name.startsWith("⚠")) ? row.name : "";
  el.verifyFoil.value = row?.foilType && row.foilType !== "Normal" && rowFoils[row.foilType] ? row.foilType : "";

  if (el.verifyScanPreview && el.verifyScanImg) {
    if (row?.scanThumb) {
      el.verifyScanImg.src = row.scanThumb;
      if (el.verifyScanCaption) {
        el.verifyScanCaption.textContent = row.scanFrameLabel
          ? `Captured frame ${row.scanFrameLabel}`
          : "Captured frame";
      }
      el.verifyScanPreview.style.display = "flex";
    } else {
      el.verifyScanImg.src = "";
      el.verifyScanPreview.style.display = "none";
    }
  }

  el.verifyModal.classList.add("open");
  pushModal(el.verifyModal, { onClose: closeVerifyModal });
  el.verifyName.focus();
  if (el.verifySet.value.trim() || el.verifyNum.value.trim() || el.verifyName.value.trim()) {
    runVerifyLookup();
  } else {
    el.verifyResults._results = [];
    el.verifyResults.innerHTML = "";
    el.verifyStatus.textContent = "Enter Card Name, Set Code, or Card # to look up this card.";
  }
}

export function closeVerifyModal() {
  _verifySeq++;
  el.verifyModal.classList.remove("open");
  popModal(el.verifyModal);
  state.verifyingRowId = null;
}

export async function runVerifyLookup() {
  const myVerifySeq = ++_verifySeq;
  const { row } = findVerifyingRow(state.verifyingRowId);
  const rowCfg  = getRowProductLineConfig(row);
  const rowPlId = getRowProductLineId(row);
  const vSet    = el.verifySet.value.trim();
  const vNum    = el.verifyNum.value.trim();
  const vName   = el.verifyName.value.trim();
  const vFoil   = el.verifyFoil.value;

  el.verifyStatus.textContent = "Searching…";
  el.verifyResults.innerHTML  = "";

  try {
    const mpSlug    = rowCfg.mpProductLineSlug || "";
    const upperSet  = vSet.toUpperCase();
    const sfSetName = upperSet
      ? (((rowPlId === 1) ? (app.setNameByCode.get(upperSet) || "") : "")
          || app.catalogSetNameByCode.get(`${rowPlId}|${upperSet}`)
          || app.catalogSetNameByCode.get(upperSet)
          || "")
      : "";
    const combinedQ = [vName, vNum].filter(Boolean).join(" ");

    const vNumBase   = vNum.includes("/") ? stripLeadingZeros(vNum.split("/")[0].trim()) : "";
    const altVerifyQ = (vNumBase && vNumBase !== vNum) ? [vName, vNumBase].filter(Boolean).join(" ") : "";

    const [catalogRes, invRes] = await Promise.all([
      mpSlug
        ? (async () => {
            let res = await searchMpCatalog(combinedQ || vName || vNum, mpSlug, vNum, vName, 25, "", true, "", 0, vSet.toUpperCase());
            if (!res.length && altVerifyQ) {
              res = await searchMpCatalog(altVerifyQ, mpSlug, vNum, vName, 25, "", true, "", 0, vSet.toUpperCase());
            }
            if (!res.length && vSet) {
              res = await searchMpCatalog(altVerifyQ || combinedQ || vName || vNum, mpSlug, vNum, vName, 25, "", true, "");
            }
            return res;
          })()
        : Promise.resolve([]),
      app.inventory.size > 0
        ? Promise.resolve(searchInventoryMap(
            app.inventory, vNum, vName, sfSetName,
            rowCfg.productLineName, "", "", vSet.toUpperCase(), false
          ))
        : Promise.resolve([]),
    ]);
    if (_verifySeq !== myVerifySeq) return;

    const findCat    = createCatalogMatcher(catalogRes, { requireImg: true });
    const invWithImg = invRes.map(item => {
      if (hasRealImg(item)) return item;
      const hit = findCat(item);
      return hit ? { ...item, img: hit.img, tcgplayerId: hit.tcgplayerId || item.tcgplayerId } : item;
    });

    const invKeys = new Set(invWithImg.map(itemDedupKey));
    const results = [...invWithImg, ...catalogRes.filter(c => !invKeys.has(itemDedupKey(c)))];

    el.verifyStatus.textContent = results.length
      ? `${results.length} match(es) — click to replace.`
      : "No matches. Try clearing a field.";
    el.verifyResults._results = results;
    const isBuyRow = findVerifyingRow(state.verifyingRowId).list === "buyList";
    const cashRate = Number(app.settingsCfg?.posBuyCashRate) || 0.55;
    const credRate = Number(app.settingsCfg?.posBuyCreditRate) || 0.70;
    el.verifyResults.innerHTML = results.map((c, i) => {
      const dispCond = c.condition || row?.condition || "Near Mint";
      const p = resolvePrice({
        productLineId: rowPlId, productLine: rowCfg.productLineName,
        baseSku: c.baseSku, inventorySkuId: c.inventorySkuId,
        name: c.name, num: c.num, set: c.set, setName: c.setName,
        marketPrice: c.marketPrice,
        foilType:  vFoil || c.foilType || row?.foilType || "Normal",
        condition: dispCond,
      });
      const mkt = p.marketPrice || p.unitPrice || 0;
      const buyOfferHtml = isBuyRow && mkt > 0
        ? `<div class="buy-offer-line">Cash ${fmt(roundCents(mkt * cashRate))} · Cr ${fmt(roundCents(mkt * credRate))}</div>`
        : "";
      return `<div class="result-card${p.stock > 0 ? " result-card--in-stock" : ""}" data-vidx="${i}" tabindex="0" role="button">
        <img class="card-img-fallback" data-plid="${rowPlId}" src="${esc(c.img)}" />
        <div class="result-meta">
          <strong>${esc(c.name)}</strong>
          <span style="color:var(--muted)">${esc(c.set)}${c.num ? ` #${esc(c.num)}` : ""}${c.setName ? ` · ${esc(c.setName)}` : ""}</span>
          <div class="variant-tags">${renderConditionBadge(dispCond)}${c.foilType && c.foilType !== "Normal" ? `<span class="variant-tag variant-tag--foil">${esc(c.foilType)}</span>` : ""}</div>
          <div class="result-price-line">
            <span style="color:var(--${p.stock > 0 ? "green" : "amber"});font-weight:700">${fmt(isBuyRow ? mkt : p.unitPrice)}</span>
            <span style="color:var(--${p.stock > 0 ? "green" : "muted"});font-size:10px">${p.stock > 0 ? `✓ ${p.stock} in stock` : p.sku > 0 && p.stock === 0 ? "Listed · 0 in stock" : "not in inventory"}</span>
          </div>
          ${buyOfferHtml}
        </div></div>`;
    }).join("");
  } catch (err) {
    if (_verifySeq !== myVerifySeq) return;
    el.verifyStatus.textContent = `Lookup error: ${err.message}`;
  }
}

export function initVerifyModal() {
  hooks.openVerifyModal = openVerifyModal;
  initVerifyTypeahead({
    getPlId: () => getRowProductLineId(findVerifyingRow(state.verifyingRowId).row),
  });

  el.closeVerifyBtn.addEventListener("click", closeVerifyModal);
  el.verifyModal.addEventListener("click", e => { if (e.target === el.verifyModal) closeVerifyModal(); });
  el.verifyForm.addEventListener("submit", e => { e.preventDefault(); runVerifyLookup(); });
  el.verifyFoil.addEventListener("change", runVerifyLookup);
  el.verifyResults.addEventListener("click", e => {
    const card = e.target.closest("[data-vidx]"); if (!card) return;
    const c    = (el.verifyResults._results || [])[+card.dataset.vidx]; if (!c) return;
    const { row, list } = findVerifyingRow(state.verifyingRowId); if (!row) return;
    invalidateRowPriceCache(row.rowId);
    Object.assign(row, {
      name:                c.name,
      set:                 c.set,
      setName:             c.setName || "",
      num:                 c.num,
      baseSku:             c.baseSku || 0,
      inventorySkuId:      c.inventorySkuId || 0,
      tcgplayerId:         c.tcgplayerId || null,
      marketPrice:         c.marketPrice,
      img:                 c.img,
      fromInventory:       list === "buyList" ? false : Boolean(c.fromInventory),
      availableVariants:   c.availableVariants,
      availableConditions: c.availableConditions,
      skuMap:              c.skuMap,
      skuPrices:           c.skuPrices,
      priceOverride:       null,
      cashOverride:        null,
      creditOverride:      null,
      scannedCondition:    undefined,
      scannedFoilType:     undefined,
      condition:           c.fromInventory && c.condition ? c.condition : (row.condition || "Near Mint"),
      foilType:            el.verifyFoil.value || c.foilType || row.foilType || "Normal",
      lowConfidence:       false,
      flash:               true,
    });
    if (list === "buyList") {
      persistBuyList();
      hooks.renderBuyList?.();
      hooks.updateBuyTotals?.();
      if (row.tcgplayerId && (!row.skuMap || !row.skuPrices)) hydrateRowMarketPricing(row);
      setTimeout(() => {
        row.flash = false;
        el.buyList?.querySelector(`.buy-row[data-row-id="${row.rowId}"]`)?.classList.remove("flash");
      }, 1100);
    } else {
      persistCart();
      renderCart();
      if (row.tcgplayerId && resolvePrice(row).source === "market") hydrateRowMarketPricing(row);
      clearFlashForRowIds([row.rowId]);
    }
    hooks.rerenderSearchTray?.();
    closeVerifyModal();
  });
  el.verifyResults.addEventListener("keydown", e => {
    const card = e.target.closest("[data-vidx]");
    if (!card) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      card.click();
      return;
    }
    const cards = [...el.verifyResults.querySelectorAll("[data-vidx]")];
    const idx   = cards.indexOf(card);
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      cards[Math.min(idx + 1, cards.length - 1)]?.focus();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      cards[Math.max(idx - 1, 0)]?.focus();
    }
  });
}
