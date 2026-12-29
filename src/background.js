// background.js — MV3 service worker for Magickal POS
// Handles POS tab opening, Seller Key lookup, toolbar badge for unshipped orders,
// Google Sheets write-retry queue flushing, and periodic background sync via chrome.alarms.

import { fetchUnshippedOrderCount } from "./api/ordersApi.js";
import { downloadLiveExportCSV } from "./api/pricingApi.js";
import { idbSet, IDB_KEYS } from "./api/idbCache.js";
import {
  flushPendingSaleQueue, loadSavedSheetConfig, getSheetConfig,
  syncSheetTabConfigFromSettingsTab,
  getAuthToken, sheetsReadTab,
  readShopifySyncedIds, appendShopifySyncEntry,
  readOrderNotes, upsertOrderNote, deleteOrderNote,
} from "./ui/sheetsIntegration.js";
import { syncOnlineSalesAndSummary, syncInventoryAgeFromCsv } from "./ui/sheetsAnalytics.js";
import {
  loadShopifyTokenData, setShopifyRuntimeConfig,
  parseOnlineOrderRowsToOrders, syncOnlineOrdersToShopify,
} from "./api/shopifyApi.js";

export const ALARM_RETRY_SHEETS     = "pos-retry-sheets";
export const ALARM_UNSHIPPED_BADGE  = "pos-unshipped-badge";
export const ALARM_AUTO_SYNC_ONLINE = "pos-auto-sync-online";

async function resolveSellerKey() {
  try {
    const stored = await chrome.storage.local.get("posSellerKey");
    const saved = String(stored?.posSellerKey || "").trim();
    if (saved) return saved;
  } catch { /* ignore */ }

  try {
    const storeCookie = await chrome.cookies.get({
      url:  "https://store.tcgplayer.com",
      name: "LastSeller",
    });
    const val = String(storeCookie?.value || "").trim();
    if (val) return val;
  } catch { /* ignore */ }

  try {
    const portalCookie = await chrome.cookies.get({
      url:  "https://sellerportal.tcgplayer.com",
      name: "LastSeller",
    });
    return String(portalCookie?.value || "").trim();
  } catch {
    return "";
  }
}

async function notifyPosTabs(msg) {
  try {
    const url = chrome.runtime.getURL("public/pos.html");
    const tabs = await chrome.tabs?.query?.({ url });
    if (!Array.isArray(tabs) || !tabs.length) return;
    await Promise.all(tabs.map(tab => {
      if (tab?.id == null) return Promise.resolve();
      return chrome.tabs.sendMessage(tab.id, msg)?.catch?.(() => {});
    }));
  } catch { /* ignore */ }
}

export async function setUnshippedBadge(count) {
  const n = Math.max(0, Number(count) || 0);
  const text = n > 0 ? (n > 99 ? "99+" : String(n)) : "";
  const title = n > 0
    ? `Magickal POS — ${n} unshipped online order${n === 1 ? "" : "s"}`
    : "Open Magickal POS";
  try {
    await chrome.action.setBadgeText({ text });
    if (n > 0) {
      await chrome.action.setBadgeBackgroundColor({ color: "#e11d48" });
    }
    await chrome.action.setTitle({ title });
  } catch { /* ignore */ }
}

async function ensureAlarm(name, periodInMinutes) {
  try {
    const existing = await chrome.alarms?.get?.(name);
    if (!existing) {
      chrome.alarms?.create?.(name, { periodInMinutes });
    }
  } catch { /* ignore */ }
}

export async function registerBackgroundAlarms() {
  if (!chrome.alarms) return;
  await Promise.all([
    ensureAlarm(ALARM_RETRY_SHEETS, 5),
    ensureAlarm(ALARM_UNSHIPPED_BADGE, 5),
    ensureAlarm(ALARM_AUTO_SYNC_ONLINE, 180),
  ]);
}

async function refreshUnshippedBadgeTask() {
  const sellerKey = await resolveSellerKey();
  if (!sellerKey) return null;
  const res = await fetchUnshippedOrderCount(sellerKey);
  if (res.ok) {
    await setUnshippedBadge(res.count);
  }
  return res;
}

