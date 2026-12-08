/**
 * sheetsAnalytics.js — Persists active TCGplayer online orders to the `Online Sales`
 * tab and maintains a live-formula KPI & chart dashboard in the `Summary` tab.
 *
 * Never modifies the existing `In-Store Sales` tab.
 */

import { fetchWithRetry } from "../api/httpHelpers.js";
import { fetchOnlineOrdersForSync } from "../api/ordersApi.js";
import { listInStockRows } from "../api/repriceEngine.js";
import {
  applyMergedCloudAgeMap, updateInventoryAgeSnapshots, getInventoryAgeMapSnapshot,
} from "../api/salesHistoryApi.js";
import {
  getAuthToken, refreshAuthToken, getSheetConfig, loadSavedSheetConfig, quoteSheetTab,
} from "./sheetsIntegration.js";

export const ONLINE_SALES_TAB   = "Online Sales";
export const SUMMARY_TAB        = "Summary";
export const INVENTORY_AGE_TAB  = "_InventoryAge";

export const ONLINE_SALES_COLS = [
  "Date", "Order #", "Status", "Channel", "Product Line", "Card / Product",
  "Set Name", "Condition", "Printing", "Type", "Qty", "Unit Price",
  "Line Total", "SKU", "Order Shipping", "Est. TCG Fees", "Est. Net",
];

export const INVENTORY_AGE_COLS = [
  "SKU", "FirstSeenTs", "LastQtyDropTs", "LastQty", "LastSeenTs",
];

const SHEETS_BASE = "https://sheets.googleapis.com/v4/spreadsheets";

/* ── Google Sheets REST helpers ──────────────────────────────────────────── */

async function sheetsJsonFetch(url, token, fetchOpts = {}) {
  const resp = await fetchWithRetry(
    url,
    {
      ...fetchOpts,
      headers: {
        "Authorization": `Bearer ${token}`,
        ...(fetchOpts.body ? { "Content-Type": "application/json" } : {}),
        ...(fetchOpts.headers || {}),
      },
    },
    { timeoutMs: 20_000, maxRetries: 1 }
  );
  if (resp.status === 401) throw Object.assign(new Error("Unauthorized"), { status: 401 });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw Object.assign(
      new Error(`Sheets API HTTP ${resp.status}${errText ? `: ${errText.slice(0, 140)}` : ""}`),
      { status: resp.status }
    );
  }
  return resp.json();
}

async function fetchSpreadsheetMeta(spreadsheetId, token) {
  const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}`
    + `?fields=properties.title,sheets(properties(sheetId,title),charts(chartId))`;
  return sheetsJsonFetch(url, token);
}

async function batchUpdateSpreadsheet(spreadsheetId, requests, token) {
  if (!requests.length) return {};
  const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`;
  return sheetsJsonFetch(url, token, {
    method: "POST",
    body:   JSON.stringify({ requests }),
  });
}

async function ensureTab(spreadsheetId, title, token, existingSheets = [], { hidden = false } = {}) {
  const found = existingSheets.find(s => s.properties?.title === title);
  if (found) {
    return {
      sheetId:  Number(found.properties.sheetId),
      chartIds: (found.charts || []).map(c => Number(c.chartId)).filter(n => !Number.isNaN(n)),
      created:  false,
    };
  }
  const properties = hidden ? { title, hidden: true } : { title };
  const res = await batchUpdateSpreadsheet(
    spreadsheetId,
    [{ addSheet: { properties } }],
    token
  );
  const props = res.replies?.[0]?.addSheet?.properties;
  return {
    sheetId:  Number(props?.sheetId),
    chartIds: [],
    created:  true,
  };
}

async function appendChunkedRows(spreadsheetId, tabTitle, rows, token, chunkSize = 500) {
  let written = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/`
      + `${encodeURIComponent(tabTitle)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
    // eslint-disable-next-line no-await-in-loop
    const res = await sheetsJsonFetch(url, token, {
      method: "POST",
      body:   JSON.stringify({ values: chunk }),
    });
    written += res.updates?.updatedRows ?? chunk.length;
  }
  return written;
}

async function writeValueRange(spreadsheetId, rangeA1, values, token) {
  const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/`
    + `${encodeURIComponent(rangeA1)}?valueInputOption=USER_ENTERED`;
  return sheetsJsonFetch(url, token, {
    method: "PUT",
    body:   JSON.stringify({ values }),
  });
}

async function readExistingOnlineOrderNumbers(spreadsheetId, onlineTab, token) {
  const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/`
    + `${encodeURIComponent(`${quoteSheetTab(onlineTab)}!B2:B`)}`;
  try {
    const data = await sheetsJsonFetch(url, token);
    const set = new Set();
    for (const row of data.values || []) {
      const val = String(row?.[0] || "").trim();
      if (val) set.add(val);
    }
    return set;
  } catch (err) {
    if (err.status === 401) throw err;
    return new Set();
  }
}

/* ── Summary Dashboard Formulas & Layout ─────────────────────────────────── */

function isoDateUtc(d) {
  return d.toISOString().slice(0, 10);
}

