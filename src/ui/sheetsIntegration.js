/**
 * sheetsIntegration.js
 * Google Sheets API helpers for the TCG POS Chrome extension.
 * Handles OAuth token management, sheet read/write, dynamic tab sheetId lookup,
 * header initialisation, and sale-record serialisation.
 */
import { fetchWithRetry } from "../api/httpHelpers.js";

/* ── Google Sheets config & write-retry queue ──────────────────────── */
const SHEET_ID_DEFAULT          = "135zI2id5QMKjwcY_UiB9h2D7AKC960VaaLRtihCmi9w";
const SHEET_TAB_DEFAULT         = "In-Store Sales";
const SHEET_ONLINE_TAB_DEFAULT  = "Online Sales";
const SHEET_SUMMARY_TAB_DEFAULT = "Summary";
const CREDIT_TAB_DEFAULT        = "Store Credit";
const CUSTOMERS_TAB_DEFAULT     = "Customers";
const BUYS_TAB_DEFAULT          = "Card Buys";
const SHOPIFY_SYNC_TAB          = "Shopify Sync";
const SHOPIFY_SYNC_COLS         = ["Sale ID", "Shopify Order #", "Synced At", "Shopify Order ID"];
export const SHEETS_RETRY_QUEUE_KEY = "posSheetsRetryQueue";
/** Convert a 1-based column number to a Sheets column letter (e.g. 13 → "M"). */
function colLetter(n) {
  let s = "";
  while (n > 0) {
    n--;
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

const SHEET_COLS = [
  "Date", "Sale ID", "Card", "Set", "Set Name", "#",
  "Foil", "Condition", "Qty", "Unit Price", "Line Total", "SKU",
  "Credit", "Tax", "Sale Total", "Customer ID",
];
const BUY_SHEET_COLS = [
  "Date", "Buy ID", "Card", "Set", "Set Name", "#",
  "Foil", "Condition", "Qty", "Market Price", "Cash Offer", "Credit Offer", "SKU",
  "Payout Method", "Customer",
];
// Customer ID column added; old 7-column rows are detected and read as legacy format.
export const CREDIT_COLS   = ["Date", "Customer ID", "Type", "Amount", "Sale ID", "Note"];
export const CUSTOMER_COLS = ["Customer ID", "Name", "Phone", "Email", "Notes", "Created", "Disabled"];

// Runtime-configurable — updated from settings via setSheetConfig()
let _sheetId               = SHEET_ID_DEFAULT;
let _sheetTab              = SHEET_TAB_DEFAULT;
let _onlineTab             = SHEET_ONLINE_TAB_DEFAULT;
let _summaryTab            = SHEET_SUMMARY_TAB_DEFAULT;
let _creditTab             = CREDIT_TAB_DEFAULT;
let _customersTab            = CUSTOMERS_TAB_DEFAULT;
let _buysTab                 = BUYS_TAB_DEFAULT;
let _headerEnsured            = false;
let _creditHeaderEnsured      = false;
let _customersHeaderEnsured   = false;
let _buysHeaderEnsured        = false;
let _orderNotesHeaderEnsured  = false;
let _settingsTabEnsuredSheetId = "";
const _numericSheetIdCache = new Map();
let _flushPromise = null;

export function quoteSheetTab(tabName) {
  return `'${String(tabName || SHEET_TAB_DEFAULT).replace(/'/g, "''")}'`;
}

/** Load persisted Spreadsheet ID and tab names from chrome.storage.local (if set). */
export async function loadSavedSheetConfig() {
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      const stored = await chrome.storage.local.get([
        "posSheetId", "posSheetTab", "posSheetOnlineTab", "posSheetSummaryTab",
        "posSheetCreditTab", "posSheetCustomersTab", "posSheetBuysTab",
      ]);
      let tab = stored?.posSheetTab;
      if (tab === "Sheet1") {
        tab = SHEET_TAB_DEFAULT;
        chrome.storage.local.set({ posSheetTab: SHEET_TAB_DEFAULT }).catch(() => {});
      }
      if (stored?.posSheetId || tab || stored?.posSheetOnlineTab ||
          stored?.posSheetSummaryTab || stored?.posSheetCreditTab ||
          stored?.posSheetCustomersTab || stored?.posSheetBuysTab) {
        setSheetConfig(stored.posSheetId || _sheetId, tab || _sheetTab, {
          onlineTab:    stored.posSheetOnlineTab    || _onlineTab,
          summaryTab:   stored.posSheetSummaryTab   || _summaryTab,
          creditTab:    stored.posSheetCreditTab    || _creditTab,
          customersTab: stored.posSheetCustomersTab || _customersTab,
          buysTab:      stored.posSheetBuysTab      || _buysTab,
        });
      }
    }
  } catch { /* storage unavailable */ }
  return getSheetConfig();
}

/** Update the spreadsheet ID and tab names at runtime (called from settings). */
export function setSheetConfig(id, tab, { onlineTab, summaryTab, creditTab, customersTab, buysTab } = {}) {
  _sheetId  = (id  || "").trim() || SHEET_ID_DEFAULT;
  _sheetTab = (tab || "").trim() || SHEET_TAB_DEFAULT;
  if (onlineTab !== undefined) {
    _onlineTab = String(onlineTab || "").trim() || SHEET_ONLINE_TAB_DEFAULT;
  }
  if (summaryTab !== undefined) {
    _summaryTab = String(summaryTab || "").trim() || SHEET_SUMMARY_TAB_DEFAULT;
  }
  if (creditTab !== undefined) {
    const next = String(creditTab || "").trim() || CREDIT_TAB_DEFAULT;
    if (next !== _creditTab) _creditHeaderEnsured = false;
    _creditTab = next;
  }
  if (customersTab !== undefined) {
    const next = String(customersTab || "").trim() || CUSTOMERS_TAB_DEFAULT;
    if (next !== _customersTab) _customersHeaderEnsured = false;
    _customersTab = next;
  }
  if (buysTab !== undefined) {
    const next = String(buysTab || "").trim() || BUYS_TAB_DEFAULT;
    if (next !== _buysTab) _buysHeaderEnsured = false;
    _buysTab = next;
  }
  _headerEnsured = false;
  _orderNotesHeaderEnsured = false;
  _settingsTabEnsuredSheetId = "";
}

/** Return the current Sheets config (id, tabs, and factory defaults). */
export function getSheetConfig() {
  return {
    id:                  _sheetId,
    tab:                 _sheetTab,
    onlineTab:           _onlineTab,
    summaryTab:          _summaryTab,
    creditTab:           _creditTab,
    customersTab:        _customersTab,
    buysTab:             _buysTab,
    defaultId:           SHEET_ID_DEFAULT,
    defaultTab:          SHEET_TAB_DEFAULT,
    defaultOnlineTab:    SHEET_ONLINE_TAB_DEFAULT,
    defaultSummaryTab:   SHEET_SUMMARY_TAB_DEFAULT,
    defaultCreditTab:    CREDIT_TAB_DEFAULT,
    defaultCustomersTab: CUSTOMERS_TAB_DEFAULT,
    defaultBuysTab:      BUYS_TAB_DEFAULT,
  };
}

/** Obtain a Google OAuth token silently; throws if not yet authorized. */
export function getAuthToken(interactive = false) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken(
      { interactive, scopes: ["https://www.googleapis.com/auth/spreadsheets"] },
      token => {
        const err = chrome.runtime.lastError?.message;
        if (err || !token) reject(new Error(err || "No token"));
        else resolve(token);
      }
    );
  });
}

/** Evict the stale cached token then get a fresh one interactively. */
export async function refreshAuthToken() {
  _headerEnsured = false;
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({
      interactive: false,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    }, old => {
      const evict = old
        ? cb => chrome.identity.removeCachedAuthToken({ token: old }, cb)
        : cb => cb();
      evict(() => {
        chrome.identity.getAuthToken({
          interactive: true,
          scopes: ["https://www.googleapis.com/auth/spreadsheets"],
        }, token => {
          const err = chrome.runtime.lastError?.message;
          if (err || !token) reject(new Error(err || "No token"));
          else resolve(token);
        });
      });
    });
  });
}