async function autoSyncOnlineSalesTask() {
  const sellerKey = await resolveSellerKey();
  if (sellerKey) {
    await loadSavedSheetConfig();
    try {
      const token = await getAuthToken(false).catch(() => null);
      if (token) await syncSheetTabConfigFromSettingsTab(token).catch(() => {});
      const shipCfg = await chrome.storage.local.get([
        "posRepriceShipping",
        "posRepriceTrackedShipping",
        "posRepriceTrackedThreshold",
      ]);
      await syncOnlineSalesAndSummary(sellerKey, {
        searchRange:      "LastThreeMonths",
        interactive:      false,
        stdShipping:      Number(shipCfg?.posRepriceShipping)        || 0.82,
        trackedShipping:  Number(shipCfg?.posRepriceTrackedShipping) || 10.00,
        trackedThreshold: Number(shipCfg?.posRepriceTrackedThreshold) || 50,
      });
    } catch (err) {
      console.warn("[POS][Alarm] Background online sales sync skipped/failed:", err?.message || err);
    }
  }

  try {
    const csv = await downloadLiveExportCSV();
    idbSet(IDB_KEYS.INVENTORY_CSV, { csv, ts: Date.now() }).catch(() => {});
    await syncInventoryAgeFromCsv(csv, { interactive: false });
  } catch (err) {
    console.warn("[POS][Alarm] Background inventory age sync skipped/failed:", err?.message || err);
  }

  // After TCGplayer orders are written to the sheet, push any new ones to Shopify.
  await autoSyncShopifyOnlineOrders();
}

async function autoSyncShopifyOnlineOrders() {
  try {
    // Check whether Shopify sync is enabled.
    const cfg = await chrome.storage.local.get([
      "posShopifyEnabled", "posShopifyShop",
      "posShopifyClientId", "posShopifyClientSecret", "posShopifyLocationId",
    ]);
    if (!cfg.posShopifyEnabled || !cfg.posShopifyShop) return;

    // Load and configure the token.
    const tokenData = await loadShopifyTokenData();
    if (!tokenData?.accessToken) return;

    setShopifyRuntimeConfig({
      shop:         cfg.posShopifyShop         || "",
      clientId:     cfg.posShopifyClientId     || "",
      clientSecret: cfg.posShopifyClientSecret || "",
      tokenData,
      locationId:   cfg.posShopifyLocationId   || "",
    });

    // Get a valid Google auth token (non-interactive — background context).
    const token = await getAuthToken(false);
    if (!token) return;

    // Read the Online Sales tab.
    const { onlineTab } = getSheetConfig();
    const rows = await sheetsReadTab(onlineTab || "Online Sales", token, { allowMissing: true });
    if (!rows.length) return;

    // Parse into order objects and fetch already-synced IDs from the Sheet.
    const orders    = parseOnlineOrderRowsToOrders(rows);
    const syncedMap = await readShopifySyncedIds(token);

    const pending = orders.filter(o => !syncedMap.has(String(o.orderNumber)));
    if (!pending.length) return;

    const result = await syncOnlineOrdersToShopify({
      orders,
      syncedIds: syncedMap,
      async onSynced(orderNumber, shopifyOrderNum, shopifyOrderId) {
        await appendShopifySyncEntry(orderNumber, shopifyOrderNum, token, shopifyOrderId);
      },
    });

    if (result.errors.length) {
      console.warn("[Shopify] Sync errors:", result.errors);
    }
  } catch (err) {
    console.warn("[Shopify] Background sync error:", err?.message || err);
  }
}

export async function handleBackgroundAlarm(alarm) {
  if (!alarm?.name) return;
  if (alarm.name === ALARM_RETRY_SHEETS) {
    await flushPendingSaleQueue({ interactive: false });
  } else if (alarm.name === ALARM_UNSHIPPED_BADGE) {
    const res = await refreshUnshippedBadgeTask();
    await notifyPosTabs({
      type:           "POS_BACKGROUND_TICK",
      reason:         "unshipped-badge",
      unshippedCount: res?.ok ? res.count : null,
    });
  } else if (alarm.name === ALARM_AUTO_SYNC_ONLINE) {
    await flushPendingSaleQueue({ interactive: false });
    await autoSyncOnlineSalesTask();
    await notifyPosTabs({
      type:   "POS_BACKGROUND_TICK",
      reason: "auto-sync",
    });
  }
}

chrome.runtime.onInstalled?.addListener(() => {
  registerBackgroundAlarms().catch(() => {});
  refreshUnshippedBadgeTask().catch(() => {});
});

chrome.runtime.onStartup?.addListener(() => {
  registerBackgroundAlarms().catch(() => {});
  refreshUnshippedBadgeTask().catch(() => {});
  flushPendingSaleQueue({ interactive: false }).catch(() => {});
});

chrome.alarms?.onAlarm?.addListener(alarm => {
  handleBackgroundAlarm(alarm).catch(err => {
    console.warn("[POS][Alarm] Handler error:", err?.message || err);
  });
});

