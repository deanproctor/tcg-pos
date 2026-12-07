/**
 * historyModal.js
 * Sets up the sale-history modal for the TCG POS Chrome extension.
 * Reads both in-store transactions (`In-Store Sales`) and synced online orders
 * (`Online Sales`) from Google Sheets and renders them in a searchable,
 * channel-filterable, sortable, paginated table.
 */

import {
  getAuthToken, refreshAuthToken, getSheetConfig, sheetsReadAll, sheetsReadTab, sheetsDeleteRows,
} from "./sheetsIntegration.js";
import { idbGet, idbSet, idbDelete, IDB_KEYS } from "../api/idbCache.js";
import { isToolHelpOpen } from "./toolHelp.js";

function fmt(n) { return "$" + (Number(n)||0).toFixed(2); }
function esc(s) {
  return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

function parseNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const n = Number(String(v || "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function parseOptNum(v) {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * Parses a transaction timestamp into epoch ms for sorting.
 * Uses numeric epoch saleIds for in-store transactions and anchors
 * date-only ISO strings (from `Online Sales`) at local noon to avoid UTC day shifts.
 */
export function parseSortableTimestamp(ts, saleId) {
  const idNum = Number(saleId);
  if (Number.isFinite(idNum) && idNum > 1_000_000_000_000) return idNum;
  const raw = String(ts || "").trim();
  const isoDate = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoDate) {
    return new Date(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]), 12, 0, 0).getTime();
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Maps a row from the `In-Store Sales` tab into a normalized history line hit. */
export function rowToInStoreHit(row, sheetRow = 0) {
  const saleId = row[1] || "";
  return {
    channel:       "in-store",
    channelLabel:  "In-Store",
    channelSource: "In-Store",
    txnKey:        `in-store:${saleId}`,
    ts:            row[0] || "",
    saleId,
    name:          row[2] || "",
    set:           row[3] || "",
    setName:       row[4] || "",
    num:           row[5] || "",
    foilType:      row[6] || "",
    condition:     row[7] || "",
    qty:           parseNum(row[8]),
    unitPrice:     parseNum(row[9]),
    lineTotal:     parseNum(row[10]),
    sku:           row[11] || "",
    credit:        parseOptNum(row[12]),
    tax:           parseOptNum(row[13]),
    saleTotal:     parseOptNum(row[14]),
    shipping:      null,
    estFees:       null,
    estNet:        null,
    status:        "",
    _sheetRow:     sheetRow,
  };
}

/** Maps a row from the `Online Sales` tab into a normalized history line hit. */
export function rowToOnlineHit(row) {
  const orderNum = row[1] || "";
  const channelSource = String(row[3] || "").trim() || "TCGplayer";
  const setName = row[6] || "";
  return {
    channel:       "online",
    channelLabel:  "Online",
    channelSource,
    txnKey:        `online:${orderNum}`,
    ts:            row[0] || "",
    saleId:        orderNum,
    name:          row[5] || "",
    set:           setName,
    setName,
    num:           "",
    foilType:      row[8] || "",
    condition:     row[7] || "",
    qty:           parseNum(row[10]),
    unitPrice:     parseNum(row[11]),
    lineTotal:     parseNum(row[12]),
    sku:           row[13] || "",
    credit:        null,
    tax:           null,
    saleTotal:     null,
    shipping:      parseOptNum(row[14]),
    estFees:       parseOptNum(row[15]),
    estNet:        parseOptNum(row[16]),
    status:        row[2] || "",
    _sheetRow:     0,
  };
}

/**
 * Groups normalized line hits by `txnKey`, applies channel and text filters,
 * computes transaction summaries, and returns `{ txnMap, txnList }`.
 */
export function groupAndFilterTxns(allHits, {
  query         = "",
  channelFilter = "all",
  sortCol       = "ts",
  sortDir       = -1,
} = {}) {
  const q = String(query || "").trim().toLowerCase();
  const txnMap = new Map();
  for (const h of allHits) {
    if (!txnMap.has(h.txnKey)) txnMap.set(h.txnKey, []);
    txnMap.get(h.txnKey).push(h);
  }

  const txnList = [];
  for (const [txnKey, hits] of txnMap) {
    const first = hits[0];
    if (channelFilter !== "all" && first.channel !== channelFilter) continue;

    let matchHits;
    if (q) {
      const cardOrSet = hits.filter(
        h => h.name.toLowerCase().includes(q) || h.set.toLowerCase().includes(q)
      );
      const idMatch = String(first.saleId || "").toLowerCase().includes(q);
      matchHits = cardOrSet.length ? cardOrSet : (idMatch ? hits.slice() : []);
      if (!matchHits.length) continue;
    } else {
      matchHits = hits.slice();
    }

    const lineSum = hits.reduce((s, h) => s + h.lineTotal, 0);
    let total;
    let credit = 0;
    let tax = 0;
    let shipping = 0;
    let estFees = 0;
    let estNet = null;

    if (first.channel === "in-store") {
      const metaHit = hits.find(h => h.saleTotal != null);
      total  = metaHit ? metaHit.saleTotal : +lineSum.toFixed(2);
      credit = metaHit?.credit ?? 0;
      tax    = metaHit?.tax    ?? 0;
    } else {
      const shipHit = hits.find(h => h.shipping != null);
      const feeHit  = hits.find(h => h.estFees != null);
      const netHit  = hits.find(h => h.estNet != null);
      shipping = shipHit?.shipping ?? 0;
      estFees  = feeHit?.estFees ?? 0;
      estNet   = netHit?.estNet ?? null;
      total    = +(lineSum + shipping).toFixed(2);
    }

    const itemCount = hits.reduce((s, h) => s + (h.qty || 1), 0);
    const ts        = first.ts;
    const sortTs    = parseSortableTimestamp(ts, first.saleId);
    txnList.push({
      txnKey,
      saleId:        first.saleId,
      channel:       first.channel,
      channelLabel:  first.channelLabel,
      channelSource: first.channelSource,
      status:        first.status,
      ts,
      sortTs,
      hits,
      matchHits,
      total,
      credit,
      tax,
      shipping,
      estFees,
      estNet,
      itemCount,
    });
  }

  txnList.sort((a, b) => {
    if (sortCol === "channel") {
      const cmp = a.channelLabel.localeCompare(b.channelLabel) * sortDir;
      return cmp !== 0 ? cmp : b.sortTs - a.sortTs;
    }
    const av = sortCol === "ts" ? a.sortTs : sortCol === "total" ? a.total : a.itemCount;
    const bv = sortCol === "ts" ? b.sortTs : sortCol === "total" ? b.total : b.itemCount;
    return av < bv ? -sortDir : av > bv ? sortDir : 0;
  });

  return { txnMap, txnList };
}

export function initHistoryModal(trapFocus, getPageSize = () => 10, onSheetsStatusChange = null) {
  const modal           = document.getElementById("history-modal");
  const searchInput     = document.getElementById("history-search");
  const channelFilterEl = document.getElementById("history-channel-filter");
  const resultsDiv      = document.getElementById("history-results");
  const countSpan       = document.getElementById("history-count");
  const openBtn         = document.getElementById("history-btn");
  const closeBtn        = document.getElementById("close-history-btn");
  const closeFtrBtn     = document.getElementById("close-history-footer-btn");
  const sheetsPill      = document.getElementById("sheets-status-pill");
  const sheetsStatusDot = document.getElementById("sheets-status-dot");
  const sheetsStatusText = document.getElementById("sheets-status-text");
  let trapCleanup       = null;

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
    { key: "ts",      label: "Date",      align: "left" },
    { key: "channel", label: "Channel",   align: "left" },
    { key: "total",   label: "Txn Total", align: "right" },
    { key: "items",   label: "Items",     align: "right" },
  ];
  const N_COLS    = DATA_COLS.length + 2;
  const DATE_SPAN = N_COLS - SORT_COLS.length - 1;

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

  /** Build txnMap and txnList from allHits, applying query + channel filters. */
  function buildTxnList(query) {
    const res = groupAndFilterTxns(allHits, {
      query,
      channelFilter: channelFilterEl?.value || "all",
      sortCol,
      sortDir,
    });
    txnMap  = res.txnMap;
    txnList = res.txnList;
  }

  function render() {
    const PAGE_SIZE = Math.max(5, Math.min(100, Number(getPageSize()) || 10));
    const totalPages = Math.max(1, Math.ceil(txnList.length / PAGE_SIZE));
    page = Math.min(page, totalPages - 1);
    const pageTxns = txnList.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

    const q = searchInput.value.trim().toLowerCase();
    const channelVal = channelFilterEl?.value || "all";
    const totalQty = allHits.reduce((s, h) => s + (h.qty || 1), 0);
    if (txnList.length === txnMap.size) {
      let inStoreTxns = 0;
      let onlineTxns = 0;
      for (const hits of txnMap.values()) {
        if (hits[0]?.channel === "online") onlineTxns++;
        else inStoreTxns++;
      }
      const breakdown = (inStoreTxns > 0 && onlineTxns > 0)
        ? ` (${inStoreTxns} in-store, ${onlineTxns} online)`
        : "";
      countSpan.textContent =
        `${totalQty} item${totalQty !== 1 ? "s" : ""} across ${txnMap.size} sale${txnMap.size !== 1 ? "s" : ""}${breakdown}`;
    } else {
      countSpan.textContent =
        `${txnList.length} matching sale${txnList.length !== 1 ? "s" : ""} (of ${txnMap.size})`
        + (channelVal !== "all" ? ` \u00b7 ${channelVal === "online" ? "Online" : "In-Store"}` : "");
    }

    if (!txnList.length) {
      const emptyMsg = allHits.length
        ? (q
          ? `No results for \u201c${esc(searchInput.value.trim())}\u201d${channelVal !== "all" ? ` in ${channelVal === "online" ? "Online" : "In-Store"} sales` : ""}.`
          : `No ${channelVal === "online" ? "Online" : "In-Store"} sales found.`)
        : "No sales recorded yet.";
      resultsDiv.innerHTML = `<div class="history-empty">${emptyMsg}</div>`;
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
      const isOpen    = !!expanded[txn.txnKey];
      const isPending = txn.txnKey === pendingDelete;

      let metaNote = "";
      if (txn.channel === "online") {
        const extras = [];
        if (txn.shipping > 0) extras.push(`+${fmt(txn.shipping)} ship`);
        if (txn.estNet != null) extras.push(`net ${fmt(txn.estNet)}`);
        metaNote = ` <span style="color:var(--muted);font-size:10px">(Order #${esc(txn.saleId)}${extras.length ? ` \u00b7 ${extras.join(", ")}` : ""})</span>`;
      } else if (txn.credit > 0 || txn.tax > 0) {
        metaNote = ` <span style="color:var(--muted);font-size:10px">(${txn.credit > 0 ? `−${fmt(txn.credit)} cr` : ""}${txn.credit > 0 && txn.tax > 0 ? ", " : ""}${txn.tax > 0 ? `+${fmt(txn.tax)} tax` : ""})</span>`;
      }

      const channelBadge = `<span class="history-channel-badge history-channel-badge--${txn.channel}" title="${esc(txn.channelSource)}">${esc(txn.channelLabel)}</span>`;
      const delCell = txn.channel === "in-store"
        ? `<td><button class="history-del-btn" title="Delete transaction" data-sale="${esc(txn.txnKey)}">\u2715</button></td>`
        : `<td title="Online orders synced from TCGplayer cannot be deleted here"></td>`;

      let txnRow;
      if (isPending) {
        txnRow = `<tr class="history-txn-row history-txn-row--pending${isOpen ? " open" : ""}" data-sale="${esc(txn.txnKey)}">
          <td><span class="history-txn-toggle">\u25B6</span></td>
          <td colspan="${DATE_SPAN + 1}" style="color:var(--text)">
            <strong>Delete this transaction?</strong>
            <span style="color:var(--muted);margin-left:8px">${txn.itemCount} item${txn.itemCount !== 1 ? "s" : ""} \u00b7 ${fmt(txn.total)}</span>
          </td>
          <td style="text-align:right">
            <button class="btn-sm history-confirm-del" data-sale="${esc(txn.txnKey)}" style="background:var(--red,#ef4444);color:#fff;border:none">Delete</button>
          </td>
          <td style="text-align:right">
            <button class="btn-sm history-cancel-del" data-sale="${esc(txn.txnKey)}">Cancel</button>
          </td>
          <td></td>
        </tr>`;
      } else {
        txnRow = `<tr class="history-txn-row${isOpen ? " open" : ""}" data-sale="${esc(txn.txnKey)}">
          <td><span class="history-txn-toggle">\u25B6</span></td>
          <td colspan="${DATE_SPAN}">
            <strong>${esc(txn.ts)}</strong>
            ${metaNote}
            ${q ? `&nbsp;<span style="color:var(--accent);font-size:10px">${txn.matchHits.length} match${txn.matchHits.length !== 1 ? "es" : ""}</span>` : ""}
          </td>
          <td>${channelBadge}</td>
          <td style="text-align:right">${fmt(txn.total)}</td>
          <td style="text-align:right">${txn.itemCount} item${txn.itemCount !== 1 ? "s" : ""}</td>
          ${delCell}
        </tr>`;
      }

      const dataHeader = `<tr class="history-sibling-row${isOpen ? "" : " hidden"}" data-sale="${esc(txn.txnKey)}">
        <th></th>
        ${DATA_COLS.map(c => {
          const alignSt = c.align === "right" ? "text-align:right;" : "";
          return `<th class="history-th" style="font-size:11px;${alignSt}cursor:default">${esc(c.label)}</th>`;
        }).join("")}<th></th>
      </tr>`;

      const matchSet = new Set(txn.matchHits);
      const itemRows = txn.hits.map(h => {
        const isMatch = q && matchSet.has(h);
        return `<tr class="history-sibling-row${isMatch ? " history-match-row" : ""}${isOpen ? "" : " hidden"}" data-sale="${esc(txn.txnKey)}">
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

  /** Delete all sheet rows for an in-store transaction, shift remaining _sheetRow indices, and re-render. */
  async function deleteTransaction(txnKey) {
    const hitsForTxn = allHits.filter(h => h.txnKey === txnKey && h.channel === "in-store");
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
      // Adjust remaining in-store _sheetRow indices to account for deleted rows above them
      // so subsequent deletions in the same modal session never hit the wrong rows.
      allHits = allHits
        .filter(h => h.txnKey !== txnKey)
        .map(h => {
          if (h.channel !== "in-store") return h;
          const shift = rowNums.reduce((c, rn) => c + (rn < h._sheetRow ? 1 : 0), 0);
          return shift ? { ...h, _sheetRow: h._sheetRow - shift } : h;
        });
      delete expanded[txnKey];
      pendingDelete = null;
      idbDelete(IDB_KEYS.HISTORY_CACHE).catch(() => {});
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

  async function loadAll({ keepCachedOnError = false } = {}) {
    setSheetsStatus("checking");
    let token;
    try { token = await getAuthToken(false); }
    catch {
      setSheetsStatus("error");
      if (keepCachedOnError && allHits.length > 0) {
        countSpan.textContent = countSpan.textContent.replace(" · refreshing…", " · auth needed");
      } else {
        allHits = []; txnMap = new Map(); txnList = [];
        countSpan.textContent = "";
        resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Not authorized \u2014 click <strong>Re-authorize</strong> in the header to connect.</div>`;
      }
      return false;
    }
    let inStoreRows, onlineRows;
    try {
      [inStoreRows, onlineRows] = await Promise.all([
        sheetsReadAll(token),
        sheetsReadTab(getSheetConfig().onlineTab, token, { allowMissing: true }),
      ]);
    } catch (err) {
      setSheetsStatus("error");
      if (err.status === 401) {
        chrome.identity.removeCachedAuthToken({ token }, () => {});
      }
      if (keepCachedOnError && allHits.length > 0) {
        countSpan.textContent = countSpan.textContent.replace(
          " · refreshing…",
          err.status === 401 ? " · session expired" : " · cached"
        );
      } else {
        allHits = []; txnMap = new Map(); txnList = [];
        countSpan.textContent = "";
        if (err.status === 401) {
          resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Session expired \u2014 click <strong>Re-authorize</strong> in the header.</div>`;
        } else {
          resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Could not load sales history: ${esc(err.message)}</div>`;
        }
      }
      return false;
    }
    const inStoreHits = inStoreRows.map((row, i) => rowToInStoreHit(row, i + 2));
    const onlineHits  = onlineRows.map(row => rowToOnlineHit(row));
    allHits = [...inStoreHits, ...onlineHits];
    idbSet(IDB_KEYS.HISTORY_CACHE, { inStoreRows, onlineRows, ts: Date.now() }).catch(() => {});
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
    if (channelFilterEl) channelFilterEl.value = "all";
    searchInput.focus();
    pendingDelete = null;

    let hadCache = false;
    const cached = await idbGet(IDB_KEYS.HISTORY_CACHE);
    if (Array.isArray(cached?.inStoreRows) || Array.isArray(cached?.onlineRows)) {
      const inStoreHits = (cached.inStoreRows || []).map((row, i) => rowToInStoreHit(row, i + 2));
      const onlineHits  = (cached.onlineRows  || []).map(row => rowToOnlineHit(row));
      if (inStoreHits.length > 0 || onlineHits.length > 0) {
        allHits = [...inStoreHits, ...onlineHits];
        sortCol = "ts"; sortDir = -1;
        applyFilter();
        countSpan.textContent += " · refreshing…";
        hadCache = true;
      }
    }
    if (!hadCache) {
      resultsDiv.innerHTML = `<div class="history-empty">Loading\u2026</div>`;
      countSpan.textContent = "";
    }

    const ok = await loadAll({ keepCachedOnError: hadCache });
    if (!ok) return;
    sortCol = "ts"; sortDir = -1;
    applyFilter();
  }

  function close() {
    if (trapCleanup) { trapCleanup(); trapCleanup = null; }
    modal.classList.remove("open");
  }

  openBtn.addEventListener("click", open);
  closeBtn?.addEventListener("click", close);
  closeFtrBtn.addEventListener("click", close);
  modal.addEventListener("click", e => { if (e.target === modal) close(); });
  modal.addEventListener("keydown", e => { if (e.key === "Escape" && !isToolHelpOpen()) close(); });

  let _debounce = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(_debounce);
    _debounce = setTimeout(applyFilter, 200);
  });
  searchInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { clearTimeout(_debounce); applyFilter(); }
  });
  channelFilterEl?.addEventListener("change", applyFilter);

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