/**
 * Resolve the numeric sheetId for any named tab, caching all tabs from the
 * same metadata response so subsequent calls for different tabs are free.
 */
async function resolveNumericTabId(tabName, token) {
  const cacheKey = `${_sheetId}|${tabName}`;
  if (_numericSheetIdCache.has(cacheKey)) return _numericSheetIdCache.get(cacheKey);

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}`
    + `?fields=sheets.properties(sheetId,title)`;
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` } },
    { timeoutMs: 12_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets metadata HTTP ${resp.status}`);
  // Cache every tab from this single metadata fetch
  for (const sheet of (await resp.json()).sheets || []) {
    const title = sheet.properties?.title;
    const id    = sheet.properties?.sheetId;
    if (title != null && id != null) {
      _numericSheetIdCache.set(`${_sheetId}|${title}`, Number(id));
    }
  }
  const numId = _numericSheetIdCache.get(cacheKey);
  if (numId == null) throw new Error(`Tab "${tabName}" not found in spreadsheet`);
  return numId;
}

/** Convenience wrapper — resolves the numeric id for the in-store sales tab. */
async function resolveNumericSheetId(token) {
  return resolveNumericTabId(_sheetTab, token);
}

/** Low-level append: POST rows to a named tab, return rows written. */
async function sheetsAppendToTab(rows, tabName, token, { valueInputOption = "USER_ENTERED" } = {}) {
  if (!rows.length) return 0;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + `${encodeURIComponent(quoteSheetTab(tabName))}:append?valueInputOption=${valueInputOption}&insertDataOption=INSERT_ROWS`;
  const resp = await fetchWithRetry(
    url,
    {
      method:  "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body:    JSON.stringify({ values: rows }),
    },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
  return (await resp.json()).updates?.updatedRows ?? rows.length;
}

/** Low-level append: POST rows to the configured in-store tab, return rows written. */
async function sheetsAppend(rows, token) {
  return sheetsAppendToTab(rows, _sheetTab, token);
}

/** Read all data rows from any named tab (skips header). Returns array of row arrays. */
export async function sheetsReadTab(tabName, token, { allowMissing = false } = {}) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(quoteSheetTab(tabName))
    + "?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING";
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` }, cache: "no-store" },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (allowMissing && resp.status === 400) return [];
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
  const rows = (await resp.json()).values || [];
  if (rows.length && (rows[0][0] === "Date" || rows[0][0] === "Customer ID")) return rows.slice(1);
  return rows;
}

/** Read all data rows from the configured in-store sheet tab (skips header). */
export async function sheetsReadAll(token) {
  return sheetsReadTab(_sheetTab, token);
}

/**
 * Lightweight connectivity check: verify the spreadsheet ID is accessible
 * and the named tab exists, without reading all data.
 */
export async function testSheetConnection(id, tab, token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}`
            + `?fields=properties.title,sheets.properties(sheetId,title,hidden)`;
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` } },
    { timeoutMs: 12_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (resp.status === 404) throw Object.assign(new Error("Spreadsheet not found"), { status: 404 });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  const sheets = data.sheets || [];
  const tabs = sheets.map(s => s.properties?.title || "").filter(Boolean);
  const visibleTabs = sheets
    .filter(s => !s.properties?.hidden)
    .map(s => s.properties?.title || "")
    .filter(Boolean);
  const targetTab = tab || SHEET_TAB_DEFAULT;
  const matched = sheets.find(s => s.properties?.title === targetTab);
  if (matched?.properties?.sheetId != null) {
    _numericSheetIdCache.set(`${id}|${targetTab}`, Number(matched.properties.sheetId));
  }
  return {
    title:    data.properties?.title || "Untitled",
    tabs,
    visibleTabs,
    tabFound: tabs.includes(targetTab),
  };
}

/** Fetches the spreadsheet title and all visible tab names. */
export async function fetchVisibleSheetTabs(id, token) {
  const info = await testSheetConnection(id || _sheetId, _sheetTab, token);
  return {
    title:       info.title,
    visibleTabs: info.visibleTabs,
    tabs:        info.tabs,
  };
}

/**
 * Write the header row if A1 is empty. Runs at most once per page load
 * (session-scoped flag), and only if A1 is actually empty.
 */
async function ensureSheetsHeader(token) {
  if (_headerEnsured) return;
  // Read the full header row so we can detect partially-written headers.
  const headerRange = `${quoteSheetTab(_sheetTab)}!A1:${colLetter(SHEET_COLS.length)}1`;
  const url  = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(headerRange);
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` } },
    { timeoutMs: 12_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (resp.status === 400) {
    await addSheetTab(_sheetTab, token);
    await sheetsAppend([SHEET_COLS], token);
    _headerEnsured = true;
    return;
  }
  if (resp.ok) {
    const existing = (await resp.json()).values?.[0] || [];
    if (existing[0]?.toString().trim() === "Date") {
      if (existing.length >= SHEET_COLS.length) {
        // Header is complete — nothing to do.
        _headerEnsured = true;
        return;
      }
      // Header exists but is missing trailing columns — patch just the missing ones.
      const firstMissingCol = existing.length; // 0-based index
      const missingHeaders  = SHEET_COLS.slice(firstMissingCol);
      const patchRange = `${quoteSheetTab(_sheetTab)}!${colLetter(firstMissingCol + 1)}1:${colLetter(SHEET_COLS.length)}1`;
      const patchUrl   = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
        + `${encodeURIComponent(patchRange)}?valueInputOption=USER_ENTERED`;
      await fetchWithRetry(
        patchUrl,
        {
          method:  "PUT",
          headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
          body:    JSON.stringify({ range: patchRange, majorDimension: "ROWS", values: [missingHeaders] }),
        },
        { timeoutMs: 12_000, maxRetries: 1 }
      );
      _headerEnsured = true;
      return;
    }
  }
  await sheetsAppend([SHEET_COLS], token);
  _headerEnsured = true;
}

/** Write the credit ledger header row if A1 is empty (runs at most once per session/tab-change). */
async function ensureCreditHeader(token) {
  if (_creditHeaderEnsured) return;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(`${quoteSheetTab(_creditTab)}!A1`);
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` } },
    { timeoutMs: 12_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (resp.status === 400) {
    await addSheetTab(_creditTab, token);
    await sheetsAppendToTab([CREDIT_COLS], _creditTab, token);
    _creditHeaderEnsured = true;
    return;
  }
  if (resp.ok) {
    const a1 = ((await resp.json()).values?.[0]?.[0] || "").toString().trim();
    if (a1 === "Date") { _creditHeaderEnsured = true; return; }
  }
  await sheetsAppendToTab([CREDIT_COLS], _creditTab, token);
  _creditHeaderEnsured = true;
}

