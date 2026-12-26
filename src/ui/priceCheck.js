/**
 * priceCheck.js — Quick Price-Check Mode (Alt+P or header button).
 *
 * Lets counter staff inspect live per-condition / per-printing Market Price,
 * Your Listed Price, Stock, and Unshipped Online Order reservations without
 * cluttering or modifying the active checkout cart.
 */

import {
  placeholderSvgDataUri, stripLeadingZeros, toPosFoilType, toTcgVariant,
} from "../api/httpHelpers.js";
import { searchInventoryMap } from "../api/pricingApi.js";
import { searchMpCatalog, fetchProductMarketPricing } from "../api/qlApi.js";
import {
  scryfallCardLookup, scryfallSetLookup, scryfallImageUrl,
} from "../api/scryfallApi.js";
import {
  app, state, el, hooks, SUPPORTED_PL_NAMES,
  resolveProductLineIdFromName, getProductLineConfigById, getRowProductLineId, getRowProductLineConfig,
  renderProductLineBadge, getConditionsForProductLine, getFoilTypesForProductLine,
  renderConditionBadge, pushModal, popModal, showToast, fmt, esc, iconSvg, buildTcgUrl, roundCents,
} from "./posState.js";
import { resolvePrice, estimateMarketPrice } from "./pricing.js";
import { addCardToCartWithFlash } from "./cart.js";
import { itemDedupKey, createCatalogMatcher, hasRealImg } from "./search.js";
import { getOrderConflict, renderConflictBadge } from "./orderConflicts.js";
import { initPriceCheckTypeahead } from "./typeahead.js";

let _pcAbortCtrl    = null;
let _pcSeq          = 0;
let _pcResults      = [];
let _pcSelectedCard   = null;
let _pcMatrixRows     = [];
let _pcProductLineId  = 0;

/* ── Search & deduplication (card-level, collapsing condition duplicates) ── */

