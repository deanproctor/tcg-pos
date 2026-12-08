/**
 * repriceEngine.js — ROI-floored competitive TCGplayer repricing engine.
 *
 * Designed for Standard Level 4 sellers (non-Pro) with Free Shipping over $5:
 *   - Fees: 10.75% marketplace commission (capped at $75/item) + 2.5% + $0.30
 *     payment processing on Item + Shipping + Sales Tax (~7% default).
 *   - Floors: Pure ROI on buy cost (`buyCost = marketPrice * costPct`):
 *       40% ROI on very high-velocity SKUs (price-tiered 30d txns)
 *       20% ROI on everything else
 *   - Sub-$5 free-shipping orders amortize fixed costs ($0.82 + $0.30) across
 *     the store's actual average qualifying free-shipping cart size.
 *   - Targets `lowestCompetitorSortPrice - $0.01` without self-undercutting,
 *     leveraging TCGplayer's $0 displayed-shipping sort rank even under $5.
 */

import { splitConditionPrinting } from "./pricingApi.js";

export const TCG_MARKETPLACE_FEE      = 0.1075; // 10.75% Standard L1-L4 Marketplace Commission
export const TCG_COMMISSION_CAP       = 75.00;  // $75 max commission per item
export const TCG_CC_FEE               = 0.025;  // 2.5% payment processing (on subtotal + ship + tax)
export const TCG_AVG_SALES_TAX        = 0.07;   // ~7% average buyer sales tax
export const TCG_FLAT_FEE             = 0.30;   // $0.30 per order
export const TOTAL_FEE_PERCENTAGE     = TCG_MARKETPLACE_FEE + TCG_CC_FEE; // 0.1325
export const EFFECTIVE_FEE_PERCENTAGE = TCG_MARKETPLACE_FEE + (TCG_CC_FEE * (1 + TCG_AVG_SALES_TAX)); // 0.13425

export const REPRICE_DEFAULTS = {
  cost:                 0.55,
  profit:               0.40,       // High-velocity ROI floor on buy cost
  shipping:             0.82,       // Out-of-pocket PWE postage under tracked threshold
  buyerShipping:        0.00,       // $0 = Free shipping over $5 ($1.49 enforced under $5)
  category:             "",
  minPrice:             0.15,
  skipSealed:           true,
  maxDropPct:           25,         // max % drop vs current listed price on cards > $5 (0 / null = disabled)
  trackedThreshold:     50,
  trackedShipping:      10.00,      // Out-of-pocket tracked postage at/over $50
  hotCutoff:            12,         // 30d txn base cutoff ($5-$25 tier, scaled by price)
  deadProfit:           0.20,       // Standard minimum ROI floor on buy cost
  sub5CartAvg:          10.00,      // Fallback avg free-shipping cart ($) for <$5 amortization
  liveCheckTopListings: true,       // Check live listings on #1 SKUs to raise to 2nd lowest - $0.01
  liveCheckMinMarket:   3.00,       // Minimum Market Price ($) to run live #1 checks (0 = all)
  avgSalesTax:          TCG_AVG_SALES_TAX,
};

const CONDITION_RANK = {
  "near mint":         0,
  "lightly played":    1,
  "moderately played": 2,
  "heavily played":    3,
  "damaged":           4,
};

function roundCents(v) {
  return Math.round(v * 100) / 100;
}

function ceilCents(v) {
  return Math.ceil(v * 100 - 1e-9) / 100;
}

/**
 * Computes exact TCGplayer seller fees for a gross item+shipping amount.
 * Commission (10.75%) is capped at $75/item; 2.5% processing applies to
 * grossTotal * (1 + avgSalesTax) plus $0.30 flat.
 */
export function calcTcgFees(grossTotal, { avgSalesTax = TCG_AVG_SALES_TAX } = {}) {
  const gross = Math.max(0, Number(grossTotal) || 0);
  const tax   = Math.max(0, Number(avgSalesTax) || 0);
  const commission = Math.min(gross * TCG_MARKETPLACE_FEE, TCG_COMMISSION_CAP);
  const processing = gross * (TCG_CC_FEE * (1 + tax)) + TCG_FLAT_FEE;
  return {
    commission,
    processing,
    total: commission + processing,
  };
}

