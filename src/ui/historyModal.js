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
import { showConfirmModal } from "./checkout.js";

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

/** Maps a row from the `Card Buys` tab into a normalized history line hit. */
export function rowToBuyHit(row) {
  const buyId        = row[1] || "";
  const qty          = parseNum(row[8]);
  const market       = parseNum(row[9]);
  const cash         = parseNum(row[10]);
  const credit       = parseNum(row[11]);
  const payoutMethod = String(row[13] || "").trim();
  const customerName = String(row[14] || "").trim();
  const isCredit     = payoutMethod.toLowerCase().includes("credit");
  const effective    = isCredit ? credit : cash;
  return {
    channel:       "buy",
    channelLabel:  "Card Buy",
    channelSource: isCredit ? "Card Buy (Store Credit)" : "Card Buy (Cash)",
    txnKey:        `buy:${buyId}`,
    ts:            row[0] || "",
    saleId:        buyId,
    name:          row[2] || "",
    set:           row[3] || "",
    setName:       row[4] || "",
    num:           row[5] || "",
    foilType:      row[6] || "",
    condition:     row[7] || "",
    qty,
    unitPrice:     effective,
    lineTotal:     +(effective * qty).toFixed(2),
    marketPrice:   market,
    cashOffer:     cash,
    creditOffer:   credit,
    payoutLabel:   isCredit ? "Store Credit" : (payoutMethod || "Cash"),
    customerName,
    sku:           row[12] || "",
    credit:        null,
    tax:           null,
    saleTotal:     null,
    shipping:      null,
    estFees:       null,
    estNet:        null,
    status:        "",
    _sheetRow:     0,
  };
}

function matchesDateFilter(sortTs, dateFilter) {
  if (!dateFilter || dateFilter === "all") return true;
  if (!sortTs) return false;
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (dateFilter === "today") return sortTs >= startOfToday;
  if (dateFilter === "7d")    return sortTs >= startOfToday - 6 * 86_400_000;
  if (dateFilter === "30d")   return sortTs >= startOfToday - 29 * 86_400_000;
  if (dateFilter === "month") {
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    return sortTs >= startOfMonth;
  }
  return true;
}

/**
 * Groups normalized line hits by `txnKey`, applies channel, date and text filters,
 * computes transaction summaries, and returns `{ txnMap, txnList }`.
 */