async function runPriceCheckSearch(e) {
  if (e) e.preventDefault();
  const setCode  = (el.pcSet?.value || "").trim();
  const cardNum  = (el.pcNum?.value || "").trim();
  const cardName = (el.pcName?.value || "").trim();

  if (!setCode && !cardNum && !cardName) {
    el.pcStatus.textContent = "Enter a card name, collector #, or set code.";
    return;
  }

  _pcAbortCtrl?.abort();
  _pcAbortCtrl = new AbortController();
  const signal = _pcAbortCtrl.signal;
  const mySeq  = ++_pcSeq;
  const plId   = _pcProductLineId;
  const cfg    = getProductLineConfigById(plId);

  el.pcStatus.textContent = "Looking up prices…";
  el.pcResultsList.innerHTML = "";

  try {
    let sfCard    = null;
    let sfImg     = "";
    const upperSet    = setCode.toUpperCase();
    const useScryfall = plId === 1 || (plId === 0 && Boolean(upperSet && app.setNameByCode.has(upperSet)));
    let sfSetName = upperSet
      ? ((useScryfall ? app.setNameByCode.get(upperSet) : "")
          || app.catalogSetNameByCode.get(`${plId}|${upperSet}`)
          || app.catalogSetNameByCode.get(upperSet)
          || (setCode.length > 6 ? setCode : ""))
      : "";

    if (useScryfall && setCode && cardNum) {
      sfCard = await scryfallCardLookup(setCode, cardNum, { signal });
      if (_pcSeq !== mySeq || signal.aborted) return;
      sfImg     = sfCard ? scryfallImageUrl(sfCard) : "";
      sfSetName = sfCard?.set_name || sfSetName || await scryfallSetLookup(setCode, { signal });
      if (_pcSeq !== mySeq || signal.aborted) return;
    }

    const queryName = cardName || sfCard?.name || "";
    const mpSlug    = cfg.mpProductLineSlug || "";
    const combined  = [queryName, cardNum].filter(Boolean).join(" ") || setCode;
    const numBase   = cardNum.includes("/") ? stripLeadingZeros(cardNum.split("/")[0].trim()) : "";
    const altQ      = (numBase && numBase !== cardNum) ? [queryName, numBase].filter(Boolean).join(" ") : "";
    const setFilter = cfg.showSetCode ? upperSet : "";

    const fetchCatalogWithPagination = async (q, slug, setFilterArg) => {
      let hits = await searchMpCatalog(
        q, slug, cardNum, queryName, 50, "", true, "", 0, setFilterArg, { signal }
      ).catch(() => []);
      if (!hits.length && altQ && !signal.aborted) {
        hits = await searchMpCatalog(
          altQ, slug, cardNum, queryName, 50, "", true, "", 0, setFilterArg, { signal }
        ).catch(() => []);
      } else if (hits.length >= 45 && !signal.aborted) {
        const page2 = await searchMpCatalog(
          q, slug, cardNum, queryName, 50, "", true, "", 50, setFilterArg, { signal }
        ).catch(() => []);
        if (page2.length) hits = [...hits, ...page2];
      }
      return hits;
    };

    const catalogPromise = (async () => {
      if (Array.isArray(mpSlug) && mpSlug.length > 1 && !setFilter) {
        const pad3 = (!queryName && cardNum && /^\d+$/.test(stripLeadingZeros(cardNum)))
          ? stripLeadingZeros(cardNum).padStart(3, "0") : "";
        const lists = await Promise.all(mpSlug.map(slug => {
          const q0 = (!queryName && pad3 && (slug === "one-piece-card-game" || slug.startsWith("riftbound")))
            ? pad3 : combined;
          return fetchCatalogWithPagination(q0, slug, "");
        }));
        return lists.flat();
      }
      return fetchCatalogWithPagination(combined, mpSlug, setFilter);
    })();

    const invPromise = app.inventory.size > 0
      ? Promise.resolve(searchInventoryMap(
          app.inventory, cardNum, queryName, sfSetName,
          cfg.productLineName || SUPPORTED_PL_NAMES, "", "", upperSet, false
        ))
      : Promise.resolve([]);

    const [catalogRaw, invRaw] = await Promise.all([catalogPromise, invPromise]);
    if (_pcSeq !== mySeq || signal.aborted) return;

    // Enrich inventory matches with catalog tcgplayerId / images
    const findCat = createCatalogMatcher(catalogRaw);
    const merged  = new Map();

    for (const c of invRaw) {
      const hit = findCat(c);
      const resolvedPl = resolveProductLineIdFromName(c.productLine) || (plId > 0 ? plId : 0);
      const card = {
        ...c,
        productLineId: resolvedPl,
        tcgplayerId:   hit?.tcgplayerId || c.tcgplayerId || null,
        img:           hasRealImg(c) ? c.img : (hasRealImg(hit) ? hit.img : (sfImg || c.img)),
        set:           c.set || hit?.set || "",
        setName:       c.setName || hit?.setName || "",
        marketPrice:   hit?.marketPrice || c.marketPrice || 0,
      };
      const k = card.tcgplayerId ? `id:${card.tcgplayerId}` : itemDedupKey(card);
      if (!merged.has(k)) merged.set(k, card);
    }

    for (const c of catalogRaw) {
      const resolvedPl = resolveProductLineIdFromName(c.productLine || c.productLineUrlName) || (plId > 0 ? plId : 0);
      const card = { ...c, productLineId: resolvedPl };
      if (!hasRealImg(card) && sfImg) card.img = sfImg;
      const k = card.tcgplayerId ? `id:${card.tcgplayerId}` : itemDedupKey(card);
      if (!merged.has(k)) merged.set(k, card);
    }

    _pcResults = [...merged.values()];
    if (!_pcResults.length) {
      el.pcStatus.textContent = "No matching cards found.";
      el.pcDetail.innerHTML = `<div class="history-empty">Try another name, collector #, or set code.</div>`;
      return;
    }

    el.pcStatus.textContent = `${_pcResults.length} card${_pcResults.length === 1 ? "" : "s"} found — select one to view full condition pricing.`;
    renderPriceCheckList();
    selectPriceCheckCard(_pcResults[0]);
  } catch (err) {
    if (err?.name === "AbortError") return;
    el.pcStatus.textContent = `Lookup error: ${err.message}`;
  }
}