/**
 * Price-bracketed 30-day unique transaction threshold for "very high velocity"
 * (in-store reservation 40% ROI floor), anchored to `hotCutoff` at $5–$25.
 */
export function getHotTxnThreshold(marketPrice, hotCutoff = REPRICE_DEFAULTS.hotCutoff) {
  const base = Math.max(1, Number(hotCutoff) || REPRICE_DEFAULTS.hotCutoff);
  if (marketPrice < 5.00)   return Math.max(1, Math.round(base * 2.4));
  if (marketPrice < 25.00)  return base;
  if (marketPrice < 100.00) return Math.max(1, Math.round(base * 0.48));
  return Math.max(1, Math.round(base * 0.20));
}

/**
 * Computes exact ROI-on-buy-cost item listing price floors across all three
 * shipping brackets (`sub5`, `mid`, `tracked`).
 */
export function computeRoiFloor({
  marketPrice,
  roi,
  costPct             = REPRICE_DEFAULTS.cost,
  outOfPocketShipping = REPRICE_DEFAULTS.shipping,
  trackedShipping     = REPRICE_DEFAULTS.trackedShipping,
  buyerShipping       = REPRICE_DEFAULTS.buyerShipping,
  sub5CartAvg         = REPRICE_DEFAULTS.sub5CartAvg,
  avgSalesTax         = REPRICE_DEFAULTS.avgSalesTax,
}) {
  const buyCost   = marketPrice * costPct;
  const targetNet = buyCost * (1 + roi);
  const tax       = Math.max(0, Number(avgSalesTax) || 0);
  const ccRate    = TCG_CC_FEE * (1 + tax);
  const effRate   = TCG_MARKETPLACE_FEE + ccRate;
  const capThreshold = TCG_COMMISSION_CAP / TCG_MARKETPLACE_FEE;

  const solveGross = postage => {
    const g = (targetNet + postage + TCG_FLAT_FEE) / (1 - effRate);
    return g > capThreshold
      ? (targetNet + postage + TCG_COMMISSION_CAP + TCG_FLAT_FEE) / (1 - ccRate)
      : g;
  };

  let sub5;
  if (buyerShipping <= 0) {
    const cartAvg    = Math.min(35.00, Math.max(5.00, Number(sub5CartAvg) || REPRICE_DEFAULTS.sub5CartAvg));
    const fixedShare = (outOfPocketShipping + TCG_FLAT_FEE) / cartAvg;
    const cartFloor  = targetNet / Math.max(0.05, 1 - effRate - fixedShare);
    const soloFloor  = solveGross(outOfPocketShipping) - 1.49;
    sub5 = Math.max(cartFloor, soloFloor);
  } else {
    sub5 = solveGross(outOfPocketShipping) - Math.max(buyerShipping, 1.49);
  }

  const mid     = solveGross(outOfPocketShipping) - buyerShipping;
  const tracked = solveGross(trackedShipping) - buyerShipping;

  return {
    sub5:    ceilCents(Math.max(0, sub5)),
    mid:     ceilCents(Math.max(0, mid)),
    tracked: ceilCents(Math.max(0, tracked)),
    buyCost,
  };
}

/**
 * Promotes a candidate price up through shipping-tier floors so crossing $5.00
 * or `trackedThreshold` never uses a lower tier's postage assumption.
 */
function applyTierFloor(candidatePrice, floors, trackedThreshold) {
  let p = candidatePrice;
  if (p < 5.00) {
    p = Math.max(p, floors.sub5);
  }
  if (p >= 5.00 && p < trackedThreshold) {
    p = Math.max(p, floors.mid);
  }
  if (p >= trackedThreshold) {
    p = Math.max(p, floors.tracked);
  }
  return roundCents(p);
}

