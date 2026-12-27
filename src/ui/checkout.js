/**
 * checkout.js — confirmation dialog, inventory deduction pipeline,
 * Google Sheets sale logging, audit CSV preview/copy, and cart clearing.
 */
import { runDeductionPipeline } from "../api/pricingApi.js";
import { deleteScanBatch } from "../api/qlApi.js";
import { appendSaleToSheets, appendCreditEntryWithRetry } from "./sheetsIntegration.js";
import {
  app, state, el, hooks, markSessionExpired,
  pushModal, popModal, focusManualSearch, showToast, fmt, esc,
} from "./posState.js";
import { resolvePrice, computeCartTotals, applyOptimisticInventoryDeduction } from "./pricing.js";
import { renderCart, updateTotals } from "./cart.js";
import { getCartOrderConflicts } from "./orderConflicts.js";

let _saleRecordedForModal = false;
let _checkoutSucceeded    = false;
let _checkoutFailed       = false;
let _pendingSaleRecord    = null;
let _postCheckoutInvTimer = null;
let _autoCloseTimer       = null;

function cancelAutoCloseTimer() {
  if (_autoCloseTimer) {
    clearTimeout(_autoCloseTimer);
    _autoCloseTimer = null;
  }
}

export function showConfirmModal(
  bodyHtml,
  { title = "Confirm Sale", proceedLabel = "Complete Sale", danger = false, focusCancel = false } = {}
) {
  return new Promise(resolve => {
    document.getElementById("confirm-modal-body").innerHTML    = bodyHtml;
    document.getElementById("confirm-modal-title").textContent = title;
    const backdrop         = el.confirmModal;
    const proceedBtn       = el.confirmProceedBtn;
    const cancelBtn        = el.confirmCancelBtn;
    const previouslyFocused = document.activeElement;
    proceedBtn.textContent = proceedLabel;
    proceedBtn.className   = danger ? "btn-danger-solid" : "btn-primary";
    backdrop.classList.add("open");
    pushModal(backdrop, { onClose: () => cleanup(false), triggerEl: previouslyFocused });
    (focusCancel ? cancelBtn : proceedBtn)?.focus();

    function cleanup(result) {
      if (!backdrop.classList.contains("open")) return;
      backdrop.classList.remove("open");
      popModal(backdrop);
      proceedBtn.removeEventListener("click", onProceed);
      cancelBtn.removeEventListener("click", onCancel);
      backdrop.removeEventListener("click", onBackdrop);
      resolve(result);
    }
    const onProceed  = () => cleanup(true);
    const onCancel   = () => cleanup(false);
    const onBackdrop = e  => { if (e.target === backdrop) cleanup(false); };

    proceedBtn.addEventListener("click", onProceed);
    cancelBtn.addEventListener("click", onCancel);
    backdrop.addEventListener("click", onBackdrop);
  });
}

function setStep(stepEl, mode, label) {
  stepEl.classList.remove("running", "done", "error");
  if (mode) stepEl.classList.add(mode);
  stepEl.querySelector(".step-status").textContent = label;
}

export function buildSaleRecordFromResolved(
  resolvedRows,
  { credit = 0, tax = 0, grand = 0, customerId = "" } = {},
  { now = Date.now() } = {}
) {
  const items = (resolvedRows || []).map(({ row, p }) => ({
    name:      row.name,
    set:       row.set,
    setName:   row.setName   || "",
    num:       row.num       || "",
    foilType:  row.foilType  || "Normal",
    condition: row.condition || "Near Mint",
    qty:       row.qty,
    unitPrice: p.unitPrice,
    sku:       p.sku,
  }));
  return {
    id:         String(now),
    ts:         new Date(now).toISOString(),
    credit:     +Number(credit || 0).toFixed(2),
    tax:        +Number(tax || 0).toFixed(2),
    total:      +Number(grand || 0).toFixed(2),
    customerId: customerId || "",
    itemCount:  items.reduce((s, i) => s + i.qty, 0),
    items,
  };
}