export function groupAndFilterTxns(allHits, {
  query         = "",
  channelFilter = "all",
  dateFilter    = "all",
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

    const sortTs = parseSortableTimestamp(first.ts, first.saleId);
    if (!matchesDateFilter(sortTs, dateFilter)) continue;

    let matchHits;
    if (q) {
      const cardOrSet = hits.filter(h =>
        h.name.toLowerCase().includes(q) ||
        h.set.toLowerCase().includes(q) ||
        (h.setName || "").toLowerCase().includes(q) ||
        String(h.num || "").toLowerCase().includes(q) ||
        String(h.sku || "").toLowerCase().includes(q) ||
        (h.condition || "").toLowerCase().includes(q) ||
        (h.foilType || "").toLowerCase().includes(q)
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
    let marketTotal = 0;
    let creditTotal = 0;

    if (first.channel === "in-store") {
      const metaHit = hits.find(h => h.saleTotal != null);
      total  = metaHit ? metaHit.saleTotal : +lineSum.toFixed(2);
      credit = metaHit?.credit ?? 0;
      tax    = metaHit?.tax    ?? 0;
    } else if (first.channel === "buy") {
      marketTotal = +hits.reduce((s, h) => s + (h.marketPrice || 0) * h.qty, 0).toFixed(2);
      creditTotal = +hits.reduce((s, h) => s + (h.creditOffer || 0) * h.qty, 0).toFixed(2);
      total       = +lineSum.toFixed(2);
    } else {
      const shipHit = hits.find(h => h.shipping != null);
      const feeHit  = hits.find(h => h.estFees != null);
      const netHit  = hits.find(h => h.estNet != null);
      shipping = shipHit?.shipping ?? 0;
      estFees  = feeHit?.estFees ?? 0;
      estNet   = netHit?.estNet ?? null;
      total    = +(lineSum + shipping).toFixed(2);
    }

    const itemCount = hits.reduce((s, h) => s + (Number(h.qty) || 0), 0);
    const ts        = first.ts;
    txnList.push({
      txnKey,
      saleId:        first.saleId,
      channel:       first.channel,
      channelLabel:  first.channelLabel,
      channelSource: first.channelSource,
      payoutLabel:   first.payoutLabel || "",
      customerName:  first.customerName || "",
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
      marketTotal,
      creditTotal,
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

export function initHistoryModal(_trapFocus, getPageSize = () => 10, onSheetsStatusChange = null, { onOpen, onClose } = {}) {
  const modal           = document.getElementById("history-modal");
  const searchInput     = document.getElementById("history-search");
  const channelFilterEl = document.getElementById("history-channel-filter");
  const dateFilterEl    = document.getElementById("history-date-filter");
  const refreshBtn      = document.getElementById("history-refresh-btn");
  const errorBox        = document.getElementById("history-error");
  const resultsDiv      = document.getElementById("history-results");
  const countSpan       = document.getElementById("history-count");
  const openBtn         = document.getElementById("history-btn");
  const closeBtn        = document.getElementById("close-history-btn");
  const sheetsPill      = document.getElementById("sheets-status-pill");
  const sheetsStatusDot = document.getElementById("sheets-status-dot");
  const sheetsStatusText = document.getElementById("sheets-status-text");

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

  function setHistoryError(msg = "") {
    if (!errorBox) return;
    errorBox.textContent = msg;
    errorBox.classList.toggle("visible", Boolean(msg));
  }

  /** Build txnMap and txnList from allHits, applying query + channel + date filters. */
  function buildTxnList(query) {
    const res = groupAndFilterTxns(allHits, {
      query,
      channelFilter: channelFilterEl?.value || "all",
      dateFilter:    dateFilterEl?.value    || "all",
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
    const salesSum = txnList.filter(t => t.channel !== "buy").reduce((s, t) => s + (Number(t.total) || 0), 0);
    const buysSum  = txnList.filter(t => t.channel === "buy").reduce((s, t) => s + (Number(t.total) || 0), 0);
    if (txnList.length === txnMap.size && channelVal === "all") {
      let inStoreTxns = 0, onlineTxns = 0, buyTxns = 0;
      for (const hits of txnMap.values()) {
        if (hits[0]?.channel === "online") onlineTxns++;
        else if (hits[0]?.channel === "buy") buyTxns++;
        else inStoreTxns++;
      }
      const parts = [];
      if (inStoreTxns > 0) parts.push(`${inStoreTxns} in-store`);
      if (onlineTxns  > 0) parts.push(`${onlineTxns} online`);
      if (buyTxns     > 0) parts.push(`${buyTxns} buys`);
      const breakdown = parts.length > 1 ? ` (${parts.join(", ")})` : "";
      const moneySummary = buysSum > 0
        ? `Sales ${fmt(salesSum)} · Buys ${fmt(buysSum)}`
        : `${fmt(salesSum)} sales`;
      countSpan.textContent =
        `${txnList.length} transaction${txnList.length !== 1 ? "s" : ""}${breakdown} · ${moneySummary}`;
    } else if (channelVal === "buy") {
      countSpan.textContent =
        `${txnList.length} card buy${txnList.length !== 1 ? "s" : ""} (of ${txnMap.size}) · ${fmt(buysSum)} paid out`;
    } else {
      const chLabel = channelVal === "online" ? "Online" : channelVal === "in-store" ? "In-Store" : "";
      const moneySummary = (channelVal === "all" && buysSum > 0)
        ? `Sales ${fmt(salesSum)} · Buys ${fmt(buysSum)}`
        : `${fmt(salesSum)} sales`;
      countSpan.textContent =
        `${txnList.length} matching transaction${txnList.length !== 1 ? "s" : ""} (of ${txnMap.size}) · ${moneySummary}`
        + (chLabel ? ` \u00b7 ${chLabel}` : "");
    }

    if (!txnList.length) {
      const chName = channelVal === "online" ? "Online" : channelVal === "buy" ? "Card Buy" : channelVal === "in-store" ? "In-Store" : "";
      const emptyMsg = allHits.length
        ? (q
          ? `No results for \u201c${esc(searchInput.value.trim())}\u201d${chName ? ` in ${chName}` : ""}.`
          : `No ${chName || "matching"} transactions found.`)
        : "No transactions recorded yet.";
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
      const isOpen = !!expanded[txn.txnKey];

      let metaNote = "";
      if (txn.channel === "online") {
        const extras = [];
        if (txn.shipping > 0) extras.push(`+${fmt(txn.shipping)} ship`);
        if (txn.estNet != null) extras.push(`net ${fmt(txn.estNet)}`);
        const statusPill = txn.status && !/^(shipped|completed|delivered)$/i.test(txn.status.trim())
          ? ` <span class="history-status-pill">${esc(txn.status)}</span>`
          : "";
        metaNote = ` <span style="color:var(--muted);font-size:10px">(Order #${esc(txn.saleId)}${extras.length ? ` \u00b7 ${extras.join(", ")}` : ""})</span>${statusPill}`;
      } else if (txn.channel === "buy") {
        const extraBuy = [txn.payoutLabel || "Cash", txn.customerName || "", `Mkt ${fmt(txn.marketTotal)}`].filter(Boolean).join(" \u00b7 ");
        metaNote = ` <span style="color:var(--muted);font-size:10px">(${esc(txn.saleId)} \u00b7 ${esc(extraBuy)})</span>`;
      } else if (txn.credit > 0 || txn.tax > 0) {
        metaNote = ` <span style="color:var(--muted);font-size:10px">(${txn.credit > 0 ? `−${fmt(txn.credit)} cr` : ""}${txn.credit > 0 && txn.tax > 0 ? ", " : ""}${txn.tax > 0 ? `+${fmt(txn.tax)} tax` : ""})</span>`;
      }

      const channelBadge = `<span class="history-channel-badge history-channel-badge--${txn.channel}" title="${esc(txn.channelSource)}">${esc(txn.channelLabel)}</span>`;
      const delCell = txn.channel === "in-store"
        ? `<td><button class="history-del-btn" title="Delete transaction log from Google Sheets" aria-label="Delete in-store sale log" data-sale="${esc(txn.txnKey)}">\u2715</button></td>`
        : `<td title="${txn.channel === "buy" ? "Card buys cannot be deleted here" : "Online orders synced from TCGplayer cannot be deleted here"}"></td>`;

      const txnRow = `<tr class="history-txn-row${isOpen ? " open" : ""}" data-sale="${esc(txn.txnKey)}">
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
      btn.addEventListener("click", async e => {
        e.stopPropagation();
        const key = btn.dataset.sale;
        const txn = txnList.find(t => t.txnKey === key);
        if (!txn) return;
        const ok = await showConfirmModal(
          `<p>Delete this in-store sale log entry (<strong>${txn.itemCount} item${txn.itemCount !== 1 ? "s" : ""} · ${fmt(txn.total)}</strong>)?</p>` +
          `<p style="margin-top:6px;color:var(--muted);font-size:12.5px">Removes rows from Google Sheets only — does not restock TCGplayer inventory or refund store credit.</p>`,
          { title: "Delete Sale Log Entry", proceedLabel: "Delete Entry", danger: true, focusCancel: true }
        );
        if (!ok) return;
        btn.disabled = true;
        await deleteTransaction(key);
      });
    });

    resultsDiv.querySelectorAll(".history-pager-btn").forEach(btn => {
      btn.addEventListener("click", () => { page += Number(btn.dataset.dir); render(); });
    });
  }

  /** Delete all sheet rows for an in-store transaction, shift remaining _sheetRow indices, and re-render. */
  async function deleteTransaction(txnKey) {
    const hitsForTxn = allHits.filter(h => h.txnKey === txnKey && h.channel === "in-store");
    if (!hitsForTxn.length) { render(); return; }

    const rowNums = hitsForTxn.map(h => h._sheetRow).filter(n => n > 0);
    if (rowNums.length !== hitsForTxn.length) {
      render();
      setHistoryError("Row numbers missing — click Refresh and try again.");
      return;
    }

    let token;
    try { token = await getAuthToken(false); }
    catch {
      setSheetsStatus("error");
      render();
      return;
    }

    try {
      await sheetsDeleteRows(rowNums, token);
      // Adjust remaining in-store _sheetRow indices to account for deleted rows above them
      // so subsequent deletions in the same session never hit the wrong rows.
      allHits = allHits
        .filter(h => h.txnKey !== txnKey)
        .map(h => {
          if (h.channel !== "in-store") return h;
          const shift = rowNums.reduce((c, rn) => c + (rn < h._sheetRow ? 1 : 0), 0);
          return shift ? { ...h, _sheetRow: h._sheetRow - shift } : h;
        });
      delete expanded[txnKey];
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
      render();
      if (err.status !== 401) {
        setHistoryError(`Delete failed: ${err.message}`);
      }
    }
  }

  async function loadAll({ keepCachedOnError = false } = {}) {
    setSheetsStatus("checking");
    setHistoryError("");
    let token;
    try { token = await getAuthToken(false); }
    catch {
      setSheetsStatus("error");
      if (keepCachedOnError && allHits.length > 0) {
        countSpan.textContent = countSpan.textContent.replace(" · refreshing…", " · auth needed");
      } else {
        allHits = []; txnMap = new Map(); txnList = [];
        countSpan.textContent = "";
        resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Not authorized \u2014 click <strong>Re-authorize</strong> in this modal header to connect.</div>`;
      }
      return false;
    }
    let inStoreRows, onlineRows, buysRows;
    try {
      const sheetCfg = getSheetConfig();
      [inStoreRows, onlineRows, buysRows] = await Promise.all([
        sheetsReadAll(token),
        sheetsReadTab(sheetCfg.onlineTab, token, { allowMissing: true }),
        sheetsReadTab(sheetCfg.buysTab,   token, { allowMissing: true }),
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
          resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Session expired \u2014 click <strong>Re-authorize</strong> in this modal header.</div>`;
        } else {
          resultsDiv.innerHTML = `<div class="history-empty">\u26a0 Could not load transaction history: ${esc(err.message)}</div>`;
        }
      }
      return false;
    }
    const inStoreHits = inStoreRows.map((row, i) => rowToInStoreHit(row, i + 2));
    const onlineHits  = onlineRows.map(row => rowToOnlineHit(row));
    const buyHits     = (buysRows || []).map(row => rowToBuyHit(row));
    allHits = [...inStoreHits, ...onlineHits, ...buyHits];
    idbSet(IDB_KEYS.HISTORY_CACHE, { inStoreRows, onlineRows, buysRows, ts: Date.now() }).catch(() => {});
    setSheetsStatus("connected");
    return true;
  }

  function applyFilter() {
    buildTxnList(searchInput.value);
    page = 0;
    render();
  }

  async function open() {
    onOpen?.();
    modal.classList.add("open");
    searchInput.focus();
    setHistoryError("");

    let hadCache = false;
    const cached = await idbGet(IDB_KEYS.HISTORY_CACHE);
    if (Array.isArray(cached?.inStoreRows) || Array.isArray(cached?.onlineRows) || Array.isArray(cached?.buysRows)) {
      const inStoreHits = (cached.inStoreRows || []).map((row, i) => rowToInStoreHit(row, i + 2));
      const onlineHits  = (cached.onlineRows  || []).map(row => rowToOnlineHit(row));
      const buyHits     = (cached.buysRows    || []).map(row => rowToBuyHit(row));
      if (inStoreHits.length > 0 || onlineHits.length > 0 || buyHits.length > 0) {
        allHits = [...inStoreHits, ...onlineHits, ...buyHits];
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
    buildTxnList(searchInput.value);
    render();
  }

  function close() {
    modal.classList.remove("open");
    onClose?.();
  }

  openBtn?.addEventListener("click", open);
  closeBtn?.addEventListener("click", close);

  let _debounce = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(_debounce);
    _debounce = setTimeout(applyFilter, 200);
  });
  searchInput.addEventListener("keydown", e => {
    if (e.key === "Enter") { clearTimeout(_debounce); applyFilter(); }
  });
  channelFilterEl?.addEventListener("change", applyFilter);
  dateFilterEl?.addEventListener("change", applyFilter);
  refreshBtn?.addEventListener("click", async () => {
    refreshBtn.disabled = true;
    const ok = await loadAll({ keepCachedOnError: allHits.length > 0 });
    refreshBtn.disabled = false;
    if (ok) {
      buildTxnList(searchInput.value);
      render();
    }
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
