/**
 * customersModal.js — Manage Customers tool
 *
 * Displays all customer profiles loaded from the Google Sheets "Customers" tab,
 * allows inline editing of a customer's profile, creating new customers, and
 * launching the Store Credit modal pre-loaded for a specific customer.
 */
import {
  readCustomers, updateCustomerInSheet, appendCustomer, generateCustomerId,
  setCustomerDisabled, readCreditLedger, computeCustomerBalance,
} from "./sheetsIntegration.js";
import { app, el, trapFocus, showToast, fmt, esc } from "./posState.js";
import { showConfirmModal } from "./checkout.js";
import { openStoreCreditForCustomer, invalidateStoreCreditCaches } from "./storeCreditModal.js";

/* ── Module state ───────────────────────────────────────────────────── */

/** Full customer list + row-index map from the Customers sheet. */
let _customersData = null; // null | { customers: Array, rowMap: Map }
/** Full credit ledger rows — used to compute per-customer balances. */
let _ledger        = null; // null | Array
/** True while the initial fetch is in flight. */
let _loading       = false;
/** trap-focus cleanup function returned by trapFocus(). */
let _trapCleanup   = null;
/** ID of the customer currently open in the edit form, or null. */
let _editingId     = null;
/** True when the "New Customer" form is visible. */
let _newFormOpen   = false;
/** True when disabled customers should be shown in the list. */
let _showDisabled  = false;

const $cm = id => document.getElementById(id);

/* ── Public API ─────────────────────────────────────────────────────── */

export function initCustomersModal() {
  el.customersPill?.addEventListener("click", openCustomersModal);

  $cm("close-customers-modal-btn")?.addEventListener("click", closeCustomersModal);
  $cm("customers-modal")?.addEventListener("click", e => {
    if (e.target === $cm("customers-modal")) closeCustomersModal();
  });

  $cm("cm-search")?.addEventListener("input", _renderList);

  $cm("cm-new-customer-btn")?.addEventListener("click", _openNewForm);

  // New customer form
  $cm("cm-new-save-btn")?.addEventListener("click", _saveNew);
  $cm("cm-new-cancel-btn")?.addEventListener("click", () => _closeNewForm());

  // Show/hide disabled toggle
  $cm("cm-show-disabled-btn")?.addEventListener("click", () => {
    _showDisabled = !_showDisabled;
    const btn = $cm("cm-show-disabled-btn");
    if (btn) btn.textContent = _showDisabled ? "Hide Disabled" : "Show Disabled";
    _renderList();
  });

  // Delegate inline row actions
  const tbody = $cm("cm-tbody");
  tbody?.addEventListener("click", e => {
    const editBtn    = e.target.closest("[data-cm-edit]");
    const saveBtn    = e.target.closest("[data-cm-save]");
    const cancelBtn  = e.target.closest("[data-cm-cancel]");
    const creditBtn  = e.target.closest("[data-cm-credit]");
    const disableBtn = e.target.closest("[data-cm-disable]");
    const enableBtn  = e.target.closest("[data-cm-enable]");
    if (editBtn)         _openEditForm(editBtn.dataset.cmEdit);
    else if (saveBtn)    _saveEdit();
    else if (cancelBtn)  _closeEditForm();
    else if (creditBtn)  _openCreditForCustomer(creditBtn.dataset.cmCredit);
    else if (disableBtn) _toggleDisabled(disableBtn.dataset.cmDisable, true);
    else if (enableBtn)  _toggleDisabled(enableBtn.dataset.cmEnable, false);
  });

  // Keyboard shortcuts inside the editing row
  tbody?.addEventListener("keydown", e => {
    if (!_editingId) return;
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); _saveEdit(); }
    if (e.key === "Escape")               { e.preventDefault(); _closeEditForm(); }
  });
}

export function openCustomersModal() {
  const modal = $cm("customers-modal");
  if (!modal) return;
  modal.classList.add("open");
  _trapCleanup = trapFocus(modal);
  loadAllData(false);
  setTimeout(() => $cm("cm-search")?.focus(), 50);
}

export function closeCustomersModal() {
  $cm("customers-modal")?.classList.remove("open");
  _closeEditForm(false);
  _closeNewForm(false);
  if (_trapCleanup) { _trapCleanup(); _trapCleanup = null; }
  el.customersPill?.focus();
}

/* ── Data loading ────────────────────────────────────────────────────── */

async function loadAllData(force = false) {
  if (_loading) return;
  if (!force && _customersData) {
    _renderList();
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
    _renderList();
  } catch (err) {
    if (err.noAuth) {
      _setStatus("Not connected to Google Sheets — open Settings to connect.", "warn");
    } else {
      _setStatus(`Error loading: ${err.message}`, "err");
    }
  } finally {
    _loading = false;
  }
}

/* ── List rendering ──────────────────────────────────────────────────── */

function _filtered() {
  if (!_customersData?.customers) return [];
  const pool = _showDisabled
    ? _customersData.customers
    : _customersData.customers.filter(c => !c.disabled);
  const q = ($cm("cm-search")?.value || "").trim().toLowerCase();
  if (!q) return pool;
  return pool.filter(c =>
    c.name.toLowerCase().includes(q)  ||
    c.phone.toLowerCase().includes(q) ||
    c.email.toLowerCase().includes(q) ||
    c.id.toLowerCase().includes(q)
  );
}