export function recordSaleAndClearCart(prebuiltRecord = null) {
  if (!prebuiltRecord && !state.cart.length) return;
  const now    = Date.now();
  const record = prebuiltRecord
    ? { ...prebuiltRecord, id: String(now), ts: new Date(now).toISOString() }
    : buildSaleRecordFromResolved(
        state.cart.map(row => ({ row, p: resolvePrice(row) })),
        { ...computeCartTotals(), customerId: app.storeCreditCustomer?.id || "" },
        { now }
      );
  _pendingSaleRecord = null;

  if (!window.__POS_TEST_MODE) {
    appendSaleToSheets(record).then(result => {
      if (result?.noAuth || result?.needsReauth) {
        showToast("Google Sheets needs re-authorization (sale queued for retry).", {
          variant:    "warn",
          durationMs: 6500,
        });
        hooks.markSheetsDisconnected("Google Sheets authorization expired — re-authorize to record sales.");
      } else if (result?.queued) {
        showToast("Sale queued for automatic Google Sheets retry.", {
          variant:    "warn",
          durationMs: 4500,
        });
      }
    }).catch(err => console.warn("[POS] Sheets write error:", err));

    // Write a "Redeem" ledger entry if a named customer had credit applied.
    if (app.storeCreditCustomer && record.credit > 0) {
      const { id = "" } = app.storeCreditCustomer;
      appendCreditEntryWithRetry({
        customerId: id,
        type:   "Redeem",
        amount: record.credit,
        saleId: String(record.id),
        note:   "",
      }).then(res => {
        if (res?.ok) {
          hooks.invalidateCustomersCaches?.();
        } else if (res?.queued) {
          showToast("Store credit redemption queued for automatic Google Sheets retry.", {
            variant:    "warn",
            durationMs: 5500,
          });
          if (res.noAuth || res.needsReauth) {
            hooks.markSheetsDisconnected?.("Google Sheets authorization expired — re-authorize to record credit redemptions.");
          }
        }
      }).catch(err => console.warn("[POS] Credit ledger write failed:", err));
    }
  }

  // Clear customer association whether or not we're in test mode.
  app.storeCreditCustomer = null;

  state.cart = [];
  app.priceCache.clear();
  chrome.storage.session.remove("posCart").catch(() => {});
  el.creditInput.value = "0.00";
  _saleRecordedForModal = true;
  renderCart();
  hooks.renderCreditCustomerPill();
}

function schedulePostCheckoutInventoryRefresh() {
  if (_postCheckoutInvTimer) clearTimeout(_postCheckoutInvTimer);
  _postCheckoutInvTimer = setTimeout(() => {
    _postCheckoutInvTimer = null;
    hooks.loadInventory()?.catch?.(() => {});
  }, 6000);
}

