/**
 * orderNotes.js — TCGplayer Seller Portal Order Notes
 *
 * Injected into https://sellerportal.tcgplayer.com/orders*
 *
 * Adds a 📝 icon button after the order number in each order row.
 * Notes are stored in an "Order Notes" tab of the seller's Google Spreadsheet
 * via the extension background service worker.
 *
 * Row highlight:
 *   no note  →  page's own styling (green for unshipped, etc.)
 *   has note →  yellow (#fef9c3) overrides the page colour
 */

(() => {
  "use strict";

  const PROCESSED_ATTR  = "data-pos-order-id";
  const HAS_NOTES_CLASS = "pos-has-notes";

  // ── Injected CSS ───────────────────────────────────────────────────────────
  const styleEl = document.createElement("style");
  styleEl.textContent = `
    /* Note icon button */
    .pos-notes-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 24px;
      margin-left: 8px;
      padding: 0;
      border: 1px solid transparent;
      border-radius: 3px;
      background: transparent;
      cursor: pointer;
      font-size: 18px;
      line-height: 1;
      vertical-align: middle;
      flex-shrink: 0;
      transition: background 0.12s, border-color 0.12s;
    }
    .pos-notes-btn:hover {
      background: rgba(0,0,0,0.07);
      border-color: rgba(0,0,0,0.14);
    }
    /* Yellow tint on the button itself when a note exists */
    .pos-notes-btn.pos-has-note {
      background: #fef08a;
      border-color: #ca8a04;
    }

    /* Messages link icon */
    .pos-messages-link {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 24px;
      margin-left: 4px;
      padding: 0;
      border: 1px solid transparent;
      border-radius: 3px;
      text-decoration: none !important;
      font-size: 18px;
      line-height: 1;
      vertical-align: middle;
      flex-shrink: 0;
      transition: background 0.12s, border-color 0.12s;
      cursor: pointer;
    }
    .pos-messages-link:hover {
      background: rgba(0,0,0,0.07);
      border-color: rgba(0,0,0,0.14);
      text-decoration: none !important;
    }
    /* Orange tint when there are unread messages */
    .pos-messages-link.pos-messages-unread {
      background: #fff7ed;
      border-color: #fb923c;
    }
    .pos-messages-link.pos-messages-unread:hover {
      background: #ffedd5;
    }

    /* Yellow row highlight (overrides page green) — notes OR messages */
    tr.pos-has-notes, tr.pos-has-messages,
    [role="row"].pos-has-notes, [role="row"].pos-has-messages {
      background-color: #fef9c3 !important;
    }
    tr.pos-has-notes > td, tr.pos-has-notes > th,
    tr.pos-has-messages > td, tr.pos-has-messages > th,
    [role="row"].pos-has-notes > [role="cell"],
    [role="row"].pos-has-notes > [role="gridcell"],
    [role="row"].pos-has-notes > *,
    [role="row"].pos-has-messages > [role="cell"],
    [role="row"].pos-has-messages > [role="gridcell"],
    [role="row"].pos-has-messages > * {
      background-color: #fef9c3 !important;
    }

    /* Custom tooltip */
    .pos-note-tooltip {
      position: fixed;
      z-index: 1000000;
      max-width: 300px;
      padding: 7px 11px;
      background: #1e293b;
      color: #f8fafc;
      font-size: 12px;
      line-height: 1.55;
      border-radius: 5px;
      pointer-events: none;
      white-space: pre-wrap;
      word-break: break-word;
      box-shadow: 0 2px 10px rgba(0,0,0,0.3);
    }

    /* Popover */
    .pos-notes-popover {
      position: fixed;
      z-index: 999999;
      background: #fff;
      border: 1px solid #94a3b8;
      border-radius: 8px;
      box-shadow: 0 6px 24px rgba(0,0,0,0.18);
      padding: 13px 14px 11px;
      display: flex;
      flex-direction: column;
      gap: 9px;
      min-width: 290px;
      max-width: 370px;
      font-family: inherit;
    }
    .pos-notes-popover-title {
      font-size: 11px;
      font-weight: 700;
      color: #64748b;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .pos-notes-popover textarea {
      width: 100%;
      min-height: 90px;
      resize: vertical;
      border: 1px solid #cbd5e1;
      border-radius: 4px;
      padding: 7px 8px;
      font-size: 13px;
      font-family: inherit;
      outline: none;
      box-sizing: border-box;
      line-height: 1.5;
      color: #0f172a;
    }
    .pos-notes-popover textarea:focus {
      border-color: #3b82f6;
      box-shadow: 0 0 0 2px rgba(59,130,246,0.22);
    }
    .pos-notes-popover-status {
      font-size: 11px;
      color: #ef4444;
      min-height: 14px;
      margin-top: -4px;
    }
    .pos-notes-popover-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .pos-notes-popover-actions button {
      padding: 5px 13px;
      border-radius: 4px;
      border: 1px solid #cbd5e1;
      cursor: pointer;
      font-size: 12px;
      font-family: inherit;
      transition: background 0.1s;
      white-space: nowrap;
    }
    .pos-notes-delete-btn {
      background: #fff;
      color: #ef4444;
      border-color: #fca5a5 !important;
    }
    .pos-notes-delete-btn:hover { background: #fef2f2; }
    /* Cancel pushed to the right */
    .pos-notes-cancel-btn { background: #f1f5f9; margin-left: auto; }
    .pos-notes-cancel-btn:hover { background: #e2e8f0; }
    .pos-notes-save-btn {
      background: #3b82f6;
      color: #fff;
      border-color: #3b82f6 !important;
    }
    .pos-notes-save-btn:hover { background: #2563eb; }
    .pos-notes-save-btn:disabled,
    .pos-notes-delete-btn:disabled,
    .pos-notes-cancel-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
  `;
  document.head.appendChild(styleEl);

  // ── Runtime state ──────────────────────────────────────────────────────────
  /** @type {Map<string, { note: string, rowIndex: number }>} */
  let notesMap = new Map();
  let notesLoaded = false;
  let popover = null;
  let tooltip = null;
  let docClickHandler = null;
  let scanTimer = null;

  /**
   * Per-session messages cache.
   * null  → fetched, no threads found
   * object → { total: number, unread: number }
   * @type {Map<string, {total:number,unread:number}|null>}
   */
  const msgCache = new Map();

  // ── Message bus ────────────────────────────────────────────────────────────
  function sendMsg(msg) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(msg, response => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response || { ok: false, error: "No response from background" });
          }
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  // ── Notes cache ────────────────────────────────────────────────────────────
  /**
   * Load (or reload) all notes from the sheet, then refresh every visible row.
   */
  async function refreshNotes() {
    const res = await sendMsg({ type: "GET_ORDER_NOTES" });
    if (res.ok) {
      notesMap = new Map(Object.entries(res.notes || {}));
      notesLoaded = true;
    }
    // Update all already-processed rows with the latest data.
    document.querySelectorAll(`[${PROCESSED_ATTR}]`).forEach(row => {
      const orderId = row.getAttribute(PROCESSED_ATTR);
      applyHighlight(row, orderId);
      const btn = row.querySelector(".pos-notes-btn");
      if (btn) syncBtnState(btn, orderId);
    });
    return res;
  }

  // ── Order number extraction ────────────────────────────────────────────────
  /**
   * Try to find the TCGplayer order number inside a table/grid row element.
   *
   * TCGplayer order IDs are alphanumeric-with-hyphens, e.g. "F25B4F42-87E904-8FDB0".
   * The portal marks the order-number column with data-grid-header-value="orderNumber",
   * which is the most reliable hook.  We fall back to scanning all row links.
   *
   * @param {Element} row
   * @returns {string|null}
   */
  function extractOrderNumber(row) {
    // TCGplayer order ID pattern: hex-ish segments joined by hyphens, >= 10 chars total
    const ORDER_RE = /\/orders\/([A-Z0-9]{4,}(?:-[A-Z0-9]+)+)(?:[/?#]|$)/i;

    // 1. The dedicated order-number grid column (most reliable)
    const onCell = row.querySelector(
      'td[data-grid-header-value="orderNumber"], td[data-grid-header-id*="ordernumber"]'
    );
    if (onCell) {
      const a = onCell.querySelector("a[href]");
      if (a) {
        const m = a.href.match(ORDER_RE);
        if (m) return m[1];
        // Fallback: link text itself (e.g. "F25B4F42-87E904-8FDB0")
        const t = a.textContent.trim();
        if (t.length >= 10 && /[A-Z0-9]{4,}-/i.test(t)) return t;
      }
    }

    // 2. Any link in the row whose href matches the order URL pattern
    for (const a of row.querySelectorAll("a[href]")) {
      const m = a.href.match(ORDER_RE);
      if (m) return m[1];
    }

    return null;
  }

  // ── Row highlight ──────────────────────────────────────────────────────────
  function applyHighlight(row, orderId) {
    row.classList.toggle(HAS_NOTES_CLASS, notesMap.has(orderId));
  }

  // ── Button state ───────────────────────────────────────────────────────────
  function syncBtnState(btn, orderId) {
    btn.classList.toggle("pos-has-note", notesMap.has(orderId));
  }

  // ── Tooltip ────────────────────────────────────────────────────────────────
  function showTooltip(anchorEl, text) {
    hideTooltip();
    tooltip = document.createElement("div");
    tooltip.className = "pos-note-tooltip";
    tooltip.textContent = text;
    document.body.appendChild(tooltip);

    const rect = anchorEl.getBoundingClientRect();
    const tw = tooltip.offsetWidth  || 220;
    const th = tooltip.offsetHeight || 40;
    let left = rect.left;
    let top  = rect.bottom + 7;
    if (left + tw > window.innerWidth  - 8) left = window.innerWidth  - tw - 8;
    if (top  + th > window.innerHeight - 8) top  = rect.top - th - 7;
    tooltip.style.left = `${Math.max(8, left)}px`;
    tooltip.style.top  = `${Math.max(8, top)}px`;
  }

  function hideTooltip() {
    if (tooltip) { tooltip.remove(); tooltip = null; }
  }

  // ── Popover ────────────────────────────────────────────────────────────────
  function closePopover() {
    if (popover) { popover.remove(); popover = null; }
    if (docClickHandler) {
      document.removeEventListener("click", docClickHandler, true);
      docClickHandler = null;
    }
  }

  /**
   * Open the edit popover anchored to `btn` for the given order.
   *
   * @param {HTMLButtonElement} btn
   * @param {string}            orderId
   */
  async function openPopover(btn, orderId) {
    closePopover();
    hideTooltip();

    const entry       = notesMap.get(orderId);
    const currentNote = entry?.note || "";
    const rowIndex    = entry?.rowIndex ?? null;

    // Build popover DOM
    popover = document.createElement("div");
    popover.className = "pos-notes-popover";
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", `Note for order ${orderId}`);
    popover.innerHTML = `
      <div class="pos-notes-popover-title">Order #${esc(orderId)}&thinsp;—&thinsp;Note</div>
      <textarea placeholder="Add a note for this order…" spellcheck="true">${esc(currentNote)}</textarea>
      <div class="pos-notes-popover-status"></div>
      <div class="pos-notes-popover-actions">
        ${entry ? `<button class="pos-notes-delete-btn" type="button">Delete</button>` : ""}
        <button class="pos-notes-cancel-btn" type="button">Cancel</button>
        <button class="pos-notes-save-btn"   type="button">Save</button>
      </div>
    `;
    document.body.appendChild(popover);
    positionPopover(btn);

    const ta     = popover.querySelector("textarea");
    const status = popover.querySelector(".pos-notes-popover-status");
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;

    // ── Cancel ──────────────────────────────────────────────────────────────
    popover.querySelector(".pos-notes-cancel-btn")
      .addEventListener("click", closePopover);

    // ── Save ────────────────────────────────────────────────────────────────
    popover.querySelector(".pos-notes-save-btn")
      .addEventListener("click", async () => {
        const val = ta.value.trim();
        if (!val) { status.textContent = "Note cannot be empty."; return; }
        status.textContent = "Saving…";
        setPopoverBusy(true);
        const res = await sendMsg({
          type: "SAVE_ORDER_NOTE",
          orderId,
          note: val,
          rowIndex,
        });
        if (res.ok) {
          await refreshNotes();
          closePopover();
        } else {
          status.textContent = `Error: ${res.error || "Unknown error"}`;
          setPopoverBusy(false);
        }
      });

    // ── Delete ──────────────────────────────────────────────────────────────
    const delBtn = popover.querySelector(".pos-notes-delete-btn");
    if (delBtn) {
      delBtn.addEventListener("click", async () => {
        status.textContent = "Deleting…";
        setPopoverBusy(true);
        const res = await sendMsg({ type: "DELETE_ORDER_NOTE", rowIndex });
        if (res.ok) {
          await refreshNotes();
          closePopover();
        } else {
          status.textContent = `Error: ${res.error || "Unknown error"}`;
          setPopoverBusy(false);
        }
      });
    }

    // ── Close on outside click ───────────────────────────────────────────────
    setTimeout(() => {
      docClickHandler = e => {
        if (popover && !popover.contains(e.target) && e.target !== btn) {
          closePopover();
        }
      };
      document.addEventListener("click", docClickHandler, true);
    }, 0);
  }

  /** Position the popover below (or above if near the bottom of the viewport) `btn`. */
  function positionPopover(btn) {
    if (!popover) return;
    const rect = btn.getBoundingClientRect();
    const pw   = popover.offsetWidth  || 290;
    const ph   = popover.offsetHeight || 170;
    let left   = rect.left;
    let top    = rect.bottom + 5;
    if (left + pw > window.innerWidth  - 8) left = window.innerWidth  - pw - 8;
    if (top  + ph > window.innerHeight - 8) top  = rect.top  - ph - 5;
    popover.style.left = `${Math.max(8, left)}px`;
    popover.style.top  = `${Math.max(8, top)}px`;
  }

  function setPopoverBusy(busy) {
    popover?.querySelectorAll("button, textarea")
      .forEach(el => { el.disabled = busy; });
  }

  // ── HTML escaping ──────────────────────────────────────────────────────────
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ── Messages API ───────────────────────────────────────────────────────────
  /**
   * Fetch message thread info for one order from the TCGplayer seller API.
   * Returns { total, unread } when threads exist, or null when there are none.
   * Results are cached for the page session so repeated scanRows() calls are free.
   *
   * API: GET https://store.tcgplayer.com/admin/sp-msg-api/{sellerId}/threads
   *        ?page=1&pageSize=25&orderNumber={orderId}&includeAllThreads=true
   * Auth: cookies (same .tcgplayer.com domain — no bearer token required)
   *
   * @param {string} orderId - e.g. "F25B4F42-65C90C-FDF3C"
   * @returns {Promise<{total:number,unread:number}|null>}
   */
  async function fetchOrderMessages(orderId) {
    if (msgCache.has(orderId)) return msgCache.get(orderId);

    // The first hyphen-segment (lowercase) is the seller ID embedded in every order number.
    const sellerId = orderId.split("-")[0].toLowerCase();
    const url = `https://store.tcgplayer.com/admin/sp-msg-api/${sellerId}/threads`
      + `?page=1&pageSize=25&orderNumber=${encodeURIComponent(orderId)}&includeAllThreads=true`;

    let result = null;
    try {
      const r = await fetch(url, { credentials: "include" });
      if (r.ok) {
        const data  = await r.json();
        const total  = data?.result?.totalResults ?? 0;
        const threads = data?.result?.results ?? [];
        const unread  = threads.reduce((s, t) => s + (t.unreadMessageCount || 0), 0);
        result = total > 0 ? { total, unread } : null;
      }
    } catch { /* network error — treat as no messages */ }

    msgCache.set(orderId, result);
    return result;
  }

  /**
   * Fetch message info for an order and, if threads exist, insert a 💬 link
   * icon after the notes button.  Runs asynchronously after processRow.
   *
   * @param {Element} row
   * @param {string}  orderId
   */
  async function addMessagesIcon(row, orderId) {
    // Skip if already added (re-entrant guard for MutationObserver retriggers).
    if (row.querySelector(".pos-messages-link")) return;

    const info = await fetchOrderMessages(orderId);
    if (!info) return;

    // Guard again after the await — DOM may have been updated while fetching.
    if (row.querySelector(".pos-messages-link")) return;

    // Yellow row highlight (same shade as notes).
    row.classList.add("pos-has-messages");

    const link = document.createElement("a");
    link.className = "pos-messages-link" + (info.unread > 0 ? " pos-messages-unread" : "");
    link.textContent = "💬";
    link.href = `https://sellerportal.tcgplayer.com/messages?orderId=${encodeURIComponent(orderId)}&includeDeleted=true`;
    link.setAttribute("aria-label",
      `Order ${orderId}: ${info.total} message${info.total !== 1 ? "s" : ""}` +
      (info.unread > 0 ? ` — ${info.unread} unread` : "")
    );

    const unreadLabel = info.unread > 0 ? `, ${info.unread} unread` : "";
    const tooltipText = `${info.total} message${info.total !== 1 ? "s" : ""}${unreadLabel}`;
    link.addEventListener("mouseenter", () => showTooltip(link, tooltipText));
    link.addEventListener("mouseleave", hideTooltip);

    // Insert immediately after the notes button (or at the same fallback point).
    const notesBtn = row.querySelector(".pos-notes-btn");
    if (notesBtn) {
      notesBtn.after(link);
    } else {
      const cell = row.querySelector(
        'td[data-grid-header-value="orderNumber"], td[data-grid-header-id*="ordernumber"]'
      ) || row.querySelector("td");
      const span = cell?.querySelector(".tcg-grid-row-cell-content > span");
      (span || cell)?.after
        ? (span || cell).after(link)
        : cell?.appendChild(link);
    }
  }

  // ── Process a single row ───────────────────────────────────────────────────
  /** Remove everything this script injected into a row so it can be re-processed. */
  function cleanRow(row) {
    row.querySelectorAll(".pos-notes-btn, .pos-messages-link").forEach(el => el.remove());
    row.removeAttribute(PROCESSED_ATTR);
    row.classList.remove(HAS_NOTES_CLASS, "pos-has-messages");
  }

  function processRow(row) {
    const orderId = extractOrderNumber(row);
    if (!orderId) return;

    const storedId = row.getAttribute(PROCESSED_ATTR);

    // Already correctly annotated — nothing to do.
    if (storedId === orderId) return;

    // Row was reused by the SPA for a different order (pagination) — clean it first.
    if (storedId) cleanRow(row);

    row.setAttribute(PROCESSED_ATTR, orderId);

    // Prefer the dedicated order-number column so the button lands next to the
    // order number text; fall back to the first available data cell.
    const firstCell = row.querySelector(
      'td[data-grid-header-value="orderNumber"], td[data-grid-header-id*="ordernumber"]'
    ) || row.querySelector("td, [role='cell'], [role='gridcell']");
    if (!firstCell) return;

    // Preferred insertion point: inside .tcg-grid-row-cell-content, after its
    // first direct <span> child (the order-link wrapper).  Fall back to appending
    // to the cell itself when that structure isn't present.
    const cellContent  = firstCell.querySelector(".tcg-grid-row-cell-content");
    const afterTarget  = cellContent
      ? (cellContent.querySelector(":scope > span") || cellContent)
      : null;

    const btn = document.createElement("button");
    btn.className = "pos-notes-btn";
    btn.textContent = "📝";
    btn.setAttribute("type", "button");
    btn.setAttribute("aria-label", `Order ${orderId}: add or edit note`);

    syncBtnState(btn, orderId);
    applyHighlight(row, orderId);

    // Tooltip: show note text on hover (only when a note exists).
    btn.addEventListener("mouseenter", () => {
      const entry = notesMap.get(orderId);
      if (entry?.note) showTooltip(btn, entry.note);
    });
    btn.addEventListener("mouseleave", hideTooltip);

    // Click: open the edit popover.
    btn.addEventListener("click", e => {
      e.stopPropagation();
      e.preventDefault();
      openPopover(btn, orderId);
    });

    if (afterTarget) {
      afterTarget.after(btn);
    } else {
      firstCell.appendChild(btn);
    }

    // Fire-and-forget: fetch message thread count and add the 💬 icon if any exist.
    addMessagesIcon(row, orderId);
  }

  // ── DOM scanning ──────────────────────────────────────────────────────────
  function scanRows() {
    document.querySelectorAll(
      "table tbody tr, [role='row']:not([role='columnheader']):not(thead *)"
    ).forEach(row => {
      // Skip pure header rows (only <th> children, no <td>).
      if (!row.querySelector("td, [role='cell'], [role='gridcell']")) return;
      processRow(row);
    });
  }

  // Debounce the observer callback — React/Angular can fire hundreds of
  // mutations in a single render cycle.
  function scheduleScan() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(scanRows, 120);
  }

  // ── Keyboard shortcut ──────────────────────────────────────────────────────
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && popover) closePopover();
  });

  // ── Init ───────────────────────────────────────────────────────────────────
  async function init() {
    await refreshNotes();
    scanRows();
    new MutationObserver(scheduleScan).observe(document.body, {
      childList: true,
      subtree:   true,
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
