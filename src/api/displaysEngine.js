/**
 * displaysEngine.js — Pure domain logic for the Card Displays tool.
 *
 * Orders in-stock inventory from most expensive to least expensive per product
 * line, and partitions Magic: The Gathering inventory into the 7 requested
 * color sections: Black, White, Blue, Green, Red, Multi-Color, and Colorless.
 */
import {
  MTG_COLOR_BUCKETS, classifyMtgColor, lookupMtgMeta,
} from "./mtgMetaCache.js";

function roundCents(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function escapeCsvCell(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

/**
 * Discovers active product lines in inventory, starting with the configured
 * product lines (MTG, PKM, ONE, RFT) in canonical order followed by any extra
 * product lines found in live CSV stock.
 */
export function discoverInventoryProductLines(entries, configuredProductLines = {}) {
  const counts = new Map();
  for (const e of entries || []) {
    if (!(Number(e?.qty) > 0)) continue;
    const plName = String(e.productLine || "").trim();
    if (!plName) continue;
    const low = plName.toLowerCase();
    const prev = counts.get(low) || { name: plName, count: 0, totalQty: 0 };
    prev.count++;
    prev.totalQty += Number(e.qty) || 0;
    counts.set(low, prev);
  }

  const out = [];
  const seenNames = new Set();

  for (const [idStr, cfg] of Object.entries(configuredProductLines || {})) {
    const plId = Number(idStr);
    const plName = String(cfg?.productLineName || "").trim();
    if (!plName) continue;
    const low = plName.toLowerCase();
    seenNames.add(low);
    const stat = counts.get(low);
    out.push({
      key:             String(plId),
      plId,
      label:           cfg.label || plName,
      productLineName: plName,
      count:           stat?.count || 0,
      totalQty:        stat?.totalQty || 0,
    });
  }

  const extras = [];
  for (const [low, stat] of counts.entries()) {
    if (seenNames.has(low)) continue;
    extras.push({
      key:             `name:${low}`,
      plId:            0,
      label:           stat.name,
      productLineName: stat.name,
      count:           stat.count,
      totalQty:        stat.totalQty,
    });
  }
  extras.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  return [...out, ...extras];
}

/**
 * Builds an ordered list (most expensive -> least expensive) for the selected
 * product line. When Magic: The Gathering is selected, splits items into
 * Black, White, Blue, Green, Red, Multi-Color, and Colorless sections.
 */
export function buildProductDisplayList(
  entries,
  {
    productLineId   = 0,
    productLineName = "",
    sortBy          = "listed",
    minPrice        = 0,
    excludeSealed   = true,
    searchQuery     = "",
    mtgMetaByKey    = null,
    mtgColorMode    = "color",
  } = {}
) {
  const targetPlLow = String(productLineName || "").trim().toLowerCase();
  const isMtg = Number(productLineId) === 1 || targetPlLow.startsWith("magic");
  const minP = Math.max(0, Number(minPrice) || 0);
  const q = String(searchQuery || "").trim().toLowerCase();

  const items = [];
  for (const e of entries || []) {
    const qty = Number(e?.qty) || 0;
    if (qty <= 0) continue;

    const plName = String(e.productLine || "").trim();
    const plLow = plName.toLowerCase();
    if (targetPlLow) {
      if (plLow !== targetPlLow) continue;
    } else if (isMtg && !plLow.startsWith("magic")) {
      continue;
    }

    const cond = String(e.condition || "Near Mint").trim();
    if (excludeSealed && cond.toLowerCase() === "unopened") continue;

    const listedPrice = roundCents(Number(e.price) || 0);
    const marketPrice = roundCents(Number(e.marketPrice) || 0);
    const displayPrice = sortBy === "market"
      ? (marketPrice > 0 ? marketPrice : listedPrice)
      : (listedPrice > 0 ? listedPrice : marketPrice);

    if (displayPrice < minP) continue;

    const cardName = e.cardName || e.rawProductName || "";
    const setName  = e.setName || "";
    const setCode  = e._setCode || e._tcgSetCode || "";
    const number   = e.number || "";
    const skuId    = Number(e.skuId) || 0;

    if (q) {
      const hay = `${cardName} ${setName} ${setCode} ${number} ${skuId}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const meta = isMtg ? lookupMtgMeta(mtgMetaByKey, { cardName, tcgplayerId: e.tcgplayerId }) : null;
    const colorBucket = isMtg ? classifyMtgColor(meta, { mode: mtgColorMode }) : "";

    items.push({
      skuId,
      cardName,
      rawProductName: e.rawProductName || cardName,
      productLine:    plName,
      setName,
      setCode,
      number,
      condition:      cond,
      foilType:       e.foilType || "Normal",
      qty,
      listedPrice,
      marketPrice,
      displayPrice,
      colorBucket,
      typeLine:       meta?.typeLine || "",
      img:            e.img || "",
      tcgplayerId:    e.tcgplayerId || 0,
    });
  }

  items.sort((a, b) => {
    if (b.displayPrice !== a.displayPrice) return b.displayPrice - a.displayPrice;
    if (b.marketPrice !== a.marketPrice)   return b.marketPrice - a.marketPrice;
    const nameCmp = a.cardName.localeCompare(b.cardName);
    if (nameCmp !== 0) return nameCmp;
    return a.skuId - b.skuId;
  });

  const totalQty   = items.reduce((s, it) => s + it.qty, 0);
  const totalValue = roundCents(items.reduce((s, it) => s + it.displayPrice * it.qty, 0));
  const topPrice   = items.length ? items[0].displayPrice : 0;

  if (!isMtg) {
    return {
      isMtg: false,
      items,
      sections: [],
      summary: {
        skuCount:          items.length,
        totalQty,
        totalValue,
        topPrice,
        unclassifiedCount: 0,
      },
    };
  }

  const bucketItems = new Map(MTG_COLOR_BUCKETS.map(b => [b.key, []]));
  const unclassifiedItems = [];

  for (const it of items) {
    if (bucketItems.has(it.colorBucket)) bucketItems.get(it.colorBucket).push(it);
    else unclassifiedItems.push(it);
  }

  const makeSection = (key, label, code, list) => ({
    key,
    label,
    code,
    items:      list,
    skuCount:   list.length,
    totalQty:   list.reduce((s, it) => s + it.qty, 0),
    totalValue: roundCents(list.reduce((s, it) => s + it.displayPrice * it.qty, 0)),
    topPrice:   list.length ? list[0].displayPrice : 0,
  });

  const sections = MTG_COLOR_BUCKETS.map(b =>
    makeSection(b.key, b.label, b.code, bucketItems.get(b.key) || [])
  );

  if (unclassifiedItems.length > 0) {
    sections.push(makeSection("unclassified", "Unclassified", "?", unclassifiedItems));
  }

  return {
    isMtg: true,
    items,
    sections,
    summary: {
      skuCount:          items.length,
      totalQty,
      totalValue,
      topPrice,
      unclassifiedCount: unclassifiedItems.length,
    },
  };
}

/**
 * Exports the active Card Display list as RFC 4180 CSV (respecting `colorFilter` for MTG).
 */
export function buildDisplayCsv(result, { colorFilter = "all" } = {}) {
  const isMtg = Boolean(result?.isMtg);
  const headers = isMtg
    ? ["Rank", "Color", "Product Line", "Card Name", "Set", "Set Code", "Number", "Condition", "Printing", "Qty", "Listed Price", "Market Price", "SKU"]
    : ["Rank", "Product Line", "Card Name", "Set", "Set Code", "Number", "Condition", "Printing", "Qty", "Listed Price", "Market Price", "SKU"];

  const lines = [headers.map(escapeCsvCell).join(",")];

  if (isMtg) {
    const sections = (result.sections || []).filter(
      sec => colorFilter === "all" || sec.key === colorFilter
    );
    for (const sec of sections) {
      sec.items.forEach((it, idx) => {
        lines.push([
          idx + 1,
          sec.label,
          it.productLine,
          it.cardName,
          it.setName,
          it.setCode,
          it.number,
          it.condition,
          it.foilType,
          it.qty,
          it.listedPrice.toFixed(2),
          it.marketPrice.toFixed(2),
          it.skuId,
        ].map(escapeCsvCell).join(","));
      });
    }
  } else {
    (result?.items || []).forEach((it, idx) => {
      lines.push([
        idx + 1,
        it.productLine,
        it.cardName,
        it.setName,
        it.setCode,
        it.number,
        it.condition,
        it.foilType,
        it.qty,
        it.listedPrice.toFixed(2),
        it.marketPrice.toFixed(2),
        it.skuId,
      ].map(escapeCsvCell).join(","));
    });
  }

  return lines.join("\n") + "\n";
}
