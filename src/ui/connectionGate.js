/**
 * connectionGate.js — silent steady-state connectivity monitor & blocking
 * resolution modal for TCGplayer Seller Portal and Google Sheets.
 *
 * Steady state (both connected): zero UI clutter.
 * Disconnected state: blocks POS usage until resolved, with step-by-step
 * instructions and one-click recovery buttons.
 */
import { getProductLines } from "../api/qlApi.js";
import { getAuthToken, refreshAuthToken, testSheetConnection, SETTINGS_TAB } from "./sheetsIntegration.js";
import { app, el, hooks, trapFocus, showToast } from "./posState.js";

let _gateTrapCleanup   = null;
let _tcgpPollTimer     = null;
let _gateReady         = false;
let _sheetsBypassed    = false;
let _sheetsBadgeLabel  = "Authorization Required";

function stopTcgpPoll() {
  if (_tcgpPollTimer) {
    clearInterval(_tcgpPollTimer);
    _tcgpPollTimer = null;
  }
}

function updateGateUI() {
  if (!el.connectionGateModal) return;

  // In automated CDP test mode, Google OAuth is not available; only gate on TCGplayer session.
  const tcgpOk        = Boolean(app.sessionOk);
  const sheetsOk      = Boolean(app.sheetsOk || window.__POS_TEST_MODE);
  const sheetsBlocked = !sheetsOk && !_sheetsBypassed;
  const needsGate     = _gateReady && (!tcgpOk || sheetsBlocked);

  // Update TCGplayer card
  el.gateTcgpCard?.classList.toggle("gate-card--ok",  tcgpOk);
  el.gateTcgpCard?.classList.toggle("gate-card--err", !tcgpOk);
  if (el.gateTcgpBadge) {
    el.gateTcgpBadge.textContent = tcgpOk ? "✓ Connected" : "Sign-in Required";
    el.gateTcgpBadge.className   = `gate-status-badge ${tcgpOk ? "gate-status-badge--ok" : "gate-status-badge--err"}`;
  }
  if (el.gateTcgpBody) el.gateTcgpBody.style.display = tcgpOk ? "none" : "";
  if (tcgpOk) stopTcgpPoll();

  // Update Google Sheets card
  el.gateSheetsCard?.classList.toggle("gate-card--ok",  sheetsOk);
  el.gateSheetsCard?.classList.toggle("gate-card--err", !sheetsOk);
  if (el.gateSheetsBadge) {
    el.gateSheetsBadge.textContent = sheetsOk ? "✓ Connected" : _sheetsBadgeLabel;
    el.gateSheetsBadge.className   = `gate-status-badge ${sheetsOk ? "gate-status-badge--ok" : "gate-status-badge--err"}`;
  }
  if (el.gateSheetsBody) el.gateSheetsBody.style.display = sheetsOk ? "none" : "";
  if (el.gateContinueOfflineBtn) {
    el.gateContinueOfflineBtn.style.display = (!sheetsOk && tcgpOk) ? "" : "none";
  }

  const isOpen = el.connectionGateModal.classList.contains("open");
  if (needsGate && !isOpen) {
    el.connectionGateModal.classList.add("open");
    _gateTrapCleanup = trapFocus(el.connectionGateModal);
  } else if (!needsGate && isOpen) {
    el.connectionGateModal.classList.remove("open");
    if (_gateTrapCleanup) { _gateTrapCleanup(); _gateTrapCleanup = null; }
  }
  hooks.refreshSheetsQueueUI?.();
}

export async function checkSession() {
  try {
    const lines = await getProductLines();
    if (Array.isArray(lines) && lines.length) {
      const wasDisconnected = !app.sessionOk;
      app.sessionOk = true;
      if (el.gateTcgpMsg) {
        el.gateTcgpMsg.textContent = "";
        el.gateTcgpMsg.className   = "gate-msg";
      }
      updateGateUI();
      if (wasDisconnected && _gateReady) {
        hooks.loadInventory({ manual: false, silent: app.inventory.size > 0 });
        if (!window.__POS_TEST_MODE) {
          hooks.startInventoryPolling?.();
          hooks.refreshUnshippedOrders?.({ forceFull: false });
          hooks.startOrdersPolling?.();
        }
      }
      return true;
    }
    throw new Error("empty");
  } catch {
    app.sessionOk = false;
    updateGateUI();
    return false;
  }
}

