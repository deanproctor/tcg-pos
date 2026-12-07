# Magickal POS

A full-screen point-of-sale terminal for TCGplayer sellers, delivered as a Chrome MV3 extension. It reuses the browser's live Seller Portal session — no TCGplayer API keys or separate login required.

**Core capabilities**

- 🔍 **Manual card search & typeahead** — searches your live TCGplayer inventory by card name, collector number, and set code, merged with paginated Marketplace catalog results and instant local inventory typeahead (plus Scryfall artwork fallback).
- 💲 **Quick Price Check (`Alt+P`)** — inspects live Market Price, Listed Price, and Stock across every condition/printing without modifying the cart, featuring inventory typeahead, green in-stock highlighting, paginated catalog printings, unshipped order reservation badges, and monotonic nearest-condition market estimation.
- 🏷️ **Automated velocity-tiered repricing** — downloads your live Pricing CSV, enriches items with market sales velocity (`infinite-api` with `latestsales` fallback and a 7-day local cache) and stock-aging snapshots, computes rule-based target prices (velocity tiers, `<$0.50` flat 85% market pricing, and aged bulk markdowns), and pushes changes through a 4-step Pricing Hub upload pipeline.
- 📷 **Collapsible webcam scanner (`Alt+S`)** — hidden until opened; captures card frames and sends batches to Roca Vision with a verification modal (`verifyModal.js`) for low-confidence matches.
- 🛒 **Cart, checkout & inline stock fixes** — per-row condition/printing overrides, store credit and sales tax, `chrome.storage.session` cart persistence, inline "ghost inventory" quantity/re-grading corrections, and automatic 4-step Pricing Hub deduction at checkout.
- 📦 **Online order conflict warnings** — checks unshipped ("Ready to Ship") Seller Portal orders to warn counter staff before selling stock already committed to an online buyer.
- 📊 **Google Sheets logging & Analytics Dashboard** — logs in-store checkout sales to `In-Store Sales`, syncs deduplicated TCGplayer online orders (`LastThreeMonths`) plus checkpointed 2-year historical backfills (`LastTwoYears`) into an `Online Sales` tab, and maintains a live-formula `Summary` KPI + 3-chart sales-velocity dashboard.
- 🧾 **Unified Sales History** — searches, filters (`All Channels` / `In-Store` / `Online`), and sorts both in-store sales and synced online orders together with a sortable `Channel` badge column, expandable line items, and safe deletion restricted to in-store rows.
- 🃏 **Multi-product-line & theme support** — supports unified **All Products** search plus Magic: The Gathering, Pokémon, One Piece Card Game, and Riftbound (League of Legends TCG), in high-contrast dark and light themes.

---

## How it works

The extension opens its own tab (`public/pos.html`), loading modular CSS from `public/css/` and ES modules under `src/ui/` and `src/api/`. Because it runs as an extension page with host permissions for `*.tcgplayer.com`, requests with `credentials: "include"` automatically carry your live Seller Portal session cookies — the same ones used on `store.tcgplayer.com`. Google Sheets integration uses `chrome.identity` OAuth (`spreadsheets` scope).

