/**
 * storeCreditModal.js — store credit management backed by two Google Sheets tabs:
 *
 *   "Customers"    — customer profiles  (Customer ID | Name | Phone | Email | Notes | Created)
 *   "Store Credit" — ledger             (Date | Customer ID | Customer Name | Phone | Type | Amount | Sale ID | Note)
 *
 * Type values: "Issue" (credit added), "Redeem" (used at checkout), "Adjust" (signed manual fix)
 */
import {
  readCreditLedger, computeCustomerBalance, appendCreditEntry,
  readCustomers, appendCustomer, updateCustomerInSheet, generateCustomerId,
} from "./sheetsIntegration.js";
import { app, el, hooks, trapFocus, showToast, fmt, esc } from "./posState.js";
import { updateTotals } from "./cart.js";
import { attachTypeahead } from "./typeahead.js";

/* ── Module state ───────────────────────────────────────────────────── */

/** Currently linked customer (full profile + computed balance). */
let _currentCustomer = null; // null | { id, name, phone, email, notes, balance, entries }
/** The customer the create/edit form was opened for.  null = creating new. */
let _formTarget      = null; // null | customer object
let _trapCleanup     = null;
/** Optional callback to run once when the modal next closes (used for back-navigation). */
let _onCloseCallback = null;

/** Ledger rows — refreshed on every doLookup() and modal open. */
let _ledgerCache   = null;
let _ledgerLoading = false;

/** Customer profiles — refreshed on modal open and after create/edit. */
let _customersCache   = null; // null | { customers: Array, rowMap: Map }
let _customersLoading = false;

const $sc = id => document.getElementById(id);

/* ── Public API ─────────────────────────────────────────────────────── */

export function initStoreCreditModal() {
  el.storeCreditBtn?.addEventListener("click", openStoreCreditModal);

  $sc("close-store-credit-btn")?.addEventListener("click", closeStoreCreditModal);
  $sc("store-credit-modal")?.addEventListener("click", e => {
    if (e.target === $sc("store-credit-modal")) closeStoreCreditModal();
  });

  $sc("sc-lookup-btn")?.addEventListener("click", doLookup);
  $sc("sc-new-customer-btn")?.addEventListener("click", () => openCustomerForm(null));

  $sc("sc-apply-btn")?.addEventListener("click", applyCredit);
  $sc("sc-issue-btn")?.addEventListener("click", issueCredit);
  $sc("sc-adjust-add-btn")?.addEventListener("click", () => adjustBalance(+1));
  $sc("sc-adjust-sub-btn")?.addEventListener("click", () => adjustBalance(-1));

  $sc("sc-edit-btn")?.addEventListener("click", () => openCustomerForm(_currentCustomer));
  $sc("sc-form-save-btn")?.addEventListener("click", saveCustomerForm);
  $sc("sc-form-cancel-btn")?.addEventListener("click", closeCustomerForm);


  // Name typeahead
  const nameInput = $sc("sc-name");
  if (nameInput) {
    nameInput.addEventListener("keydown", e => { if (e.key === "Enter") doLookup(); });
    attachTypeahead(nameInput, {
      listId:     "sc-name-typeahead",
      getMatches: q => _getNameMatches(q),
      renderItem: (c, i) => _renderCustomerItem(c, i, "name"),
      getValue:   li => li.dataset.name,
      onPick:     val => {
        const c = _getAllCustomers().find(c => c.name === val);
        if (c?.phone) $sc("sc-phone").value = c.phone;
        doLookup();
      },
    });
  }

  // Phone typeahead
  const phoneInput = $sc("sc-phone");
  if (phoneInput) {
    phoneInput.addEventListener("keydown", e => { if (e.key === "Enter") doLookup(); });
    attachTypeahead(phoneInput, {
      listId:     "sc-phone-typeahead",
      getMatches: q => _getPhoneMatches(q),
      renderItem: (c, i) => _renderCustomerItem(c, i, "phone"),
      getValue:   li => li.dataset.phone,
      onPick:     val => {
        const c = _getAllCustomers().find(c => c.phone === val);
        if (c?.name) $sc("sc-name").value = c.name;
        doLookup();
      },
    });
  }

  hooks.renderCreditCustomerPill = renderCreditCustomerPill;
}

