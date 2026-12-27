/**
 * shopifyApi.js — Shopify Admin API integration for Magickal POS.
 *
 * Authentication: Shopify OAuth 2.0 (custom/public app installed on a single
 * store).  The user supplies their app's Client ID and Client Secret in the
 * extension settings.  The OAuth redirect URI is the Chrome-identity
 * chromiumapp.org URL, so users must whitelist it in their Shopify app config:
 *
 *   https://<extension-id>.chromiumapp.org/
 *
 * Shopify now requires expiring offline tokens (1-hour access tokens with a
 * 90-day refresh token).  The full token data is stored in chrome.storage.local
 * under "posShopifyTokenData".  The access token is refreshed automatically
 * before each API call when it is within 5 minutes of expiry.  Users only need
 * to re-authorize manually when the refresh token itself expires (~90 days).
 *
 * Required Shopify API scopes: write_orders, read_locations
 */

export const SHOPIFY_API_VERSION = "2024-01";
const TOKEN_STORAGE_KEY = "posShopifyTokenData";
const SCOPES_REQUIRED   = "write_orders,read_locations";

/**
 * Parse a date string from the Google Sheet into an ISO-8601 string suitable
 * for Shopify's created_at / processed_at fields.
 *
 * The sheet stores dates as "MM/DD/YYYY" or "YYYY-MM-DD" with no time
 * component.  JavaScript parses bare ISO dates (YYYY-MM-DD) as UTC midnight,
 * which causes Shopify to display them as the previous evening in US Eastern
 * time.  We avoid that by detecting date-only strings and treating them as
 * local noon (12:00:00) so that no timezone shift can move them to the wrong
 * calendar day.
 *
 * @param {string} dateStr
 * @returns {string}  ISO-8601 string, or "" if unparseable
 */
function parseSaleDate(dateStr) {
  if (!dateStr) return "";
  const s = String(dateStr).trim();
  if (!s) return "";

  // ISO date-only: YYYY-MM-DD  →  treat as local noon
  const isoOnly = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoOnly) {
    const d = new Date(Number(isoOnly[1]), Number(isoOnly[2]) - 1, Number(isoOnly[3]), 12, 0, 0);
    return isNaN(d) ? "" : d.toISOString();
  }

  // US locale date-only: M/D/YYYY or MM/DD/YYYY  →  treat as local noon
  const usOnly = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (usOnly) {
    const d = new Date(Number(usOnly[3]), Number(usOnly[1]) - 1, Number(usOnly[2]), 12, 0, 0);
    return isNaN(d) ? "" : d.toISOString();
  }

  // Long-form date with no time (e.g. "Saturday, 12 December 2026") — treat as local noon
  const longForm = s.match(/(\d{1,2})\s+(\w+)\s+(\d{4})$/);
  if (longForm) {
    const d = new Date(`${longForm[2]} ${longForm[1]}, ${longForm[3]} 12:00:00`);
    return isNaN(d) ? "" : d.toISOString();
  }

  // Anything else (already has a time component, ISO with time, etc.) — parse normally
  const d = new Date(s);
  return isNaN(d) ? "" : d.toISOString();
}

/**
 * Full token record shape:
 * {
 *   accessToken:           string,
 *   refreshToken:          string,
 *   expiresAt:             number,  // ms epoch — when the access token expires
 *   refreshTokenExpiresAt: number,  // ms epoch — when the refresh token expires
 * }
 */

/** Runtime state. */
let _shop         = "";
let _clientId     = "";
let _clientSecret = "";
let _accessToken  = "";
let _locationId   = "";
let _tokenData    = null;  // full token record (above)

/** Serialised refresh promise — prevents concurrent refresh races. */
let _refreshPromise = null;

/* ── Config helpers ─────────────────────────────────────────────────── */

/**
 * Update the in-memory Shopify config (called by settings.js on startup and
 * whenever credentials change).
 */