```
Browser (logged into TCGplayer Seller Portal)
│
├── store.tcgplayer.com tabs        ← Seller Portal authentication lives here
│
└── [Extension] Magickal POS tab
        ├── public/pos.html         (markup + modals + settings)
        ├── public/css/*            (base.css, modals.css, settings.css)
        ├── src/ui/*                (state, cart, search, price check, reprice, scanner,
        │                            checkout, stock adjust, online conflicts, Sheets analytics/history)
        ├── src/api/*               (qlApi, pricingApi, ordersApi, repriceEngine,
        │                            salesHistoryApi, scryfallApi, httpHelpers, tcgApi barrel)
        └── src/background.js       (service worker — opens POS tab & reads LastSeller cookie)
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
│   ├── theme-init.js               Applies saved dark/light theme before first paint
│   ├── css/
│   │   ├── base.css                Core layout, header, search, cart, and dark/light tokens
│   │   ├── modals.css              History, Price Check, Reprice, Verify, Conflicts & Stock modals
│   │   └── settings.css            Slide-out Settings drawer controls
│   └── icons/                      Extension icons (16, 48, 128 px)
│
├── src/
│   ├── background.js               MV3 service worker (tab launch + LastSeller cookie lookup)
│   ├── api/
│   │   ├── tcgApi.js               Re-export barrel for API helpers
│   │   ├── httpHelpers.js          Shared fetch wrappers, retry, rate limiters & normalizers
│   │   ├── pricingApi.js           Pricing Hub inventory CSV, SKU lookup & deduction pipeline
│   │   ├── qlApi.js                Roca Vision scan API & Marketplace catalog/market pricing
│   │   ├── ordersApi.js            Order Management v2.0 export (paginated 3-mo/2-yr) & line items
│   │   ├── repriceEngine.js        Rule-based repricing engine, CSV builder & Pricing Hub formatting
│   │   ├── salesHistoryApi.js      Market sales velocity (`infinite-api` / `latestsales`) & stock aging
│   │   └── scryfallApi.js          Scryfall fallback card/artwork/set lookup (≥110 ms spaced)
│   └── ui/
│       ├── pos.js                  Entry point & startup coordinator
│       ├── posState.js             Shared state, DOM refs, product-line configs & utilities
│       ├── search.js               Manual search pipeline, catalog pagination & results tray
│       ├── typeahead.js            Accessible inventory/card typeahead & set-code autocomplete
│       ├── priceCheck.js           Quick Price Check modal (Alt+P)
│       ├── pricing.js              SKU resolution, market price estimation & cart totals
│       ├── cart.js                 Cart rendering, overrides, undo toast & session persistence
│       ├── checkout.js             4-step checkout deduction, Sheets logging & audit CSV modal
│       ├── scanner.js              Collapsible webcam scanner sidebar (Alt+S) & Roca batch flow
│       ├── verifyModal.js          Low-confidence scan verification modal
│       ├── stockAdjust.js          Inline ghost-inventory quantity & re-condition modal
│       ├── orderConflicts.js       Unshipped online order conflict warnings
│       ├── repriceModal.js         Velocity-tiered Reprice preview, CSV export & 4-step apply modal
│       ├── historyModal.js         Unified In-Store + Online Sales History modal
│       ├── sheetsIntegration.js    Google Sheets OAuth, multi-tab read/append & row deletion
│       ├── sheetsAnalytics.js      `Online Sales` sync/backfill & `Summary` KPIs + 3 velocity charts
│       ├── inventorySync.js        Live CSV loading, set enrichment & productId/image caching
│       ├── connectionGate.js       Silent connectivity monitor & blocking re-auth gate
│       └── settings.js             Settings drawer, theme switcher, Sheets config & sync actions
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

Click **⟳ Reload** on `chrome://extensions/` after editing source files.

### Open the POS

