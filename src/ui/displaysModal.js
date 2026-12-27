/**
 * displaysModal.js — Card Displays tool UI.
 *
 * Shows in-stock cards ordered most expensive to least expensive for each
 * product line, with Magic: The Gathering separated into sections that can be
 * filtered by color, card type, or set depending on the chosen section mode.
 */
import { placeholderSvgDataUri } from "../api/httpHelpers.js";
import { getUniqueInventoryEntries } from "../api/pricingApi.js";
import {
  MTG_COLOR_BUCKETS, loadMtgMetaCache, getAllMtgMetaMap,
  syncMtgMetadataForEntries,
} from "../api/mtgMetaCache.js";
import { syncMissingInventoryImages } from "./inventorySync.js";
import {
  discoverInventoryProductLines, buildProductDisplayList, buildDisplayCsv,
} from "../api/displaysEngine.js";
import {
  getEdhrecStapleNames,
} from "../api/edhrecApi.js";
import {
  app, state, el, hooks, PRODUCT_LINE_CONFIGS,
  renderConditionBadge, getRowProductLineId,
  showToast, fmt, esc, iconSvg, buildTcgUrl,
} from "./posState.js";
import { addCardToCartWithFlash } from "./cart.js";

const COLOR_DOT_CLASSES = {
  black:      "display-color-pill--black",
  white:      "display-color-pill--white",
  blue:       "display-color-pill--blue",
  green:      "display-color-pill--green",
  red:        "display-color-pill--red",
  multicolor: "display-color-pill--multicolor",
  colorless:  "display-color-pill--colorless",
  land:       "display-color-pill--land",
};

/** Dot accent classes for type-mode section pills. */
const TYPE_DOT_CLASSES = {
  planeswalker: "display-color-pill--type-planeswalker",
  artifact:     "display-color-pill--type-artifact",
  enchantment:  "display-color-pill--type-enchantment",
  creature:     "display-color-pill--type-creature",
  instant:      "display-color-pill--type-instant",
  sorcery:      "display-color-pill--type-sorcery",
  land:         "display-color-pill--type-land",
  other:        "display-color-pill--type-other",
};

let _productLines     = [];
let _selectedPlKey    = "1";
let _colorFilter      = "all";
let _expandedKeys     = new Set();
let _lastResult       = null;
let _isSyncingColors  = false;
let _colorSyncAbort   = null;
let _lastSectionMode  = "color";   // tracks section-mode so we can reset the filter on change
let _edhrecData       = null;      // null = not loaded, Map<name, {rank,inclusion}> = loaded
let _isSyncingStaples = false;

function getSelectedProductLineObj() {
  return _productLines.find(p => p.key === _selectedPlKey)
    || _productLines[0]
    || { key: "1", plId: 1, label: "MTG", productLineName: "Magic", count: 0, totalQty: 0 };
}

function resolveItemThumb(it) {
  if (it.img) return it.img;
  const plId = getRowProductLineId({ productLine: it.productLine });
  return PRODUCT_LINE_CONFIGS[plId]?.fallback || placeholderSvgDataUri("TCG");
}

function downloadTextFile(text, filename) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement("a");
  a.href     = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function renderPlTabs() {
  if (!el.displaysPlTabs) return;
  el.displaysPlTabs.innerHTML = _productLines.map(pl => {
    const active = pl.key === _selectedPlKey ? " active" : "";
    return `
      <button type="button" class="displays-pl-tab${active}" data-display-pl="${esc(pl.key)}" role="tab" aria-selected="${pl.key === _selectedPlKey}">
        ${esc(pl.label)} <span style="opacity:.75;font-weight:500">(${pl.count.toLocaleString()})</span>
      </button>`;
  }).join("");
}

/** Returns the CSS modifier key for a section (strips set: prefix, keeps others). */
function getSectionCssKey(secKey) {
  return String(secKey).startsWith("set:") ? "set" : secKey;
}

