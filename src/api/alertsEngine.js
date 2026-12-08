/**
 * alertsEngine.js — Pure domain logic for Price-Spike, Buyout Risk,
 * MTG Banlist, and Custom Watchlist inventory alerts.
 */
import {
  normMtgNameKey, lookupMtgMeta, TRACKED_MTG_FORMATS,
} from "./mtgMetaCache.js";

export const ALERT_DEFAULTS = {
  minMarketPrice: 3.00,
  spikePct:       35,
  spikeDollars:   2.00,
  buyoutRatio:    1.50,
  skipSealed:     true,
  buyerShipping:  0.00,
};

function roundCents(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function escapeCsvCell(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

function getEffectiveLowListing(lowWithShip, buyerShipping, marketPrice = 0) {
  if (!(lowWithShip > 0)) return 0;
  const hi = lowWithShip - buyerShipping;
  const lo = Math.max(0, lowWithShip - Math.max(buyerShipping, 1.49));
  if (marketPrice > 0 && marketPrice < 5.00) {
    return lo < 4.995 ? lo : hi;
  }
  return hi >= 5.00 ? hi : lo;
}

function isSealedEntry(entry) {
  return String(entry?.condition || "").trim().toLowerCase() === "unopened";
}

/**
 * Builds a compact SKU-indexed price map for baseline tracking.
 */
export function buildBaselineSnapshot(entries, now = Date.now()) {
  const map = {};
  for (const e of entries || []) {
    const sku = Number(e?.skuId);
    const qty = Number(e?.qty) || 0;
    const marketPrice = Number(e?.marketPrice) || 0;
    if (!(sku > 0) || qty <= 0 || !(marketPrice > 0)) continue;
    map[String(sku)] = {
      marketPrice: roundCents(marketPrice),
      listedPrice: roundCents(Number(e?.price) || 0),
      ts:          now,
    };
  }
  return map;
}

/**
 * Maintains a rolling 24h comparison baseline snapshot:
 * - On first run, initializes both `baseline` and `latest` to current prices.
 * - When `baselineTs` is >= `rolloverMs` old, promotes `latest` -> `baseline`
 *   and updates `latest` to current prices.
 * - Otherwise preserves `baseline` and refreshes `latest`.
 */
export function updatePriceBaselineSnapshot(
  entries,
  existingSnap,
  { now = Date.now(), rolloverMs = 24 * 60 * 60 * 1000 } = {}
) {
  const current = buildBaselineSnapshot(entries, now);
  if (!existingSnap || !existingSnap.baseline || typeof existingSnap.baseline !== "object") {
    return {
      baseline:   current,
      baselineTs: now,
      latest:     current,
      latestTs:   now,
    };
  }

  const baselineTs = Number(existingSnap.baselineTs) || 0;
  if (baselineTs > 0 && (now - baselineTs) >= rolloverMs && existingSnap.latest) {
    return {
      baseline:   existingSnap.latest,
      baselineTs: Number(existingSnap.latestTs) || now,
      latest:     current,
      latestTs:   now,
    };
  }

  return {
    baseline:   existingSnap.baseline,
    baselineTs: baselineTs || now,
    latest:     current,
    latestTs:   now,
  };
}

const SEVERITY_RANK = { critical: 3, high: 2, medium: 1 };

/**
 * Evaluates in-stock inventory entries for:
 *  1. `underpriced`  — Market Price jumped above your Listed Price
 *  2. `buyout`       — TCG Low (net of shipping) spiked well above Market Price
 *  3. `market_spike` — Market Price jumped vs cached baseline snapshot
 */
export function analyzeInventorySpikes(
  entries,
  { baselineMap = null, dismissedMap = null, cfg = {} } = {}
) {
  const minMarketPrice = Number(cfg.minMarketPrice ?? ALERT_DEFAULTS.minMarketPrice);
  const spikePct       = Number(cfg.spikePct       ?? ALERT_DEFAULTS.spikePct);
  const spikeDollars   = Number(cfg.spikeDollars   ?? ALERT_DEFAULTS.spikeDollars);
  const buyoutRatio    = Number(cfg.buyoutRatio    ?? ALERT_DEFAULTS.buyoutRatio);
  const skipSealed     = cfg.skipSealed ?? ALERT_DEFAULTS.skipSealed;
  const buyerShipping  = Number(cfg.buyerShipping  ?? ALERT_DEFAULTS.buyerShipping);

  const alerts = [];
  let underpricedCount   = 0;
  let buyoutCount        = 0;
  let baselineSpikeCount = 0;

  for (const e of entries || []) {
    const qty = Number(e?.qty) || 0;
    if (qty <= 0) continue;
    if (skipSealed && isSealedEntry(e)) continue;

    const skuId       = Number(e?.skuId) || 0;
    const marketPrice = Number(e?.marketPrice) || 0;
    const listedPrice = Number(e?.price) || 0;
    const lowWithShip = Number(e?.lowWithShip) || 0;
    const lowListing  = getEffectiveLowListing(lowWithShip, buyerShipping, marketPrice);

    const signals = [];

    // 1. Underpriced vs Market
    const underpricedGap = (marketPrice > 0 && listedPrice > 0) ? (marketPrice - listedPrice) : 0;
    const underpricedPct = listedPrice > 0 ? (underpricedGap / listedPrice) * 100 : 0;
    const hasUnderpriced =
      marketPrice >= minMarketPrice &&
      listedPrice > 0 &&
      underpricedGap >= spikeDollars &&
      underpricedPct >= spikePct;
    if (hasUnderpriced) signals.push("underpriced");

    // 2. Buyout Risk (Low listing far exceeds Market)
    const buyoutGap = (lowListing > 0 && marketPrice > 0) ? (lowListing - marketPrice) : 0;
    const hasBuyout =
      marketPrice >= 2.00 &&
      lowListing > 0 &&
      lowListing >= marketPrice * buyoutRatio &&
      buyoutGap >= 3.00 &&
      listedPrice < lowListing * 0.90;
    if (hasBuyout) signals.push("buyout");

    // 3. Baseline Market Spike (Market jumped since last baseline snapshot)
    const baseEntry  = baselineMap?.[String(skuId)] || null;
    const prevMarket = Number(baseEntry?.marketPrice) || 0;
    const baselineGap = (prevMarket > 0 && marketPrice > 0) ? (marketPrice - prevMarket) : 0;
    const baselinePct = prevMarket > 0 ? (baselineGap / prevMarket) * 100 : 0;
    const hasBaselineSpike =
      prevMarket > 0 &&
      marketPrice >= minMarketPrice &&
      baselineGap >= spikeDollars &&
      baselinePct >= spikePct;
    if (hasBaselineSpike) signals.push("market_spike");

    if (!signals.length) continue;

    const suggestedPrice = roundCents(
      Math.max(marketPrice, hasBuyout ? lowListing : 0, listedPrice)
    );
    const exposureDollars = roundCents(
      Math.max(
        hasUnderpriced ? underpricedGap : 0,
        hasBuyout ? Math.max(0, lowListing - listedPrice) : 0,
        hasBaselineSpike ? baselineGap : 0
      ) * qty
    );

    const isCritical =
      (hasUnderpriced && (underpricedPct >= 100 || underpricedGap >= 15)) ||
      (hasBuyout && (lowListing >= marketPrice * 2 || (lowListing - listedPrice) >= 15)) ||
      (hasBaselineSpike && (baselinePct >= 100 || baselineGap >= 15));
    const isHigh =
      !isCritical && (
        (hasUnderpriced && hasBuyout) ||
        underpricedGap >= 5 ||
        baselineGap >= 5 ||
        buyoutGap >= 8
      );
    const severity = isCritical ? "critical" : isHigh ? "high" : "medium";

    const dismissedEntry = dismissedMap?.[String(skuId)] || null;
    const dismissed = Boolean(
      dismissedEntry &&
      marketPrice <= (Number(dismissedEntry.marketPrice) || 0) * 1.15
    );

    if (!dismissed) {
      if (hasUnderpriced) underpricedCount++;
      if (hasBuyout) buyoutCount++;
      if (hasBaselineSpike) baselineSpikeCount++;
    }

    alerts.push({
      skuId,
      cardName:       e.cardName || e.rawProductName || "",
      rawProductName: e.rawProductName || e.cardName || "",
      productLine:    e.productLine || "",
      setName:        e.setName || "",
      setCode:        e._setCode || e._tcgSetCode || "",
      number:         e.number || "",
      condition:      e.condition || "Near Mint",
      foilType:       e.foilType || "Normal",
      qty,
      listedPrice:    roundCents(listedPrice),
      marketPrice:    roundCents(marketPrice),
      lowWithShip:    roundCents(lowWithShip),
      lowListing:     roundCents(lowListing),
      prevMarket:     roundCents(prevMarket),
      underpricedPct: Math.round(underpricedPct),
      baselinePct:    Math.round(baselinePct),
      suggestedPrice,
      exposureDollars,
      signals,
      primarySignal:  signals[0],
      severity,
      dismissed,
      img:            e.img || "",
      tcgplayerId:    e.tcgplayerId || 0,
    });
  }

  alerts.sort((a, b) => {
    const sevDiff = (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0);
    if (sevDiff !== 0) return sevDiff;
    return b.exposureDollars - a.exposureDollars;
  });

  const activeAlerts = alerts.filter(a => !a.dismissed);
  const criticalCount = activeAlerts.filter(a => a.severity === "critical").length;
  const totalUpsideDollars = roundCents(
    activeAlerts.reduce((sum, a) => sum + Math.max(0, (a.suggestedPrice - a.listedPrice) * a.qty), 0)
  );

  return {
    alerts,
    activeAlerts,
    stats: {
      totalActive: activeAlerts.length,
      criticalCount,
      underpricedCount,
      buyoutCount,
      baselineSpikeCount,
      totalUpsideDollars,
    },
  };
}

/**
 * Matches in-stock inventory against:
 *  - Scryfall MTG format legalities (`banned` / `restricted`)
 *  - Recent Scryfall ban/unban transitions (`banlistChanges`)
 *  - Multi-game custom watchlist rules (`customWatchlist`)
 */
export function analyzeInventoryBanlist(
  entries,
  metaByKey,
  {
    banlistChanges  = [],
    customWatchlist = [],
    formatFilter    = "all",
    skipSealed      = true,
  } = {}
) {
  const fmtFilterLow = String(formatFilter || "all").toLowerCase();
  const changesByPid  = new Map();
  const changesByName = new Map();
  for (const ch of banlistChanges || []) {
    if (fmtFilterLow !== "all" && String(ch.format || "").toLowerCase() !== fmtFilterLow) continue;
    const cPid = Math.round(Number(ch.tcgplayerId));
    if (cPid > 0) {
      if (!changesByPid.has(cPid)) changesByPid.set(cPid, []);
      changesByPid.get(cPid).push(ch);
    }
    const key = normMtgNameKey(ch.cardName);
    if (key) {
      if (!changesByName.has(key)) changesByName.set(key, []);
      changesByName.get(key).push(ch);
    }
  }

  const watchlistByKey = new Map();
  for (const w of customWatchlist || []) {
    const key = normMtgNameKey(w.name);
    if (!key) continue;
    if (!watchlistByKey.has(key)) watchlistByKey.set(key, []);
    watchlistByKey.get(key).push(w);
  }

  const items = [];
  let recentChangeCount  = 0;
  let bannedInStockCount = 0;
  let watchlistHitCount  = 0;

  for (const e of entries || []) {
    const qty = Number(e?.qty) || 0;
    if (qty <= 0) continue;
    if (skipSealed && isSealedEntry(e)) continue;

    const cardName = e.cardName || e.rawProductName || "";
    const plLow = String(e.productLine || "").trim().toLowerCase();
    const isMtg = plLow.startsWith("magic");
    const nameKey = normMtgNameKey(cardName);
    const frontKey = nameKey.includes(" // ") ? nameKey.split(" // ")[0].trim() : nameKey;

    const bannedFormats = [];
    const restrictedFormats = [];
    if (isMtg) {
      const meta = lookupMtgMeta(metaByKey, e);
      if (meta?.legalities) {
        for (const fmt of TRACKED_MTG_FORMATS) {
          if (fmtFilterLow !== "all" && fmt !== fmtFilterLow) continue;
          const status = meta.legalities[fmt];
          if (status === "banned") bannedFormats.push(fmt);
          else if (status === "restricted") restrictedFormats.push(fmt);
        }
      }
    }

    const ePid = Math.round(Number(e.tcgplayerId));
    const recentChanges = isMtg
      ? (ePid > 0 && changesByPid.has(ePid)
          ? changesByPid.get(ePid)
          : (changesByName.get(nameKey) || changesByName.get(frontKey) || []))
      : [];

    const watchCandidates = watchlistByKey.get(nameKey) || watchlistByKey.get(frontKey) || [];
    const watchlistHits = watchCandidates.filter(w => {
      const wg = String(w.game || "all").trim().toLowerCase();
      return !wg || wg === "all" || plLow === wg || plLow.startsWith(wg);
    });

    if (!bannedFormats.length && !restrictedFormats.length && !recentChanges.length && !watchlistHits.length) {
      continue;
    }

    if (recentChanges.length) recentChangeCount++;
    if (bannedFormats.length || restrictedFormats.length) bannedInStockCount++;
    if (watchlistHits.length) watchlistHitCount++;

    items.push({
      skuId:             Number(e.skuId) || 0,
      cardName,
      displayName:       cardName,
      productLine:       e.productLine || "",
      setName:           e.setName || "",
      setCode:           e._setCode || e._tcgSetCode || "",
      number:            e.number || "",
      condition:         e.condition || "Near Mint",
      foilType:          e.foilType || "Normal",
      qty,
      listedPrice:       roundCents(Number(e.price) || 0),
      marketPrice:       roundCents(Number(e.marketPrice) || 0),
      totalValue:        roundCents((Number(e.marketPrice) || Number(e.price) || 0) * qty),
      bannedFormats,
      restrictedFormats,
      recentChanges,
      watchlistHits,
      hasRecentChange:   recentChanges.length > 0,
      hasWatchlistHit:   watchlistHits.length > 0,
      img:               e.img || "",
      tcgplayerId:       e.tcgplayerId || 0,
    });
  }

  items.sort((a, b) => {
    if (a.hasRecentChange !== b.hasRecentChange) return a.hasRecentChange ? -1 : 1;
    if (a.hasWatchlistHit !== b.hasWatchlistHit) return a.hasWatchlistHit ? -1 : 1;
    return b.totalValue - a.totalValue;
  });

  return {
    items,
    recentChangeCount,
    bannedInStockCount,
    watchlistHitCount,
  };
}

/**
 * Exports Price-Spike alerts as RFC 4180 CSV.
 */
export function buildAlertsCsv(alerts) {
  const headers = [
    "Severity", "Signals", "Product Line", "Card Name", "Set", "Set Code",
    "Number", "Condition", "Printing", "Qty", "Listed Price", "Market Price",
    "Low With Ship", "Suggested Price", "Exposure ($)", "SKU",
  ];
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const a of alerts || []) {
    lines.push([
      a.severity,
      (a.signals || []).join(" + "),
      a.productLine,
      a.cardName,
      a.setName,
      a.setCode,
      a.number,
      a.condition,
      a.foilType,
      a.qty,
      a.listedPrice.toFixed(2),
      a.marketPrice.toFixed(2),
      a.lowWithShip.toFixed(2),
      a.suggestedPrice.toFixed(2),
      a.exposureDollars.toFixed(2),
      a.skuId,
    ].map(escapeCsvCell).join(","));
  }
  return lines.join("\n") + "\n";
}