/** Write or patch the customers header row, adding any missing trailing columns. */
async function ensureCustomersHeader(token) {
  if (_customersHeaderEnsured) return;
  const headerRange = `${quoteSheetTab(_customersTab)}!A1:${colLetter(CUSTOMER_COLS.length)}1`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(headerRange);
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` }, cache: "no-store" },
    { timeoutMs: 12_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (resp.status === 400) {
    await addSheetTab(_customersTab, token);
    await sheetsAppendToTab([CUSTOMER_COLS], _customersTab, token);
    _customersHeaderEnsured = true;
    return;
  }
  if (resp.ok) {
    const existing = (await resp.json()).values?.[0] || [];
    if (existing[0]?.toString().trim() === "Customer ID") {
      if (existing.length >= CUSTOMER_COLS.length) {
        _customersHeaderEnsured = true;
        return;
      }
      // Patch missing trailing columns
      const firstMissingCol = existing.length;
      const missingHeaders  = CUSTOMER_COLS.slice(firstMissingCol);
      const patchRange = `${quoteSheetTab(_customersTab)}!${colLetter(firstMissingCol + 1)}1:${colLetter(CUSTOMER_COLS.length)}1`;
      const patchUrl   = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
        + `${encodeURIComponent(patchRange)}?valueInputOption=USER_ENTERED`;
      await fetchWithRetry(
        patchUrl,
        {
          method:  "PUT",
          headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
          body:    JSON.stringify({ range: patchRange, majorDimension: "ROWS", values: [missingHeaders] }),
        },
        { timeoutMs: 12_000, maxRetries: 1 }
      );
      _customersHeaderEnsured = true;
      return;
    }
  }
  await sheetsAppendToTab([CUSTOMER_COLS], _customersTab, token);
  _customersHeaderEnsured = true;
}

/** Convert a sale record into sheet row arrays (one per line item). */
export function saleToRows(record) {
  const dateStr = new Date(record.ts).toLocaleString("en-US", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: true,
  });
  const credit = record.credit != null ? +Number(record.credit).toFixed(2) : 0;
  const tax    = record.tax    != null ? +Number(record.tax).toFixed(2)    : 0;
  const total  = record.total  != null ? +Number(record.total).toFixed(2)  : 0;

  return record.items.map((item, idx) => [
    dateStr, String(record.id),
    item.name, item.set || "", item.setName || "", item.num || "",
    item.foilType || "", item.condition || "",
    item.qty, item.unitPrice,
    parseFloat((item.unitPrice * item.qty).toFixed(2)),
    item.sku || "",
    // Append sale-level credit/tax/total/customer on the first line of each sale
    // (100% backwards-compatible with existing shorter sheets)
    idx === 0 ? credit                   : "",
    idx === 0 ? tax                      : "",
    idx === 0 ? total                    : "",
    idx === 0 ? (record.customerId || "") : "",
  ]);
}

/** Returns queued Google Sheets records (sales, credit entries, buys) waiting for retry. */
export async function getPendingSaleQueue() {
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      const stored = await chrome.storage.local.get(SHEETS_RETRY_QUEUE_KEY);
      const list = stored?.[SHEETS_RETRY_QUEUE_KEY];
      return Array.isArray(list) ? list.filter(item => {
        if (!item || typeof item !== "object") return false;
        if (item.kind === "credit") return Boolean(item?.entry?.customerId && item?.entry?.type);
        if (item.kind === "buy")    return Boolean(item?.buyId && Array.isArray(item.items) && item.items.length);
        return Boolean(item?.record?.id && Array.isArray(item.record.items));
      }) : [];
    }
  } catch { /* storage unavailable */ }
  return [];
}

async function savePendingSaleQueue(queue) {
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      if (queue.length > 0) {
        await chrome.storage.local.set({ [SHEETS_RETRY_QUEUE_KEY]: queue });
      } else {
        await chrome.storage.local.remove(SHEETS_RETRY_QUEUE_KEY);
      }
      return true;
    }
  } catch { /* storage unavailable */ }
  return false;
}

/** Enqueues a failed sale record locally so background alarms or re-auth can retry it. */
export async function enqueueFailedSale(record, reason = "") {
  if (!record?.id || !Array.isArray(record.items) || !record.items.length) return false;
  const queue = await getPendingSaleQueue();
  const idStr = String(record.id);
  if (queue.some(item => String(item?.record?.id) === idStr)) return true;
  queue.push({
    record,
    queuedAt:  Date.now(),
    attempts:  0,
    lastError: String(reason || ""),
  });
  return savePendingSaleQueue(queue);
}

/**
 * Append a single sale record to the sheet.
 * If auth is missing or the request fails, queues the record locally for automatic retry.
 */
export async function appendSaleToSheets(record) {
  let token;
  try { token = await getAuthToken(false); }
  catch {
    await enqueueFailedSale(record, "Not authorized");
    return { ok: false, noAuth: true, queued: true };
  }
  try {
    await ensureSheetsHeader(token);
    await sheetsAppend(saleToRows(record), token);
    return { ok: true, queued: false };
  } catch (err) {
    await enqueueFailedSale(record, err?.message || "Sheets write failed");
    if (err.status === 401) {
      chrome.identity?.removeCachedAuthToken?.({ token }, () => {});
      return { ok: false, needsReauth: true, queued: true };
    }
    return { ok: false, queued: true, error: err?.message || "Sheets write failed" };
  }
}

/** Enqueues a failed store-credit ledger entry for automatic retry. */
export async function enqueueFailedCreditEntry(entry, reason = "") {
  if (!entry?.customerId || !entry?.type) return false;
  const queue = await getPendingSaleQueue();
  const dedupKey = `${entry.customerId}|${entry.type}|${entry.saleId || ""}|${Number(entry.amount || 0).toFixed(2)}`;
  if (queue.some(item =>
    item.kind === "credit" &&
    `${item.entry.customerId}|${item.entry.type}|${item.entry.saleId || ""}|${Number(item.entry.amount || 0).toFixed(2)}` === dedupKey
  )) return true;
  queue.push({
    kind:      "credit",
    entry:     { ...entry, ts: entry.ts || Date.now() },
    queuedAt:  Date.now(),
    attempts:  0,
    lastError: String(reason || ""),
  });
  return savePendingSaleQueue(queue);
}

/** Enqueues a failed buy transaction for automatic retry. */
export async function enqueueFailedBuy(
  enrichedItems,
  { buyId = "", cashRate = 0.55, creditRate = 0.70, payoutMethod = "cash", customerName = "" } = {},
  reason = ""
) {
  if (!buyId || !Array.isArray(enrichedItems) || !enrichedItems.length) return false;
  const queue = await getPendingSaleQueue();
  const idStr = String(buyId);
  if (queue.some(item => item.kind === "buy" && String(item.buyId) === idStr)) return true;
  queue.push({
    kind:         "buy",
    buyId:        idStr,
    cashRate,
    creditRate,
    payoutMethod,
    customerName,
    items:        enrichedItems,
    queuedAt:     Date.now(),
    attempts:     0,
    lastError:    String(reason || ""),
  });
  return savePendingSaleQueue(queue);
}

function buildBuyRows(enrichedItems, buyId, dateStr, { payoutMethod = "cash", customerName = "" } = {}) {
  const payoutLabel = String(payoutMethod || "").toLowerCase().includes("credit") ? "Store Credit" : "Cash";
  return enrichedItems.map(item => [
    dateStr,
    String(buyId        || ""),
    String(item.name    || ""),
    String(item.set     || ""),
    String(item.setName || ""),
    String(item.num     || ""),
    String(item.foilType   || "Normal"),
    String(item.condition  || "Near Mint"),
    Number(item.qty)       || 1,
    +Number(item.marketPrice || 0).toFixed(2),
    +Number(item.cashOffer   || 0).toFixed(2),
    +Number(item.creditOffer || 0).toFixed(2),
    item.sku > 0 ? item.sku : "",
    payoutLabel,
    String(customerName || ""),
  ]);
}

function formatSheetTimestamp(ts = Date.now()) {
  return new Date(ts).toLocaleString("en-US", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: true,
  });
}

/**
 * Flushes any locally queued in-store sales, store credit entries, and card buys
 * to Google Sheets, deduplicating against existing IDs to avoid duplicate rows.
 */
export async function flushPendingSaleQueue({ interactive = false } = {}) {
  if (_flushPromise) return _flushPromise;

  _flushPromise = (async () => {
    const queue = await getPendingSaleQueue();
    if (!queue.length) {
      return { ok: true, flushed: 0, remaining: 0, needsReauth: false };
    }

    await loadSavedSheetConfig();

    let token;
    try {
      token = await getAuthToken(interactive);
    } catch {
      return { ok: false, flushed: 0, remaining: queue.length, needsReauth: true };
    }

    const salesQueue  = queue.filter(item => !item.kind || item.kind === "sale");
    const creditQueue = queue.filter(item => item.kind === "credit");
    const buyQueue    = queue.filter(item => item.kind === "buy");

    let flushed = 0;
    const remainingQueue = [];
    let needsReauth = false;

    const pushRemainingFrom = (arr, startIdx, reason) => {
      for (let j = startIdx; j < arr.length; j++) {
        const rem = arr[j];
        remainingQueue.push(j === startIdx
          ? { ...rem, attempts: (rem.attempts || 0) + 1, lastError: reason }
          : rem);
      }
    };

    try {
      // 1. Flush in-store sales
      if (salesQueue.length) {
        await ensureSheetsHeader(token);
        const idsUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
          + encodeURIComponent(`${quoteSheetTab(_sheetTab)}!B2:B`);
        const idsResp = await fetchWithRetry(
          idsUrl,
          { headers: { "Authorization": `Bearer ${token}` } },
          { timeoutMs: 12_000, maxRetries: 1 }
        );
        if (idsResp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });

        const existingIds = new Set();
        if (idsResp.ok) {
          const vals = (await idsResp.json()).values || [];
          for (const r of vals) {
            const val = String(r?.[0] || "").trim();
            if (val) existingIds.add(val);
          }
        }

        for (let i = 0; i < salesQueue.length; i++) {
          const entry = salesQueue[i];
          const saleId = String(entry.record.id);
          if (existingIds.has(saleId)) { flushed++; continue; }
          try {
            // eslint-disable-next-line no-await-in-loop
            await sheetsAppend(saleToRows(entry.record), token);
            existingIds.add(saleId);
            flushed++;
          } catch (err) {
            if (err.status === 401) {
              chrome.identity?.removeCachedAuthToken?.({ token }, () => {});
              pushRemainingFrom(salesQueue, i, "Unauthorized");
              remainingQueue.push(...creditQueue, ...buyQueue);
              needsReauth = true;
              // eslint-disable-next-line no-await-in-loop
              await savePendingSaleQueue(remainingQueue);
              return { ok: false, flushed, remaining: remainingQueue.length, needsReauth: true };
            }
            remainingQueue.push({
              ...entry,
              attempts:  (entry.attempts || 0) + 1,
              lastError: err?.message || "Sheets write failed",
            });
          }
        }
      }

      // 2. Flush store credit entries
      if (creditQueue.length && !needsReauth) {
        try {
          await ensureCreditHeader(token);
          const credUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
            + encodeURIComponent(`${quoteSheetTab(_creditTab)}!B2:E`);
          const credResp = await fetchWithRetry(
            credUrl,
            { headers: { "Authorization": `Bearer ${token}` } },
            { timeoutMs: 12_000, maxRetries: 1 }
          );
          if (credResp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });

          const existingCreditKeys = new Set();
          if (credResp.ok) {
            const vals = (await credResp.json()).values || [];
            for (const r of vals) {
              const cid  = String(r?.[0] || "").trim();
              const typ  = String(r?.[1] || "").trim();
              const sId  = String(r?.[3] || "").trim();
              if (cid && typ && sId) existingCreditKeys.add(`${cid}|${typ}|${sId}`);
            }
          }

          for (let i = 0; i < creditQueue.length; i++) {
            const item = creditQueue[i];
            const e = item.entry;
            const key = e.saleId ? `${e.customerId}|${e.type}|${e.saleId}` : "";
            if (key && existingCreditKeys.has(key)) { flushed++; continue; }
            try {
              const row = [
                formatSheetTimestamp(e.ts || item.queuedAt),
                String(e.customerId || ""),
                String(e.type || "Issue"),
                +Number(e.amount || 0).toFixed(2),
                String(e.saleId || ""),
                String(e.note || ""),
              ];
              // eslint-disable-next-line no-await-in-loop
              await sheetsAppendToTab([row], _creditTab, token, { valueInputOption: "RAW" });
              if (key) existingCreditKeys.add(key);
              flushed++;
            } catch (err) {
              if (err.status === 401) {
                chrome.identity?.removeCachedAuthToken?.({ token }, () => {});
                pushRemainingFrom(creditQueue, i, "Unauthorized");
                remainingQueue.push(...buyQueue);
                needsReauth = true;
                // eslint-disable-next-line no-await-in-loop
                await savePendingSaleQueue(remainingQueue);
                return { ok: false, flushed, remaining: remainingQueue.length, needsReauth: true };
              }
              remainingQueue.push({
                ...item,
                attempts:  (item.attempts || 0) + 1,
                lastError: err?.message || "Sheets credit write failed",
              });
            }
          }
        } catch (err) {
          if (err.status === 401) throw err;
          remainingQueue.push(...creditQueue.map(it => ({
            ...it,
            attempts:  (it.attempts || 0) + 1,
            lastError: err?.message || "Sheets credit tab error",
          })));
        }
      }

      // 3. Flush card buy records
      if (buyQueue.length && !needsReauth) {
        try {
          await ensureBuysHeader(token);
          const buysUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
            + encodeURIComponent(`${quoteSheetTab(_buysTab)}!B2:B`);
          const buysResp = await fetchWithRetry(
            buysUrl,
            { headers: { "Authorization": `Bearer ${token}` } },
            { timeoutMs: 12_000, maxRetries: 1 }
          );
          if (buysResp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });

          const existingBuyIds = new Set();
          if (buysResp.ok) {
            const vals = (await buysResp.json()).values || [];
            for (const r of vals) {
              const val = String(r?.[0] || "").trim();
              if (val) existingBuyIds.add(val);
            }
          }

          for (let i = 0; i < buyQueue.length; i++) {
            const item = buyQueue[i];
            const bId = String(item.buyId);
            if (existingBuyIds.has(bId)) { flushed++; continue; }
            try {
              const rows = buildBuyRows(item.items, bId, formatSheetTimestamp(item.queuedAt), {
                payoutMethod: item.payoutMethod || "cash",
                customerName: item.customerName || "",
              });
              // eslint-disable-next-line no-await-in-loop
              await sheetsAppendToTab(rows, _buysTab, token, { valueInputOption: "RAW" });
              existingBuyIds.add(bId);
              flushed++;
            } catch (err) {
              if (err.status === 401) {
                chrome.identity?.removeCachedAuthToken?.({ token }, () => {});
                pushRemainingFrom(buyQueue, i, "Unauthorized");
                needsReauth = true;
                // eslint-disable-next-line no-await-in-loop
                await savePendingSaleQueue(remainingQueue);
                return { ok: false, flushed, remaining: remainingQueue.length, needsReauth: true };
              }
              remainingQueue.push({
                ...item,
                attempts:  (item.attempts || 0) + 1,
                lastError: err?.message || "Sheets buy write failed",
              });
            }
          }
        } catch (err) {
          if (err.status === 401) throw err;
          remainingQueue.push(...buyQueue.map(it => ({
            ...it,
            attempts:  (it.attempts || 0) + 1,
            lastError: err?.message || "Sheets buys tab error",
          })));
        }
      }

      await savePendingSaleQueue(remainingQueue);
      return {
        ok:          remainingQueue.length === 0,
        flushed,
        remaining:   remainingQueue.length,
        needsReauth: false,
      };
    } catch (err) {
      if (err.status === 401) {
        chrome.identity?.removeCachedAuthToken?.({ token }, () => {});
        return { ok: false, flushed, remaining: queue.length, needsReauth: true };
      }
      return { ok: false, flushed, remaining: queue.length, needsReauth: false, error: err?.message || "" };
    }
  })();

  try {
    return await _flushPromise;
  } finally {
    _flushPromise = null;
  }
}

/**
 * Delete specific rows from the configured tab by their 1-based row numbers.
 * Dynamically resolves the numeric sheetId of `_sheetTab` (never hardcodes 0).
 */
export async function sheetsDeleteRows(rowNums, token) {
  if (!rowNums.length) return;
  const numericSheetId = await resolveNumericSheetId(token);
  const sorted = [...rowNums].sort((a, b) => b - a);
  const requests = sorted.map(rowNum => ({
    deleteDimension: {
      range: {
        sheetId:    numericSheetId,
        dimension:  "ROWS",
        startIndex: rowNum - 1, // 0-based inclusive
        endIndex:   rowNum,     // 0-based exclusive
      }
    }
  }));
  const url  = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}:batchUpdate`;
  const resp = await fetchWithRetry(
    url,
    {
      method:  "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body:    JSON.stringify({ requests }),
    },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets batchUpdate HTTP ${resp.status}`);
}

/* ── Card Buys Ledger ──────────────────────────────────────────────── */

async function ensureBuysHeader(token) {
  if (_buysHeaderEnsured) return;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(`${quoteSheetTab(_buysTab)}!A1`);
  const resp = await fetchWithRetry(url, { headers: { "Authorization": `Bearer ${token}` } }, { timeoutMs: 12_000, maxRetries: 1 });
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (resp.status === 400) {
    await addSheetTab(_buysTab, token);
    await sheetsAppendToTab([BUY_SHEET_COLS], _buysTab, token);
    _buysHeaderEnsured = true;
    return;
  }
  const a1 = resp.ok ? ((await resp.json()).values?.[0]?.[0] || "").toString().trim() : "";
  if (a1 !== "Date") {
    await sheetsAppendToTab([BUY_SHEET_COLS], _buysTab, token);
  }
  _buysHeaderEnsured = true;
}

/**
 * Append one buy transaction (multiple rows, one per buy-list row) to the
 * "Card Buys" sheet tab.
 *
 * @param {Array}  enrichedItems - buy list rows enriched with marketPrice, cashOffer,
 *                                 creditOffer, and sku (computed in buyList.js).
 * @param {object} opts
 * @param {string} opts.buyId       - e.g. "BUY-20250101-123456"
 * @param {number} opts.cashRate    - e.g. 0.55
 * @param {number} opts.creditRate  - e.g. 0.70
 */
export async function appendBuyRecordsToSheets(
  enrichedItems,
  { buyId = "", cashRate: _cashRate = 0.55, creditRate: _creditRate = 0.70, payoutMethod = "cash", customerName = "" } = {}
) {
  await loadSavedSheetConfig();
  let token;
  try { token = await getAuthToken(false); }
  catch { throw Object.assign(new Error("Not authorized — sign in to Google Sheets"), { noAuth: true }); }
  await ensureBuysHeader(token);

  const rows = buildBuyRows(enrichedItems, buyId, formatSheetTimestamp(), { payoutMethod, customerName });
  await sheetsAppendToTab(rows, _buysTab, token, { valueInputOption: "RAW" });
}

/**
 * Attempts to append a buy transaction to Google Sheets, queuing it locally
 * for automatic retry on auth or transient errors.
 */
export async function appendBuyRecordsToSheetsWithRetry(enrichedItems, opts = {}) {
  try {
    await appendBuyRecordsToSheets(enrichedItems, opts);
    return { ok: true, queued: false };
  } catch (err) {
    await enqueueFailedBuy(enrichedItems, opts, err?.message || "Sheets buy write failed");
    if (err?.noAuth) return { ok: false, noAuth: true, queued: true };
    if (err?.status === 401) return { ok: false, needsReauth: true, queued: true };
    return { ok: false, queued: true, error: err?.message || "Sheets buy write failed" };
  }
}

/* ── Store Credit Ledger ───────────────────────────────────────────── */

/**
 * Append one entry to the Store Credit ledger tab (8-column format with Customer ID).
 * type: "Issue" | "Redeem" | "Adjust"  (Adjust amount may be negative)
 */
export async function appendCreditEntry({
  customerId = "", type, amount, saleId = "", note = "",
}) {
  const dateStr = formatSheetTimestamp();
  const row = [
    dateStr,
    String(customerId || ""),
    String(type   || "Issue"),
    +Number(amount || 0).toFixed(2),
    String(saleId || ""),
    String(note   || ""),
  ];
  let token;
  try { token = await getAuthToken(false); }
  catch { throw Object.assign(new Error("Not authorized — sign in to Google Sheets"), { noAuth: true }); }
  await ensureCreditHeader(token);
  await sheetsAppendToTab([row], _creditTab, token, { valueInputOption: "RAW" });
}

/**
 * Attempts to append a store-credit ledger entry, queuing it locally for
 * automatic retry on auth or transient Sheets errors.
 */
export async function appendCreditEntryWithRetry(entry) {
  try {
    await appendCreditEntry(entry);
    return { ok: true, queued: false };
  } catch (err) {
    await enqueueFailedCreditEntry(entry, err?.message || "Sheets credit write failed");
    if (err?.noAuth) return { ok: false, noAuth: true, queued: true };
    if (err?.status === 401) return { ok: false, needsReauth: true, queued: true };
    return { ok: false, queued: true, error: err?.message || "Sheets credit write failed" };
  }
}

const _CREDIT_TYPES = new Set(["Issue", "Redeem", "Adjust"]);

/**
 * Read all rows from the Store Credit ledger tab.
 * Handles three row formats transparently:
 *   Legacy  (7-col): Date | Name | Phone | Type | Amount | Sale ID | Note
 *   Middle  (8-col): Date | Customer ID | Customer Name | Phone | Type | Amount | Sale ID | Note
 *   Current (6-col): Date | Customer ID | Type | Amount | Sale ID | Note
 */
export async function readCreditLedger() {
  let token;
  try { token = await getAuthToken(false); }
  catch { throw Object.assign(new Error("Not authorized"), { noAuth: true }); }
  const rows = await sheetsReadTab(_creditTab, token, { allowMissing: true });
  return rows.map(r => {
    const hasCustomerId = /^C\d{10,}/.test(String(r[1] || "").trim());
    if (hasCustomerId) {
      // Distinguish current 6-col from middle 8-col by checking whether r[2] is a known type.
      // In 6-col rows r[2] is the type; in 8-col rows r[2] is a customer name.
      const isCurrent = _CREDIT_TYPES.has(String(r[2] || "").trim());
      if (isCurrent) {
        return {
          date:       String(r[0] || ""),
          customerId: String(r[1] || ""),
          name:       "",
          phone:      "",
          type:       String(r[2] || "Issue"),
          amount:     parseFloat(r[3]) || 0,
          saleId:     String(r[4] || ""),
          note:       String(r[5] || ""),
        };
      }
      // Middle 8-col format: Customer Name in r[2], Phone in r[3]
      return {
        date:       String(r[0] || ""),
        customerId: String(r[1] || ""),
        name:       String(r[2] || ""),
        phone:      String(r[3] || ""),
        type:       String(r[4] || "Issue"),
        amount:     parseFloat(r[5]) || 0,
        saleId:     String(r[6] || ""),
        note:       String(r[7] || ""),
      };
    }
    // Legacy 7-column format: Date | Name | Phone | Type | Amount | Sale ID | Note
    return {
      date:       String(r[0] || ""),
      customerId: "",
      name:       String(r[1] || ""),
      phone:      String(r[2] || ""),
      type:       String(r[3] || "Issue"),
      amount:     parseFloat(r[4]) || 0,
      saleId:     String(r[5] || ""),
      note:       String(r[6] || ""),
    };
  });
}

/**
 * Compute the running balance and matching entries for a customer.
 * Matches by Customer ID first, then falls back to name/phone.
 * "Adjust" entries are signed — positive adds credit, negative removes it.
 * @returns {{ balance: number, entries: Array }}
 */
export function computeCustomerBalance(ledger, name, phone, customerId = "") {
  const normId    = (customerId || "").trim();
  const normName  = (name  || "").trim().toLowerCase();
  const normPhone = (phone || "").replace(/\D/g, "");
  const entries   = ledger.filter(entry => {
    // If the entry carries a Customer ID, match only by ID — never by name/phone.
    // This prevents two customers sharing a phone number from bleeding into each other.
    if (entry.customerId) return normId && entry.customerId === normId;
    // Legacy entries (no Customer ID): fall back to name or phone matching.
    const eName  = entry.name.trim().toLowerCase();
    const ePhone = entry.phone.replace(/\D/g, "");
    const nameHit  = normName  && eName  === normName;
    const phoneHit = normPhone && ePhone && ePhone === normPhone;
    return nameHit || phoneHit;
  });
  let balance = 0;
  for (const entry of entries) {
    if (entry.type === "Issue")  balance += entry.amount;
    if (entry.type === "Redeem") balance -= entry.amount;
    if (entry.type === "Adjust") balance += entry.amount; // signed
  }
  return { balance: +balance.toFixed(2), entries };
}

/* ── Customer Profiles ─────────────────────────────────────────────── */

/** Generate a unique customer ID: "C" + 13-digit timestamp + 4-char random suffix. */
export function generateCustomerId() {
  return `C${Date.now()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

/**
 * Read all customer profiles from the Customers tab.
 * Returns { customers: Array<{id,name,phone,email,notes,created}>, rowMap: Map<id, sheetRowNumber> }
 * rowMap values are 1-based sheet row numbers (row 2 = first data row).
 */
export async function readCustomers() {
  let token;
  try { token = await getAuthToken(false); }
  catch { throw Object.assign(new Error("Not authorized"), { noAuth: true }); }
  const rows = await sheetsReadTab(_customersTab, token, { allowMissing: true });
  const customers = [];
  const rowMap    = new Map();
  rows.forEach((r, i) => {
    const id = String(r[0] || "").trim();
    if (!id) return;
    const rawDis = String(r[6] || "").trim().toLowerCase();
    customers.push({
      id,
      name:     String(r[1] || ""),
      phone:    String(r[2] || ""),
      email:    String(r[3] || ""),
      notes:    String(r[4] || ""),
      created:  String(r[5] || ""),
      disabled: Boolean(rawDis && !["0", "false", "no"].includes(rawDis)),
    });
    rowMap.set(id, i + 2); // +1 for header row, +1 for 1-based index
  });
  return { customers, rowMap };
}

/**
 * Append a new customer profile row and return the new customer object.
 */
export async function appendCustomer({ id, name, phone, email = "", notes = "" }) {
  let token;
  try { token = await getAuthToken(false); }
  catch { throw Object.assign(new Error("Not authorized"), { noAuth: true }); }
  await ensureCustomersHeader(token);
  const created = new Date().toLocaleDateString("en-US", { year: "numeric", month: "2-digit", day: "2-digit" });
  const row = [id, name || "", phone || "", email || "", notes || "", created];
  await sheetsAppendToTab([row], _customersTab, token, { valueInputOption: "RAW" });
  return { id, name: name || "", phone: phone || "", email: email || "", notes: notes || "", created };
}

/**
 * Update an existing customer row in the Customers sheet.
 * rowIndex is the 1-based sheet row number from readCustomers().rowMap.
 * Does NOT update the Created column (column F).
 */
export async function updateCustomerInSheet(customerId, { name, phone, email, notes }, rowIndex) {
  let token;
  try { token = await getAuthToken(false); }
  catch { throw Object.assign(new Error("Not authorized"), { noAuth: true }); }
  const rangeStr     = `${quoteSheetTab(_customersTab)}!A${rowIndex}:E${rowIndex}`;
  const rangeEncoded = encodeURIComponent(rangeStr);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/${rangeEncoded}?valueInputOption=USER_ENTERED`;
  const resp = await fetchWithRetry(
    url,
    {
      method:  "PUT",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body:    JSON.stringify({
        range:          rangeStr,
        majorDimension: "ROWS",
        values:         [[customerId, name || "", phone || "", email || "", notes || ""]],
      }),
    },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
}

/**
 * Set or clear the Disabled flag (column G) for a customer row.
 * rowIndex is the 1-based sheet row number from readCustomers().rowMap.
 */
export async function setCustomerDisabled(customerId, rowIndex, disabled) {
  let token;
  try { token = await getAuthToken(false); }
  catch { throw Object.assign(new Error("Not authorized"), { noAuth: true }); }
  const rangeStr     = `${quoteSheetTab(_customersTab)}!G${rowIndex}`;
  const rangeEncoded = encodeURIComponent(rangeStr);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/${rangeEncoded}?valueInputOption=USER_ENTERED`;
  const resp = await fetchWithRetry(
    url,
    {
      method:  "PUT",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body:    JSON.stringify({
        range:          rangeStr,
        majorDimension: "ROWS",
        values:         [[disabled ? "1" : ""]],
      }),
    },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
}

/* ── Shopify Sync tab ───────────────────────────────────────────────── */
//
// A lightweight tab that serves as the shared source of truth for which
// in-store sales have been pushed to Shopify.  All extension instances read
// and write this tab, so no two instances will create duplicate Shopify orders
// for the same sale.
//
// Tab name  : "Shopify Sync"
// Columns   : Sale ID | Shopify Order # | Synced At
//

let _shopifySyncHeaderEnsured = false;

/** Create a new sheet tab using the batchUpdate API. */
async function addSheetTab(tabName, token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}:batchUpdate`;
  const resp = await fetchWithRetry(
    url,
    {
      method:  "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body:    JSON.stringify({ requests: [{ addSheet: { properties: { title: tabName } } }] }),
    },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  // 400 here usually means the tab already exists (race condition) — treat as OK.
  if (!resp.ok && resp.status !== 400) throw new Error(`Sheets API HTTP ${resp.status} creating tab "${tabName}"`);
}

async function ensureShopifySyncHeader(token) {
  if (_shopifySyncHeaderEnsured) return;

  // Try to read A1 — tells us whether the tab exists and has the right header.
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(`${quoteSheetTab(SHOPIFY_SYNC_TAB)}!A1`);
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` } },
    { timeoutMs: 12_000, maxRetries: 1 }
  );

  if (resp.ok) {
    const a1 = ((await resp.json()).values?.[0]?.[0] || "").toString().trim();
    if (a1 === "Sale ID") { _shopifySyncHeaderEnsured = true; return; }
    // Tab exists but header is missing or wrong — write it now.
    await sheetsAppendToTab([SHOPIFY_SYNC_COLS], SHOPIFY_SYNC_TAB, token);
    _shopifySyncHeaderEnsured = true;
    return;
  }

  // 400 means the tab doesn't exist yet — create it, then write the header.
  if (resp.status === 400) {
    await addSheetTab(SHOPIFY_SYNC_TAB, token);
    await sheetsAppendToTab([SHOPIFY_SYNC_COLS], SHOPIFY_SYNC_TAB, token);
    _shopifySyncHeaderEnsured = true;
    return;
  }

  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  throw new Error(`Sheets API HTTP ${resp.status} reading "${SHOPIFY_SYNC_TAB}" tab`);
}

