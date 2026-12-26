/**
 * storeCreditModal.js — Lightweight Customer Picker & Store Credit apply modal.
 *
 * Full customer management (edit profiles, issue credit, manager adjustments,
 * full ledger history) lives in the Customers workspace (customersModal.js).
 * This modal is intentionally fast and focused for counter checkout:
 *   - Sell Mode: pick a customer, apply store credit to the active cart.
 *   - Buy Mode:  pick a customer to receive store credit payout.
 */
import {
  readCreditLedger, computeCustomerBalance,
  readCustomers, appendCustomer, generateCustomerId,
} from "./sheetsIntegration.js";
import { app, el, hooks, pushModal, popModal, showToast, fmt, esc } from "./posState.js";
import { updateTotals } from "./cart.js";

/* ── Module state ───────────────────────────────────────────────────── */

let _currentCustomer        = null; // null | { id, name, phone, email, notes, balance, entries }
let _selectCustomerCallback = null;
let _ledgerCache            = null;
let _ledgerLoading          = false;
let _customersCache         = null; // null | { customers: Array, rowMap: Map }
let _customersLoading       = false;
let _newFormOpen            = false;

const $sc = id => document.getElementById(id);

/* ── Public API ─────────────────────────────────────────────────────── */

export function initStoreCreditModal() {
  el.storeCreditBtn?.addEventListener("click", openStoreCreditModal);

  $sc("close-store-credit-btn")?.addEventListener("click", closeStoreCreditModal);
  $sc("store-credit-modal")?.addEventListener("click", e => {
    if (e.target === $sc("store-credit-modal")) closeStoreCreditModal();
  });

  $sc("sc-search")?.addEventListener("input", _renderPickerList);
  $sc("sc-search")?.addEventListener("keydown", e => {
    if (e.key === "Enter") {
      const first = $sc("sc-picker-list")?.querySelector("[data-sc-pick]");
      if (first) _pickCustomerById(first.dataset.scPick);
    }
  });

  $sc("sc-picker-list")?.addEventListener("click", e => {
    const item = e.target.closest("[data-sc-pick]");
    if (!item) return;
    _pickCustomerById(item.dataset.scPick);
  });

  $sc("sc-picker-list")?.addEventListener("dblclick", e => {
    const item = e.target.closest("[data-sc-pick]");
    if (!item) return;
    _pickCustomerById(item.dataset.scPick);
    if (_selectCustomerCallback) applyCredit();
  });

  $sc("sc-new-customer-btn")?.addEventListener("click", _openNewForm);
  $sc("sc-form-save-btn")?.addEventListener("click", _saveNewCustomer);
  $sc("sc-form-cancel-btn")?.addEventListener("click", _closeNewForm);
  $sc("sc-customer-form")?.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); _closeNewForm(); }
    if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); _saveNewCustomer(); }
  });

  $sc("sc-apply-btn")?.addEventListener("click", applyCredit);
  $sc("sc-apply-amount")?.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); applyCredit(); }
  });

  $sc("sc-open-profile-btn")?.addEventListener("click", () => {
    const id = _currentCustomer?.id || null;
    closeStoreCreditModal();
    hooks.openCustomerInWorkspace?.(id);
  });

  $sc("sc-browse-customers-btn")?.addEventListener("click", () => {
    closeStoreCreditModal();
    hooks.openCustomerInWorkspace?.(_currentCustomer?.id || null);
  });

  $sc("sc-pill-clear")?.addEventListener("click", clearCustomer);

  hooks.renderCreditCustomerPill = renderCreditCustomerPill;
  hooks.clearStoreCreditCustomer = clearCustomer;
  hooks.openStoreCreditPicker    = openStoreCreditPicker;
}

export function openStoreCreditPicker(onSelect) {
  _selectCustomerCallback = typeof onSelect === "function" ? onSelect : null;
  _openModalInternal();
}

export function openStoreCreditModal() {
  _selectCustomerCallback = null;
  _openModalInternal();
}