/**
 * Builds the 44-row value matrix for the `Summary` tab using live Google Sheets
 * formulas referencing `'Online Sales'` and the configured in-store tab.
 */
export function buildSummaryGrid(
  inStoreTabName = "In-Store Sales",
  now = new Date(),
  onlineTabName = ONLINE_SALES_TAB
) {
  const inStoreRef = quoteSheetTab(inStoreTabName || "In-Store Sales");
  const onlineRef  = quoteSheetTab(onlineTabName || ONLINE_SALES_TAB);

  const grid = [
    ["Magickal POS — Store Sales & Velocity Dashboard", "", "", "Last Refreshed:", "=NOW()", "", ""],
    ["Channel & Velocity KPIs", "Value", "Notes", "Online Velocity (Last 30d)", "Value", "Notes", ""],
    [
      "Combined Gross Revenue",
      "=B6+B8",
      "In-Store Total + Online Product",
      "30d Online Orders",
      `=IFERROR(COUNTIFS(${onlineRef}!$A$2:$A,">="&(TODAY()-30),${onlineRef}!$Q$2:$Q,"<>"),0)`,
      "Active orders in last 30 days",
      "",
    ],
    [
      "In-Store Gross (Lines)",
      `=IFERROR(SUM(${inStoreRef}!K2:K),0)`,
      "Counter card revenue before credit/tax",
      "30d Online Units",
      `=IFERROR(SUMIFS(${onlineRef}!$K$2:$K,${onlineRef}!$A$2:$A,">="&(TODAY()-30)),0)`,
      "Singles + sealed shipped/ready",
      "",
    ],
    [
      "In-Store Units Sold",
      `=IFERROR(SUM(${inStoreRef}!I2:I),0)`,
      "Total counter volume",
      "30d Online Gross",
      `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$A$2:$A,">="&(TODAY()-30)),0)`,
      "Online product revenue (30d)",
      "",
    ],
    [
      "In-Store Sale Total",
      `=IFERROR(SUM(${inStoreRef}!O2:O),0)`,
      "After store credit + tax",
      "30d Avg Daily Online Rev",
      "=IFERROR(E5/30,0)",
      "Daily online run rate",
      "",
    ],
    [
      "In-Store Transactions",
      `=IFERROR(COUNT(${inStoreRef}!O2:O),0)`,
      "Completed POS checkouts",
      "30d Online Est. Net",
      `=IFERROR(SUMIFS(${onlineRef}!$Q$2:$Q,${onlineRef}!$A$2:$A,">="&(TODAY()-30)),0)`,
      "After est. 12.75% + $0.30 fees",
      "",
    ],
    [
      "Online Gross Product",
      `=IFERROR(SUM(${onlineRef}!M2:M),0)`,
      "All synced online items",
      "Online Singles Revenue",
      `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$J$2:$J,"Single"),0)`,
      "All synced online singles",
      "",
    ],
    [
      "Online Shipping Collected",
      `=IFERROR(SUM(${onlineRef}!O2:O),0)`,
      "Buyer shipping collected",
      "Online Sealed Revenue",
      `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$J$2:$J,"Sealed"),0)`,
      "All synced online sealed",
      "",
    ],
    [
      "Online Est. TCG Fees",
      `=IFERROR(SUM(${onlineRef}!P2:P),0)`,
      "12.75% + $0.30 per order",
      "Online Active Orders",
      `=IFERROR(COUNT(${onlineRef}!Q2:Q),0)`,
      "Excl. cancelled & refunded",
      "",
    ],
    [
      "Online Est. Net Payout",
      `=IFERROR(SUM(${onlineRef}!Q2:Q),0)`,
      "Product + Ship minus Est. Fees",
      "Online Avg Order Value",
      "=IFERROR((B8+B9)/E10,0)",
      "Product + Shipping per order",
      "",
    ],
    [
      "Online Units Sold",
      `=IFERROR(SUM(${onlineRef}!K2:K),0)`,
      "Total online units moved",
      "Online Effective Fee %",
      "=IFERROR(B10/(B8+B9),0)",
      "Est. fees / total collected",
      "",
    ],
    ["", "", "", "", "", "", ""],
    // Row 14 (index 13): Weekly Velocity Table (Last 12 Weeks)
    ["Week Starting", "Online Orders", "Online Units", "Online Gross", "Online Est. Net", "In-Store Gross", "Total Revenue"],
  ];

  // Compute Monday of the current week (UTC date) and build 12 weekly rows (Rows 15..26)
  const utcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayOfWeek   = utcMidnight.getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMon = (dayOfWeek + 6) % 7;
  const currentMon   = new Date(utcMidnight.getTime() - daysSinceMon * 86_400_000);

  for (let w = 11; w >= 0; w--) {
    const wk = new Date(currentMon.getTime() - w * 7 * 86_400_000);
    const r  = grid.length + 1; // 1-based row number (15..26)
    grid.push([
      isoDateUtc(wk),
      `=IFERROR(COUNTIFS(${onlineRef}!$A$2:$A,">="&A${r},${onlineRef}!$A$2:$A,"<"&(A${r}+7),${onlineRef}!$Q$2:$Q,"<>"),0)`,
      `=IFERROR(SUMIFS(${onlineRef}!$K$2:$K,${onlineRef}!$A$2:$A,">="&A${r},${onlineRef}!$A$2:$A,"<"&(A${r}+7)),0)`,
      `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$A$2:$A,">="&A${r},${onlineRef}!$A$2:$A,"<"&(A${r}+7)),0)`,
      `=IFERROR(SUMIFS(${onlineRef}!$Q$2:$Q,${onlineRef}!$A$2:$A,">="&A${r},${onlineRef}!$A$2:$A,"<"&(A${r}+7)),0)`,
      `=IFERROR(SUMIFS(${inStoreRef}!$K$2:$K,${inStoreRef}!$A$2:$A,">="&A${r},${inStoreRef}!$A$2:$A,"<"&(A${r}+7)),0)`,
      `=D${r}+F${r}`,
    ]);
  }

  grid.push(["", "", "", "", "", "", ""]); // Row 27
  grid.push(["", "", "", "", "", "", ""]); // Row 28

  // Row 29 (index 28): Online Revenue by Game
  grid.push(["Product Line", "Units", "Singles Rev", "Sealed Rev", "Total Rev", "Share %", ""]);
  const games = [
    ["Magic",                                         "Magic"],
    ["Pokémon",                                       "Pokemon"],
    ["One Piece Card Game",                           "One Piece Card Game"],
    ["Riftbound",                                     "Riftbound League of Legends Trading Card Game"],
  ];
  for (const [label, plName] of games) {
    const r = grid.length + 1; // 30..33
    grid.push([
      label,
      `=IFERROR(SUMIFS(${onlineRef}!$K$2:$K,${onlineRef}!$E$2:$E,"${plName}"),0)`,
      `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$E$2:$E,"${plName}",${onlineRef}!$J$2:$J,"Single"),0)`,
      `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$E$2:$E,"${plName}",${onlineRef}!$J$2:$J,"Sealed"),0)`,
      `=C${r}+D${r}`,
      `=IFERROR(E${r}/$E$35,0)`,
      "",
    ]);
  }
  // Row 34: Other
  grid.push([
    "Other",
    "=MAX(0,B35-SUM(B30:B33))",
    "=MAX(0,C35-SUM(C30:C33))",
    "=MAX(0,D35-SUM(D30:D33))",
    "=C34+D34",
    "=IFERROR(E34/$E$35,0)",
    "",
  ]);
  // Row 35: Game Totals
  grid.push([
    "Total Online",
    `=IFERROR(SUM(${onlineRef}!$K$2:$K),0)`,
    `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$J$2:$J,"Single"),0)`,
    `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$J$2:$J,"Sealed"),0)`,
    "=C35+D35",
    "=IFERROR(SUM(F30:F34),0)",
    "",
  ]);

  grid.push(["", "", "", "", "", "", ""]); // Row 36
  grid.push(["", "", "", "", "", "", ""]); // Row 37

  // Row 38 (index 37): Online Singles by Price Tier
  grid.push(["Online Singles Price Tier", "Units", "Revenue", "% of Singles Rev", "", "", ""]);
  const tiers = [
    ["< $1.44",     `<1.44`,  null],
    ["$1.44–$4.99", `>=1.44`, `<5`],
    ["$5.00–$9.99", `>=5`,    `<10`],
    ["$10–$50",     `>=10`,   `<=50`],
    ["> $50",       `>50`,    null],
  ];
  for (const [label, condA, condB] of tiers) {
    const r = grid.length + 1; // 39..43
    const extraB = condB ? `,${onlineRef}!$L$2:$L,"${condB}"` : "";
    grid.push([
      label,
      `=IFERROR(SUMIFS(${onlineRef}!$K$2:$K,${onlineRef}!$J$2:$J,"Single",${onlineRef}!$L$2:$L,"${condA}"${extraB}),0)`,
      `=IFERROR(SUMIFS(${onlineRef}!$M$2:$M,${onlineRef}!$J$2:$J,"Single",${onlineRef}!$L$2:$L,"${condA}"${extraB}),0)`,
      `=IFERROR(C${r}/$C$44,0)`,
      "", "", "",
    ]);
  }
  // Row 44: Price Tier Totals
  grid.push(["Total Singles", "=SUM(B39:B43)", "=SUM(C39:C43)", "=IFERROR(SUM(D39:D43),0)", "", "", ""]);

  return grid;
}