/**
 * Read all synced sale IDs from the "Shopify Sync" tab.
 * Returns a Map<saleId, shopifyOrderNumber> for the caller to use as a
 * deduplication set.  Missing or empty tab returns an empty Map.
 *
 * @param {string} token - Google OAuth access token
 * @returns {Promise<Map<string, string>>}
 */
/**
 * Read the Shopify Sync tab.
 * Returns Map<tcgOrderId, { shopifyOrderNum, syncedAt, shopifyOrderId }>.
 * shopifyOrderId (col 3) may be absent in older rows — will be empty string.
 */
export async function readShopifySyncedIds(token) {
  await ensureShopifySyncHeader(token);
  const rows = await sheetsReadTab(SHOPIFY_SYNC_TAB, token, { allowMissing: true });
  const map = new Map();
  for (const row of rows) {
    const saleId = String(row[0] ?? "").trim();
    if (saleId && saleId !== "Sale ID") {
      map.set(saleId, {
        shopifyOrderNum: String(row[1] ?? "").trim(),
        syncedAt:        String(row[2] ?? "").trim(),
        shopifyOrderId:  String(row[3] ?? "").trim(),
      });
    }
  }
  return map;
}

/**
 * Append one record to the "Shopify Sync" tab after a successful Shopify
 * order creation.
 *
 * @param {string}        saleId         - TCGplayer order # / POS sale ID
 * @param {string|number} orderNum       - Shopify display order number (e.g. 1023)
 * @param {string}        token
 * @param {string|number} [shopifyOrderId] - Shopify numeric order ID (for future deletes)
 */