function _openModalInternal() {
  const modal = $sc("store-credit-modal");
  if (!modal) return;
  const isBuyPicker = Boolean(_selectCustomerCallback);

  const titleEl = $sc("sc-modal-title");
  if (titleEl) titleEl.textContent = isBuyPicker ? "Select Customer for Buy" : "Apply Store Credit";

  const applyBtn = $sc("sc-apply-btn");
  if (applyBtn) applyBtn.textContent = isBuyPicker ? "Use Customer for Buy" : "Apply Credit";

  const applyRow = $sc("sc-apply-amount-row");
  if (applyRow) applyRow.style.display = isBuyPicker ? "none" : "";

  const openProfBtn = $sc("sc-open-profile-btn");
  if (openProfBtn) openProfBtn.style.display = isBuyPicker ? "none" : "";

  _newFormOpen = false;
  if ($sc("sc-customer-form")) $sc("sc-customer-form").style.display = "none";

  const triggerEl = isBuyPicker ? el.buyCustomerLookupBtn : el.storeCreditBtn;
  modal.classList.add("open");
  pushModal(modal, { onClose: closeStoreCreditModal, triggerEl });

  const searchEl = $sc("sc-search");
  if (searchEl) searchEl.value = "";

  // Pre-select existing customer matching the active mode
  const existing = isBuyPicker ? app.buyCustomer : app.storeCreditCustomer;
  _currentCustomer = existing?.id ? { ...existing, balance: Number(existing.balance) || 0, entries: [] } : null;

  _renderCustomerSummary();
  setStatus("", "");
  _loadDataAndRender(existing?.id || null);
  setTimeout(() => searchEl?.focus(), 30);
}

export function closeStoreCreditModal() {
  const modal = $sc("store-credit-modal");
  if (!modal) return;
  modal.classList.remove("open");
  _selectCustomerCallback = null;
  _newFormOpen = false;
  popModal(modal);
}

/**
 * Convenience helper: opens the Customers workspace directly to a customer.
 */
export function openStoreCreditForCustomer({ id } = {}) {
  hooks.openCustomerInWorkspace?.(id || null);
}

export function invalidateStoreCreditCaches() {
  _customersCache = null;
  _ledgerCache    = null;
}

export function renderCreditCustomerPill() {
  const line      = $sc("sc-customer-line");
  const nameEl    = $sc("sc-pill-name");
  const balanceEl = $sc("sc-pill-balance");
  if (!line) return;
  const customer = app.storeCreditCustomer;
  const credit   = parseFloat(el.creditInput?.value) || 0;
  if (customer) {
    const label = customer.name || customer.phone || "";
    if (nameEl) nameEl.textContent = label;
    const knownBal = _currentCustomer?.id === customer.id
      ? _currentCustomer.balance
      : Number(customer.balance);
    if (balanceEl) {
      if (Number.isFinite(knownBal)) {
        const remaining = Math.max(0, knownBal - credit);
        balanceEl.textContent = credit > 0
          ? `Remaining: ${fmt(remaining)}`
          : `Bal: ${fmt(Math.max(0, knownBal))}`;
      } else {
        balanceEl.textContent = "";
      }
    }
    line.style.display = "";
  } else {
    line.style.display = "none";
  }
}

/* ── Data loading ────────────────────────────────────────────────────── */

async function _loadDataAndRender(preferredId = null) {
  if (_customersLoading || _ledgerLoading) return;
  _customersLoading = true;
  _ledgerLoading    = true;
  const listEl = $sc("sc-picker-list");
  if (listEl && !_customersCache) {
    listEl.innerHTML = `<div class="sc-picker-empty">Loading customers…</div>`;
  }
  try {
    const [custData, ledger] = await Promise.all([
      readCustomers(),
      readCreditLedger().catch(() => null),
    ]);
    _customersCache = custData;
    _ledgerCache    = ledger;
    if (preferredId) {
      const found = custData.customers.find(c => c.id === preferredId && !c.disabled);
      if (found) _hydrateSelectedCustomer(found);
    }
    _renderPickerList();
    _renderCustomerSummary();
  } catch (err) {
    setStatus(
      err.noAuth
        ? "Not connected to Google Sheets — open Settings to connect."
        : `Error loading customers: ${err.message}`,
      err.noAuth ? "warn" : "err"
    );
    if (listEl) listEl.innerHTML = `<div class="sc-picker-empty">Unable to load customers.</div>`;
  } finally {
    _customersLoading = false;
    _ledgerLoading    = false;
  }
}

function _getActiveCustomers() {
  return (_customersCache?.customers || []).filter(c => !c.disabled);
}

