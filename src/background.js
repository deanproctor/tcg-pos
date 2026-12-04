// background.js — service worker
// Opens the POS in a new tab when the toolbar icon is clicked.

chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('public/pos.html');
  const existing = await chrome.tabs.query({ url });
  if (existing.length) {
    chrome.tabs.update(existing[0].id, { active: true });
    chrome.windows.update(existing[0].windowId, { focused: true });
  } else {
    chrome.tabs.create({ url });
  }
});