1. Log into [TCGplayer Seller Portal](https://store.tcgplayer.com) in any Chrome tab.
2. Click the **Magickal POS** toolbar icon.
3. The terminal opens in its own tab and validates your Seller Portal (and optional Google Sheets) connection.

---

## Usage

### Manual card search
Type a card name (and optionally a collector number or set code) into the search bar, pick an autocomplete suggestion or press **Enter**, and click any result to add it to the cart. Inventory matches display your listed price and stock count; unlisted printings display live market price.

### Quick Price Check (`Alt+P`)
Click **Price Check** (or press `Alt+P`) to inspect per-condition Market Price, Listed Price, and Stock across all conditions/printings without touching the active cart. Search results include instant inventory typeahead, green highlighting for in-stock printings, a `Not in inventory` badge for zero-stock items, full multi-page catalog results, and monotonic nearest-condition estimates when TCGplayer lacks a direct sale/market price for heavily played or damaged printings.

### Automated repricing (`🏷️ Reprice`)
Click **Reprice** in the header to download your current live inventory CSV, compute rule-based target prices (tiered by 30-day market sales velocity and stock age in Settings → **Repricing Rules**, with `<$0.50` cards priced at a flat 85% of market), inspect KPI deltas and per-SKU diffs, export `repriced_inventory.csv`, or apply changes in 4 tracked Pricing Hub steps.

### Camera scan (`Alt+S`)
1. Click **📷 Scanner** (or press `Alt+S`) to expand the collapsible scanner sidebar.
2. Start the webcam, capture card frames into the queue, and click **Send Batch to Scan & Identify**.
3. Matched cards are added to the cart automatically; uncertain matches are flagged for review via **Verify**.

### Checkout
Click **Complete Sale & Deduct Inventory**. Confirm the summary dialog (credit, tax, total, and any online order conflict warnings) to:
1. Build the deduction CSV for matched inventory SKUs.
2. Upload the staged import to the TCGplayer Pricing Hub.
3. Move the staged import live.
4. Clean up pending Roca Vision scan batches and append the transaction to Google Sheets (`In-Store Sales`).

### Google Sheets analytics & 2-year backfill (**Settings → Google Sheets**)
- **Sync Online Sales & Summary**: fetches active online orders from the last 3 months (`LastThreeMonths`), deduplicates by `Order #`, appends new line items to `Online Sales`, and rebuilds KPI formulas + 3 velocity/channel charts in `Summary` without altering `In-Store Sales`.
- **Backfill 2 Years**: uses `searchRange: "LastTwoYears"` with multi-page export pagination (`1,000` orders/page) and incremental 100-order batch checkpoints to backfill full historical online sales into `Online Sales` and refresh `Summary`.

### Sales History (`Sales History` button)
Opens the unified **Sales History** modal combining in-store sales (`In-Store Sales`) and synced online orders (`Online Sales`). Filter by **All Channels**, **In-Store**, or **Online**, search by card name, set, or `Order #`, sort by **Date**, **Channel**, **Txn Total**, or **Items**, and expand any row for per-card details. Deleting transactions is restricted strictly to in-store rows.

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

### `src/api/*` — API & domain modules

| Module | Responsibility |
|---|---|
| `httpHelpers.js` | Shared `fetchWithRetry`, rate limiters (`store`, `mpSearch`, `scryfall`), normalization helpers |
| `pricingApi.js` | Live Pricing CSV export/parsing, SKU lookup, inventory search & Pricing Hub staged deduction/upload |
| `qlApi.js` | Roca Vision batch scan workflow, Marketplace paginated search & live market SKU pricing |
| `ordersApi.js` | Seller Portal Order Management v2.0 export (`LastThreeMonths` & paginated `LastTwoYears`), unshipped orders & line-item details |
| `repriceEngine.js` | Pure repricing rule calculations, velocity tier multipliers, `<$0.50` / bulk aging logic & CSV exports |
| `salesHistoryApi.js` | 30-day SKU sales velocity (`infinite-api` primary + `latestsales` fallback) & 7-day `chrome.storage.local` caching |
| `scryfallApi.js` | Rate-limited Scryfall set-code enrichment and fallback card artwork lookup |
| `tcgApi.js` | Re-export barrel preserving single-import compatibility |

### `src/ui/*` — UI & workflow modules

| Module | Responsibility |
|---|---|
| `pos.js` | Startup bootstrap, product-line switching, global shortcuts, drawer resize & test hook |
| `posState.js` | Shared reactive state container, DOM refs, dynamic condition/printing metadata & helpers |
| `search.js`, `typeahead.js` | Manual search, paginated catalog merge, image backfill & accessible typeahead widgets |
| `priceCheck.js`, `pricing.js` | Quick Price Check modal (`Alt+P`), SKU resolution & nearest-condition market estimation |
| `cart.js`, `checkout.js`, `stockAdjust.js` | Cart state (`chrome.storage.session`), 4-step checkout pipeline & inline ghost-stock fixes |
| `scanner.js`, `verifyModal.js` | Collapsible webcam scanner sidebar (`Alt+S`) & manual verification for low-confidence scans |
| `orderConflicts.js` | Unshipped online order SKU reservations & conflict warning badges |
| `repriceModal.js` | Reprice preview KPIs, diff filter, CSV export & 4-step live upload UI |
| `historyModal.js` | Multi-channel (`In-Store` + `Online`) searchable/sortable Sales History modal |
| `sheetsIntegration.js`, `sheetsAnalytics.js` | Google Sheets OAuth, multi-tab reads, in-store append, `Online Sales` sync/backfill & `Summary` dashboard |
| `inventorySync.js`, `connectionGate.js`, `settings.js` | Background inventory sync, connectivity gate modal & persisted Settings drawer |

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
- **Live API dependency** — card pricing, inventory, orders, and scans require internet access and an active Seller Portal session (local caches are used only for 7-day sales velocity, stock-aging snapshots, `productId` mappings, and settings).
- **Internal TCGplayer endpoints** — endpoints across `store.tcgplayer.com`, `ql-api.tcgplayer.com`, `mp-search-api.tcgplayer.com`, `order-management-api.tcgplayer.com`, and `infinite-api.tcgplayer.com` are undocumented Seller Portal / Marketplace endpoints discovered from live browser sessions and may change without notice.
