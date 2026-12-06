/**
 * pricing.js — SKU resolution, per-SKU live market pricing hydration,
 * cart totals, and optimistic post-checkout stock decrement.
 */
import { normNum, numMatches, toTcgVariant } from "../api/httpHelpers.js";
import { fetchProductMarketPricing } from "../api/qlApi.js";
import {
  app, state, el, hooks, DEFAULT_CONDITION_META,
  getRowProductLineConfig, getRowProductLineId,
  getConditionsForProductLine, getFoilTypesForProductLine,
  mergeProductLineMetadata, buildFoilTypes,
  invalidateRowPriceCache, persistCart, setsCompatible, roundCents, fmt,
} from "./posState.js";

/** Legacy test-contract helper: returns positive baseSku unchanged, else 0. */
export function computeSku(baseSku) {
  const n = Number(baseSku);
  return n > 0 ? n : 0;
}

export function adjPrice(base, foilType, condition, rowOrPlId = null) {
  if (!base) return 0;
  const plId = rowOrPlId == null
    ? null
    : typeof rowOrPlId === "object"
      ? getRowProductLineId(rowOrPlId)
      : Number(rowOrPlId);
  const foilMap  = getFoilTypesForProductLine(plId);
  const condMap  = getConditionsForProductLine(plId);
  const condMult = condMap[condition]?.mult ?? DEFAULT_CONDITION_META[condition]?.mult ?? 1;
  return Math.max(0.01, +(base * (foilMap[foilType]?.mult ?? 1) * condMult).toFixed(2));
}

/** Fallback lookup for bare synthetic test Maps that lack inventory.nameIndex. */
function lookupWithoutNameIndex(invMap, nameLow, num, condition, foilType) {
  if (condition && foilType) {
    const exactKey = `${nameLow}|${num || ""}|${condition}|${foilType}`.toLowerCase();
    const normKey  = `${nameLow}|${normNum(num || "")}|${condition}|${foilType}`.toLowerCase();
    return invMap.get(exactKey) ?? invMap.get(normKey) ?? null;
  }
  const prefix = `${nameLow}|`;
  let best = null;
  for (const [k, v] of invMap) {
    if (!k.startsWith(prefix)) continue;
    const parts = k.split("|");
    if (parts.length < 4) continue;
    const [, kNum, kCond, kFoil] = parts;
    if (num && !numMatches(kNum, num)) continue;
    if (condition && kCond !== condition.toLowerCase()) continue;
    if (foilType  && kFoil !== foilType.toLowerCase())  continue;
    if (!best || v.qty > best.qty || (v.qty === best.qty && v.price > best.price)) best = v;
  }
  return best;
}

/**
 * Resolves SKU, stock, listed price, market price, register unit price, and
 * checkout deductibility for a cart item or search result.
 */
export function resolvePrice(item) {
  const cacheKey = `${item.rowId}|${item.condition}|${item.foilType}|${item.priceOverride ?? ""}`;
  if (item.rowId && app.priceCache.has(cacheKey)) return app.priceCache.get(cacheKey);

  const condition  = item.condition || "";
  const foilType   = item.foilType  || "";
  const condKey    = condition || "Near Mint";
  const tcgVariant = toTcgVariant(foilType || "Normal");
  const mappedSku  =
    item.skuMap?.[`${condKey}|${tcgVariant}`]
    ?? item.skuMap?.[`${condKey}|${foilType || "Normal"}`]
    ?? (item.availableVariants?.length === 1
        ? item.skuMap?.[`${condKey}|${item.availableVariants[0]}`]
        : null)
    ?? item.skuMap?.[`Unopened|${tcgVariant}`]
    ?? item.skuMap?.["Unopened|Normal"]
    ?? 0;

  let inv = null;
  let sku = 0;

  // 1. Direct SKU lookup for scanned items (while condition/foil match the scan)
  const scanAttrsUnchanged =
    !item.scannedCondition ||
    (condition === item.scannedCondition && foilType === item.scannedFoilType);

  if (Number(item.baseSku) > 0 && scanAttrsUnchanged) {
    sku = Number(item.baseSku);
    inv = app.inventory.get(String(sku)) ?? null;
  }

  // 2. Direct SKU lookup via skuMap (exact across set + condition + printing)
  if (!inv && mappedSku > 0) {
    const mappedInv = app.inventory.get(String(mappedSku));
    if (mappedInv) {
      inv = mappedInv;
      sku = mappedSku;
    }
  }

  // 3. Direct SKU lookup for inventory-sourced search results while attributes still match
  if (!inv && item.inventorySkuId > 0) {
    const directInv = app.inventory.get(String(item.inventorySkuId));
    if (directInv &&
        (!condition || directInv.condition?.toLowerCase() === condition.toLowerCase()) &&
        (!foilType  || directInv.foilType?.toLowerCase()  === foilType.toLowerCase())) {
      inv = directInv;
      sku = directInv.skuId || item.inventorySkuId;
    }
  }

  // 4. O(1) nameIndex lookup with set disambiguation
  if (!inv && item.name) {
    const nameLow = item.name.toLowerCase();
    const rowCfg  = getRowProductLineConfig(item);
    const plQ     = rowCfg.productLineName.trim().toLowerCase();

    if (app.inventory.nameIndex) {
      const entries = app.inventory.nameIndex.get(nameLow) ?? [];
      let bestExactSet = null;
      let bestAnySet   = null;
      const hasSetInfo = Boolean(item.set || item.setName);

      for (const e of entries) {
        if (plQ && e.productLine && e.productLine.toLowerCase() !== plQ) continue;
        if (item.num && !numMatches(e.number, item.num)) continue;
        if (condition && e.condition.toLowerCase() !== condition.toLowerCase()) continue;
        if (foilType  && e.foilType.toLowerCase()  !== foilType.toLowerCase())  continue;

        const better = (a, b) => !b || a.qty > b.qty || (a.qty === b.qty && a.price > b.price);
        if (setsCompatible(item, e)) {
          if (better(e, bestExactSet)) bestExactSet = e;
        } else if (!hasSetInfo && better(e, bestAnySet)) {
          bestAnySet = e;
        }
      }
      inv = bestExactSet ?? bestAnySet;
    } else {
      inv = lookupWithoutNameIndex(app.inventory, nameLow, item.num, condition, foilType);
    }

    if (inv?.skuId) sku = inv.skuId;
  }

  if (!sku && mappedSku > 0) sku = mappedSku;

  const exactSkuMarket = (sku > 0 && item.skuPrices?.[sku] != null)
    ? Number(item.skuPrices[sku])
    : null;
  const marketPrice = exactSkuMarket != null
    ? exactSkuMarket
    : adjPrice(item.marketPrice, foilType || "Normal", condition || "Near Mint", item);

  const stock       = inv ? (inv.qty ?? 0) : null;
  // 0-stock historical rows never override live market pricing
  const isListed    = Boolean(inv && inv.qty > 0 && inv.price > 0);
  const listedPrice = isListed ? inv.price : null;
  const deductible  = Boolean(inv && inv.qty > 0 && sku > 0);

  let unitPrice, source;
  if (item.priceOverride != null) {
    unitPrice = item.priceOverride;
    source    = "override";
  } else if (isListed) {
    unitPrice = inv.price;
    source    = "listed";
  } else {
    unitPrice = marketPrice;
    source    = "market";
  }

  const result = {
    sku,
    unitPrice,
    marketPrice,
    listedPrice,
    stock,
    deductible,
    priceExact: exactSkuMarket != null,
    source,
  };
  if (item.rowId) app.priceCache.set(cacheKey, result);
  return result;
}