/* ── Formatting & Native Embedded Charts ─────────────────────────────────── */

function gridRange(sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex) {
  return { sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex };
}

function repeatNumberFormat(sheetId, sr, er, sc, ec, type, pattern) {
  return {
    repeatCell: {
      range:  gridRange(sheetId, sr, er, sc, ec),
      cell:   { userEnteredFormat: { numberFormat: { type, pattern } } },
      fields: "userEnteredFormat.numberFormat",
    },
  };
}

function repeatStyle(sheetId, sr, er, sc, ec, userEnteredFormat, fields) {
  return {
    repeatCell: {
      range: gridRange(sheetId, sr, er, sc, ec),
      cell:  { userEnteredFormat },
      fields,
    },
  };
}

/**
 * Generates Google Sheets API v4 `batchUpdate` requests to format `Online Sales`
 * and `Summary`, replace existing charts cleanly, and embed 3 analytical charts.
 */
export function buildSummaryFormattingAndCharts(summarySheetId, onlineSheetId, existingChartIds = []) {
  const requests = [];

  // Delete prior charts on Summary so repeated syncs never stack duplicate charts
  for (const chartId of existingChartIds) {
    requests.push({ deleteEmbeddedObject: { objectId: chartId } });
  }

  // Online Sales tab: freeze header, bold header, currency format on Unit/Line/Ship/Fee/Net
  if (onlineSheetId != null && !Number.isNaN(onlineSheetId)) {
    requests.push({
      updateSheetProperties: {
        properties: { sheetId: onlineSheetId, gridProperties: { frozenRowCount: 1 } },
        fields:     "gridProperties.frozenRowCount",
      },
    });
    requests.push(repeatStyle(
      onlineSheetId, 0, 1, 0, ONLINE_SALES_COLS.length,
      { backgroundColor: { red: 0.14, green: 0.2, blue: 0.3 }, textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } } },
      "userEnteredFormat(backgroundColor,textFormat)"
    ));
    requests.push(repeatNumberFormat(onlineSheetId, 1, 20000, 11, 13, "CURRENCY", "$#,##0.00"));
    requests.push(repeatNumberFormat(onlineSheetId, 1, 20000, 14, 17, "CURRENCY", "$#,##0.00"));
  }

  // Summary headers & title styling
  const headerFmt = {
    backgroundColor: { red: 0.14, green: 0.2, blue: 0.3 },
    textFormat:      { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } },
  };
  requests.push(repeatStyle(summarySheetId, 0, 1, 0, 7, { textFormat: { bold: true, fontSize: 13 } }, "userEnteredFormat.textFormat"));
  requests.push(repeatStyle(summarySheetId, 1, 2, 0, 7, headerFmt, "userEnteredFormat(backgroundColor,textFormat)"));
  requests.push(repeatStyle(summarySheetId, 13, 14, 0, 7, headerFmt, "userEnteredFormat(backgroundColor,textFormat)"));
  requests.push(repeatStyle(summarySheetId, 28, 29, 0, 7, headerFmt, "userEnteredFormat(backgroundColor,textFormat)"));
  requests.push(repeatStyle(summarySheetId, 37, 38, 0, 7, headerFmt, "userEnteredFormat(backgroundColor,textFormat)"));
  requests.push(repeatStyle(summarySheetId, 34, 35, 0, 6, { textFormat: { bold: true } }, "userEnteredFormat.textFormat"));
  requests.push(repeatStyle(summarySheetId, 43, 44, 0, 4, { textFormat: { bold: true } }, "userEnteredFormat.textFormat"));

  // Summary number formats
  // KPI Col B (rows 3,4,6,8,9,10,11 currency; rows 5,7,12 integer)
  requests.push(repeatNumberFormat(summarySheetId, 2, 4, 1, 2, "CURRENCY", "$#,##0.00"));
  requests.push(repeatNumberFormat(summarySheetId, 4, 5, 1, 2, "NUMBER", "#,##0"));
  requests.push(repeatNumberFormat(summarySheetId, 5, 6, 1, 2, "CURRENCY", "$#,##0.00"));
  requests.push(repeatNumberFormat(summarySheetId, 6, 7, 1, 2, "NUMBER", "#,##0"));
  requests.push(repeatNumberFormat(summarySheetId, 7, 11, 1, 2, "CURRENCY", "$#,##0.00"));
  requests.push(repeatNumberFormat(summarySheetId, 11, 12, 1, 2, "NUMBER", "#,##0"));
  // KPI Col E (rows 3,4,10 integer; rows 5,6,7,8,9,11 currency; row 12 percent)
  requests.push(repeatNumberFormat(summarySheetId, 2, 4, 4, 5, "NUMBER", "#,##0"));
  requests.push(repeatNumberFormat(summarySheetId, 4, 9, 4, 5, "CURRENCY", "$#,##0.00"));
  requests.push(repeatNumberFormat(summarySheetId, 9, 10, 4, 5, "NUMBER", "#,##0"));
  requests.push(repeatNumberFormat(summarySheetId, 10, 11, 4, 5, "CURRENCY", "$#,##0.00"));
  requests.push(repeatNumberFormat(summarySheetId, 11, 12, 4, 5, "PERCENT", "0.0%"));
  // Weekly table (B..C counts, D..G currency)
  requests.push(repeatNumberFormat(summarySheetId, 14, 26, 1, 3, "NUMBER", "#,##0"));
  requests.push(repeatNumberFormat(summarySheetId, 14, 26, 3, 7, "CURRENCY", "$#,##0.00"));
  // Game table (B units, C..E currency, F %)
  requests.push(repeatNumberFormat(summarySheetId, 29, 35, 1, 2, "NUMBER", "#,##0"));
  requests.push(repeatNumberFormat(summarySheetId, 29, 35, 2, 5, "CURRENCY", "$#,##0.00"));
  requests.push(repeatNumberFormat(summarySheetId, 29, 35, 5, 6, "PERCENT", "0.0%"));
  // Price tier table (B units, C currency, D %)
  requests.push(repeatNumberFormat(summarySheetId, 38, 44, 1, 2, "NUMBER", "#,##0"));
  requests.push(repeatNumberFormat(summarySheetId, 38, 44, 2, 3, "CURRENCY", "$#,##0.00"));
  requests.push(repeatNumberFormat(summarySheetId, 38, 44, 3, 4, "PERCENT", "0.0%"));

  // Auto-resize A..G on Summary
  requests.push({
    autoResizeDimensions: { dimensions: { sheetId: summarySheetId, dimension: "COLUMNS", startIndex: 0, endIndex: 7 } },
  });

  // Chart 1: Weekly Revenue (Online vs In-Store Stacked Column) at I2
  requests.push({
    addChart: {
      chart: {
        spec: {
          title: "Weekly Revenue: Online vs. In-Store (Last 12 Weeks)",
          basicChart: {
            chartType:      "COLUMN",
            stackedType:    "STACKED",
            legendPosition: "TOP_LEGEND",
            headerCount:    1,
            axis: [
              { position: "BOTTOM_AXIS", title: "Week Starting" },
              { position: "LEFT_AXIS",   title: "Revenue ($)" },
            ],
            domains: [{ domain: { sourceRange: { sources: [gridRange(summarySheetId, 13, 26, 0, 1)] } } }],
            series:  [
              { series: { sourceRange: { sources: [gridRange(summarySheetId, 13, 26, 3, 4)] } }, targetAxis: "LEFT_AXIS" },
              { series: { sourceRange: { sources: [gridRange(summarySheetId, 13, 26, 5, 6)] } }, targetAxis: "LEFT_AXIS" },
            ],
          },
        },
        position: {
          overlayPosition: {
            anchorCell:   { sheetId: summarySheetId, rowIndex: 1, columnIndex: 8 },
            widthPixels:  620,
            heightPixels: 340,
          },
        },
      },
    },
  });

  // Chart 2: Weekly Online Velocity (Orders & Units Line) at I20
  requests.push({
    addChart: {
      chart: {
        spec: {
          title: "Weekly Online Velocity (Orders & Units)",
          basicChart: {
            chartType:      "LINE",
            legendPosition: "TOP_LEGEND",
            headerCount:    1,
            axis: [
              { position: "BOTTOM_AXIS", title: "Week Starting" },
              { position: "LEFT_AXIS",   title: "Orders / Units" },
            ],
            domains: [{ domain: { sourceRange: { sources: [gridRange(summarySheetId, 13, 26, 0, 1)] } } }],
            series:  [
              { series: { sourceRange: { sources: [gridRange(summarySheetId, 13, 26, 1, 2)] } }, targetAxis: "LEFT_AXIS" },
              { series: { sourceRange: { sources: [gridRange(summarySheetId, 13, 26, 2, 3)] } }, targetAxis: "LEFT_AXIS" },
            ],
          },
        },
        position: {
          overlayPosition: {
            anchorCell:   { sheetId: summarySheetId, rowIndex: 19, columnIndex: 8 },
            widthPixels:  620,
            heightPixels: 340,
          },
        },
      },
    },
  });

  // Chart 3: Online Revenue by Game (Pie) at I38
  requests.push({
    addChart: {
      chart: {
        spec: {
          title: "Online Revenue by Game",
          pieChart: {
            legendPosition: "RIGHT_LEGEND",
            domain: { sourceRange: { sources: [gridRange(summarySheetId, 29, 34, 0, 1)] } },
            series: { sourceRange: { sources: [gridRange(summarySheetId, 29, 34, 4, 5)] } },
          },
        },
        position: {
          overlayPosition: {
            anchorCell:   { sheetId: summarySheetId, rowIndex: 37, columnIndex: 8 },
            widthPixels:  620,
            heightPixels: 320,
          },
        },
      },
    },
  });

  return requests;
}