function renderColorPills(result) {
  if (!el.displaysColorPills) return;
  const mode       = result?.sectionMode || "color";

  // No sections — hide the pills row entirely
  if (mode === "none") {
    el.displaysColorPills.innerHTML = "";
    el.displaysColorPills.style.display = "none";
    return;
  }
  el.displaysColorPills.style.display = "";

  const totalCount = result?.summary?.skuCount || 0;
  const allActive  = _colorFilter === "all" ? " active" : "";

  const allLabel = mode === "type" ? `All Types (${totalCount.toLocaleString()})`
                 : mode === "set"  ? `All Sets (${totalCount.toLocaleString()})`
                 : `All Colors (${totalCount.toLocaleString()})`;

  const pills = [
    `<button type="button" class="display-color-pill${allActive}" data-color-filter="all">${allLabel}</button>`,
  ];
  for (const sec of result?.sections || []) {
    const active = _colorFilter === sec.key ? " active" : "";
    let dotCls;
    if (mode === "type") {
      dotCls = TYPE_DOT_CLASSES[sec.key] || "display-color-pill--type-other";
    } else if (mode === "set") {
      dotCls = "display-color-pill--type-set";
    } else {
      dotCls = COLOR_DOT_CLASSES[sec.key] || "";
    }
    pills.push(`
      <button type="button" class="display-color-pill ${dotCls}${active}" data-color-filter="${esc(sec.key)}">
        <span class="display-color-dot"></span>
        <span>${esc(sec.label)} (${sec.skuCount.toLocaleString()})</span>
      </button>`);
  }
  el.displaysColorPills.setAttribute("aria-label",
    mode === "type" ? "Card type filter" : mode === "set" ? "Set filter" : "Magic color filter");
  el.displaysColorPills.innerHTML = pills.join("");
}