export function setShopifyRuntimeConfig({
  shop = "", clientId = "", clientSecret = "",
  tokenData = null, locationId = "",
} = {}) {
  _shop         = String(shop         || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  _clientId     = String(clientId     || "").trim();
  _clientSecret = String(clientSecret || "").trim();
  _locationId   = String(locationId   || "").trim();
  if (tokenData) {
    _tokenData   = tokenData;
    _accessToken = tokenData.accessToken || "";
  }
}

/**
 * Load the full token record from chrome.storage.local and apply it to the
 * runtime state.  Returns the record, or null if none is stored.
 */
export async function loadShopifyTokenData() {
  try {
    const stored = await chrome.storage.local.get(TOKEN_STORAGE_KEY);
    const data   = stored?.[TOKEN_STORAGE_KEY];
    if (!data?.accessToken) return null;
    _tokenData   = data;
    _accessToken = data.accessToken;
    return data;
  } catch {
    return null;
  }
}

/**
 * Convenience wrapper — returns just the access token string (or "").
 * Used by settings.js to test whether the user is connected.
 */
export async function loadShopifyAccessToken() {
  const data = await loadShopifyTokenData();
  return data?.accessToken || "";
}

/** Persist the full token record (null / undefined to clear). */
export async function saveShopifyTokenData(data) {
  _tokenData   = data || null;
  _accessToken = data?.accessToken || "";
  try {
    if (data?.accessToken) {
      await chrome.storage.local.set({ [TOKEN_STORAGE_KEY]: data });
    } else {
      // Remove both the new key and the old non-expiring token key.
      await chrome.storage.local.remove([TOKEN_STORAGE_KEY, "posShopifyAccessToken"]);
    }
  } catch { /* storage unavailable */ }
}

/* ── Token refresh ───────────────────────────────────────────────────── */

/**
 * Use the stored refresh token to get a new access token via the background
 * service worker (fully CORS-exempt POST to Shopify's token endpoint).
 * Rotates the refresh token as required by Shopify.
 * Throws if the refresh token is missing or Shopify rejects it.
 */
async function _doRefreshToken() {
  if (!_tokenData?.refreshToken) {
    throw new Error(
      "Shopify access token expired and no refresh token is stored. " +
      "Please reconnect in Settings → Shopify."
    );
  }
  if (!_clientId || !_clientSecret) {
    throw new Error(
      "Shopify client credentials not loaded. " +
      "Please open Settings → Shopify to restore them."
    );
  }

  // Use fetch directly — works in both extension pages and the service worker
  // (https://*.myshopify.com/* is in host_permissions, so CORS is bypassed).
  const res = await fetch(`https://${_shop}/admin/oauth/access_token`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({
      client_id:     _clientId,
      client_secret: _clientSecret,
      grant_type:    "refresh_token",
      refresh_token: _tokenData.refreshToken,
    }),
  });

  let data;
  try { data = await res.json(); } catch { data = {}; }

  if (!res.ok || data?.error) {
    const msg = data?.error_description || data?.error || `HTTP ${res.status}`;
    // Expired / revoked refresh token is a terminal state — wipe stored token.
    await saveShopifyTokenData(null);
    throw new Error(
      (msg.includes("invalid_request") || res.status === 401)
        ? "Shopify authorization has expired (refresh token is no longer valid). " +
          "Please reconnect in Settings → Shopify."
        : `Shopify token refresh failed: ${msg}`
    );
  }
  if (!data?.access_token) throw new Error("Shopify token refresh returned no access token");

  const newData = {
    accessToken:           data.access_token,
    refreshToken:          data.refresh_token || _tokenData.refreshToken,
    expiresAt:             Date.now() + (data.expires_in              || 3600)    * 1000,
    refreshTokenExpiresAt: Date.now() + (data.refresh_token_expires_in || 7776000) * 1000,
  };
  await saveShopifyTokenData(newData);
}

/**
 * Ensure the access token is fresh.  Refreshes proactively if the token
 * expires within 5 minutes.  Serialised so concurrent callers share one
 * refresh rather than triggering several.
 */