chrome.runtime.onMessage?.addListener((msg, _sender, respond) => {
  if (!msg?.type) return false;

  if (msg.type === "GET_TCGP_SELLER_KEY") {
    resolveSellerKey()
      .then(sellerKey => respond({ sellerKey }))
      .catch(() => respond({ sellerKey: "" }));
    return true;
  }

  if (msg.type === "SET_UNSHIPPED_BADGE") {
    setUnshippedBadge(msg.count)
      .then(() => respond({ ok: true }))
      .catch(() => respond({ ok: false }));
    return true;
  }

  if (msg.type === "FLUSH_SHEETS_QUEUE") {
    flushPendingSaleQueue({ interactive: false })
      .then(res => respond(res))
      .catch(err => respond({ ok: false, error: err?.message || "" }));
    return true;
  }

  if (msg.type === "ENSURE_BACKGROUND_ALARMS") {
    registerBackgroundAlarms()
      .then(() => respond({ ok: true }))
      .catch(() => respond({ ok: false }));
    return true;
  }

  // Exchange a Shopify OAuth authorization code for an access token.
  // We do this in the service worker so the POST is fully CORS-exempt.
  if (msg.type === "SHOPIFY_EXCHANGE_TOKEN") {
    const { shop, clientId, clientSecret, code } = msg;
    if (!shop || !clientId || !clientSecret || !code) {
      respond({ error: "Missing required fields for token exchange" });
      return true;
    }
    fetch(`https://${shop}/admin/oauth/access_token`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      // expiring=1 is required — Shopify now mandates expiring offline tokens.
      body:    JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, expiring: 1 }),
    })
      .then(res => res.ok
        ? res.json()
        : res.json().then(j => Promise.reject(new Error(j?.error_description || j?.error || `HTTP ${res.status}`)))
      )
      .then(data => {
        if (!data?.access_token) throw new Error("No access_token in response");
        respond({
          accessToken:           data.access_token,
          refreshToken:          data.refresh_token          || "",
          expiresIn:             data.expires_in             || 3600,
          refreshTokenExpiresIn: data.refresh_token_expires_in || 7776000,
          scope:                 data.scope                  || "",
        });
      })
      .catch(err => respond({ error: err.message || String(err) }));
    return true;
  }

  if (msg.type === "SHOPIFY_REFRESH_TOKEN") {
    const { shop, clientId, clientSecret, refreshToken } = msg;
    if (!shop || !clientId || !clientSecret || !refreshToken) {
      respond({ error: "Missing required fields for token refresh" });
      return true;
    }
    fetch(`https://${shop}/admin/oauth/access_token`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({
        client_id:     clientId,
        client_secret: clientSecret,
        grant_type:    "refresh_token",
        refresh_token: refreshToken,
      }),
    })
      .then(res => {
        if (res.status === 401) {
          return res.json().then(j =>
            Promise.reject(new Error(j?.error_description || j?.error || "invalid_request"))
          );
        }
        return res.ok
          ? res.json()
          : res.json().then(j => Promise.reject(new Error(j?.error_description || j?.error || `HTTP ${res.status}`)));
      })
      .then(data => {
        if (!data?.access_token) throw new Error("No access_token in refresh response");
        respond({
          accessToken:           data.access_token,
          refreshToken:          data.refresh_token          || "",
          expiresIn:             data.expires_in             || 3600,
          refreshTokenExpiresIn: data.refresh_token_expires_in || 7776000,
        });
      })
      .catch(err => respond({ error: err.message || String(err) }));
    return true;
  }

  // ── Order Notes (content script on sellerportal.tcgplayer.com/orders) ────
  if (msg.type === "GET_ORDER_NOTES") {
    (async () => {
      try {
        await loadSavedSheetConfig();
        const token = await getAuthToken(false);
        const notes = await readOrderNotes(token);
        respond({ ok: true, notes });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (msg.type === "SAVE_ORDER_NOTE") {
    const { orderId, note, rowIndex = null } = msg;
    if (!orderId || !note) {
      respond({ ok: false, error: "Missing orderId or note" });
      return true;
    }
    (async () => {
      try {
        await loadSavedSheetConfig();
        const token = await getAuthToken(false);
        await upsertOrderNote(orderId, note, token, rowIndex);
        respond({ ok: true });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (msg.type === "DELETE_ORDER_NOTE") {
    const { rowIndex } = msg;
    if (!rowIndex) {
      respond({ ok: false, error: "Missing rowIndex" });
      return true;
    }
    (async () => {
      try {
        await loadSavedSheetConfig();
        const token = await getAuthToken(false);
        await deleteOrderNote(rowIndex, token);
        respond({ ok: true });
      } catch (err) {
        respond({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  return false;
});

chrome.action?.onClicked?.addListener(async () => {
  const url = chrome.runtime.getURL("public/pos.html");
  const existing = await chrome.tabs.query({ url });
  if (existing.length) {
    chrome.tabs.update(existing[0].id, { active: true });
    chrome.windows.update(existing[0].windowId, { focused: true });
  } else {
    chrome.tabs.create({ url });
  }
});