/**
 * Asynchronously fetches English printing variants, conditions, and per-SKU
 * TCGplayer market prices for a cart row.
 */
export async function hydrateRowMarketPricing(row) {
  if (!row?.tcgplayerId) return;
  if (row.skuPrices && Object.keys(row.skuPrices).length && row.skuMap) return;

  row._pricingLoading = true;
  const info = await fetchProductMarketPricing(row.tcgplayerId);
  row._pricingLoading = false;
  if (!info) return;

  const liveRow = state.cart.find(r => r.rowId === row.rowId);
  if (!liveRow) return;

  if (info.variants?.length)   liveRow.availableVariants   = info.variants;
  if (info.conditions?.length) liveRow.availableConditions = info.conditions;
  if (info.skuMap && Object.keys(info.skuMap).length)       liveRow.skuMap    = info.skuMap;
  if (info.skuPrices && Object.keys(info.skuPrices).length) liveRow.skuPrices = info.skuPrices;
  if (!liveRow.marketPrice && info.productMarketPrice != null) {
    liveRow.marketPrice = info.productMarketPrice;
  }

  mergeProductLineMetadata(getRowProductLineId(liveRow), {
    conditions: info.conditions || [],
    printings:  info.variants   || [],
  });

  if (!liveRow.fromInventory && info.variants?.length) {
    const validFoils = buildFoilTypes(info.variants, liveRow);
    if (!validFoils[liveRow.foilType]) {
      liveRow.foilType = Object.keys(validFoils)[0] ?? "Normal";
    }
  }

  invalidateRowPriceCache(liveRow.rowId);
  persistCart();
  hooks.renderCart();

  if (state.cart[0]?.rowId === liveRow.rowId && el.manualStatus.textContent.startsWith(`Added ${liveRow.name}`)) {
    const p = resolvePrice(liveRow);
    el.manualStatus.textContent =
      `Added ${liveRow.name} · SKU ${p.sku > 0 ? p.sku : "(not in inventory)"} · ${fmt(p.unitPrice)} ` +
      `(${p.source === "listed" ? "Seller" : "Market"})`;
  }
}

export function computeCartTotals() {
  const itemCount = state.cart.reduce((s, r) => s + r.qty, 0);
  const subtotal  = roundCents(state.cart.reduce((s, r) => s + roundCents(resolvePrice(r).unitPrice * r.qty), 0));
  const credit    = roundCents(Math.min(subtotal, Math.max(0, parseFloat(el.creditInput.value) || 0)));
  const net       = roundCents(subtotal - credit);
  const taxPct    = Math.min(20, Math.max(0, parseFloat(el.taxInput.value) || 0));
  const tax       = roundCents(net * (taxPct / 100));
  const grand     = roundCents(net + tax);
  return { itemCount, subtotal, credit, net, taxPct, tax, grand };
}

export function applyOptimisticInventoryDeduction(deductedRows) {
  if (!deductedRows?.size || !app.inventory?.size) return;
  for (const [skuKey, row] of deductedRows) {
    const entry = app.inventory.get(String(skuKey));
    if (entry && typeof entry.qty === "number") {
      entry.qty = Math.max(0, entry.qty - (Number(row.qty) || 0));
    }
  }
  app.priceCache.clear();
}