function computeRealizedMetrics({
  listingPrice,
  marketPrice,
  costPct,
  outOfPocketShipping,
  trackedShipping,
  trackedThreshold,
  buyerShipping,
  sub5CartAvg,
  avgSalesTax,
  lowPriceWithShipping,
  liveCompetitorLow,
}) {
  const buyCost = marketPrice * costPct;
  const tax     = Math.max(0, Number(avgSalesTax) || 0);
  const ccRate  = TCG_CC_FEE * (1 + tax);
  const effRate = TCG_MARKETPLACE_FEE + ccRate;

  let effShip;
  let priceWithShipping;
  let profitDollars;

  if (listingPrice < 5.00 && buyerShipping <= 0) {
    const cartAvg    = Math.min(35.00, Math.max(5.00, Number(sub5CartAvg) || REPRICE_DEFAULTS.sub5CartAvg));
    const fixedShare = (outOfPocketShipping + TCG_FLAT_FEE) / cartAvg;
    const feesPct    = listingPrice * effRate;
    const amortFixed = listingPrice * fixedShare;
    effShip           = 1.49;
    priceWithShipping = roundCents(listingPrice + effShip);
    profitDollars     = listingPrice - feesPct - amortFixed - buyCost;
  } else {
    const isTracked   = listingPrice >= trackedThreshold;
    const postage     = isTracked ? trackedShipping : outOfPocketShipping;
    effShip           = listingPrice < 5.00 ? Math.max(buyerShipping, 1.49) : buyerShipping;
    priceWithShipping = roundCents(listingPrice + effShip);
    const fees        = calcTcgFees(priceWithShipping, { avgSalesTax: tax }).total;
    profitDollars     = priceWithShipping - fees - postage - buyCost;
  }

  const finalProfitPct = buyCost > 0 ? profitDollars / buyCost : 0.0;
  const refCompLow = liveCompetitorLow > 0 ? liveCompetitorLow : lowPriceWithShipping;
  const diffVsLow  = refCompLow > 0
    ? (buyerShipping <= 0 ? listingPrice - refCompLow : priceWithShipping - refCompLow)
    : 0.0;

  return {
    priceWithShipping,
    profitDollars,
    finalProfitPct,
    diffVsLow,
  };
}

/**
 * Computes target listing price and profit metrics for a single SKU.
 */