export async function appendShopifySyncEntry(saleId, orderNum, token, shopifyOrderId = "") {
  await ensureShopifySyncHeader(token);
  const syncedAt = formatSheetTimestamp();
  await sheetsAppendToTab(
    [[String(saleId), String(orderNum), syncedAt, String(shopifyOrderId)]],
    SHOPIFY_SYNC_TAB, token
  );
}

/**
 * Clear all data rows from the "Shopify Sync" tab (keeps the header row).
 * Used by the "Reset Sync History" action so the next backfill re-pushes
 * all sales from scratch.
 *
 * @param {string} token - Google OAuth access token
 */
export async function clearShopifySyncRecords(token) {
  // Clear the whole tab, then re-write the header.
  const range = quoteSheetTab(SHOPIFY_SYNC_TAB);
  const clearUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + `${encodeURIComponent(range)}:clear`;
  const resp = await fetchWithRetry(
    clearUrl,
    {
      method:  "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body:    "{}",
    },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok && resp.status !== 400) throw new Error(`Sheets API HTTP ${resp.status}`);
  _shopifySyncHeaderEnsured = false; // force header re-write on next operation
  await ensureShopifySyncHeader(token);
}


/* ── Order Notes tab ─────────────────────────────────────────────────── */
//
// A per-order freeform notes tab on the seller's Google Spreadsheet.
// Injected into sellerportal.tcgplayer.com/orders by the content script.
//
// Tab name  : "Order Notes"
// Columns   : Order ID | Note | Updated At
//

