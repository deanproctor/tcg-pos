# Magickal POS

**Magickal POS** is a full-screen point-of-sale terminal for TCGplayer sellers, packaged as a Chrome extension. It opens in its own browser tab and uses your existing TCGplayer Seller Portal login — no TCGplayer API keys or separate POS account required.

Use it at the counter to sell singles and sealed product, buy cards from customers for cash or store credit, check prices across every condition, scan cards with a USB webcam, guard against selling stock reserved for online orders, and manage repricing, display cases, and bulk pruning directly against your live TCGplayer inventory.

---

## Installation & Setup

### Requirements

- **Google Chrome** (or a Chromium-based browser, version 120+)
- An active **TCGplayer Seller Portal** account (`store.tcgplayer.com`)
- *(Optional)* A **Google account** and spreadsheet for sales history, customers, store credit, and analytics
- *(Optional)* A **USB webcam** for batch card scanning
- *(Optional)* A **Shopify** store if you want online orders synced to Shopify

### Install the extension

1. **Get the extension files** — either download and unzip the latest release package from GitHub Releases, or clone/download this repository.
2. Open `chrome://extensions/` in Chrome.
3. Turn on **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the folder containing `manifest.json`.
5. Click the puzzle-piece Extensions icon in Chrome's toolbar and **pin Magickal POS** so it is one click away.

*(After updating files locally, return to `chrome://extensions/` and click the **Reload** icon on Magickal POS.)*

### First launch

