import { qlFetch, storeFetch, MP_SEARCH_BASE } from "./httpHelpers.js";

/* ═══════════════════════════════════════════════════════════════════
   TCGplayer set-slug cache
   ═══════════════════════════════════════════════════════════════════
   Every mp-search response carries the actual URL slug for every set
   in its aggregations (and also as `setUrlName` on each product).
   We cache the mapping here so callers never have to guess the slug
   from the Scryfall display name.
*/

/** displayName → urlSlug, e.g. "Universes Beyond: Warhammer 40,000" → "universes-beyond-warhammer-40000" */
const _mpSetSlugCache = new Map();

/** Seed the cache from an mp-search response's aggregations array. */
function _cacheFromAggregations(data) {
  for (const entry of data?.results?.[0]?.aggregations?.setName ?? []) {
    if (entry.value && entry.urlValue && !_mpSetSlugCache.has(entry.value)) {
      _mpSetSlugCache.set(entry.value, entry.urlValue);
    }
  }
}

/**
 * Look up a TCGplayer URL slug by the set's display name.
 * Returns undefined if the set has not yet been seen in any response.
 */
export function getMpSetSlug(displayName) {
  return _mpSetSlugCache.get(displayName);
}

/**
 * Ensure the slug cache is populated by making a lightweight size=0 aggregation
 * call against the Magic product line.  This is a no-op if already populated.
 * Call once before the first set-browse search.
 */
export async function fetchMpSetSlugs() {
  if (_mpSetSlugCache.size > 0) return;
  try {
    const r = await fetch(
      `${MP_SEARCH_BASE}/v1/search/request?q=&isList=false&mpfev=5800`,
      {
        method:      "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({
          algorithm: "sales_dismax",
          from: 0, size: 0,
          filters: { term: { productLineName: ["magic"] }, range: {}, match: {} },
          listingSearch: {
            context: { cart: {} },
            filters: {
              term:    { sellerStatus: "Live", channelId: 0 },
              range:   { quantity: { gte: 1 } },
              exclude: { channelExclusion: 0 },
            },
          },
          context: { cart: {}, shippingCountry: "US" },
          settings: { useFuzzySearch: true, didYouMean: {} },
          sort: {},
        }),
      },
    );
    if (r.ok) _cacheFromAggregations(await r.json());
  } catch { /* cache stays empty; callers fall back to derivation */ }
}

/* ═══════════════════════════════════════════════════════════════════
   SCAN & IDENTIFY  (ql-api.tcgplayer.com)
   ═══════════════════════════════════════════════════════════════════ */

/**
 * Returns the available TCG product lines.
 * [ {id, name, label}, … ]
 * MTG = id 1, YGO = 2, PKM = 3, ONE = 4, LOR = 5
 */
export async function getProductLines() {
  return qlFetch("/catalog/product-lines");
}

/**
 * Returns the option types and their allowed values for a product line.
 * GET /catalog/product-line-variants/{productLineId}
 * Returns: { options: [{id, title, values: [{id, description, rank}]}] }
 *
 * Example for MTG (productLineId=1):
 *   Condition (optionId 1):  Near Mint=1, LP=2, MP=3, HP=4, Damaged=5
 *   Language  (optionId 4):  English=16
 *   Printing  (optionId 7):  Normal=19, Foil=20, Nontraditional Foil=60
 */
export async function getProductLineVariants(productLineId) {
  return qlFetch(`/catalog/product-line-variants/${productLineId}`);
}

/**
 * Returns all condition/printing SKUs for a TCGplayer product.
 * GET /catalog/products/{productId}/skus
 * Returns: { results: [{ skuId, productId, conditionId, printingId, languageId }, …] }
 *
 * conditionId uses the same optionValueIds as product-line-variants (MTG):
 *   Near Mint=1, LP=2, MP=3, HP=4, Damaged=5
 * printingId uses the same optionValueIds as product-line-variants (MTG):
 *   Normal=19, Foil=20, Nontraditional Foil=60
 */
export async function getProductSkus(productId) {
  return qlFetch(`/catalog/products/${productId}/skus`);
}

/**
 * Searches the seller's own inventory via the Pricing Manager backend.
 * Used for manual card lookup in non-MTG product lines (e.g. ONE = id 4).
 *
 * POST store.tcgplayer.com/admin/pricing/productsearch
 *   model[ProductName]     = cardName
 *   model[SetName]         = setCode   (set abbreviation or name)
 *   model[CardNumber]      = cardNum
 *   model[ProductLineName] = productLineName  ("One Piece Card Game", etc.)
 *   type                   = "Pricing"
 *
 * Returns a normalised array of card result objects compatible with the
 * shape returned by searchScryfall() in pos.js.
 */