const ORDER_NOTES_TAB  = "Order Notes";
const ORDER_NOTES_COLS = ["Order ID", "Note", "Updated At"];

/**
 * Ensure the "Order Notes" tab exists and has the correct header row.
 * Creates the tab on first use; runs at most once per setSheetConfig cycle.
 */
async function ensureOrderNotesHeader(token) {
  if (_orderNotesHeaderEnsured) return;

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(`${quoteSheetTab(ORDER_NOTES_TAB)}!A1`);
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` } },
    { timeoutMs: 12_000, maxRetries: 1 }
  );

  if (resp.ok) {
    const a1 = String((await resp.json()).values?.[0]?.[0] ?? "").trim();
    if (a1 === "Order ID") { _orderNotesHeaderEnsured = true; return; }
    // Tab exists but header is wrong or missing — write it now.
    await sheetsAppendToTab([ORDER_NOTES_COLS], ORDER_NOTES_TAB, token, { valueInputOption: "RAW" });
    _orderNotesHeaderEnsured = true;
    return;
  }
  if (resp.status === 400) {
    // Tab doesn't exist — create it then write the header.
    await addSheetTab(ORDER_NOTES_TAB, token);
    await sheetsAppendToTab([ORDER_NOTES_COLS], ORDER_NOTES_TAB, token, { valueInputOption: "RAW" });
    _orderNotesHeaderEnsured = true;
    return;
  }
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  throw new Error(`Sheets API HTTP ${resp.status} reading "${ORDER_NOTES_TAB}" tab`);
}

/**
 * Read all order notes.
 * Returns a plain object: { [orderId]: { note: string, rowIndex: number } }
 * rowIndex is 1-based (header occupies row 1, first data row = 2).
 *
 * @param {string} token - Google OAuth access token
 * @returns {Promise<Record<string, { note: string, rowIndex: number }>>}
 */
export async function readOrderNotes(token) {
  await ensureOrderNotesHeader(token);
  const rows = await sheetsReadTab(ORDER_NOTES_TAB, token, { allowMissing: true });

  // sheetsReadTab only strips headers whose first cell is "Date" or "Customer ID".
  // Strip the "Order ID" header manually when it's present.
  const dataRows = rows.length && String(rows[0]?.[0] ?? "").trim() === "Order ID"
    ? rows.slice(1)
    : rows;

  const result = {};
  dataRows.forEach((row, i) => {
    const orderId = String(row[0] ?? "").trim();
    const note    = String(row[1] ?? "").trim();
    if (orderId) {
      // rowIndex: i is 0-based within dataRows; +1 for the header row; +1 for 1-based index = i+2
      result[orderId] = { note, rowIndex: i + 2 };
    }
  });
  return result;
}

/**
 * Save or update a note for an order.
 * When rowIndex is provided the existing row is updated in-place (PUT).
 * Otherwise a new row is appended.
 *
 * @param {string}      orderId   - TCGplayer order number
 * @param {string}      noteText  - Note content (non-empty)
 * @param {string}      token     - Google OAuth access token
 * @param {number|null} rowIndex  - 1-based sheet row of the existing note, or null for new
 */
export async function upsertOrderNote(orderId, noteText, token, rowIndex = null) {
  await ensureOrderNotesHeader(token);
  const updatedAt = new Date().toLocaleString("en-US", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: true,
  });

  if (rowIndex != null) {
    // Update the entire row in-place via values.update (PUT).
    const range = `${quoteSheetTab(ORDER_NOTES_TAB)}!A${rowIndex}:C${rowIndex}`;
    const url   = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
      + `${encodeURIComponent(range)}?valueInputOption=RAW`;
    const resp  = await fetchWithRetry(
      url,
      {
        method:  "PUT",
        headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
        body:    JSON.stringify({ values: [[String(orderId), noteText, updatedAt]] }),
      },
      { timeoutMs: 15_000, maxRetries: 1 }
    );
    if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
    if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status} updating Order Notes row ${rowIndex}`);
  } else {
    await sheetsAppendToTab(
      [[String(orderId), noteText, updatedAt]],
      ORDER_NOTES_TAB, token,
      { valueInputOption: "RAW" }
    );
  }
}

