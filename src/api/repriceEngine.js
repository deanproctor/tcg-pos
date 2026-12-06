/**
 * repriceEngine.js — Browser-native port of ~/repos/tcgplayer/src/tcgplayer/reprice.py
 *
 * Calculates target TCGplayer listing prices and profit metrics from the live
 * Pricing CSV export, generates the full analytics CSV (matching repriced_inventory.csv),
 * and produces exact changed-SKU rows ready for Pricing Hub staged upload.
 */

export const TCG_MARKETPLACE_FEE  = 0.1025; // 10.25%
export const TCG_CC_FEE           = 0.025;  // 2.5% Credit Card Processing Fee
export const TCG_FLAT_FEE         = 0.30;   // $0.30
export const TOTAL_FEE_PERCENTAGE = TCG_MARKETPLACE_FEE + TCG_CC_FEE;

export const REPRICE_DEFAULTS = {
  strategy:          "velocity", // "velocity" | "legacy"
  cost:              0.55,
  profit:            0.40,
  shipping:          0.82,
  buyerShipping:     1.22,
  category:          "",
  minPrice:          0.15,
  maxReduction:      null,       // null / "" = unlimited (Infinity)
  skipSealed:        true,
  maxDropPct:        25,         // max % drop vs current listed price on cards > $5 (0 / null = disabled)
  trackedThreshold:  50,
  trackedShipping:   6.00,
  hotCutoff:         25,         // 30d SKU sales >= hotCutoff -> Hot
  normalCutoff:      3,          // 30d SKU sales >= normalCutoff -> Normal (1..normalCutoff-1 -> Slow, 0 -> Dead)
  deadProfit:        0.20,       // target ROI floor for Dead (0/30d) stock
  sub50DiscountPct:  0.85,       // flat % of Market for < $0.50 cards (floored at minPrice)
  bulkAgingDays:     60,         // days unsold before bulk ($0.50..$1.43) marks down
  bulkAgingPct:      0.85,       // markdown % of Market for aged bulk
};

/**
 * Computes target listing price and profit metrics for a single SKU.
 * Supports `"velocity"` (default: tiered by 30d sales + <$0.50 flat 85% + bulk aging + guardrails)
 * and `"legacy"` (original cost-plus ceiling).
 */
