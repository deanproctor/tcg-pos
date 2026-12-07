# Magickal POS

A full-screen point-of-sale terminal for TCGplayer sellers, delivered as a Chrome MV3 extension. It reuses the browser's live Seller Portal session — no TCGplayer API keys or separate login required.

**Core capabilities**

- **Manual card search & typeahead (`/`)** — searches your live TCGplayer inventory by card name, collector number, and set code, merged with paginated Marketplace catalog results and instant local inventory typeahead (plus Scryfall artwork fallback and pin/sort tray controls).
- **Quick Price Check (`Alt+P`)** — inspects live Market Price, Listed Price, and Stock across every condition and printing without modifying the cart, featuring inventory typeahead, green in-stock highlighting, paginated catalog printings, unshipped order reservation badges, and monotonic nearest-condition market estimation.
- **Automated velocity-tiered repricing (`Alt+R`)** — downloads your live Pricing CSV, enriches items with market sales velocity (`infinite-api` with `latestsales` fallback and a 7-day cache) and `_InventoryAge` stock-aging snapshots, computes rule-based target prices (velocity tiers, `<$0.50` flat 85% market pricing, and aged bulk markdowns), exports repriced or sales-velocity CSVs, and applies updates through a 4-step Pricing Hub upload pipeline.
- **Price-Spike & Banlist Alerts (`Alt+A`)** — monitors in-stock inventory for underpriced listings vs. Market, buyout risks (`Low > Market`), and baseline price jumps, plus Scryfall MTG banlist/restricted tracking and custom multi-game watchlists with one-click bulk repricing and CSV export.
- **Card Displays (`Alt+D`)** — generates ranked display lists of in-stock cards sorted highest-to-lowest price per product line (with Magic: The Gathering color / color-identity sections, minimum price presets, print-ready sheets, and CSV export).
- **Slide-in webcam scanner (`Alt+S`)** — animated collapsible sidebar with an independent **Scan Game** selector (MTG / PKM / ONE); captures card frames and sends batches to Roca Vision via **Identify Cards**, with a verification modal (`verifyModal.js`) for low-confidence matches.
- **Cart, hold carts & Edit Inventory** — per-row condition/printing overrides, inline unit price overrides, store credit and sales tax, `chrome.storage.session` cart + **Hold Cart** persistence, distinct in-stock vs. unlisted cart row styling, floating toast notifications with Undo, an **Edit Inventory** modal (`Update Quantity` and `Change Condition / Printing`), and automatic 4-step Pricing Hub deduction at checkout.
- **Online order conflict guard (`Alt+O`)** — checks unshipped ("Ready to Ship") Seller Portal orders to warn counter staff before selling stock committed to an online buyer, displays a toolbar badge count of unshipped orders, and includes a checkable Pull Sheet (`Set → #`) sort mode.
- **Google Sheets logging, retry queue & Analytics Dashboard** — logs in-store checkout sales to the assigned `In-Store Sales` tab (with automatic `chrome.alarms` retry queuing on transient errors), syncs deduplicated TCGplayer online orders (`LastThreeMonths`) plus checkpointed 2-year historical backfills (`LastTwoYears`) into `Online Sales`, tracks `_InventoryAge`, and maintains a live-formula `Summary` KPI + 3-chart velocity dashboard.
- **Unified Sales History (`Alt+H`)** — searches, filters (`All Channels` / `In-Store` / `Online`), and sorts both in-store sales and synced online orders together with a sortable `Channel` badge column, expandable line items, and safe deletion restricted to in-store rows.
- **Multi-product-line & enterprise UI** — supports unified **All Products** search plus Magic: The Gathering, Pokémon, One Piece Card Game, and Riftbound (League of Legends TCG), in polished Light (default) and Dark themes with crisp inline SVG icons and a vintage NCR crank cash register logo/favicon/extension icon.

---

## How it works

The extension opens its own tab (`public/pos.html`), loading modular CSS from `public/css/` and ES modules under `src/ui/` and `src/api/`. Because it runs as an extension page with host permissions for `*.tcgplayer.com`, requests with `credentials: "include"` automatically carry your live Seller Portal session cookies — the same ones used on `store.tcgplayer.com`. Google Sheets integration uses `chrome.identity` OAuth (`spreadsheets` scope), while IndexedDB (`idbCache.js`) and Cache Storage (`thumbnailCache.js`) cache inventory exports, MTG metadata, price baselines, and card thumbnails locally.