/**
 * Fetches NM English market prices for up to 100 TCGplayer product IDs at once.
 * Returns a Map<productId, marketPrice>.
 *
 * Strategy:
 *   1. GET /v2/product/{id}/details to find the NM English SKU ID.
 *   2. POST /v1/pricepoints/marketprice/skus/search with those SKU IDs to get the
 *      real market price — this is the same value shown on the product page.
 *
 * The details endpoint's own marketPrice field is a weighted average that can
 * differ from the SKU-level price shown on the listing page.
 */
/**
 * Fetches NM English market prices AND available printing variants for product IDs.
 * Returns a Map<productId, { marketPrice, variants: string[] }>.
 *
 * Strategy:
 *   1. GET /v2/product/{id}/details → find NM English SKU IDs + available variants.
 *   2. POST /v1/pricepoints/marketprice/skus/search with NM SKU IDs → real market price.
 */
export async function tcgMarketPriceLookup(productIds) {
  const result = new Map();   // productId → { marketPrice, variants }
  if (!productIds?.length) return result;

  const skuToProduct = new Map();   // nmSkuId → productId
  const productVariants = new Map(); // productId → Set<variant string>
  const chunks = [];
  for (let i = 0; i < productIds.length; i += 20) chunks.push(productIds.slice(i, i + 20));

  await Promise.all(chunks.map(async chunk => {
    await Promise.all(chunk.map(async id => {
      try {
        // mp-search-api is a public endpoint — no auth cookies needed.
        // Sending credentials here causes 500 for products flagged "duplicate:true"
        // because the authenticated code path tries to resolve the canonical entry
        // and throws internally.  The mpgateway price-lookup (below) still needs auth.
        const r = await fetch(
          `https://mp-search-api.tcgplayer.com/v2/product/${id}/details?mpfev=5762`,
          { headers: { Accept: "application/json" } }
        );
        if (!r.ok) return;
        const d = await r.json();
        const skus = d.skus || [];
        // Collect all unique English variant names (e.g. "Normal", "Foil", "Etched")
        const variants = [...new Set(
          skus.filter(s => s.language === "English").map(s => s.variant).filter(Boolean)
        )];
        productVariants.set(Number(id), variants);
        // Build a condition+variant → skuId map for English SKUs
        const skuMap = {};
        for (const s of skus.filter(s => s.language === "English" && s.sku)) {
          skuMap[`${s.condition}|${s.variant}`] = Number(s.sku);
        }
        productVariants.set(Number(id), { variants, skuMap });
        // Pick the NM English Normal SKU for price lookup
        const nmEn = skus.find(s => s.condition === "Near Mint" && s.language === "English" && s.variant === "Normal")
                  ?? skus.find(s => s.condition === "Near Mint" && s.language === "English");
        if (nmEn?.sku) skuToProduct.set(Number(nmEn.sku), Number(id));
      } catch { /* ignore */ }
    }));
  }));

  // Fetch market prices for the NM SKUs
  const skuPrices = skuToProduct.size ? await tcgSkuMarketPrices([...skuToProduct.keys()]) : new Map();

  // Assemble results
  for (const id of productIds) {
    const pid = Number(id);
    const { variants = [], skuMap = {} } = productVariants.get(pid) ?? {};
    let marketPrice = null;
    for (const [skuId, pid2] of skuToProduct) {
      if (pid2 === pid) { marketPrice = skuPrices.get(skuId) ?? null; break; }
    }
    result.set(pid, { marketPrice, variants, skuMap });
  }

  return result;
}

/**
 * Fetches per-SKU market prices from TCGplayer.
 * skuIds: array of numeric SKU IDs.
 * Returns a Map<skuId, marketPrice>.
 */
export async function tcgSkuMarketPrices(skuIds) {
  const prices = new Map();
  if (!skuIds?.length) return prices;
  try {
    const r = await fetch(
      "https://mpgateway.tcgplayer.com/v1/pricepoints/marketprice/skus/search?mpfev=5762",
      {
        method:      "POST",
        credentials: "include",
        headers:     { "Content-Type": "application/json", Accept: "application/json" },
        body:        JSON.stringify({ skuIds }),
      }
    );
    if (!r.ok) return prices;
    const data = await r.json();
    for (const item of Array.isArray(data) ? data : []) {
      if (item.skuId != null && item.marketPrice != null)
        prices.set(Number(item.skuId), item.marketPrice);
    }
  } catch { /* ignore */ }
  return prices;
}

/**
 * Searches the TCGplayer catalog via the seller portal's catalog search endpoint.
 * Used for manual card lookup in non-MTG product lines (e.g. ONE = categoryId 68).
 *
 * POST /admin/product/searchcatalog
 *   { SearchOptions: { SearchValue, CategoryId, OnlyMyInventory, ... } }
 *
 * SearchValue matches product names (not card-number facets).
 * ONE product names include the bare number in parens: "Shiki (047)",
 * so searching "047" works; the full "OP17-047" does not.
 */