/**
 * Delete the note row for an order by its 1-based sheet row index.
 *
 * @param {number} rowIndex - 1-based sheet row to delete
 * @param {string} token    - Google OAuth access token
 */
export async function deleteOrderNote(rowIndex, token) {
  const numericTabId = await resolveNumericTabId(ORDER_NOTES_TAB, token);
  const url  = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}:batchUpdate`;
  const resp = await fetchWithRetry(
    url,
    {
      method:  "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body:    JSON.stringify({
        requests: [{
          deleteDimension: {
            range: {
              sheetId:    numericTabId,
              dimension:  "ROWS",
              startIndex: rowIndex - 1,  // 0-based, inclusive
              endIndex:   rowIndex,       // 0-based, exclusive
            }
          }
        }]
      }),
    },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets batchUpdate HTTP ${resp.status} deleting Order Notes row ${rowIndex}`);
}

/* ── Shared Settings tab ───────────────────────────────────────────── */
// Stores shared POS settings in a fixed "Settings" tab so every POS
// instance pointed at the same Google Sheet shares configuration.
// Columns: Key | Value | Updated At

export const SETTINGS_TAB = "Settings";
const SETTINGS_COLS       = ["Key", "Value", "Updated At"];

const BG_SYNC_SETTING_DEFAULTS = Object.freeze({
  posSheetTab:                SHEET_TAB_DEFAULT,
  posSheetOnlineTab:          SHEET_ONLINE_TAB_DEFAULT,
  posSheetSummaryTab:         SHEET_SUMMARY_TAB_DEFAULT,
  posSheetCreditTab:          CREDIT_TAB_DEFAULT,
  posSheetCustomersTab:       CUSTOMERS_TAB_DEFAULT,
  posSheetBuysTab:            BUYS_TAB_DEFAULT,
  posSellerKey:               "",
  posRepriceShipping:         0.82,
  posRepriceTrackedShipping:  10.00,
  posRepriceTrackedThreshold: 50,
  posShopifyEnabled:          false,
  posShopifyShop:             "",
  posShopifyClientId:         "",
  posShopifyLocationId:       "",
});

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/** Serialize a POS setting value for a RAW Google Sheets cell. */
export function serializeSettingValue(value) {
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  if (typeof value === "boolean" || typeof value === "number") return value;
  return value == null ? "" : String(value);
}

/**
 * Coerce a cell value read from the "Settings" tab against its default type.
 * Supports both POS-written RAW values and manual edits in Google Sheets.
 */
export function coerceSettingValue(raw, defaultValue) {
  if (typeof defaultValue === "boolean") {
    if (typeof raw === "boolean") return { ok: true, value: raw };
    const s = String(raw ?? "").trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes") return { ok: true, value: true };
    if (s === "false" || s === "0" || s === "no") return { ok: true, value: false };
    return { ok: false };
  }
  if (typeof defaultValue === "number") {
    if (typeof raw === "number") {
      return Number.isFinite(raw) ? { ok: true, value: raw } : { ok: false };
    }
    const s = String(raw ?? "").trim();
    if (!s) return { ok: false };
    const n = Number(s);
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
  }
  if (isPlainObject(defaultValue)) {
    let parsed = raw;
    if (typeof raw === "string") {
      const s = raw.trim();
      if (!s) return { ok: false };
      try { parsed = JSON.parse(s); }
      catch { return { ok: false }; }
    }
    if (!isPlainObject(parsed)) return { ok: false };
    const isNestedMap = Object.values(defaultValue).some(v => isPlainObject(v));
    if (isNestedMap) {
      const merged = {};
      for (const [plKey, subDef] of Object.entries(defaultValue)) {
        merged[plKey] = isPlainObject(subDef) ? { ...subDef } : subDef;
      }
      for (const [plKey, subObj] of Object.entries(parsed)) {
        if (!isPlainObject(subObj)) continue;
        if (!isPlainObject(merged[plKey])) merged[plKey] = {};
        for (const [printing, mult] of Object.entries(subObj)) {
          const n = Number(mult);
          if (Number.isFinite(n) && n > 0) merged[plKey][printing] = n;
        }
      }
      return { ok: true, value: merged };
    }
    const merged = { ...defaultValue };
    for (const [k, v] of Object.entries(parsed)) {
      merged[k] = v == null ? "" : String(v);
    }
    return { ok: true, value: merged };
  }
  return { ok: true, value: raw == null ? "" : String(raw) };
}