function renderDisplayTable(items, key, limit) {
  if (!items.length) {
    return `<div class="history-empty" style="padding:16px 0">No cards in this group match the current filters.</div>`;
  }
  const expanded = _expandedKeys.has(key);
  const shown = expanded ? items : items.slice(0, limit);
  const plIdHint = getSelectedProductLineObj().plId;

  const rowsHtml = shown.map((it, idx) => {
    const thumb = resolveItemThumb(it);
    const pid    = Math.round(Number(it?.tcgplayerId));
    const tcgUrl = buildTcgUrl(pid, { condition: it.condition, foilType: it.foilType })
      ?? (() => {
        const plId = getRowProductLineId({ productLine: it?.productLine });
        const slug = PRODUCT_LINE_CONFIGS[plId]?.mpProductLineSlug || "all";
        const q    = [it?.cardName, it?.setName].filter(Boolean).join(" ");
        return `https://www.tcgplayer.com/search/${slug}/product?q=${encodeURIComponent(q)}&view=grid`;
      })();
    const mktDiffers = it.marketPrice > 0 && Math.abs(it.marketPrice - it.listedPrice) >= 0.01;
    const pctBadge = it.edhrecInclusion != null
      ? ` <span class="edhrec-pct-badge" title="EDHREC inclusion">${it.edhrecInclusion}%</span>`
      : "";
    return `
      <tr>
        <td style="width:40px;color:var(--muted);font-variant-numeric:tabular-nums">#${idx + 1}</td>
        <td>
          <div style="display:flex;align-items:center;gap:8px">
            <a class="display-card-link" href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer" tabindex="-1" title="View on TCGplayer">
              <img class="card-img-fallback display-thumb" data-plid="${plIdHint}" src="${esc(thumb)}" alt="" loading="lazy" />
            </a>
            <div style="min-width:0">
              <a class="display-card-link" href="${esc(tcgUrl)}" target="_blank" rel="noopener noreferrer" title="View on TCGplayer">
                <strong>${esc(it.cardName)}</strong>${pctBadge} <span class="display-link-arrow" aria-hidden="true">↗</span>
              </a>
              <span style="display:block;font-size:11px;color:var(--muted)">${esc(it.setName)}${it.setCode ? ` (${esc(it.setCode)})` : ""}${it.number ? ` #${esc(it.number)}` : ""} · SKU ${it.skuId}</span>
            </div>
          </div>
        </td>
        <td>${renderConditionBadge(it.condition)} <span style="font-size:11px;color:var(--muted)">${esc(it.foilType)}</span></td>
        <td style="text-align:right;font-variant-numeric:tabular-nums">${it.qty}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700">${fmt(it.listedPrice)}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums;color:${mktDiffers ? "var(--text)" : "var(--muted)"}">${it.marketPrice > 0 ? fmt(it.marketPrice) : "—"}</td>
        <td style="text-align:right;white-space:nowrap">
          <button type="button" class="result-micro-btn" data-disp-add="${it.skuId}" title="${state.isBuyMode ? "Add to Buy List" : "Add to Cart"}">${state.isBuyMode ? "+ Buy" : "+ Cart"}</button>
          <button type="button" class="result-micro-btn" data-disp-pc="${it.skuId}" title="Quick Price Check" aria-label="Quick Price Check for ${esc(it.cardName)}">${iconSvg("dollar", "ui-icon ui-icon--sm")}</button>
          <button type="button" class="result-micro-btn" data-disp-sa="${it.skuId}" title="Edit inventory" aria-label="Edit inventory for ${esc(it.cardName)}">${iconSvg("sliders", "ui-icon ui-icon--sm")}</button>
        </td>
      </tr>`;
  }).join("");

  const showAllBtn = items.length > shown.length
    ? `<div style="margin-top:8px;text-align:center"><button type="button" class="btn-sm" data-disp-expand="${esc(key)}">Show all ${items.length.toLocaleString()} cards</button></div>`
    : "";

  return `
    <table class="pc-table">
      <thead>
        <tr>
          <th>#</th>
          <th>Card</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Qty</th>
          <th style="text-align:right">Listed</th>
          <th style="text-align:right">Market</th>
          <th style="text-align:right">Actions</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    ${showAllBtn}`;
}

/**
 * Loads (or force-refreshes) the EDHREC staples list.
 * Updates the staples status chip and sets `_edhrecData`.
 */
async function loadEdhrecStaples({ force = false } = {}) {
  if (_isSyncingStaples) return;
  _isSyncingStaples = true;

  const setStatus = msg => {
    if (el.displaysStaplesStatus) el.displaysStaplesStatus.textContent = msg;
  };

  try {
    setStatus("Loading…");
    _edhrecData = await getEdhrecStapleNames({
      forceRefresh: force,
      onProgress: ({ done, total }) => setStatus(`Loading… ${done}/${total}`),
    });
    const count = _edhrecData?.size ?? 0;
    if (count > 0) {
      setStatus(`${count} staples`);
    } else {
      // Fetches succeeded but parser found nothing — the wire format may have changed.
      setStatus("⚠ Could not load EDHREC list — click ↻ to retry");
    }
  } catch (err) {
    setStatus(`Error: ${err?.message || "fetch failed"}`);
    if (el.displaysStaplesToggle) el.displaysStaplesToggle.checked = false;
  } finally {
    _isSyncingStaples = false;
  }
}

function renderDisplaysBody() {
  const entries = getUniqueInventoryEntries(app.inventory, { inStockOnly: true });
  _productLines = discoverInventoryProductLines(entries, PRODUCT_LINE_CONFIGS);

  if (!_productLines.some(p => p.key === _selectedPlKey)) {
    const firstPopulated = _productLines.find(p => p.count > 0) || _productLines[0];
    _selectedPlKey = firstPopulated ? firstPopulated.key : "1";
  }

  renderPlTabs();
  const pl             = getSelectedProductLineObj();
  const isMtgPl        = Number(pl.plId) === 1 || String(pl.productLineName || "").toLowerCase().startsWith("magic");
  const popOpt         = el.displaysSort?.querySelector('option[value="popularity"]');
  if (popOpt) {
    popOpt.hidden   = !isMtgPl;
    popOpt.disabled = !isMtgPl;
  }
  if (!isMtgPl && el.displaysSort?.value === "popularity") {
    el.displaysSort.value = "listed";
  }
  const sortBy         = el.displaysSort?.value || "listed";
  const minPrice       = Number(el.displaysMinPrice?.value) || 0;
  const excludeSealed  = Boolean(el.displaysExcludeSealed?.checked ?? true);
  const searchQuery    = el.displaysSearch?.value || "";
  const mtgSectionMode = el.displaysColorMode?.value || "color";

  // Reset section-filter when the user switches section modes
  if (mtgSectionMode !== _lastSectionMode) {
    _colorFilter = "all";
    _lastSectionMode = mtgSectionMode;
  }

  // Staples filter only makes sense for the MTG product line
  const staplesOnly = Boolean(el.displaysStaplesToggle?.checked && isMtgPl && _edhrecData instanceof Map);
  // Pass edhrecData even when "staples only" is off so rows still show inclusion %
  // and so popularity sort works across the full MTG inventory.
  const edhrecDataForPl = isMtgPl && _edhrecData instanceof Map ? _edhrecData : null;
  const result = buildProductDisplayList(entries, {
    productLineId:    pl.plId,
    productLineName:  pl.productLineName,
    sortBy,
    minPrice,
    excludeSealed,
    searchQuery,
    mtgMetaByKey:     getAllMtgMetaMap(),
    mtgSectionMode,
    edhrecData:       edhrecDataForPl,
    filterToStaples:  staplesOnly,
  });
  _lastResult = result;

  if (el.displaysSummaryChip) {
    const activeSec = result.isMtg && _colorFilter !== "all"
      ? result.sections.find(s => s.key === _colorFilter)
      : null;
    if (activeSec) {
      el.displaysSummaryChip.textContent =
        `${activeSec.label} · ${activeSec.skuCount.toLocaleString()} SKUs · ` +
        `${activeSec.totalQty.toLocaleString()} cards · ` +
        `Value ${fmt(activeSec.totalValue)}`;
    } else {
      el.displaysSummaryChip.textContent =
        `${result.summary.skuCount.toLocaleString()} SKUs · ` +
        `${result.summary.totalQty.toLocaleString()} cards · ` +
        `Value ${fmt(result.summary.totalValue)}`;
    }
  }

  if (el.displaysMtgBar) {
    el.displaysMtgBar.style.display = result.isMtg ? "flex" : "none";
  }

  // Update staples status chip to reflect current cached state
  if (el.displaysStaplesStatus && !_isSyncingStaples) {
    el.displaysStaplesStatus.textContent =
      (_edhrecData instanceof Map && _edhrecData.size > 0)
        ? `${_edhrecData.size} staples`
        : "";
  }
  if (result.isMtg) {
    if (_colorFilter !== "all" && !result.sections.some(s => s.key === _colorFilter)) {
      _colorFilter = "all";
    }
    renderColorPills(result);
  }

  const hasData = result.items.length > 0;
  if (el.displaysPrintBtn)  el.displaysPrintBtn.disabled  = !hasData;
  if (el.displaysExportBtn) el.displaysExportBtn.disabled = !hasData;

  if (!el.displaysContent) return;

  if (!entries.length) {
    el.displaysContent.innerHTML = `<div class="history-empty">Load live inventory to view Card Displays.</div>`;
    return;
  }

  if (!result.items.length) {
    el.displaysContent.innerHTML = `<div class="history-empty">No in-stock ${esc(pl.label)} cards match the current filters.</div>`;
    return;
  }

  if (!result.isMtg) {
    el.displaysContent.innerHTML = `
      <div class="display-section-body" style="border:1px solid var(--border);border-radius:8px;background:var(--panel)">
        ${renderDisplayTable(result.items, `pl:${pl.key}`, 30)}
      </div>`;
    return;
  }

  const sectionsToRender = _colorFilter === "all"
    ? result.sections
    : result.sections.filter(s => s.key === _colorFilter);

  const rowLimit = 30;
  el.displaysContent.innerHTML = sectionsToRender.map((sec, idx) => {
    const isOpen = _colorFilter !== "all" || (result.sectionMode === "set" ? idx < 5 : sec.skuCount > 0);
    return `
      <details class="display-color-section display-color-section--${esc(getSectionCssKey(sec.key))}" ${isOpen ? "open" : ""}>
        <summary>
          <span>${esc(sec.label)} <span style="color:var(--muted);font-weight:500">(${sec.skuCount.toLocaleString()} SKUs · ${sec.totalQty.toLocaleString()} cards)</span></span>
          <span style="font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums">
            ${sec.skuCount ? `Top: <strong style="color:var(--text)">${fmt(sec.topPrice)}</strong> · Total ${fmt(sec.totalValue)}` : "Empty"}
          </span>
        </summary>
        <div class="display-section-body">
          ${renderDisplayTable(sec.items, `mtg:${sec.key}`, rowLimit)}
        </div>
      </details>`;
  }).join("");
}

async function syncMtgColorsIfNeeded({ force = false } = {}) {
  if (_isSyncingColors || window.__POS_TEST_MODE) return;
  const entries = getUniqueInventoryEntries(app.inventory, { inStockOnly: true });
  const mtgEntries = entries.filter(e => String(e.productLine || "").toLowerCase().startsWith("magic"));
  if (!mtgEntries.length) return;

  await loadMtgMetaCache();
  const resPreview = buildProductDisplayList(entries, {
    productLineId:   1,
    productLineName: "Magic",
    excludeSealed:   true,
    mtgMetaByKey:    getAllMtgMetaMap(),
  });
  if (!force && resPreview.summary.unclassifiedCount === 0) return;

  _isSyncingColors = true;
  if (el.displaysSyncColorsBtn) {
    el.displaysSyncColorsBtn.disabled = true;
    el.displaysSyncColorsBtn.textContent = "Syncing Colors…";
  }
  el.displaysError?.classList.remove("visible");

  _colorSyncAbort = new AbortController();
  try {
    // Ensure MTG entries have cached TCGplayer productIds before joining by exact ID
    const missingProductIds = mtgEntries.some(e => !(Number(e.tcgplayerId) > 0));
    if (missingProductIds && app.settingsCfg?.posSellerKey) {
      if (el.displaysStatus) el.displaysStatus.textContent = "Syncing missing TCGplayer product IDs…";
      await syncMissingInventoryImages({
        background: false,
        onProgress: p => {
          if (el.displaysStatus && p.phase === "syncing") {
            el.displaysStatus.textContent = `Syncing product IDs (${p.setsDone}/${p.setsTotal} sets)…`;
          }
        },
      });
    }

    const syncRes = await syncMtgMetadataForEntries(mtgEntries, {
      forceRefresh: force,
      signal:       _colorSyncAbort.signal,
      onProgress:   p => {
        if (!el.displaysStatus) return;
        if (p.phase === "bulk_meta") {
          el.displaysStatus.textContent = "Fetching Scryfall bulk catalog metadata…";
        } else if (p.phase === "bulk") {
          el.displaysStatus.textContent = `Indexing Scryfall cards (${(p.parsed || 0).toLocaleString()} parsed)…`;
        } else if (p.phase === "tcg_colors") {
          el.displaysStatus.textContent = `Fetching TCGplayer colors (${p.done} / ${p.total})…`;
        }
      },
    });
    if (el.displaysStatus) {
      const missingIdCount = mtgEntries.filter(e => !(Number(e.tcgplayerId) > 0)).length;
      if (syncRes.unresolvedCount > 0) {
        el.displaysStatus.textContent = missingIdCount > 0 && !app.settingsCfg?.posSellerKey
          ? `Ordered most expensive to least expensive · ${syncRes.unresolvedCount} card(s) unclassified (set Seller Key in Settings → Inventory to sync product IDs).`
          : `Ordered most expensive to least expensive · ${syncRes.unresolvedCount} MTG card(s) could not be matched by ID.`;
      } else {
        el.displaysStatus.textContent = "Ordered most expensive to least expensive in live inventory.";
      }
    }
    if (el.displaysModal?.classList.contains("active")) {
      renderDisplaysBody();
    }
  } catch (err) {
    if (err?.name !== "AbortError" && el.displaysError) {
      el.displaysError.textContent = `MTG color sync failed: ${err.message}`;
      el.displaysError.classList.add("visible");
    }
  } finally {
    _colorSyncAbort = null;
    _isSyncingColors = false;
    if (el.displaysSyncColorsBtn) {
      el.displaysSyncColorsBtn.disabled = false;
      el.displaysSyncColorsBtn.textContent = "Sync MTG Colors";
    }
  }
}

function buildPrintHtml(result, plLabel) {
  const stamp = new Date().toLocaleString();
  const minP = Number(el.displaysMinPrice?.value) || 0;
  const sortVal = el.displaysSort?.value || "listed";
  const sortLabel = sortVal === "market"
    ? "Market Price"
    : sortVal === "popularity"
      ? "Popularity (EDHREC)"
      : "Listed Price";

  const makeTable = (items, totalCount = items.length) => `
    <table class="print-table">
      <thead>
        <tr>
          <th>#</th>
          <th>Card</th>
          <th>Set / #</th>
          <th>Cond / Print</th>
          <th style="text-align:right">Qty</th>
          <th style="text-align:right">Listed</th>
          <th style="text-align:right">Market</th>
        </tr>
      </thead>
      <tbody>
        ${items.map((it, idx) => `
          <tr>
            <td>${idx + 1}</td>
            <td><strong>${esc(it.cardName)}</strong></td>
            <td>${esc(it.setName)}${it.number ? ` #${esc(it.number)}` : ""}</td>
            <td>${esc(it.condition)} (${esc(it.foilType)})</td>
            <td style="text-align:right">${it.qty}</td>
            <td style="text-align:right">${fmt(it.listedPrice)}</td>
            <td style="text-align:right">${it.marketPrice > 0 ? fmt(it.marketPrice) : "—"}</td>
          </tr>`).join("")}
      </tbody>
    </table>
    ${totalCount > items.length
      ? `<div style="font-size:10px;color:#475569;margin-top:4px">Showing top ${items.length} of ${totalCount.toLocaleString()} SKUs — export CSV for the full list.</div>`
      : ""}`;

  const PRINT_LIMIT = 30;
  let bodyHtml = "";
  if (result.isMtg) {
    const sections = result.sections.filter(s =>
      (_colorFilter === "all" || s.key === _colorFilter) && s.items.length > 0
    );
    bodyHtml = sections.map(sec => `
      <div class="print-section">
        <h3>${esc(sec.label)} — ${sec.skuCount} SKUs (${sec.totalQty} cards · ${fmt(sec.totalValue)})</h3>
        ${makeTable(sec.items.slice(0, PRINT_LIMIT), sec.items.length)}
      </div>`).join("");
  } else {
    bodyHtml = `<div class="print-section">${makeTable(result.items.slice(0, PRINT_LIMIT), result.items.length)}</div>`;
  }

  return `
    <div class="print-header">
      <h2 style="margin:0 0 4px">Magickal POS — Card Display List (${esc(plLabel)})</h2>
      <div style="font-size:11px;color:#475569">
        Generated ${esc(stamp)} · Sorted by ${esc(sortLabel)} (Highest → Lowest)${minP > 0 ? ` · Min ${fmt(minP)}` : ""} · ${result.summary.skuCount} SKUs (${result.summary.totalQty} cards)
      </div>
    </div>
    ${bodyHtml}`;
}

function handleDisplayRowAction(skuId, action) {
  const it = _lastResult?.items?.find(x => x.skuId === skuId);
  if (!it) return;
  const card = {
    name:          it.cardName,
    set:           it.setCode || "",
    setName:       it.setName || "",
    num:           it.number || "",
    productLine:   it.productLine || "",
    productLineId: getRowProductLineId({ productLine: it.productLine }),
    tcgplayerId:   it.tcgplayerId || 0,
    img:           it.img || "",
  };
  if (action === "pc") {
    hooks.openPriceCheckModal?.(card);
  } else if (action === "add") {
    if (state.isBuyMode) {
      hooks.addCardToBuyList?.({ ...card, marketPrice: it.marketPrice || 0 }, it.foilType, it.condition);
      showToast(`Added ${it.cardName} to Buy List.`, { variant: "success", durationMs: 2200 });
    } else {
      addCardToCartWithFlash({
        ...card,
        fromInventory: true,
        sku:           it.skuId,
        condition:     it.condition,
        foilType:      it.foilType,
        marketPrice:   it.marketPrice || 0,
        listedPrice:   it.listedPrice || 0,
        stock:         it.qty,
      }, it.foilType, it.condition);
      showToast(`Added ${it.cardName} to Cart.`, { variant: "success", durationMs: 2200 });
    }
  } else if (action === "sa") {
    hooks.openStockAdjustModal?.({
      sku:         it.skuId,
      card,
      condition:   it.condition,
      foilType:    it.foilType,
      stock:       it.qty,
      listedPrice: it.listedPrice,
      marketPrice: it.marketPrice,
    });
  }
}

export async function openDisplaysModal({ productLineName = "", searchQuery = "" } = {}) {
  if (!el.displaysModal) return;
  await loadMtgMetaCache();

  const entries = getUniqueInventoryEntries(app.inventory, { inStockOnly: true });
  _productLines = discoverInventoryProductLines(entries, PRODUCT_LINE_CONFIGS);

  const requestedPl = String(productLineName || "").trim().toLowerCase();
  if (requestedPl) {
    const byName = _productLines.find(p => p.productLineName.toLowerCase() === requestedPl);
    if (byName) _selectedPlKey = byName.key;
  } else {
    // Default to active POS product line (or MTG when POS is on All)
    const targetPlId = app.productLineId > 0 ? app.productLineId : 1;
    const match = _productLines.find(p => p.plId === targetPlId);
    if (match) _selectedPlKey = match.key;
  }

  if (el.displaysSearch && typeof searchQuery === "string" && searchQuery.trim()) {
    el.displaysSearch.value = searchQuery.trim();
    _colorFilter = "all";
  }

  renderDisplaysBody();
  hooks.switchView?.("inventory", { subTab: "displays" });

  if (getSelectedProductLineObj().plId === 1) {
    syncMtgColorsIfNeeded({ force: false });
  }
}

export function closeDisplaysModal() {
  if (!el.displaysModal) return;
  if (_colorSyncAbort) _colorSyncAbort.abort();
  el.displaysModal.classList.remove("active");
  if (state.activeView === "inventory") {
    hooks.switchView?.("register");
  }
}

export function refreshDisplaysIfOpen() {
  if (el.displaysModal?.classList.contains("active")) {
    renderDisplaysBody();
  }
}

export function initDisplaysUI() {
  hooks.openDisplaysModal = opts => openDisplaysModal(opts);

  el.displaysBtn?.addEventListener("click", () => openDisplaysModal());
  el.closeDisplaysBtn?.addEventListener("click", closeDisplaysModal);

  el.displaysPlTabs?.addEventListener("click", e => {
    const btn = e.target.closest("[data-display-pl]");
    if (!btn) return;
    _selectedPlKey = btn.dataset.displayPl;
    _colorFilter = "all";
    renderDisplaysBody();
    if (getSelectedProductLineObj().plId === 1) {
      syncMtgColorsIfNeeded({ force: false });
    }
  });

  el.displaysColorPills?.addEventListener("click", e => {
    const btn = e.target.closest("[data-color-filter]");
    if (!btn) return;
    _colorFilter = btn.dataset.colorFilter || "all";
    renderDisplaysBody();
  });

  el.displaysColorMode?.addEventListener("change", renderDisplaysBody);
  el.displaysSyncColorsBtn?.addEventListener("click", () => syncMtgColorsIfNeeded({ force: true }));

  // ── EDHREC staples ────────────────────────────────────────────────────────
  el.displaysStaplesToggle?.addEventListener("change", async () => {
    if (!el.displaysStaplesToggle.checked) {
      renderDisplaysBody();
      return;
    }
    // If we already have names loaded (and they are fresh enough), just render
    if (_edhrecData instanceof Map && _edhrecData.size > 0) {
      renderDisplaysBody();
      return;
    }
    await loadEdhrecStaples({ force: false });
    renderDisplaysBody();
  });

  el.displaysSyncStaplesBtn?.addEventListener("click", async () => {
    await loadEdhrecStaples({ force: true });
    renderDisplaysBody();
  });

  el.displaysSearch?.addEventListener("input", renderDisplaysBody);
  el.displaysSort?.addEventListener("change", async () => {
    if (el.displaysSort.value === "popularity" && !(_edhrecData instanceof Map && _edhrecData.size > 0)) {
      await loadEdhrecStaples({ force: false });
    }
    renderDisplaysBody();
  });
  el.displaysExcludeSealed?.addEventListener("change", renderDisplaysBody);

  el.displaysMinPresets?.addEventListener("click", e => {
    const btn = e.target.closest("[data-min]");
    if (!btn) return;
    const val = Number(btn.dataset.min) || 0;
    if (el.displaysMinPrice) el.displaysMinPrice.value = String(val);
    el.displaysMinPresets.querySelectorAll("[data-min]").forEach(b => {
      b.classList.toggle("active", b === btn);
    });
    renderDisplaysBody();
  });

  el.displaysMinPrice?.addEventListener("input", () => {
    const val = Number(el.displaysMinPrice.value) || 0;
    el.displaysMinPresets?.querySelectorAll("[data-min]").forEach(b => {
      b.classList.toggle("active", Number(b.dataset.min) === val);
    });
    renderDisplaysBody();
  });

  el.displaysContent?.addEventListener("click", e => {
    const expBtn = e.target.closest("[data-disp-expand]");
    if (expBtn) {
      _expandedKeys.add(expBtn.dataset.dispExpand);
      renderDisplaysBody();
      return;
    }
    const addBtn = e.target.closest("[data-disp-add]");
    if (addBtn) { handleDisplayRowAction(Number(addBtn.dataset.dispAdd), "add"); return; }
    const pcBtn = e.target.closest("[data-disp-pc]");
    if (pcBtn) { handleDisplayRowAction(Number(pcBtn.dataset.dispPc), "pc"); return; }
    const saBtn = e.target.closest("[data-disp-sa]");
    if (saBtn) { handleDisplayRowAction(Number(saBtn.dataset.dispSa), "sa"); }
  });

  el.displaysExportBtn?.addEventListener("click", () => {
    if (!_lastResult?.items?.length) return;
    const pl = getSelectedProductLineObj();
    const slug = pl.label.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(
      buildDisplayCsv(_lastResult, { colorFilter: _colorFilter }),
      `card_display_${slug}_${stamp}.csv`
    );
  });

  el.displaysPrintBtn?.addEventListener("click", () => {
    if (!_lastResult?.items?.length || !el.displaysPrintRoot) return;
    if (el.ordersPrintRoot) el.ordersPrintRoot.innerHTML = "";
    if (el.prunePrintRoot)  el.prunePrintRoot.innerHTML  = "";
    const pl = getSelectedProductLineObj();
    el.displaysPrintRoot.innerHTML = buildPrintHtml(_lastResult, pl.label);
    window.print();
  });
}

export { MTG_COLOR_BUCKETS };