```
Browser (logged into TCGplayer Seller Portal)
│
├── store.tcgplayer.com tabs        ← Seller Portal authentication lives here
│
└── [Extension] Magickal POS tab
        ├── public/pos.html         (markup + modals + settings)
        ├── public/css/*            (base.css, modals.css, settings.css)
        ├── public/icons/*          (logo.svg + icon16/48/128.png)
        ├── src/ui/*                (state, cart, search, price check, reprice, alerts, displays,
        │                            scanner, checkout, edit inventory, online conflicts, Sheets)
        ├── src/api/*               (qlApi, pricingApi, ordersApi, repriceEngine, alertsEngine,
        │                            displaysEngine, salesHistoryApi, scryfallApi, caches, helpers)
        └── src/background.js       (service worker — tab launch, LastSeller cookie, badge & alarms)
```

---

## Project structure

```
tcg-pos/
├── manifest.json                   Chrome MV3 manifest ("Magickal POS")
├── package.json                    Scripts (lint, test, pack, CRX3 packaging) & ESLint deps
├── eslint.config.js                ESLint 9 flat config (`src/**/*.js`, `scripts/**/*.js`)
├── .pre-commit-config.yaml         Pre-commit hook config (runs ESLint on JS edits)
├── requirements.txt                Python test & pre-commit dependencies
│
├── public/
│   ├── pos.html                    Full-page POS UI, modals, and settings pane
│   ├── theme-init.js               Applies saved light/dark theme before first paint
│   ├── css/
│   │   ├── base.css                Core layout, header, slide-in scanner, search, cart & themes
│   │   ├── modals.css              History, Price Check, Reprice, Alerts, Displays, Verify & Edit Inventory modals
│   │   └── settings.css            Slide-out Settings drawer controls
│   └── icons/
│       ├── logo.svg                Master vector vintage NCR cash register logo & SVG favicon
│       ├── icon16.png              16 px extension toolbar icon
│       ├── icon48.png              48 px extension & PNG favicon icon
│       └── icon128.png             128 px extension store/management icon
│
├── src/
│   ├── background.js               MV3 service worker (tab launch, LastSeller cookie, badge & alarms)
│   ├── api/
│   │   ├── tcgApi.js               Re-export barrel for API helpers
│   │   ├── httpHelpers.js          Shared fetch wrappers, retry, rate limiters & normalizers
│   │   ├── idbCache.js             IndexedDB store (inventory cache, MTG metadata, price baselines & retry queue)
│   │   ├── thumbnailCache.js       Cache Storage wrapper for local card thumbnail caching
│   │   ├── mtgMetaCache.js         ID-based Scryfall MTG color, identity & legality/banlist cache
│   │   ├── pricingApi.js           Pricing Hub inventory CSV, SKU lookup & deduction/adjustment pipelines
│   │   ├── qlApi.js                Roca Vision scan API & Marketplace catalog/market pricing
│   │   ├── ordersApi.js            Order Management v2.0 export (paginated 3-mo/2-yr) & line items
│   │   ├── repriceEngine.js        Rule-based repricing engine, velocity tier multipliers & CSV builders
│   │   ├── alertsEngine.js         Price-spike, buyout-risk, banlist & watchlist evaluation engine
│   │   ├── displaysEngine.js       Display list grouping, MTG color bucketing & CSV/print builders
│   │   ├── salesHistoryApi.js      Market sales velocity (`infinite-api` / `latestsales`) & stock aging
│   │   └── scryfallApi.js          Scryfall fallback card/artwork/set/bulk lookup (≥110 ms spaced)
│   └── ui/
│       ├── pos.js                  Entry point, Tools menu, keyboard shortcuts, drawer resize & test hook
│       ├── posState.js             Shared reactive state, DOM refs, product-line configs & SVG icon registry
│       ├── search.js               Manual search pipeline, catalog pagination & results tray
│       ├── typeahead.js            Accessible inventory/card typeahead & set-code autocomplete
│       ├── priceCheck.js           Quick Price Check modal (Alt+P)
│       ├── pricing.js              SKU resolution, market price estimation & cart totals
│       ├── cart.js                 Cart rendering, hold carts, overrides, undo toast & session persistence
│       ├── checkout.js             4-step checkout deduction, Sheets logging & audit CSV modal
│       ├── scanner.js              Animated slide-in webcam scanner sidebar (Alt+S) & Roca batch flow
│       ├── verifyModal.js          Low-confidence scan verification modal
│       ├── stockAdjust.js          Edit Inventory modal (Update Quantity & Change Condition / Printing)
│       ├── orderConflicts.js       Unshipped online order conflict warnings & Pull Sheet modal (Alt+O)
│       ├── repriceModal.js         Velocity-tiered Reprice preview, velocity CSV & 4-step live apply modal (Alt+R)
│       ├── alertsModal.js          Price-Spike, Buyout & MTG Banlist/Watchlist Alerts modal (Alt+A)
│       ├── displaysModal.js        Ranked Card Displays modal with MTG color filters & print view (Alt+D)
│       ├── historyModal.js         Unified In-Store + Online Sales History modal (Alt+H)
│       ├── sheetsIntegration.js    Google Sheets OAuth, tab discovery, retry queue & row operations
│       ├── sheetsAnalytics.js      `Online Sales` sync/backfill, `_InventoryAge` & `Summary` dashboard
│       ├── inventorySync.js        Live CSV loading, set enrichment & productId/image caching
│       ├── connectionGate.js       Silent connectivity monitor & blocking re-auth gate
│       └── settings.js             Settings drawer, theme switcher, Sheets tab selectors & sync actions
│
├── scripts/                        CRX3 keygen & self-hosted packaging (`pack-crx.js`, `ext-key.js`)
├── deploy/                         Chrome Enterprise policy examples (`linux/`, `macos/`, `windows/`)
└── tests/
    ├── run_tests.py                CDP functional test runner
    ├── framework.py                TestRunner & group definitions
    ├── cdp.py                      Chrome DevTools Protocol WebSocket client
    ├── test_*.py                   Modular read-only suites (smoke, regressions, session, search,
    │                               images, cart, verify, queue, productline, ux)
    └── README.md                   Test setup and CDP launch guide
```