/* ── Main Orchestrator ───────────────────────────────────────────────────── */

async function obtainTokenWithRetry(interactive) {
  try {
    return await getAuthToken(interactive);
  } catch {
    if (interactive) return refreshAuthToken();
    throw Object.assign(new Error("Google Sheets not authorized"), { status: 401 });
  }
}

/**
 * Syncs active TCGplayer online orders for `searchRange` ("LastThreeMonths" or
 * "LastTwoYears", deduplicated by `Order #`) to the `Online Sales` tab in
 * checkpointed batches, and rebuilds the `Summary` metrics + charts tab.
 */
export async function syncOnlineSalesAndSummary(sellerKey, {
  searchRange = "LastThreeMonths",
  onProgress  = null,
  signal      = null,
  interactive = true,
} = {}) {
  await loadSavedSheetConfig();
  const {
    id: spreadsheetId,
    tab: inStoreTab,
    onlineTab = ONLINE_SALES_TAB,
    summaryTab = SUMMARY_TAB,
  } = getSheetConfig();

  if (summaryTab === inStoreTab || summaryTab === onlineTab) {
    throw new Error(`Summary tab ("${summaryTab}") must be different from In-Store Sales and Online Sales tabs.`);
  }

  onProgress?.("Authorizing Google Sheets…");
  let token = await obtainTokenWithRetry(interactive);

  let meta;
  try {
    meta = await fetchSpreadsheetMeta(spreadsheetId, token);
  } catch (err) {
    if (err.status === 401 && interactive) {
      token = await refreshAuthToken();
      meta  = await fetchSpreadsheetMeta(spreadsheetId, token);
    } else {
      throw err;
    }
  }

  const existingSheets = meta.sheets || [];
  const onlineTabInfo  = await ensureTab(spreadsheetId, onlineTab, token, existingSheets);
  const summaryTabInfo = await ensureTab(spreadsheetId, summaryTab, token, existingSheets);
  const quotedOnlineTab  = quoteSheetTab(onlineTab);
  const quotedSummaryTab = quoteSheetTab(summaryTab);

  // Ensure Online Sales header exists
  const a1Res = await sheetsJsonFetch(
    `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`${quotedOnlineTab}!A1`)}`,
    token
  );
  const hasHeader = ((a1Res.values?.[0]?.[0] || "").toString().trim()) === "Date";
  if (!hasHeader) {
    await appendChunkedRows(spreadsheetId, quotedOnlineTab, [ONLINE_SALES_COLS], token);
  }

  onProgress?.("Checking already-synced online orders…");
  const existingOrderNumbers = await readExistingOnlineOrderNumbers(spreadsheetId, onlineTab, token);

  const rangeLabel = searchRange === "LastTwoYears" ? "2-year history" : "last 3 months";
  onProgress?.(`Fetching online orders (${rangeLabel}) from Seller Portal…`);

  let totalRowsWritten = 0;
  const ordersRes = await fetchOnlineOrdersForSync(sellerKey, {
    existingOrderNumbers,
    searchRange,
    signal,
    onProgress: p => {
      if (p.phase === "export") {
        onProgress?.(`Fetching ${rangeLabel} export (page ${p.page}, ${p.fetched.toLocaleString()} orders)…`);
      } else {
        onProgress?.(
          `Fetching online order details… ${p.done.toLocaleString()} / ${p.total.toLocaleString()} new orders` +
          (totalRowsWritten > 0 ? ` (${totalRowsWritten.toLocaleString()} rows saved)` : "")
        );
      }
    },
    onBatch: async (chunkRows, { ordersDone, totalOrders }) => {
      onProgress?.(`Saving batch (${ordersDone.toLocaleString()} / ${totalOrders.toLocaleString()} orders, +${chunkRows.length.toLocaleString()} rows)…`);
      await appendChunkedRows(spreadsheetId, quotedOnlineTab, chunkRows, token);
      totalRowsWritten += chunkRows.length;
    },
  });
  if (!ordersRes.ok) {
    throw new Error(ordersRes.reason || "Failed to fetch online orders");
  }

  onProgress?.(`Updating ${summaryTab} KPIs and charts…`);
  const summaryValues = buildSummaryGrid(inStoreTab, new Date(), onlineTab);
  await writeValueRange(spreadsheetId, `${quotedSummaryTab}!A1:G${summaryValues.length}`, summaryValues, token);

  const batchReqs = buildSummaryFormattingAndCharts(
    summaryTabInfo.sheetId,
    onlineTabInfo.sheetId,
    summaryTabInfo.chartIds
  );
  await batchUpdateSpreadsheet(spreadsheetId, batchReqs, token);

  const visibleTabs = existingSheets
    .filter(s => !s.properties?.hidden)
    .map(s => s.properties?.title || "")
    .filter(Boolean);
  if (!visibleTabs.includes(onlineTab)) visibleTabs.push(onlineTab);
  if (!visibleTabs.includes(summaryTab)) visibleTabs.push(summaryTab);

  return {
    ok:                true,
    searchRange,
    newOrdersCount:    ordersRes.newOrdersCount,
    newRowsCount:      totalRowsWritten,
    skippedExisting:   ordersRes.skippedExisting,
    totalActiveOrders: ordersRes.totalActiveOrders,
    sheetTitle:        meta.properties?.title || "",
    visibleTabs,
  };
}

