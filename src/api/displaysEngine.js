/**
 * displaysEngine.js — Pure domain logic for the Card Displays tool.
 *
 * Orders in-stock inventory from most expensive to least expensive per product
 * line, and partitions Magic: The Gathering inventory into sections by colour,
 * card type, or set depending on the chosen section mode.
 */
import {
  MTG_COLOR_BUCKETS, classifyMtgColor, lookupMtgMeta,
} from "./mtgMetaCache.js";

/**
 * Card-type buckets used when sectionMode === "type".
 * Priority order: Planeswalker > Artifact > Enchantment > Creature > Instant > Sorcery > Land > Other.
 * Artifact creatures go into Artifact; enchantment creatures go into Enchantment.
 */
export const MTG_TYPE_BUCKETS = [
  { key: "planeswalker", label: "Planeswalker", code: "PW" },
  { key: "artifact",     label: "Artifact",     code: "A"  },
  { key: "enchantment",  label: "Enchantment",  code: "E"  },
  { key: "creature",     label: "Creature",     code: "CR" },
  { key: "instant",      label: "Instant",      code: "I"  },
  { key: "sorcery",      label: "Sorcery",      code: "S"  },
  { key: "land",         label: "Land",         code: "L"  },
  { key: "other",        label: "Other",        code: "?"  },
];

/**
 * Classifies a card's typeLine into one of the MTG_TYPE_BUCKETS keys.
 * @param {string} typeLine  e.g. "Legendary Artifact Creature — Dragon"
 */
