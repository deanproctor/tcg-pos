/**
 * customersModal.js — Customers Master-Detail workspace view.
 *
 * Left rail: searchable list of customer profiles from Google Sheets with live
 * store credit balances, Show Disabled toggle, Refresh, and New Customer.
 * Right pane: full profile card, inline edit, Disable/Enable, one-click
 * Apply to Active Sale / Select for Active Buy, Issue Credit, collapsible
 * Manager Balance Adjustment, and scrollable Recent Activity ledger.
 */
import {
  readCustomers, updateCustomerInSheet, appendCustomer, generateCustomerId,
  setCustomerDisabled, readCreditLedger, computeCustomerBalance, appendCreditEntry,
} from "./sheetsIntegration.js";
import { app, state, el, hooks, showToast, fmt, esc } from "./posState.js";
import { showConfirmModal } from "./checkout.js";
import { invalidateStoreCreditCaches, renderCreditCustomerPill } from "./storeCreditModal.js";
import { updateTotals } from "./cart.js";

/* ── Module state ───────────────────────────────────────────────────── */

let _customersData = null; // null | { customers: Array, rowMap: Map }
let _ledger        = null; // null | Array
let _loading       = false;
let _selectedId    = null;
let _editing       = false;
let _newFormOpen   = false;
let _showDisabled  = false;

const $cm = id => document.getElementById(id);

/* ── Public API ─────────────────────────────────────────────────────── */

export function invalidateCustomersCaches() {
  _customersData = null;
  _ledger        = null;
}

export function initCustomersModal() {
  hooks.invalidateCustomersCaches = invalidateCustomersCaches;
  hooks.openCustomersModal        = () => openCustomersModal();
  hooks.openCustomerInWorkspace   = id => openCustomersModal(id);

  el.customersPill?.addEventListener("click", () => openCustomersModal());
  $cm("close-customers-modal-btn")?.addEventListener("click", closeCustomersModal);

  $cm("cm-search")?.addEventListener("input", _renderList);
  $cm("cm-refresh-btn")?.addEventListener("click", () => loadAllData(true));
  $cm("cm-new-customer-btn")?.addEventListener("click", _openNewForm);

  // New customer form
  $cm("cm-new-save-btn")?.addEventListener("click", _saveNew);
  $cm("cm-new-cancel-btn")?.addEventListener("click", () => _closeNewForm(true));
  $cm("cm-new-form-section")?.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); _closeNewForm(true); }
    if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); _saveNew(); }
  });

  // Show/hide disabled toggle
  $cm("cm-show-disabled-btn")?.addEventListener("click", () => {
    _showDisabled = !_showDisabled;
    const btn = $cm("cm-show-disabled-btn");
    if (btn) {
      btn.textContent = _showDisabled ? "Hide Disabled" : "Show Disabled";
      btn.setAttribute("aria-pressed", String(_showDisabled));
    }
    _renderList();
  });

  // Master list selection
  $cm("cm-list")?.addEventListener("click", e => {
    const item = e.target.closest("[data-cm-select]");
    if (!item) return;
    _selectCustomer(item.dataset.cmSelect);
  });

  // Detail actions
  $cm("cm-d-apply-btn")?.addEventListener("click", _applySelectedToRegister);
  $cm("cm-d-edit-btn")?.addEventListener("click", _openEditForm);
  $cm("cm-edit-save-btn")?.addEventListener("click", _saveEdit);
  $cm("cm-edit-cancel-btn")?.addEventListener("click", () => _closeEditForm(true));
  $cm("cm-edit-form")?.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); _closeEditForm(true); }
    if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); _saveEdit(); }
  });
  $cm("cm-d-disable-btn")?.addEventListener("click", () => {
    const c = _getSelectedCustomer();
    if (c) _toggleDisabled(c.id, !c.disabled);
  });

  // Issue & Adjust credit
  $cm("cm-issue-btn")?.addEventListener("click", _issueCredit);
  $cm("cm-adjust-add-btn")?.addEventListener("click", () => _adjustBalance(+1));
  $cm("cm-adjust-sub-btn")?.addEventListener("click", () => _adjustBalance(-1));
}