async function ensureFreshToken() {
  if (!_tokenData?.accessToken) return; // no token; shopifyFetch will throw
  const fiveMin = 5 * 60 * 1000;
  if (_tokenData.expiresAt && Date.now() < _tokenData.expiresAt - fiveMin) return;

  if (!_refreshPromise) {
    _refreshPromise = _doRefreshToken().finally(() => { _refreshPromise = null; });
  }
  await _refreshPromise;
}

/* ── OAuth flow ─────────────────────────────────────────────────────── */

/**
 * Run the full Shopify OAuth flow interactively.
 *
 * Steps:
 *  1. Build the Shopify authorize URL and open it in a pop-up via
 *     chrome.identity.launchWebAuthFlow.
 *  2. Parse the authorization code from the redirect URL.
 *  3. Exchange the code for an offline access token using the background
 *     service worker (to avoid any CORS issues with the token-exchange POST).
 *  4. Store and return the access token.
 *
 * @param {object} opts
 * @param {string} opts.shop         - Shop domain, e.g. "mystore.myshopify.com"
 * @param {string} opts.clientId     - Shopify API key / client_id
 * @param {string} opts.clientSecret - Shopify API secret key / client_secret
 * @returns {Promise<object>}         - The full token data record
 * @throws {Error}                    - On user cancellation or exchange failure
 */
export async function shopifyConnect({ shop, clientId, clientSecret }) {
  const cleanShop = String(shop || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!cleanShop) throw new Error("Shop domain is required");
  if (!clientId)  throw new Error("Client ID is required");

  const redirectUri = `https://${chrome.runtime.id}.chromiumapp.org/`;
  const nonce       = crypto.randomUUID();

  const authUrl = new URL(`https://${cleanShop}/admin/oauth/authorize`);
  authUrl.searchParams.set("client_id",    clientId);
  authUrl.searchParams.set("scope",        SCOPES_REQUIRED);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state",        nonce);

  // Open Shopify authorization page in a Chrome popup.
  const responseUrl = await new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow(
      { url: authUrl.toString(), interactive: true },
      url => {
        const err = chrome.runtime.lastError?.message;
        if (err || !url) reject(new Error(err || "Authorization was cancelled"));
        else resolve(url);
      }
    );
  });

  // Parse the redirected URL.
  const parsed = new URL(responseUrl);
  const code   = parsed.searchParams.get("code");
  const state  = parsed.searchParams.get("state");

  if (!code)           throw new Error("No authorization code returned by Shopify");
  if (state !== nonce) throw new Error("OAuth state mismatch — possible CSRF");

  // Exchange the code for an expiring access token via the background service
  // worker (fully CORS-exempt).  expiring=1 is required by Shopify.
  const resp = await chrome.runtime.sendMessage({
    type:         "SHOPIFY_EXCHANGE_TOKEN",
    shop:         cleanShop,
    clientId,
    clientSecret,
    code,
  });

  if (resp?.error) throw new Error(resp.error);
  if (!resp?.accessToken) throw new Error("No access token in exchange response");
  if (!resp?.refreshToken) throw new Error(
    "Shopify did not return a refresh token. " +
    "Make sure your app has 'Expiring access tokens' enabled in the Shopify Partner Dashboard."
  );

  _shop         = cleanShop;
  _clientId     = clientId;
  _clientSecret = clientSecret;

  const tokenData = {
    accessToken:           resp.accessToken,
    refreshToken:          resp.refreshToken,
    expiresAt:             Date.now() + (resp.expiresIn             || 3600)    * 1000,
    refreshTokenExpiresAt: Date.now() + (resp.refreshTokenExpiresIn || 7776000) * 1000,
  };
  await saveShopifyTokenData(tokenData);
  return tokenData;
}

/**
 * Remove the stored token data (revoke the local copy; the app remains
 * installed on the Shopify store side).
 */
