/**
 * historyModal.js
 * Sets up the sale-history modal for the TCG POS Chrome extension.
 * Reads past transactions from Google Sheets and renders them in a
 * searchable, sortable, paginated table.
 */

import { getAuthToken, refreshAuthToken, sheetsReadAll, sheetsDeleteRows } from "./sheetsIntegration.js";

function fmt(n) { return "$" + (Number(n)||0).toFixed(2); }
function esc(s) {
  return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

export function initHistoryModal(trapFocus, getPageSize = () => 10) {
  // PAGE_SIZE is read dynamically so the settings pane can change it at runtime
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
  // saleId pending inline-confirm delete, or null
  let pendingDelete = null;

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
  // N_COLS: 1 (expand toggle) + DATA_COLS + 1 (delete col) = DATA_COLS.length + 2
  // Sort header:  [toggle] [Date…colspan DATE_SPAN] [Txn Total] [Items] [delete]
  // Txn row:      [toggle] [date…colspan DATE_SPAN] [total]     [items] [del-btn]
  // Data header:  [empty]  [Card] [Set] … [LineTotal]           [empty]
  // Data rows:    [empty]  [card] [set] … [lineTotal]           [empty]
  const N_COLS    = DATA_COLS.length + 2;          // 9
  const DATE_SPAN = N_COLS - SORT_COLS.length - 1; // 9 - 3 - 1 = 5

  // Date=0, SaleID=1, Card=2, Set=3, SetName=4, Num=5,
  // Foil=6, Condition=7, Qty=8, UnitPrice=9, LineTotal=10, SKU=11
  function rowToHit(row, sheetRow = 0) {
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
      _sheetRow: sheetRow,   // 1-based sheet row number, used for deletion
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
    const PAGE_SIZE = Math.max(5, Math.min(100, Number(getPageSize()) || 10));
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
    // Columns: [toggle] [Date…DATE_SPAN] [Txn Total] [Items] [delete]
    const thHtml = `<th style="width:24px"></th>`
      + SORT_COLS.map(c => {
          const active  = c.key === sortCol;
          const arrow   = active ? (sortDir === 1 ? "\u2191" : "\u2193") : "\u21c5";
          const alignSt = c.align === "right" ? "text-align:right;" : "";
          const span    = c.key === "ts" ? DATE_SPAN : 1;
          return `<th class="history-th${active ? " history-th--active" : ""}" data-col="${c.key}" style="${alignSt}" colspan="${span}">${esc(c.label)}<span class="history-sort-icon">${arrow}</span></th>`;
        }).join("")
      + `<th style="width:32px"></th>`;

    // ── Transaction rows ──────────────────────────────────────────
    const tbHtml = pageTxns.map(txn => {
      const isOpen   = !!expanded[txn.saleId];
      const isPending = txn.saleId === pendingDelete;
      const _matchIds = new Set(txn.matchHits.map((_, i) => i)); // reserved for future per-row highlighting

      // Transaction summary row — columns align with SORT header
      let txnRow;
      if (isPending) {
        // Inline confirmation state: replace row content with confirm UI
        txnRow = `<tr class="history-txn-row history-txn-row--pending${isOpen ? " open" : ""}" data-sale="${esc(txn.saleId)}">
          <td><span class="history-txn-toggle">\u25B6</span></td>
          <td colspan="${DATE_SPAN}" style="color:var(--text)">
            <strong>Delete this transaction?</strong>
            <span style="color:var(--muted);margin-left:8px">${txn.itemCount} item${txn.itemCount !== 1 ? "s" : ""} \u00b7 ${fmt(txn.total)}</span>
          </td>
          <td style="text-align:right">
            <button class="btn-sm history-confirm-del" data-sale="${esc(txn.saleId)}" style="background:var(--red,#ef4444);color:#fff;border:none">Delete</button>
          </td>
          <td style="text-align:right">
            <button class="btn-sm history-cancel-del" data-sale="${esc(txn.saleId)}">Cancel</button>
          </td>
          <td></td>
        </tr>`;
      } else {
        txnRow = `<tr class="history-txn-row${isOpen ? " open" : ""}" data-sale="${esc(txn.saleId)}">
          <td><span class="history-txn-toggle">\u25B6</span></td>
          <td colspan="${DATE_SPAN}">
            <strong>${esc(txn.ts)}</strong>
            ${q ? `&nbsp;<span style="color:var(--accent);font-size:10px">${txn.matchHits.length} match${txn.matchHits.length !== 1 ? "es" : ""}</span>` : ""}
          </td>
          <td style="text-align:right">${fmt(txn.total)}</td>
          <td style="text-align:right">${txn.itemCount} item${txn.itemCount !== 1 ? "s" : ""}</td>
          <td><button class="history-del-btn" title="Delete transaction" data-sale="${esc(txn.saleId)}">\u2715</button></td>
        </tr>`;
      }

      // Data header (always rendered, hidden when closed)
      // Columns: [empty toggle] [Card] [Set] [Foil] [Condition] [Qty] [Unit Price] [Line Total] [empty delete]
      const dataHeader = `<tr class="history-sibling-row${isOpen ? "" : " hidden"}" data-sale="${esc(txn.saleId)}">
        <th></th>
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
          <td></td>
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
      row.addEventListener("click", e => {
        // Don't expand/collapse when clicking action buttons inside the row
        if (e.target.closest("button")) return;
        const id   = row.dataset.sale;
        expanded[id] = !expanded[id];
        const isNowOpen = expanded[id];
        row.classList.toggle("open", isNowOpen);
        resultsDiv.querySelectorAll(`.history-sibling-row[data-sale="${CSS.escape(id)}"]`)
          .forEach(r => r.classList.toggle("hidden", !isNowOpen));
      });
    });

    // Delete button — start inline confirmation
    resultsDiv.querySelectorAll(".history-del-btn").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        pendingDelete = btn.dataset.sale;
        render();
      });
    });

    // Inline confirm — proceed with deletion
    resultsDiv.querySelectorAll(".history-confirm-del").forEach(btn => {
      btn.addEventListener("click", async e => {
        e.stopPropagation();
        btn.disabled = true;
        btn.textContent = "\u2026";
        await deleteTransaction(btn.dataset.sale);
      });
    });

    // Inline cancel — dismiss confirmation
    resultsDiv.querySelectorAll(".history-cancel-del").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        pendingDelete = null;
        render();
      });
    });

    // Pagination clicks
    resultsDiv.querySelectorAll(".history-pager-btn").forEach(btn => {
      btn.addEventListener("click", () => { page += Number(btn.dataset.dir); render(); });
    });
  }

  /** Delete all sheet rows for a transaction, then refresh the view. */
  async function deleteTransaction(saleId) {
    const hitsForTxn = allHits.filter(h => h.saleId === saleId);
    if (!hitsForTxn.length) { pendingDelete = null; render(); return; }

    const rowNums = hitsForTxn.map(h => h._sheetRow).filter(n => n > 0);
    if (rowNums.length !== hitsForTxn.length) {
      // Some hits lack row numbers — cannot safely delete partial transaction
      resultsDiv.insertAdjacentHTML("beforeend",
        `<div style="color:var(--red,#ef4444);padding:6px 8px;font-size:12px">\u26a0 Row numbers missing \u2014 please reload the history and try again.</div>`);
      pendingDelete = null; render(); return;
    }

    let token;
    try { token = await getAuthToken(false); }
    catch {
      setSheetsStatus("error");
      pendingDelete = null; render(); return;
    }

    try {
      await sheetsDeleteRows(rowNums, token);
      // Remove from in-memory list and re-render
      allHits = allHits.filter(h => h.saleId !== saleId);
      delete expanded[saleId];
      pendingDelete = null;
      buildTxnList(searchInput.value);
      render();
    } catch (err) {
      if (err.status === 401) {
        chrome.identity.removeCachedAuthToken({ token }, () => {});
        setSheetsStatus("error");
      } else {
        console.error("[POS] History delete failed:", err);
      }
      pendingDelete = null; render();
    }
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
    // Pass each row's 1-based sheet row number (header is row 1, data starts at row 2)
    allHits = rows.map((row, i) => rowToHit(row, i + 2));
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
    pendingDelete = null;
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