export function calculatePricingAndMetrics({
  marketPrice,
  lowPriceWithShipping = 0,
  lowPrice             = 0,
  oldPrice             = 0,
  sold30               = null,
  txn30                = null,
  liveCompetitorLow    = 0,
  liveOnlySeller       = false,
  liveSelfWasLowest    = false,
  costPct              = REPRICE_DEFAULTS.cost,
  outOfPocketShipping  = REPRICE_DEFAULTS.shipping,
  buyerShipping        = REPRICE_DEFAULTS.buyerShipping,
  targetProfitPct      = REPRICE_DEFAULTS.profit,
  minPrice             = REPRICE_DEFAULTS.minPrice,
  maxDropPct           = REPRICE_DEFAULTS.maxDropPct,
  trackedThreshold     = REPRICE_DEFAULTS.trackedThreshold,
  trackedShipping      = REPRICE_DEFAULTS.trackedShipping,
  hotCutoff            = REPRICE_DEFAULTS.hotCutoff,
  deadProfit           = REPRICE_DEFAULTS.deadProfit,
  sub5CartAvg          = REPRICE_DEFAULTS.sub5CartAvg,
  avgSalesTax          = REPRICE_DEFAULTS.avgSalesTax,
}) {
  const getEffectiveShipping = price =>
    price < 5.00 ? Math.max(buyerShipping, 1.49) : buyerShipping;

  const preferSub5 = marketPrice < 5.00;
  const getListingPriceFromTotal = totalVal => {
    const hi = totalVal - buyerShipping;
    const lo = totalVal - Math.max(buyerShipping, 1.49);
    if (preferSub5) return lo < 4.995 ? lo : hi;
    return hi >= 5.00 ? hi : lo;
  };

  const velMetric    = txn30 != null ? txn30 : sold30;
  const hotThreshold = getHotTxnThreshold(marketPrice, hotCutoff);

  let tier;
  let requiredRoi;
  if (velMetric != null && velMetric >= hotThreshold) {
    tier        = "hot";
    requiredRoi = targetProfitPct;
  } else if (velMetric === 0) {
    tier        = "dead";
    requiredRoi = deadProfit;
  } else {
    tier        = "standard";
    requiredRoi = deadProfit;
  }

  const floors = computeRoiFloor({
    marketPrice,
    roi: requiredRoi,
    costPct,
    outOfPocketShipping,
    trackedShipping,
    buyerShipping,
    sub5CartAvg,
    avgSalesTax,
  });

  // Determine competitive target price ($0.01 below lowest competitor sort rank)
  let targetLow = 0;
  if (liveOnlySeller) {
    targetLow = Math.max(oldPrice, marketPrice);
  } else if (liveCompetitorLow > 0) {
    if (buyerShipping <= 0) {
      targetLow = roundCents(liveCompetitorLow - 0.01);
    } else {
      targetLow = roundCents(getListingPriceFromTotal(liveCompetitorLow - 0.01));
    }
  } else if (buyerShipping <= 0) {
    // CSV fallback when live listing check wasn't run
    const isFreeShipSub5Low = lowPrice > 0
      && lowPrice < 5.00
      && lowPriceWithShipping > 0
      && Math.abs((lowPriceWithShipping - lowPrice) - 1.49) <= 0.02;

    if (isFreeShipSub5Low) {
      const alreadyLowest = oldPrice > 0
        && oldPrice <= lowPrice + 0.004
        && oldPrice >= lowPrice - 0.015;
      targetLow = alreadyLowest ? oldPrice : roundCents(lowPrice - 0.01);
    } else if (lowPriceWithShipping > 0) {
      const alreadyLowest = oldPrice > 0 && (
        (oldPrice <= lowPriceWithShipping + 0.004 && oldPrice >= lowPriceWithShipping - 0.015) ||
        (oldPrice < 5.00 && oldPrice + 1.49 <= lowPriceWithShipping + 0.004 && oldPrice + 1.49 >= lowPriceWithShipping - 0.015)
      );
      targetLow = alreadyLowest ? oldPrice : roundCents(lowPriceWithShipping - 0.01);
    }
  } else if (lowPriceWithShipping > 0) {
    const oldPriceWithShipping = oldPrice > 0 ? oldPrice + getEffectiveShipping(oldPrice) : 0;
    const alreadyLowest = oldPrice > 0
      && oldPriceWithShipping <= lowPriceWithShipping + 0.004
      && oldPriceWithShipping >= lowPriceWithShipping - 0.015;
    targetLow = alreadyLowest ? oldPrice : roundCents(getListingPriceFromTotal(lowPriceWithShipping - 0.01));
  }

  const baseCandidate = targetLow > 0 ? targetLow : Math.max(oldPrice, marketPrice);
  let listingPrice    = applyTierFloor(baseCandidate, floors, trackedThreshold);
  listingPrice        = Math.max(listingPrice, minPrice);

  let guardrailed = false;
  // Protect cards > $5 from sharp drops caused by stale/glitched Market or mislisted competitors
  if (maxDropPct > 0 && tier !== "dead" && oldPrice > 5.00) {
    const minAllowed = roundCents(oldPrice * (1 - maxDropPct / 100));
    if (listingPrice < minAllowed) {
      listingPrice = minAllowed;
      guardrailed = true;
    }
  }

  listingPrice = applyTierFloor(Math.max(listingPrice, minPrice), floors, trackedThreshold);

  const realized = computeRealizedMetrics({
    listingPrice,
    marketPrice,
    costPct,
    outOfPocketShipping,
    trackedShipping,
    trackedThreshold,
    buyerShipping,
    sub5CartAvg,
    avgSalesTax,
    lowPriceWithShipping,
    liveCompetitorLow,
  });

  const liveChecked     = Boolean(liveCompetitorLow > 0 || liveOnlySeller);
  const liveRecoveredUp = Boolean(liveChecked && oldPrice > 0 && listingPrice > oldPrice + 0.004);

  return {
    listingPrice,
    priceWithShipping: realized.priceWithShipping,
    finalProfitPct:    realized.finalProfitPct,
    profitDollars:     realized.profitDollars,
    diffVsLow:         realized.diffVsLow,
    tier,
    requiredRoi,
    floors,
    guardrailed,
    liveChecked,
    liveRecoveredUp,
    liveSelfWasLowest: Boolean(liveSelfWasLowest),
  };
}