export function openCustomersModal(selectId = null) {
  if (selectId) _selectedId = selectId;
  _newFormOpen = false;
  _editing = false;
  hooks.switchView?.("customers");
  _updateApplyBtnLabel();
  loadAllData(false).then(() => {
    if (selectId) {
      _selectedId = selectId;
      _renderList();
      _renderDetail();
    }
  });
  setTimeout(() => $cm("cm-search")?.focus(), 40);
}

export function closeCustomersModal() {
  _closeEditForm(false);
  _closeNewForm(false);
  hooks.switchView?.("register");
}

/* ── Data loading ────────────────────────────────────────────────────── */

async function loadAllData(force = false) {
  if (_loading) return;
  if (!force && _customersData) {
    _ensureValidSelection();
    _renderList();
    _renderDetail();
    return;
  }
  _loading = true;
  _setStatus("Loading customers…", "");

  try {
    const [{ customers, rowMap }, ledger] = await Promise.all([
      readCustomers(),
      readCreditLedger().catch(() => null),
    ]);
    _customersData = { customers, rowMap };
    _ledger        = ledger;
    _setStatus("", "");
    _ensureValidSelection();
    _renderList();
    _renderDetail();
  } catch (err) {
    if (err.noAuth) {
      _setStatus("Not connected to Google Sheets — open Settings to connect.", "warn");
    } else {
      _setStatus(`Error loading: ${err.message}`, "err");
    }
    _renderList();
    _renderDetail();
  } finally {
    _loading = false;
  }
}

function _getSelectedCustomer() {
  if (!_selectedId || !_customersData?.customers) return null;
  return _customersData.customers.find(c => c.id === _selectedId) || null;
}

function _ensureValidSelection() {
  if (!_customersData?.customers?.length) { _selectedId = null; return; }
  if (_selectedId && _customersData.customers.some(c => c.id === _selectedId)) return;
  const firstVisible = _filtered()[0];
  _selectedId = firstVisible?.id || null;
}

/* ── Master list rendering ───────────────────────────────────────────── */

function _filtered() {
  if (!_customersData?.customers) return [];
  const pool = _showDisabled
    ? _customersData.customers
    : _customersData.customers.filter(c => !c.disabled);
  const q = ($cm("cm-search")?.value || "").trim().toLowerCase();
  if (!q) return pool;
  const qDigits = q.replace(/\D/g, "");
  return pool.filter(c =>
    c.name.toLowerCase().includes(q)  ||
    c.phone.toLowerCase().includes(q) ||
    (qDigits && c.phone.replace(/\D/g, "").includes(qDigits)) ||
    c.email.toLowerCase().includes(q) ||
    c.id.toLowerCase().includes(q)
  );
}

function _getBalanceInfo(c) {
  if (!_ledger || !c) return { balance: 0, entries: [] };
  return computeCustomerBalance(_ledger, c.name, c.phone, c.id);
}

function _renderList() {
  const listEl  = $cm("cm-list");
  const countEl = $cm("cm-count");
  if (!listEl) return;

  if (!_customersData) {
    listEl.innerHTML = `<div class="cm-empty">${_loading ? "Loading…" : "No customers loaded yet."}</div>`;
    if (countEl) countEl.textContent = "";
    return;
  }

  const list  = _filtered();
  const total = _showDisabled
    ? _customersData.customers.length
    : _customersData.customers.filter(c => !c.disabled).length;

  if (countEl) {
    countEl.textContent = list.length === total
      ? `${total} customer${total !== 1 ? "s" : ""}`
      : `${list.length} of ${total}`;
  }

  if (!list.length) {
    listEl.innerHTML = `<div class="cm-empty">No customers match your search.</div>`;
    return;
  }

  listEl.innerHTML = list.map(c => {
    const { balance } = _getBalanceInfo(c);
    const active   = c.id === _selectedId && !_newFormOpen ? " active" : "";
    const disabled = c.disabled ? " cm-list-item--disabled" : "";
    const balClass = balance > 0.001 ? " cm-bal-pill--pos" : balance < -0.001 ? " cm-bal-pill--neg" : "";
    const balText  = _ledger ? (balance < -0.001 ? `−${fmt(Math.abs(balance))}` : fmt(Math.max(0, balance))) : "—";
    const subParts = [c.phone, c.email].filter(Boolean).join(" · ");
    return `
      <button type="button" class="cm-list-item${active}${disabled}" data-cm-select="${esc(c.id)}">
        <div class="cm-list-item-main">
          <div class="cm-list-item-name">
            ${esc(c.name || "(no name)")}
            ${c.disabled ? `<span class="cm-disabled-badge">disabled</span>` : ""}
          </div>
          <div class="cm-list-item-sub">${subParts ? esc(subParts) : "No contact info"}</div>
        </div>
        <span class="cm-bal-pill${balClass}">${balText}</span>
      </button>`;
  }).join("");
}