function _getBalance(c) {
  if (!_ledgerCache || !c) return { balance: 0, entries: [] };
  return computeCustomerBalance(_ledgerCache, c.name, c.phone, c.id);
}

function _hydrateSelectedCustomer(c) {
  const { balance, entries } = _getBalance(c);
  _currentCustomer = {
    id:      c.id,
    name:    c.name,
    phone:   c.phone,
    email:   c.email || "",
    notes:   c.notes || "",
    balance,
    entries,
  };
}

function _pickCustomerById(id) {
  const c = _getActiveCustomers().find(x => x.id === id);
  if (!c) return;
  _newFormOpen = false;
  if ($sc("sc-customer-form")) $sc("sc-customer-form").style.display = "none";
  _hydrateSelectedCustomer(c);
  setStatus("", "");
  _renderPickerList();
  _renderCustomerSummary();
  if (_selectCustomerCallback) {
    $sc("sc-apply-btn")?.focus();
  } else {
    $sc("sc-apply-amount")?.focus();
    $sc("sc-apply-amount")?.select();
  }
}

/* ── Rendering ───────────────────────────────────────────────────────── */

function _renderPickerList() {
  const listEl = $sc("sc-picker-list");
  if (!listEl) return;
  const all = _getActiveCustomers();
  if (!_customersCache) return;

  const q = ($sc("sc-search")?.value || "").trim().toLowerCase();
  const qDigits = q.replace(/\D/g, "");
  const matches = q
    ? all.filter(c =>
        c.name.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q) ||
        (qDigits && c.phone.replace(/\D/g, "").includes(qDigits)) ||
        (c.email || "").toLowerCase().includes(q) ||
        (c.id || "").toLowerCase().includes(q)
      )
    : all;

  if (!matches.length) {
    listEl.innerHTML = `<div class="sc-picker-empty">${q ? "No matching customers." : "No customers yet — click + New Customer."}</div>`;
    return;
  }

  listEl.innerHTML = matches.slice(0, 60).map(c => {
    const { balance } = _getBalance(c);
    const active = _currentCustomer?.id === c.id ? " active" : "";
    const sub = [c.phone, c.email].filter(Boolean).join(" · ");
    return `
      <button type="button" class="sc-picker-item${active}" data-sc-pick="${esc(c.id)}">
        <div class="sc-picker-item-main">
          <span class="sc-picker-name">${esc(c.name || "(no name)")}</span>
          ${sub ? `<span class="sc-picker-sub">${esc(sub)}</span>` : ""}
        </div>
        <span class="cm-bal-pill${balance > 0.001 ? " cm-bal-pill--pos" : ""}">${_ledgerCache ? fmt(Math.max(0, balance)) : "—"}</span>
      </button>`;
  }).join("");
}

function _renderCustomerSummary() {
  const section = $sc("sc-customer-section");
  if (!section) return;
  if (_newFormOpen || !_currentCustomer) {
    section.style.display = "none";
    return;
  }
  section.style.display = "";

  const c = _currentCustomer;
  if ($sc("sc-cv-name"))  $sc("sc-cv-name").textContent  = c.name  || "(no name)";
  if ($sc("sc-cv-phone")) $sc("sc-cv-phone").textContent = c.phone ? `· ${c.phone}` : "";
  if ($sc("sc-cv-email")) $sc("sc-cv-email").textContent = c.email ? `· ${c.email}` : "";
  if ($sc("sc-cv-id"))    $sc("sc-cv-id").textContent    = c.id    ? `ID: ${c.id}` : "";

  const bal = Number(c.balance) || 0;
  const balEl = $sc("sc-balance-amount");
  if (balEl) {
    balEl.textContent = fmt(Math.max(0, bal));
    balEl.className   = `sc-balance-amount${bal > 0 ? " sc-balance--positive" : ""}`;
  }

  if (!_selectCustomerCallback && $sc("sc-apply-amount")) {
    const subtotal = parseFloat(el.totalSubtotal?.dataset.raw) || 0;
    const preApply = bal > 0 ? +Math.min(bal, subtotal).toFixed(2) : 0;
    $sc("sc-apply-amount").value = preApply > 0 ? preApply.toFixed(2) : "0.00";
  }
}

/* ── Inline New Customer ─────────────────────────────────────────────── */