export async function searchSellerInventory(cardName, cardNum = "",
                                            categoryId = 68, limit = 25,
                                            includeNumInQuery = false,
                                            searchValueOverride = "",
                                            searchOptions = {},
                                            fetchPrices = true) {
  // Normalise the card number for the catalog search query:
  //   • "OP17-047" (One Piece dash format) → "047" (part after last dash)
  //   • "077/298"  (Riftbound / Pokémon slash notation) → "077" (part before the slash)
  // The full rawNum is kept for filtering after results come back.
  const rawNum  = cardNum.trim();
  const bareNum = rawNum.includes("-")
    ? rawNum.split("-").slice(1).join("-")   // OP17-047 → 047
    : rawNum.includes("/")
      ? rawNum.split("/")[0]                 // 077/298  → 077
      : rawNum;

  // SearchValue = number token + card name, space-separated, both optional.
  //
  // For dash-format numbers (e.g. "OP15-092") we include the full raw number
  // because TCGplayer product names embed it as a suffix ("Luffy - OP15-092").
  //
  // For slash-format numbers (e.g. "077/298") we also include the full raw number.
  // TCGplayer product names for games like Riftbound embed the complete notation
  // in the product name ("Jinx (077/298)") — sending just "77" (the stripped base)
  // does not match those products.  Sending "077/298" verbatim scopes the query
  // precisely and the client-side filter confirms the match against the Number field.
  //
  // For plain numeric numbers, strip leading zeros before using as the search
  // token so "005" and "5" both produce SearchValue "5 Forest" rather than
  // "005 Forest".  TCGplayer's full-text search treats them as different strings
  // and "005 Forest" can match a different set's product ("Forest (0005)").
  //
  // IMPORTANT: When a card name is also provided, do NOT include a plain numeric
  // token in the search string.  TCGplayer's catalog endpoint does full-text
  // search on product names; a card named "Syndicate Enforcer" has no "80" in
  // its name, so "80 Syndicate Enforcer" returns zero results.  Number-based
  // filtering is done client-side after results come back, so including the
  // number here with a name is actively harmful.  Dash-format and slash-format
  // numbers remain because they ARE embedded in product names.
  const stripLeadingZeros = s => s.replace(/^0+(\d)/, "$1");
  const numToken    = stripLeadingZeros(bareNum);
  // Decide what to put in TCGplayer's SearchValue for the number part:
  //   • Dash-format (e.g. "OP17-047"): full rawNum — embedded as a suffix in product names.
  //   • Slash-format, no name (e.g. "077/298"): full rawNum — pos.js fires a parallel
  //     stripped query ("77/298") separately; here we only handle the with-leading-zero form.
  //     When a name IS also present, the number is omitted and filtered client-side, the same
  //     as for plain integers — prepending "077/298" to a card name rarely helps TCGplayer FTS.
  //   • includeNumInQuery=true: rawNum verbatim — preserves leading zeros for MTG
  //     basic-land products whose name embeds the collector number ("Plains (0251)").
  //   • Name provided, no override: omit the number.  Number filtered client-side.
  //   • No name: numToken (leading zeros stripped for plain integers).
  const numForSearch = rawNum.includes("-")                        ? rawNum  // "OP17-047" verbatim
                     : rawNum.includes("/") && !cardName.trim()   ? rawNum  // "077/298" no-name: full notation
                     : includeNumInQuery                           ? rawNum  // preserve zero-padding
                     : cardName.trim()                            ? ""      // name-only; filter client-side
                     :                                               numToken;
  // NOTE: includeNumInQuery=true preserves the raw number including any leading zeros.
  // TCGplayer currently uses 4-digit zero-padding in MTG product names ("Island (0046)").
  // If TCGplayer changes padding width, the callers that set includeNumInQuery=true
  // (and ensurePadded in pos.js) would need to be updated accordingly.
  // searchValueOverride lets callers bypass the computed SearchValue entirely —
  // used for Case E (token set browse) where the product names are compound
  // ("Ape // Officer (0008) Double-Sided Token") and a plain substring filter
  // on cardName would reject valid results.
  const searchValue = searchValueOverride || [numForSearch, cardName.trim()].filter(Boolean).join(" ");

  const data = await storeFetch("/admin/product/searchcatalog", {
    method:  "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({
      SearchOptions: {
        SearchValue:     searchValue,
        OnlyMyInventory: false,
        ListingType:     "AllListings",
        SortColumn:      "GameName",
        SortDirection:   "ASC",
        PageIndex:       1,
        ItemsPerPage:    String(limit),
        CategoryId:      String(categoryId),
        SetNameId:       searchOptions.SetNameId  ?? "0",
        Rarity:          searchOptions.Rarity     ?? "0",
        IsSealed:        searchOptions.IsSealed   ?? "",
      }
    })
  });

  // Use Array.isArray guards so a null Products value ("Products": null) is
  // treated as an empty array rather than falling through the ?? chain into an
  // unrelated key.  The warning is reserved for truly unexpected shapes where
  // none of the expected array keys ('products', 'Products', 'results') exist
  // at all — it should NOT fire for ordinary empty-result pages.
  const rawProds = data?.products ?? data?.Products ?? data?.results;
  let products = Array.isArray(rawProds) ? rawProds
               : Array.isArray(data)     ? data
               : [];
  if (!products.length && data != null && typeof data === "object" && !Array.isArray(data)) {
    const hasExpectedKey = "products" in data || "Products" in data || "results" in data;
    if (!hasExpectedKey) {
      console.warn(
        "[searchSellerInventory] Unexpected response shape — no products array found.",
        "Keys present:", Object.keys(data)
      );
    }
  }

  // Filter to the supplied card number when present.
  // We accept three forms so that Pokémon "71/99" queries work regardless of
  // whether TCGplayer stores the number as "71/99" or bare "71":
  //   1. exact match of rawNum  ("71/99" == "71/99", or "OP17-047" == "OP17-047")
  //   2. exact match of bareNum ("71" matches a product whose Number is "71")
  //   3. the product's own base (before "/") matches bareNum ("71/99" matches query "71")
  if (rawNum) {
    const rawUpper  = rawNum.toUpperCase();
    const bareUpper = bareNum.toUpperCase();
    // Strip leading zeros for comparison so "284" matches "0284" and vice-versa.
    // TCGplayer product names embed zero-padded numbers ("Island (0284)") but the
    // Number field on the returned product may be non-padded ("284") or vice-versa.
    const normN = s => s.replace(/^0+/, "") || "0";
    // When the query already contains a "/" (e.g. "134/182"), the user is specifying
    // the full set-size notation and wants only that exact number.  Skip the
    // base-only match that would otherwise also return "134/165", "134/191", etc.
    const queryHasSlash = rawNum.includes("/");
    products = products.filter(p => {
      const pNum  = (p.Number || p.number || "").toUpperCase();
      const pBase = pNum.includes("/") ? pNum.split("/")[0] : pNum;
      return pNum === rawUpper
          || normN(pNum)  === normN(rawUpper)
          || normN(pNum)  === normN(bareUpper)
          || (!queryHasSlash && normN(pBase) === normN(bareUpper));
    });
  }

  // Filter to the supplied card name when present, using substring matching so that
  // partial names work (e.g. "syndicate" matches "Syndicate Enforcer").
  // TCGplayer's server-side full-text search handles most name matching, but client-side
  // substring filtering ensures:
  //   • partial names (prefixes, mid-word fragments) always narrow results correctly;
  //   • no false positives slip through when TCGplayer's search is too broad.
  // The check runs against the raw ProductName before it is stripped of number suffixes.
  if (cardName.trim()) {
    const nameQ = cardName.trim().toLowerCase();
    products = products.filter(p =>
      (p.ProductName || p.productName || "").toLowerCase().includes(nameQ)
    );
  }

  const sliced = products.slice(0, limit);

  // Map products to result objects (market price initially from catalog response).
  const toResult = (p, marketPrice) => {
    const fullNum = p.Number || p.number || "";
    const dash    = fullNum.lastIndexOf("-");
    const setAbbr = dash > 0
      ? fullNum.slice(0, dash).toUpperCase()
      : (p.SetName || "").slice(0, 4).toUpperCase();
    let productName = p.ProductName || "Unknown";
    if (fullNum && productName.endsWith(` - ${fullNum}`)) {
      productName = productName.slice(0, productName.length - fullNum.length - 3).trim();
    }
    return {
      name:        productName,
      set:         setAbbr,
      setName:     p.SetName      || "",
      num:         fullNum,
      tcgplayerId: p.ProductId    || null,
      baseSku:     0,
      marketPrice,
      img:         p.Image200 || p.Image75 || p.Image400 ||
                   `https://placehold.co/96x134/1c212e/94a3b8?text=${encodeURIComponent(setAbbr || "PKM")}`,
      variantTags: tcgplayerVariantTags(productName),
    };
  };

  // Initial pass with catalog prices (usually 0 for unlisted cards).
  const results = sliced.map(p => toResult(p, +(p.Price || p.MarketPrice || 0)));

  // For any products where the catalog returned no price, fetch real market prices
  // and available variants from the marketplace details + pricepoints APIs.
  const missingIds = results
    .filter(r => !r.marketPrice && r.tcgplayerId)
    .map(r => r.tcgplayerId);

  if (fetchPrices && missingIds.length) {
    const lookup = await tcgMarketPriceLookup(missingIds);
    for (const r of results) {
      if (r.tcgplayerId) {
        const info = lookup.get(Number(r.tcgplayerId));
        if (info) {
          if (!r.marketPrice && info.marketPrice != null) r.marketPrice = info.marketPrice;
          if (info.variants?.length) r.availableVariants = info.variants;
          if (info.skuMap && Object.keys(info.skuMap).length) r.skuMap = info.skuMap;
        }
      }
    }
  }

  return results;
}

