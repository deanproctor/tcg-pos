# Magickal POS — Test Suites

This directory contains two complementary test suites:

1. **Node ESM Unit Tests (`tests/unit/`)** — fast, offline, zero-dependency unit tests using Node's built-in `node:test` runner and `node:assert/strict`. Runs automatically in CI (`.github/workflows/release-cws.yml`).
2. **Python CDP Functional Tests (`tests/run_tests.py`)** — end-to-end tests driven against a live Chrome tab via the Chrome DevTools Protocol (CDP). All tests are **read-only** with respect to TCGplayer inventory: checkout stops at the confirmation modal and never calls the live deduction API.

---

## 1. Unit Tests (`tests/unit/`)

### Prerequisites

- **Node.js 18+** (no extra test packages required)

### Running unit tests

```bash
# Run all unit test suites (from workspace root)
npm run test:unit

# Equivalent direct command
node --test tests/unit/*.test.js

# Run a single test file
node --test tests/unit/repriceEngine.test.js
```

### Unit test files

A shared zero-dependency browser/Chrome MV3 mock harness lives in `tests/unit/helpers/env.js`.

| File | What it covers |
|---|---|
| `repriceEngine.test.js` | TCGplayer fee math & cap, hot transaction thresholds, ROI floors, velocity tier pricing & guardrails, `listInStockRows`, and `runRepriceAnalysis` validation/output |
| `pricingAndStock.test.js` | `splitConditionPrinting`, `parseLiveExportCSV`, `buildDeductionCSV`, `buildStockAdjustmentCSV`, `computeCartTotals` (tax from `posTaxRate`, credit caps), and `estimateMarketPrice` |
| `ordersAndConflicts.test.js` | Order export/detail parsers, online & cancelled order row builders, `getOrderConflict`, `sortOrderItems`, incremental `refreshUnshippedOrders`, auth-failure handling, and hidden-tab polling |
| `sheetsAndHistory.test.js` | `quoteSheetTab`, `saleToRows`, `computeCustomerBalance`, retry-queue deduplication, `buildSummaryGrid`, `computeSub5CartStats`, `historyModal` row mappers/filtering, and `parseOnlineOrderRowsToOrders` |
| `displaysAndSearch.test.js` | `classifyMtgType`, `discoverInventoryProductLines`, `buildProductDisplayList`, `buildDisplayCsv`, and `parseSmartSearchQuery` |
| `cartBuyAndSync.test.js` | Compact 2-line cart/buy rows, inline qty edits, Hold/Resume, Buy Mode Cash/Credit math & customer gate, `loadInventory`, `refreshInventoryIfStale`, `checkSession` reconnect, and `background.js` alarm/cookie handlers |

---

## 2. Live Chrome CDP Functional Tests (`tests/run_tests.py`)

### Prerequisites

| Requirement | Notes |
|---|---|
| Python 3.9+ | Ships with most Linux/macOS installs |
| `websocket-client` | Install via `pip install -r requirements.txt` |
| Chrome / Chromium | Running with `--remote-debugging-port=19222` |
| Extension installed | Loaded unpacked with the **Magickal POS** tab open |
| Seller Portal session | Logged in to `store.tcgplayer.com` in the same browser |

The remote-debugging host, port, and tab title are configured in `tests/framework.py`:

```python
CDP_HOST      = "172.31.192.1"   # Windows host IP (WSL default gateway)
CDP_PORT      = 19222
POS_TAB_TITLE = "Magickal POS"
```

Change `CDP_HOST` / `CDP_PORT` in `tests/framework.py` if your environment differs (for example, `127.0.0.1` on native Linux/macOS).

### Running CDP tests

```bash
# Run all groups (from workspace root)
npm test
# or: python3 tests/run_tests.py

# Run one group only
npm run test:group cart
# or: python3 tests/run_tests.py --filter cart

# List all test names without running them
npm run test:list
# or: python3 tests/run_tests.py --list
```

Available groups: `init`, `regressions`, `session`, `search`, `images`, `cart`, `verify`, `queue`, `productline`, `safety`, `config`, `ux`.

### CDP test groups