export function classifyMtgType(typeLine) {
  const t = String(typeLine || "").toLowerCase();
  if (t.includes("planeswalker")) return "planeswalker";
  if (t.includes("artifact"))     return "artifact";
  if (t.includes("enchantment"))  return "enchantment";
  if (t.includes("creature"))     return "creature";
  if (t.includes("instant"))      return "instant";
  if (t.includes("sorcery"))      return "sorcery";
  if (t.includes("land"))         return "land";
  return "other";
}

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
 * Builds an ordered list (most expensive → least expensive) for the selected
 * product line.  For Magic: The Gathering the list can be sectioned by:
 *   "color"    — Black / White / Blue / Green / Red / Multi-Color / Colorless (default)
 *   "identity" — by colour identity instead of card colour
 *   "type"     — Planeswalker / Artifact / Enchantment / Creature / Instant / Sorcery / Land / Other
 *   "set"      — one section per set, sorted by total section value
 *
 * @param {Array}  entries
 * @param {object} opts
 * @param {string} [opts.mtgColorMode="color"]   legacy alias; still accepted
 * @param {string} [opts.mtgSectionMode=null]    overrides mtgColorMode when set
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
    mtgColorMode    = "color",   // legacy – still works
    mtgSectionMode  = null,      // new: "color" | "identity" | "type" | "set"
    edhrecData      = null,      // Map<name, {rank, inclusion}> from edhrecApi; null = no filter
    edhrecStapleNames = null,    // legacy alias kept for compatibility
    filterToStaples = undefined, // explicit boolean; defaults to true when edhrecData is passed
  } = {}
) {
  // Legacy alias: edhrecStapleNames (old Set) is accepted alongside new edhrecData Map
  const _edhrecData = edhrecData ?? edhrecStapleNames ?? null;
  const _filterToStaples = filterToStaples ?? Boolean(_edhrecData);
  // Resolve the effective section mode; new param wins over legacy
  const sectionMode  = mtgSectionMode ?? mtgColorMode ?? "color";
  const isColorBased = sectionMode === "color" || sectionMode === "identity";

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

    // Look up MTG metadata early so we can include typeLine in the search hay.
    // For TCGplayer-only entries (tokens etc.) Scryfall typeLine is absent, but
    // meta.isLand is still set, so synthesise a minimal stand-in.
    const meta     = isMtg ? lookupMtgMeta(mtgMetaByKey, { cardName, tcgplayerId: e.tcgplayerId }) : null;
    const typeLine = meta?.typeLine || (meta?.isLand ? "Land" : "");

    // ── EDHREC staples filter ──────────────────────────────────────────────
    // Accepts either the new Map<name,{rank,inclusion}> or the old Set<name>.
    if (_filterToStaples && _edhrecData != null && _edhrecData.size > 0) {
      if (!_edhrecData.has(cardName.trim().toLowerCase())) continue;
    }

    // ── Text search ───────────────────────────────────────────────────────
    if (q) {
      // Prefix syntax: "type:dragon" searches only the type line;
      // plain text searches name + set + type line + number + SKU.
      let match;
      if (q.startsWith("type:")) {
        const typeQ = q.slice(5).trimStart();
        match = typeQ === "" || typeLine.toLowerCase().includes(typeQ);
      } else {
        const hay = `${cardName} ${setName} ${setCode} ${number} ${skuId} ${typeLine}`.toLowerCase();
        match = hay.includes(q);
      }
      if (!match) continue;
    }

    const colorBucket  = isMtg ? classifyMtgColor(meta, { mode: isColorBased ? sectionMode : "color" }) : "";
    const edhrecEntry  = (_edhrecData instanceof Map) ? (_edhrecData.get(cardName.trim().toLowerCase()) ?? null) : null;

    items.push({
      skuId,
      cardName,
      rawProductName:  e.rawProductName || cardName,
      productLine:     plName,
      setName,
      setCode,
      number,
      condition:       cond,
      foilType:        e.foilType || "Normal",
      qty,
      listedPrice,
      marketPrice,
      displayPrice,
      colorBucket,
      typeLine,
      img:             e.img || "",
      tcgplayerId:     e.tcgplayerId || 0,
      edhrecRank:      edhrecEntry?.rank      ?? null,
      edhrecInclusion: edhrecEntry?.inclusion ?? null,
    });
  }

  if (sortBy === "popularity" && (_edhrecData instanceof Map) && _edhrecData.size > 0) {
    // Sort by EDHREC rank ascending (rank 1 = most popular).
    // Items not in the staples list (rank null) fall to the end, broken by price.
    items.sort((a, b) => {
      const ar = a.edhrecRank ?? 999999;
      const br = b.edhrecRank ?? 999999;
      if (ar !== br) return ar - br;
      if (b.displayPrice !== a.displayPrice) return b.displayPrice - a.displayPrice;
      return a.cardName.localeCompare(b.cardName);
    });
  } else {
    items.sort((a, b) => {
      if (b.displayPrice !== a.displayPrice) return b.displayPrice - a.displayPrice;
      if (b.marketPrice !== a.marketPrice)   return b.marketPrice - a.marketPrice;
      const nameCmp = a.cardName.localeCompare(b.cardName);
      if (nameCmp !== 0) return nameCmp;
      return a.skuId - b.skuId;
    });
  }

  const totalQty   = items.reduce((s, it) => s + it.qty, 0);
  const totalValue = roundCents(items.reduce((s, it) => s + it.displayPrice * it.qty, 0));
  const topPrice   = items.length ? items[0].displayPrice : 0;

  if (!isMtg) {
    return {
      isMtg: false,
      sectionMode: null,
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

  // ── None mode — single flat list, no bucketing ────────────────────────────
  if (sectionMode === "none") {
    return {
      isMtg: true,
      sectionMode: "none",
      items,
      sections: [ makeSection("all", "All Cards", "", items) ],
      summary: { skuCount: items.length, totalQty, totalValue, topPrice, unclassifiedCount: 0 },
    };
  }

  // ── Type mode ──────────────────────────────────────────────────────────────
  if (sectionMode === "type") {
    const bucketItems = new Map(MTG_TYPE_BUCKETS.map(b => [b.key, []]));
    for (const it of items) {
      const tk = classifyMtgType(it.typeLine);
      (bucketItems.get(tk) ?? bucketItems.get("other")).push(it);
    }
    const sections = MTG_TYPE_BUCKETS
      .map(b => makeSection(b.key, b.label, b.code, bucketItems.get(b.key) || []))
      .filter(s => s.skuCount > 0);   // hide empty type buckets
    return {
      isMtg: true,
      sectionMode: "type",
      items,
      sections,
      summary: { skuCount: items.length, totalQty, totalValue, topPrice, unclassifiedCount: 0 },
    };
  }

  // ── Set mode ───────────────────────────────────────────────────────────────
  if (sectionMode === "set") {
    const setMap = new Map();
    for (const it of items) {
      const key = it.setName || "Unknown Set";
      if (!setMap.has(key)) setMap.set(key, []);
      setMap.get(key).push(it);
    }
    const sections = [...setMap.entries()]
      .map(([setLabel, list]) =>
        makeSection(`set:${setLabel}`, setLabel, list[0]?.setCode || "", list)
      )
      .sort((a, b) => b.totalValue - a.totalValue || a.label.localeCompare(b.label));
    return {
      isMtg: true,
      sectionMode: "set",
      items,
      sections,
      summary: { skuCount: items.length, totalQty, totalValue, topPrice, unclassifiedCount: 0 },
    };
  }

  // ── Colour mode (default) ──────────────────────────────────────────────────
  const bucketItems = new Map(MTG_COLOR_BUCKETS.map(b => [b.key, []]));
  const unclassifiedItems = [];

  for (const it of items) {
    if (bucketItems.has(it.colorBucket)) bucketItems.get(it.colorBucket).push(it);
    else unclassifiedItems.push(it);
  }

  const sections = MTG_COLOR_BUCKETS.map(b =>
    makeSection(b.key, b.label, b.code, bucketItems.get(b.key) || [])
  );

  if (unclassifiedItems.length > 0) {
    sections.push(makeSection("unclassified", "Unclassified", "?", unclassifiedItems));
  }

  return {
    isMtg: true,
    sectionMode: sectionMode === "identity" ? "identity" : "color",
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
  // Label the section column according to the mode used to build this result
  const sectionColLabel =
    result?.sectionMode === "type" ? "Type"
    : result?.sectionMode === "set"  ? "Set"
    : "Color";
  const headers = isMtg
    ? ["Rank", sectionColLabel, "Product Line", "Card Name", "Set", "Set Code", "Number", "Condition", "Printing", "Qty", "Listed Price", "Market Price", "SKU"]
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