/**
 * Extract variant tags from a TCGplayer product name.
 * Names encode variants as parenthesised suffixes, e.g.:
 *   "Sauron, the Dark Lord (Borderless) (Surge Foil)"
 *   "Relic of Sauron (Extended Art)"
 *   "Forest (Showcase Scrolls)"
 */
// Foreign-language printing names used by TCGplayer in product names.
const _LANG_PARENS = new Set([
  "french", "german", "italian", "spanish", "portuguese",
  "japanese", "korean", "russian", "thai",
  "chinese simplified", "chinese traditional",
  // Fictional-language variants that appear in Star Trek / Universes Beyond sets.
  "klingon",
]);

export function tcgplayerVariantTags(productName) {
  const tags = [];
  // Extract all (...) groups
  const parens = [...productName.matchAll(/\(([^)]+)\)/g)].map(m => m[1].trim());
  for (const p of parens) {
    const pl = p.toLowerCase();
    // ── Cross-game foil / treatment types ────────────────────────────────────
    if (pl.includes("surge foil"))          tags.push("Surge Foil");
    else if (pl.includes("rainbow foil"))   tags.push("Rainbow Foil");
    else if (pl.includes("halo foil"))      tags.push("Halo Foil");
    else if (pl.includes("galaxy foil"))    tags.push("Galaxy Foil");
    else if (pl.includes("oil slick"))      tags.push("Oil Slick");
    else if (pl.includes("etched"))         tags.push("Etched Foil");
    // ── Pokémon-specific printing types ──────────────────────────────────────
    // "Cosmos Holo" is a TCGplayer printing name used for some Pokémon reprint
    // sets (McDonald's promos, etc.).  Must come before the generic holo checks.
    else if (pl.includes("cosmos holo"))    tags.push("Cosmos Holo");
    else if (pl.includes("reverse holo"))   tags.push("Reverse Holofoil");
    else if (pl.includes("holofoil"))       tags.push("Holofoil");
    else if (pl.includes("holo"))           tags.push("Holofoil");
    // 1st Edition and Shadowless are Base Set / early-era printing distinctions.
    else if (pl.includes("1st edition"))    tags.push("1st Edition");
    else if (pl.includes("shadowless"))     tags.push("Shadowless");
    // Alpha / Beta are Base Set print-run variants.
    else if (pl === "alpha")                tags.push("Alpha");
    else if (pl === "beta")                 tags.push("Beta");
    // ── MTG / shared treatment types ─────────────────────────────────────────
    else if (pl.includes("foil"))           tags.push("Foil");
    else if (pl.includes("full art"))       tags.push("Full Art");
    else if (pl.includes("extended art"))   tags.push("Extended Art");
    else if (pl.includes("retro frame"))    tags.push("Retro Frame");
    else if (pl.includes("schematic"))      tags.push("Schematic");
    else if (pl.includes("art series"))     tags.push("Art Series");
    else if (pl.includes("showcase"))       tags.push("Showcase");
    else if (pl.includes("borderless"))     tags.push("Borderless");
    else if (pl.includes("alternate art"))  tags.push("Alternate Art");
    else if (pl.includes("white border"))   tags.push("White Border");
    else if (pl.includes("serial"))         tags.push("Serialized");
    // Non-visual / product-info parens — skip silently.
    else if (pl.includes("thick stock") || pl.includes("display commander")) { /* skip */ }
    else if (/^set of \d+$/i.test(p))                                         { /* bundle quantity — skip */ }
    else if (pl.includes("gold-stamped"))   tags.push("Gold-Stamped");
    else if (pl === "signed")               tags.push("Signed");
    else if (pl.includes("prerelease"))     tags.push("Prerelease");
    else if (pl.includes("promo"))          tags.push("Promo");
    // Bundle-exclusive promos: "(LTR Bundle)", "(MOM Bundle)", "(Bundle)", etc.
    else if (pl.includes("bundle"))         tags.push("Bundle Promo");
    // Collector's Edition (CE) and International Edition (IE) — gold-bordered 1993 sets.
    else if (pl === "ce")                   tags.push("Collector's Edition");
    else if (pl === "ie")                   tags.push("International Edition");
    // Sideboard card in a World Championship / tournament deck product.
    else if (pl === "sb")                   tags.push("Sideboard");
    // Foreign-language printings: push the language name as-is (e.g. "French").
    else if (_LANG_PARENS.has(pl))          tags.push(p);
    // Short all-uppercase tokens in World Championship deck names are set-code
    // provenance tags (e.g. "NMS" = Nemesis, "UDS" = Urza's Destiny).
    // Push as-is — they're informational and not worth a warning.
    else if (/^[A-Z]{2,5}$/.test(p))       tags.push(p);
    // ignore number-only parens like (46) or (074/165)
    else if (!/^\d/.test(p)) {
      // Push as an informational chip — useful for Pokémon set-name disambiguation
      // ("EX Emerald") and World Championship attribution ("Reed Weichler").
      // Logged at debug level only; these are expected noise for non-MTG products.
      // Switch to console.warn here if hunting new MTG variant types.
      console.debug(`[tcgplayerVariantTags] Unknown variant paren: "${p}" in product "${productName}"`);
      tags.push(p);
    }
  }
  return tags;
}