| Group | File | Tests | What it covers |
|---|---|---:|---|
| `init` | `test_smoke.py` | 3 | Page load without JS errors, expected DOM elements, test-hook symbols |
| `config` | `test_smoke.py` | 8 | `PRODUCT_LINE_CONFIGS` shape, live `mp-search-api` queries & collector-number formats, live CSV `productLineName` & condition parsing, QL API IDs |
| `safety` | `test_smoke.py` | 3 | Empty-cart guard, `#confirm-modal` cancel stops checkout pipeline, deduction warning text |
| `regressions` | `test_regressions.py` | 14 | Targeted regressions (`computeSku` guards, cart persistence, `showSetCode`, BOM parsing, cache clear on `loadInventory()`, `_searchSeq`, manifest matches, price overrides, clamping, `sellerKey` gating, image sync controls) |
| `session` | `test_session.py` | 4 | Connected session / connection-gate state, inventory map load & entry fields |
| `search` | `test_search.py` | 14 | Catalog & in-stock search, number/set+number queries, nonsense/empty queries, `_searchSeq`, tray pin/close, In Stock Only filter, active product-line filtering |
| `images` | `test_images.py` | 7 | Variant image enrichment, dedup/coreNameKey regressions, non-empty catalog imgs, error fallback SVG, hover preview debounce |
| `cart` | `test_cart.py` | 25 | Add/qty/remove, undo toast on dec-to-zero, condition/foil price updates, tax via `#settings-tax-rate`, credit caps, overrides, session persistence & restore |
| `verify` | `test_verify.py` | 9 | Low-confidence verify badge, modal open/close/backdrop, pre-population, lookup, foil re-lookup, replacing flagged cart row |
| `queue` | `test_queue.py` | 8 | Initial empty queue, Space capture, button enable states, input/modal guards, Clear Queue, 20-frame cap, simulated batch send |
| `productline` | `test_productline.py` | 13 | MTG/PKM/ONE/RFT tabs, set/number placeholders, foil options, price cache clear, per-row product-line retention, scanner status, RFT scan-support check |
| `ux` | `test_ux.py` | 20 | Checkout labels, `#confirm-modal` ARIA & focus restore, quick tabs, undo toast, `aria-pressed`, credit/tax placement, scan queue labels, layout, tool `?` help popovers, modal focus trap |

*(For ad-hoc exploratory QA sweeps outside the main runner, see `tests/qa_manual.py`.)*

### How the CDP runner works

1. **Discovers** the open `Magickal POS` tab via `http://<CDP_HOST>:<CDP_PORT>/json`.
2. **Injects** `window.__POS_TEST_MODE = true` via `Page.addScriptToEvaluateOnNewDocument` so it runs before app scripts on every load.
3. **Reloads** the page; `src/ui/pos.js` sees the flag and attaches `window.__posTest` exposing selected internals and helpers.
4. **Runs** each test method against the live tab via `Runtime.evaluate`.
5. **Removes** the injected script on teardown so normal use is unaffected.

> The `window.__posTest` hook is disabled during normal use — it is only created when the test runner injects `window.__POS_TEST_MODE = true`.

### What is not covered by live CDP tests

- **Physical camera / live scan recognition** — requires a real or virtual webcam plus live external scan API responses and S3 presigned uploads
- **Irreversible checkout / buy / reprice / prune mutations** — intentionally blocked so tests never alter live TCGplayer inventory

### Adding a CDP test

1. Open the matching `tests/test_<group>.py` module (inheriting from `POSFunctionalTestBase` in `tests/base.py`).
2. Add a method following the naming convention:
   ```python
   def test_<group>__<description>(self, s, run):
       ...
   ```
   Tests are discovered automatically by `tests/run_tests.py` — no registration needed.
3. Reuse `POSFunctionalTestBase` helpers when searching or seeding cart state:
   - `self._do_search(s, name, num="", catalog=False)` — pass `catalog=True` when the test needs full-catalog results regardless of live store stock, and restore `#btn-instock-toggle` via `self._set_instock_only(s, prev)` in a `finally:` block.
   - `self._ensure_cart_has_item(s, run, group)` — ensures a cart row exists (falling back to catalog search when needed) and restores the prior `In Stock Only` state.
4. Use `s.js(expr)` to evaluate JavaScript and `run._assert(group, name, condition, detail)` to record results. Always clean up any queue frames, cart rows, or modified settings before returning.

### `CDPSession` quick reference (`tests/cdp.py`)

```python
s.js(expr)                   # evaluate JS, return Python value
s.cdp(method, params)        # raw CDP call
s.reload(ignore_cache=True)  # reload page
s.inject_on_load(script)     # returns handle
s.remove_on_load(handle)     # de-registers
```
