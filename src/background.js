// background.js — service worker
// Opens the POS in a new tab when the toolbar icon is clicked.

// ── Seller key auto-detection ─────────────────────────────────────────────────
// TCGplayer sets a `LastSeller` cookie containing the seller key (e.g. "f25b4f42")
// whenever the user views or filters to a specific seller's store.  The POS page
// cannot read first-party tcgplayer.com cookies directly, but the background
// service worker can via the chrome.cookies API (requires "cookies" permission).
// The POS page requests this once at startup via chrome.runtime.sendMessage.

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg.type !== "GET_TCGP_SELLER_KEY") return false;
  chrome.cookies.get({ url: "https://store.tcgplayer.com", name: "LastSeller" })
    .then(cookie => respond({ sellerKey: cookie?.value || "" }))
    .catch(() => respond({ sellerKey: "" }));
  return true; // keep message channel open for async response
});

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
