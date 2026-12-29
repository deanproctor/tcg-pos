/**
 * toolHelp.js — Contextual "?" help triggers and shared accessible popover
 * explaining what each POS tool does and how to use it.
 */
import { el, esc, iconSvg } from "./posState.js";

export const TOOL_HELP_CONTENT = {
  "checkout-cart": {
    title: "Checkout Cart, Buy Mode & Card Search",
    shortcut: "/",
    summary:
      "Search your live TCGplayer inventory and catalog to sell cards or buy cards into stock (Alt+B), apply store credit and tax, and update live TCGplayer quantities.",
    howTo: [
      "Switch between Sell Mode and Buy Mode (Alt+B) in the top Register bar; each mode remembers its own In Stock Only filter.",
      "Pick a game tab (All, MTG, PKM, ONE, RFT) or press Alt+0–Alt+4 to filter searches.",
      "Type a Card Name (/ to focus), Set Code, or Card #, then press Enter or pick an autocomplete match.",
      "Click any result to add it to the active Cart or Buy List; adjust quantity, condition, printing, or override a unit price/offer inline.",
      "Use Hold Cart / Hold Buy to park a transaction while helping another customer.",
      "Click Complete Sale & Deduct Inventory (or Complete Buy in Buy Mode) with Ctrl+Enter to update live stock and log to Google Sheets.",
    ],
    tip: "In-stock matches show a green left border and pull your listed price automatically; Buy Mode calculates Cash and Store Credit offers from Market Price using your rates in Settings.",
  },
  "price-check": {
    title: "Quick Price Check",
    shortcut: "Alt+P",
    summary:
      "Inspect live Market Price, your Listed Price, stock on hand, and unshipped online order reservations across every condition and printing without changing the active cart.",
    howTo: [
      "Filter by game tab if needed, then enter a Card Name, Card #, or Set Code and click Check Price.",
      "Select any card on the left (green highlight indicates in-stock printings) to view its full condition & printing price matrix.",
      "Click + Cart (or + Buy in Buy Mode) on any row to add that exact printing/condition, or Edit to adjust inventory.",
    ],
    tip: "When TCGplayer lacks a direct Market Price for lower conditions, an estimated price is shown monotonically from Near Mint.",
  },
  "scanner": {
    title: "Webcam Scanner",
    shortcut: "Alt+S",
    summary:
      "Capture card frames from a connected USB webcam in batches and automatically match and add recognized cards to the active Sell Cart or Buy List.",
    howTo: [
      "Choose the Scan Game (MTG, PKM, or ONE) at the top of the scanner sidebar.",
      "Check the target pill (→ Sell Cart or → Buy List) so you know where identified cards will go.",
      "Click Enable Camera and align each card inside the frame brackets.",
      "Press Space or click Capture Frame to queue up to 20 card images.",
      "Click Identify Cards to process the batch (or Cancel during lookup); flagged items show a Verify badge.",
    ],
    tip: "Clicking a Verify badge opens a quick search modal pre-filled with the card details so you can pick the exact printing.",
  },
  "orders": {
    title: "Unshipped Online Orders (Conflict Guard)",
    shortcut: "Alt+O",
    summary:
      "Syncs Ready-to-Ship TCGplayer online orders so counter staff are warned before selling stock already committed to an online buyer, and provides a printable pull sheet.",
    howTo: [
      "Click Refresh Live Orders to fetch the latest unshipped Seller Portal orders.",
      "Use By Order → Color → Card (default) to group per buyer, or switch to Color → Card, Price ↓ → Color, or Set → Card for a flat shelf-sorted pull sheet with an Order # column.",
      "Filter items by card name, set, order #, or buyer using the search box.",
      "Click Print to generate a pull sheet that matches your active sort order.",
    ],
    tip: "Click any conflict badge on search results, cart rows, or Price Check rows to open Online Orders pre-filtered to that order.",
  },
  "reprice": {
    title: "Inventory Repricing",
    shortcut: "Alt+R",
    summary:
      "Evaluates live TCGplayer inventory using Standard Level 4 fees, ROI-on-buy-cost floors (velocity-tiered from your Repricing settings), your actual Google Sheets <$5 free-shipping cart average, and targeted live checks on #1 SKUs to recover up to 2nd lowest − $0.01.",
    howTo: [
      "Review the active rule chips at the top or click Edit Rules to adjust buy cost %, ROI floors, velocity cutoffs, live #1 checks, and guardrails in Settings.",
      "Click Run Reprice Preview to fetch live inventory, 30-day transaction velocity, your Online Sales <$5 cart average, and live competing listings for #1 SKUs.",
      "Use the search box or quick-filter buttons (All, Raises ↑, Drops ↓, Spikes / Buyouts) and uncheck any row you want to skip before applying.",
      "Click Apply Price Changes to Live to upload via the 4-step Pricing Hub pipeline, or Download Repriced CSV.",
    ],
    tip: "Sales Velocity Analysis exports a 30-day market-wide sales CSV for your in-stock SKUs without modifying any live prices.",
  },
  "displays": {
    title: "Card Displays",
    shortcut: "Alt+D",
    summary:
      "Builds ranked showcase and binder lists of your in-stock cards per game, with Magic color, color-identity, card-type, and set breakdowns plus EDHREC staple ranking.",
    howTo: [
      "Select a product line tab at the top; for Magic, pick a Section by mode (Card Color, Color Identity, Card Type, Set, or No Sections) and filter with the section pills.",
      "Sort by Listed Price ↓, Market Price ↓, or Popularity (EDHREC) ↓ (Magic only), and refine with min-price presets ($5+ to $50+), custom Min $, type: searches, EDHREC Staples, and Exclude sealed.",
      "Click + Cart / + Buy, Quick Price Check ($), or Edit inventory on any row to act on that printing directly.",
      "Click Print List for a formatted sheet (top 30 per section) or Export CSV for the full list.",
    ],
    tip: "Click any card name in the display table to open its matching condition and printing listing on TCGplayer.",
  },
  "customers": {
    title: "Customers",
    shortcut: "Alt+U",
    summary:
      "Master-detail workspace for customer profiles and store credit ledgers stored in Google Sheets.",
    howTo: [
      "Search by name, phone, email, or ID in the left list and click any customer to view their full profile and balance.",
      "Click Apply to Active Sale (or Select for Active Buy) to link that customer directly to the Register.",
      "Edit profile details, issue store credit, or expand Manager Balance Adjustment right inside the detail pane.",
      "Click + New Customer to create a profile and immediately select it.",
    ],
    tip: "Balances are computed from the live Store Credit ledger. Click Refresh to pull updates after checkout or Buy Mode trades.",
  },
  "store-credit": {
    title: "Customer Picker & Store Credit",
    shortcut: "",
    summary:
      "Quickly select a customer during checkout to apply store credit in Sell Mode, or to assign a customer for Store Credit payout in Buy Mode.",
    howTo: [
      "Type a name, phone number, email, or ID to live-filter the customer list and click a row to select them.",
      "In Sell Mode, verify or adjust the credit amount (pre-filled up to the cart subtotal) and click Apply Credit.",
      "In Buy Mode, click Use Customer for Buy (or double-click a customer row).",
      "Need to edit a profile or issue/adjust credit manually? Click Open Full Customer Profile →.",
    ],
    tip: "Use + New Customer inside the picker to register a walk-in without leaving checkout.",
  },
  "history": {
    title: "Transaction History",
    shortcut: "Alt+H",
    summary:
      "Searches, filters, and sorts your unified Google Sheets log across In-Store Sales, synced Online Sales, and Card Buys.",
    howTo: [
      "Search by card name, set name/code, card #, SKU, condition, or transaction ID, and filter by channel or date range.",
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
      "Configures theme, register defaults, Buy Mode payout rates, Seller Key & inventory sync, repricing rules, fallback foil multipliers, Google Sheets tabs & retry queue, and Shopify sync.",
    howTo: [
      "Choose a category on the left (General, Inventory, Repricing, Foil Multipliers, Google Sheets, or Shopify); changes save automatically.",
      "In General, set your theme, tax rate, and default Buy Mode cash / store credit percentages.",
      "In Inventory, confirm your TCGplayer seller key, reload live inventory, or run Sync Missing Images.",
      "In Google Sheets, map all 6 sheet tabs, test the connection, retry queued offline records, or run Sync Online Sales & Summary / Backfill 2 Years.",
    ],
    tip: "Use the Edit Rules button inside Inventory Repricing to jump straight to the Repricing settings tab.",
  },
  "prune": {
    title: "Prune Inventory",
    shortcut: "Alt+N",
    summary:
      "Scans your in-stock inventory for SKUs whose TCG Market Price falls below a chosen threshold and zeroes out selected quantities in one operation.",
    howTo: [
      "Choose a game, set a Market Price ceiling (25¢ / 50¢ / $1 / $2 presets or custom input), or filter by card name/set.",
      "Sort by Market Price or Color, and uncheck any SKUs you want to keep.",
      "Click Download CSV or Print Pull Sheet before making changes if you want a record.",
      "Click Remove SKUs from inventory and confirm in the dialog to zero out selected quantities on TCGplayer.",
    ],
    tip: "SKUs reserved in unshipped online orders are automatically excluded so you never prune a sold card.",
  },
  "batch-remove": {
    title: "Remove Scan Batch",
    shortcut: "Alt+M",
    summary:
      "Loads a scan batch from TCGplayer Scan & Identify, matches its cards against your live inventory, and deducts or zeroes out selected quantities in one step.",
    howTo: [
      "Pick a scan batch from the dropdown (or click Refresh to reload batches from TCGplayer Scan & Identify).",
      "Choose Deduct Scanned Qty to subtract only the scanned copies, or Zero Out Full Stock to remove all copies of each matched SKU.",
      "Review the In Stock and Not in Inventory tabs, uncheck any SKUs to keep, and optionally download a CSV backup.",
      "Click Remove copies from inventory and confirm. Optionally check Delete scan batch afterward to remove the batch once Move to Live succeeds.",
    ],
    tip: "SKUs reserved in unshipped online orders are unchecked by default so you don't accidentally remove stock committed to a buyer.",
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

  let left = anchorRc.left;
  let top  = anchorRc.bottom + 8;
  if (top + popRc.height > vh - margin) {
    const aboveTop = anchorRc.top - popRc.height - 8;
    if (aboveTop >= margin) top = aboveTop;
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

  document.addEventListener("scroll", e => {
    if (!isToolHelpOpen()) return;
    if (e.target && popEl.contains(e.target)) return;
    if (!_activeBtn || !_activeBtn.isConnected || _activeBtn.getClientRects().length === 0) {
      closeToolHelp();
      return;
    }
    const rc = _activeBtn.getBoundingClientRect();
    if (rc.bottom < 0 || rc.top > window.innerHeight || rc.right < 0 || rc.left > window.innerWidth) {
      closeToolHelp();
    } else {
      positionToolHelp(_activeBtn, popEl);
    }
  }, true);
}