function _renderList() {
  const tbody   = $cm("cm-tbody");
  const countEl = $cm("cm-count");
  if (!tbody) return;

  if (!_customersData) {
    tbody.innerHTML = `<tr><td colspan="6" class="cm-empty">No data loaded yet.</td></tr>`;
    return;
  }

  const list  = _filtered();
  const total = _customersData.customers.filter(c => !c.disabled).length;

  if (countEl) {
    countEl.textContent = list.length === total
      ? `${total} customer${total !== 1 ? "s" : ""}`
      : `${list.length} of ${total}`;
  }

  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="cm-empty">No customers match your search.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(c => {
    const { balance } = _ledger
      ? computeCustomerBalance(_ledger, c.name, c.phone, c.id)
      : { balance: 0 };
    const balClass    = balance > 0.001 ? " cm-balance--pos" : "";
    const isEditing   = _editingId === c.id;
    const disabledRow = c.disabled ? " cm-row--disabled" : "";

    if (isEditing) {
      return `
<tr class="cm-row cm-row--editing" data-cid="${esc(c.id)}">
  <td class="cm-td-name"><input type="text"  class="cm-inline-input cm-inline-name"  value="${esc(c.name  || "")}" placeholder="Full name" /></td>
  <td class="cm-td-phone"><input type="tel"   class="cm-inline-input cm-inline-phone" value="${esc(c.phone || "")}" placeholder="Phone" /></td>
  <td class="cm-td-email"><input type="email" class="cm-inline-input cm-inline-email" value="${esc(c.email || "")}" placeholder="Email" /></td>
  <td class="cm-td-notes"><input type="text"  class="cm-inline-input cm-inline-notes" value="${esc(c.notes || "")}" placeholder="Notes" /></td>
  <td class="cm-td-balance${balClass}">${_ledger ? fmt(Math.max(0, balance)) : `<span class="cm-muted">—</span>`}</td>
  <td class="cm-td-actions">
    <div class="cm-actions-wrap">
      <button type="button" class="btn-sm btn-primary cm-btn-save" data-cm-save="${esc(c.id)}">Save</button>
      <button type="button" class="btn-sm cm-btn-cancel" data-cm-cancel="${esc(c.id)}">Cancel</button>
    </div>
  </td>
</tr>`;
    }

    const notesText = c.notes ? esc(c.notes.length > 50 ? c.notes.slice(0, 50) + "…" : c.notes) : `<span class="cm-muted">—</span>`;
    return `
<tr class="cm-row${disabledRow}" data-cid="${esc(c.id)}">
  <td class="cm-td-name">${esc(c.name || "(no name)")}${c.disabled ? ` <span class="cm-disabled-badge">disabled</span>` : ""}</td>
  <td class="cm-td-phone">${c.phone ? esc(c.phone) : `<span class="cm-muted">—</span>`}</td>
  <td class="cm-td-email">${c.email ? esc(c.email) : `<span class="cm-muted">—</span>`}</td>
  <td class="cm-td-notes">${notesText}</td>
  <td class="cm-td-balance${balClass}">${_ledger ? fmt(Math.max(0, balance)) : `<span class="cm-muted">—</span>`}</td>
  <td class="cm-td-actions">
    <div class="cm-actions-wrap">
      <button type="button" class="btn-sm cm-btn-action" data-cm-edit="${esc(c.id)}" title="Edit customer profile">Edit</button>
      ${c.disabled
        ? `<button type="button" class="btn-sm cm-btn-enable"  data-cm-enable="${esc(c.id)}"  title="Re-enable this customer">Enable</button>`
        : `<button type="button" class="btn-sm cm-btn-credit"  data-cm-credit="${esc(c.id)}"  title="Open Store Credit for this customer">Store Credit</button>
           <button type="button" class="btn-sm cm-btn-disable" data-cm-disable="${esc(c.id)}" title="Disable this customer">Disable</button>`
      }
    </div>
  </td>
</tr>`;
  }).join("");
}

/* ── Edit form ───────────────────────────────────────────────────────── */

function _openEditForm(id) {
  if (!_customersData?.customers.find(c => c.id === id)) return;
  _editingId   = id;
  _newFormOpen = false;
  $cm("cm-new-form-section").style.display = "none";
  _setStatus("", "");
  _renderList();
  setTimeout(() => {
    const tr = $cm("cm-tbody")?.querySelector(`[data-cid="${CSS.escape(id)}"]`);
    tr?.scrollIntoView({ block: "nearest" });
    tr?.querySelector(".cm-inline-name")?.focus();
  }, 30);
}

function _closeEditForm(restoreFocus = true) {
  if (!_editingId) return;
  _editingId = null;
  _renderList();
  if (restoreFocus) $cm("cm-search")?.focus();
}