export function openStoreCreditModal() {
  const modal = $sc("store-credit-modal");
  if (!modal) return;
  modal.classList.add("open");
  _trapCleanup = trapFocus(modal);

  // Clear caches so typeahead always reflects the latest sheet data on each open
  _ledgerCache    = null;
  _customersCache = null;

  // Pre-load data sources in background
  _loadLedgerForTypeahead();
  _loadCustomersForTypeahead();

  if (app.storeCreditCustomer) {
    $sc("sc-name").value  = app.storeCreditCustomer.name  || "";
    $sc("sc-phone").value = app.storeCreditCustomer.phone || "";
    doLookup();
  } else {
    $sc("sc-name").value  = "";
    $sc("sc-phone").value = "";
    resetCustomerSection();
  }
  $sc("sc-name").focus();
}

export function closeStoreCreditModal() {
  $sc("store-credit-modal")?.classList.remove("open");
  if (_trapCleanup) { _trapCleanup(); _trapCleanup = null; }
  const cb = _onCloseCallback;
  _onCloseCallback = null;
  if (cb) { cb(); } else { el.storeCreditBtn?.focus(); }
}

/**
 * Open the Store Credit modal pre-loaded with a known customer object.
 * Pass the full customer (with balance & entries already computed) to skip
 * the network lookup that openStoreCreditModal() normally performs.
 */
export function openStoreCreditForCustomer({ id, name, phone, email = "", notes = "", balance = 0, entries = [] }, { onClose = null } = {}) {
  _currentCustomer = { id, name, phone, email, notes, balance, entries };
  app.storeCreditCustomer = { id, name, phone };
  _onCloseCallback = onClose;
  openStoreCreditModal();
}

/**
 * Bust the in-memory caches held by this module so the next openStoreCreditModal()
 * call re-fetches fresh data.  Call this after editing or creating a customer
 * in the Manage Customers tool.
 */
export function invalidateStoreCreditCaches() {
  _customersCache   = null;
  _ledgerCache      = null;
}

export function renderCreditCustomerPill() {
  const line      = $sc("sc-customer-line");
  const nameEl    = $sc("sc-pill-name");
  const balanceEl = $sc("sc-pill-balance");
  if (!line) return;
  const customer = app.storeCreditCustomer;
  const credit   = parseFloat(el.creditInput?.value) || 0;
  if (customer && credit > 0) {
    const label = customer.name || customer.phone || "";
    if (nameEl) nameEl.textContent = label;
    if (balanceEl && _currentCustomer) {
      const remaining = Math.max(0, _currentCustomer.balance - credit);
      balanceEl.textContent = `Remaining Balance: ${fmt(remaining)}`;
    }
    line.style.display = "";
  } else {
    line.style.display = "none";
  }
}

/* ── Data loading ────────────────────────────────────────────────────── */

async function _loadLedgerForTypeahead() {
  if (_ledgerCache || _ledgerLoading) return;
  _ledgerLoading = true;
  try   { _ledgerCache = await readCreditLedger(); }
  catch { /* not signed in — typeahead uses customer list only */ }
  finally { _ledgerLoading = false; }
}

async function _loadCustomersForTypeahead() {
  if (_customersCache || _customersLoading) return;
  _customersLoading = true;
  try   { _customersCache = await readCustomers(); }
  catch { /* not signed in */ }
  finally { _customersLoading = false; }
}

/** Combined unique customer list: Customers sheet first, ledger as fallback. Disabled customers excluded. */
function _getAllCustomers() {
  if (_customersCache?.customers?.length) return _customersCache.customers.filter(c => !c.disabled);
  // Derive from ledger as fallback
  if (!_ledgerCache) return [];
  const seen = new Map();
  for (const e of _ledgerCache) {
    const name  = e.name.trim();
    const phone = e.phone.trim();
    if (!name && !phone) continue;
    const key = `${name.toLowerCase()}|${phone.replace(/\D/g, "")}`;
    if (!seen.has(key)) seen.set(key, { id: e.customerId || "", name, phone, email: "", notes: "" });
  }
  return [...seen.values()];
}

/* ── Typeahead helpers ───────────────────────────────────────────────── */

function _getNameMatches(q) {
  const qLow = q.toLowerCase();
  return _getAllCustomers()
    .filter(c => c.name.toLowerCase().includes(qLow))
    .sort((a, b) => {
      const aP = a.name.toLowerCase().startsWith(qLow);
      const bP = b.name.toLowerCase().startsWith(qLow);
      return aP === bP ? a.name.localeCompare(b.name) : (aP ? -1 : 1);
    })
    .slice(0, 8);
}