1. Log in to [TCGplayer Seller Portal](https://store.tcgplayer.com) in any Chrome tab.
2. Click the **Magickal POS** toolbar icon.
3. The terminal opens in a dedicated tab, verifies your Seller Portal session, and downloads your live inventory snapshot. If your session ever expires, a reconnect prompt appears without losing your active cart.

### Recommended Settings (`Alt+,`)

Open **Settings** from the bottom-left navigation rail. Changes save automatically across six tabs:

- **General** — Choose **Light** or **Dark** theme, set your in-store **tax rate**, default game/condition/printing filters, and **Buy Mode** Cash / Store Credit payout percentages.
- **Inventory** — Confirm your TCGplayer **Seller Key**, reload live inventory manually, or run **Sync Missing Images** to fill in card artwork.
- **Repricing** — Configure buy cost %, target ROI floors, velocity cutoffs, live `#1` competitor checks, and max-drop guardrails used by **Inventory Repricing**.
- **Foil Multipliers** — Adjust fallback pricing multipliers when TCGplayer doesn't have direct pricing for a printing.
- **Google Sheets** — Enter your Spreadsheet ID, click **Refresh Tabs** to map your 6 tabs (**In-Store Sales**, **Online Sales**, **Summary**, **Card Buys**, **Store Credit**, and **Customers**), test the connection, retry queued offline records, or run **Sync Online Sales & Summary** / **Backfill 2 Years**.
- **Shopify** *(optional)* — Connect a Shopify app to push synced TCGplayer online orders into Shopify.

---

## Features

### Register: Sell Mode & Buy Mode (`Alt+B`)
- **Unified Smart Search (`/`)** — Search your live in-stock inventory and the full TCGplayer catalog with card name, set code, or collector number. Toggle **In Stock Only** (`Alt+I`) independently for Sell and Buy modes, and type compact shorthand queries right in the main box (see [Daily Usage](#daily-usage)).
- **Compact Cart & Buy List** — Two-line rows with short condition labels (`NM`, `LP`, `MP`, `HP`, `DMG`, `Sealed`), clickable inline quantities, quick condition/printing selectors, inline unit price/offer overrides, and Undo toasts when removing items.
- **Hold & Resume** — Park up to multiple in-progress Sell carts or Buy lists while helping the next customer, then resume them with one click.
- **Live Checkout Deduction** — Completing a sale automatically deducts matched in-stock SKUs from your live TCGplayer inventory through Pricing Hub, shows an Audit CSV if needed, and logs the sale to Google Sheets.
- **Customer Buy Mode** — Automatically calculates Cash and Store Credit offers from Market Price using your rates in Settings, adds purchased SKUs directly to live TCGplayer inventory, and can issue Store Credit straight to a customer's ledger.

### Counter & Inventory Tools
- **Quick Price Check (`Alt+P`)** — Look up live Market Price, your Listed Price, stock on hand, and online-order reservation badges across every condition and printing without affecting the active cart. Add directly to Cart/Buy or jump to Edit Inventory from any row.
- **Edit Inventory** — Adjust stock quantities (`−`/`+` or **Set to 0**) and listed prices, or move one or more copies to a different condition/printing with a live **From → To** preview before saving to TCGplayer.
- **Webcam Scanner (`Alt+S`)** — Slide-in camera sidebar with its own **Scan Game** selector (`MTG`, `PKM`, `ONE`). Queue up to 20 card frames with `Space`, identify the batch, and verify any low-confidence matches before checkout.
- **Unshipped Online Orders & Conflict Guard (`Alt+O`)** — Tracks Ready-to-Ship TCGplayer orders with a badge count on the left nav rail, warns staff before selling a card reserved for an online buyer, and generates printable pull sheets. Also adds a lightweight **Order Notes** button directly inside Seller Portal's Orders page (`sellerportal.tcgplayer.com/orders*`).
- **Customers & Store Credit (`Alt+U`)** — Searchable customer directory backed by Google Sheets with calculated Store Credit balances, quick checkout/buy linking, profile editing, credit issuance, and manager balance adjustments.
- **Transaction History (`Alt+H`)** — Search, filter, and sort **In-Store Sales**, synced **Online Sales**, and **Card Buys** in one place. Expand any row for card-level details (deletion is restricted to in-store rows).

### Inventory Hub
- **Inventory Repricing (`Alt+R`)** — Evaluates live inventory using TCGplayer Standard Level 4 fees, velocity-tiered ROI floors, your actual Google Sheets `<$5` free-shipping cart average, and live `#1` checks. Preview raises, drops, and buyouts, uncheck exceptions, export CSVs (including **Sales Velocity Analysis**), and apply changes live.
- **Card Displays (`Alt+D`)** — Generates showcase and binder lists ranked by listed price, market price, or EDHREC popularity (Magic), grouped by Color, Color Identity, Card Type, or Set, with price presets (`$5+` to `$50+`), **Print List**, and **Export CSV**.
- **Prune Inventory (`Alt+N`)** — Finds in-stock SKUs below a Market Price threshold (`25¢`, `50¢`, `$1`, `$2`, or custom), automatically excludes SKUs reserved in unshipped orders, and zeroes out selected quantities on TCGplayer.

### Automatic Background Sync
- **Always fresh** — Online orders and live inventory refresh automatically while Magickal POS is open (including background tabs), catch up when you return to the tab, reconnect automatically after signing back in to Seller Portal, and sync periodically via Chrome background alarms (updating the toolbar badge with unshipped order count).
- **Offline safety net** — If Google Sheets is temporarily unreachable during a sale, buy, or credit update, records are saved to a local retry queue and automatically retried later.

---

## Daily Usage

### Selling cards
1. Stay in **Sell** mode (default) and optionally pick a game tab (`All`, `MTG`, `PKM`, `ONE`, `RFT` — or `Alt+0`–`Alt+4`).
2. Press `/` to focus **Card Name** and search. With **In Stock Only** enabled (`Alt+I`), results filter live as you type and only hit your local inventory snapshot.
   - **Smart Search examples:**
     - `LTR 46` or `46 LTR` — set code + collector number
     - `bolt mh3` — card name + set code
     - `sol ring cmm foil lp` — name + set + printing + condition
     - `OP05-112` — collector number with set prefix
3. Click a matching card to add it to the cart. Click its **qty** to type a number directly, click its **price** to override the unit price, or click **Look Up** to link a customer and apply Store Credit.
4. Click **Complete Sale & Deduct Inventory** (or press `Ctrl+Enter`), review the confirmation dialog (including any online-order conflict warnings), and confirm.

### Buying cards from a customer
1. Press `Alt+B` (or click **Buy** in the top-left Register bar).
2. Search and click cards to add them to the **Customer Buy List**.
3. Choose **Cash** or **Store Credit** payout. *(Store Credit requires selecting a customer first.)*
4. Adjust quantities, conditions, printings, or override Cash/Credit offers if needed.
5. Click **Complete Buy** (`Ctrl+Enter`) to upload the new stock to TCGplayer at Market Price and log the buy (and any Store Credit issued) to Google Sheets.

### Using the Webcam Scanner (`Alt+S`)
1. Open the scanner sidebar (`Alt+S`) and select the **Scan Game** (`MTG`, `PKM`, or `ONE`).
2. Confirm the target pill shows `→ Sell Cart` or `→ Buy List`.
3. Click **Enable Camera**, frame each card inside the guide brackets, and press `Space` (or click **Capture Frame**) to queue up to 20 cards.
4. Click **Identify Cards**. Uncertain matches show a **Verify** badge so you can pick the exact printing.

### Pulling online orders (`Alt+O`)
- Open **Orders** (`Alt+O`) to see unshipped Seller Portal orders.
- Switch sort modes between **By Order → Color → Card** (default), **Color → Card**, **Price ↓ → Color**, or **Set → Card** (flat shelf-picking order).
- Click **Print** for a formatted pull sheet, or click **Refresh Live Orders** to force a full refresh.
- Clicking any orange conflict badge on a search result, cart row, or Price Check row opens **Orders** pre-filtered to that order.

### Built-in help
Every workspace and modal includes a **`?`** help icon in its header that explains what the tool does, step-by-step usage, and keyboard shortcuts.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `/` | Focus Card Name search |
| `?` | Open / close Keyboard Shortcuts panel |
| `Alt+O` | Open Online Orders workspace |
| `Alt+U` | Open Customers workspace |
| `Alt+H` | Open Transaction History workspace |
| `Alt+R` / `Alt+D` / `Alt+N` | Open Inventory Hub — Reprice / Displays / Prune |
| `Alt+,` | Open Settings workspace |
| `Esc` | Close open modal, hide search tray, or return to Register |
| `Alt+0` – `Alt+4` | Switch game tab (`All`, `MTG`, `PKM`, `ONE`, `RFT`) |
| `Alt+B` | Toggle Sell / Buy Mode |
| `Alt+P` | Open Quick Price Check |
| `Alt+S` | Toggle Webcam Scanner sidebar |
| `Space` | Capture webcam frame (when scanner is open) |
| `Alt+I` | Toggle **In Stock Only** filter |
| `Alt+K` | Focus Store Credit input (Sell) / Pick customer (Buy) |
| `Ctrl+Enter` | Complete Sale / Complete Buy |
| `Alt+Backspace` | Clear active Cart / Buy List |
| `↑` `↓` `←` `→` | Navigate search results and autocomplete |
| Click Price | Override a cart or buy row's unit price / offer |
| Double-click Divider | Reset cart sidebar width |

---

## Supported Games

In addition to **All Products** unified search, these games have built-in configurations (and Magickal POS adapts dynamically to your live inventory CSV for any other games you list):

| Game | Code | Set Code Search | Webcam Scanning |
|---|---|---|---|
| Magic: The Gathering | `MTG` | Yes | Yes |
| Pokémon | `PKM` | Yes | Yes |
| One Piece Card Game | `ONE` | Yes | Yes |
| Riftbound (League of Legends TCG) | `RFT` | Yes | Not yet supported |

---

## Good to Know & Privacy

- **Live TCGplayer updates are immediate** — Checkout deductions, Buy Mode additions, Edit Inventory changes, Repricing uploads, and Prune deletions apply straight to your live TCGplayer inventory and cannot be undone inside the extension. Use the generated **Audit CSV** if you need to adjust anything manually.
- **No external backend server** — All requests go directly from Chrome to TCGplayer, Google Sheets, Scryfall, EDHREC, and (optionally) Shopify. Preferences, caches, and offline retry queues are stored locally in your browser. See [PRIVACY.md](PRIVACY.md) for details.
- **Active sessions required** — Live inventory, pricing, orders, and scanning require internet access and an active Seller Portal login.
- **Undocumented TCGplayer endpoints** — Magickal POS relies on TCGplayer Seller Portal and Marketplace web endpoints, which could change without notice.

---

## For Developers

Requires Node.js 18+ for linting, unit tests, and packaging, and Python 3.9+ for the live browser (CDP) test suite.

```bash
npm install           # install ESLint dev dependencies
npm run lint          # lint src/**/*.js and scripts/**/*.js
npm run test:unit     # run Node ESM unit tests (tests/unit/)
npm test              # run live Chrome CDP suite (see tests/README.md)
npm run pack:cws      # build Chrome Web Store zip in dist/
```

See [tests/README.md](tests/README.md) for Chrome CDP setup instructions.