function _openNewForm() {
  _newFormOpen = true;
  if ($sc("sc-customer-section")) $sc("sc-customer-section").style.display = "none";
  if ($sc("sc-customer-form"))    $sc("sc-customer-form").style.display    = "";
  const q = ($sc("sc-search")?.value || "").trim();
  const looksLikePhone = q && /^[\d\s().+-]+$/.test(q);
  if ($sc("sc-form-name"))  $sc("sc-form-name").value  = looksLikePhone ? "" : q;
  if ($sc("sc-form-phone")) $sc("sc-form-phone").value = looksLikePhone ? q : "";
  if ($sc("sc-form-email")) $sc("sc-form-email").value = "";
  if ($sc("sc-form-notes")) $sc("sc-form-notes").value = "";
  setStatus("", "");
  $sc("sc-form-name")?.focus();
}

function _closeNewForm() {
  _newFormOpen = false;
  if ($sc("sc-customer-form")) $sc("sc-customer-form").style.display = "none";
  _renderCustomerSummary();
  $sc("sc-search")?.focus();
}

async function _saveNewCustomer() {
  const name  = ($sc("sc-form-name")?.value  || "").trim();
  const phone = ($sc("sc-form-phone")?.value || "").trim();
  const email = ($sc("sc-form-email")?.value || "").trim();
  const notes = ($sc("sc-form-notes")?.value || "").trim();
  if (!name && !phone) { setStatus("Enter at least a name or phone number.", "warn"); return; }

  const btn = $sc("sc-form-save-btn");
  if (btn) btn.disabled = true;
  setStatus("Creating customer…", "");

  try {
    const id = generateCustomerId();
    await appendCustomer({ id, name, phone, email, notes });
    _currentCustomer = { id, name, phone, email, notes, balance: 0, entries: [] };
    if (_customersCache?.customers) {
      _customersCache.customers.push({ id, name, phone, email, notes, disabled: false });
    }
    hooks.invalidateCustomersCaches?.();
    showToast(`Customer "${name || phone}" created.`, { variant: "success", durationMs: 2500 });
    _newFormOpen = false;
    if ($sc("sc-customer-form")) $sc("sc-customer-form").style.display = "none";
    setStatus("", "");
    _renderPickerList();
    _renderCustomerSummary();
    $sc("sc-apply-btn")?.focus();
  } catch (err) {
    setStatus(`Failed: ${err.message}`, "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ── Apply / Select ──────────────────────────────────────────────────── */

function applyCredit() {
  if (!_currentCustomer) { setStatus("Select a customer first.", "warn"); return; }

  if (_selectCustomerCallback) {
    const cb = _selectCustomerCallback;
    const picked = {
      id:      _currentCustomer.id,
      name:    _currentCustomer.name,
      phone:   _currentCustomer.phone,
      balance: _currentCustomer.balance,
    };
    _selectCustomerCallback = null;
    closeStoreCreditModal();
    cb(picked);
    return;
  }

  const amount = parseFloat($sc("sc-apply-amount")?.value || "");
  if (isNaN(amount) || amount <= 0) { setStatus("Enter a valid amount.", "warn"); return; }
  const avail = Math.max(0, _currentCustomer.balance);
  if (amount > avail + 0.001) {
    setStatus(`Amount exceeds available balance of ${fmt(avail)}.`, "warn");
    return;
  }
  el.creditInput.value    = amount.toFixed(2);
  app.storeCreditCustomer = {
    id:      _currentCustomer.id,
    name:    _currentCustomer.name,
    phone:   _currentCustomer.phone,
    balance: _currentCustomer.balance,
  };
  updateTotals();
  renderCreditCustomerPill();
  showToast(
    `Applied ${fmt(amount)} store credit for ${_currentCustomer.name || _currentCustomer.phone}.`,
    { variant: "success", durationMs: 2500 }
  );
  closeStoreCreditModal();
}

/* ── Clear ───────────────────────────────────────────────────────────── */

function clearCustomer() {
  app.storeCreditCustomer = null;
  _currentCustomer        = null;
  if (el.creditInput) el.creditInput.value = "0.00";
  updateTotals();
  renderCreditCustomerPill();
}

/* ── Helpers ─────────────────────────────────────────────────────────── */

function setStatus(msg, type) {
  const statusEl = $sc("sc-status");
  if (!statusEl) return;
  statusEl.textContent = msg;
  statusEl.className   = `sc-status${type ? ` sc-status--${type}` : ""}`;
}
