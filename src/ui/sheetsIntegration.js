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
export const SHEETS_RETRY_QUEUE_KEY = "posSheetsRetryQueue";
const SHEET_COLS = [
  "Date", "Sale ID", "Card", "Set", "Set Name", "#",
  "Foil", "Condition", "Qty", "Unit Price", "Line Total", "SKU",
  "Credit", "Tax", "Sale Total",
];

// Runtime-configurable — updated from settings via setSheetConfig()
let _sheetId       = SHEET_ID_DEFAULT;
let _sheetTab      = SHEET_TAB_DEFAULT;
let _onlineTab     = SHEET_ONLINE_TAB_DEFAULT;
let _summaryTab    = SHEET_SUMMARY_TAB_DEFAULT;
let _headerEnsured = false;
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
      ]);
      let tab = stored?.posSheetTab;
      if (tab === "Sheet1") {
        tab = SHEET_TAB_DEFAULT;
        chrome.storage.local.set({ posSheetTab: SHEET_TAB_DEFAULT }).catch(() => {});
      }
      if (stored?.posSheetId || tab || stored?.posSheetOnlineTab || stored?.posSheetSummaryTab) {
        setSheetConfig(stored.posSheetId || _sheetId, tab || _sheetTab, {
          onlineTab:  stored.posSheetOnlineTab  || _onlineTab,
          summaryTab: stored.posSheetSummaryTab || _summaryTab,
        });
      }
    }
  } catch { /* storage unavailable */ }
  return getSheetConfig();
}

/** Update the spreadsheet ID and tab names at runtime (called from settings). */
export function setSheetConfig(id, tab, { onlineTab, summaryTab } = {}) {
  _sheetId  = (id  || "").trim() || SHEET_ID_DEFAULT;
  _sheetTab = (tab || "").trim() || SHEET_TAB_DEFAULT;
  if (onlineTab !== undefined) {
    _onlineTab = String(onlineTab || "").trim() || SHEET_ONLINE_TAB_DEFAULT;
  }
  if (summaryTab !== undefined) {
    _summaryTab = String(summaryTab || "").trim() || SHEET_SUMMARY_TAB_DEFAULT;
  }
  _headerEnsured = false;
}

/** Return the current Sheets config (id, tabs, and factory defaults). */
export function getSheetConfig() {
  return {
    id:               _sheetId,
    tab:              _sheetTab,
    onlineTab:        _onlineTab,
    summaryTab:       _summaryTab,
    defaultId:        SHEET_ID_DEFAULT,
    defaultTab:       SHEET_TAB_DEFAULT,
    defaultOnlineTab: SHEET_ONLINE_TAB_DEFAULT,
    defaultSummaryTab: SHEET_SUMMARY_TAB_DEFAULT,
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

/** Resolve the numeric sheetId for the currently configured tab name. */
async function resolveNumericSheetId(token) {
  const cacheKey = `${_sheetId}|${_sheetTab}`;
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
  const data = await resp.json();
  const sheets = data.sheets || [];
  const match = sheets.find(s => s.properties?.title === _sheetTab);
  if (!match || match.properties?.sheetId == null) {
    throw new Error(`Tab "${_sheetTab}" not found in spreadsheet`);
  }
  const numId = Number(match.properties.sheetId);
  _numericSheetIdCache.set(cacheKey, numId);
  return numId;
}

/** Low-level append: POST rows to the sheet, return rows written. */
async function sheetsAppend(rows, token) {
  if (!rows.length) return 0;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + `${encodeURIComponent(quoteSheetTab(_sheetTab))}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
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

/** Read all data rows from any named tab (skips header). Returns array of row arrays. */
export async function sheetsReadTab(tabName, token, { allowMissing = false } = {}) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(quoteSheetTab(tabName));
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` } },
    { timeoutMs: 15_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (allowMissing && resp.status === 400) return [];
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
  const rows = (await resp.json()).values || [];
  if (rows.length && rows[0][0] === "Date") return rows.slice(1);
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
  const url  = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(_sheetId)}/values/`
    + encodeURIComponent(`${quoteSheetTab(_sheetTab)}!A1`);
  const resp = await fetchWithRetry(
    url,
    { headers: { "Authorization": `Bearer ${token}` } },
    { timeoutMs: 12_000, maxRetries: 1 }
  );
  if (resp.ok) {
    const a1 = ((await resp.json()).values?.[0]?.[0] || "").toString().trim();
    if (a1 === "Date") { _headerEnsured = true; return; }
  }
  await sheetsAppend([SHEET_COLS], token);
  _headerEnsured = true;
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
    // Append sale-level credit/tax/total on the first line of each sale
    // (100% backwards-compatible with existing 12-column sheets)
    idx === 0 ? credit : "",
    idx === 0 ? tax    : "",
    idx === 0 ? total  : "",
  ]);
}

/** Returns queued sale records waiting for Google Sheets retry. */
export async function getPendingSaleQueue() {
  try {
    if (typeof chrome !== "undefined" && chrome?.storage?.local) {
      const stored = await chrome.storage.local.get(SHEETS_RETRY_QUEUE_KEY);
      const list = stored?.[SHEETS_RETRY_QUEUE_KEY];
      return Array.isArray(list) ? list.filter(item => item?.record?.id && Array.isArray(item.record.items)) : [];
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

/**
 * Flushes any locally queued in-store sales to Google Sheets, deduplicating
 * against existing Sale IDs in column B to avoid duplicate rows.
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

    try {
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

      let flushed = 0;
      const remainingQueue = [];
      for (let i = 0; i < queue.length; i++) {
        const entry = queue[i];
        const saleId = String(entry.record.id);
        if (existingIds.has(saleId)) {
          flushed++;
          continue;
        }
        try {
          // eslint-disable-next-line no-await-in-loop
          await sheetsAppend(saleToRows(entry.record), token);
          existingIds.add(saleId);
          flushed++;
        } catch (err) {
          if (err.status === 401) {
            chrome.identity?.removeCachedAuthToken?.({ token }, () => {});
            for (let j = i; j < queue.length; j++) {
              const rem = queue[j];
              remainingQueue.push(j === i
                ? { ...rem, attempts: (rem.attempts || 0) + 1, lastError: "Unauthorized" }
                : rem);
            }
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
        return { ok: false, flushed: 0, remaining: queue.length, needsReauth: true };
      }
      return { ok: false, flushed: 0, remaining: queue.length, needsReauth: false, error: err?.message || "" };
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