/**
 * Builds the `options` array required by createScanBatch from the
 * result of getProductLineVariants, picking the first value of each
 * option type (Near Mint, English, Normal for MTG).
 *
 * Override specific values by passing a map of title→valueName:
 *   buildBatchOptions(variants, { Condition: "Lightly Played", Printing: "Foil" })
 */
export function buildBatchOptions(variants, overrides = {}) {
  const opts = [];
  for (const opt of (variants?.options ?? [])) {
    const title = opt.title;
    const wantName = overrides[title];
    const val = wantName
      ? opt.values.find(v => v.description === wantName) ?? opt.values[0]
      : opt.values[0];
    if (val) opts.push({ optionId: opt.id, optionValueId: val.id });
  }
  return opts;
}

/**
 * Hardcoded MTG fallback options (Near Mint / English / Normal).
 * Used when getProductLineVariants cannot be called (e.g. offline).
 */
export const MTG_DEFAULT_OPTIONS = [
  { optionId: 1, optionValueId: 1  },   // Condition: Near Mint
  { optionId: 4, optionValueId: 16 },   // Language:  English
  { optionId: 7, optionValueId: 19 }    // Printing:  Normal
];

/**
 * Creates a new scan batch.
 * POST /batch
 * Body: { productLineId, options, name? }
 *   options = [{optionId, optionValueId}, …]  (condition + printing selections)
 * Returns: { id, externalId }
 */