async function _saveEdit() {
  if (!_editingId) return;
  const id = _editingId;
  const tr = $cm("cm-tbody")?.querySelector(`[data-cid="${CSS.escape(id)}"]`);
  const name  = (tr?.querySelector(".cm-inline-name")?.value  || "").trim();
  const phone = (tr?.querySelector(".cm-inline-phone")?.value || "").trim();
  const email = (tr?.querySelector(".cm-inline-email")?.value || "").trim();
  const notes = (tr?.querySelector(".cm-inline-notes")?.value || "").trim();

  if (!name && !phone) {
    _setStatus("Please enter at least a name or phone number.", "warn");
    return;
  }

  const saveBtn = tr?.querySelector(".cm-btn-save");
  if (saveBtn) saveBtn.disabled = true;
  _setStatus("Saving…", "");

  try {
    const rowIndex = _customersData.rowMap.get(id);
    if (!rowIndex) throw new Error("Row not found — please Refresh and try again.");
    await updateCustomerInSheet(id, { name, phone, email, notes }, rowIndex);

    const c = _customersData.customers.find(c => c.id === id);
    if (c) Object.assign(c, { name, phone, email, notes });

    invalidateStoreCreditCaches();
    showToast(`Customer "${name || phone}" updated.`, { variant: "success", durationMs: 2500 });
    _setStatus("", "");
    _closeEditForm(true);
  } catch (err) {
    if (saveBtn) saveBtn.disabled = false;
    _setStatus(`Save failed: ${err.message}`, "err");
  }
}

/* ── New customer form ───────────────────────────────────────────────── */

function _openNewForm() {
  _editingId = null;
  _newFormOpen = true;
  $cm("cm-edit-form-section").style.display = "none";
  _renderList();

  $cm("cm-new-name").value  = "";
  $cm("cm-new-phone").value = "";
  $cm("cm-new-email").value = "";
  $cm("cm-new-notes").value = "";
  $cm("cm-new-form-section").style.display = "";
  _setStatus("", "");
  setTimeout(() => $cm("cm-new-name")?.focus(), 30);
}

function _closeNewForm(restoreFocus = true) {
  if (!_newFormOpen) return;
  _newFormOpen = false;
  $cm("cm-new-form-section").style.display = "none";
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
  _setStatus("Creating…", "");

  try {
    const id  = generateCustomerId();
    const newCustomer = await appendCustomer({ id, name, phone, email, notes });

    if (_customersData) {
      _customersData.customers.push(newCustomer);
      // New row number = header row (1) + prior data rows (customers.length - 1 because we just pushed) + 1
      _customersData.rowMap.set(id, _customersData.customers.length + 1);
    } else {
      _customersData = { customers: [newCustomer], rowMap: new Map([[id, 2]]) };
    }

    invalidateStoreCreditCaches();
    showToast(`Customer "${name || phone}" created.`, { variant: "success", durationMs: 2500 });
    _setStatus("", "");
    _closeNewForm(true);
    _renderList();
  } catch (err) {
    _setStatus(`Create failed: ${err.message}`, "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ── Store Credit integration ────────────────────────────────────────── */

function _openCreditForCustomer(id) {
  const c = _customersData?.customers.find(c => c.id === id);
  if (!c) return;

  const { balance, entries } = _ledger
    ? computeCustomerBalance(_ledger, c.name, c.phone, c.id)
    : { balance: 0, entries: [] };

  closeCustomersModal();
  openStoreCreditForCustomer({ ...c, balance, entries }, { onClose: openCustomersModal });
}

/* ── Disable / Enable customer ───────────────────────────────────────── */

async function _toggleDisabled(id, disable) {
  const c = _customersData?.customers.find(c => c.id === id);
  if (!c) return;

  if (disable) {
    const confirmed = await showConfirmModal(
      `<p>Disable <strong>${esc(c.name || c.phone || "this customer")}</strong>?</p>
       <p style="margin-top:6px;color:var(--muted);font-size:12.5px">They will be hidden from the customer list and store credit search. You can re-enable them at any time.</p>`,
      { title: "Disable Customer", proceedLabel: "Disable", danger: true, focusCancel: true }
    );
    if (!confirmed) return;
  }

  const rowIndex = _customersData.rowMap.get(id);
  if (!rowIndex) { _setStatus("Row not found — please Refresh and try again.", "err"); return; }

  _setStatus(disable ? "Disabling…" : "Enabling…", "");

  try {
    await setCustomerDisabled(id, rowIndex, disable);

    // Update in-memory flag
    c.disabled = disable;

    // Close edit form if it was open for this customer
    if (_editingId === id) _closeEditForm(false);

    invalidateStoreCreditCaches();
    showToast(
      `Customer "${c.name || c.phone}" ${disable ? "disabled" : "re-enabled"}.`,
      { variant: "success", durationMs: 2500 }
    );
    _setStatus("", "");
    _renderList();
  } catch (err) {
    _setStatus(`${disable ? "Disable" : "Enable"} failed: ${err.message}`, "err");
  }
}

/* ── Helpers ─────────────────────────────────────────────────────────── */

function _setStatus(msg, type) {
  const el = $cm("cm-status");
  if (!el) return;
  el.textContent = msg;
  el.className   = `cm-status${type ? ` cm-status--${type}` : ""}`;
}