function renderPriceCheckList() {
  el.pcResultsList.innerHTML = _pcResults.map((c, i) => {
    const active = _pcSelectedCard === c ? " pc-result-item--active" : "";
    const p = resolvePrice({ ...c, condition: "", foilType: "" });
    const inStock = p.stock != null && p.stock > 0;
    const inStockCls = inStock ? " pc-result-item--in-stock" : "";
    const stockTag = inStock
      ? `<span style="color:var(--green);font-size:10px;font-weight:700">✓ Stock</span>`
      : `<span style="color:var(--muted);font-size:10px">Catalog</span>`;
    return `<button type="button" class="pc-result-item${inStockCls}${active}" data-pc-idx="${i}">
      <img class="card-img-fallback" data-plid="${getRowProductLineId(c)}" src="${esc(c.img)}" />
      <div class="pc-result-info">
        <div class="pc-result-name">${renderProductLineBadge(c)} ${esc(c.name)}</div>
        <div class="pc-result-sub">${esc(c.set || "")}${c.num ? ` #${esc(c.num)}` : ""}${c.setName ? ` · ${esc(c.setName)}` : ""}</div>
        <div class="pc-result-sub">${stockTag} · ${fmt(p.unitPrice)}</div>
      </div>
    </button>`;
  }).join("");
}

/* ── Condition × Printing pricing matrix ─────────────────────────────────── */

function buildMatrixRows(card, marketInfo) {
  const plId = getRowProductLineId(card);
  const baseConds = Object.keys(getConditionsForProductLine(plId));
  const baseFoils = Object.keys(getFoilTypesForProductLine(plId));

  const conditions = marketInfo?.conditions?.length
    ? marketInfo.conditions
    : (baseConds.length ? baseConds : ["Near Mint", "Lightly Played", "Moderately Played", "Heavily Played", "Damaged"]);

  const printings = marketInfo?.variants?.length
    ? [...new Set(marketInfo.variants.map(toPosFoilType))]
    : (baseFoils.length ? baseFoils : ["Normal"]);

  const skuMap    = marketInfo?.skuMap    || card.skuMap    || {};
  const skuPrices = marketInfo?.skuPrices || card.skuPrices || {};
  const baseMkt   = marketInfo?.productMarketPrice ?? card.marketPrice ?? 0;

  const rows = [];
  for (const printing of printings) {
    const tcgVar = toTcgVariant(printing);
    for (const condition of conditions) {
      const probe = {
        ...card,
        productLineId:     plId,
        condition,
        foilType:          printing,
        skuMap,
        skuPrices,
        availableVariants: marketInfo?.variants || card.availableVariants,
        marketPrice:       baseMkt,
      };
      const resolved = resolvePrice(probe);
      const sku = resolved.sku
        || skuMap[`${condition}|${tcgVar}`]
        || skuMap[`${condition}|${printing}`]
        || 0;
      const exactMkt = (sku > 0 && skuPrices[sku] != null) ? Number(skuPrices[sku]) : null;
      const market   = exactMkt != null ? exactMkt : estimateMarketPrice(probe, printing, condition);
      const conflict = getOrderConflict(probe, { ...resolved, sku });

      rows.push({
        card,
        condition,
        foilType: printing,
        sku,
        marketPrice: market,
        priceExact:  exactMkt != null,
        listedPrice: resolved.listedPrice,
        stock:       resolved.stock,
        conflict,
        skuMap,
        skuPrices,
        availableVariants:   marketInfo?.variants   || card.availableVariants,
        availableConditions: marketInfo?.conditions || card.availableConditions,
      });
    }
  }
  return rows;
}

function getRowActiveListQty(row) {
  const list = state.isBuyMode ? state.buyList : state.cart;
  if (!list?.length) return 0;
  const pid  = Math.round(Number(row.card?.tcgplayerId)) || 0;
  const cond = row.condition || "Near Mint";
  const foil = row.foilType  || "Normal";
  let total = 0;
  for (const r of list) {
    if ((r.condition || "Near Mint") !== cond) continue;
    if ((r.foilType  || "Normal")    !== foil) continue;
    if (pid > 0 && Math.round(Number(r.tcgplayerId)) === pid) total += r.qty;
    else if (row.sku > 0 && Number(r.inventorySkuId || r.baseSku || 0) === row.sku) total += r.qty;
  }
  return total;
}

function renderPriceCheckDetail(card, { loading = false, marketInfo = null } = {}) {
  const plId       = getRowProductLineId(card);
  const cfg        = getRowProductLineConfig(card);
  const cashRate   = Number(app.settingsCfg?.posBuyCashRate)   || 0.55;
  const creditRate = Number(app.settingsCfg?.posBuyCreditRate) || 0.70;
  const tcgUrl = buildTcgUrl(Math.round(Number(card?.tcgplayerId))) ?? (() => {
    const slug = typeof cfg?.mpProductLineSlug === "string" ? cfg.mpProductLineSlug : "all";
    const q    = [card?.name, card?.setName].filter(Boolean).join(" ");
    return `https://www.tcgplayer.com/search/${slug}/product?q=${encodeURIComponent(q)}&view=grid`;
  })();
  const imgSrc = card.img || cfg?.fallback || placeholderSvgDataUri(cfg?.label || "TCG");

  _pcMatrixRows = loading ? [] : buildMatrixRows(card, marketInfo);
  const totalInStock = _pcMatrixRows.reduce((s, r) => s + (r.stock > 0 ? r.stock : 0), 0);

  const tableSectionHtml = loading
    ? `<div class="history-empty" style="padding:28px 16px">Loading live condition &amp; printing prices…</div>`
    : `<div class="pc-table-wrap">
        <table class="pc-table">
          <thead>
            <tr>
              <th>Condition</th>
              <th>Printing</th>
              <th style="text-align:right">Market</th>
              <th style="text-align:right">Your Listed</th>
              <th style="text-align:right">Stock</th>
              <th style="text-align:right">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${_pcMatrixRows.map((r, idx) => {
              const hasStock = r.stock != null && r.stock > 0;
              const stockHtml = hasStock
                ? `<span style="color:var(--green);font-weight:700">${r.stock}</span>`
                : r.stock === 0
                  ? `<span style="color:var(--muted)">0</span>`
                  : `<span style="color:var(--muted)">—</span>`;
              const conflictHtml = r.conflict ? `<div style="margin-top:2px">${renderConflictBadge(r.conflict, r.stock, 0)}</div>` : "";
              const mktLabel = r.priceExact
                ? fmt(r.marketPrice)
                : `<span title="Estimated from base market price">${fmt(r.marketPrice)} <small style="color:var(--muted)">est</small></span>`;
              const buyOffersHtml = state.isBuyMode && r.marketPrice > 0
                ? `<div class="pc-buy-offers">Cash ${fmt(roundCents(r.marketPrice * cashRate))} · Cr ${fmt(roundCents(r.marketPrice * creditRate))}</div>`
                : "";
              const inListQty = getRowActiveListQty(r);
              const addLabel  = state.isBuyMode ? "+ Buy" : "+ Cart";
              const addText   = inListQty > 0 ? `${addLabel} (×${inListQty})` : addLabel;
              const fixDisabled = !(r.sku > 0) ? " disabled title=\"No TCGplayer SKU ID available\"" : "";
              const rowTcgUrl = buildTcgUrl(Math.round(Number(card?.tcgplayerId)), {
                condition: r.condition,
                foilType:  r.foilType,
              }) ?? tcgUrl;
              return `<tr class="${hasStock ? "pc-row-instock" : ""}">
                <td>
                  <a class="display-card-link" href="${esc(rowTcgUrl)}" target="_blank" rel="noopener noreferrer" title="View ${esc(r.condition)} (${esc(r.foilType)}) on TCGplayer">
                    ${renderConditionBadge(r.condition)} <span style="font-size:11px">${esc(r.condition)}</span>
                  </a>
                </td>
                <td style="font-size:12px">${esc(r.foilType)}</td>
                <td style="text-align:right;font-variant-numeric:tabular-nums">${mktLabel}${buyOffersHtml}</td>
                <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:${r.listedPrice != null ? "700" : "400"};color:var(--${r.listedPrice != null ? "green" : "muted"})">
                  ${r.listedPrice != null ? fmt(r.listedPrice) : "—"}
                </td>
                <td style="text-align:right">${stockHtml}${conflictHtml}</td>
                <td style="text-align:right;white-space:nowrap">
                  <button type="button" class="btn-sm btn-primary${inListQty > 0 ? " pc-add-btn--added" : ""}" data-pc-add="${idx}" title="${state.isBuyMode ? "Add to active buy list" : "Add to active checkout cart"}">${addText}</button>
                  <button type="button" class="btn-sm" data-pc-fix="${idx}"${fixDisabled} title="Edit inventory quantity, condition, or printing">${iconSvg("sliders", "ui-icon ui-icon--sm")} Edit</button>
                </td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`;

  el.pcDetail.innerHTML = `
    <div class="pc-card-header">
      <a class="display-card-link" href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer" tabindex="-1" title="View on TCGplayer">
        <img class="pc-card-art card-img-fallback" data-plid="${plId}" src="${esc(imgSrc)}" />
      </a>
      <div class="pc-card-meta">
        <div class="pc-card-title">
          ${renderProductLineBadge(card)}
          <a class="display-card-link" href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer" title="View on TCGplayer">
            <strong>${esc(card.name)}</strong> <span class="display-link-arrow" aria-hidden="true">↗</span>
          </a>
        </div>
        <div class="pc-card-sub">
          ${esc(card.set || "")}${card.num ? ` #${esc(card.num)}` : ""}${card.setName ? ` · ${esc(card.setName)}` : ""}
        </div>
        <div class="pc-card-summary">
          ${loading ? "" : (totalInStock > 0
            ? `<span class="badge-ok">Total In Stock: ${totalInStock}</span>`
            : `<span class="badge-not-listed">Not in inventory</span>`)}
          <a class="pc-ext-link" href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer">View on TCGplayer ↗</a>
        </div>
      </div>
    </div>
    ${tableSectionHtml}`;
}

function updateActiveResultHighlight() {
  const activeIdx = _pcResults.indexOf(_pcSelectedCard);
  const buttons   = el.pcResultsList?.querySelectorAll("[data-pc-idx]");
  if (!buttons?.length) {
    renderPriceCheckList();
    return;
  }
  buttons.forEach(btn => {
    btn.classList.toggle("pc-result-item--active", Number(btn.dataset.pcIdx) === activeIdx);
  });
}

async function selectPriceCheckCard(card) {
  _pcSelectedCard = card;
  updateActiveResultHighlight();

  const myCard = card;
  if (card._marketInfo) {
    renderPriceCheckDetail(card, { loading: false, marketInfo: card._marketInfo });
    return;
  }

  const hasPid = Number(card.tcgplayerId) > 0;
  renderPriceCheckDetail(card, { loading: hasPid });

  if (!hasPid) return;
  const info = await fetchProductMarketPricing(card.tcgplayerId).catch(() => null);
  if (_pcSelectedCard !== myCard || !el.priceCheckModal?.classList.contains("open")) return;
  if (info) {
    myCard._marketInfo = info;
    renderPriceCheckDetail(myCard, { loading: false, marketInfo: info });
  } else {
    renderPriceCheckDetail(myCard, { loading: false });
  }
}

export function refreshOpenPriceCheck() {
  if (!el.priceCheckModal?.classList.contains("open")) return;
  renderPriceCheckList();
  if (!_pcSelectedCard) return;
  renderPriceCheckDetail(_pcSelectedCard, {
    loading:    false,
    marketInfo: _pcSelectedCard._marketInfo || null,
  });
}

/* ── Open / close & event wiring ─────────────────────────────────────────── */

function syncPriceCheckPlUI(plId) {
  _pcProductLineId = Number(plId) || 0;
  const cfg = getProductLineConfigById(_pcProductLineId);
  el.pcPlTabs?.querySelectorAll("[data-pc-plid]").forEach(btn => {
    const active = Number(btn.dataset.pcPlid) === _pcProductLineId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  if (el.pcSetWrap) el.pcSetWrap.style.display = cfg.showSetCode ? "" : "none";
  if (el.pcSet) el.pcSet.placeholder = cfg.setPlaceholder || "SET";
  if (el.pcNum) el.pcNum.placeholder = cfg.numPlaceholder || "#";
}

export function openPriceCheckModal(prefillCard = null) {
  if (!el.priceCheckModal) return;

  const prevPlId = _pcProductLineId;
  const initPlId = prefillCard
    ? (getRowProductLineId(prefillCard) || app.productLineId)
    : app.productLineId;
  syncPriceCheckPlUI(initPlId);

  if (!prefillCard && initPlId !== prevPlId) {
    _pcResults      = [];
    _pcSelectedCard = null;
    _pcMatrixRows   = [];
    if (el.pcName) el.pcName.value = "";
    if (el.pcSet)  el.pcSet.value  = "";
    if (el.pcNum)  el.pcNum.value  = "";
    if (el.pcStatus) el.pcStatus.textContent = "Enter a card name, collector #, or set code and press Enter.";
    if (el.pcResultsList) el.pcResultsList.innerHTML = `<div class="history-empty" style="padding:20px 10px;font-size:12px">Search results appear here.</div>`;
    if (el.pcDetail) el.pcDetail.innerHTML = `<div class="history-empty">Select a card to inspect per-condition Market Price, Listed Price, and Stock.</div>`;
  }

  if (el.pcModeBadge) {
    el.pcModeBadge.textContent = state.isBuyMode ? "Buy Mode" : "Sell Mode";
    el.pcModeBadge.classList.toggle("target-pill--buy", Boolean(state.isBuyMode));
    el.pcModeBadge.classList.toggle("target-pill--sell", !state.isBuyMode);
  }
  el.priceCheckModal.classList.add("open");
  pushModal(el.priceCheckModal, { onClose: closePriceCheckModal });

  if (prefillCard) {
    _pcResults = [prefillCard];
    if (el.pcName) el.pcName.value = prefillCard.name || "";
    if (el.pcSet)  el.pcSet.value  = prefillCard.set  || "";
    if (el.pcNum)  el.pcNum.value  = prefillCard.num  || "";
    el.pcStatus.textContent = `Showing live condition pricing for ${prefillCard.name}.`;
    selectPriceCheckCard(prefillCard);
  } else {
    if (el.pcName) { el.pcName.focus(); el.pcName.select(); }
  }
}

export function closePriceCheckModal() {
  if (!el.priceCheckModal) return;
  _pcAbortCtrl?.abort();
  el.priceCheckModal.classList.remove("open");
  popModal(el.priceCheckModal);
}

export function initPriceCheckUI() {
  hooks.openPriceCheckModal   = openPriceCheckModal;
  hooks.refreshOpenPriceCheck = refreshOpenPriceCheck;
  hooks.setPriceCheckPl       = nextPl => {
    if (nextPl === _pcProductLineId) return;
    syncPriceCheckPlUI(nextPl);
    if (el.pcName?.value.trim() || el.pcSet?.value.trim() || el.pcNum?.value.trim()) {
      runPriceCheckSearch();
    }
  };

  initPriceCheckTypeahead({
    onPickName: () => runPriceCheckSearch(),
    getPlId:    () => _pcProductLineId,
  });

  el.priceCheckBtn?.addEventListener("click", () => openPriceCheckModal());
  el.closePriceCheckBtn?.addEventListener("click", closePriceCheckModal);
  el.priceCheckModal?.addEventListener("click", e => {
    if (e.target === el.priceCheckModal) closePriceCheckModal();
  });

  el.pcPlTabs?.addEventListener("click", e => {
    const tab = e.target.closest("[data-pc-plid]");
    if (!tab) return;
    const nextPl = Number(tab.dataset.pcPlid);
    if (nextPl === _pcProductLineId) return;
    syncPriceCheckPlUI(nextPl);
    if (el.pcName?.value.trim() || el.pcSet?.value.trim() || el.pcNum?.value.trim()) {
      runPriceCheckSearch();
    }
  });

  el.pcForm?.addEventListener("submit", runPriceCheckSearch);
  el.pcClearBtn?.addEventListener("click", () => {
    _pcAbortCtrl?.abort();
    _pcSeq++;
    _pcResults      = [];
    _pcSelectedCard = null;
    _pcMatrixRows   = [];
    if (el.pcSet)  el.pcSet.value  = "";
    if (el.pcNum)  el.pcNum.value  = "";
    if (el.pcName) el.pcName.value = "";
    if (el.pcStatus) el.pcStatus.textContent = "Enter a card name, collector #, or set code and press Enter.";
    if (el.pcResultsList) {
      el.pcResultsList.innerHTML = `<div class="history-empty" style="padding:20px 10px;font-size:12px">Search results appear here.</div>`;
    }
    if (el.pcDetail) {
      el.pcDetail.innerHTML = `<div class="history-empty">Select a card to inspect per-condition Market Price, Listed Price, and Stock.</div>`;
    }
    el.pcName?.focus();
  });

  el.pcResultsList?.addEventListener("click", e => {
    const btn = e.target.closest("[data-pc-idx]");
    if (!btn) return;
    const card = _pcResults[Number(btn.dataset.pcIdx)];
    if (card) selectPriceCheckCard(card);
  });
  el.pcResultsList?.addEventListener("keydown", e => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...el.pcResultsList.querySelectorAll("[data-pc-idx]")];
    if (!items.length) return;
    const cur = items.findIndex(b => b === document.activeElement || b.classList.contains("pc-result-item--active"));
    e.preventDefault();
    const nextIdx = e.key === "ArrowDown"
      ? Math.min((cur < 0 ? -1 : cur) + 1, items.length - 1)
      : Math.max((cur < 0 ? 1 : cur) - 1, 0);
    const nextBtn = items[nextIdx];
    if (nextBtn) {
      nextBtn.focus();
      const card = _pcResults[Number(nextBtn.dataset.pcIdx)];
      if (card) selectPriceCheckCard(card);
    }
  });

  el.pcDetail?.addEventListener("click", e => {
    const addBtn = e.target.closest("[data-pc-add]");
    if (addBtn) {
      const row = _pcMatrixRows[Number(addBtn.dataset.pcAdd)];
      if (!row) return;
      const cardForCart = {
        ...row.card,
        fromInventory:       row.stock != null && row.stock > 0,
        inventorySkuId:      row.sku || row.card.inventorySkuId || 0,
        condition:           row.condition,
        foilType:            row.foilType,
        marketPrice:         row.marketPrice,
        skuMap:              row.skuMap,
        skuPrices:           row.skuPrices,
        availableVariants:   row.availableVariants,
        availableConditions: row.availableConditions,
      };
      const inBuyMode = Boolean(state.isBuyMode && hooks.addCardToBuyList);
      const addedRow  = inBuyMode
        ? hooks.addCardToBuyList(cardForCart, row.foilType, row.condition)
        : addCardToCartWithFlash(cardForCart, row.foilType, row.condition);
      const qtyInList = addedRow?.qty || getRowActiveListQty(row) || 1;
      const baseLabel = inBuyMode ? "+ Buy" : "+ Cart";
      addBtn.textContent = `${baseLabel} (×${qtyInList})`;
      addBtn.classList.add("pc-add-btn--added");
      showToast(
        inBuyMode
          ? `Added ${row.card.name} (${row.condition}) to buy list (×${qtyInList})`
          : `Added ${row.card.name} (${row.condition}) to cart (×${qtyInList})`,
        {
          variant:    "success",
          durationMs: 2200,
        }
      );
      return;
    }

    const fixBtn = e.target.closest("[data-pc-fix]");
    if (fixBtn) {
      const row = _pcMatrixRows[Number(fixBtn.dataset.pcFix)];
      if (!row || !(row.sku > 0)) return;
      hooks.openStockAdjustModal?.({
        card:        row.card,
        sku:         row.sku,
        condition:   row.condition,
        foilType:    row.foilType,
        stock:       row.stock ?? 0,
        listedPrice: row.listedPrice ?? row.marketPrice ?? 0,
        marketPrice: row.marketPrice ?? 0,
        skuMap:      row.skuMap,
        skuPrices:   row.skuPrices,
      });
    }
  });
}
