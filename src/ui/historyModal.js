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

function parseSortableTimestamp(ts, saleId) {
  const idNum = Number(saleId);
  if (Number.isFinite(idNum) && idNum > 1_000_000_000_000) return idNum;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function initHistoryModal(trapFocus, getPageSize = () => 10, onSheetsStatusChange = null) {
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
    sheetsPill.classList.remove("checking", "expired");
    sheetsStatusDot.className = "";
    if (state === "checking") {
      sheetsPill.style.display = "";
      sheetsPill.classList.add("checking");
      sheetsStatusDot.className = "dot-blue";
      sheetsStatusText.textContent = "Checking\u2026";
      sheetsPill.title = "Google Sheets \u2014 checking connection";
    } else if (state === "connected") {
      // Hide status pill in steady state — only surface when disconnected
      sheetsPill.style.display = "none";
      onSheetsStatusChange?.(true);
    } else {
      sheetsPill.style.display = "";
      sheetsPill.classList.add("expired");
      sheetsStatusDot.className = "dot";
      sheetsStatusText.textContent = "Re-authorize";
      sheetsPill.title = "Google Sheets \u2014 click to re-authorize";
      onSheetsStatusChange?.(false);
    }
  }

  let allHits = [];
  let txnMap  = new Map();
  let txnList = [];
  let sortCol = "ts";
  let sortDir = -1;
  let page    = 0;
  const expanded = {};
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
  const SORT_COLS = [
    { key: "ts",    label: "Date",      align: "left" },
    { key: "total", label: "Txn Total", align: "right" },
    { key: "items", label: "Items",     align: "right" },
  ];
  const N_COLS    = DATA_COLS.length + 2;
  const DATE_SPAN = N_COLS - SORT_COLS.length - 1;

  // Date=0, SaleID=1, Card=2, Set=3, SetName=4, Num=5,
  // Foil=6, Condition=7, Qty=8, UnitPrice=9, LineTotal=10, SKU=11,
  // Optional sale-level metadata: Credit=12, Tax=13, SaleTotal=14
  function rowToHit(row, sheetRow = 0) {
    const parseOptNum = v => {
      if (v === undefined || v === null || String(v).trim() === "") return null;
      const n = Number(String(v).replace(/[^0-9.-]/g, ""));
      return Number.isFinite(n) ? n : null;
    };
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
      credit:    parseOptNum(row[12]),
      tax:       parseOptNum(row[13]),
      saleTotal: parseOptNum(row[14]),
      _sheetRow: sheetRow,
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
    txnMap = new Map();
    for (const h of allHits) {
      if (!txnMap.has(h.saleId)) txnMap.set(h.saleId, []);
      txnMap.get(h.saleId).push(h);
    }
    txnList = [];
    for (const [saleId, hits] of txnMap) {
      const matchHits = q ? hits.filter(h => h.name.toLowerCase().includes(q)) : hits.slice();
      if (!matchHits.length) continue;
      const lineSum   = hits.reduce((s, h) => s + h.lineTotal, 0);
      const metaHit   = hits.find(h => h.saleTotal != null);
      const total     = metaHit ? metaHit.saleTotal : lineSum;
      const credit    = metaHit?.credit ?? 0;
      const tax       = metaHit?.tax    ?? 0;
      const itemCount = hits.reduce((s, h) => s + (h.qty || 1), 0);
      const ts        = hits[0].ts;
      const sortTs    = parseSortableTimestamp(ts, saleId);
      txnList.push({ saleId, ts, sortTs, hits, matchHits, total, credit, tax, itemCount });
    }
    const col = sortCol, dir = sortDir;
    txnList.sort((a, b) => {
      const av = col === "ts" ? a.sortTs : col === "total" ? a.total : a.itemCount;
      const bv = col === "ts" ? b.sortTs : col === "total" ? b.total : b.itemCount;
      return av < bv ? -dir : av > bv ? dir : 0;
    });
  }

  function render() {
    const PAGE_SIZE = Math.max(5, Math.min(100, Number(getPageSize()) || 10));
    const totalPages = Math.max(1, Math.ceil(txnList.length / PAGE_SIZE));
    page = Math.min(page, totalPages - 1);
    const pageTxns = txnList.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

    const q = searchInput.value.trim().toLowerCase();
    const totalQty = allHits.reduce((s, h) => s + (h.qty || 1), 0);
    countSpan.textContent = txnList.length === txnMap.size
      ? `${totalQty} item${totalQty !== 1 ? "s" : ""} across ${txnMap.size} sale${txnMap.size !== 1 ? "s" : ""}`
      : `${txnList.length} matching sale${txnList.length !== 1 ? "s" : ""} (of ${txnMap.size})`;

    if (!txnList.length) {
      resultsDiv.innerHTML = allHits.length
        ? `<div class="history-empty">No results for \u201c${esc(searchInput.value.trim())}\u201d.</div>`
        : `<div class="history-empty">No sales recorded yet.</div>`;
      return;
    }

    const thHtml = `<th style="width:24px"></th>`
      + SORT_COLS.map(c => {
          const active  = c.key === sortCol;
          const arrow   = active ? (sortDir === 1 ? "\u2191" : "\u2193") : "\u21c5";
          const alignSt = c.align === "right" ? "text-align:right;" : "";
          const span    = c.key === "ts" ? DATE_SPAN : 1;
          return `<th class="history-th${active ? " history-th--active" : ""}" data-col="${c.key}" style="${alignSt}" colspan="${span}">${esc(c.label)}<span class="history-sort-icon">${arrow}</span></th>`;
        }).join("")
      + `<th style="width:32px"></th>`;

    const tbHtml = pageTxns.map(txn => {
      const isOpen    = !!expanded[txn.saleId];
      const isPending = txn.saleId === pendingDelete;

      const metaNote = (txn.credit > 0 || txn.tax > 0)
        ? ` <span style="color:var(--muted);font-size:10px">(${txn.credit > 0 ? `−${fmt(txn.credit)} cr` : ""}${txn.credit > 0 && txn.tax > 0 ? ", " : ""}${txn.tax > 0 ? `+${fmt(txn.tax)} tax` : ""})</span>`
        : "";

      let txnRow;
      if (isPending) {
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
            ${metaNote}
            ${q ? `&nbsp;<span style="color:var(--accent);font-size:10px">${txn.matchHits.length} match${txn.matchHits.length !== 1 ? "es" : ""}</span>` : ""}
          </td>
          <td style="text-align:right">${fmt(txn.total)}</td>
          <td style="text-align:right">${txn.itemCount} item${txn.itemCount !== 1 ? "s" : ""}</td>
          <td><button class="history-del-btn" title="Delete transaction" data-sale="${esc(txn.saleId)}">\u2715</button></td>
        </tr>`;
      }

      const dataHeader = `<tr class="history-sibling-row${isOpen ? "" : " hidden"}" data-sale="${esc(txn.saleId)}">
        <th></th>
        ${DATA_COLS.map(c => {
          const alignSt = c.align === "right" ? "text-align:right;" : "";
          return `<th class="history-th" style="font-size:11px;${alignSt}cursor:default">${esc(c.label)}</th>`;
        }).join("")}<th></th>
      </tr>`;

      const matchSet = new Set(txn.matchHits);
      const itemRows = txn.hits.map(h => {
        const isMatch = q && matchSet.has(h);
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

    const pagerHtml = txnList.length > PAGE_SIZE
      ? `<div class="history-pager">
           <button class="btn-sm history-pager-btn" data-dir="-1"${page === 0 ? " disabled" : ""}>\u2190 Prev</button>
           <span>Page ${page + 1} of ${totalPages}</span>
           <button class="btn-sm history-pager-btn" data-dir="1"${page >= totalPages - 1 ? " disabled" : ""}>Next \u2192</button>
         </div>`
      : "";

    resultsDiv.innerHTML =
      `<table class="history-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbHtml}</tbody></table>${pagerHtml}`;

    resultsDiv.querySelectorAll(".history-th[data-col]").forEach(th => {
      th.addEventListener("click", () => {
        const col = th.dataset.col;
        if (col === sortCol) { sortDir = -sortDir; }
        else { sortCol = col; sortDir = col === "ts" || col === "total" ? -1 : 1; }
        buildTxnList(searchInput.value);
        render();
      });
    });

    resultsDiv.querySelectorAll(".history-txn-row").forEach(row => {
      row.addEventListener("click", e => {
        if (e.target.closest("button")) return;
        const id   = row.dataset.sale;
        expanded[id] = !expanded[id];
        const isNowOpen = expanded[id];
        row.classList.toggle("open", isNowOpen);
        resultsDiv.querySelectorAll(`.history-sibling-row[data-sale="${CSS.escape(id)}"]`)
          .forEach(r => r.classList.toggle("hidden", !isNowOpen));
      });
    });

    resultsDiv.querySelectorAll(".history-del-btn").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        pendingDelete = btn.dataset.sale;
        render();
      });
    });

    resultsDiv.querySelectorAll(".history-confirm-del").forEach(btn => {
      btn.addEventListener("click", async e => {
        e.stopPropagation();
        btn.disabled = true;
        btn.textContent = "\u2026";
        await deleteTransaction(btn.dataset.sale);
      });
    });

    resultsDiv.querySelectorAll(".history-cancel-del").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        pendingDelete = null;
        render();
      });
    });

    resultsDiv.querySelectorAll(".history-pager-btn").forEach(btn => {
      btn.addEventListener("click", () => { page += Number(btn.dataset.dir); render(); });
    });
  }

  /** Delete all sheet rows for a transaction, shift remaining _sheetRow indices, and re-render. */
  async function deleteTransaction(saleId) {
    const hitsForTxn = allHits.filter(h => h.saleId === saleId);
    if (!hitsForTxn.length) { pendingDelete = null; render(); return; }

    const rowNums = hitsForTxn.map(h => h._sheetRow).filter(n => n > 0);
    if (rowNums.length !== hitsForTxn.length) {
      pendingDelete = null;
      render();
      resultsDiv.insertAdjacentHTML("beforeend",
        `<div style="color:var(--red,#ef4444);padding:6px 8px;font-size:12px">\u26a0 Row numbers missing \u2014 please reload the history and try again.</div>`);
      return;
    }

    let token;
    try { token = await getAuthToken(false); }
    catch {
      setSheetsStatus("error");
      pendingDelete = null; render(); return;
    }

    try {
      await sheetsDeleteRows(rowNums, token);
      // Adjust remaining _sheetRow indices to account for deleted rows above them
      // so subsequent deletions in the same modal session never hit the wrong rows.
      allHits = allHits
        .filter(h => h.saleId !== saleId)
        .map(h => {
          const shift = rowNums.reduce((c, rn) => c + (rn < h._sheetRow ? 1 : 0), 0);
          return shift ? { ...h, _sheetRow: h._sheetRow - shift } : h;
        });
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
      pendingDelete = null;
      render();
      if (err.status !== 401) {
        resultsDiv.insertAdjacentHTML("beforeend",
          `<div style="color:var(--red,#ef4444);padding:6px 8px;font-size:12px">\u26a0 Delete failed: ${esc(err.message)}</div>`);
      }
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
      return false;
    }
    let rows;
    try { rows = await sheetsReadAll(token); }
    catch (err) {
      allHits = []; txnMap = new Map(); txnList = [];
      countSpan.textContent = "";
      setSheetsStatus("error");
      if (err.status === 401) {
        chrome.identity.removeCachedAuthToken({ token }, () => {});
        resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Session expired \u2014 click <strong>Re-authorize</strong> in the header.</div>`;
      } else {
        resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Could not load sales history: ${esc(err.message)}</div>`;
      }
      return false;
    }
    allHits = rows.map((row, i) => rowToHit(row, i + 2));
    setSheetsStatus("connected");
    return true;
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
    const ok = await loadAll();
    if (!ok) return;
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

  sheetsPill.addEventListener("click", async () => {
    if (!sheetsPill.classList.contains("expired")) return;
    setSheetsStatus("checking");
    sheetsPill.classList.add("checking");
    try {
      await refreshAuthToken();
      const ok = await loadAll();
      if (ok) {
        sortCol = "ts"; sortDir = -1;
        applyFilter();
      }
    } catch (err) {
      setSheetsStatus("error");
      console.warn("[POS] Re-auth failed:", err);
    }
  });
}
