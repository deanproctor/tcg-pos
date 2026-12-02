/**
 * sheetsIntegration.js
 * Google Sheets API helpers for the TCG POS Chrome extension.
 * Handles OAuth token management, sheet read/write, header initialisation,
 * and sale-record serialisation.
 */

/* ── Google Sheets config ─────────────────────────────────────────── */
const SHEET_ID_DEFAULT  = "135zI2id5QMKjwcY_UiB9h2D7AKC960VaaLRtihCmi9w";
const SHEET_TAB_DEFAULT = "Sheet1";
const SHEET_COLS = ["Date","Sale ID","Card","Set","Set Name","#","Foil","Condition","Qty","Unit Price","Line Total","SKU"];

// Runtime-configurable — updated from settings via setSheetConfig()
let _sheetId  = SHEET_ID_DEFAULT;
let _sheetTab = SHEET_TAB_DEFAULT;

/** Update the spreadsheet ID and tab name at runtime (called from settings). */
export function setSheetConfig(id, tab) {
  _sheetId  = (id  || "").trim() || SHEET_ID_DEFAULT;
  _sheetTab = (tab || "").trim() || SHEET_TAB_DEFAULT;
  _headerEnsured = false; // force header re-check on next write
}

/** Return the current Sheets config (id, tab, and factory defaults). */
export function getSheetConfig() {
  return { id: _sheetId, tab: _sheetTab, defaultId: SHEET_ID_DEFAULT, defaultTab: SHEET_TAB_DEFAULT };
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
    chrome.identity.getAuthToken({ interactive: false,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"] }, old => {
      const evict = old
        ? cb => chrome.identity.removeCachedAuthToken({ token: old }, cb)
        : cb => cb();
      evict(() => {
        chrome.identity.getAuthToken({ interactive: true,
          scopes: ["https://www.googleapis.com/auth/spreadsheets"] }, token => {
          const err = chrome.runtime.lastError?.message;
          if (err || !token) reject(new Error(err || "No token"));
          else resolve(token);
        });
      });
    });
  });
}

/** Low-level append: POST rows to the sheet, return rows written. */
async function sheetsAppend(rows, token) {
  if (!rows.length) return 0;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${_sheetId}/values/`
    + `${encodeURIComponent(_sheetTab)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const resp = await fetch(url, {
    method:  "POST",
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    body:    JSON.stringify({ values: rows }),
  });
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
  return (await resp.json()).updates?.updatedRows ?? rows.length;
}

/** Read all data rows from the sheet (skips header). Returns array of row arrays. */
export async function sheetsReadAll(token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${_sheetId}/values/`
    + encodeURIComponent(_sheetTab);
  const resp = await fetch(url, { headers: { "Authorization": `Bearer ${token}` } });
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets API HTTP ${resp.status}`);
  const rows = (await resp.json()).values || [];
  // Skip header row (first row where col 0 === "Date")
  if (rows.length && rows[0][0] === "Date") return rows.slice(1);
  return rows;
}

/**
 * Lightweight connectivity check: verify the spreadsheet ID is accessible
 * and the named tab exists, without reading all data.
 * Returns { title, tabs, tabFound } on success; throws on auth/network error.
 */
export async function testSheetConnection(id, tab, token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}`
            + `?fields=properties.title,sheets.properties.title`;
  const resp = await fetch(url, { headers: { "Authorization": `Bearer ${token}` } });
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (resp.status === 404) throw Object.assign(new Error("Spreadsheet not found"), { status: 404 });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  const tabs = (data.sheets || []).map(s => s.properties?.title || "");
  return {
    title:    data.properties?.title || "Untitled",
    tabs,
    tabFound: tabs.includes(tab || SHEET_TAB_DEFAULT),
  };
}

/**
 * Write the header row if A1 is empty. Runs at most once per page load
 * (session-scoped flag), and only if A1 is actually empty.
 */
let _headerEnsured = false;
async function ensureSheetsHeader(token) {
  if (_headerEnsured) return;
  const url  = `https://sheets.googleapis.com/v4/spreadsheets/${_sheetId}/values/`
    + encodeURIComponent(_sheetTab + "!A1");
  const resp = await fetch(url, { headers: { "Authorization": `Bearer ${token}` } });
  if (resp.ok) {
    const a1 = ((await resp.json()).values?.[0]?.[0] || "").toString().trim();
    if (a1 === "Date") { _headerEnsured = true; return; }
  }
  await sheetsAppend([SHEET_COLS], token);
  _headerEnsured = true;
}

/** Convert a sale record into sheet row arrays (one per line item). */
function saleToRows(record) {
  const dateStr = new Date(record.ts).toLocaleString("en-US", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: true,
  });
  return record.items.map(item => [
    dateStr, String(record.id),
    item.name, item.set || "", item.setName || "", item.num || "",
    item.foilType || "", item.condition || "",
    item.qty, item.unitPrice,
    parseFloat((item.unitPrice * item.qty).toFixed(2)),
    item.sku || "",
  ]);
}

/**
 * Append a single sale record to the sheet.
 * Tries silently; on 401 evicts the stale token and surfaces a re-auth nudge.
 */
export async function appendSaleToSheets(record) {
  let token;
  try { token = await getAuthToken(false); }
  catch { return { noAuth: true }; }
  try {
    await ensureSheetsHeader(token);
    await sheetsAppend(saleToRows(record), token);
    return { ok: true };
  } catch (err) {
    if (err.status === 401) {
      chrome.identity.removeCachedAuthToken({ token }, () => {});
      return { needsReauth: true };
    }
    throw err;
  }
}

/**
 * Delete specific rows from the sheet by their 1-based row numbers.
 * Rows are sorted descending and deleted in a single batchUpdate request
 * so indices don't shift between requests.
 *
 * Uses sheetId 0, which is the numeric id assigned to the first tab (Sheet1)
 * in a fresh Google Spreadsheet.  If the tab has been moved or the sheet was
 * re-created, this may need to be fetched dynamically.
 */
export async function sheetsDeleteRows(rowNums, token) {
  if (!rowNums.length) return;
  // Delete bottom-to-top so earlier row indices stay valid
  const sorted = [...rowNums].sort((a, b) => b - a);
  const requests = sorted.map(rowNum => ({
    deleteDimension: {
      range: {
        sheetId:    0,          // Sheet1 is sheetId 0 by default
        dimension:  "ROWS",
        startIndex: rowNum - 1, // 0-based inclusive
        endIndex:   rowNum,     // 0-based exclusive
      }
    }
  }));
  const url  = `https://sheets.googleapis.com/v4/spreadsheets/${_sheetId}:batchUpdate`;
  const resp = await fetch(url, {
    method:  "POST",
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    body:    JSON.stringify({ requests }),
  });
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) throw new Error(`Sheets batchUpdate HTTP ${resp.status}`);
}