/**
 * Reads `posInventoryAgeMap` entries from the hidden `_InventoryAge` Google Sheets tab.
 * Returns `{}` if the tab does not exist yet, or `null` if Google Sheets is unauthorized.
 */
export async function loadInventoryAgeFromSheets({ interactive = false } = {}) {
  await loadSavedSheetConfig();
  const { id: spreadsheetId } = getSheetConfig();
  if (!spreadsheetId) return null;

  let token;
  try {
    token = await getAuthToken(interactive);
  } catch {
    return null;
  }

  try {
    const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/`
      + encodeURIComponent(`${INVENTORY_AGE_TAB}!A2:E`);
    const data = await sheetsJsonFetch(url, token);
    const out = {};
    for (const row of data.values || []) {
      const sku = String(row?.[0] || "").trim();
      if (!sku) continue;
      out[sku] = {
        firstSeenTs:   Number(row[1]) || 0,
        lastQtyDropTs: Number(row[2]) || 0,
        lastQty:       Number(row[3]) || 0,
        lastSeenTs:    Number(row[4]) || 0,
      };
    }
    return out;
  } catch (err) {
    if (err.status === 400) return {};
    if (err.status === 401) {
      chrome.identity?.removeCachedAuthToken?.({ token }, () => {});
    }
    return null;
  }
}

/**
 * Persists `posInventoryAgeMap` into the hidden `_InventoryAge` Google Sheets tab
 * so bulk-aging timestamps survive across registers and browser reinstalls.
 */
export async function saveInventoryAgeToSheets(ageMap, { interactive = false } = {}) {
  await loadSavedSheetConfig();
  const { id: spreadsheetId } = getSheetConfig();
  if (!spreadsheetId) return { ok: false, skipped: true };

  let token;
  try {
    token = await getAuthToken(interactive);
  } catch {
    return { ok: false, skipped: true };
  }

  const meta = await fetchSpreadsheetMeta(spreadsheetId, token);
  await ensureTab(spreadsheetId, INVENTORY_AGE_TAB, token, meta.sheets || [], { hidden: true });

  const clearUrl = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/`
    + `${encodeURIComponent(`${INVENTORY_AGE_TAB}!A:E`)}:clear`;
  await sheetsJsonFetch(clearUrl, token, { method: "POST" });

  const rows = Object.entries(ageMap || {})
    .filter(([sku, v]) => sku && v && typeof v === "object")
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([sku, v]) => [
      String(sku),
      Number(v.firstSeenTs)   || 0,
      Number(v.lastQtyDropTs) || 0,
      Number(v.lastQty)       || 0,
      Number(v.lastSeenTs)    || 0,
    ]);

  const values = [INVENTORY_AGE_COLS, ...rows];
  await writeValueRange(spreadsheetId, `${INVENTORY_AGE_TAB}!A1:E${values.length}`, values, token);
  return { ok: true, count: rows.length };
}