---

## Getting started

### Prerequisites

| Tool | Version | Purpose |
|---|---|---|
| Chrome / Chromium | 120+ | Runs the extension |
| Node.js | 18+ | Dev tooling (`npm run lint`, packaging) |
| Python | 3.9+ | CDP functional test suite |
| `websocket-client` | 1.6+ | Required by CDP test suite |

Install dev dependencies and register git hooks:

```bash
npm install                       # ESLint 9 and globals
pip install -r requirements.txt   # Python test deps + pre-commit
pre-commit install                # register ESLint pre-commit hook
```

### Load as an unpacked extension

1. Navigate to `chrome://extensions/`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this repository folder.
4. Pin **Magickal POS** to your Chrome toolbar.

Click **Reload** on `chrome://extensions/` after editing source files.

### Open the POS

1. Log into [TCGplayer Seller Portal](https://store.tcgplayer.com) in any Chrome tab.
2. Click the **Magickal POS** toolbar icon.
3. The terminal opens in its own tab and validates your Seller Portal (and optional Google Sheets) connection.

---

## Usage

### Manual card search
Type a card name (and optionally a collector number or set code) into the search bar (`/` to focus), pick an autocomplete suggestion or press **Enter**, and click any result to add it to the cart (or **Shift+Click** / **Pin** to keep the tray open). In-stock matches display a green accent bar, your listed price, and stock count; unlisted printings display live market price.

### Quick Price Check (`Alt+P`)
Click **Price Check** (or press `Alt+P`) to inspect per-condition Market Price, Listed Price, and Stock across all conditions and printings without touching the active cart. Search results include instant inventory typeahead, green highlighting for in-stock printings, unshipped online order conflict badges, full multi-page catalog results, and monotonic nearest-condition estimates when TCGplayer lacks a direct sale/market price for heavily played or damaged printings.

### Edit Inventory
Click **Edit Stock** on a cart row or **Edit** on a search result, Price Check row, Alert, or Card Display item to open the **Edit Inventory** modal:
- **Update Quantity**: adjust quantity on hand (`−` / `+` stepper or **Set to 0**) and listed price.
- **Change Condition / Printing**: re-assign one or more in-stock copies to another condition and/or printing with prefilled listed/market/estimated pricing and an instant **From → To** summary before saving live to TCGplayer.

### Automated repricing (`Tools → Reprice Inventory`, `Alt+R`)
Open **Tools → Reprice Inventory** (or press `Alt+R`) to download your current live inventory CSV, compute rule-based target prices (tiered by 30-day market sales velocity and `_InventoryAge` stock age in Settings → **Repricing**, with `<$0.50` cards priced at a flat 85% of market), inspect KPI deltas and per-SKU diffs, run **Sales Velocity Analysis** CSV export, download `repriced_inventory.csv`, or apply changes in 4 tracked Pricing Hub steps.

### Price-Spike & Banlist Alerts (`Alt+A`)
Click **Alerts** (or press `Alt+A`) to inspect in-stock cards that are underpriced vs. Market, experiencing buyout risk (`Low > Market`), or jumping above your saved Market Price baseline. Switch to **Banlist & Watchlist** to check Magic: The Gathering inventory against Scryfall format legalities/recent changes and manage custom multi-game card watchlists. Select alerts to reprice directly to suggested prices or export a CSV.

### Card Displays (`Tools → Card Displays`, `Alt+D`)
Open **Tools → Card Displays** (or press `Alt+D`) to view in-stock inventory sorted most expensive to least expensive per product line, with Magic: The Gathering color and color-identity breakdowns, minimum-price presets (`$5+`, `$10+`, `$20+`, `$50+`), **Print List**, and **Export CSV**.

### Camera scan (`Alt+S`)
1. Click **Scanner** (or press `Alt+S`) to slide open the collapsible webcam scanner sidebar and pick the **Scan Game** (`MTG`, `PKM`, or `ONE`).
2. Start the webcam, capture card frames into the queue (`Space`), and click **Identify Cards**.
3. Matched cards are added to the cart automatically; uncertain matches are flagged for review via **Verify**.

### Online Orders (`Alt+O`) & Checkout
- **Online Orders (`Alt+O`)**: inspect Ready-to-Ship Seller Portal orders, switch between **By Order** and **Pull Sheet (`Set → #`)** sorting with check-off progress, and spot cart/search conflicts before ringing up an item.
- **Checkout (`Ctrl+Enter`)**: click **Complete Sale & Deduct Inventory** (or **Hold Cart** to park the current customer's cart). Confirm the summary dialog (credit, tax, total, and any online order conflict warnings) to:
  1. Build the deduction CSV for matched inventory SKUs.
  2. Upload the staged import to the TCGplayer Pricing Hub.
  3. Move the staged import live.
  4. Clean up pending Roca Vision scan batches and append the transaction to Google Sheets (`In-Store Sales`).

### Google Sheets analytics & 2-year backfill (**Settings → Google Sheets**)
- Choose distinct sheet tabs via dynamically loaded dropdowns for **In-Store Sales**, **Online Sales**, and **Summary** (plus **Refresh Tabs** & **Test Connection**).
- **Sync Online Sales & Summary**: fetches active online orders from the last 3 months (`LastThreeMonths`), deduplicates by `Order #`, appends new line items to `Online Sales`, and rebuilds KPI formulas + 3 velocity/channel charts in `Summary` without altering `In-Store Sales`.
- **Backfill 2 Years**: uses `searchRange: "LastTwoYears"` with multi-page export pagination (`1,000` orders/page) and incremental 100-order batch checkpoints to backfill full historical online sales into `Online Sales` and refresh `Summary`.

### Sales History (`Tools → Sales History`, `Alt+H`)
Opens the unified **Sales History** modal combining in-store sales (`In-Store Sales`) and synced online orders (`Online Sales`). Filter by **All Channels**, **In-Store**, or **Online**, search by card name, set, or `Order #`, sort by **Date**, **Channel**, **Txn Total**, or **Items**, and expand any row for per-card details. Deleting transactions is restricted strictly to in-store rows.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `/` | Focus Card Name search |
| `?` | Open / close Keyboard Shortcuts modal |
| `Alt+,` | Toggle Settings drawer |
| `Esc` | Close open modal / settings, or hide search tray |
| `Alt+0` – `Alt+4` | Switch product line (`All`, `MTG`, `PKM`, `ONE`, `RFT`) |
| `Alt+P` | Toggle Quick Price Check |
| `Alt+S` | Toggle Webcam Scanner sidebar |
| `Space` | Capture webcam frame to scan queue (when scanner is open) |
| `Alt+O` | Toggle Online Orders modal |
| `Alt+A` | Toggle Price-Spike & Banlist Alerts modal |
| `Alt+R` | Toggle Inventory Repricing modal |
| `Alt+D` | Toggle Card Displays modal |
| `Alt+H` | Toggle Sales History modal |
| `Alt+I` | Toggle In Stock Only filter |
| `Alt+K` | Focus Store Credit (`$`) input |
| `Ctrl+Enter` | Complete Sale & Deduct Inventory |
| `Alt+Backspace` | Clear Cart |

---

## Development

### Linting

```bash
npm run lint          # check src/**/*.js and scripts/**/*.js
npm run lint:fix      # auto-fix where possible
```

ESLint 9 (`eslint.config.js`) enforces `@eslint/js` recommended rules with `browser` + `webextensions` globals, `no-console` (`warn`/`error` allowed), `eqeqeq` (`smart`), and `no-await-in-loop` (plus `node` globals for `scripts/**/*.js`).

### Git hooks

Managed by [pre-commit](https://pre-commit.com) (`.pre-commit-config.yaml`):

| Hook | Stage | What it runs | When it fires |
|---|---|---|---|
| `lint` | `pre-commit` | `.githooks/run-lint.sh` (`npm run lint`) | On commits touching `.js` / `.mjs` files |

### Functional test suite

The Python CDP suite in `tests/` is **read-only** against TCGplayer inventory (checkout stops at the confirmation modal).

```bash
npm test                     # run all groups via tests/run_tests.py
npm run test:group cart      # run one group (e.g. smoke/init, regressions, search, cart, ux)
npm run test:list            # list all tests
```

Prerequisites: Chrome running with `--remote-debugging-port=19222` (see [`tests/README.md`](tests/README.md)), the **Magickal POS** tab open, and an active Seller Portal login.

### Packaging & self-hosted auto-updates

```bash
npm run pack                                      # zip manifest.json, src/, and public/
npm run pack:crx -- --key /path/to/tcg-pos.pem    # signed CRX3 + updates.xml in dist/
npm run crx:id                                    # print Extension ID from manifest.json
npm run crx:keygen                                # generate a new extension RSA keypair
```

Tagging a release (`git tag v0.1.2 && git push --tags`) triggers `.github/workflows/release-crx.yml` to build and publish `tcg-pos.crx` and `updates.xml` to GitHub Releases. See [`deploy/README.md`](deploy/README.md) for Chrome Enterprise Policy setup.

---

## Architecture

### `src/api/*` — API, engines & caches

| Module | Responsibility |
|---|---|
| `httpHelpers.js` | Shared `fetchWithRetry`, rate limiters (`store`, `mpSearch`, `scryfall`), normalization helpers |
| `idbCache.js` | IndexedDB persistence for inventory snapshots, MTG metadata, price baselines & Sheets retry queue |
| `thumbnailCache.js` | Cache Storage wrapper for fast local card thumbnail hydration |
| `mtgMetaCache.js` | ID-based Scryfall MTG color, color-identity & legality/banlist change tracking |
| `pricingApi.js` | Live Pricing CSV export/parsing, SKU lookup & Pricing Hub staged deduction/adjustment pipelines |
| `qlApi.js` | Roca Vision batch scan workflow, Marketplace paginated search & live market SKU pricing |
| `ordersApi.js` | Seller Portal Order Management v2.0 export (`LastThreeMonths` & paginated `LastTwoYears`), unshipped orders & line items |
| `repriceEngine.js` | Pure repricing rule calculations, velocity tier multipliers, `<$0.50` / bulk aging logic & CSV exports |
| `alertsEngine.js` | Price-spike, buyout-risk, baseline diff, banlist & custom watchlist evaluation + CSV export |
| `displaysEngine.js` | Product-line display grouping, MTG color/identity bucketing & CSV/print builders |
| `salesHistoryApi.js` | 30-day SKU sales velocity (`infinite-api` primary + `latestsales` fallback) & stock aging |
| `scryfallApi.js` | Rate-limited Scryfall set-code enrichment, bulk legality & fallback card artwork lookup |
| `tcgApi.js` | Re-export barrel preserving single-import compatibility |

### `src/ui/*` — UI & workflow modules

| Module | Responsibility |
|---|---|
| `pos.js` | Startup bootstrap, Tools menu, product-line switching, global shortcuts, drawer resize & test hook |
| `posState.js` | Shared reactive state, DOM refs, dynamic condition/printing metadata, toasts & inline SVG icon registry |
| `search.js`, `typeahead.js` | Manual search, paginated catalog merge, image backfill & accessible typeahead widgets |
| `priceCheck.js`, `pricing.js` | Quick Price Check modal (`Alt+P`), SKU resolution & nearest-condition market estimation |
| `cart.js`, `checkout.js`, `stockAdjust.js` | Cart state + Hold Carts (`chrome.storage.session`), 4-step checkout & Edit Inventory modal |
| `scanner.js`, `verifyModal.js` | Animated slide-in webcam scanner sidebar (`Alt+S`) & manual verification for low-confidence scans |
| `orderConflicts.js` | Unshipped online order SKU reservations, conflict warning badges & Pull Sheet modal (`Alt+O`) |
| `repriceModal.js` | Reprice preview KPIs, diff filter, velocity CSV & 4-step live upload UI (`Alt+R`) |
| `alertsModal.js` | Price-Spike, Buyout & MTG Banlist/Watchlist Alerts modal (`Alt+A`) |
| `displaysModal.js` | Ranked Card Displays modal with MTG color breakdown & printable view (`Alt+D`) |
| `historyModal.js` | Multi-channel (`In-Store` + `Online`) searchable/sortable Sales History modal (`Alt+H`) |
| `sheetsIntegration.js`, `sheetsAnalytics.js` | Google Sheets OAuth, tab discovery, retry queue, `Online Sales` backfill, `_InventoryAge` & `Summary` dashboard |
| `inventorySync.js`, `connectionGate.js`, `settings.js` | Background inventory sync, connectivity gate modal & slide-over Settings drawer |

---

## Supported product lines

In addition to **All Products** unified search (`ALL`), the following product lines have seed configurations in `src/ui/posState.js` (extended dynamically from TCGplayer APIs and your live CSV):

| Store `categoryId` | QL Scan ID | Label | Set code search | Printings | Notes |
|---|---|---|---|---|---|
| `1` | `1` | Magic: The Gathering | ✅ | Normal, Foil, Nontraditional Foil, Etched Foil | SKU offset model; Foil = `+10` |
| `3` | `3` | Pokémon | ✅ | Normal, Reverse Holofoil, Holofoil | — |
| `68` | `4` | One Piece Card Game | ✅ | Normal, Alternate Art, Jolly Roger Foil | Store `categoryId` differs from QL Scan ID |
| `89` | — | Riftbound (League of Legends TCG) | ✅ | Normal, Foil, Epic, Showcase, Rare | Not yet supported in Roca Vision camera scanning |

---

## Known limitations & API notes

- **Session dependency** — when the Seller Portal session or Google OAuth token expires, the connection gate / status pill highlights it so you can re-authenticate without losing in-progress cart state.
- **Checkout is irreversible** — Pricing Hub live uploads cannot be rolled back inside the extension; use the generated audit CSV in the checkout modal if manual adjustments are needed.
- **Live API dependency** — card pricing, inventory, orders, and scans require internet access and an active Seller Portal session (local storage, IndexedDB, and Cache Storage are used for cached inventory snapshots, 7-day sales velocity, stock-aging snapshots, MTG metadata, price baselines, card thumbnails, `productId` mappings, and settings).
- **Internal TCGplayer endpoints** — endpoints across `store.tcgplayer.com`, `ql-api.tcgplayer.com`, `mp-search-api.tcgplayer.com`, `mpgateway.tcgplayer.com`, `order-management-api.tcgplayer.com`, and `infinite-api.tcgplayer.com` are undocumented Seller Portal / Marketplace endpoints discovered from live browser sessions and may change without notice.
