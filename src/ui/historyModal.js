/**
 * historyModal.js
 * Sets up the sale-history modal for the TCG POS Chrome extension.
 * Reads past transactions from Google Sheets and renders them in a
 * searchable, sortable, paginated table.
 */

import { getAuthToken, refreshAuthToken, sheetsReadAll } from "./sheetsIntegration.js";

function fmt(n) { return "$" + (Number(n)||0).toFixed(2); }
function esc(s) {
  return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

export function initHistoryModal(trapFocus) {
  const PAGE_SIZE   = 10;   // transactions per page
  const modal       = document.getElementById("history-modal");
  const searchInput = document.getElementById("history-search");
  const resultsDiv  = document.getElementById("history-results");
  const countSpan   = document.getElementById("history-count");
  const openBtn        = document.getElementById("history-btn");
  const closeFtrBtn    = document.getElementById("close-history-footer-btn");
  const sheetsPill     = document.getElementById("sheets-status-pill");
  const sheetsStatusDot  = document.getElementById("sheets-status-dot");
  const sheetsStatusText = document.getElementById("sheets-status-text");
  let trapCleanup      = null;

  function setSheetsStatus(state) {
    // state: "checking" | "connected" | "error"
    sheetsPill.classList.remove("checking", "expired");
    sheetsStatusDot.className = "";
    if (state === "checking") {
      sheetsPill.classList.add("checking");
      sheetsStatusDot.className = "dot-blue";
      sheetsStatusText.textContent = "Checking\u2026";
      sheetsPill.title = "Google Sheets \u2014 checking connection";
    } else if (state === "connected") {
      sheetsStatusDot.className = "dot";   // green dot
      sheetsStatusText.textContent = "Sheets Connected";
      sheetsPill.title = "Google Sheets \u2014 connected";
    } else {
      sheetsPill.classList.add("expired");
      sheetsStatusDot.className = "dot";   // .expired .dot → red via CSS
      sheetsStatusText.textContent = "Re-authorize";
      sheetsPill.title = "Google Sheets \u2014 click to re-authorize";
    }
  }

  // All rows loaded from the sheet, as hit objects
  let allHits = [];
  // Map of saleId → hit[] (all rows in that transaction), built once after load
  let txnMap  = new Map();
  // The de-duped, sorted list of transactions shown; each entry = { saleId, ts, hits, matchHits }
  // matchHits: hits that matched the query (highlighted); hits: full transaction
  let txnList = [];
  let sortCol = "ts";
  let sortDir = -1;
  let page    = 0;
  // Track which saleIds are expanded { saleId: bool }
  const expanded = {};

  const DATA_COLS = [
    { key: "name",      label: "Card",       align: "left",  cellStyle: "" },
    { key: "set",       label: "Set",        align: "left",  cellStyle: "color:var(--muted)" },
    { key: "foilType",  label: "Foil",       align: "left",  cellStyle: "color:var(--muted)" },
    { key: "condition", label: "Condition",  align: "left",  cellStyle: "color:var(--muted)" },
    { key: "qty",       label: "Qty",        align: "right", cellStyle: "" },
    { key: "unitPrice", label: "Unit Price", align: "right", cellStyle: "" },
    { key: "lineTotal", label: "Line Total", align: "right", cellStyle: "color:var(--green)" },
  ];
  // Sortable header columns (transaction-level sort)
  const SORT_COLS = [
    { key: "ts",    label: "Date",        align: "left" },
    { key: "total", label: "Txn Total",   align: "right" },
    { key: "items", label: "Items",       align: "right" },
  ];
  const N_COLS = DATA_COLS.length + 1; // +1 for the expand-toggle column

  // Date=0, SaleID=1, Card=2, Set=3, SetName=4, Num=5,
  // Foil=6, Condition=7, Qty=8, UnitPrice=9, LineTotal=10, SKU=11
  function rowToHit(row) {
    return {
      ts:        row[0] || "",
      saleId:    row[1] || "",
      name:      row[2] || "",
      set:       row[3] || "",
      setName:   row[4] || "",
      num:       row[5] || "",
      foilType:  row[6] || "",
      condition: row[7] || "",
      qty:       Number(row[8])  || 0,
      unitPrice: Number(row[9])  || 0,
      lineTotal: Number(row[10]) || 0,
      sku:       row[11] || "",
    };
  }

  function cellHtml(h, key) {
    switch (key) {
      case "name":      return `<strong>${esc(h.name)}</strong>`;
      case "set":       return esc(h.set) + (h.num ? ` #${esc(h.num)}` : "");
      case "foilType":  return esc(h.foilType);
      case "condition": return esc(h.condition);
      case "qty":       return String(h.qty);
      case "unitPrice": return fmt(h.unitPrice);
      case "lineTotal": return fmt(h.lineTotal);
    }
    return "";
  }

  /** Build txnMap and txnList from allHits, applying query filter. */
  function buildTxnList(query) {
    const q = query.trim().toLowerCase();
    // Rebuild txnMap (always from full allHits)
    txnMap = new Map();
    for (const h of allHits) {
      if (!txnMap.has(h.saleId)) txnMap.set(h.saleId, []);
      txnMap.get(h.saleId).push(h);
    }
    // Build txnList: one entry per transaction that has >=1 match
    txnList = [];
    for (const [saleId, hits] of txnMap) {
      const matchHits = q ? hits.filter(h => h.name.toLowerCase().includes(q)) : hits.slice();
      if (!matchHits.length) continue;
      const total = hits.reduce((s, h) => s + h.lineTotal, 0);
      const ts    = hits[0].ts;   // all rows in a txn share the same ts
      txnList.push({ saleId, ts, hits, matchHits, total, itemCount: hits.length });
    }
    // Apply sort
    const col = sortCol, dir = sortDir;
    txnList.sort((a, b) => {
      const av = col === "ts" ? a.ts : col === "total" ? a.total : a.itemCount;
      const bv = col === "ts" ? b.ts : col === "total" ? b.total : b.itemCount;
      return av < bv ? -dir : av > bv ? dir : 0;
    });
  }

  function render() {
    const totalPages = Math.max(1, Math.ceil(txnList.length / PAGE_SIZE));
    page = Math.min(page, totalPages - 1);
    const pageTxns = txnList.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

    const q = searchInput.value.trim().toLowerCase();
    countSpan.textContent = txnList.length === txnMap.size
      ? `${allHits.length} item${allHits.length !== 1 ? "s" : ""} across ${txnMap.size} sale${txnMap.size !== 1 ? "s" : ""}`
      : `${txnList.length} matching sale${txnList.length !== 1 ? "s" : ""} (of ${txnMap.size})`;

    if (!txnList.length) {
      resultsDiv.innerHTML = allHits.length
        ? `<div class="history-empty">No results for \u201c${esc(searchInput.value.trim())}\u201d.</div>`
        : `<div class="history-empty">No sales recorded yet.</div>`;
      return;
    }

    // ── Sort header ───────────────────────────────────────────────
    const thHtml = `<th style="width:24px"></th>` + SORT_COLS.map(c => {
      const active  = c.key === sortCol;
      const arrow   = active ? (sortDir === 1 ? "\u2191" : "\u2193") : "\u21c5";
      const alignSt = c.align === "right" ? "text-align:right;" : "";
      return `<th class="history-th${active ? " history-th--active" : ""}" data-col="${c.key}" style="${alignSt}" colspan="${c.key === "ts" ? N_COLS - SORT_COLS.length : 1}">${esc(c.label)}<span class="history-sort-icon">${arrow}</span></th>`;
    }).join("");

    // ── Transaction rows ──────────────────────────────────────────
    const tbHtml = pageTxns.map(txn => {
      const isOpen   = !!expanded[txn.saleId];
      const matchIds = new Set(txn.matchHits.map((_, i) => i));
      // Transaction summary row
      const txnRow = `<tr class="history-txn-row${isOpen ? " open" : ""}" data-sale="${esc(txn.saleId)}">
        <td colspan="${N_COLS}">
          <span class="history-txn-toggle">\u25B6</span>
          <strong>${esc(txn.ts)}</strong>
          <span style="margin-left:12px;color:var(--muted)">
            ${txn.itemCount} item${txn.itemCount !== 1 ? "s" : ""}
            &nbsp;&middot;&nbsp;
            ${fmt(txn.total)}
            ${q ? `&nbsp;&middot;&nbsp;<span style="color:var(--accent)">${txn.matchHits.length} match${txn.matchHits.length !== 1 ? "es" : ""}</span>` : ""}
          </span>
        </td>
      </tr>`;
      // Data header (always rendered, hidden when closed)
      const dataHeader = `<tr class="history-sibling-row${isOpen ? "" : " hidden"}" data-sale="${esc(txn.saleId)}">
        ${DATA_COLS.map(c => {
          const alignSt = c.align === "right" ? "text-align:right;" : "";
          return `<th class="history-th" style="font-size:11px;${alignSt}cursor:default">${esc(c.label)}</th>`;
        }).join("")}<th></th>
      </tr>`;
      // Line item rows — matches highlighted
      const matchSaleIds = new Set(txn.matchHits.map(h => h.name));
      const itemRows = txn.hits.map(h => {
        const isMatch = q && matchSaleIds.has(h.name);
        return `<tr class="history-sibling-row${isMatch ? " history-match-row" : ""}${isOpen ? "" : " hidden"}" data-sale="${esc(txn.saleId)}">
          ${DATA_COLS.map(c => {
            const alignSt = c.align === "right" ? "text-align:right;" : "";
            return `<td style="${alignSt}${c.cellStyle}">${cellHtml(h, c.key)}</td>`;
          }).join("")}<td></td>
        </tr>`;
      }).join("");
      return txnRow + dataHeader + itemRows;
    }).join("");

    // ── Pagination ────────────────────────────────────────────────
    const pagerHtml = txnList.length > PAGE_SIZE
      ? `<div class="history-pager">
           <button class="btn-sm history-pager-btn" data-dir="-1"${page === 0 ? " disabled" : ""}>\u2190 Prev</button>
           <span>Page ${page + 1} of ${totalPages}</span>
           <button class="btn-sm history-pager-btn" data-dir="1"${page >= totalPages - 1 ? " disabled" : ""}>Next \u2192</button>
         </div>`
      : "";

    resultsDiv.innerHTML =
      `<table class="history-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table>${pagerHtml}`;

    // Sort-header clicks
    resultsDiv.querySelectorAll(".history-th[data-col]").forEach(th => {
      th.addEventListener("click", () => {
        const col = th.dataset.col;
        if (col === sortCol) { sortDir = -sortDir; }
        else { sortCol = col; sortDir = col === "ts" || col === "total" ? -1 : 1; }
        buildTxnList(searchInput.value);
        render();
      });
    });

    // Expand / collapse transaction rows
    resultsDiv.querySelectorAll(".history-txn-row").forEach(row => {
      row.addEventListener("click", () => {
        const id   = row.dataset.sale;
        expanded[id] = !expanded[id];
        const isNowOpen = expanded[id];
        row.classList.toggle("open", isNowOpen);
        resultsDiv.querySelectorAll(`.history-sibling-row[data-sale="${CSS.escape(id)}"]`)
          .forEach(r => r.classList.toggle("hidden", !isNowOpen));
      });
    });

    // Pagination clicks
    resultsDiv.querySelectorAll(".history-pager-btn").forEach(btn => {
      btn.addEventListener("click", () => { page += Number(btn.dataset.dir); render(); });
    });
  }

  async function loadAll() {
    setSheetsStatus("checking");
    let token;
    try { token = await getAuthToken(false); }
    catch {
      allHits = []; txnMap = new Map(); txnList = [];
      countSpan.textContent = "";
      setSheetsStatus("error");
      resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Not authorized \u2014 click <strong>Re-authorize</strong> in the header to connect.</div>`;
      return;
    }
    let rows;
    try { rows = await sheetsReadAll(token); }
    catch (err) {
      if (err.status === 401) {
        chrome.identity.removeCachedAuthToken({ token }, () => {});
        allHits = []; txnMap = new Map(); txnList = [];
        setSheetsStatus("error");
        resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Session expired \u2014 click <strong>Re-authorize</strong> in the header.</div>`;
        return;
      }
      throw err;
    }
    allHits = rows.map(rowToHit);
    setSheetsStatus("connected");
  }

  function applyFilter() {
    buildTxnList(searchInput.value);
    page = 0;
    render();
  }

  async function open() {
    modal.classList.add("open");
    trapCleanup = trapFocus(modal);
    searchInput.focus();
    resultsDiv.innerHTML = `<div class="history-empty">Loading\u2026</div>`;
    countSpan.textContent = "";
    await loadAll();
    sortCol = "ts"; sortDir = -1;
    applyFilter();
  }

  function close() {
    if (trapCleanup) { trapCleanup(); trapCleanup = null; }
    modal.classList.remove("open");
  }

  openBtn.addEventListener("click", open);
  closeFtrBtn.addEventListener("click", close);
  modal.addEventListener("click", e => { if (e.target === modal) close(); });
  modal.addEventListener("keydown", e => { if (e.key === "Escape") close(); });

  let _debounce = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(_debounce);
    _debounce = setTimeout(applyFilter, 200);
  });
  searchInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { clearTimeout(_debounce); applyFilter(); }
  });

  // ── Sheets status pill — click to re-authorize when in error state ──
  sheetsPill.addEventListener("click", async () => {
    if (!sheetsPill.classList.contains("expired")) return;  // only act when errored
    setSheetsStatus("checking");
    sheetsPill.classList.add("checking");   // disable while working
    try {
      await refreshAuthToken();
      await loadAll();
      sortCol = "ts"; sortDir = -1;
      applyFilter();
    } catch (err) {
      setSheetsStatus("error");
      console.warn("[POS] Re-auth failed:", err);
    }
  });
}