export async function checkSheetsConnection() {
  if (window.__POS_TEST_MODE) {
    app.sheetsOk = true;
    updateGateUI();
    return true;
  }
  const sheetId = String(app.settingsCfg.posSheetId || "").trim();
  if (!sheetId) {
    app.sheetsOk = false;
    _sheetsBadgeLabel = "Setup Required";
    if (el.gateSheetsMsg) {
      el.gateSheetsMsg.textContent = "Enter your Google Spreadsheet ID in Settings → Google Sheets.";
      el.gateSheetsMsg.className   = "gate-msg gate-msg--err";
    }
    updateGateUI();
    return false;
  }
  try {
    const token = await getAuthToken(false);
    const info  = await testSheetConnection(
      sheetId,
      app.settingsCfg.posSheetTab,
      token
    );
    const allTabs = info.tabs || [];
    const visibleTabs = info.visibleTabs || allTabs;
    const hasSettingsTab = allTabs.includes(SETTINGS_TAB);
    if (hasSettingsTab && hooks.onSheetsConnected) {
      await hooks.onSheetsConnected({ sheetId, token, tabs: allTabs, visibleTabs, allowSeed: false });
    }
    const targetTab = app.settingsCfg.posSheetTab || "In-Store Sales";
    const tabFound = allTabs.includes(targetTab);
    hooks.onSheetsTabsLoaded?.(sheetId, visibleTabs);
    if (!tabFound) {
      app.sheetsOk = false;
      _sheetsBadgeLabel = "Tab Missing";
      if (el.gateSheetsMsg) {
        el.gateSheetsMsg.textContent = `Tab "${targetTab}" not found — check Settings.`;
        el.gateSheetsMsg.className   = "gate-msg gate-msg--err";
      }
      updateGateUI();
      return false;
    }
    _sheetsBypassed = false;
    markSheetsConnected();
    if (!hasSettingsTab && hooks.onSheetsConnected) {
      hooks.onSheetsConnected({ sheetId, token, tabs: allTabs, visibleTabs, allowSeed: true }).catch(() => {});
    }
    return true;
  } catch (err) {
    app.sheetsOk = false;
    if (err.status === 403) {
      _sheetsBadgeLabel = "Access Denied";
      if (el.gateSheetsMsg) el.gateSheetsMsg.textContent = "Access denied — sign in with a Google account that has Editor access to this spreadsheet.";
    } else if (err.status === 404) {
      _sheetsBadgeLabel = "Not Found";
      if (el.gateSheetsMsg) el.gateSheetsMsg.textContent = "Spreadsheet not found — verify Spreadsheet ID in Settings.";
    } else if (err.status === 401 || err.noAuth) {
      _sheetsBadgeLabel = "Authorization Required";
      if (el.gateSheetsMsg) el.gateSheetsMsg.textContent = "Google session expired — click Authorize Google Sheets.";
    } else {
      _sheetsBadgeLabel = "Connection Error";
      if (el.gateSheetsMsg) el.gateSheetsMsg.textContent = err.message || "Could not connect to Google Sheets.";
    }
    if (el.gateSheetsMsg) el.gateSheetsMsg.className = "gate-msg gate-msg--err";
    updateGateUI();
    return false;
  }
}

export function markSessionExpired() {
  app.sessionOk = false;
  _gateReady    = true;
  if (el.gateTcgpMsg) {
    el.gateTcgpMsg.textContent = "Your Seller Portal session expired.";
    el.gateTcgpMsg.className   = "gate-msg gate-msg--err";
  }
  updateGateUI();
}

export function markSheetsDisconnected(reason = "") {
  if (window.__POS_TEST_MODE) return;
  app.sheetsOk = false;
  _gateReady   = true;
  if (el.gateSheetsMsg && reason) {
    el.gateSheetsMsg.textContent = reason;
    el.gateSheetsMsg.className   = "gate-msg gate-msg--err";
  }
  updateGateUI();
}

