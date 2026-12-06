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
  cost:          0.55,
  profit:        0.40,
  shipping:      0.82,
  buyerShipping: 1.22,
  category:      "",
  minPrice:      0.15,
  maxReduction:  null, // null / "" = unlimited (Infinity)
};

/**
 * Exact JS port of `calculate_pricing_and_metrics()` from ~/repos/tcgplayer/reprice.py.
 */
export function calculatePricingAndMetrics({
  marketPrice,
  lowPriceWithShipping = 0,
  costPct              = REPRICE_DEFAULTS.cost,
  outOfPocketShipping  = REPRICE_DEFAULTS.shipping,
  buyerShipping        = REPRICE_DEFAULTS.buyerShipping,
  targetProfitPct      = REPRICE_DEFAULTS.profit,
  minPrice             = REPRICE_DEFAULTS.minPrice,
  maxDollarReduction   = Infinity,
}) {
  // Adjust out-of-pocket shipping dynamically if the card value is over $50
  const actualOutOfPocket = marketPrice > 50.00 ? 6.00 : outOfPocketShipping;

  // 1. True out-of-pocket investment
  const investment = (marketPrice * costPct) + actualOutOfPocket;

  // 2. Target calculations for required revenue
  const targetRevenueWithFlatFee = (investment * (1 + targetProfitPct)) + TCG_FLAT_FEE;
  const targetTotalOrderValue    = targetRevenueWithFlatFee / (1 - TOTAL_FEE_PERCENTAGE);

  // TCGplayer buyer shipping tier ($1.49 minimum under $5.00)
  const getEffectiveShipping = price =>
    price < 5.00 ? Math.max(buyerShipping, 1.49) : buyerShipping;

  // Back-calculate item price from required checkout total
  const getListingPriceFromTotal = totalVal => {
    const testPrice = totalVal - buyerShipping;
    if (testPrice >= 5.00) return testPrice;
    const effShipping = Math.max(buyerShipping, 1.49);
    return totalVal - effShipping;
  };

  // 3. Base listing price using dynamic shipping logic
  let listingPrice = getListingPriceFromTotal(targetTotalOrderValue);

  // 4. Rule: Never exceed market price
  listingPrice = Math.min(listingPrice, marketPrice);

  // 5. Override: Never leave a negative difference vs Lowest Competitor (with shipping)
  const currentEffShipping = getEffectiveShipping(listingPrice);
  const currentTotalPrice  = listingPrice + currentEffShipping;
  if (lowPriceWithShipping > 0 && currentTotalPrice < lowPriceWithShipping) {
    listingPrice = getListingPriceFromTotal(lowPriceWithShipping);
  }

  // 6. Enforce Max Dollar Reduction Floor
  if (Number.isFinite(maxDollarReduction)) {
    const reductionFloor = marketPrice - maxDollarReduction;
    listingPrice = Math.max(listingPrice, reductionFloor);
  }

  // 7. Enforce Minimum Price Floor
  listingPrice = Math.max(listingPrice, minPrice);

  // 8. Final realized metrics
  const finalEffShipping  = getEffectiveShipping(listingPrice);
  const priceWithShipping = listingPrice + finalEffShipping;

  const totalFeesTaken = (priceWithShipping * TOTAL_FEE_PERCENTAGE) + TCG_FLAT_FEE;
  const netPayout      = priceWithShipping - totalFeesTaken;

  const profitDollars  = netPayout - investment;
  const finalProfitPct = investment > 0 ? profitDollars / investment : 0.0;

  const diffVsLow = lowPriceWithShipping > 0 ? priceWithShipping - lowPriceWithShipping : 0.0;

  return {
    listingPrice,
    priceWithShipping,
    finalProfitPct,
    profitDollars,
    diffVsLow,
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
];

/**
 * Evaluates a live TCGplayer Pricing Export CSV using the configured reprice rules.
 *
 * Returns:
 *   {
 *     processedCount, skippedCount, categoryFilteredCount,
 *     totalMarketValue, totalOldValue, totalAdjustedValue,
 *     changes: [{ sku, productLine, setName, name, number, condition, qty,
 *                 marketPrice, lowWithShip, oldPrice, newPrice, diff,
 *                 priceWithShipping, profitDollars, finalProfitPct, diffVsLow }],
 *     repricedCsv: string,
 *   }
 */
export function runRepriceAnalysis(csvText, opts = {}) {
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

    const skuId = parseInt((cols[iId] || "").trim(), 10) || 0;
    const marketStr = (cols[iMarket] || "").trim();
    const lowStr    = (cols[iLow] || "").trim();
    const oldStr    = (cols[iOld] || "").trim();

    const rowMap = new Map();
    headers.forEach((h, i) => rowMap.set(h, cols[i] ?? ""));

    if (marketStr) {
      const marketPrice = parseFloat(marketStr);
      if (!Number.isNaN(marketPrice) && marketPrice > 0) {
        const lowWithShip = lowStr ? (parseFloat(lowStr) || 0) : 0;
        const oldPrice    = oldStr ? (parseFloat(oldStr) || 0) : 0;

        const metrics = calculatePricingAndMetrics({
          marketPrice,
          lowPriceWithShipping: lowWithShip,
          costPct,
          outOfPocketShipping,
          buyerShipping,
          targetProfitPct,
          minPrice,
          maxDollarReduction,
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

        if (skuId > 0 && Math.abs(newPriceRounded - oldPriceRounded) >= 0.01) {
          const name = (iName >= 0 ? (cols[iName] || "").trim() : "")
                    || (iTitle >= 0 ? (cols[iTitle] || "").trim() : "");
          changes.push({
            sku:               skuId,
            productLine,
            setName:           iSet  >= 0 ? (cols[iSet]  || "").trim() : "",
            name,
            number:            iNum  >= 0 ? (cols[iNum]  || "").trim() : "",
            condition:         iCond >= 0 ? (cols[iCond] || "").trim() : "",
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
    categoryFilteredCount,
    totalMarketValue,
    totalOldValue,
    totalAdjustedValue,
    changes,
    repricedCsv: outLines.join("\n") + "\n",
  };
}