function _getPhoneMatches(q) {
  const qD = q.replace(/\D/g, "");
  if (!qD) return [];
  return _getAllCustomers()
    .filter(c => c.phone.replace(/\D/g, "").includes(qD))
    .sort((a, b) => {
      const aP = a.phone.replace(/\D/g, "").startsWith(qD);
      const bP = b.phone.replace(/\D/g, "").startsWith(qD);
      return aP === bP ? a.phone.localeCompare(b.phone) : (aP ? -1 : 1);
    })
    .slice(0, 8);
}

function _renderCustomerItem(c, i, primary) {
  const primVal = primary === "name" ? c.name  : c.phone;
  const secVal  = primary === "name" ? c.phone : c.name;
  return `<li class="set-typeahead-item" data-idx="${i}" data-name="${esc(c.name)}" data-phone="${esc(c.phone)}" role="option">` +
    `<span class="sta-name sc-ta-primary">${esc(primVal)}</span>` +
    (secVal ? `<span class="sta-name sc-ta-muted">${esc(secVal)}</span>` : "") +
  `</li>`;
}

/* ── Lookup ──────────────────────────────────────────────────────────── */

async function doLookup() {
  const name  = ($sc("sc-name")?.value  || "").trim();
  const phone = ($sc("sc-phone")?.value || "").trim();
  if (!name && !phone) { setStatus("Enter a name or phone number to look up.", "warn"); return; }
  setStatus("Looking up…", "");

  try {
    const [ledger, { customers, rowMap }] = await Promise.all([
      readCreditLedger(),
      readCustomers(),
    ]);
    _ledgerCache    = ledger;
    _customersCache = { customers, rowMap };

    // Find matching customer profile by name or phone
    const normName  = name.toLowerCase();
    const normPhone = phone.replace(/\D/g, "");
    const profile   = customers.find(c => {
      const nMatch = normName  && c.name.toLowerCase()  === normName;
      const pMatch = normPhone && c.phone.replace(/\D/g, "") === normPhone;
      return nMatch || pMatch;
    });

    if (!profile || profile.disabled) {
      setStatus("No customer found — use New Customer to create a profile first.", "warn");
      return;
    }

    const { balance, entries }   = computeCustomerBalance(ledger, profile.name, profile.phone, profile.id);
    _currentCustomer             = {
      id:      profile.id,
      name:    profile.name,
      phone:   profile.phone,
      email:   profile.email  || "",
      notes:   profile.notes  || "",
      balance,
      entries,
    };
    app.storeCreditCustomer = {
      id:    _currentCustomer.id,
      name:  _currentCustomer.name,
      phone: _currentCustomer.phone,
    };
    renderCustomerView(_currentCustomer);
    renderCreditCustomerPill();
    setStatus("", "");
  } catch (err) {
    setStatus(`Error: ${err.message}`, "err");
  }
}

/* ── Customer view ───────────────────────────────────────────────────── */

function renderCustomerView(c) {
  const section = $sc("sc-customer-section");
  if (!section) return;
  section.style.display = "";
  closeCustomerForm(false); // ensure form is hidden

  $sc("sc-cv-name").textContent  = c.name  || "(no name)";
  $sc("sc-cv-phone").textContent = c.phone ? `· ${c.phone}` : "";
  $sc("sc-cv-email").textContent = c.email ? `· ${c.email}` : "";
  $sc("sc-cv-notes").textContent = c.notes || "";
  $sc("sc-cv-id").textContent    = c.id    ? `ID: ${c.id}` : "(no profile — click Edit to create one)";

  const bal = c.balance;
  $sc("sc-balance-amount").textContent = fmt(Math.max(0, bal));
  $sc("sc-balance-amount").className   = "sc-balance-amount" + (bal > 0 ? " sc-balance--positive" : "");

  // Pre-fill apply amount: min(balance, remaining subtotal)
  const subtotal   = parseFloat(el.totalSubtotal?.dataset.raw) || 0;
  const prevCredit = parseFloat(el.creditInput?.value)         || 0;
  const remaining  = Math.max(0, subtotal - prevCredit);
  const preApply   = bal > 0 ? +Math.min(bal, remaining).toFixed(2) : 0;
  $sc("sc-apply-amount").value = preApply > 0 ? preApply.toFixed(2) : "0.00";

  renderActivity([...c.entries].reverse().slice(0, 15));
}