/**
 * Loads cloud `_InventoryAge` data, merges with local cache, updates per-SKU
 * timestamps from the given live Pricing CSV, and persists the snapshot back
 * to Google Sheets silently.
 */
export async function syncInventoryAgeFromCsv(csv, { interactive = false, now = Date.now() } = {}) {
  const inStockRows = listInStockRows(csv);
  if (!inStockRows.length) {
    return { ok: false, skipped: true, cloudSaved: false, count: 0, daysUnsoldBySku: new Map() };
  }

  const cloudAgeMap = await loadInventoryAgeFromSheets({ interactive }).catch(() => null);
  if (cloudAgeMap) {
    await applyMergedCloudAgeMap(cloudAgeMap);
  }

  const daysUnsoldBySku = await updateInventoryAgeSnapshots(inStockRows, now);
  const snapshot = await getInventoryAgeMapSnapshot();
  const saveRes = await saveInventoryAgeToSheets(snapshot, { interactive }).catch(() => ({ ok: false }));

  return {
    ok:              true,
    skipped:         false,
    cloudSaved:      !!saveRes?.ok,
    count:           daysUnsoldBySku.size,
    daysUnsoldBySku,
  };
}

/* ── Sub-$5 Free-Shipping Cart Average (for Repricer Amortization) ─────────── */