export async function shopifyDisconnect() {
  await saveShopifyTokenData(null);
  _accessToken  = "";
  _tokenData    = null;
  _clientId     = "";
  _clientSecret = "";
}

/* ── Authenticated API fetch ────────────────────────────────────────── */

/**
 * Make an authenticated call to the Shopify Admin REST API.
 *
 * @param {string} path - API path, e.g. "/admin/api/2024-01/orders.json"
 * @param {RequestInit} [opts] - Fetch options (method, body, signal, etc.)
 * @returns {Promise<any>} - Parsed JSON response body
 */
export async function shopifyFetch(path, opts = {}) {
  if (!_shop)        throw new Error("Shopify shop domain not configured");
  if (!_accessToken) throw new Error("Shopify not authorized — connect first");

  // Refresh proactively if the token is within 5 minutes of expiry.
  await ensureFreshToken();

  const doFetch = () => fetch(`https://${_shop}${path}`, {
    ...opts,
    headers: {
      "Content-Type":           "application/json",
      "X-Shopify-Access-Token": _accessToken,
      ...(opts.headers || {}),
    },
  });

  let res = await doFetch();

  // On 401, attempt one token refresh then retry — handles the case where the
  // token expired between the proactive check and the actual request.
  if (res.status === 401 && _tokenData?.refreshToken) {
    try {
      await _doRefreshToken();
      res = await doFetch();
    } catch { /* fall through to the error handler below */ }
  }

  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json())?.errors || ""; } catch { /* ignore */ }
    throw new Error(
      `Shopify API ${res.status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`
    );
  }

  return res.json();
}

/* ── Connection test ────────────────────────────────────────────────── */

/**
 * Ping the Shopify Admin API to verify connectivity and token validity.
 * Returns the shop name on success; throws on failure.
 */
export async function testShopifyConnection() {
  const data = await shopifyFetch(`/admin/api/${SHOPIFY_API_VERSION}/shop.json`);
  return data?.shop?.name || data?.shop?.myshopify_domain || "Connected";
}

/* ── Location helpers ───────────────────────────────────────────────── */

/**
 * Fetch all Shopify locations for the shop.
 * @returns {Promise<Array<{id: number, name: string}>>}
 */
export async function fetchShopifyLocations() {
  const data = await shopifyFetch(`/admin/api/${SHOPIFY_API_VERSION}/locations.json`);
  return (data?.locations || []).map(loc => ({ id: loc.id, name: loc.name }));
}

/* ── Order creation ─────────────────────────────────────────────────── */

/**
 * Map a Magickal POS sale record to a Shopify order payload.
 *
 * The sale record shape (from checkout.js buildSaleRecordFromResolved):
 *  { id, ts, credit, tax, total, customerId, itemCount, items: [
 *      { name, set, setName, num, foilType, condition, qty, unitPrice, sku }
 *  ]}
 *
 * @param {object} saleRecord
 * @param {string} [locationId]
 * @returns {object} Shopify order body (not wrapped in {order:…})
 */
