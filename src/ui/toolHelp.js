/**
 * toolHelp.js — Contextual "?" help triggers and shared accessible popover
 * explaining what each POS tool does and how to use it.
 */
import { el, esc, iconSvg } from "./posState.js";

export const TOOL_HELP_CONTENT = {
  "checkout-cart": {
    title: "Checkout Cart & Card Search",
    shortcut: "/",
    summary:
      "Search your live TCGplayer inventory and catalog, ring up singles or sealed items, apply store credit and tax, and deduct sold quantities directly from TCGplayer.",
    howTo: [
      "Pick a game tab (All, MTG, PKM, ONE, RFT) or press Alt+0–Alt+4 to filter searches.",
      "Type a Card Name (/ to focus), Set Code, or Card #, then press Enter or pick an autocomplete match.",
      "Toggle In Stock Only (Alt+I) to limit results to items on hand, and click any result to add it to the cart (search results stay open until you search again, press Esc, or click Clear).",
      "Adjust quantity, condition, printing, or click a unit price to override it; use Hold Cart to park a customer's cart while serving someone else.",
      "Enter any Store Credit (Alt+K) and click Complete Sale & Deduct Inventory (Ctrl+Enter) to log the sale and update live stock.",
    ],
    tip: "In-stock matches show a green left border and pull your listed price automatically; unlisted cards fall back to live Market Price.",
  },
  "price-check": {
    title: "Quick Price Check",
    shortcut: "Alt+P",
    summary:
      "Inspect live Market Price, your Listed Price, stock on hand, and unshipped online order reservations across every condition and printing without changing the active cart.",
    howTo: [
      "Filter by game tab if needed, then enter a Card Name, Card #, or Set Code and click Check Price.",
      "Select any card on the left (green highlight indicates in-stock printings) to view its full condition & printing price matrix.",
      "Click Add to Cart on any row to ring up that exact printing/condition, or Edit to adjust inventory.",
    ],
    tip: "When TCGplayer lacks a direct Market Price for lower conditions, an estimated price is shown monotonically from Near Mint.",
  },
  "scanner": {
    title: "Webcam Scanner",
    shortcut: "Alt+S",
    summary:
      "Capture card frames from a connected USB webcam in batches and automatically match and add recognized cards to the checkout cart.",
    howTo: [
      "Choose the Scan Game (MTG, PKM, or ONE) at the top of the scanner sidebar.",
      "Click Enable Camera and align each card inside the frame brackets.",
      "Press Space or click Capture Frame to queue up to 20 card images.",
      "Click Identify Cards to process the batch; matched cards are added to the cart, and any flagged items show a Verify badge.",
    ],
    tip: "Clicking a Verify badge opens a quick search modal pre-filled with the card details so you can pick the exact printing.",
  },
  "orders": {
    title: "Unshipped Online Orders (Conflict Guard)",
    shortcut: "Alt+O",
    summary:
      "Syncs Ready-to-Ship TCGplayer online orders so counter staff are warned before selling stock already committed to an online buyer, and provides a pull-sheet checklist.",
    howTo: [
      "Click Refresh Live Orders to fetch the latest unshipped Seller Portal orders.",
      "Sort by Price ↓ → Color (default) to match price-and-color storage, or switch to By Order or Set → Card.",
      "Check off items as you pull them (progress persists for the session) or click Reset Checks to clear checkmarks.",
    ],
    tip: "Conflict badges automatically appear on search results, cart rows, Price Check rows, and the checkout confirmation dialog whenever an item overlaps an unshipped order.",
  },
  "alerts": {
    title: "Price-Spike & Banlist Alerts",
    shortcut: "Alt+A",
    summary:
      "Monitors your in-stock inventory for unusual price spikes, potential buyouts, and recent format-ban events so you can act before the market moves against you.",
    howTo: [
      "Open Alerts (Alt+A) to see the Spikes tab — cards whose current market price has jumped significantly above the baseline captured at last inventory sync.",
      "Filter by game, signal type (Spike, Buyout Risk, Watchlist), or search by card name; click Dismiss on any row to suppress it until the next significant price change.",
      "Switch to the Banlist tab to browse recently banned or restricted cards across formats; click Sync Banlist to refresh from the latest published ban lists.",
      "Add cards to the Watchlist (enter name and optional tag) to track specific items regardless of price movement.",
      "Click Reprice Selected to open the repricing tool pre-loaded with the highlighted spike cards.",
    ],
    tip: "Alert thresholds (minimum market price, spike %, buyout ratio) are configurable under Settings → Alerts.",
  },
  "reprice": {
    title: "Inventory Repricing",
    shortcut: "Alt+R",
    summary:
      "Evaluates live TCGplayer inventory using Standard Level 4 fees, pure ROI-on-buy-cost floors (40% for very high velocity, 20% for all others), your actual Google Sheets <$5 free-shipping cart average, and targeted live checks on #1 SKUs to recover up to 2nd lowest − $0.01.",
    howTo: [
      "Review the active rule chips at the top or click Edit Rules to adjust buy cost, ROI floors, velocity cutoffs, live #1 checks, and guardrails in Settings.",
      "Click Run Reprice Preview to fetch live inventory, 30-day transaction velocity, your Online Sales <$5 cart average, and live competing listings for #1 SKUs.",
      "Filter the diff table by card name, set, #, game, or SKU to inspect individual changes.",
      "Click Apply Price Changes to Live to upload via the 4-step Pricing Hub pipeline, or Download Repriced CSV.",
    ],
    tip: "Sales Velocity Analysis exports a 90-day market-wide sales CSV for your in-stock SKUs without modifying any live prices.",
  },
  "displays": {
    title: "Card Displays",
    shortcut: "Alt+D",
    summary:
      "Builds ranked showcase and binder lists of your in-stock cards ordered most expensive to least expensive per game, with Magic color and color-identity breakdowns.",
    howTo: [
      "Select a product line tab at the top (for Magic, filter by color pill or switch between Card Color and Color Identity).",
      "Use Listed Price ↓ or Market Price ↓ sorting, minimum-price presets ($5+ to $50+) or custom Min $, and Exclude sealed.",
      "Click Sync MTG Colors if any Magic cards need color metadata, or click Edit on any card row to adjust stock or price.",
      "Click Print List for a formatted sheet or Export CSV to save the filtered display list.",
    ],
    tip: "Click any card name in the display table to open its matching condition and printing listing on TCGplayer.",
  },
  "customers": {
    title: "Manage Customers",
    shortcut: "Alt+U",
    summary:
      "Displays all customer profiles stored in your Google Sheets Customers tab, with per-customer store credit balances loaded from the credit ledger.",
    howTo: [
      "Search by name, phone, or email to filter the list in real time.",
      "Click Edit on any row to update a customer's name, phone, email, or internal notes and save back to Google Sheets.",
      "Click Store Credit on any row to open the Store Credit modal pre-loaded with that customer's profile and current balance — no extra lookup needed.",
      "Click New Customer in the footer to add a new profile; the customer is immediately appended to the Customers sheet.",
    ],
    tip: "Balances shown in the table are computed from the full credit ledger loaded when the modal opens. Editing or creating a customer automatically invalidates the Store Credit modal's cache so the next open reflects the latest data.",
  },
  "history": {
    title: "Sales History",
    shortcut: "Alt+H",
    summary:
      "Searches, filters, and sorts your unified Google Sheets sales log across both In-Store Sales and synced Online Sales.",
    howTo: [
      "Type a card name, set, or Order # in the search box and filter by All Channels, In-Store, or Online.",
      "Click column headers (Date, Channel, Txn Total, Items) to sort transactions.",
      "Click any transaction row to expand or collapse its individual line items.",
    ],
    tip: "Deleting a transaction is restricted strictly to In-Store rows; synced Online orders are read-only.",
  },
  "stock-adjust": {
    title: "Edit Inventory",
    shortcut: "",
    summary:
      "Updates on-hand stock quantities and listing prices, or reassigns in-stock copies to another condition or printing directly on TCGplayer.",
    howTo: [
      "Use Update Quantity to adjust Quantity on hand (− / + stepper or Set to 0) and Listed price ($).",
      "Switch to Change Condition / Printing to move one or more copies to a different condition or printing with prefilled target pricing.",
      "Verify the live From → To summary preview and click Save to TCGplayer.",
    ],
    tip: "You can copy the generated Audit CSV after saving for manual bookkeeping if needed.",
  },
  "verify": {
    title: "Verify Flagged Card",
    shortcut: "",
    summary:
      "Resolves low-confidence or unidentified webcam scan items by letting you search TCGplayer and replace the flagged cart row with the exact printing.",
    howTo: [
      "Review or edit the pre-filled Set Code, Card #, Card Name, or Printing fields.",
      "Click Lookup to search matching catalog and inventory entries.",
      "Click the matching card in the results grid to replace the flagged cart row.",
    ],
    tip: "In-stock matches appear highlighted in green so you can verify against live store inventory at a glance.",
  },
  "settings": {
    title: "POS Settings",
    shortcut: "Alt+,",
    summary:
      "Configures theme, register defaults, Seller Key & inventory sync, repricing rules, alert thresholds, fallback foil multipliers, and Google Sheets integration.",
    howTo: [
      "Choose a category on the left (General, Inventory, Repricing, Alerts, Foil Multipliers, or Google Sheets); changes save automatically.",
      "In Inventory, confirm your TCGplayer seller key, reload live inventory, or run Sync Missing Images.",
      "In Google Sheets, select your In-Store Sales, Online Sales, and Summary tabs, test the connection, or run Sync Online Sales & Summary / Backfill 2 Years.",
    ],
    tip: "Use the Edit Rules or Alert Rules buttons inside Repricing and Alerts to jump straight to those settings tabs.",
  },
  "prune": {
    title: "Prune Inventory",
    shortcut: "Alt+N",
    summary:
      "Scans your in-stock inventory for SKUs whose TCG Market Price falls below a chosen threshold and zeroes out their quantities in one operation.",
    howTo: [
      "Choose a game from the Game dropdown or leave as All Games to scan everything.",
      "Set a Market Price ceiling using the input field or the ¢25 / ¢50 / $1 / $2 quick-preset buttons.",
      "Optionally check Include cards with no market price data to also catch SKUs with no TCGplayer pricing.",
      "Review the filtered list sorted cheapest-first; click Download CSV to save a record before making changes.",
      "Click Remove from inventory — the button asks for a second confirmation click — to zero out all matched quantities via the standard TCGplayer pipeline.",
    ],
    tip: "Download the CSV first if you want a record of what was removed — inventory removals cannot be undone from this tool.",
  },
};