/* ── Detail pane rendering ───────────────────────────────────────────── */

function _updateApplyBtnLabel() {
  const btn = $cm("cm-d-apply-btn");
  if (!btn) return;
  btn.textContent = state.isBuyMode ? "Select for Active Buy" : "Apply to Active Sale";
}

function _renderDetail() {
  const emptyEl   = $cm("cm-detail-empty");
  const newSec    = $cm("cm-new-form-section");
  const bodyEl    = $cm("cm-detail-body");
  const editForm  = $cm("cm-edit-form");
  const profView  = $cm("cm-profile-view");

  if (!bodyEl || !emptyEl || !newSec) return;

  if (_newFormOpen) {
    emptyEl.style.display = "none";
    bodyEl.style.display  = "none";
    newSec.style.display  = "";
    return;
  }

  newSec.style.display = "none";
  const c = _getSelectedCustomer();
  if (!c) {
    emptyEl.style.display = "";
    bodyEl.style.display  = "none";
    return;
  }

  emptyEl.style.display = "none";
  bodyEl.style.display  = "";

  if (editForm) editForm.style.display = _editing ? "" : "none";
  if (profView) profView.style.display = _editing ? "none" : "";

  const { balance, entries } = _getBalanceInfo(c);

  const nameEl = $cm("cm-d-name");
  if (nameEl) nameEl.textContent = c.name || "(no name)";
  const disBadge = $cm("cm-d-disabled-badge");
  if (disBadge) disBadge.hidden = !c.disabled;
  const metaEl = $cm("cm-d-meta");
  if (metaEl) {
    const parts = [c.phone, c.email].filter(Boolean);
    metaEl.textContent = parts.length ? parts.join(" · ") : "No phone or email on file";
  }
  const notesEl = $cm("cm-d-notes");
  if (notesEl) {
    notesEl.textContent = c.notes || "";
    notesEl.hidden = !c.notes;
  }
  const idEl = $cm("cm-d-id");
  if (idEl) idEl.textContent = `ID: ${c.id}`;

  const balEl = $cm("cm-d-balance");
  if (balEl) {
    balEl.textContent = _ledger
      ? (balance < -0.001 ? `−${fmt(Math.abs(balance))}` : fmt(Math.max(0, balance)))
      : "—";
    balEl.className = `sc-balance-amount${balance > 0.001 ? " sc-balance--positive" : balance < -0.001 ? " sc-balance--neg" : ""}`;
  }

  const applyBtn = $cm("cm-d-apply-btn");
  if (applyBtn) {
    applyBtn.disabled = Boolean(c.disabled);
    _updateApplyBtnLabel();
  }
  const disBtn = $cm("cm-d-disable-btn");
  if (disBtn) {
    disBtn.textContent = c.disabled ? "Re-enable" : "Disable";
    disBtn.classList.toggle("btn-danger-ghost", !c.disabled);
  }

  const issueBtn = $cm("cm-issue-btn");
  if (issueBtn) issueBtn.disabled = Boolean(c.disabled);

  const adjDetails = $cm("cm-adjust-details");
  if (adjDetails) adjDetails.style.display = c.disabled ? "none" : "";

  _renderActivity([...entries].reverse().slice(0, 50));
}