/**
 * Parse raw rows from the "Settings" tab into coerced shared settings.
 * Keys outside `allowedKeys` are preserved in `unknownRows` for forward
 * compatibility (unless they look empty).
 */
export function sheetRowsToSettings(rows, defaults = {}, allowedKeys = null) {
  const inputRows = Array.isArray(rows) ? rows : [];
  const dataRows = inputRows.length && String(inputRows[0]?.[0] ?? "").trim() === "Key"
    ? inputRows.slice(1)
    : inputRows;

  const allowedSet = allowedKeys ? new Set(allowedKeys) : new Set(Object.keys(defaults));
  const settings = {};
  const updatedAtByKey = {};
  const unknownRows = [];

  for (const row of dataRows) {
    const key = String(row?.[0] ?? "").trim();
    if (!key) continue;
    const rawVal = row?.[1];
    const updatedAt = String(row?.[2] ?? "").trim();
    if (!allowedSet.has(key)) {
      unknownRows.push([key, rawVal ?? "", updatedAt]);
      continue;
    }
    if (updatedAt) updatedAtByKey[key] = updatedAt;
    if (!Object.prototype.hasOwnProperty.call(defaults, key)) continue;
    const coerced = coerceSettingValue(rawVal, defaults[key]);
    if (coerced.ok) settings[key] = coerced.value;
  }

  return { settings, updatedAtByKey, unknownRows };
}

/**
 * Build the complete 2D array (including header row) for the "Settings" tab.
 */
export function settingsToSheetRows(
  settingsMap,
  {
    sharedKeys = [],
    existingUpdatedAt = {},
    changedKeys = new Set(),
    unknownRows = [],
    nowIso = new Date().toISOString(),
  } = {}
) {
  const keys = [...sharedKeys].sort();
  const rows = [SETTINGS_COLS];
  for (const key of keys) {
    const ts = changedKeys.has(key) || !existingUpdatedAt[key]
      ? nowIso
      : existingUpdatedAt[key];
    rows.push([key, serializeSettingValue(settingsMap?.[key]), ts]);
  }
  for (const uRow of unknownRows) {
    if (!Array.isArray(uRow) || !String(uRow[0] ?? "").trim()) continue;
    rows.push([String(uRow[0]).trim(), uRow[1] ?? "", String(uRow[2] ?? "").trim()]);
  }
  return rows;
}

async function writeSettingsRange(range, values, token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + `${encodeURIComponent(range)}?valueInputOption=RAW`;
  const resp = await fetchWithRetry(
    url,
    {
      method:  "PUT",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body:    JSON.stringify({ values }),
    },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status} writing "${SETTINGS_TAB}" tab`);
}

/** Ensure the "Settings" tab exists and has the expected header row. */
export async function ensureSettingsTab(token) {
  if (_settingsTabEnsuredSheetId === _sheetId) return;

  const headerRange = `${quoteSheetTab(SETTINGS_TAB)}!A1:C1`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(headerRange);
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` }, cache: "no-store" },
    { timeoutMs: 12_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (resp.status === 400) {
    await addSheetTab(SETTINGS_TAB, token);
    await writeSettingsRange(headerRange, [SETTINGS_COLS], token);
    _settingsTabEnsuredSheetId = _sheetId;
    return;
  }
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status} checking "${SETTINGS_TAB}" tab`);
  const existing = (await resp.json()).values?.[0] || [];
  if (String(existing[0] ?? "").trim() !== "Key") {
    await writeSettingsRange(headerRange, [SETTINGS_COLS], token);
  }
  _settingsTabEnsuredSheetId = _sheetId;
}

/** Read shared settings from the "Settings" tab without creating it. */
export async function readSharedSettings(token, { defaults = {}, sharedKeys = null } = {}) {
  const range = `${quoteSheetTab(SETTINGS_TAB)}!A1:C`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + `${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`;
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` }, cache: "no-store" },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (resp.status === 400) {
    return { exists: false, settings: {}, updatedAtByKey: {}, unknownRows: [], count: 0 };
  }
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status} reading "${SETTINGS_TAB}" tab`);
  const rows = (await resp.json()).values || [];
  const parsed = sheetRowsToSettings(rows, defaults, sharedKeys);
  return {
    exists: true,
    ...parsed,
    count: Object.keys(parsed.settings).length,
  };
}

/**
 * Conflict-safe write of shared settings into the "Settings" tab.
 * Reads existing remote rows first, applies `patch` on top of remote values,
 * backfills any missing keys from `fullCfg`, preserves unknown future keys,
 * and writes the full sorted table in a single RAW update.
 */
export async function writeSharedSettings(
  patch = {},
  fullCfg = {},
  token,
  { defaults = {}, sharedKeys = null, seedAll = false } = {}
) {
  const keys = Array.isArray(sharedKeys) && sharedKeys.length
    ? [...sharedKeys].sort()
    : Object.keys(defaults).sort();

  await ensureSettingsTab(token);
  const existing = await readSharedSettings(token, { defaults, sharedKeys: keys });
  const mergedSettings = {};
  const changedKeys = new Set();

  for (const key of keys) {
    if (seedAll) {
      mergedSettings[key] = fullCfg?.[key] !== undefined ? fullCfg[key] : defaults[key];
      changedKeys.add(key);
    } else if (patch && Object.prototype.hasOwnProperty.call(patch, key)) {
      mergedSettings[key] = patch[key];
      changedKeys.add(key);
    } else if (Object.prototype.hasOwnProperty.call(existing.settings, key)) {
      mergedSettings[key] = existing.settings[key];
    } else {
      mergedSettings[key] = fullCfg?.[key] !== undefined ? fullCfg[key] : defaults[key];
      changedKeys.add(key);
    }
  }

  const rows = settingsToSheetRows(mergedSettings, {
    sharedKeys: keys,
    existingUpdatedAt: existing.updatedAtByKey,
    changedKeys,
    unknownRows: existing.unknownRows,
  });
  await writeSettingsRange(`${quoteSheetTab(SETTINGS_TAB)}!A1:C${rows.length}`, rows, token);
  return { ok: true, mergedSettings, rowsWritten: rows.length - 1 };
}

/**
 * Lightweight sync helper for background tasks (no DOM dependency):
 * pulls tab mappings and background-sync settings from the "Settings" tab
 * into chrome.storage.local and refreshes runtime sheet config.
 */
export async function syncSheetTabConfigFromSettingsTab(token) {
  const allowedKeys = Object.keys(BG_SYNC_SETTING_DEFAULTS);
  const res = await readSharedSettings(token, {
    defaults: BG_SYNC_SETTING_DEFAULTS,
    sharedKeys: allowedKeys,
  });
  if (!res.exists || !res.count) return { ok: true, updated: false, count: 0 };

  let updated = false;
  if (typeof chrome !== "undefined" && chrome?.storage?.local) {
    const current = await chrome.storage.local.get(allowedKeys);
    const patch = {};
    for (const [k, v] of Object.entries(res.settings)) {
      if (current?.[k] !== v) patch[k] = v;
    }
    if (Object.keys(patch).length > 0) {
      await chrome.storage.local.set(patch);
      updated = true;
    }
  }
  await loadSavedSheetConfig();
  return { ok: true, updated, count: res.count };
}