let _activeBtn = null;

function getPopoverEl() {
  return el.toolHelpPopover || document.getElementById("tool-help-popover");
}

export function isToolHelpOpen() {
  const popEl = getPopoverEl();
  return Boolean(popEl && !popEl.hidden && popEl.classList.contains("open"));
}

export function closeToolHelp({ restoreFocus = false, onlyIfAnchoredIn = null } = {}) {
  const popEl   = getPopoverEl();
  const prevBtn = _activeBtn;

  if (onlyIfAnchoredIn && (!prevBtn || !onlyIfAnchoredIn.contains(prevBtn))) {
    return;
  }

  if (popEl) {
    popEl.classList.remove("open");
    popEl.hidden = true;
  }
  if (prevBtn) {
    prevBtn.setAttribute("aria-expanded", "false");
    prevBtn.classList.remove("active");
  }
  _activeBtn = null;

  if (restoreFocus && prevBtn && prevBtn.isConnected && prevBtn.getClientRects().length > 0) {
    prevBtn.focus({ preventScroll: true });
  }
}

export function positionToolHelp(anchorEl, popEl) {
  if (!anchorEl || !popEl) return;
  const margin   = 12;
  const vw       = window.innerWidth;
  const vh       = window.innerHeight;
  const anchorRc = anchorEl.getBoundingClientRect();
  const popRc    = popEl.getBoundingClientRect();
  const menuEl   = anchorEl.closest("#tools-menu-popover");

  let left;
  let top;

  if (menuEl) {
    const menuRc  = menuEl.getBoundingClientRect();
    const leftPos = menuRc.left - popRc.width - 10;
    if (leftPos >= margin) {
      left = leftPos;
      top  = anchorRc.top - 8;
    } else {
      left = anchorRc.right - popRc.width;
      top  = anchorRc.bottom + 8;
      if (top + popRc.height > vh - margin) {
        top = anchorRc.top - popRc.height - 8;
      }
    }
  } else {
    left = anchorRc.left;
    top  = anchorRc.bottom + 8;
    if (top + popRc.height > vh - margin) {
      const aboveTop = anchorRc.top - popRc.height - 8;
      if (aboveTop >= margin) top = aboveTop;
    }
  }

  left = Math.max(margin, Math.min(left, vw - popRc.width - margin));
  top  = Math.max(margin, Math.min(top, vh - popRc.height - margin));

  popEl.style.left = `${Math.round(left)}px`;
  popEl.style.top  = `${Math.round(top)}px`;
}