export function markSheetsConnected() {
  app.sheetsOk = true;
  _sheetsBypassed = false;
  _sheetsBadgeLabel = "✓ Connected";
  if (el.gateSheetsMsg) {
    el.gateSheetsMsg.textContent = "";
    el.gateSheetsMsg.className   = "gate-msg";
  }
  updateGateUI();
  try {
    chrome.runtime?.sendMessage?.({ type: "FLUSH_SHEETS_QUEUE" })?.then?.(() => {
      hooks.refreshSheetsQueueUI?.();
    })?.catch?.(() => {});
  } catch { /* ignore */ }
}

export function enableConnectionGate() {
  _gateReady = true;
  updateGateUI();
}

export function initConnectionGate() {
  hooks.markSessionExpired     = markSessionExpired;
  hooks.markSheetsDisconnected = markSheetsDisconnected;
  hooks.markSheetsConnected    = markSheetsConnected;
  hooks.checkSheetsConnection  = checkSheetsConnection;
  hooks.pauseGateFocusTrap     = () => {
    if (_gateTrapCleanup) { _gateTrapCleanup(); _gateTrapCleanup = null; }
  };
  hooks.resumeGateFocusTrap    = () => {
    if (el.connectionGateModal?.classList.contains("open") && !_gateTrapCleanup) {
      _gateTrapCleanup = trapFocus(el.connectionGateModal);
    }
  };

  window.addEventListener("focus", () => {
    if (_gateReady && !app.sessionOk && el.connectionGateModal?.classList.contains("open")) {
      checkSession();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && _gateReady && !app.sessionOk && el.connectionGateModal?.classList.contains("open")) {
      checkSession();
    }
  });

  el.gateContinueOfflineBtn?.addEventListener("click", () => {
    _sheetsBypassed = true;
    updateGateUI();
    showToast("Continuing with Google Sheets offline — sales, buys, and credit entries will queue locally.", {
      variant:    "warn",
      durationMs: 5000,
    });
  });

  el.gateOpenTcgpBtn?.addEventListener("click", () => {
    chrome.tabs.create({ url: "https://store.tcgplayer.com/admin" });
    if (el.gateTcgpMsg) {
      el.gateTcgpMsg.textContent = "Waiting for sign-in…";
      el.gateTcgpMsg.className   = "gate-msg";
    }
    if (_tcgpPollTimer) return;
    let attempts = 0;
    _tcgpPollTimer = setInterval(async () => {
      attempts++;
      const ok = await checkSession();
      if (ok) {
        stopTcgpPoll();
        hooks.loadInventory();
      } else if (attempts >= 36) {
        stopTcgpPoll();
        if (el.gateTcgpMsg) {
          el.gateTcgpMsg.textContent = "Auto-check paused — click Check Again after signing in.";
          el.gateTcgpMsg.className   = "gate-msg";
        }
      }
    }, 5000);
  });

  el.gateRecheckTcgpBtn?.addEventListener("click", async () => {
    el.gateRecheckTcgpBtn.disabled = true;
    if (el.gateTcgpMsg) {
      el.gateTcgpMsg.textContent = "Checking…";
      el.gateTcgpMsg.className   = "gate-msg";
    }
    const ok = await checkSession();
    el.gateRecheckTcgpBtn.disabled = false;
    if (ok) {
      hooks.loadInventory();
    } else if (el.gateTcgpMsg) {
      el.gateTcgpMsg.textContent = "Still signed out — sign in on store.tcgplayer.com/admin first.";
      el.gateTcgpMsg.className   = "gate-msg gate-msg--err";
    }
  });

  el.gateAuthSheetsBtn?.addEventListener("click", async () => {
    el.gateAuthSheetsBtn.disabled = true;
    if (el.gateSheetsMsg) {
      el.gateSheetsMsg.textContent = "Authorizing…";
      el.gateSheetsMsg.className   = "gate-msg";
    }
    try {
      await refreshAuthToken();
      await checkSheetsConnection();
    } catch (err) {
      if (el.gateSheetsMsg) {
        el.gateSheetsMsg.textContent = `Authorization failed: ${err.message}`;
        el.gateSheetsMsg.className   = "gate-msg gate-msg--err";
      }
    } finally {
      el.gateAuthSheetsBtn.disabled = false;
    }
  });

  el.gateOpenSettingsBtn?.addEventListener("click", () => {
    if (hooks.openSettingsTab) hooks.openSettingsTab("sheets");
    else el.settingsBtn?.click();
  });
}