export async function createScanBatch({ productLineId = 1, options = [], name = "POS Batch" } = {}) {
  return qlFetch("/batch", {
    method: "POST",
    body: JSON.stringify({ productLineId, options, ...(name ? { name } : {}) })
  });
}

/**
 * Requests pre-signed S3 upload URLs for a list of image files.
 * POST /batch/{batchId}/add-upload-items
 * Body: { fileDescriptors: [{name, key, contentLength, source}], options? }
 * Returns: { uploadUrls: [{uploadId, url, key, sequenceId}] }
 *
 * IMPORTANT: options must be the same array passed to createScanBatch.
 * The server validates them again here and returns 0 results without them.
 *
 * source: "Import" for web file uploads (webcam canvas JPEGs count as imports).
 * "LiveCapture" is the enum value used ONLY by the Roca hardware scanner device.
 */
export async function getUploadUrls(batchId, files, options = []) {
  const fileDescriptors = files.map((f, i) => ({
    filename:      f.name || `scan-${i + 1}.jpg`,
    key:           String(i),
    contentLength: f.size,
    source:        "LiveCapture"   // auto-stages items so matched-items search returns them
  }));
  const body = { fileDescriptors };
  if (options.length) body.options = options;
  return qlFetch(`/batch/${batchId}/add-upload-items`, {
    method: "POST",
    body:   JSON.stringify(body)
  });
}

/**
 * Uploads one image file to its pre-signed S3 URL (no credentials needed).
 */
export async function uploadFileToS3(presignedUrl, file) {
  const r = await fetch(presignedUrl, {
    method:  "PUT",
    body:    file,
    headers: { "Content-Type": file.type || "image/jpeg" }
  });
  if (!r.ok) throw new Error(`S3 upload failed ${r.status}: ${presignedUrl}`);
}

/**
 * Polls Roca Vision processing status for a batch.
 * GET /batch/{batchId}/status
 * Returns: { identifiedCount, unidentifiedCount, totalBatchImportItems,
 *            statusCounts, errorCode }
 */
export async function getBatchStatus(batchId) {
  return qlFetch(`/batch/${batchId}/status`);
}

/**
 * Fetches matched (identified) items in a batch.
 * POST search/batch/{batchId}/matched-items
 * Returns: { results: [{skus, productCatalogId, activeSku, …}], paging }
 *
 * Each activeSku has: { productCatalogId, marketPrice, condition, printing, … }
 */