export const SUB5_CART_STATS_CACHE_KEY = "posSub5CartStatsCache";
const DEFAULT_SUB5_CART_CACHE_TTL_MS   = 24 * 60 * 60 * 1000;

function parseSheetNum(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  const s = String(val ?? "").replace(/[$,\s]/g, "").trim();
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function parseSheetDateTs(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 20_000) {
    // Google Sheets / Excel serial day number (epoch 1899-12-30 UTC)
    return Date.UTC(1899, 11, 30) + Math.round(val * 86_400_000);
  }
  const s = String(val ?? "").trim();
  if (!s) return NaN;
  return Date.parse(s);
}

/**
 * Computes the average cart total for qualifying free-shipping online orders
 * containing at least one sub-$5 single (`$5.00 <= productTotal < $50.00`).
 *
 * Expects rows matching `ONLINE_SALES_COLS`:
 *   0=Date, 1=Order #, 2=Status, 9=Type, 10=Qty, 11=Unit Price, 12=Line Total, 14=Order Shipping
 */
export function computeSub5CartStats(rows, { now = Date.now(), maxAgeDays = 180 } = {}) {
  const orders = new Map();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(row)) continue;
    const orderNum = String(row[1] ?? "").trim();
    if (!orderNum) continue;

    const status = String(row[2] ?? "").trim();
    if (/cancel|refund/i.test(status)) continue;

    let ord = orders.get(orderNum);
    if (!ord) {
      ord = {
        dateTs:        NaN,
        shippingAmt:   null,
        productTotal:  0,
        hasSub5Single: false,
        hasSealed:     false,
      };
      orders.set(orderNum, ord);
    }

    if (Number.isNaN(ord.dateTs)) {
      const ts = parseSheetDateTs(row[0]);
      if (!Number.isNaN(ts)) ord.dateTs = ts;
    }

    const typeStr  = String(row[9] ?? "").trim().toLowerCase();
    const isSealed = typeStr === "sealed";
    if (isSealed) ord.hasSealed = true;

    const qty       = parseSheetNum(row[10]);
    const unitPrice = parseSheetNum(row[11]);
    const lineRaw   = parseSheetNum(row[12]);
    const lineTotal = Number.isFinite(lineRaw)
      ? lineRaw
      : ((Number.isFinite(qty) && Number.isFinite(unitPrice)) ? qty * unitPrice : 0);

    if (lineTotal > 0) ord.productTotal += lineTotal;
    if (!isSealed && Number.isFinite(unitPrice) && unitPrice > 0 && unitPrice < 5.00) {
      ord.hasSub5Single = true;
    }

    if (ord.shippingAmt === null) {
      const shipRaw = parseSheetNum(row[14]);
      if (Number.isFinite(shipRaw)) ord.shippingAmt = shipRaw;
    }
  }

  const allBandOrders = [];
  for (const ord of orders.values()) {
    if (ord.hasSealed || !ord.hasSub5Single) continue;
    if (ord.productTotal < 5.00 || ord.productTotal >= 50.00) continue;
    allBandOrders.push(ord);
  }

  const freeShipOrders = allBandOrders.filter(o => (o.shippingAmt ?? 0) <= 0.005);

  let mode = "none";
  let pool = [];
  if (freeShipOrders.length >= 5) {
    mode = "free_ship";
    pool = freeShipOrders;
  } else if (allBandOrders.length >= 5) {
    mode = "all_orders";
    pool = allBandOrders;
  } else {
    pool = freeShipOrders.length ? freeShipOrders : allBandOrders;
  }

  const cutoffTs = now - maxAgeDays * 86_400_000;
  const recentPool = pool.filter(o => !Number.isNaN(o.dateTs) && o.dateTs >= cutoffTs);
  const sample = recentPool.length >= 10 ? recentPool : pool;

  if (!sample.length) {
    return {
      avgCart:            null,
      rawAvgCart:         null,
      medianCart:         null,
      sampleSize:         0,
      freeShipSampleSize: freeShipOrders.length,
      mode:               "none",
      totalOrdersScanned: orders.size,
    };
  }

  const totals = sample.map(o => o.productTotal).sort((a, b) => a - b);
  const sum = totals.reduce((acc, v) => acc + v, 0);
  const rawAvgCart = +(sum / totals.length).toFixed(2);
  const mid = Math.floor(totals.length / 2);
  const medianCart = +(
    totals.length % 2 === 1 ? totals[mid] : (totals[mid - 1] + totals[mid]) / 2
  ).toFixed(2);

  const avgCart = mode !== "none"
    ? Math.min(35.00, Math.max(5.00, rawAvgCart))
    : null;

  return {
    avgCart,
    rawAvgCart,
    medianCart,
    sampleSize:         totals.length,
    freeShipSampleSize: freeShipOrders.length,
    mode,
    totalOrdersScanned: orders.size,
  };
}