function _renderActivity(entries) {
  const tbody = $cm("cm-activity-body");
  if (!tbody) return;
  if (!entries.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="sc-no-activity">No store credit activity yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = entries.map(e => {
    const isNeg = e.type === "Adjust" && e.amount < 0;
    const typeCls = e.type === "Issue" ? "sc-type-issue" : e.type === "Redeem" ? "sc-type-redeem" : "sc-type-adjust";
    return `<tr>
      <td class="sc-date-cell">${esc(e.date)}</td>
      <td class="${typeCls}">${esc(e.type)}</td>
      <td class="sc-amount-cell${isNeg ? " sc-amount-neg" : ""}">${isNeg ? "−" : ""}${fmt(Math.abs(e.amount))}</td>
      <td class="sc-saleid-cell">${esc(e.saleId || "—")}</td>
      <td class="sc-note-cell">${esc(e.note || "—")}</td>
    </tr>`;
  }).join("");
}

function _selectCustomer(id) {
  _selectedId  = id;
  _newFormOpen = false;
  _editing     = false;
  _setStatus("", "");
  _renderList();
  _renderDetail();
}

/* ── Apply to active register ────────────────────────────────────────── */

function _applySelectedToRegister() {
  const c = _getSelectedCustomer();
  if (!c || c.disabled) return;
  const { balance } = _getBalanceInfo(c);

  if (state.isBuyMode) {
    app.buyCustomer = { id: c.id, name: c.name, phone: c.phone, balance };
    hooks.renderBuyList?.();
    hooks.updateBuyTotals?.();
    showToast(`Selected "${c.name || c.phone}" for Buy.`, { variant: "success", durationMs: 2500 });
    hooks.switchView?.("register");
  } else {
    app.storeCreditCustomer = { id: c.id, name: c.name, phone: c.phone, balance };
    const subtotal = parseFloat(el.totalSubtotal?.dataset.raw) || 0;
    const avail    = Math.max(0, balance);
    const current  = parseFloat(el.creditInput?.value) || 0;
    if (el.creditInput) {
      if (current > 0) {
        el.creditInput.value = Math.min(avail, current).toFixed(2);
      } else if (avail > 0 && subtotal > 0) {
        el.creditInput.value = Math.min(avail, subtotal).toFixed(2);
      } else {
        el.creditInput.value = "0.00";
      }
    }
    updateTotals();
    renderCreditCustomerPill();
    showToast(
      `Linked "${c.name || c.phone}" (${fmt(Math.max(0, balance))} avail.).`,
      { variant: "success", durationMs: 2500 }
    );
    hooks.switchView?.("register");
  }
}

/* ── Edit profile form ───────────────────────────────────────────────── */

function _openEditForm() {
  const c = _getSelectedCustomer();
  if (!c) return;
  _editing = true;
  if ($cm("cm-edit-name"))  $cm("cm-edit-name").value  = c.name  || "";
  if ($cm("cm-edit-phone")) $cm("cm-edit-phone").value = c.phone || "";
  if ($cm("cm-edit-email")) $cm("cm-edit-email").value = c.email || "";
  if ($cm("cm-edit-notes")) $cm("cm-edit-notes").value = c.notes || "";
  _setStatus("", "");
  _renderDetail();
  setTimeout(() => $cm("cm-edit-name")?.focus(), 20);
}

function _closeEditForm(restoreFocus = true) {
  if (!_editing) return;
  _editing = false;
  _renderDetail();
  if (restoreFocus) $cm("cm-d-edit-btn")?.focus();
}

async function _saveEdit() {
  const c = _getSelectedCustomer();
  if (!c) return;
  const name  = ($cm("cm-edit-name")?.value  || "").trim();
  const phone = ($cm("cm-edit-phone")?.value || "").trim();
  const email = ($cm("cm-edit-email")?.value || "").trim();
  const notes = ($cm("cm-edit-notes")?.value || "").trim();

  if (!name && !phone) {
    _setStatus("Please enter at least a name or phone number.", "warn");
    return;
  }

  const saveBtn = $cm("cm-edit-save-btn");
  if (saveBtn) saveBtn.disabled = true;
  _setStatus("Saving profile…", "");

  try {
    const rowIndex = _customersData.rowMap.get(c.id);
    if (!rowIndex) throw new Error("Row not found — please Refresh and try again.");
    await updateCustomerInSheet(c.id, { name, phone, email, notes }, rowIndex);
    Object.assign(c, { name, phone, email, notes });

    if (app.storeCreditCustomer?.id === c.id) {
      Object.assign(app.storeCreditCustomer, { name, phone });
      renderCreditCustomerPill();
    }
    if (app.buyCustomer?.id === c.id) {
      Object.assign(app.buyCustomer, { name, phone });
    }

    invalidateStoreCreditCaches();
    showToast(`Customer "${name || phone}" updated.`, { variant: "success", durationMs: 2500 });
    _setStatus("", "");
    _editing = false;
    _renderList();
    _renderDetail();
  } catch (err) {
    _setStatus(`Save failed: ${err.message}`, "err");
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

/* ── New customer form ───────────────────────────────────────────────── */

function _openNewForm() {
  _editing     = false;
  _newFormOpen = true;
  if ($cm("cm-new-name"))  $cm("cm-new-name").value  = "";
  if ($cm("cm-new-phone")) $cm("cm-new-phone").value = "";
  if ($cm("cm-new-email")) $cm("cm-new-email").value = "";
  if ($cm("cm-new-notes")) $cm("cm-new-notes").value = "";
  _setStatus("", "");
  _renderList();
  _renderDetail();
  setTimeout(() => $cm("cm-new-name")?.focus(), 20);
}

function _closeNewForm(restoreFocus = true) {
  if (!_newFormOpen) return;
  _newFormOpen = false;
  _renderList();
  _renderDetail();
  if (restoreFocus) $cm("cm-search")?.focus();
}

async function _saveNew() {
  const name  = ($cm("cm-new-name")?.value  || "").trim();
  const phone = ($cm("cm-new-phone")?.value || "").trim();
  const email = ($cm("cm-new-email")?.value || "").trim();
  const notes = ($cm("cm-new-notes")?.value || "").trim();

  if (!name && !phone) {
    _setStatus("Please enter at least a name or phone number.", "warn");
    return;
  }

  const btn = $cm("cm-new-save-btn");
  if (btn) btn.disabled = true;
  _setStatus("Creating customer…", "");

  try {
    const id = generateCustomerId();
    await appendCustomer({ id, name, phone, email, notes });

    invalidateStoreCreditCaches();
    showToast(`Customer "${name || phone}" created.`, { variant: "success", durationMs: 2500 });
    _setStatus("", "");
    _newFormOpen = false;
    _selectedId  = id;
    await loadAllData(true);
  } catch (err) {
    _setStatus(`Create failed: ${err.message}`, "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ── Issue / Adjust credit ───────────────────────────────────────────── */

async function _issueCredit() {
  const c = _getSelectedCustomer();
  if (!c?.id || c.disabled) return;
  const amount = parseFloat($cm("cm-issue-amount")?.value || "");
  if (isNaN(amount) || amount <= 0) {
    _setStatus("Enter a valid credit amount to issue.", "warn");
    return;
  }
  const note = ($cm("cm-issue-note")?.value || "").trim();
  const btn  = $cm("cm-issue-btn");
  if (btn) btn.disabled = true;
  _setStatus("Issuing credit…", "");

  try {
    await appendCreditEntry({ customerId: c.id, type: "Issue", amount, note });
    invalidateStoreCreditCaches();
    if ($cm("cm-issue-amount")) $cm("cm-issue-amount").value = "";
    if ($cm("cm-issue-note"))   $cm("cm-issue-note").value   = "";
    showToast(`Issued ${fmt(amount)} to ${c.name || c.phone}.`, { variant: "success", durationMs: 2800 });
    await _refreshLedgerOnly(c.id);
    _setStatus("", "");
  } catch (err) {
    _setStatus(`Issue failed: ${err.message}`, "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function _adjustBalance(sign) {
  const c = _getSelectedCustomer();
  if (!c?.id || c.disabled) return;
  const rawAmt = parseFloat($cm("cm-adjust-amount")?.value || "");
  if (isNaN(rawAmt) || rawAmt <= 0) {
    _setStatus("Enter a valid adjustment amount.", "warn");
    return;
  }
  const note = ($cm("cm-adjust-note")?.value || "").trim();
  if (!note) {
    _setStatus("Enter a reason for the balance adjustment.", "warn");
    $cm("cm-adjust-note")?.focus();
    return;
  }
  if (sign < 0) {
    const ok = await showConfirmModal(
      `<p>Remove <strong>${fmt(rawAmt)}</strong> from <strong>${esc(c.name || c.phone)}</strong>'s store credit balance?</p>` +
      `<p style="margin-top:6px;color:var(--muted);font-size:12.5px">Reason: ${esc(note)}</p>`,
      { title: "Remove Store Credit", proceedLabel: "Remove Credit", danger: true, focusCancel: true }
    );
    if (!ok) return;
  }

  const amount = +(rawAmt * sign).toFixed(2);
  const btn = sign > 0 ? $cm("cm-adjust-add-btn") : $cm("cm-adjust-sub-btn");
  if (btn) btn.disabled = true;
  _setStatus("Recording adjustment…", "");

  try {
    await appendCreditEntry({ customerId: c.id, type: "Adjust", amount, note });
    invalidateStoreCreditCaches();
    if ($cm("cm-adjust-amount")) $cm("cm-adjust-amount").value = "";
    if ($cm("cm-adjust-note"))   $cm("cm-adjust-note").value   = "";
    showToast(
      `Balance ${sign > 0 ? "increased" : "decreased"} by ${fmt(rawAmt)} for ${c.name || c.phone}.`,
      { variant: "success", durationMs: 2800 }
    );
    await _refreshLedgerOnly(c.id);
    _setStatus("", "");
  } catch (err) {
    _setStatus(`Adjustment failed: ${err.message}`, "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function _refreshLedgerOnly(customerId) {
  try {
    _ledger = await readCreditLedger();
    const c = _customersData?.customers.find(x => x.id === customerId);
    if (c) {
      const { balance } = _getBalanceInfo(c);
      if (app.storeCreditCustomer?.id === c.id) {
        app.storeCreditCustomer.balance = balance;
        renderCreditCustomerPill();
      }
      if (app.buyCustomer?.id === c.id) {
        app.buyCustomer.balance = balance;
      }
    }
    _renderList();
    _renderDetail();
  } catch { /* ignore refresh errors */ }
}

/* ── Disable / Enable customer ───────────────────────────────────────── */

async function _toggleDisabled(id, disable) {
  const c = _customersData?.customers.find(x => x.id === id);
  if (!c) return;

  if (disable) {
    const confirmed = await showConfirmModal(
      `<p>Disable <strong>${esc(c.name || c.phone || "this customer")}</strong>?</p>` +
      `<p style="margin-top:6px;color:var(--muted);font-size:12.5px">They will be hidden from the customer list and store credit picker. You can re-enable them at any time.</p>`,
      { title: "Disable Customer", proceedLabel: "Disable", danger: true, focusCancel: true }
    );
    if (!confirmed) return;
  }

  const rowIndex = _customersData.rowMap.get(id);
  if (!rowIndex) { _setStatus("Row not found — please Refresh and try again.", "err"); return; }

  _setStatus(disable ? "Disabling…" : "Enabling…", "");

  try {
    await setCustomerDisabled(id, rowIndex, disable);
    c.disabled = disable;
    if (disable && _editing) _editing = false;
    invalidateStoreCreditCaches();
    showToast(
      `Customer "${c.name || c.phone}" ${disable ? "disabled" : "re-enabled"}.`,
      { variant: "success", durationMs: 2500 }
    );
    _setStatus("", "");
    _renderList();
    _renderDetail();
  } catch (err) {
    _setStatus(`${disable ? "Disable" : "Enable"} failed: ${err.message}`, "err");
  }
}

/* ── Helpers ─────────────────────────────────────────────────────────── */

function _setStatus(msg, type) {
  const statusEl = $cm("cm-status");
  if (!statusEl) return;
  statusEl.textContent = msg;
  statusEl.className   = `cm-status${type ? ` cm-status--${type}` : ""}`;
}