function buildShopifyOrderPayload(saleRecord, locationId) {
  const { id, ts, credit, tax, total, customerId, items } = saleRecord;

  const lineItems = (items || []).map(item => {
    return {
      title:    item.name,
      quantity: item.qty,
      price:    item.unitPrice.toFixed(2),
      sku:      String(item.sku || ""),
      taxable:  false,          // Tax accounted for at order level
      properties: [
        ...(item.set     ? [{ name: "Set",       value: item.set       }] : []),
        ...(item.setName ? [{ name: "Set Name",  value: item.setName   }] : []),
        ...(item.num     ? [{ name: "Card #",    value: item.num       }] : []),
        { name: "Condition", value: item.condition || "Near Mint" },
        ...(item.foilType && item.foilType !== "Normal"
          ? [{ name: "Foil", value: item.foilType }]
          : []),
      ],
      // fulfillment_service: "manual" (default for unlisted products)
    };
  });

  const taxLines = tax > 0
    ? [{ title: "Tax", price: tax.toFixed(2), rate: 0 }]
    : [];

  // Shopify requires transactions for a "paid" order.
  const transactions = [{
    kind:   "sale",
    status: "success",
    amount: total.toFixed(2),
    gateway: "Magickal POS (In-Store)",
  }];

  const discountAmount = credit > 0
    ? [{
        code:   "STORE-CREDIT",
        amount: credit.toFixed(2),
        type:   "fixed_amount",
      }]
    : [];

  // Parse the sale timestamp to an ISO string for Shopify's created_at /
  // processed_at fields.  ts can be an ISO string from new sales or a US
  // locale string reconstructed from Sheet rows ("12/15/2024, 02:30 PM").
  const createdAt = parseSaleDate(ts);

  const payload = {
    line_items:        lineItems,
    tax_lines:         taxLines,
    transactions,
    discount_codes:    discountAmount,
    financial_status:  "paid",
    fulfillment_status: "fulfilled",
    source_name:       "pos",
    tags:              "magickal-pos,in-store",
    note:              `In-store sale via Magickal POS · Sale ID: ${id}`,
    note_attributes:   [
      { name: "pos_sale_id",   value: String(id) },
      { name: "pos_timestamp", value: ts || ""   },
      ...(customerId ? [{ name: "pos_customer_id", value: customerId }] : []),
    ],
    send_receipt:            false,
    send_fulfillment_receipt: false,
    ...(createdAt ? { created_at: createdAt, processed_at: createdAt } : {}),
  };

  if (locationId) {
    payload.location_id = Number(locationId);
  }

  return payload;
}

/**
 * Create a Shopify order from a completed POS sale.
 *
 * @param {object} saleRecord    - As built by buildSaleRecordFromResolved
 * @param {string} [locationId]  - Override location; falls back to _locationId
 * @returns {Promise<{ok: true, shopifyOrderId: number, orderNumber: number}
 *                  |{ok: false, error: string}>}
 */
