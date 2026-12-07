// background.js — MV3 service worker for Magickal POS
// Handles POS tab opening, Seller Key lookup, toolbar badge for unshipped orders,
// Google Sheets write-retry queue flushing, and periodic background sync via chrome.alarms.

import { fetchUnshippedOrderCount } from "./api/ordersApi.js";
import { downloadLiveExportCSV } from "./api/pricingApi.js";
import { flushPendingSaleQueue, loadSavedSheetConfig } from "./ui/sheetsIntegration.js";
import { syncOnlineSalesAndSummary, syncInventoryAgeFromCsv } from "./ui/sheetsAnalytics.js";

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
    const cookie = await chrome.cookies.get({
      url:  "https://store.tcgplayer.com",
      name: "LastSeller",
    });
    return String(cookie?.value || "").trim();
  } catch {
    return "";
  }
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
  if (!sellerKey) return;
  const res = await fetchUnshippedOrderCount(sellerKey);
  if (res.ok) {
    await setUnshippedBadge(res.count);
  }
}

async function autoSyncOnlineSalesTask() {
  const sellerKey = await resolveSellerKey();
  if (sellerKey) {
    await loadSavedSheetConfig();
    try {
      await syncOnlineSalesAndSummary(sellerKey, {
        searchRange: "LastThreeMonths",
        interactive: false,
      });
    } catch (err) {
      console.warn("[POS][Alarm] Background online sales sync skipped/failed:", err?.message || err);
    }
  }

  try {
    const csv = await downloadLiveExportCSV();
    await syncInventoryAgeFromCsv(csv, { interactive: false });
  } catch (err) {
    console.warn("[POS][Alarm] Background inventory age sync skipped/failed:", err?.message || err);
  }
}

export async function handleBackgroundAlarm(alarm) {
  if (!alarm?.name) return;
  if (alarm.name === ALARM_RETRY_SHEETS) {
    await flushPendingSaleQueue({ interactive: false });
  } else if (alarm.name === ALARM_UNSHIPPED_BADGE) {
    await refreshUnshippedBadgeTask();
  } else if (alarm.name === ALARM_AUTO_SYNC_ONLINE) {
    await flushPendingSaleQueue({ interactive: false });
    await autoSyncOnlineSalesTask();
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
