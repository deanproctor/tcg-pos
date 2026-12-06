# TCGplayer POS

A full-screen point-of-sale terminal for TCGplayer sellers, delivered as a Chrome extension. It reuses the browser's live Seller Portal session — no API keys or separate login required.

**Core capabilities**

- 🔍 **Manual card search** — searches your live TCGplayer inventory by name, collector number, and set code, merged with the product catalog so unlisted cards still appear at market price.
- 📷 **Camera scanning** — captures frames and sends them to Roca Vision (TCGplayer's own scan-and-identify service) to identify and price cards automatically.
- 🛒 **Cart management** — per-row condition and printing overrides; credit and tax inputs; persistent across accidental tab closes via `chrome.storage.session`.
- 💸 **Automatic inventory deduction** — builds a TCGplayer-formatted deduction CSV, uploads it through the Pricing Hub, and moves changes to live in a single checkout action.
- 🃏 **Multi-product-line** — Magic: The Gathering, Pokémon, One Piece Card Game, and Riftbound (League of Legends TCG) supported, each with the correct printing options and SKU offset tables.

---

## How it works

The extension opens its own tab (`pos.html`). That page imports `pos.js` and `tcgApi.js` as ES modules. Because the tab is an extension page it shares the browser's cookie jar with every other tab, so any `fetch()` with `credentials: "include"` automatically carries the Seller Portal session cookies — the same ones used when you visit `store.tcgplayer.com` manually. No credentials are stored or transmitted outside of normal TCGplayer API calls.

```
Browser (logged into TCGplayer Seller Portal)
│
├── store.tcgplayer.com tabs   ← authentication happens here
│
└── [Extension] TCGplayer POS tab
        ├── pos.html                 (markup)
        ├── pos.js  (UI + state)  ──→  tcgApi.js  (API adapter)
        └── background.js (service worker — only opens the tab)
```

---

## Project structure

```
tcg-pos/
├── manifest.json          Chrome MV3 manifest
├── background.js          Service worker — opens the POS tab on icon click
├── pos.html               Full-page POS UI markup
├── pos.js                 Application logic: state, cart, search, scan, checkout
├── tcgApi.js              TCGplayer API adapter (all network calls live here)
├── icons/                 Extension icons (16, 48, 128 px)
│
├── tests/
│   ├── cdp.py             Reusable Chrome DevTools Protocol session helper
│   ├── pos_functional_tests.py  44-test CDP test suite (read-only)
│   └── README.md          Test suite setup and usage guide
│
├── eslint.config.js       ESLint 9 flat config (browser + webextensions globals)
├── package.json           Dev tooling scripts and dependencies
├── requirements.txt       Python test dependencies
└── .editorconfig          Editor formatting defaults
```

---

## Getting started

### Prerequisites

| Tool | Version | Purpose |
|---|---|---|
| Chrome / Chromium | 120+ | Runs the extension |
| Node.js | 18+ | Dev tooling (lint, pack) |
| Python | 3.9+ | Functional test suite |
| `websocket-client` | 1.6+ | Required by test suite |

Install dev dependencies and register git hooks:

```bash
npm install                          # ESLint and friends
pip install -r requirements.txt      # Python test deps + pre-commit
pre-commit install                   # register pre-commit hook (runs lint on every commit)
pre-commit install --hook-type pre-push   # register pre-push hook (runs test suite on push)
```

### Load as an unpacked extension

1. Navigate to `chrome://extensions/`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this repository folder.
4. Pin the extension for easy access.

The extension reloads automatically when you click **⟳ Reload** on the extensions page after editing source files.

### Open the POS

1. Log into [TCGplayer Seller Portal](https://store.tcgplayer.com) in any tab.
2. Click the extension icon in the Chrome toolbar.
3. The POS opens in its own tab. The session pill in the header confirms the connection status.

---

## Usage

### Manual card search

Type a card name (and optionally a collector number or set code) in the search bar, then press **Enter** or click **Add**. Results are ranked by inventory match — cards listed in your TCGplayer inventory show your seller price and stock count; unlisteds show market price.

Clicking a result card adds it to the cart with a default condition of Near Mint / Normal printing. Use the per-row dropdowns to override.

### Camera scan

1. Click **📷 Camera** to request webcam access.
2. Hold cards in front of the camera. Captured frames appear in the queue below the viewfinder.
3. Click **Send Batch to Scan & Identify** to submit the queue to Roca Vision.
4. Identified cards are added to the cart automatically; low-confidence matches are flagged with a **Verify** button.

### Checkout

Click **Complete Sale & Deduct Inventory**. A confirmation dialog shows the item count and total before anything is sent. On confirmation, the pipeline runs four steps:

1. Build the deduction CSV from cart items that have inventory matches.
2. Upload to the TCGplayer Pricing Hub as a staged import.
3. Move the staged import to live.
4. Delete any pending Roca Vision scan batches.

A generated CSV is shown in the checkout modal for your records. Click **Copy CSV** to put it on the clipboard or **Finish & Clear Cart** to reset for the next transaction. Inventory is reloaded silently in the background after each successful checkout.

---

## Development

### Linting

```bash
npm run lint          # report issues
npm run lint:fix      # auto-fix where possible
```

The ESLint config (`eslint.config.js`) uses:
- [`@eslint/js`](https://www.npmjs.com/package/@eslint/js) recommended rules
- [`globals`](https://www.npmjs.com/package/globals) `browser` + `webextensions` for Chrome extension globals
- Project-specific rules: `no-console` (allow `warn`/`error`), `eqeqeq`, `no-await-in-loop`

### Git hooks

The hooks are managed by [pre-commit](https://pre-commit.com) and configured in `.pre-commit-config.yaml`.

| Hook | Stage | What it runs | When it fires |
|---|---|---|---|
| `lint` | pre-commit | `eslint background.js pos.js tcgApi.js` | Every `git commit` |
| `run-tests` | pre-push | `python3 tests/pos_functional_tests.py` | Every `git push` |

The hook scripts live in `.githooks/` and are committed to the repo, so the same checks apply to every contributor once they run `pre-commit install`.

**Skipping hooks** (use sparingly):
```bash
git commit --no-verify          # skip lint for one commit
SKIP=run-tests git push         # push without running the test suite
git push --no-verify            # skip all pre-push hooks
```

The test suite hook self-disables gracefully if Chrome is not reachable at the configured CDP address — it prints a clear error and exits non-zero so the push is blocked, but you can override with `SKIP=run-tests`.

The CDP host and port can be overridden via environment variables:
```bash
POS_CDP_HOST=localhost POS_CDP_PORT=9222 git push
```

### Functional test suite

The test suite exercises the extension via Chrome DevTools Protocol. All 44 tests are **read-only** — the checkout pipeline is blocked at the confirmation dialog and never calls the deduction API.

```bash
# Run all groups
npm test

# Run one group
npm run test:group regressions

# List all test names
npm run test:list
```

**Prerequisites for running tests:**
- Chrome must be open with remote debugging on port 19222 (see `tests/README.md` for the full setup).
- The POS tab must be open.
- You must be logged into TCGplayer Seller Portal.

The test runner injects a `__POS_TEST_MODE` flag via CDP before each run, which activates a `window.__posTest` introspection hook inside the extension. The hook is a no-op in normal use — it only exists when the flag is present.

**Test groups:**

| Group | What it checks |
|---|---|
| `init` | Page load, DOM completeness, all module symbols present |
| `regressions` | One test per code-review finding — prevents any fix from silently reverting |
| `session` | Session detection, inventory loading and structure |
| `search` | Manual search by name, no-results path, stale-search cancellation, set-code UI |
| `cart` | Add, increment, decrement, remove-at-zero, condition/foil changes, totals, credit, session persistence, restore-on-reload |
| `productline` | Switching between MTG/PKM/ONE/RFT; set-code field visibility; price-cache invalidation |
| `safety` | Empty-cart guard, cancel-prevents-pipeline, confirmation message content |

### Packaging & self-hosted auto-updates

```bash
npm run pack                                      # zip for manual upload / sideloading
npm run pack:crx -- --key /path/to/tcg-pos.pem    # signed CRX3 + updates.xml in dist/
npm run crx:id                                    # print Extension ID from manifest.json
```

Push a version tag (`git tag v0.1.2 && git push --tags`) to trigger `.github/workflows/release-crx.yml`, which builds, signs, and publishes `tcg-pos.crx` and `updates.xml` to GitHub Releases. See [deploy/README.md](deploy/README.md) for Chrome Enterprise Policy setup on register PCs.

---

## Architecture

### `tcgApi.js` — API adapter layer

Pure functions; no DOM access, no global state. Everything the extension sends to or receives from TCGplayer goes through this file. Organised in sections:

| Export | Description |
|---|---|
| `getProductLines()` | Lists product lines from the QL API (also used as a session health check) |
| `getProductLineVariants(id)` | Returns printing/condition options for a product line |
| `getProductSkus(tcgplayerId)` | Returns all condition SKUs for a catalog product |
| `searchSellerInventory(name, num, set, productLineId)` | Searches the seller's listed inventory |
| `parseLiveExportCSV(csv)` | Parses the full inventory export into a `Map<skuId, {qty, price}>` |
| `downloadLiveExportCSV()` | Downloads the live export CSV from the Pricing hub |
| `searchInventoryMap(map, num, name, set, isToken, productLineName)` | In-memory fuzzy search over the inventory map, filtered to the active product line |
| `buildDeductionCSV(cartItems)` | Builds the deduction CSV from resolved cart rows |
| `runDeductionPipeline(cartItems, onStep)` | Full checkout pipeline: stage → move-to-live |
| `createScanBatch(…)` | Creates a Roca Vision scan batch |
| `getUploadUrls(…)` | Gets pre-signed S3 URLs for frame uploads |
| `uploadFileToS3(url, file)` | Uploads one frame to S3 |
| `getBatchStatus(id)` | Polls a batch for readiness |
| `getMatchedBatchItems(id)` | Retrieves matched scan results |
| `getUnidentifiedBatchItems(id)` | Retrieves unmatched scan results |
| `deleteScanBatch(id)` | Cleans up a completed batch |
| `tcgplayerVariantTags(name)` | Extracts variant hints from a product name |
| `buildBatchOptions(variants, overrides)` | Builds Roca Vision batch option arrays |

Authentication is implicit: all calls use `credentials: "include"`, carrying the existing Seller Portal session cookies. No tokens are managed by the extension.

### `pos.js` — UI and application layer

A single ES module (~1 500 lines) that owns all application state and DOM interaction. Key subsystems:

**Configuration** (`PRODUCT_LINE_CONFIGS`) — per-product-line settings: label, QL API identifiers, printing options with SKU offsets and price multipliers, placeholder text, and feature flags (`showSetCode`, `overridePrintings`).

**SKU resolution** (`computeSku`, `resolvePrice`) — maps a cart row to an inventory entry. Scan items carry a specific `productConditionId` and are looked up directly; catalog-search items use a name/number fuzzy match. Results are memoised in `_priceCache` (keyed by `rowId|condition|foilType`) and invalidated on inventory reload, product-line switch, and per-row mutations.

**Cart** (`state.cart`) — array of row objects. Persisted to `chrome.storage.session` on every mutation; restored on startup. The `renderCart` / `updateTotals` pair re-renders whenever cart state changes.

**Scan pipeline** (`sendBatchToRocaVision`) — captures webcam frames, creates a Roca Vision batch, uploads frames to S3, polls until ready, fetches matched and unidentified results, and merges them into the cart. All created batch IDs are tracked in `pendingBatchIds[]` and deleted at checkout.

**Manual search** (`handleManualSubmit`) — fires a parallel `Promise.all` over the seller inventory search and optionally the product catalog, then merges and deduplicates results. A sequence counter (`_searchSeq`) ensures results from a superseded search are discarded.

**Checkout pipeline** (`runCheckoutPipeline`) — guarded by a `window.confirm` with item count and total. Runs the deduction pipeline, cleans up scan batches, reloads inventory, and calls `finishAndClear`.

### `background.js` — service worker

Twelve lines. Listens for the toolbar icon click; if the POS tab is already open it focuses it, otherwise it creates a new one.

---

## Supported product lines

| ID (store) | QL scan ID | Label | Set code search | Printings | Notes |
|---|---|---|---|---|---|
| 1 | 1 | Magic: The Gathering | ✅ | Normal, Foil, Surge Foil (Nontraditional), Etched Foil | SKU offset model; Foil = +10 |
| 3 | 3 | Pokémon | ✅ | Normal, Holofoil, Reverse Holofoil | Holofoil / Reverse Holofoil variants |
| 68 | 4 | One Piece Card Game | — | Normal, Alternate Art, Jolly Roger Foil | Store categoryId differs from QL scan id |
| 89 | — | Riftbound (League of Legends TCG) | — | Normal, Foil, Epic, Showcase, Rare | Not yet in Roca Vision; camera scanning unsupported |

The **store categoryId** is used for inventory search and deduction; the **QL scan ID** is used for Roca Vision camera scanning batches. These can differ (see One Piece). Riftbound has no QL scan ID as it is not yet supported by Roca Vision.

To add a product line, add an entry to `PRODUCT_LINE_CONFIGS` in `pos.js` with the correct `categoryId`, `productLineName` (must match the `Product Line` column in the live export CSV exactly), `printingConfig`, and `qlProductLineId` (`null` if scanning is unsupported).

---

## Known limitations

- **Session dependency** — if the Seller Portal session expires mid-transaction the session pill turns red. Re-authenticating in another tab restores it; in-progress carts are preserved.
- **Roca Vision accuracy** — scan identification quality depends on image clarity and card condition. Low-confidence results are always flagged for manual verification.
- **Checkout is irreversible** — once the deduction is moved to live there is no undo path within the extension. The generated CSV is shown in the modal as an audit record.
- **No offline mode** — all pricing and inventory data comes from live TCGplayer APIs. The extension does not cache between sessions.
- **Camera scan cannot be integration-tested** — the functional test suite omits the camera/scan flow because it requires a physical or virtual webcam device in the test environment.

---

## Notes on the API surface

All TCGplayer API endpoints used by this extension were discovered via Chrome DevTools Protocol from an authenticated Seller Portal session. They are **internal / undocumented** endpoints subject to change without notice. If the extension stops working after a TCGplayer update, the most likely culprits are:

- Base URL changes in `tcgApi.js` (`QL_BASE`, `STORE_BASE`).
- JSON schema changes in `getMatchedBatchItems` or `parseLiveExportCSV`.
- SignalR hub path changes in `getPricingHubConnectionId` (two fallback candidates are tried automatically).