export function calculatePricingAndMetrics({
  marketPrice,
  lowPriceWithShipping = 0,
  oldPrice             = 0,
  sold30               = null,
  daysUnsold           = null,
  strategy             = REPRICE_DEFAULTS.strategy,
  costPct              = REPRICE_DEFAULTS.cost,
  outOfPocketShipping  = REPRICE_DEFAULTS.shipping,
  buyerShipping        = REPRICE_DEFAULTS.buyerShipping,
  targetProfitPct      = REPRICE_DEFAULTS.profit,
  minPrice             = REPRICE_DEFAULTS.minPrice,
  maxDollarReduction   = Infinity,
  maxDropPct           = REPRICE_DEFAULTS.maxDropPct,
  trackedThreshold     = REPRICE_DEFAULTS.trackedThreshold,
  trackedShipping      = REPRICE_DEFAULTS.trackedShipping,
  hotCutoff            = REPRICE_DEFAULTS.hotCutoff,
  normalCutoff         = REPRICE_DEFAULTS.normalCutoff,
  deadProfit           = REPRICE_DEFAULTS.deadProfit,
  sub50DiscountPct     = REPRICE_DEFAULTS.sub50DiscountPct,
  bulkAgingDays        = REPRICE_DEFAULTS.bulkAgingDays,
  bulkAgingPct         = REPRICE_DEFAULTS.bulkAgingPct,
}) {
  // TCGplayer buyer shipping tier ($1.49 minimum under $5.00)
  const getEffectiveShipping = price =>
    price < 5.00 ? Math.max(buyerShipping, 1.49) : buyerShipping;

  // Back-calculate item price from required checkout total
  const getListingPriceFromTotal = totalVal => {
    const testPrice = totalVal - buyerShipping;
    if (testPrice >= 5.00) return testPrice;
    return totalVal - Math.max(buyerShipping, 1.49);
  };

  const getProfitFloor = (profitPct, isTracked) => {
    const oop = isTracked ? trackedShipping : outOfPocketShipping;
    const inv = (marketPrice * costPct) + oop;
    const targetRev = (inv * (1 + profitPct)) + TCG_FLAT_FEE;
    return getListingPriceFromTotal(targetRev / (1 - TOTAL_FEE_PERCENTAGE));
  };

  const lowListing = lowPriceWithShipping > 0 ? getListingPriceFromTotal(lowPriceWithShipping) : 0;
  let listingPrice;
  let tier = "legacy";
  let guardrailed = false;

  if (strategy === "legacy") {
    const floorTarget = getProfitFloor(targetProfitPct, marketPrice > trackedThreshold);
    listingPrice = Math.min(floorTarget, marketPrice);
    if (lowPriceWithShipping > 0 && listingPrice + getEffectiveShipping(listingPrice) < lowPriceWithShipping) {
      listingPrice = lowListing;
    }
    if (Number.isFinite(maxDollarReduction)) {
      listingPrice = Math.max(listingPrice, marketPrice - maxDollarReduction);
    }
    listingPrice = Math.max(listingPrice, minPrice);
  } else {
    const floorMain = getProfitFloor(targetProfitPct, marketPrice > trackedThreshold);
    const floorDead = getProfitFloor(deadProfit, marketPrice > trackedThreshold);

    const resolveVelocityTier = () => {
      if (sold30 == null) return "normal";
      if (sold30 >= hotCutoff) return "hot";
      if (sold30 >= normalCutoff) return "normal";
      if (sold30 >= 1) return "slow";
      return "dead";
    };

    if (marketPrice < 0.50) {
      tier = "sub50";
      listingPrice = Math.max(marketPrice * sub50DiscountPct, minPrice);
      if (lowPriceWithShipping > 0 && listingPrice + getEffectiveShipping(listingPrice) < lowPriceWithShipping) {
        listingPrice = lowListing;
      }
    } else if (marketPrice < 5.00 && floorMain >= marketPrice) {
      // Low-value bulk ($0.50–$1.43) where PWE 40% ROI floor already exceeds Market
      if (bulkAgingDays > 0 && daysUnsold != null && daysUnsold >= bulkAgingDays) {
        tier = "bulk_aged";
        listingPrice = Math.max(marketPrice * bulkAgingPct, minPrice);
      } else {
        tier = "bulk";
        listingPrice = marketPrice;
      }
      if (lowPriceWithShipping > 0 && listingPrice + getEffectiveShipping(listingPrice) < lowPriceWithShipping) {
        listingPrice = lowListing;
      }
    } else {
      tier = resolveVelocityTier();
      if (lowPriceWithShipping > 0 && lowListing >= marketPrice) {
        // Respect buyout / low-supply floor above Market regardless of tier
        listingPrice = lowListing;
      } else if (tier === "hot") {
        listingPrice = marketPrice;
        // On $10+ Hot cards, match Low if within 3% of Market to protect single-card Buy Box
        if (marketPrice >= 10 && lowListing > 0 && lowListing >= marketPrice * 0.97 && lowListing >= floorMain) {
          listingPrice = lowListing;
        }
      } else if (tier === "normal") {
        const normalFloor = Math.max(floorMain, marketPrice * 0.95);
        listingPrice = lowListing > 0 ? Math.max(lowListing, normalFloor) : marketPrice;
      } else if (tier === "slow") {
        listingPrice = lowListing > 0
          ? Math.max(lowListing - 0.01, floorMain)
          : Math.min(floorMain, marketPrice);
      } else {
        // dead (0 sales in 30d)
        listingPrice = lowListing > 0
          ? Math.max(lowListing - 0.01, floorDead)
          : Math.min(floorDead, marketPrice);
      }
    }

    if (Number.isFinite(maxDollarReduction)) {
      listingPrice = Math.max(listingPrice, marketPrice - maxDollarReduction);
    }
    listingPrice = Math.max(listingPrice, minPrice);

    // Protect cards > $5 from sharp drops caused by stale/glitched Market prices
    if (maxDropPct > 0 && oldPrice > 5.00 && listingPrice < oldPrice * (1 - maxDropPct / 100)) {
      listingPrice = oldPrice * (1 - maxDropPct / 100);
      guardrailed = true;
    }
  }

  // Final realized metrics (use listingPrice in velocity mode for tracked-shipping threshold)
  const isTracked = strategy === "legacy"
    ? marketPrice > trackedThreshold
    : listingPrice > trackedThreshold;
  const actualOutOfPocket = isTracked ? trackedShipping : outOfPocketShipping;
  const investment        = (marketPrice * costPct) + actualOutOfPocket;
  const finalEffShipping  = getEffectiveShipping(listingPrice);
  const priceWithShipping = listingPrice + finalEffShipping;

  const totalFeesTaken = (priceWithShipping * TOTAL_FEE_PERCENTAGE) + TCG_FLAT_FEE;
  const netPayout      = priceWithShipping - totalFeesTaken;

  const profitDollars  = netPayout - investment;
  const finalProfitPct = investment > 0 ? profitDollars / investment : 0.0;
  const diffVsLow      = lowPriceWithShipping > 0 ? priceWithShipping - lowPriceWithShipping : 0.0;

  return {
    listingPrice,
    priceWithShipping,
    finalProfitPct,
    profitDollars,
    diffVsLow,
    tier,
    guardrailed,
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
 * Used by the sales-velocity analysis (which needs all rows, not just changed ones).
 */
export function listInStockRows(csvText) {
  const lines = String(csvText || "").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const headers = splitCsvRow(lines[0]).map(h => h.trim());
  const idx = name => headers.indexOf(name);
  const iId = idx("TCGplayer Id"), iPL = idx("Product Line"), iSet = idx("Set Name");
  const iName = idx("Product Name"), iNum = idx("Number"), iCond = idx("Condition");
  const iQty = idx("Total Quantity"), iMarket = idx("TCG Market Price");
  const iLow = idx("TCG Low Price With Shipping"), iOld = idx("TCG Marketplace Price");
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
 *
 * Returns:
 *   {
 *     processedCount, skippedCount, sealedSkippedCount, categoryFilteredCount,
 *     totalMarketValue, totalOldValue, totalAdjustedValue,
 *     changes: [{ sku, productLine, setName, name, number, condition, qty,
 *                 marketPrice, lowWithShip, oldPrice, newPrice, diff,
 *                 priceWithShipping, profitDollars, finalProfitPct, diffVsLow,
 *                 tier, sold30, daysUnsold, guardrailed }],
 *     repricedCsv: string,
 *   }
 */
export function runRepriceAnalysis(csvText, opts = {}) {
  const strategy            = opts.strategy || REPRICE_DEFAULTS.strategy;
  const costPct             = Number(opts.cost ?? REPRICE_DEFAULTS.cost);
  const targetProfitPct     = Number(opts.profit ?? REPRICE_DEFAULTS.profit);
  const outOfPocketShipping = Number(opts.shipping ?? REPRICE_DEFAULTS.shipping);
  const buyerShipping       = Number(opts.buyerShipping ?? REPRICE_DEFAULTS.buyerShipping);
  const minPrice            = Number(opts.minPrice ?? REPRICE_DEFAULTS.minPrice);
  const category            = String(opts.category ?? REPRICE_DEFAULTS.category).trim().toLowerCase();
  const maxRedRaw           = opts.maxReduction;
  const maxDollarReduction  = (maxRedRaw === "" || maxRedRaw == null || Number.isNaN(Number(maxRedRaw)))
    ? Infinity
    : Math.max(0, Number(maxRedRaw));
  const skipSealed          = opts.skipSealed ?? REPRICE_DEFAULTS.skipSealed;
  const maxDropPct          = Number(opts.maxDropPct ?? REPRICE_DEFAULTS.maxDropPct) || 0;
  const trackedThreshold    = Number(opts.trackedThreshold ?? REPRICE_DEFAULTS.trackedThreshold);
  const trackedShipping     = Number(opts.trackedShipping ?? REPRICE_DEFAULTS.trackedShipping);
  const hotCutoff           = Number(opts.hotCutoff ?? REPRICE_DEFAULTS.hotCutoff);
  const normalCutoff        = Number(opts.normalCutoff ?? REPRICE_DEFAULTS.normalCutoff);
  const deadProfit          = Number(opts.deadProfit ?? REPRICE_DEFAULTS.deadProfit);
  const sub50DiscountPct    = Number(opts.sub50DiscountPct ?? REPRICE_DEFAULTS.sub50DiscountPct);
  const bulkAgingDays       = Number(opts.bulkAgingDays ?? REPRICE_DEFAULTS.bulkAgingDays);
  const bulkAgingPct        = Number(opts.bulkAgingPct ?? REPRICE_DEFAULTS.bulkAgingPct);
  const velocityBySku       = opts.velocityBySku || null;
  const daysUnsoldBySku     = opts.daysUnsoldBySku || null;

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
  const iId     = idx("TCGplayer Id");
  const iPL     = idx("Product Line");
  const iSet    = idx("Set Name");
  const iName   = idx("Product Name");
  const iTitle  = idx("Title");
  const iNum    = idx("Number");
  const iCond   = idx("Condition");
  const iQty    = idx("Total Quantity");
  const iMarket = idx("TCG Market Price");
  const iLow    = idx("TCG Low Price With Shipping");
  const iOld    = idx("TCG Marketplace Price");

  const outLines = [outHeaders.map(escapeCsvCell).join(",")];

  let processedCount        = 0;
  let skippedCount          = 0;
  let sealedSkippedCount    = 0;
  let categoryFilteredCount = 0;
  let totalMarketValue      = 0;
  let totalOldValue         = 0;
  let totalAdjustedValue    = 0;
  const changes             = [];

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
      outLines.push(outHeaders.map(h => escapeCsvCell(rowMap.get(h) ?? "")).join(","));
      continue;
    }

    const skuId = parseInt((cols[iId] || "").trim(), 10) || 0;
    const marketStr = (cols[iMarket] || "").trim();
    const lowStr    = (cols[iLow] || "").trim();
    const oldStr    = (cols[iOld] || "").trim();

    if (marketStr) {
      const marketPrice = parseFloat(marketStr);
      if (!Number.isNaN(marketPrice) && marketPrice > 0) {
        const lowWithShip = lowStr ? (parseFloat(lowStr) || 0) : 0;
        const oldPrice    = oldStr ? (parseFloat(oldStr) || 0) : 0;
        const velEntry    = lookupSkuValue(velocityBySku, skuId);
        const sold30      = velEntry?.sold30 ?? null;
        const daysUnsold  = lookupSkuValue(daysUnsoldBySku, skuId) ?? null;

        const metrics = calculatePricingAndMetrics({
          marketPrice,
          lowPriceWithShipping: lowWithShip,
          oldPrice,
          sold30,
          daysUnsold,
          strategy,
          costPct,
          outOfPocketShipping,
          buyerShipping,
          targetProfitPct,
          minPrice,
          maxDollarReduction,
          maxDropPct,
          trackedThreshold,
          trackedShipping,
          hotCutoff,
          normalCutoff,
          deadProfit,
          sub50DiscountPct,
          bulkAgingDays,
          bulkAgingPct,
        });

        const newPriceRounded = Math.round(metrics.listingPrice * 100) / 100;
        const oldPriceRounded = Math.round(oldPrice * 100) / 100;

        const cardMarketValue   = marketPrice * qty;
        const cardOldValue      = oldPrice * qty;
        const cardAdjustedValue = metrics.listingPrice * qty;

        totalMarketValue   += cardMarketValue;
        totalOldValue      += cardOldValue;
        totalAdjustedValue += cardAdjustedValue;

        rowMap.set("TCG Marketplace Price",                     metrics.listingPrice.toFixed(4));
        rowMap.set("My Price With Shipping",                    metrics.priceWithShipping.toFixed(4));
        rowMap.set("Final Profit Percentage",                   `${(metrics.finalProfitPct * 100).toFixed(2)}%`);
        rowMap.set("Profit in Dollars",                         `$${metrics.profitDollars.toFixed(2)}`);
        rowMap.set("Difference vs TCG Low Price With Shipping", metrics.diffVsLow.toFixed(4));
        rowMap.set("Total Inventory Value (Market)",            `$${cardMarketValue.toFixed(2)}`);
        rowMap.set("Total Inventory Value (Adjusted)",          `$${cardAdjustedValue.toFixed(2)}`);
        rowMap.set("Velocity Tier",                             metrics.tier);

        if (skuId > 0 && Math.abs(newPriceRounded - oldPriceRounded) >= 0.01) {
          const name = (iName >= 0 ? (cols[iName] || "").trim() : "")
                    || (iTitle >= 0 ? (cols[iTitle] || "").trim() : "");
          changes.push({
            sku:               skuId,
            productLine,
            setName:           iSet  >= 0 ? (cols[iSet]  || "").trim() : "",
            name,
            number:            iNum  >= 0 ? (cols[iNum]  || "").trim() : "",
            condition,
            qty,
            marketPrice,
            lowWithShip,
            oldPrice:          oldPriceRounded,
            newPrice:          newPriceRounded,
            diff:              Math.round((newPriceRounded - oldPriceRounded) * 100) / 100,
            priceWithShipping: metrics.priceWithShipping,
            profitDollars:     metrics.profitDollars,
            finalProfitPct:    metrics.finalProfitPct,
            diffVsLow:         metrics.diffVsLow,
            tier:              metrics.tier,
            sold30,
            daysUnsold,
            guardrailed:       metrics.guardrailed,
          });
        }
        processedCount++;
      }
    }

    outLines.push(outHeaders.map(h => escapeCsvCell(rowMap.get(h) ?? "")).join(","));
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