export async function createShopifyOrder(saleRecord, locationId) {
  const locId = locationId || _locationId;
  try {
    const payload = buildShopifyOrderPayload(saleRecord, locId);
    const data    = await shopifyFetch(
      `/admin/api/${SHOPIFY_API_VERSION}/orders.json`,
      { method: "POST", body: JSON.stringify({ order: payload }) }
    );
    const order = data?.order;
    if (!order?.id) throw new Error("Shopify returned no order ID");
    return { ok: true, shopifyOrderId: order.id, orderNumber: order.order_number };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

/**
 * Convenience wrapper called from checkout.js.
 * Checks the enabled flag and runtime config before attempting a sync.
 *
 * @param {object} saleRecord
 * @returns {Promise<{ok:boolean, shopifyOrderId?:number, orderNumber?:number, error?:string}>}
 */
export async function syncSaleToShopify(saleRecord) {
  if (!_shop || !_accessToken) {
    return { ok: false, error: "Shopify not configured or not authorized" };
  }
  return createShopifyOrder(saleRecord);
}


/* ── TCGplayer online order parsing ─────────────────────────────────── */

/**
 * Parse raw Online Sales sheet rows into order objects ready for Shopify.
 *
 * Online Sales column layout (0-indexed):
 *   0  Date
 *   1  Order #        ← groups rows into orders
 *   2  Status
 *   3  Channel        ("TCGplayer")
 *   4  Product Line
 *   5  Card / Product
 *   6  Set Name
 *   7  Condition
 *   8  Printing       (foil type)
 *   9  Type
 *  10  Qty
 *  11  Unit Price
 *  12  Line Total
 *  13  SKU
 *  14  Order Shipping  (first row of order only)
 *  15  Est. TCG Fees   (first row of order only)
 *  16  Est. Net        (first row of order only)
 *
 * @param {string[][]} rows - Value rows with header already stripped
 * @returns {object[]} Order objects in the order they first appear
 */
export function parseOnlineOrderRowsToOrders(rows) {
  const ordersMap = new Map();

  for (const row of rows) {
    const orderNum = String(row[1] ?? "").trim();
    if (!orderNum) continue;

    if (!ordersMap.has(orderNum)) {
      const dateStr  = String(row[0] || "").trim();
      const createdAt = parseSaleDate(dateStr);
      ordersMap.set(orderNum, {
        orderNumber: orderNum,
        status:      String(row[2]  ?? "").trim(),
        channel:     String(row[3]  ?? "TCGplayer").trim(),
        createdAt:   createdAt || dateStr,
        shipping:    Math.max(0, Number(row[14]) || 0),
        estFees:     Math.max(0, Number(row[15]) || 0),
        estNet:      Number(row[16]) || 0,
        items:       [],
      });
    }

    const order = ordersMap.get(orderNum);
    order.items.push({
      productLine: String(row[4]  ?? "").trim(),
      name:        String(row[5]  ?? "").trim() || "Unknown Card",
      setName:     String(row[6]  ?? "").trim(),
      condition:   String(row[7]  ?? "").trim() || "Near Mint",
      printing:    String(row[8]  ?? "").trim() || "Normal",
      type:        String(row[9]  ?? "").trim(),
      qty:         Math.max(1, Number(row[10]) || 1),
      unitPrice:   Math.max(0, Number(row[11]) || 0),
      sku:         String(row[13] ?? "").trim(),
    });
  }

  return [...ordersMap.values()];
}

/* ── TCGplayer order → Shopify payload ──────────────────────────────── */

function buildTcgOrderPayload(order) {
  const lineItems = order.items.map(item => ({
    title:    item.name,
    quantity: item.qty,
    price:    item.unitPrice.toFixed(2),
    sku:      item.sku || "",
    taxable:  false,
    properties: [
      ...(item.productLine ? [{ name: "Product Line", value: item.productLine }] : []),
      ...(item.setName     ? [{ name: "Set",           value: item.setName     }] : []),
      { name: "Condition", value: item.condition },
      ...(item.printing && item.printing !== "Normal"
        ? [{ name: "Foil", value: item.printing }]
        : []),
      ...(item.type ? [{ name: "Type", value: item.type }] : []),
    ],
  }));

  const shippingLines = order.shipping > 0
    ? [{ title: "Shipping", price: order.shipping.toFixed(2), code: "STANDARD" }]
    : [];

  const lineTotal  = order.items.reduce((s, i) => s + i.qty * i.unitPrice, 0);
  const orderTotal = (lineTotal + order.shipping).toFixed(2);

  // Shopify rejects a sale transaction with amount = 0; omit it for $0 orders.
  const transactions = parseFloat(orderTotal) > 0
    ? [{ kind: "sale", status: "success", amount: orderTotal, gateway: "TCGplayer" }]
    : [];

  return {
    source_name:        "TCGplayer",
    tags:               "tcgplayer,online",
    financial_status:   "paid",
    fulfillment_status: "fulfilled",
    line_items:         lineItems,
    shipping_lines:     shippingLines,
    ...(transactions.length ? { transactions } : {}),
    note: [
      `TCGplayer Order #${order.orderNumber}`,
      order.status   ? `Status: ${order.status}`                    : null,
      order.estFees  ? `Est. Fees: $${order.estFees.toFixed(2)}`    : null,
      order.estNet   ? `Est. Net Payout: $${order.estNet.toFixed(2)}` : null,
    ].filter(Boolean).join(" | "),
    note_attributes: [
      { name: "tcgplayer_order_id", value: String(order.orderNumber) },
      { name: "channel",            value: "TCGplayer" },
      ...(order.status ? [{ name: "order_status", value: order.status }] : []),
    ],
    send_receipt:             false,
    send_fulfillment_receipt: false,
    ...(order.createdAt ? { created_at: order.createdAt, processed_at: order.createdAt } : {}),
  };
}

/**
 * Create one Shopify order from a parsed TCGplayer order object.
 *
 * @param {object} order - From parseOnlineOrderRowsToOrders
 * @returns {Promise<{ok:boolean, shopifyOrderId?:number, orderNumber?:number, error?:string}>}
 */
export async function createShopifyOrderFromTcg(order) {
  try {
    const payload = buildTcgOrderPayload(order);
    const data    = await shopifyFetch(
      `/admin/api/${SHOPIFY_API_VERSION}/orders.json`,
      { method: "POST", body: JSON.stringify({ order: payload }) }
    );
    const created = data?.order;
    if (!created?.id) throw new Error("Shopify returned no order ID");
    return { ok: true, shopifyOrderId: created.id, orderNumber: created.order_number };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

/* ── Batch sync: TCGplayer orders ───────────────────────────────────── */

/**
 * Sync a list of TCGplayer order objects to Shopify, skipping any whose
 * orderNumber is already in syncedIds.
 *
 * Calls onProgress({done, total, synced, failed, skipped, currentId}) after
 * each attempt and onSynced(orderNumber, shopifyOrderNumber) on each success
 * so the caller can write to the shared Sheet sync tab.
 *
 * @param {object}      opts
 * @param {object[]}    opts.orders      - From parseOnlineOrderRowsToOrders
 * @param {Map<string,string>} [opts.syncedIds]
 * @param {Function}    [opts.onProgress]
 * @param {Function}    [opts.onSynced]
 * @param {AbortSignal} [opts.signal]
 * @param {number}      [opts.delayMs=600]
 * @returns {Promise<{synced:number, failed:number, skipped:number,
 *                    errors:{id:string,error:string}[]}>}
 */
export async function syncOnlineOrdersToShopify({
  orders,
  syncedIds  = new Map(),
  onProgress = null,
  onSynced   = null,
  signal     = null,
  delayMs    = 600,
} = {}) {
  if (!_shop || !_accessToken) {
    throw new Error("Shopify not configured or not authorized");
  }

  const toSync  = orders.filter(o => o?.orderNumber && !syncedIds.has(String(o.orderNumber)));
  const total   = toSync.length;
  let synced = 0, failed = 0, skipped = orders.length - total;
  const errors = [];

  for (let i = 0; i < toSync.length; i++) {
    if (signal?.aborted) break;

    const order = toSync[i];
    onProgress?.({ done: i, total, synced, failed, skipped, currentId: order.orderNumber });

    // eslint-disable-next-line no-await-in-loop
    const result = await createShopifyOrderFromTcg(order);

    if (result.ok) {
      synced++;
      // Pass both the display order number and the numeric ID so the caller
      // can store the ID for future deletes without needing read_orders scope.
      // eslint-disable-next-line no-await-in-loop
      await onSynced?.(order.orderNumber, result.orderNumber, result.shopifyOrderId);
    } else {
      failed++;
      errors.push({ id: order.orderNumber, error: result.error });
      console.warn(`[Shopify TCG sync] Failed order ${order.orderNumber}:`, result.error);
    }

    if (i < toSync.length - 1 && !signal?.aborted) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise(resolve => {
        const t = setTimeout(resolve, delayMs);
        signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
  }

  onProgress?.({ done: total, total, synced, failed, skipped, currentId: null });
  return { synced, failed, skipped, errors };
}

/* ── Order repair (fix wrong-dated TCGplayer imports) ───────────────── */

/**
 * Delete a single Shopify order by ID.
 * Returns { ok: true } or { ok: false, error }.
 */
export async function deleteShopifyOrder(orderId) {
  try {
    const url = `/admin/api/${SHOPIFY_API_VERSION}/orders/${orderId}.json`;
    // shopifyFetch parses JSON — DELETE returns empty body, so handle separately.
    await ensureFreshToken();
    const res = await fetch(`https://${_shop}${url}`, {
      method:  "DELETE",
      headers: { "X-Shopify-Access-Token": _accessToken },
    });
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json())?.errors || ""; } catch { /* empty body */ }
      throw new Error(`Shopify API ${res.status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