export async function runCheckoutPipeline() {
  if (app.isCheckingOut || !state.cart.length) return;
  if (!app.sessionOk) {
    showToast("Seller Portal session expired — sign in to continue.", { variant: "error", durationMs: 5000 });
    markSessionExpired();
    return;
  }

  app.isCheckingOut = true;

  try {
    const { itemCount, subtotal, credit, tax, grand } = computeCartTotals();
    const resolvedRows = state.cart.map(row => ({ row, p: resolvePrice(row) }));
    const saleSnapshot = buildSaleRecordFromResolved(resolvedRows, { credit, tax, grand, customerId: app.storeCreditCustomer?.id || "" });
    const deductItems = resolvedRows
      .filter(({ p }) => p.deductible)
      .map(({ row, p }) => ({
        sku:         p.sku,
        unitPrice:   p.unitPrice,
        listedPrice: p.listedPrice,
        qty:         row.qty,
        maxStock:    p.stock,
      }));
    const skippedCount = resolvedRows.length - deductItems.length;

    const summaryParts = [`${itemCount} item${itemCount === 1 ? "" : "s"} — ${fmt(grand)}`];
    if (credit > 0 || tax > 0) {
      summaryParts.push(
        `(Subtotal ${fmt(subtotal)}${credit > 0 ? ` − ${fmt(credit)} credit` : ""}${tax > 0 ? ` + ${fmt(tax)} tax` : ""})`
      );
    }
    const confirmMsg = deductItems.length > 0
      ? `Complete sale?\n\n${summaryParts.join("\n")}\n\nThis will deduct ${deductItems.length} SKU${deductItems.length === 1 ? "" : "s"} from your live TCGplayer inventory.`
      : `Complete sale?\n\n${summaryParts.join("\n")}\n\n(No in-stock items are listed in your TCGplayer inventory — no deduction will occur.)`;

    const orderConflicts = getCartOrderConflicts();
    const conflictWarningHtml = orderConflicts.length
      ? `<div class="confirm-conflict-banner">
           <strong>⚠ Unshipped Online Order Conflict</strong>
           <div style="margin-top:4px;font-size:12px">
             ${orderConflicts.map(({ row, pricing, conflict }) => {
               const orders = conflict.orderNumbers.slice(0, 3).map(n => `#${esc(n)}`).join(", ");
               const stockNote = pricing.stock != null ? ` (stock: ${pricing.stock})` : "";
               return `<div>• <strong>${esc(row.name)}</strong> (${esc(row.condition)}): ${conflict.reservedQty} reserved${orders ? ` in ${orders}` : ""}${stockNote}</div>`;
             }).join("")}
           </div>
         </div>`
      : "";

    const unlinkedCredit = credit > 0 && !app.storeCreditCustomer?.id;
    const unlinkedCreditWarningHtml = unlinkedCredit
      ? `<div class="warning-box" style="margin-bottom:10px">
           <strong>⚠ Unlinked Store Credit (${fmt(credit)})</strong>
           <div style="margin-top:3px;font-size:12px">No customer is linked to this sale, so this credit will <strong>not</strong> be deducted from any customer's ledger balance. Cancel and click <strong>Look Up</strong> to link a customer.</div>
         </div>`
      : "";

    const confirmed = await showConfirmModal(
      unlinkedCreditWarningHtml + conflictWarningHtml + confirmMsg.replace(/\n\n/g, "<br><br>").replace(/\n/g, "<br>"),
      { focusCancel: orderConflicts.length > 0 || unlinkedCredit }
    );
    if (!confirmed) return;

    el.checkoutBtn.disabled = true;
    cancelAutoCloseTimer();
    _saleRecordedForModal = false;
    _checkoutSucceeded    = false;
    _checkoutFailed       = false;
    _pendingSaleRecord    = saleSnapshot;
    el.checkoutModal.classList.add("open");
    pushModal(el.checkoutModal, {
      canClose: () => !el.closeCheckoutX.disabled,
      onClose:  () => el.closeCheckoutX.click(),
    });
    el.closeCheckoutX.disabled       = true;
    el.copyCsvBtn.disabled           = true;
    el.finishCheckoutBtn.disabled    = true;
    el.finishCheckoutBtn.textContent = "Finish & Clear Cart";
    el.finishCheckoutBtn.className   = "btn-success";
    el.checkoutError.classList.remove("visible");
    el.pipelineStatus.textContent    = "Processing sale…";
    el.csvPreview.textContent        = "TCGplayer Id,Add to Quantity,TCG Marketplace Price";
    el.csvPreview.style.display      = "none";
    const csvDisc = document.getElementById("csv-disclosure");
    if (csvDisc) {
      csvDisc.querySelector("span").textContent = "▶ Audit CSV";
      csvDisc.setAttribute("aria-expanded", "false");
    }
    el.csvRowCount.textContent = "Preparing…";
    ["step-1", "step-2", "step-3", "step-4"].forEach(id =>
      setStep(document.getElementById(id), "", "Pending"));

    let moveToLiveFailed = false;
    let clamped          = [];
    let deductedRows     = null;

    try {
      if (window.__POS_TEST_MODE) {
        ["step-1", "step-2", "step-3", "step-4"].forEach(id =>
          setStep(document.getElementById(id), "done", "✓ TEST — skipped"));
        el.pipelineStatus.textContent = "TEST MODE — deduction skipped.";
        app.lastCsv = "";
        el.csvPreview.textContent = "(test mode — no CSV generated)";
        el.csvRowCount.textContent = "0 rows";
      } else if (deductItems.length === 0) {
        const skippedMsg = `Skipped (${skippedCount} item${skippedCount === 1 ? "" : "s"} not in stock online)`;
        setStep(el.step1, "done", `✓ ${skippedMsg}`);
        setStep(el.step2, "done", "✓ Skipped");
        setStep(el.step3, "done", "✓ Skipped");
        app.lastCsv = "";
        el.csvPreview.textContent = "(nothing to deduct — no in-stock TCGplayer listings)";
        el.csvRowCount.textContent = "0 rows";
      } else {
        const res = await runDeductionPipeline(deductItems, (step, state_, detail) => {
          const stepEl = el[`step${step}`];
          setStep(stepEl, state_, state_ === "done" ? "✓ Done" : state_ === "error" ? "✗ Error" : "Running…");
          if (step === 1 && state_ === "done" && detail) {
            app.lastCsv = detail.csv;
            el.csvPreview.textContent = detail.csv;
            el.csvRowCount.textContent = `${detail.rows.size} unique SKU row${detail.rows.size === 1 ? "" : "s"}`
              + (skippedCount ? ` (+${skippedCount} skipped)` : "")
              + (detail.clamped.length ? ` · ${detail.clamped.length} clamped to stock` : "");
          }
        });
        moveToLiveFailed = res.moveToLiveFailed;
        clamped          = res.clamped || [];
        deductedRows     = res.rows    || null;
        if (moveToLiveFailed) setStep(el.step3, "done", "⚠ Staged — needs Move to Live");
      }

      setStep(el.step4, "running", "Running…");
      for (const bid of app.pendingBatchIds) {
        // eslint-disable-next-line no-await-in-loop
        try { await deleteScanBatch(bid); } catch { /* already gone */ }
      }
      app.pendingBatchIds = [];
      setStep(el.step4, "done", "✓ Done");

      _checkoutSucceeded = true;
      recordSaleAndClearCart(_pendingSaleRecord);
      if (deductedRows) applyOptimisticInventoryDeduction(deductedRows);
      if (deductItems.length > 0 && !window.__POS_TEST_MODE) {
        schedulePostCheckoutInventoryRefresh();
      }

      const clampNote = clamped.length
        ? ` (${clamped.length} SKU${clamped.length === 1 ? "" : "s"} clamped to available stock)`
        : "";
      el.pipelineStatus.textContent = deductItems.length
        ? (moveToLiveFailed
            ? `Staged successfully${clampNote} — open TCGplayer Pricing Manager and click Move to Live to finish.`
            : `Sale complete & recorded${clampNote}. Live listings updated.`)
        : "Sale complete & recorded. No live listing changes needed.";
      hooks.rerenderSearchTray?.();

      const isCleanSuccess = !window.__POS_TEST_MODE && !moveToLiveFailed && clamped.length === 0;
      if (isCleanSuccess) {
        el.finishCheckoutBtn.textContent = "Done";
        const toastSummary = deductItems.length > 0
          ? `✓ Sale recorded · ${fmt(grand)} · ${deductItems.length} SKU${deductItems.length === 1 ? "" : "s"} deducted`
          : `✓ Sale recorded · ${fmt(grand)}`;
        _autoCloseTimer = setTimeout(() => {
          _autoCloseTimer = null;
          if (!el.checkoutModal.classList.contains("open")) return;
          finishAndClear({ silentToast: true });
          showToast(toastSummary, {
            variant:     "success",
            durationMs:  4200,
            actionLabel: app.lastCsv ? "Copy CSV" : "",
            onAction:    app.lastCsv ? copyCsvToClipboard : null,
          });
          focusManualSearch();
        }, 1400);
      }
    } catch (err) {
      _checkoutSucceeded = false;
      _checkoutFailed    = true;
      _pendingSaleRecord = null;
      for (const stepEl of [el.step1, el.step2, el.step3, el.step4]) {
        if (stepEl.classList.contains("running")) setStep(stepEl, "error", "✗ Error");
      }
      el.checkoutError.textContent = `Error: ${err.message}`;
      el.checkoutError.classList.add("visible");
      el.pipelineStatus.textContent    = "Pipeline failed — cart preserved so you can retry.";
      el.finishCheckoutBtn.textContent = "Close & Keep Cart";
      el.finishCheckoutBtn.className   = "btn-danger";
      if (err.message === "SessionExpired") markSessionExpired();
    }

    el.closeCheckoutX.disabled    = false;
    el.copyCsvBtn.disabled        = !app.lastCsv;
    el.finishCheckoutBtn.disabled = false;
  } finally {
    app.isCheckingOut = false;
    updateTotals();
  }
}

export function finishAndClear({ silentToast = false } = {}) {
  cancelAutoCloseTimer();
  if (_checkoutSucceeded && !_saleRecordedForModal && (state.cart.length || _pendingSaleRecord)) {
    recordSaleAndClearCart(_pendingSaleRecord);
  }
  const wasSuccess = _checkoutSucceeded;
  _saleRecordedForModal = false;
  _checkoutSucceeded    = false;
  _pendingSaleRecord    = null;
  popModal(el.checkoutModal);
  el.checkoutModal.classList.remove("open");

  // Always reset the credit input so the next sale starts clean.
  if (el.creditInput) {
    el.creditInput.value = "0.00";
    el.creditInput.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // If checkout did not succeed, recordSaleAndClearCart was not called, so
  // clear the cart and session-storage entry explicitly here.
  if (!wasSuccess) {
    state.cart = [];
    app.priceCache?.clear();
    chrome.storage.session.remove("posCart").catch(() => {});
    renderCart();
    hooks.rerenderSearchTray?.();
  }

  if (!silentToast) {
    showToast(
      wasSuccess ? "Transaction complete. Cart cleared." : "Cart cleared.",
      { variant: wasSuccess ? "success" : "warn", durationMs: 2800 }
    );
  }
  if (wasSuccess) focusManualSearch();
}

function copyCsvToClipboard() {
  if (!app.lastCsv) return;
  navigator.clipboard.writeText(app.lastCsv).then(() => {
    el.copyCsvBtn.textContent = "Copied!";
    setTimeout(() => { el.copyCsvBtn.textContent = "Copy CSV"; }, 1400);
  }).catch(() => {
    el.pipelineStatus.textContent = "Clipboard blocked — select CSV text above to copy manually.";
  });
}

export function initCheckoutEvents() {
  document.getElementById("csv-disclosure")?.addEventListener("click", () => {
    cancelAutoCloseTimer();
    const pre  = el.csvPreview;
    const disc = document.getElementById("csv-disclosure");
    const open = pre.style.display !== "none";
    pre.style.display = open ? "none" : "";
    disc.querySelector("span").textContent = open ? "▶ Audit CSV" : "▼ Audit CSV";
    disc.setAttribute("aria-expanded", String(!open));
  });

  el.clearCartBtn?.addEventListener("click", async () => {
    if (!state.cart.length) return;
    const total = state.cart.reduce((s, r) => s + r.qty, 0);
    const ok = await showConfirmModal(
      `<span style="white-space:nowrap">Clear all <strong>${total}</strong> item(s) from the cart?</span><br><small style="color:var(--muted)">This cannot be undone.</small>`,
      { title: "Clear Cart", proceedLabel: "Clear Cart", danger: true, focusCancel: true }
    );
    if (!ok) return;
    state.cart = [];
    app.storeCreditCustomer = null;
    if (el.creditInput) el.creditInput.value = "0.00";
    app.priceCache.clear();
    chrome.storage.session.remove("posCart").catch(() => {});
    renderCart();
    hooks.renderCreditCustomerPill?.();
    hooks.rerenderSearchTray?.();
  });

  el.checkoutBtn.addEventListener("click", runCheckoutPipeline);
  el.copyCsvBtn.addEventListener("click", () => {
    cancelAutoCloseTimer();
    copyCsvToClipboard();
  });
  el.finishCheckoutBtn.addEventListener("click", () => {
    if (_checkoutFailed) {
      cancelAutoCloseTimer();
      _checkoutFailed = false;
      popModal(el.checkoutModal);
      el.checkoutModal.classList.remove("open");
      return;
    }
    finishAndClear();
  });
  el.closeCheckoutX.addEventListener("click", () => {
    cancelAutoCloseTimer();
    popModal(el.checkoutModal);
    el.checkoutModal.classList.remove("open");
  });
}