export async function getMatchedBatchItems(batchId, {
  page = 1, pageSize = 50, q = "", filters = [],
  sortColumn = "", sortDirection = ""
} = {}) {
  return qlFetch(`search/batch/${batchId}/matched-items`, {
    method: "POST",
    body:   JSON.stringify({ page, pageSize, q, filters, sortColumn, sortDirection })
  });
}

/**
 * Returns unidentified items in a batch.
 * POST /search/batch/{batchId}/unidentified-items
 */
export async function getUnidentifiedBatchItems(batchId, opts = {}) {
  return qlFetch(`/search/batch/${batchId}/unidentified-items`, {
    method: "POST",
    body:   JSON.stringify({ page: 1, pageSize: 50, ...opts })
  });
}

/**
 * Permanently deletes a scan batch from Manage Scans.
 * DELETE /batch/{batchId}
 */
export async function deleteScanBatch(batchId) {
  return qlFetch(`/batch/${batchId}`, { method: "DELETE" });
}

/**
 * Lists existing scan batches (Manage Scans view).
 * POST /search/batch/summaries
 */
export async function listScanBatches({ pageIndex = 0, pageSize = 25 } = {}) {
  return qlFetch("/search/batch/summaries", {
    method: "POST",
    body:   JSON.stringify({ pageIndex, pageSize, sortBy: "createdAt", isAscending: false })
  });
}

/**
 * Searches TCGplayer's marketplace search API for a card by query string,
 * scoped to a specific product line.  Used for games (e.g. Riftbound) whose
 * collector numbers are not embedded in product names and therefore cannot be
 * found via the admin catalog FTS endpoint.
 *
 * The marketplace search API indexes collector numbers directly — searching
 * "077/298" with productLineName="riftbound-…" returns exactly that card.
 *
 * @param {string} query            - raw search string, e.g. "077/298" or "Jinx"
 * @param {string} productLineSlug  - URL slug, e.g. "riftbound-league-of-legends-trading-card-game"
 * @param {string} [cardNum=""]     - optional number filter applied client-side after the fetch
 * @param {string} [cardName=""]    - optional name filter applied client-side after the fetch
 * @param {number} [limit=24]       - max results (maps to body `size`)
 * @returns {Promise<Array>}        - same result shape as searchSellerInventory
 */