/* ── RFC 4180 CSV helpers ────────────────────────────────────────────────── */

function splitCsvRow(line) {
  const out = [];
  let field = "";
  let inQ   = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { field += '"'; i++; }
      else inQ = !inQ;
    } else if (c === "," && !inQ) {
      out.push(field);
      field = "";
    } else {
      field += c;
    }
  }
  out.push(field);
  return out;
}

function escapeCsvCell(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

/**
 * Lists every in-stock row with a positive Market price from a Pricing Export CSV.
 */
export function listInStockRows(csvText) {
  const lines = String(csvText || "").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const headers = splitCsvRow(lines[0]).map(h => h.trim());
  const idx = name => headers.indexOf(name);
  const iId = idx("TCGplayer Id"), iPL = idx("Product Line"), iSet = idx("Set Name");
  const iName = idx("Product Name"), iNum = idx("Number"), iCond = idx("Condition");
  const iQty = idx("Total Quantity"), iMarket = idx("TCG Market Price");
  const iLow = idx("TCG Low Price With Shipping"), iLowPrice = idx("TCG Low Price");
  const iOld = idx("TCG Marketplace Price");
  const rows = [];
  for (let n = 1; n < lines.length; n++) {
    if (!lines[n] || !lines[n].trim()) continue;
    const c = splitCsvRow(lines[n]);
    const qty = parseInt((c[iQty] || "").trim(), 10) || 0;
    const marketPrice = parseFloat((c[iMarket] || "").trim());
    if (qty <= 0 || !(marketPrice > 0)) continue;
    rows.push({
      sku:         parseInt((c[iId] || "").trim(), 10) || 0,
      productLine: iPL   >= 0 ? (c[iPL]   || "").trim() : "",
      setName:     iSet  >= 0 ? (c[iSet]  || "").trim() : "",
      name:        iName >= 0 ? (c[iName] || "").trim() : "",
      number:      iNum  >= 0 ? (c[iNum]  || "").trim() : "",
      condition:   iCond >= 0 ? (c[iCond] || "").trim() : "",
      qty,
      marketPrice,
      lowWithShip: parseFloat((c[iLow] || "").trim()) || 0,
      lowPrice:    iLowPrice >= 0 ? (parseFloat((c[iLowPrice] || "").trim()) || 0) : 0,
      oldPrice:    parseFloat((c[iOld] || "").trim()) || 0,
    });
  }
  return rows;
}

const EXTRA_ANALYTICS_COLUMNS = [
  "My Price With Shipping",
  "Final Profit Percentage",
  "Profit in Dollars",
  "Difference vs TCG Low Price With Shipping",
  "Total Inventory Value (Market)",
  "Total Inventory Value (Adjusted)",
  "Velocity Tier",
];

function lookupSkuValue(mapOrObj, skuId) {
  if (!mapOrObj) return undefined;
  const key = String(skuId);
  return mapOrObj instanceof Map ? mapOrObj.get(key) : mapOrObj[key];
}

/**
 * Evaluates a live TCGplayer Pricing Export CSV using the configured reprice rules.
 */
export function runRepriceAnalysis(csvText, opts = {}) {
  const costPct             = Number(opts.cost ?? REPRICE_DEFAULTS.cost);
  const targetProfitPct     = Number(opts.profit ?? REPRICE_DEFAULTS.profit);
  const outOfPocketShipping = Number(opts.shipping ?? REPRICE_DEFAULTS.shipping);
  const buyerShipping       = Number(opts.buyerShipping ?? REPRICE_DEFAULTS.buyerShipping);
  const minPrice            = Number(opts.minPrice ?? REPRICE_DEFAULTS.minPrice);
  const category            = String(opts.category ?? REPRICE_DEFAULTS.category).trim().toLowerCase();
  const skipSealed          = opts.skipSealed ?? REPRICE_DEFAULTS.skipSealed;
  const maxDropPct          = Number(opts.maxDropPct ?? REPRICE_DEFAULTS.maxDropPct) || 0;
  const trackedThreshold    = Number(opts.trackedThreshold ?? REPRICE_DEFAULTS.trackedThreshold);
  const trackedShipping     = Number(opts.trackedShipping ?? REPRICE_DEFAULTS.trackedShipping);
  const hotCutoff           = Number(opts.hotCutoff ?? REPRICE_DEFAULTS.hotCutoff);
  const deadProfit          = Number(opts.deadProfit ?? REPRICE_DEFAULTS.deadProfit);
  const sub5CartAvg         = Number(opts.sub5CartAvg ?? REPRICE_DEFAULTS.sub5CartAvg);
  const avgSalesTax         = Number(opts.avgSalesTax ?? REPRICE_DEFAULTS.avgSalesTax);
  const velocityBySku       = opts.velocityBySku || null;
  const liveCompetitorBySku = opts.liveCompetitorBySku || null;

  const lines = String(csvText || "").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error("Live inventory CSV is empty or invalid.");
  }

  const headers = splitCsvRow(lines[0]).map(h => h.trim());
  const required = [
    "TCGplayer Id",
    "TCG Market Price",
    "TCG Marketplace Price",
    "TCG Low Price With Shipping",
    "Total Quantity",
  ];
  for (const col of required) {
    if (!headers.includes(col)) {
      throw new Error(`Inventory CSV is missing required column '${col}'.`);
    }
  }

  const outHeaders = [...headers];
  for (const col of EXTRA_ANALYTICS_COLUMNS) {
    if (!outHeaders.includes(col)) outHeaders.push(col);
  }

  const idx = name => headers.indexOf(name);
  const iId       = idx("TCGplayer Id");
  const iPL       = idx("Product Line");
  const iSet      = idx("Set Name");
  const iName     = idx("Product Name");
  const iTitle    = idx("Title");
  const iNum      = idx("Number");
  const iCond     = idx("Condition");
  const iQty      = idx("Total Quantity");
  const iMarket   = idx("TCG Market Price");
  const iLow      = idx("TCG Low Price With Shipping");
  const iLowPrice = idx("TCG Low Price");
  const iOld      = idx("TCG Marketplace Price");

  let processedCount        = 0;
  let skippedCount          = 0;
  let sealedSkippedCount    = 0;
  let categoryFilteredCount = 0;

  const records = [];

  for (let n = 1; n < lines.length; n++) {
    const rawLine = lines[n];
    if (!rawLine || !rawLine.trim()) continue;
    const cols = splitCsvRow(rawLine);

    const productLine = iPL >= 0 ? (cols[iPL] || "").trim() : "";
    if (category && !productLine.toLowerCase().includes(category)) {
      categoryFilteredCount++;
      continue;
    }

    const qtyStr = (cols[iQty] || "").trim();
    const qty    = parseInt(qtyStr, 10) || 0;
    if (!qtyStr || qty <= 0) {
      skippedCount++;
      continue;
    }

    const rowMap = new Map();
    headers.forEach((h, i) => rowMap.set(h, cols[i] ?? ""));

    const condition = iCond >= 0 ? (cols[iCond] || "").trim() : "";
    if (skipSealed && condition.toLowerCase() === "unopened") {
      sealedSkippedCount++;
      rowMap.set("Velocity Tier", "sealed_skipped");
      records.push({ evaluated: false, rowMap });
      continue;
    }

    const skuId       = parseInt((cols[iId] || "").trim(), 10) || 0;
    const marketStr   = (cols[iMarket] || "").trim();
    const lowStr      = (cols[iLow] || "").trim();
    const lowPriceStr = iLowPrice >= 0 ? (cols[iLowPrice] || "").trim() : "";
    const oldStr      = (cols[iOld] || "").trim();
    const marketPrice = marketStr ? parseFloat(marketStr) : NaN;

    if (!(marketPrice > 0)) {
      records.push({ evaluated: false, rowMap });
      continue;
    }

    const lowWithShip       = lowStr ? (parseFloat(lowStr) || 0) : 0;
    const lowPrice          = lowPriceStr ? (parseFloat(lowPriceStr) || 0) : 0;
    const oldPrice          = oldStr ? (parseFloat(oldStr) || 0) : 0;
    const velEntry          = lookupSkuValue(velocityBySku, skuId);
    const sold30            = velEntry?.sold30 ?? null;
    const txn30             = velEntry?.txn30 ?? null;
    const lastSalePrice     = velEntry?.lastSalePrice ?? null;
    const daysSinceLastSale = velEntry?.daysSinceLastSale ?? null;
    const liveEntry         = lookupSkuValue(liveCompetitorBySku, skuId);
    const liveCompetitorLow = liveEntry?.competitorLowSortPrice ?? 0;
    const liveOnlySeller    = Boolean(liveEntry?.onlySeller);
    const liveSelfWasLowest = Boolean(liveEntry?.selfWasLowest);
    const liveCompetitorSeller = liveEntry?.competitorSellerName || "";

    const metrics = calculatePricingAndMetrics({
      marketPrice,
      lowPriceWithShipping: lowWithShip,
      lowPrice,
      oldPrice,
      sold30,
      txn30,
      liveCompetitorLow,
      liveOnlySeller,
      liveSelfWasLowest,
      costPct,
      outOfPocketShipping,
      buyerShipping,
      targetProfitPct,
      minPrice,
      maxDropPct,
      trackedThreshold,
      trackedShipping,
      hotCutoff,
      deadProfit,
      sub5CartAvg,
      avgSalesTax,
    });

    const name = (iName >= 0 ? (cols[iName] || "").trim() : "")
              || (iTitle >= 0 ? (cols[iTitle] || "").trim() : "");
    const setName = iSet >= 0 ? (cols[iSet] || "").trim() : "";
    const number  = iNum >= 0 ? (cols[iNum] || "").trim() : "";
    const { condition: baseCond, foilType } = splitConditionPrinting(condition);

    records.push({
      evaluated: true,
      rowMap,
      skuId,
      productLine,
      setName,
      name,
      number,
      condition,
      condRank: CONDITION_RANK[baseCond.toLowerCase()] ?? 99,
      foilType,
      qty,
      marketPrice,
      lowWithShip,
      lowPrice,
      oldPrice,
      metrics,
      sold30,
      txn30,
      lastSalePrice,
      daysSinceLastSale,
      liveCompetitorLow,
      liveCompetitorSeller,
    });
    processedCount++;
  }

  // Monotonic condition post-pass: NM >= LP >= MP >= HP >= DMG (never breaching ROI floor)
  {
    const groups = new Map();
    for (const rec of records) {
      if (!rec.evaluated || rec.condRank >= 99) continue;
      const gKey = [
        rec.productLine.toLowerCase(),
        rec.setName.toLowerCase(),
        rec.name.toLowerCase(),
        rec.number.toLowerCase(),
        rec.foilType.toLowerCase(),
      ].join("|");
      let grp = groups.get(gKey);
      if (!grp) {
        grp = [];
        groups.set(gKey, grp);
      }
      grp.push(rec);
    }

    for (const grp of groups.values()) {
      if (grp.length < 2) continue;
      grp.sort((a, b) => a.condRank - b.condRank);
      let runningCap = Infinity;
      for (const rec of grp) {
        const curPrice = rec.metrics.listingPrice;
        if (curPrice > runningCap + 0.004) {
          const capped = applyTierFloor(
            Math.max(runningCap, minPrice),
            rec.metrics.floors,
            trackedThreshold
          );
          if (capped < curPrice - 0.004) {
            const realized = computeRealizedMetrics({
              listingPrice: capped,
              marketPrice:  rec.marketPrice,
              costPct,
              outOfPocketShipping,
              trackedShipping,
              trackedThreshold,
              buyerShipping,
              sub5CartAvg,
              avgSalesTax,
              lowPriceWithShipping: rec.lowWithShip,
              liveCompetitorLow:    rec.liveCompetitorLow,
            });
            rec.metrics = {
              ...rec.metrics,
              listingPrice:      capped,
              priceWithShipping: realized.priceWithShipping,
              finalProfitPct:    realized.finalProfitPct,
              profitDollars:     realized.profitDollars,
              diffVsLow:         realized.diffVsLow,
              liveRecoveredUp:   Boolean(rec.metrics.liveChecked && rec.oldPrice > 0 && capped > rec.oldPrice + 0.004),
            };
          }
        }
        runningCap = Math.min(runningCap, rec.metrics.listingPrice);
      }
    }
  }

  const outLines        = [outHeaders.map(escapeCsvCell).join(",")];
  let totalMarketValue   = 0;
  let totalOldValue      = 0;
  let totalAdjustedValue = 0;
  const changes          = [];

  for (const rec of records) {
    if (!rec.evaluated) {
      outLines.push(outHeaders.map(h => escapeCsvCell(rec.rowMap.get(h) ?? "")).join(","));
      continue;
    }

    const m               = rec.metrics;
    const newPriceRounded = roundCents(m.listingPrice);
    const oldPriceRounded = roundCents(rec.oldPrice);

    const cardMarketValue   = rec.marketPrice * rec.qty;
    const cardOldValue      = rec.oldPrice * rec.qty;
    const cardAdjustedValue = m.listingPrice * rec.qty;

    totalMarketValue   += cardMarketValue;
    totalOldValue      += cardOldValue;
    totalAdjustedValue += cardAdjustedValue;

    rec.rowMap.set("TCG Marketplace Price",                     m.listingPrice.toFixed(4));
    rec.rowMap.set("My Price With Shipping",                    m.priceWithShipping.toFixed(4));
    rec.rowMap.set("Final Profit Percentage",                   `${(m.finalProfitPct * 100).toFixed(2)}%`);
    rec.rowMap.set("Profit in Dollars",                         `$${m.profitDollars.toFixed(2)}`);
    rec.rowMap.set("Difference vs TCG Low Price With Shipping", m.diffVsLow.toFixed(4));
    rec.rowMap.set("Total Inventory Value (Market)",            `$${cardMarketValue.toFixed(2)}`);
    rec.rowMap.set("Total Inventory Value (Adjusted)",          `$${cardAdjustedValue.toFixed(2)}`);
    rec.rowMap.set("Velocity Tier",                             m.tier);

    if (rec.skuId > 0 && Math.abs(newPriceRounded - oldPriceRounded) >= 0.01) {
      changes.push({
        sku:                  rec.skuId,
        productLine:          rec.productLine,
        setName:              rec.setName,
        name:                 rec.name,
        number:               rec.number,
        condition:            rec.condition,
        qty:                  rec.qty,
        marketPrice:          rec.marketPrice,
        lowWithShip:          rec.lowWithShip,
        lowPrice:             rec.lowPrice,
        oldPrice:             oldPriceRounded,
        newPrice:             newPriceRounded,
        diff:                 roundCents(newPriceRounded - oldPriceRounded),
        priceWithShipping:    m.priceWithShipping,
        profitDollars:        m.profitDollars,
        finalProfitPct:       m.finalProfitPct,
        diffVsLow:            m.diffVsLow,
        tier:                 m.tier,
        requiredRoi:          m.requiredRoi,
        sold30:               rec.sold30,
        txn30:                rec.txn30,
        lastSalePrice:        rec.lastSalePrice,
        daysSinceLastSale:    rec.daysSinceLastSale,
        guardrailed:          m.guardrailed,
        liveChecked:          m.liveChecked,
        liveRecoveredUp:      m.liveRecoveredUp,
        liveCompetitorLow:    rec.liveCompetitorLow,
        liveCompetitorSeller: rec.liveCompetitorSeller,
      });
    }

    outLines.push(outHeaders.map(h => escapeCsvCell(rec.rowMap.get(h) ?? "")).join(","));
  }

  changes.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));

  return {
    processedCount,
    skippedCount,
    sealedSkippedCount,
    categoryFilteredCount,
    totalMarketValue,
    totalOldValue,
    totalAdjustedValue,
    changes,
    repricedCsv: outLines.join("\n") + "\n",
  };
}