export function openToolHelp(toolId, anchorEl) {
  const entry = TOOL_HELP_CONTENT[toolId];
  const popEl = getPopoverEl();
  if (!entry || !popEl || !anchorEl) return;

  if (_activeBtn && _activeBtn !== anchorEl) {
    _activeBtn.setAttribute("aria-expanded", "false");
    _activeBtn.classList.remove("active");
  }

  const shortcutHtml = entry.shortcut
    ? `<kbd class="help-kbd">${esc(entry.shortcut)}</kbd>`
    : "";
  const stepsHtml = entry.howTo.map(step => `<li>${esc(step)}</li>`).join("");
  const tipHtml = entry.tip
    ? `<div class="tool-help-tip"><strong>Tip:</strong> ${esc(entry.tip)}</div>`
    : "";

  popEl.innerHTML = `
    <div class="tool-help-header">
      <div class="tool-help-header-main">
        ${iconSvg("help", "ui-icon")}
        <strong id="tool-help-title">${esc(entry.title)}</strong>
        ${shortcutHtml}
      </div>
      <button type="button" id="tool-help-close-btn" class="tool-help-close" aria-label="Close help">×</button>
    </div>
    <div class="tool-help-body">
      <div class="tool-help-section">
        <div class="tool-help-section-label">What it does</div>
        <p class="tool-help-summary">${esc(entry.summary)}</p>
      </div>
      <div class="tool-help-section">
        <div class="tool-help-section-label">How to use</div>
        <ol class="tool-help-steps">${stepsHtml}</ol>
      </div>
      ${tipHtml}
    </div>`;

  popEl.hidden = false;
  popEl.classList.add("open");
  positionToolHelp(anchorEl, popEl);

  _activeBtn = anchorEl;
  anchorEl.setAttribute("aria-expanded", "true");
  anchorEl.classList.add("active");

  document.getElementById("tool-help-close-btn")?.focus({ preventScroll: true });
}

export function initToolHelp() {
  const popEl = getPopoverEl();
  if (!popEl) return;

  document.addEventListener("click", e => {
    const helpBtn = e.target.closest(".tool-help-btn");
    if (helpBtn) {
      e.preventDefault();
      e.stopPropagation();
      if (helpBtn === _activeBtn && isToolHelpOpen()) {
        closeToolHelp();
      } else {
        openToolHelp(helpBtn.dataset.toolHelp, helpBtn);
      }
      return;
    }

    if (e.target.closest("#tool-help-close-btn")) {
      e.stopPropagation();
      closeToolHelp({ restoreFocus: true });
      return;
    }

    if (isToolHelpOpen() && !e.target.closest("#tool-help-popover")) {
      closeToolHelp();
    }
  });

  window.addEventListener("resize", () => {
    if (!isToolHelpOpen()) return;
    if (!_activeBtn || _activeBtn.getClientRects().length === 0) {
      closeToolHelp();
    } else {
      positionToolHelp(_activeBtn, popEl);
    }
  });
}