function renderActivity(entries) {
  const tbody = $sc("sc-activity-body");
  if (!tbody) return;
  if (!entries.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="sc-no-activity">No activity yet</td></tr>`;
    return;
  }
  tbody.innerHTML = entries.map(e => {
    const isNeg = e.type === "Adjust" && e.amount < 0;
    return `<tr>
      <td class="sc-date-cell">${esc(e.date)}</td>
      <td class="${e.type === "Issue" ? "sc-type-issue" : e.type === "Redeem" ? "sc-type-redeem" : "sc-type-adjust"}">${esc(e.type)}</td>
      <td class="sc-amount-cell${isNeg ? " sc-amount-neg" : ""}">${isNeg ? "-" : ""}${fmt(Math.abs(e.amount))}</td>
      <td class="sc-saleid-cell">${esc(e.saleId || "—")}</td>
      <td class="sc-note-cell">${esc(e.note || "—")}</td>
    </tr>`;
  }).join("");
}

/* ── Customer profile form (create / edit) ───────────────────────────── */

function openCustomerForm(customer) {
  // Record whether this is a create or an edit — independent of _currentCustomer
  _formTarget = customer ?? null; // null = new customer, object = editing existing

  // Show form, hide credit actions
  $sc("sc-credit-actions").style.display = "none";
  $sc("sc-customer-form").style.display  = "";

  const isNew = !_formTarget?.id;
  $sc("sc-form-title").textContent = isNew ? "New Customer" : "Edit Profile";

  // Pre-fill with existing values or lookup field values
  $sc("sc-form-name").value  = customer?.name  || $sc("sc-name")?.value  || "";
  $sc("sc-form-phone").value = customer?.phone || $sc("sc-phone")?.value || "";
  $sc("sc-form-email").value = customer?.email || "";
  $sc("sc-form-notes").value = customer?.notes || "";

  // Show customer section even when creating a brand-new profile
  $sc("sc-customer-section").style.display = "";
  $sc("sc-form-name").focus();
}

function closeCustomerForm(restoreFocus = true) {
  _formTarget = null;
  $sc("sc-customer-form").style.display  = "none";
  $sc("sc-credit-actions").style.display = "";
  if (restoreFocus) $sc("sc-edit-btn")?.focus();
}

async function saveCustomerForm() {
  const name  = ($sc("sc-form-name")?.value  || "").trim();
  const phone = ($sc("sc-form-phone")?.value || "").trim();
  const email = ($sc("sc-form-email")?.value || "").trim();
  const notes = ($sc("sc-form-notes")?.value || "").trim();

  if (!name && !phone) { setStatus("Enter at least a name or phone number.", "warn"); return; }

  const btn = $sc("sc-form-save-btn");
  btn.disabled = true;
  setStatus("Saving…", "");

  try {
    // Use _formTarget (set in openCustomerForm) to decide create vs update.
    // Never rely on _currentCustomer here — it may still hold a previous customer
    // from an earlier lookup when the user clicked "New Customer".
    const isExisting = !!_formTarget?.id;

    if (isExisting) {
      // Update existing row
      const rowIndex = _customersCache?.rowMap?.get(_formTarget.id);
      if (!rowIndex) throw new Error("Row index not found — please re-open the modal.");
      await updateCustomerInSheet(_formTarget.id, { name, phone, email, notes }, rowIndex);
      // Update in-memory cache
      if (_customersCache) {
        const idx = _customersCache.customers.findIndex(c => c.id === _formTarget.id);
        if (idx >= 0) Object.assign(_customersCache.customers[idx], { name, phone, email, notes });
      }
      // Keep _currentCustomer in sync with the edited profile
      if (_currentCustomer?.id === _formTarget.id) {
        Object.assign(_currentCustomer, { name, phone, email, notes });
      }
    } else {
      // Create new customer — start with a clean balance; do not inherit the
      // previous customer's balance or ledger entries.
      const id = generateCustomerId();
      await appendCustomer({ id, name, phone, email, notes });
      _customersCache  = null; // invalidate so next open re-reads
      _currentCustomer = { id, name, phone, email, notes, balance: 0, entries: [] };
    }

    // Update lookup fields and customer association
    _formTarget                   = null;
    $sc("sc-name").value          = name;
    $sc("sc-phone").value         = phone;
    app.storeCreditCustomer       = { id: _currentCustomer.id, name, phone };

    showToast(`Customer "${name || phone}" saved.`, { variant: "success", durationMs: 2500 });
    setStatus("", "");
    renderCustomerView(_currentCustomer);
    renderCreditCustomerPill();
  } catch (err) {
    setStatus(`Failed: ${err.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

/* ── Credit actions ──────────────────────────────────────────────────── */

async function applyCredit() {
  if (!_currentCustomer) { setStatus("Look up a customer first.", "warn"); return; }
  const amount = parseFloat($sc("sc-apply-amount")?.value || "");
  if (isNaN(amount) || amount <= 0) { setStatus("Enter a valid amount.", "warn"); return; }
  const avail = Math.max(0, _currentCustomer.balance);
  if (amount > avail + 0.001) {
    setStatus(`Amount exceeds available balance of ${fmt(avail)}.`, "warn");
    return;
  }
  el.creditInput.value    = amount.toFixed(2);
  app.storeCreditCustomer = { id: _currentCustomer.id, name: _currentCustomer.name, phone: _currentCustomer.phone };
  updateTotals();
  renderCreditCustomerPill();
  setStatus(`Applied ${fmt(amount)} for ${_currentCustomer.name || _currentCustomer.phone}.`, "ok");
  setTimeout(closeStoreCreditModal, 800);
}

async function issueCredit() {
  if (!_currentCustomer && !($sc("sc-name")?.value || $sc("sc-phone")?.value)) {
    setStatus("Look up a customer first.", "warn"); return;
  }
  const amount = parseFloat($sc("sc-issue-amount")?.value || "");
  if (isNaN(amount) || amount <= 0) { setStatus("Enter a valid amount to issue.", "warn"); return; }
  const note = ($sc("sc-issue-note")?.value || "").trim();

  const btn = $sc("sc-issue-btn");
  btn.disabled = true;
  setStatus("Issuing credit…", "");
  try {
    await appendCreditEntry({
      customerId: _currentCustomer?.id || "",
      type:   "Issue",
      amount,
      note,
    });
    showToast(`Issued ${fmt(amount)} to ${_currentCustomer?.name || "customer"}.`, { variant: "success", durationMs: 3000 });
    $sc("sc-issue-amount").value = "";
    $sc("sc-issue-note").value   = "";
    setStatus("", "");
    await _refreshBalance();
  } catch (err) {
    setStatus(`Failed: ${err.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

async function adjustBalance(sign) {
  if (!_currentCustomer) { setStatus("Look up a customer first.", "warn"); return; }
  const rawAmt = parseFloat($sc("sc-adjust-amount")?.value || "");
  if (isNaN(rawAmt) || rawAmt <= 0) { setStatus("Enter a valid adjustment amount.", "warn"); return; }
  const note = ($sc("sc-adjust-note")?.value || "").trim();
  if (!note) { setStatus("Enter a reason for the adjustment.", "warn"); $sc("sc-adjust-note")?.focus(); return; }
  const amount = +(rawAmt * sign).toFixed(2);  // signed

  const btn = sign > 0 ? $sc("sc-adjust-add-btn") : $sc("sc-adjust-sub-btn");
  btn.disabled = true;
  setStatus("Adjusting…", "");
  try {
    await appendCreditEntry({
      customerId: _currentCustomer.id || "",
      type:   "Adjust",
      amount,
      note,
    });
    showToast(
      `Balance ${sign > 0 ? "increased" : "decreased"} by ${fmt(rawAmt)} for ${_currentCustomer.name || "customer"}.`,
      { variant: "success", durationMs: 3000 }
    );
    $sc("sc-adjust-amount").value = "";
    $sc("sc-adjust-note").value   = "";
    setStatus("", "");
    await _refreshBalance();
  } catch (err) {
    setStatus(`Failed: ${err.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

/** Re-read ledger and recompute balance for the current customer. */
async function _refreshBalance() {
  if (!_currentCustomer) return;
  try {
    const ledger = await readCreditLedger();
    _ledgerCache = ledger;
    const { balance, entries } = computeCustomerBalance(
      ledger,
      _currentCustomer.name,
      _currentCustomer.phone,
      _currentCustomer.id,
    );
    Object.assign(_currentCustomer, { balance, entries });
    renderCustomerView(_currentCustomer);
    renderCreditCustomerPill();
  } catch { /* ignore refresh errors */ }
}

/* ── Clear ───────────────────────────────────────────────────────────── */

function clearCustomer() {
  app.storeCreditCustomer = null;
  _currentCustomer        = null;
  el.creditInput.value    = "0.00";
  updateTotals();
  renderCreditCustomerPill();
  $sc("sc-name").value  = "";
  $sc("sc-phone").value = "";
  resetCustomerSection();
}

/* ── Helpers ─────────────────────────────────────────────────────────── */

function setStatus(msg, type) {
  const el = $sc("sc-status");
  if (!el) return;
  el.textContent = msg;
  el.className   = `sc-status${type ? ` sc-status--${type}` : ""}`;
}

function resetCustomerSection() {
  $sc("sc-customer-section").style.display = "none";
  setStatus("", "");
}