/**
 * Reads the `Online Sales` tab from Google Sheets (cached 24h in `chrome.storage.local`)
 * and returns the store's actual average free-shipping cart size for sub-$5 orders.
 * Returns `null` silently if Google Sheets is not configured or not authorized.
 */
export async function fetchSub5FreeShipCartStats({
  interactive  = false,
  forceRefresh = false,
  cacheTtlMs   = DEFAULT_SUB5_CART_CACHE_TTL_MS,
} = {}) {
  const now = Date.now();
  if (!forceRefresh) {
    try {
      if (typeof chrome !== "undefined" && chrome?.storage?.local) {
        const stored = await chrome.storage.local.get(SUB5_CART_STATS_CACHE_KEY);
        const cached = stored?.[SUB5_CART_STATS_CACHE_KEY];
        if (cached?.version === 2 && cached?.ts && (now - cached.ts) < cacheTtlMs && cached.stats) {
          return { ...cached.stats, source: "cache" };
        }
      }
    } catch { /* ignore cache read failures */ }
  }

  await loadSavedSheetConfig();
  const { id: spreadsheetId, onlineTab = ONLINE_SALES_TAB } = getSheetConfig();
  if (!spreadsheetId) return null;

  let token;
  try {
    token = await getAuthToken(interactive);
  } catch {
    return null;
  }

  try {
    const range = `${quoteSheetTab(onlineTab)}!A2:O`;
    const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/`
      + `${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE`;
    const data = await sheetsJsonFetch(url, token);
    const stats = computeSub5CartStats(data.values || [], { now });

    try {
      if (typeof chrome !== "undefined" && chrome?.storage?.local) {
        await chrome.storage.local.set({ [SUB5_CART_STATS_CACHE_KEY]: { version: 2, ts: now, stats } });
      }
    } catch { /* ignore cache write failures */ }

    return { ...stats, source: "sheets" };
  } catch (err) {
    if (err.status === 401) {
      chrome.identity?.removeCachedAuthToken?.({ token }, () => {});
    }
    return null;
  }
}
