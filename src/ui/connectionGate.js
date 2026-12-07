/**
 * connectionGate.js — silent steady-state connectivity monitor & blocking
 * resolution modal for TCGplayer Seller Portal and Google Sheets.
 *
 * Steady state (both connected): zero UI clutter.
 * Disconnected state: blocks POS usage until resolved, with step-by-step
 * instructions and one-click recovery buttons.
 */
import { getProductLines } from "../api/qlApi.js";
import { getAuthToken, refreshAuthToken, testSheetConnection } from "./sheetsIntegration.js";
import { app, el, hooks, trapFocus } from "./posState.js";

let _gateTrapCleanup = null;
let _tcgpPollTimer   = null;
let _gateReady       = false;

function stopTcgpPoll() {
  if (_tcgpPollTimer) {
    clearInterval(_tcgpPollTimer);
    _tcgpPollTimer = null;
  }
}

function updateGateUI() {
  if (!el.connectionGateModal) return;

  // In automated CDP test mode, Google OAuth is not available; only gate on TCGplayer session.
  const tcgpOk   = Boolean(app.sessionOk);
  const sheetsOk = Boolean(app.sheetsOk || window.__POS_TEST_MODE);
  const needsGate = _gateReady && (!tcgpOk || !sheetsOk);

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
    el.gateSheetsBadge.textContent = sheetsOk ? "✓ Connected" : "Authorization Required";
    el.gateSheetsBadge.className   = `gate-status-badge ${sheetsOk ? "gate-status-badge--ok" : "gate-status-badge--err"}`;
  }
  if (el.gateSheetsBody) el.gateSheetsBody.style.display = sheetsOk ? "none" : "";

  const isOpen = el.connectionGateModal.classList.contains("open");
  if (needsGate && !isOpen) {
    el.connectionGateModal.classList.add("open");
    _gateTrapCleanup = trapFocus(el.connectionGateModal);
  } else if (!needsGate && isOpen) {
    el.connectionGateModal.classList.remove("open");
    if (_gateTrapCleanup) { _gateTrapCleanup(); _gateTrapCleanup = null; }
  }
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
      if (wasDisconnected && app.inventory.size === 0 && _gateReady) {
        hooks.loadInventory();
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
  try {
    const token = await getAuthToken(false);
    const info  = await testSheetConnection(
      app.settingsCfg.posSheetId,
      app.settingsCfg.posSheetTab,
      token
    );
    hooks.onSheetsTabsLoaded?.(app.settingsCfg.posSheetId, info.visibleTabs || info.tabs || []);
    if (!info.tabFound) {
      app.sheetsOk = false;
      if (el.gateSheetsMsg) {
        el.gateSheetsMsg.textContent = `Tab "${app.settingsCfg.posSheetTab}" not found — check Settings.`;
        el.gateSheetsMsg.className   = "gate-msg gate-msg--err";
      }
      updateGateUI();
      return false;
    }
    app.sheetsOk = true;
    if (el.gateSheetsMsg) {
      el.gateSheetsMsg.textContent = "";
      el.gateSheetsMsg.className   = "gate-msg";
    }
    updateGateUI();
    return true;
  } catch (err) {
    app.sheetsOk = false;
    if (el.gateSheetsMsg) {
      el.gateSheetsMsg.textContent = err.status === 404
        ? "Spreadsheet not found — verify Spreadsheet ID in Settings."
        : err.status === 401
          ? "Google session expired — click Authorize Google Sheets."
          : "";
      el.gateSheetsMsg.className = err.status ? "gate-msg gate-msg--err" : "gate-msg";
    }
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
  if (el.gateSheetsMsg) {
    el.gateSheetsMsg.textContent = "";
    el.gateSheetsMsg.className   = "gate-msg";
  }
  updateGateUI();
  try {
    chrome.runtime?.sendMessage?.({ type: "FLUSH_SHEETS_QUEUE" })?.catch?.(() => {});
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