export async function searchMpCatalog(query, productLineSlug, cardNum = "", cardName = "", limit = 24, setNameSlug = "", includeOutOfStock = false, sellerKey = "", startFrom = 0, setCodeFilter = "") {
  const url = `${MP_SEARCH_BASE}/v1/search/request?q=${encodeURIComponent(query)}&isList=false&mpfev=5800`;

  // Build the term filter — start with productLine, optionally narrow to a set.
  // setCodeFilter (e.g. "40K") is preferred over setNameSlug when both are provided;
  // it is the set's own identifier on TCGplayer and requires no slug derivation at all.
  const termFilter = { productLineName: [productLineSlug] };
  if (setCodeFilter) {
    termFilter.setCode         = [setCodeFilter.toUpperCase()];
    termFilter.productTypeName = ["Cards"];
  } else if (setNameSlug) {
    termFilter.setName         = [setNameSlug];
    termFilter.productTypeName = ["Cards"];   // exclude sealed product
  }

  // Build the listing-search term filter.  When a sellerKey is provided the API
  // returns only products that seller has an active listing for — effectively a
  // real-time store-inventory search that doesn't require the uploaded CSV.
  const listingTerm = { sellerStatus: "Live", channelId: 0 };
  if (sellerKey) listingTerm.sellerKey = [sellerKey];

  let data;
  try {
    // The API hard-caps page size at 50; requests above that return HTTP 400.
    const pageSize = Math.min(limit, 50);

    const r = await fetch(url, {
      method:      "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "Accept":        "application/json, text/plain, */*",
      },
      body: JSON.stringify({
        algorithm: "sales_dismax",
        from:       startFrom,
        size:       pageSize,
        filters: {
          term:  termFilter,
          range: {},
          match: {},
        },
        listingSearch: {
          context: { cart: { packages: {} } },
          filters: {
            term:    listingTerm,
            range:   includeOutOfStock ? {} : { quantity: { gte: 1 } },
            exclude: { channelExclusion: 0 },
          },
        },
        context: {
          cart:            { packages: {} },
          shippingCountry: "US",
        },
        settings: { useFuzzySearch: true, didYouMean: {} },
        sort: {},
      }),
    });
    if (!r.ok) {
      console.warn("[searchMpCatalog] HTTP", r.status, "for", url);
      return [];
    }
    data = await r.json();
  } catch (e) {
    console.warn("[searchMpCatalog] fetch failed:", e.message);
    return [];
  }

  // Actual response shape (from TCGplayer):
  //   { errors: [], results: [ { aggregations:{…}, results: [ <products> ], totalResults, … } ] }
  // The outer `results` is an array of search-result groups; the actual product objects
  // live one level deeper at results[0].results.
  const outerResults = Array.isArray(data?.results) ? data.results : [];

  // Opportunistically populate the set-slug cache from every response's aggregations.
  _cacheFromAggregations(data);

  const rawProds = outerResults[0]?.results ?? outerResults[0]?.products ?? [];
  const products = Array.isArray(rawProds) ? rawProds : [];

  // Also seed the cache from individual product objects — setUrlName is the display
  // name without punctuation (spaces only), so the slug derivation is trivial.
  for (const p of products) {
    const dName = p.setName || p.SetName;
    const uName = p.setUrlName || p.SetUrlName;
    if (dName && uName && !_mpSetSlugCache.has(dName)) {
      _mpSetSlugCache.set(dName, uName.toLowerCase().replace(/\s+/g, "-"));
    }
  }

  // Client-side number filter — same logic as searchSellerInventory.
  let filtered = products;
  if (cardNum.trim()) {
    const rawNum    = cardNum.trim();
    const bareNum   = rawNum.includes("-") ? rawNum.split("-").slice(1).join("-")
                    : rawNum.includes("/") ? rawNum.split("/")[0]
                    : rawNum;
    const rawUpper  = rawNum.toUpperCase();
    const bareUpper = bareNum.toUpperCase();
    const normN     = s => s.replace(/^0+/, "") || "0";
    const queryHasSlash = rawNum.includes("/");
    filtered = filtered.filter(p => {
      // Number may live in customAttributes.number, number, collectorNumber, or the product name.
      const pNum = (
        p.customAttributes?.number ||
        p.collectorNumber          ||
        p.number                   ||
        p.Number                   ||
        // Fall back to extracting from the product name: "Jinx (077/298)" → "077/298"
        (p.productName || p.ProductName || "").match(/\(([^)]+)\)\s*$/)?.[1] ||
        ""
      ).toUpperCase();
      const pBase = pNum.includes("/") ? pNum.split("/")[0] : pNum;
      return pNum === rawUpper
          || normN(pNum)  === normN(rawUpper)
          || normN(pNum)  === normN(bareUpper)
          || (!queryHasSlash && normN(pBase) === normN(bareUpper));
    });
  }

  // Client-side name filter.
  if (cardName.trim()) {
    const nameQ = cardName.trim().toLowerCase();
    filtered = filtered.filter(p =>
      (p.productName || p.ProductName || "").toLowerCase().includes(nameQ)
    );
  }

  const sliced = filtered.slice(0, limit);

  return sliced.map(p => {
    const fullNum = (
      p.customAttributes?.number ||
      p.collectorNumber          ||
      p.number                   ||
      p.Number                   ||
      (p.productName || p.ProductName || "").match(/\(([^)]+)\)\s*$/)?.[1] ||
      ""
    );
    // setCode ("OGN") is preferred over slicing the set name ("Orig").
    const dash    = fullNum.lastIndexOf("-");
    const setAbbr = p.setCode                                     ? p.setCode.toUpperCase()
                  : dash > 0                                      ? fullNum.slice(0, dash).toUpperCase()
                  : (p.setName || p.SetName || "").slice(0, 4).toUpperCase();

    let productName = p.productName || p.ProductName || "Unknown";
    // Strip trailing " - OP17-047" style suffix if present.
    if (fullNum && productName.endsWith(` - ${fullNum}`)) {
      productName = productName.slice(0, productName.length - fullNum.length - 3).trim();
    }
    // Strip trailing " (077/298)" collector-number suffix from the display name.
    if (fullNum && productName.endsWith(` (${fullNum})`)) {
      productName = productName.slice(0, productName.length - fullNum.length - 3).trim();
    }

    // The MP search API does not return an image URL field, but every product
    // has a numeric productId and TCGplayer's image CDN serves images at a
    // predictable URL — no additional API call required.
    const imgUrl = p.imageUrl || p.image?.front || p.Image200 || p.Image75
      || (p.productId ? `https://product-images.tcgplayer.com/fit-in/200x279/${Math.round(p.productId)}.jpg` : null);

    return {
      name:        productName,
      set:         setAbbr,
      setName:     p.setName    || p.SetName    || "",
      num:         fullNum,
      tcgplayerId: p.productId  || p.ProductId  || null,
      baseSku:     0,
      marketPrice: p.marketPrice || p.lowestSalePrice || p.lowestListingPrice ||
                   p.lowestPrice || p.price || 0,
      img:         imgUrl,
      variantTags: tcgplayerVariantTags(productName),
    };
  });
}
