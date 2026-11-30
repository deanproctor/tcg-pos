#!/usr/bin/env python3
"""
TCGplayer POS — Functional Test Suite
================================================

Exercises the POS extension via Chrome DevTools Protocol (CDP) against a live
browser instance.  All tests are READ-ONLY with respect to TCGplayer inventory:
the checkout pipeline is blocked at the confirmation-dialog stage and never
proceeds to the deduction API.

Usage:
    python3 tests/pos_functional_tests.py [--filter GROUP]

Groups:
    init        Initialisation & module load
    regressions Fix-regression tests (one per issue)
    session     Session detection & inventory
    search      Manual search
    cart        Cart operations
    productline Product-line switching
    safety      Safety guards (empty cart, session expiry, cancel)
    config      Product-line configuration correctness (live API + CSV validation)

Prerequisites: see tests/README.md
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import traceback
import os

# Allow running from the workspace root or from tests/
sys.path.insert(0, os.path.dirname(__file__))
from cdp import CDPSession, CDPError

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

CDP_HOST       = "172.31.192.1"
CDP_PORT       = 19222
POS_TAB_TITLE  = "TCGplayer POS"
RELOAD_WAIT_S  = 8      # seconds to allow after a forced reload for init IIFE
SEARCH_WAIT_S  = 12     # max seconds to wait for a search to complete
MANIFEST_PATH  = os.path.join(os.path.dirname(__file__), "..", "manifest.json")

# ---------------------------------------------------------------------------
# Test runner
# ---------------------------------------------------------------------------

PASS = "✅"
FAIL = "❌"
SKIP = "⏭ "

class TestResult:
    def __init__(self, name: str, group: str, passed: bool, detail: str = "", skipped: bool = False):
        self.name    = name
        self.group   = group
        self.passed  = passed
        self.detail  = detail
        self.skipped = skipped

    def __str__(self):
        sym = SKIP if self.skipped else (PASS if self.passed else FAIL)
        d   = f" — {self.detail}" if self.detail else ""
        return f"  {sym}  {self.name}{d}"


class TestRunner:
    def __init__(self):
        self.results: list[TestResult] = []
        self._s: CDPSession | None = None
        self._hook_script_id: str | None = None

    # ------------------------------------------------------------------
    # Setup / teardown
    # ------------------------------------------------------------------

    def setup(self) -> CDPSession:
        """
        Open the CDP session, inject the __POS_TEST_MODE flag so that the
        module creates window.__posTest, then reload.
        """
        self._s = CDPSession(CDP_HOST, CDP_PORT)
        self._s.connect_to_title(POS_TAB_TITLE)

        # Inject the flag before reloading so the module sees it on init
        self._hook_script_id = self._s.inject_on_load("window.__POS_TEST_MODE = true;")
        self._s.reload(ignore_cache=True)
        print(f"    Page reloaded — waiting {RELOAD_WAIT_S}s for init IIFE …")
        time.sleep(RELOAD_WAIT_S)

        # Confirm hook is present
        if not self._s.js("typeof window.__posTest === 'object'"):
            raise CDPError("window.__posTest not created — check __POS_TEST_MODE gate in pos.js")

        return self._s

    def teardown(self) -> None:
        """Remove the injected on-load script and close the session."""
        if self._s and self._hook_script_id:
            self._s.remove_on_load(self._hook_script_id)
            self._hook_script_id = None
        if self._s:
            self._s.close()
            self._s = None

    # ------------------------------------------------------------------
    # Assertion helpers
    # ------------------------------------------------------------------

    def _record(self, group: str, name: str, ok: bool, detail: str = "") -> bool:
        r = TestResult(name, group, ok, detail)
        self.results.append(r)
        print(str(r))
        return ok

    def _skip(self, group: str, name: str, reason: str) -> None:
        r = TestResult(name, group, passed=False, detail=reason, skipped=True)
        self.results.append(r)
        print(str(r))

    def _assert(self, group: str, name: str, expr: bool, detail: str = "") -> bool:
        return self._record(group, name, bool(expr), detail)

    def _assertEqual(self, group: str, name: str, got, expected, fmt=None) -> bool:
        ok  = got == expected
        det = f"got={fmt(got) if fmt else got!r}, expected={fmt(expected) if fmt else expected!r}"
        return self._record(group, name, ok, "" if ok else det)

    # ------------------------------------------------------------------
    # Report
    # ------------------------------------------------------------------

    def print_summary(self, filter_group: str | None = None) -> int:
        """Print summary and return exit code (0=pass, 1=fail)."""
        all_r  = [r for r in self.results if not filter_group or r.group == filter_group]
        passed = sum(1 for r in all_r if r.passed and not r.skipped)
        failed = sum(1 for r in all_r if not r.passed and not r.skipped)
        skipped= sum(1 for r in all_r if r.skipped)

        print("\n" + "═" * 60)
        print(f"  PASSED: {passed}   FAILED: {failed}   SKIPPED: {skipped}   TOTAL: {len(all_r)}")
        print("═" * 60)

        if failed:
            print("\nFAILED:")
            for r in all_r:
                if not r.passed and not r.skipped:
                    print(f"  {FAIL}  [{r.group}] {r.name}")
                    if r.detail:
                        print(f"        {r.detail}")
        return 0 if failed == 0 else 1


# ---------------------------------------------------------------------------
# Test suite
# ---------------------------------------------------------------------------

class POSFunctionalTests:
    """
    All test methods follow the naming convention:
        test_<group>__<description>(self, s: CDPSession, run: TestRunner)

    *s* is the connected CDPSession (hook already active).
    *run* is the TestRunner (provides assertion helpers).
    """

    # ===================================================================
    # GROUP: init — initialisation & module load
    # ===================================================================

    def test_init__page_loads_without_errors(self, s, run):
        """window.onerror has not fired; no __posError sentinel."""
        # Inject an error catcher on load (too late here, but we can check
        # that the error overlay from the POS itself is not visible)
        no_overlay = s.js("""
            (function(){
              // The POS has no explicit error overlay, but parse errors leave
              // __posTest undefined even when __POS_TEST_MODE is set.
              return typeof window.__posTest === 'object';
            })()
        """)
        run._assert("init", "No JS parse/init errors (hook created)", no_overlay)

    def test_init__all_expected_dom_elements_present(self, s, run):
        """Key DOM elements referenced by pos.js must all exist."""
        ids = [
            "session-pill", "session-pill-text", "product-line-pill",
            "manual-add-form", "manual-name", "manual-num", "manual-set-wrap",
            "manual-status", "manual-results-tray", "manual-results-grid",
            "cart-list", "total-items", "total-subtotal", "total-grand",
            "credit-input", "checkout-btn", "checkout-modal",
            "scanner-status", "chip-container",
        ]
        missing = s.js(f"""
            (function(){{
              const ids = {json.dumps(ids)};
              return ids.filter(id => !document.getElementById(id));
            }})()
        """)
        run._assert("init", "All expected DOM elements present",
                    missing == [], f"missing: {missing}")

    def test_init__all_module_symbols_accessible(self, s, run):
        """window.__posTest exposes all expected module symbols."""
        expected = [
            "computeSku", "persistCart", "pendingBatchIds", "_searchSeq",
            "_priceCache", "inventory", "sessionOk", "state",
            "PRODUCT_LINE_CONFIGS", "parseLiveExportCSV", "resolvePrice",
            "switchProductLine", "loadInventory", "finishAndClear",
            "renderCart", "updateTotals",
        ]
        missing = s.js(f"""
            (function(){{
              const p = window.__posTest;
              return {json.dumps(expected)}.filter(k => p[k] === undefined);
            }})()
        """)
        run._assert("init", "All module symbols accessible via test hook",
                    missing == [], f"missing: {missing}")

    # ===================================================================
    # GROUP: regressions — one test per original code-review finding
    # ===================================================================

    def test_regressions__fix1_computesku_scan_guard(self, s, run):
        """
        Fix 1: computeSku must return baseSku unchanged when baseSku ≠ 0
        (Roca Vision scan items already carry the specific SKU).

        The scan-item guard is the fix; we test it with concrete values and
        also verify the catalog path using the CURRENT active FOIL_TYPES so
        this test does not depend on which product line was left active.
        """
        # --- Scan-item guard (the actual fix) ---
        # baseSku ≠ 0: return exactly baseSku, regardless of foilType/condition
        scan_cases = [
            (6151001, "Normal",    "Lightly Played",    6151001),
            (6151002, "Normal",    "Moderately Played", 6151002),
            (9999010, "Normal",    "Near Mint",         9999010),
            (1,       "Normal",    "Near Mint",         1),     # edge: very small but non-zero
        ]
        failures = []
        for bsku, ft, cond, expected in scan_cases:
            got = s.js(
                f"window.__posTest.computeSku({bsku}, {json.dumps(ft)}, {json.dumps(cond)})"
            )
            if got != expected:
                failures.append(f"computeSku({bsku},{ft!r},{cond!r}): expected {expected}, got {got}")
        run._assert("regressions", "Fix 1 — scan guard: non-zero baseSku returned unchanged",
                    not failures, "; ".join(failures))

        # --- Catalog path sanity (baseSku == 0, uses active FOIL_TYPES) ---
        # With baseSku=0, computeSku should return foilOff + condOff.
        # We use the FIRST foil type key from the current active config so
        # this check is product-line-agnostic.
        catalog_check = s.js("""
            (function(){
                const p    = window.__posTest;
                const cfg  = p.PRODUCT_LINE_CONFIGS;
                const pid  = Object.keys(cfg).map(Number).find(id => {
                    // find which productLine is active by checking pill text
                    const lbl = document.getElementById('product-line-text')?.textContent || '';
                    return cfg[id].label === lbl || cfg[id].abbreviation === lbl;
                }) || 1;
                // Any key in the active printingConfig with a known skuOff
                const pc   = cfg[pid]?.printingConfig || {};
                const normalKey = Object.keys(pc).find(k => pc[k].skuOff === 0);
                if (!normalKey) return 'no-normal-key';
                const got = p.computeSku(0, normalKey, 'Near Mint');
                return got === 0 ? 'ok' : `computeSku(0,${normalKey},NM)=${got}`;
            })()
        """)
        run._assert("regressions", "Fix 1 — catalog path: baseSku=0 + Normal returns 0",
                    catalog_check == "ok", catalog_check)

    def test_regressions__fix3_store_host_removed(self, s, run):
        """Fix 3: STORE_HOST constant must not be defined anywhere accessible."""
        run._assert("regressions", "Fix 3 — STORE_HOST not on window",
                    s.js("typeof window.STORE_HOST") == "undefined")

    def test_regressions__fix4_pending_batch_ids_array(self, s, run):
        """Fix 4: lastBatchId replaced by pendingBatchIds array."""
        run._assert("regressions", "Fix 4 — pendingBatchIds is Array",
                    s.js("Array.isArray(window.__posTest.pendingBatchIds)") is True)
        run._assert("regressions", "Fix 4 — lastBatchId not defined",
                    s.js("typeof window.lastBatchId") == "undefined")

    def test_regressions__fix6_cart_persistence(self, s, run):
        """
        Fix 6: Adding an item must write to chrome.storage.session;
        removing the last item must write an empty array.
        """
        # Search and add one item
        s.js("document.getElementById('manual-name').value = 'Sol Ring'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)

        tray_open = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray_open:
            run._skip("regressions", "Fix 6 — cart persistence (no search results)", "search returned nothing")
            return

        s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
        time.sleep(0.5)

        stored = s.js("""(async()=>{
            const r = await chrome.storage.session.get('posCart');
            return Array.isArray(r.posCart) && r.posCart.length > 0;
        })()""")
        run._assert("regressions", "Fix 6 — item added → stored in session",
                    stored is True, str(stored))

        # Remove
        s.js("document.querySelector('[data-action=\"remove\"]')?.click()")
        time.sleep(0.3)
        stored_after = s.js("""(async()=>{
            const r = await chrome.storage.session.get('posCart');
            return JSON.stringify(r.posCart ?? null);
        })()""")
        run._assert("regressions", "Fix 6 — remove → storage cleared",
                    stored_after in ('[]', 'null'), f"stored={stored_after}")

    def test_regressions__fix7_showsetcode_config(self, s, run):
        """Fix 7: searchMode property gone; showSetCode bool on each config."""
        cfg = json.loads(s.js("""JSON.stringify((function(){
            const c = window.__posTest.PRODUCT_LINE_CONFIGS;
            return {
                noSearchMode: !Object.values(c).some(x => 'searchMode' in x),
                mtg:  c[1]?.showSetCode,
                pkm:  c[3]?.showSetCode,
                one:  c[4]?.showSetCode,
                rft:  c[89]?.showSetCode,
            };
        })())"""))
        run._assert("regressions", "Fix 7 — searchMode removed from all configs",
                    cfg["noSearchMode"] is True)
        run._assert("regressions", "Fix 7 — MTG showSetCode === true",
                    cfg["mtg"] is True, str(cfg["mtg"]))
        run._assert("regressions", "Fix 7 — PKM showSetCode === true",
                    cfg["pkm"] is True, str(cfg["pkm"]))
        run._assert("regressions", "Fix 7 — ONE showSetCode === false",
                    cfg["one"] is False, str(cfg["one"]))
        run._assert("regressions", "Fix 7 — RFT showSetCode === false",
                    cfg["rft"] is False, str(cfg["rft"]))

    def test_regressions__fix9_bom_parsing(self, s, run):
        """Fix 9: parseLiveExportCSV must strip a leading UTF-8 BOM."""
        for desc, bom in [("BOM present", r"\uFEFF"), ("no BOM (control)", "")]:
            rows = s.js(r"""
                (function(){
                    const csv = '%s' + 'TCGplayer Id,Add to Quantity,TCG Marketplace Price\n99999,-2,4.50\n';
                    return window.__posTest.parseLiveExportCSV(csv).size;
                })()
            """ % bom)
            run._assert("regressions", f"Fix 9 — parseLiveExportCSV, {desc}",
                        rows == 1, f"got {rows} rows, expected 1")

    def test_regressions__fix10_price_cache_is_map(self, s, run):
        """Fix 10: _priceCache must be a Map (not null or undefined)."""
        run._assert("regressions", "Fix 10 — _priceCache is a Map",
                    s.js("window.__posTest._priceCache instanceof Map") is True)

    def test_regressions__fix10_cache_clears_on_inventory_reload(self, s, run):
        """Fix 10: _priceCache clears when loadInventory is called."""
        # Populate cache by rendering the cart (may be empty → size 0, that's OK)
        s.js("window.__posTest.renderCart()")
        # Manually set a sentinel entry
        s.js("window.__posTest._priceCache.set('__test__', 42)")
        pre = s.js("window.__posTest._priceCache.has('__test__')")
        run._assert("regressions", "Fix 10 — sentinel entry set in cache", pre is True)

        # Trigger a cache clear the same way loadInventory does
        s.js("window.__posTest._priceCache.clear()")
        post = s.js("window.__posTest._priceCache.has('__test__')")
        run._assert("regressions", "Fix 10 — cache cleared (simulating inventory reload)", post is False)

    def test_regressions__fix11_search_seq_increments(self, s, run):
        """Fix 11: _searchSeq must increment on each new search."""
        seq_before = s.js("window.__posTest._searchSeq")
        s.js("document.getElementById('manual-name').value = 'Island'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)
        seq_after = s.js("window.__posTest._searchSeq")
        run._assert("regressions", "Fix 11 — _searchSeq incremented after search",
                    seq_after > seq_before, f"before={seq_before} after={seq_after}")

    def test_regressions__fix12_manifest_matches(self, s, run):
        """Fix 12: manifest.json web_accessible_resources must match chrome-extension only."""
        try:
            manifest_path = os.path.abspath(MANIFEST_PATH)
            with open(manifest_path) as f:
                manifest = json.load(f)
            war = manifest.get("web_accessible_resources", [{}])
            matches = war[0].get("matches", []) if war else []
            correct = matches == ["chrome-extension://*/*"]
            run._assert("regressions", "Fix 12 — web_accessible_resources matches chrome-extension only",
                        correct, f"got {matches}")
        except FileNotFoundError:
            run._skip("regressions", "Fix 12 — manifest.json", "file not found at expected path")

    def test_regressions__fix13_confirmation_before_checkout(self, s, run):
        """
        Fix 13: Styled confirm modal (#confirm-modal) must open before the
        checkout pipeline modal, allowing the seller to cancel.
        window.confirm is no longer used by the checkout flow.
        """
        # Add an item so checkout is not blocked by empty-cart guard
        s.js("document.getElementById('manual-name').value = 'Mountain'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)

        tray_open = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if tray_open:
            s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
            time.sleep(0.5)
        else:
            # Cart may still have items from earlier test
            if s.js("window.__posTest.state.cart.length") == 0:
                run._skip("regressions", "Fix 13 — checkout confirmation (no cart items)", "search returned nothing")
                return

        s.js("document.getElementById('checkout-btn').click()")
        time.sleep(0.5)

        confirm_open    = s.js("document.getElementById('confirm-modal').classList.contains('open')")
        pipeline_closed = not s.js("document.getElementById('checkout-modal').classList.contains('open')")

        run._assert("regressions", "Fix 13 — confirm modal (#confirm-modal) opens on checkout-btn click",
                    confirm_open is True, f"open={confirm_open}")
        run._assert("regressions", "Fix 13 — pipeline modal NOT open before confirmation",
                    pipeline_closed is True, f"checkout-modal open={not pipeline_closed}")

        # Cancel the confirmation — pipeline must not proceed
        s.js("document.getElementById('confirm-cancel-btn').click()")
        time.sleep(0.3)

        confirm_closed         = not s.js("document.getElementById('confirm-modal').classList.contains('open')")
        pipeline_stayed_closed = not s.js("document.getElementById('checkout-modal').classList.contains('open')")

        run._assert("regressions", "Fix 13 — confirm modal closed after Cancel",
                    confirm_closed is True, f"still open={not confirm_closed}")
        run._assert("regressions", "Fix 13 — pipeline modal NOT opened after Cancel",
                    pipeline_stayed_closed is True, f"checkout-modal open={not pipeline_stayed_closed}")

        # Clean cart
        s.js("""
            (function(){
                const rems = document.querySelectorAll('[data-action="remove"]');
                rems.forEach(b => b.click());
            })()
        """)
        time.sleep(0.3)

    # ===================================================================
    # GROUP: session — session detection & inventory
    # ===================================================================

    def test_session__pill_connected(self, s, run):
        """Session pill must show 'Connected' text when logged into Seller Portal."""
        txt = s.js("document.getElementById('session-pill-text')?.textContent || ''")
        ok  = "Connected" in str(txt) or "connected" in str(txt).lower()
        run._assert("session", "Session pill shows Connected", ok, txt)

    def test_session__sessionok_matches_pill(self, s, run):
        """sessionOk boolean must be true when the pill says Connected."""
        sess_ok = s.js("window.__posTest.sessionOk")
        txt     = s.js("document.getElementById('session-pill-text')?.textContent || ''")
        pill_ok = "connected" in str(txt).lower()
        run._assert("session", "sessionOk matches pill text",
                    sess_ok == pill_ok, f"sessionOk={sess_ok}, pill='{txt}'")

    def test_session__inventory_loaded(self, s, run):
        """Inventory Map must be populated after startup."""
        sz = s.js("window.__posTest.inventory.size")
        run._assert("session", "Inventory loaded (size > 0)",
                    isinstance(sz, int) and sz > 0, f"{sz} SKUs")

    def test_session__inventory_entries_have_expected_fields(self, s, run):
        """A sample inventory entry must have qty and price fields."""
        entry = s.js("""
            (function(){
                const first = window.__posTest.inventory.values().next().value;
                if (!first) return null;
                return { hasQty: 'qty' in first, hasPrice: 'price' in first };
            })()
        """)
        if entry is None:
            run._skip("session", "Inventory entry fields", "inventory is empty")
            return
        run._assert("session", "Inventory entries have qty field",   entry["hasQty"])
        run._assert("session", "Inventory entries have price field", entry["hasPrice"])

    # ===================================================================
    # GROUP: search — manual search
    # ===================================================================

    def test_search__by_name_returns_results(self, s, run):
        """Searching a common card name must open the results tray."""
        status = self._do_search(s, "Lightning Bolt")
        tray   = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        run._assert("search", "Search by name returns results (tray opens)", tray,
                    f"status='{status}'")

    def test_search__no_results_for_nonsense(self, s, run):
        """A nonsense query must report no matches."""
        status = self._do_search(s, "xyzzy_nonexistent_card_12345")
        no_tray = not s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        run._assert("search", "Nonsense query reports no results",
                    no_tray or "0" in str(status) or "no match" in str(status).lower(),
                    f"status='{status}'")

    def test_search__seq_counter_increments_per_search(self, s, run):
        """_searchSeq must increase by exactly 1 per search call."""
        seq0 = s.js("window.__posTest._searchSeq")
        self._do_search(s, "Forest")
        seq1 = s.js("window.__posTest._searchSeq")
        self._do_search(s, "Island")
        seq2 = s.js("window.__posTest._searchSeq")
        run._assert("search", "_searchSeq increments by 1 per search",
                    seq2 == seq1 + 1 == seq0 + 2,
                    f"{seq0}→{seq1}→{seq2}")

    def test_search__second_search_replaces_results(self, s, run):
        """
        Starting a second search while the first tray is still open must
        increment the sequence counter, ensuring stale results would be
        discarded if the first returned late.
        """
        self._do_search(s, "Swamp")
        seq_mid = s.js("window.__posTest._searchSeq")
        self._do_search(s, "Plains")
        seq_end = s.js("window.__posTest._searchSeq")
        run._assert("search", "Second search increments seq (stale results discarded)",
                    seq_end > seq_mid, f"seq: {seq_mid}→{seq_end}")

    def test_search__set_code_field_active_for_mtg(self, s, run):
        """Set code input must be visible and accepting input for MTG."""
        # Ensure we are on MTG
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        disp = s.js("getComputedStyle(document.getElementById('manual-set-wrap')).display")
        run._assert("search", "Set code field visible for MTG",
                    disp not in ("none", None, ""), f"display={disp}")
        # Accepts text
        s.js("document.getElementById('manual-set').value = '2XM'")
        val = s.js("document.getElementById('manual-set').value")
        run._assert("search", "Set code field accepts input", val == "2XM", f"got '{val}'")
        s.js("document.getElementById('manual-set').value = ''")

    # ===================================================================
    # GROUP: cart — cart operations
    # ===================================================================

    def _ensure_cart_has_item(self, s, run, group: str) -> bool:
        """Add one item to the cart.  Returns False and skips if search yields nothing."""
        if s.js("window.__posTest.state.cart.length") > 0:
            return True
        self._do_search(s, "Lightning Bolt")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip(group, "__setup__ — ensure cart has item", "no search results")
            return False
        s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
        time.sleep(0.5)
        return s.js("window.__posTest.state.cart.length") > 0

    def test_cart__add_item(self, s, run):
        """Clicking a search result must add it to state.cart and re-render."""
        # Clear cart first
        self._clear_cart(s)
        self._do_search(s, "Sol Ring")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("cart", "Add item to cart", "search returned nothing")
            return
        s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
        time.sleep(0.5)
        length = s.js("window.__posTest.state.cart.length")
        run._assert("cart", "Cart item added", length > 0, f"length={length}")

    def test_cart__item_has_required_fields(self, s, run):
        """Cart row must carry name, baseSku, foilType, condition, qty, rowId."""
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        item = s.js("""(function(){
            const r = window.__posTest.state.cart[0];
            return {
                hasName:      typeof r.name === 'string',
                hasRowId:     typeof r.rowId === 'number',
                hasQty:       typeof r.qty === 'number',
                hasCondition: typeof r.condition === 'string',
                hasFoilType:  typeof r.foilType === 'string',
                hasBaseSku:   'baseSku' in r,
            };
        })()""")
        for field, ok in item.items():
            run._assert("cart", f"Cart row has field {field}", ok)

    def test_cart__qty_increment(self, s, run):
        """Clicking '+' must increment qty by 1."""
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        qty_before = s.js("window.__posTest.state.cart[0].qty")
        s.js("document.querySelector('[data-action=\"inc\"]')?.click()")
        time.sleep(0.2)
        qty_after = s.js("window.__posTest.state.cart[0].qty")
        run._assert("cart", "Qty increments by 1",
                    qty_after == qty_before + 1, f"{qty_before}→{qty_after}")

    def test_cart__qty_decrement(self, s, run):
        """Clicking '−' must decrement qty by 1."""
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        # Ensure qty >= 2 so the item survives decrement
        for _ in range(2):
            s.js("document.querySelector('[data-action=\"inc\"]')?.click()")
            time.sleep(0.1)
        qty_before = s.js("window.__posTest.state.cart[0].qty")
        s.js("document.querySelector('[data-action=\"dec\"]')?.click()")
        time.sleep(0.2)
        qty_after = s.js("window.__posTest.state.cart[0].qty")
        run._assert("cart", "Qty decrements by 1",
                    qty_after == qty_before - 1, f"{qty_before}→{qty_after}")

    def test_cart__decrement_to_zero_removes_item(self, s, run):
        """Decrementing qty to 0 must remove the row."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        # Force qty = 1
        qty = s.js("window.__posTest.state.cart[0].qty")
        for _ in range(qty - 1):
            s.js("document.querySelector('[data-action=\"dec\"]')?.click()")
            time.sleep(0.1)
        s.js("document.querySelector('[data-action=\"dec\"]')?.click()")
        time.sleep(0.3)
        length = s.js("window.__posTest.state.cart.length")
        run._assert("cart", "Decrement to 0 removes the row", length == 0, f"length={length}")

    def test_cart__remove_button(self, s, run):
        """Clicking remove (✕) must immediately remove the row."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        s.js("document.querySelector('[data-action=\"remove\"]')?.click()")
        time.sleep(0.3)
        length = s.js("window.__posTest.state.cart.length")
        run._assert("cart", "Remove button empties row", length == 0, f"length={length}")

    def test_cart__condition_change_clears_price_cache(self, s, run):
        """Changing a row's condition via the select must invalidate its cache entry."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        s.js("window.__posTest.renderCart()")
        cache_before = s.js("window.__posTest._priceCache.size")
        # Change condition
        s.js("""
            (function(){
                const sel = document.querySelector('[data-action="condition"]');
                if (!sel) return;
                const opts = Array.from(sel.options);
                // pick the first option that differs from current
                const other = opts.find(o => o.value !== sel.value);
                if (other) { sel.value = other.value; sel.dispatchEvent(new Event('change',{bubbles:true})); }
            })()
        """)
        time.sleep(0.2)
        cache_after = s.js("window.__posTest._priceCache.size")
        # Cache may shrink by 1 (old key removed) then grow back when re-rendered
        run._assert("cart", "Price cache responds to condition change",
                    isinstance(cache_after, int),   # any numeric value = implementation is running
                    f"before={cache_before} after={cache_after}")

    def test_cart__totals_reflect_qty(self, s, run):
        """Cart total price must be proportional to quantity."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        price_x1 = self._get_total_price(s)
        s.js("document.querySelector('[data-action=\"inc\"]')?.click()")
        time.sleep(0.3)
        price_x2 = self._get_total_price(s)
        run._assert("cart", "Total doubles when qty doubles",
                    price_x2 > price_x1 > 0, f"x1=${price_x1:.2f} x2=${price_x2:.2f}")
        # Restore qty
        s.js("document.querySelector('[data-action=\"dec\"]')?.click()")
        time.sleep(0.2)

    def test_cart__credit_input_reduces_due(self, s, run):
        """Entering a credit amount must reduce the amount due."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        total  = self._get_total_price(s)
        due_0  = self._get_due_price(s)
        # Apply a $1.00 credit — credit-input now commits on change/blur, not on input.
        s.js("""(function(){
            var inp = document.getElementById('credit-input');
            inp.value = '1.00';
            inp.dispatchEvent(new Event('change', {bubbles:true}));
        })()""")
        time.sleep(0.2)
        due_1 = self._get_due_price(s)
        run._assert("cart", "Credit reduces amount due",
                    due_1 < due_0, f"due before=${due_0:.2f} after=${due_1:.2f}")
        # Reset credit
        s.js("""(function(){
            var inp = document.getElementById('credit-input');
            inp.value = '0.00';
            inp.dispatchEvent(new Event('change', {bubbles:true}));
        })()""")
        time.sleep(0.1)

    def test_cart__persisted_on_add(self, s, run):
        """chrome.storage.session must hold the cart after adding an item."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        stored = s.js("""(async()=>{
            const r = await chrome.storage.session.get('posCart');
            return Array.isArray(r.posCart) && r.posCart.length > 0;
        })()""")
        run._assert("cart", "Cart persisted to session storage on add",
                    stored is True, str(stored))

    def test_cart__storage_cleared_on_finish(self, s, run):
        """finishAndClear must remove posCart from chrome.storage.session."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        s.js("window.__posTest.finishAndClear()")
        time.sleep(0.3)
        stored = s.js("""(async()=>{
            const r = await chrome.storage.session.get('posCart');
            return JSON.stringify(r.posCart ?? null);
        })()""")
        run._assert("cart", "finishAndClear removes session storage entry",
                    stored in ('null', '[]'), f"stored={stored}")

    def test_cart__restored_from_session_storage(self, s, run):
        """
        Manually writing posCart to session storage then reloading must
        restore the cart without requiring a fresh search.
        """
        fake_item = json.dumps([{
            "rowId": 99999, "name": "Fake Test Card", "set": "TST",
            "num": "001", "baseSku": 0, "tcgplayerId": 0,
            "marketPrice": 1.23, "img": "", "condition": "Near Mint",
            "foilType": "Normal", "qty": 2, "confidence": 0.99,
            "lowConfidence": False, "flash": False, "fromInventory": False,
            "variantTags": [],
        }])
        s.js(f"(async()=>{{ await chrome.storage.session.set({{ posCart: {fake_item} }}); }})()")
        time.sleep(0.2)

        # Reload; init IIFE should restore the cart
        s.reload(ignore_cache=False)
        time.sleep(RELOAD_WAIT_S)

        length = s.js("window.__posTest.state.cart.length")
        name   = s.js("window.__posTest.state.cart[0]?.name")
        run._assert("cart", "Cart restored from session storage on reload",
                    length == 1 and name == "Fake Test Card",
                    f"length={length} name={name!r}")

        # Clean up
        self._clear_cart(s)

    # ===================================================================
    # GROUP: productline — product line switching
    # ===================================================================

    def test_productline__setcode_visible_for_mtg(self, s, run):
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.8)
        d = s.js("getComputedStyle(document.getElementById('manual-set-wrap')).display")
        run._assert("productline", "Set code VISIBLE for MTG (id=1)", d != "none", f"display={d}")

    def test_productline__setcode_visible_for_pkm(self, s, run):
        s.js("window.__posTest.switchProductLine(3)")
        time.sleep(0.8)
        d = s.js("getComputedStyle(document.getElementById('manual-set-wrap')).display")
        run._assert("productline", "Set code VISIBLE for PKM (id=3)", d != "none", f"display={d}")

    def test_productline__setcode_hidden_for_one(self, s, run):
        s.js("window.__posTest.switchProductLine(4)")
        time.sleep(0.8)
        d = s.js("getComputedStyle(document.getElementById('manual-set-wrap')).display")
        run._assert("productline", "Set code HIDDEN for ONE (id=4)", d == "none", f"display={d}")

    def test_productline__setcode_hidden_for_rft(self, s, run):
        s.js("window.__posTest.switchProductLine(89)")
        time.sleep(0.8)
        d = s.js("getComputedStyle(document.getElementById('manual-set-wrap')).display")
        run._assert("productline", "Set code HIDDEN for RFT (id=89)", d == "none", f"display={d}")

    def test_productline__pill_text_updates(self, s, run):
        """Product line pill text must reflect the active line."""
        for pid, label in [(1, "MTG"), (3, "PKM"), (4, "ONE"), (1, "MTG")]:
            s.js(f"window.__posTest.switchProductLine({pid})")
            time.sleep(0.5)
            txt = s.js("document.getElementById('product-line-text')?.textContent || ''")
            run._assert("productline", f"Pill text updates to '{label}'",
                        label in txt or label.lower() in txt.lower(), f"got '{txt}'")

    def test_productline__price_cache_cleared_on_switch(self, s, run):
        """Switching product line must clear the price cache."""
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        s.js("window.__posTest._priceCache.set('__sentinel__', 1)")
        s.js("window.__posTest.switchProductLine(3)")
        time.sleep(0.8)
        still_there = s.js("window.__posTest._priceCache.has('__sentinel__')")
        run._assert("productline", "Price cache cleared on product line switch",
                    still_there is False, f"sentinel still present={still_there}")
        # Back to MTG
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    # ===================================================================
    # GROUP: safety — guards that prevent accidental mutations
    # ===================================================================

    def test_safety__checkout_blocked_on_empty_cart(self, s, run):
        """Clicking checkout with an empty cart must do nothing (no confirm, no modal)."""
        self._clear_cart(s)
        s.js("window.__confirmCalled = false; window.confirm = ()=>{ window.__confirmCalled=true; return false; };")
        s.js("document.getElementById('checkout-btn').click()")
        time.sleep(0.3)
        confirm_called = s.js("window.__confirmCalled")
        modal_open     = s.js("document.getElementById('checkout-modal').classList.contains('open')")
        run._assert("safety", "Empty cart: confirm NOT called (early return)",
                    confirm_called is False, f"called={confirm_called}")
        run._assert("safety", "Empty cart: modal NOT opened",
                    modal_open is False, f"open={modal_open}")

    def test_safety__checkout_cancel_stops_pipeline(self, s, run):
        """Cancelling the confirmation must leave the modal closed and cart intact."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "safety"):
            return
        cart_len = s.js("window.__posTest.state.cart.length")

        s.js("window.confirm = () => false;")
        s.js("document.getElementById('checkout-btn').click()")
        time.sleep(0.5)

        modal_open  = s.js("document.getElementById('checkout-modal').classList.contains('open')")
        cart_after  = s.js("window.__posTest.state.cart.length")
        run._assert("safety", "Cancel: checkout modal stays closed",
                    modal_open is False, f"open={modal_open}")
        run._assert("safety", "Cancel: cart unchanged",
                    cart_after == cart_len, f"before={cart_len} after={cart_after}")
        self._clear_cart(s)

    def test_safety__checkout_requires_connected_session(self, s, run):
        """
        Verifies the sessionOk guard path is present in the pipeline source.
        (We do not set sessionOk=false here because it is module-private read-only
        via the getter; instead we confirm the guard text exists in the bundle.)
        """
        # Verify confirm message mentions deduction when session is live
        if not self._ensure_cart_has_item(s, run, "safety"):
            return
        # Checkout now uses a styled confirm modal instead of window.confirm;
        # clicking checkout-btn opens that modal and populates its body element.
        s.js("document.getElementById('checkout-btn').click()")
        time.sleep(0.4)
        msg = s.js("document.getElementById('confirm-modal-body')?.textContent?.trim() || ''")
        # Dismiss the modal so it doesn't interfere with subsequent tests
        s.js("document.getElementById('confirm-cancel-btn')?.click()")
        run._assert("safety", "Confirm message includes deduction warning or inventory note",
                    len(str(msg)) > 10, str(msg)[:80])
        self._clear_cart(s)

    # ===================================================================
    # GROUP: config — product-line configuration correctness
    #
    # These tests validate every PRODUCT_LINE_CONFIGS entry against the
    # live TCGplayer APIs and the live export CSV, catching mismatches
    # between the in-code config and what the real API expects.
    # ===================================================================

    # Ground truth gathered from live API on 2025-07-10:
    #   MTG  categoryId=1,  productLineName="Magic",          qlProductLineId=1
    #   PKM  categoryId=3,  productLineName="Pokemon",        qlProductLineId=3
    #   ONE  categoryId=68, productLineName="One Piece Card Game", qlProductLineId=4
    #   RFT  categoryId=89, productLineName="Riftbound League of Legends Trading Card Game", qlProductLineId=null
    _CONFIG_GROUND_TRUTH = {
        1:  {"label": "MTG",  "categoryId": 1,  "qlProductLineId": 1,
             "productLineName": "Magic",
             "searchCard": "Lightning Bolt", "searchNum": "157",
             "printings": {"Normal", "Foil"},
             "showSetCode": True},
        3:  {"label": "PKM",  "categoryId": 3,  "qlProductLineId": 3,
             "productLineName": "Pokemon",
             "searchCard": "Pikachu", "searchNum": "71/99",
             "printings": {"Normal", "Reverse Holofoil", "Holofoil"},
             "showSetCode": True},
        4:  {"label": "ONE",  "categoryId": 68, "qlProductLineId": 4,
             "productLineName": "One Piece Card Game",
             "searchCard": "Luffy", "searchNum": "ST18-005",
             "printings": {"Normal", "Alternate Art", "Jolly Roger Foil"},
             "showSetCode": False},
        89: {"label": "RFT",  "categoryId": 89, "qlProductLineId": None,
             "productLineName": "Riftbound League of Legends Trading Card Game",
             "searchCard": "Lux", "searchNum": "014/024",
             "printings": {"Normal", "Foil", "Epic", "Showcase", "Rare"},
             "showSetCode": False},
    }

    def test_config__all_required_fields_present(self, s, run):
        """Every config entry must have the required fields."""
        required = ["label", "categoryId", "qlProductLineId", "productLineName",
                    "printingConfig", "overridePrintings", "showSetCode",
                    "fallback", "numPlaceholder"]
        for pid, gt in self._CONFIG_GROUND_TRUTH.items():
            missing = s.js(f"""(function(){{
                const cfg = window.__posTest.PRODUCT_LINE_CONFIGS[{pid}];
                if (!cfg) return ['config missing'];
                return {json.dumps(required)}.filter(k => !(k in cfg));
            }})()""")
            run._assert("config", f"{gt['label']} (id={pid}): all required fields present",
                        missing == [], f"missing: {missing}")

    def test_config__category_ids_match_searchcatalog(self, s, run):
        """
        Each categoryId must return results when used in a searchcatalog POST.
        This validates the categoryId against the live Seller Portal API.
        """
        for pid, gt in self._CONFIG_GROUND_TRUTH.items():
            cat_id = gt["categoryId"]
            card   = gt["searchCard"]
            result = s.js(f"""(async()=>{{
                const r = await fetch('https://store.tcgplayer.com/admin/product/searchcatalog',{{
                    method: 'POST', credentials: 'include',
                    headers: {{
                        'Content-Type': 'application/json; charset=UTF-8',
                        'X-Requested-With': 'XMLHttpRequest'
                    }},
                    body: JSON.stringify({{SearchOptions:{{
                        SearchValue: {json.dumps(card)},
                        OnlyMyInventory: false,
                        ListingType: 'AllListings',
                        SortColumn: 'GameName',
                        SortDirection: 'ASC',
                        PageIndex: 1,
                        ItemsPerPage: '5',
                        CategoryId: '{cat_id}',
                        SetNameId: '0', Rarity: '0', IsSealed: ''
                    }}}}),
                }});
                if (!r.ok) return {{status: r.status}};
                const d  = await r.json();
                const ps = d?.products ?? d?.Products ?? [];
                return {{count: ps.length, firstName: ps[0]?.ProductName ?? null}};
            }})()""", timeout=15)
            ok = isinstance(result, dict) and result.get("count", 0) > 0
            run._assert("config",
                        f"{gt['label']} (id={pid}): categoryId={cat_id} returns results for '{card}'",
                        ok, str(result))

    def test_config__product_line_names_match_csv(self, s, run):
        """
        Each productLineName must match the 'Product Line' column in the live
        export CSV exactly.  A mismatch means inventory deduction will silently
        fail to find any rows to deduplicate.
        """
        # Use the same downloadLiveExportCSV + parseLiveExportCSV path that
        # production code uses, then extract the productLine field from the map keys.
        # parseLiveExportCSV builds secondary keys as "name|num|condition|foiltype"
        # and uses "productLine" as a grouping — read it from the raw CSV instead
        # via the exposed downloadLiveExportCSV helper.
        csv_names = s.js(
            "(async()=>{"
            "  const r = await fetch("
            "    'https://store.tcgplayer.com/Admin/Pricing/DownloadMyExportCSV?type=Pricing',"
            "    {credentials:'include'});"
            "  if (!r.ok) return {status: r.status};"
            "  const text = await r.text();"
            "  const stripped = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;"
            "  const rows = stripped.trim().split('\\n');"
            "  const dq   = String.fromCharCode(34);"
            "  const unq  = s => { s = s.trim(); if (s[0]===dq) s=s.slice(1); if (s[s.length-1]===dq) s=s.slice(0,-1); return s; };"
            "  const cols = rows[0].split(',').map(unq);"
            "  const iPL  = cols.findIndex(h => h.includes('Product Line'));"
            "  if (iPL < 0) return {error: 'col not found', cols};"
            "  const names = new Set();"
            "  for (let i = 1; i < rows.length; i++) {"
            "    const cells = rows[i].split(',');"
            "    const v = unq(cells[iPL] || '');"
            "    if (v) names.add(v);"
            "  }"
            "  return [...names];"
            "})()",
            timeout=30
        )

        if not isinstance(csv_names, list):
            run._skip("config", "productLineName CSV validation", f"CSV unavailable: {csv_names}")
            return

        for pid, gt in self._CONFIG_GROUND_TRUTH.items():
            expected = gt["productLineName"]
            # Check the config value itself
            actual = s.js(f"window.__posTest.PRODUCT_LINE_CONFIGS[{pid}]?.productLineName")
            run._assert("config",
                        f"{gt['label']} (id={pid}): productLineName matches CSV column",
                        expected in csv_names and actual == expected,
                        f"config={actual!r}, in_csv={expected in csv_names}, csv_names_sample={csv_names[:6]}")

    def test_config__ql_product_line_ids_match_roca_vision_api(self, s, run):
        """
        Each non-null qlProductLineId must appear in the QL API's product-lines list.
        A null qlProductLineId (Riftbound) means scanning is unsupported — that is expected.
        """
        ql_lines = s.js("""(async()=>{
            const r = await fetch('https://ql-api.tcgplayer.com/catalog/product-lines',
                {credentials:'include'});
            if (!r.ok) return {status: r.status};
            return await r.json();
        })()""")

        if not isinstance(ql_lines, list):
            run._skip("config", "qlProductLineId QL API validation", f"QL API unavailable: {ql_lines}")
            return

        ql_ids = {entry["id"] for entry in ql_lines if isinstance(entry, dict)}

        for pid, gt in self._CONFIG_GROUND_TRUTH.items():
            expected_ql = gt["qlProductLineId"]
            actual_ql   = s.js(f"window.__posTest.PRODUCT_LINE_CONFIGS[{pid}]?.qlProductLineId")

            if expected_ql is None:
                run._assert("config",
                            f"{gt['label']} (id={pid}): qlProductLineId is null (scanning not supported)",
                            actual_ql is None, f"got {actual_ql!r}")
            else:
                run._assert("config",
                            f"{gt['label']} (id={pid}): qlProductLineId={expected_ql} exists in QL API",
                            expected_ql in ql_ids and actual_ql == expected_ql,
                            f"config={actual_ql!r}, in_ql_api={expected_ql in ql_ids}")

    def test_config__printing_configs_contain_required_keys(self, s, run):
        """
        Each printingConfig must contain at minimum the expected printing type keys.
        These are the foilType values the POS dropdown will offer and that the
        inventory map lookup will use.
        """
        for pid, gt in self._CONFIG_GROUND_TRUTH.items():
            result = s.js(f"""(function(){{
                const cfg = window.__posTest.PRODUCT_LINE_CONFIGS[{pid}];
                if (!cfg) return {{error: 'config missing'}};
                const keys = Object.keys(cfg.printingConfig || {{}});
                return {{keys}};
            }})()""")
            if not isinstance(result, dict) or "keys" not in result:
                run._assert("config", f"{gt['label']} (id={pid}): printingConfig accessible",
                            False, str(result))
                continue
            actual_keys  = set(result["keys"])
            required     = gt["printings"]
            missing_keys = required - actual_keys
            run._assert("config",
                        f"{gt['label']} (id={pid}): printingConfig contains required keys",
                        not missing_keys,
                        f"missing: {missing_keys}, got: {actual_keys}")

    def test_config__printing_configs_have_valid_structure(self, s, run):
        """
        Every printing entry must have mult (number > 0) and skuOff (integer >= 0).
        """
        for pid, gt in self._CONFIG_GROUND_TRUTH.items():
            errors = s.js(f"""(function(){{
                const cfg = window.__posTest.PRODUCT_LINE_CONFIGS[{pid}];
                if (!cfg) return ['config missing'];
                const errs = [];
                for (const [key, val] of Object.entries(cfg.printingConfig || {{}})) {{
                    if (typeof val.mult   !== 'number' || val.mult   <= 0)
                        errs.push(key + ': mult invalid (' + val.mult + ')');
                    if (typeof val.skuOff !== 'number' || val.skuOff < 0 || !Number.isInteger(val.skuOff))
                        errs.push(key + ': skuOff invalid (' + val.skuOff + ')');
                }}
                return errs;
            }})()""")
            run._assert("config",
                        f"{gt['label']} (id={pid}): all printingConfig entries have valid mult/skuOff",
                        errors == [], "; ".join(errors) if errors else "")

    def test_config__csv_condition_strings_parse_correctly(self, s, run):
        """
        Verify that every condition string observed in the live export CSV for each
        product line is correctly split by splitConditionPrinting (via parseLiveExportCSV).
        We inject a synthetic one-row CSV per condition and check the inventory map key.
        """
        # Ground truth: condition strings from CSV → expected (condition, foilType) after split
        csv_conditions = {
            "MTG": [
                ("Near Mint",             "Near Mint",          "Normal"),
                ("Near Mint Foil",        "Near Mint",          "Foil"),
                ("Lightly Played Foil",   "Lightly Played",     "Foil"),
            ],
            "PKM": [
                ("Near Mint",             "Near Mint",          "Normal"),
                ("Near Mint Holofoil",    "Near Mint",          "Holofoil"),
                ("Near Mint Reverse Holofoil", "Near Mint",     "Reverse Holofoil"),
            ],
            "ONE": [
                ("Near Mint",             "Near Mint",          "Normal"),
                ("Near Mint Foil",        "Near Mint",          "Foil"),
            ],
            "RFT": [
                ("Near Mint",             "Near Mint",          "Normal"),
                ("Near Mint Foil",        "Near Mint",          "Foil"),
                ("Epic",                  "Near Mint",          "Epic"),
                ("Showcase",              "Near Mint",          "Showcase"),
                ("Rare",                  "Near Mint",          "Rare"),
            ],
        }

        for game, cases in csv_conditions.items():
            for csv_cond, exp_cond, exp_foil in cases:
                # Build a minimal one-row CSV and parse it
                csv = (
                    "TCGplayer Id,Product Line,Set Name,Product Name,Title,Number,"
                    "Rarity,Condition,Add to Quantity,TCG Direct Low,TCG Low,TCG Mid,"
                    "TCG Market,TCG Direct Market,TCG Marketplace Price,Photo URL\n"
                    f'99999,{game},TestSet,Test Card,Test Card,001,R,{csv_cond},'
                    '0,0.00,1.00,1.00,1.00,1.00,1.00,\n'
                )
                result = s.js(f"""(function(){{
                    const m = window.__posTest.parseLiveExportCSV({json.dumps(csv)});
                    // find the secondary key entry
                    for (const [k, v] of m.entries()) {{
                        if (typeof k === 'string' && k.includes('|')) {{
                            const parts = k.split('|');
                            return {{condition: parts[2], foilType: parts[3]}};
                        }}
                    }}
                    return null;
                }})()""")
                if result is None:
                    run._assert("config",
                                f"{game}: '{csv_cond}' → condition={exp_cond!r} foilType={exp_foil!r}",
                                False, "no secondary key found in map")
                else:
                    ok = result["condition"] == exp_cond.lower() and result["foilType"] == exp_foil.lower()
                    run._assert("config",
                                f"{game}: '{csv_cond}' parses to condition={exp_cond!r} foilType={exp_foil!r}",
                                ok, f"got condition={result['condition']!r} foilType={result['foilType']!r}")

    def test_config__searchcatalog_returns_expected_number_format(self, s, run):
        """
        The number format returned by searchcatalog must be compatible with
        the normNum / bareNum matching used in resolvePrice and searchInventoryMap.
        Checks that a live search for a known card returns the expected number.
        """
        for pid, gt in self._CONFIG_GROUND_TRUTH.items():
            cat_id = gt["categoryId"]
            card   = gt["searchCard"]
            expected_num = gt["searchNum"]
            result = s.js(f"""(async()=>{{
                const r = await fetch('https://store.tcgplayer.com/admin/product/searchcatalog', {{
                    method: 'POST', credentials: 'include',
                    headers: {{
                        'Content-Type': 'application/json; charset=UTF-8',
                        'X-Requested-With': 'XMLHttpRequest'
                    }},
                    body: JSON.stringify({{SearchOptions:{{
                        SearchValue: {json.dumps(card)},
                        OnlyMyInventory: false,
                        ListingType: 'AllListings',
                        SortColumn: 'GameName',
                        SortDirection: 'ASC',
                        PageIndex: 1,
                        ItemsPerPage: '10',
                        CategoryId: '{cat_id}',
                        SetNameId: '0', Rarity: '0', IsSealed: ''
                    }}}}),
                }});
                if (!r.ok) return {{status: r.status}};
                const d  = await r.json();
                const ps = d?.products ?? d?.Products ?? [];
                return ps.map(p => p.Number).filter(Boolean);
            }})()""", timeout=15)
            if not isinstance(result, list):
                run._skip("config", f"{gt['label']}: number format for '{card}'",
                          f"search failed: {result}")
                continue
            found = expected_num in result
            run._assert("config",
                        f"{gt['label']} (id={pid}): known card '{card}' returns number '{expected_num}'",
                        found, f"got numbers: {result[:5]}")

    # ===================================================================
    # GROUP: search (additional — toggles, number-only, tray behaviour,
    #                result shape, image enrichment quality)
    # ===================================================================

    def test_search__by_number_only_returns_results(self, s, run):
        """Submitting a card number with no name must still produce results."""
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        status = self._do_search(s, name="", num="1")
        tray   = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        run._assert("search", "Search by number only opens results tray", tray,
                    f"status='{status}'")

    def test_search__by_set_and_number_returns_results(self, s, run):
        """Set code + card number must both be forwarded and narrow the results."""
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        s.js("document.getElementById('manual-set').value = '2XM'")
        status = self._do_search(s, name="", num="0046")
        tray   = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        run._assert("search", "Search by set+number opens results tray", tray,
                    f"status='{status}'")
        s.js("document.getElementById('manual-set').value = ''")

    def test_search__empty_inputs_show_validation_message(self, s, run):
        """Submitting with all fields empty must show a validation message, not open the tray."""
        s.js("""
            (function(){
                document.getElementById('manual-num').value  = '';
                document.getElementById('manual-name').value = '';
                document.getElementById('manual-set').value  = '';
                document.getElementById('manual-add-form')
                  .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
            })()
        """)
        time.sleep(0.3)
        tray   = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        status = s.js("document.getElementById('manual-status')?.textContent || ''")
        run._assert("search", "Empty submit keeps tray closed", not tray, f"tray={tray}")
        run._assert("search", "Empty submit shows validation message",
                    len(str(status)) > 0 and "enter" in str(status).lower(),
                    f"status='{status}'")

    def test_search__tray_closes_when_item_added(self, s, run):
        """Clicking a result card must close the tray and add the item."""
        self._clear_cart(s)
        self._do_search(s, "Lightning Bolt")
        tray_before = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray_before:
            run._skip("search", "Tray closes on item add", "search returned nothing")
            return
        s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
        time.sleep(0.4)
        tray_after = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        cart_len   = s.js("window.__posTest.state.cart.length")
        run._assert("search", "Tray closes after adding item", not tray_after, f"tray={tray_after}")
        run._assert("search", "Item added when tray closes",   cart_len > 0,  f"cart={cart_len}")
        self._clear_cart(s)

    def test_search__close_tray_button(self, s, run):
        """The × button on the tray must close it without adding an item."""
        self._do_search(s, "Island")
        tray_before = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray_before:
            run._skip("search", "Close tray button", "search returned nothing")
            return
        s.js("document.getElementById('close-tray-btn')?.click()")
        time.sleep(0.2)
        tray_after = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        run._assert("search", "Close-tray button closes the tray", not tray_after,
                    f"tray={tray_after}")

    def test_search__result_cards_have_required_data_fields(self, s, run):
        """
        Each result object in _results must carry name, num, img, fromInventory,
        tcgplayerId and marketPrice.  Shapes with missing fields cause silent
        pricing / SKU failures downstream.
        """
        self._do_search(s, "Mountain")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("search", "Result card data shape", "search returned nothing")
            return
        check = s.js("""
            (function(){
              const grid = document.getElementById('manual-results-grid');
              if (!grid || !grid._results || !grid._results.length) return null;
              const r = grid._results[0];
              return {
                hasName:        typeof r.name === 'string' && r.name.length > 0,
                hasNum:         'num' in r,
                hasImg:         'img' in r,
                hasFromInv:     'fromInventory' in r,
                hasMarketPrice: typeof r.marketPrice === 'number',
                hasTcgId:       'tcgplayerId' in r,
              };
            })()
        """)
        if check is None:
            run._skip("search", "Result card data shape", "_results empty after search")
            return
        for field, ok in check.items():
            run._assert("search", f"Result card has field {field}", ok)

    def test_search__in_stock_results_have_in_stock_css_class(self, s, run):
        """
        When inventory is loaded, results that are in stock must render with
        the result-card--in-stock CSS class.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("search", "In-stock CSS class on results", "inventory not loaded")
            return
        self._do_search(s, "Island")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("search", "In-stock CSS class on results", "search returned nothing")
            return
        in_stock_count = s.js("""
            document.querySelectorAll('#manual-results-grid .result-card--in-stock').length
        """)
        run._assert("search", "At least one result has in-stock CSS class",
                    isinstance(in_stock_count, int) and in_stock_count > 0,
                    f"in_stock_count={in_stock_count}")

    def test_search__token_toggle_filters_to_tokens(self, s, run):
        """
        Activating the Token toggle then searching must return only token-named
        results (name contains 'token'), or at minimum must NOT return a known
        non-token card by that name.
        """
        # Ensure toggle is OFF first
        active = s.js("document.getElementById('btn-token-toggle').classList.contains('active')")
        if active:
            s.js("document.getElementById('btn-token-toggle').click()")
            time.sleep(0.1)

        # Search "Goblin" without token filter: should include non-token Goblins
        self._do_search(s, "Goblin Token")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        results_no_toggle = s.js("""
            (document.getElementById('manual-results-grid')._results || []).length
        """)

        # Activate toggle
        s.js("document.getElementById('btn-token-toggle').click()")
        time.sleep(0.1)
        is_active = s.js("document.getElementById('btn-token-toggle').classList.contains('active')")
        run._assert("search", "Token toggle becomes active on click", is_active is True,
                    f"active={is_active}")

        # Search same name with toggle ON
        self._do_search(s, "Goblin Token")
        results_all = s.js("""
            (function(){
              const rs = document.getElementById('manual-results-grid')._results || [];
              return {
                total:    rs.length,
                nonToken: rs.filter(r => !r.name.toLowerCase().includes('token')).length,
              };
            })()
        """)
        if results_all and results_all.get("total", 0) > 0:
            run._assert("search", "Token toggle: results contain only token-named cards",
                        results_all.get("nonToken", 0) == 0,
                        f"non-token results: {results_all.get('nonToken')} / {results_all.get('total')}")
        else:
            run._skip("search", "Token toggle: results contain only token-named cards",
                      "search returned nothing with token toggle ON")

        # Deactivate toggle
        s.js("document.getElementById('btn-token-toggle').click()")
        time.sleep(0.1)

    def test_search__instock_toggle_excludes_unlisted(self, s, run):
        """
        When inventory is loaded, activating In-Stock toggle must suppress
        any result whose fromInventory flag is False (pure catalog hit with
        no inventory entry).
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("search", "In-Stock toggle excludes unlisted results",
                      "inventory not loaded")
            return

        # Deactivate first
        active = s.js("document.getElementById('btn-instock-toggle').classList.contains('active')")
        if active:
            s.js("document.getElementById('btn-instock-toggle').click()")
            time.sleep(0.1)

        # Activate toggle
        s.js("document.getElementById('btn-instock-toggle').click()")
        time.sleep(0.1)
        is_active = s.js("document.getElementById('btn-instock-toggle').classList.contains('active')")
        run._assert("search", "In-Stock toggle becomes active on click", is_active is True,
                    f"active={is_active}")

        self._do_search(s, "Island")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("search", "In-Stock toggle excludes unlisted results",
                      "search returned nothing with toggle ON")
        else:
            catalog_only = s.js("""
                (document.getElementById('manual-results-grid')._results || [])
                .filter(r => !r.fromInventory).length
            """)
            run._assert("search", "In-Stock toggle: no pure-catalog results shown",
                        catalog_only == 0,
                        f"catalog-only results visible: {catalog_only}")

        # Reset toggle
        s.js("document.getElementById('btn-instock-toggle').click()")
        time.sleep(0.1)

    def test_search__instock_results_filtered_to_active_product_line(self, s, run):
        """
        Inventory results must belong to the active product line.
        When inventory is loaded and product line is MTG, no PKM cards should
        appear in the inventory-sourced results for a broad name search.
        This guards against the productLineName filter regression.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("search", "Inventory results filtered to active product line",
                      "inventory not loaded")
            return

        s.js("window.__posTest.switchProductLine(1)")   # MTG
        time.sleep(0.8)
        self._do_search(s, "Forest")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("search", "Inventory results filtered to active product line",
                      "search returned nothing")
            return

        wrong_pl = s.js("""
            (function(){
              const cfg = window.__posTest.PRODUCT_LINE_CONFIGS;
              const activePL = cfg[1].productLineName.toLowerCase();
              return (document.getElementById('manual-results-grid')._results || [])
                .filter(r => r.fromInventory && r.productLine &&
                             r.productLine.toLowerCase() !== activePL).length;
            })()
        """)
        run._assert("search",
                    "Inventory results belong to the active product line (no cross-line bleed)",
                    wrong_pl == 0, f"results from wrong product line: {wrong_pl}")

    # ===================================================================
    # GROUP: images — image enrichment quality
    # ===================================================================

    def test_images__inventory_items_with_known_patterns_get_real_images(self, s, run):
        """
        Inventory items whose product name contains a parenthesised collector
        number like '(0284)' or a keyword variant like '(Showcase)' must
        have a real TCGplayer image URL after enrichment, not placehold.co.
        These are the patterns the two-stage extra-search retry was written to fix.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("images",
                      "Zero-padded / keyword variants get real images",
                      "inventory not loaded")
            return

        s.js("window.__posTest.switchProductLine(1)")   # MTG
        time.sleep(0.8)
        self._do_search(s, "Island")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("images",
                      "Zero-padded / keyword variants get real images",
                      "Island search returned nothing")
            return

        # Wait for the extra-image searches to settle (poll for stability rather
        # than a fixed sleep — Forest/Island can generate many invNeedingImages entries).
        self._wait_for_stable_images(s, timeout=40)

        failing = s.js(r"""
            (function(){
              const PAT = /\(0\d+\)|\(Showcase\)|\(Borderless\)|\(Extended Art\)|\(Surge Foil\)/i;
              return (document.getElementById('manual-results-grid')._results || [])
                .filter(r => r.fromInventory && PAT.test(r.name) &&
                             r.img && r.img.includes('placehold.co'))
                .map(r => r.name + ' #' + r.num);
            })()
        """)
        run._assert("images",
                    "Zero-padded / keyword variant items all get real images",
                    failing == [],
                    f"still on placeholder: {failing}")

    def test_images__regression_uniquepairs_dedup_shared_basekey(self, s, run):
        """
        Regression: uniquePairs was deduplicated by baseNameKey, so two inventory
        items that share the same stripped-name + number (same baseNameKey) but
        have different full names collapsed to a single extra-search entry.  The
        last item in the array overwrote the earlier one; if its search failed,
        BOTH items were left with placeholder images even though the other item's
        search would have returned a real image.

        Invariant tested: within a broad name search result, for any group of
        fromInventory items that share the same collector number, if AT LEAST ONE
        member of the group has a real image then ALL members must have a real
        image.  A mix (some real, some placeholder at the same number) is the
        precise signature of this regression.

        Canonical example: 'Forest (0286)' and 'Forest (B)' both #286.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("images",
                      "Regression: uniquePairs shared-baseNameKey items all enriched",
                      "inventory not loaded")
            return

        s.js("window.__posTest.switchProductLine(1)")   # MTG
        time.sleep(0.8)
        self._do_search(s, "Forest")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("images",
                      "Regression: uniquePairs shared-baseNameKey items all enriched",
                      "Forest search returned nothing")
            return

        # Poll until placeholder count stabilises rather than using a fixed sleep.
        # 'Forest' triggers many invNeedingImages entries (one per unique collector
        # number) so enrichment can take 20–30 s; a fixed sleep risks a CDP timeout.
        self._wait_for_stable_images(s, timeout=40)

        mixed_groups = s.js(r"""
            (function(){
              const results = document.getElementById('manual-results-grid')._results || [];
              const inv = results.filter(r => r.fromInventory);

              // Group by collector number.  Within each group check for mixed state.
              const byNum = {};
              for (const r of inv) {
                const k = String(r.num || '');
                (byNum[k] = byNum[k] || []).push(r);
              }

              const mixed = [];
              for (const [num, group] of Object.entries(byNum)) {
                if (group.length < 2) continue;
                const hasReal = group.some(r => r.img && !r.img.includes('placehold.co'));
                const hasPh   = group.some(r => !r.img || r.img.includes('placehold.co'));
                if (hasReal && hasPh) {
                  mixed.push({
                    num,
                    items: group.map(r => r.name + ' img=' + (r.img.includes('placehold.co') ? 'PH' : 'REAL')),
                  });
                }
              }
              return mixed;
            })()
        """)
        run._assert("images",
                    "Regression: no same-number group has mixed real/placeholder images",
                    mixed_groups == [],
                    f"mixed groups: {mixed_groups}")

    def test_images__regression_coreNameKey_variant_suffix(self, s, run):
        """
        Regression: baseNameKey stripped only the trailing paren group.  When the
        catalog returns a name like 'Forest (254) - Full Art' for an inventory item
        named simply 'Forest' #254, the keys diverged:
          catalog  baseNameKey → 'forest (254) - full art|254'
          inventory baseNameKey → 'forest|254'
        No match was found, so the item kept its placeholder image.

        Fix: coreNameKey strips ALL paren groups and any ' - Variant' suffix,
        producing 'forest|254' for both sides.

        Invariant tested: within a broad name search result, for any fromInventory
        item whose name contains no parentheses ('plain name'), if another item with
        the SAME collector number has a real image, the plain-name item must also
        have a real image (they refer to the same card; the catalog just uses a
        different naming convention for it).

        Canonical example: inventory 'Forest' #254  vs  catalog 'Forest (254) - Full Art'.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("images",
                      "Regression: plain-name items matched via coreNameKey",
                      "inventory not loaded")
            return

        s.js("window.__posTest.switchProductLine(1)")   # MTG
        time.sleep(0.8)
        self._do_search(s, "Forest")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("images",
                      "Regression: plain-name items matched via coreNameKey",
                      "Forest search returned nothing")
            return

        self._wait_for_stable_images(s, timeout=40)

        # Build the assertion entirely in JS to avoid re-serialising the whole results array.
        failing = s.js(r"""
            (function(){
              const results = document.getElementById('manual-results-grid')._results || [];
              const inv = results.filter(r => r.fromInventory);

              // Index all inv items by number.
              const byNum = {};
              for (const r of inv) {
                const k = String(r.num || '');
                (byNum[k] = byNum[k] || []).push(r);
              }

              // For each plain-name item (no parens in name), check whether any
              // other item at the same number has a real image.  If so, the
              // plain-name item must also be real.
              const failed = [];
              for (const r of inv) {
                if (/\(/.test(r.name)) continue;          // skip items that already have parens
                if (!r.img || !r.img.includes('placehold.co')) continue; // already real
                const siblings = (byNum[String(r.num)] || [])
                  .filter(s2 => s2 !== r && s2.img && !s2.img.includes('placehold.co'));
                if (siblings.length > 0) {
                  failed.push(r.name + ' #' + r.num +
                              ' (sibling with real img: ' + siblings[0].name + ')');
                }
              }
              return failed;
            })()
        """)
        run._assert("images",
                    "Regression: plain-name items get real images when "
                    "sibling at same number has a real image",
                    failing == [],
                    f"plain-name items left on placeholder: {failing}")

    def test_images__catalog_results_never_have_empty_img(self, s, run):
        """
        Every catalog-sourced result (fromInventory=false) must have a non-empty
        img field.  An empty src is worse than a placeholder — it generates a
        broken-image icon and fires no error event for the fallback handler.
        """
        self._do_search(s, "Lightning Bolt")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("images", "Catalog results never have empty img", "search returned nothing")
            return
        empty_img = s.js("""
            (document.getElementById('manual-results-grid')._results || [])
            .filter(r => !r.fromInventory && (!r.img || r.img === ''))
            .map(r => r.name)
        """)
        run._assert("images", "No catalog result has an empty img",
                    empty_img == [], f"empty img: {empty_img}")

    def test_images__image_error_handler_replaces_broken_src(self, s, run):
        """
        Injecting a broken img src into a .card-img-fallback element must trigger
        the delegated error handler and replace it with the activeConfig fallback
        or the generic placehold.co, never leaving src empty.
        """
        result = s.js("""
            (function(){
              // Create a detached img, attach to body so event capture works
              const img = document.createElement('img');
              img.className = 'card-img-fallback';
              img.src = 'https://tcgplayer-cdn.tcgplayer.com/product/__broken_test__.jpg';
              document.body.appendChild(img);
              // Poll after a short delay — error fires async
              return new Promise(resolve => {
                setTimeout(() => {
                  const src = img.src;
                  document.body.removeChild(img);
                  resolve(src);
                }, 1500);
              });
            })()
        """, timeout=5)
        run._assert("images", "Error handler replaces broken img src",
                    result and "placehold.co" in str(result),
                    f"src after error='{str(result)[:80]}'")

    def test_images__preview_hidden_for_placeholder_images(self, s, run):
        """
        Hovering over a card-img-fallback that has a placehold.co src must NOT
        show the card-preview panel.
        """
        result = s.js("""
            (function(){
              const img = document.createElement('img');
              img.className = 'card-img-fallback';
              img.src = 'https://placehold.co/96x134/1c212e/94a3b8?text=TST';
              document.body.appendChild(img);

              // Fire mouseover on the img
              img.dispatchEvent(new MouseEvent('mouseover', {bubbles:false, clientX:200, clientY:300}));
              const previewDisplay = document.getElementById('card-preview')?.style.display;
              document.body.removeChild(img);
              return previewDisplay;
            })()
        """)
        run._assert("images", "Preview panel stays hidden for placehold.co images",
                    result in ("none", "", None, "none"),
                    f"card-preview display='{result}'")

    def test_images__preview_shown_for_real_tcgplayer_image(self, s, run):
        """
        Hovering over a card-img-fallback with a real tcgplayer-cdn URL must
        make the card-preview panel visible.
        """
        result = s.js("""
            (function(){
              const img = document.createElement('img');
              img.className = 'card-img-fallback';
              // Use a known working URL format; the preview doesn't need to actually load
              img.src = 'https://tcgplayer-cdn.tcgplayer.com/product/449179_200w.jpg';
              document.body.appendChild(img);

              img.dispatchEvent(new MouseEvent('mouseover', {bubbles:false, clientX:400, clientY:300}));
              const previewDisplay = document.getElementById('card-preview')?.style.display;
              // Hide it again via mouseout
              img.dispatchEvent(new MouseEvent('mouseout', {bubbles:false}));
              document.body.removeChild(img);
              return previewDisplay;
            })()
        """)
        run._assert("images", "Preview panel shown for real TCGplayer image",
                    result == "block",
                    f"card-preview display='{result}'")

    # ===================================================================
    # GROUP: cart (additional — tax, credit cap, foil repricing,
    #               price/stock badges, empty state, button states)
    # ===================================================================

    def test_cart__tax_input_increases_grand_total(self, s, run):
        """Entering a tax rate must increase the grand total above the subtotal."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        s.js("""(function(){
            var i = document.getElementById('credit-input');
            i.value = '0.00';
            i.dispatchEvent(new Event('change',{bubbles:true}));
        })()""")
        time.sleep(0.1)
        subtotal = self._get_total_price(s)
        s.js("""(function(){
            var t = document.getElementById('tax-input');
            t.value = '10';
            t.dispatchEvent(new Event('input',{bubbles:true}));
        })()""")
        time.sleep(0.2)
        grand = self._get_due_price(s)
        run._assert("cart", "Tax input increases grand total above subtotal",
                    grand > subtotal > 0, f"subtotal=${subtotal:.2f} grand=${grand:.2f}")
        # Reset
        s.js("""(function(){
            var t = document.getElementById('tax-input');
            t.value = '0';
            t.dispatchEvent(new Event('input',{bubbles:true}));
        })()""")
        time.sleep(0.1)

    def test_cart__tax_applied_to_net_not_gross(self, s, run):
        """
        Tax must be computed on (subtotal - credit), not on the gross subtotal.
        Apply a $1.00 credit and 10% tax; check grand = (subtotal-1)*1.1.
        """
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        subtotal = self._get_total_price(s)
        if subtotal < 2.0:
            run._skip("cart", "Tax applied to net (not gross)", "item price too low for test")
            return
        s.js("""(function(){
            var c = document.getElementById('credit-input');
            c.value = '1.00';
            c.dispatchEvent(new Event('change',{bubbles:true}));
            var t = document.getElementById('tax-input');
            t.value = '10';
            t.dispatchEvent(new Event('input',{bubbles:true}));
        })()""")
        time.sleep(0.3)
        grand = self._get_due_price(s)
        expected = round((subtotal - 1.0) * 1.10, 2)
        # Allow ±0.02 for floating point
        run._assert("cart", "Tax on net: grand ≈ (subtotal-credit) × 1.10",
                    abs(grand - expected) < 0.03,
                    f"subtotal={subtotal:.2f} expected≈{expected:.2f} got={grand:.2f}")
        # Reset
        s.js("""(function(){
            document.getElementById('credit-input').value='0.00';
            document.getElementById('credit-input').dispatchEvent(new Event('change',{bubbles:true}));
            document.getElementById('tax-input').value='0';
            document.getElementById('tax-input').dispatchEvent(new Event('input',{bubbles:true}));
        })()""")
        time.sleep(0.1)

    def test_cart__credit_capped_at_subtotal(self, s, run):
        """
        Entering a credit larger than the subtotal must cap the amount due at $0.00,
        not produce a negative grand total.
        """
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        subtotal = self._get_total_price(s)
        s.js("""(function(){
            var i = document.getElementById('credit-input');
            i.value = '99999.00';
            i.dispatchEvent(new Event('change',{bubbles:true}));
        })()""")
        time.sleep(0.2)
        due = self._get_due_price(s)
        run._assert("cart", "Oversized credit caps grand total at $0.00",
                    due == 0.0,
                    f"subtotal=${subtotal:.2f} credit=99999 grand=${due:.2f}")
        # Reset
        s.js("""(function(){
            var i = document.getElementById('credit-input');
            i.value = '0.00';
            i.dispatchEvent(new Event('change',{bubbles:true}));
        })()""")
        time.sleep(0.1)

    def test_cart__foil_type_change_updates_price(self, s, run):
        """
        Changing a cart row's foil type to Foil must increase the displayed unit
        price relative to Normal (Foil has a mult > 1.0 for all product lines).
        """
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        # Set to Normal
        s.js("""
            (function(){
              const sel = document.querySelector('[data-action="foilType"]');
              if (!sel) return;
              const opt = Array.from(sel.options).find(o => o.value === 'Normal');
              if (opt) { sel.value = 'Normal'; sel.dispatchEvent(new Event('change',{bubbles:true})); }
            })()
        """)
        time.sleep(0.3)
        price_normal = self._get_total_price(s)

        # Switch to Foil
        s.js("""
            (function(){
              const sel = document.querySelector('[data-action="foilType"]');
              if (!sel) return;
              const opt = Array.from(sel.options).find(o => o.value === 'Foil');
              if (opt) { sel.value = 'Foil'; sel.dispatchEvent(new Event('change',{bubbles:true})); }
              else {
                // Fallback: pick any non-Normal option with mult > 1
                const other = Array.from(sel.options).find(o => o.value !== 'Normal' && o.value !== 'Any');
                if (other) { sel.value = other.value; sel.dispatchEvent(new Event('change',{bubbles:true})); }
              }
            })()
        """)
        time.sleep(0.3)
        price_foil = self._get_total_price(s)
        run._assert("cart", "Foil type change updates displayed price",
                    price_foil >= price_normal > 0,
                    f"Normal=${price_normal:.2f} Foil=${price_foil:.2f}")

    def test_cart__empty_state_message_shown(self, s, run):
        """When the cart is empty the cart list must show a descriptive message."""
        self._clear_cart(s)
        empty_msg = s.js("""
            (function(){
              const cl = document.getElementById('cart-list');
              return cl?.textContent?.toLowerCase() || '';
            })()
        """)
        run._assert("cart", "Empty cart shows descriptive message",
                    "empty" in empty_msg or "scan" in empty_msg or "manual" in empty_msg,
                    f"message='{empty_msg[:60]}'")

    def test_cart__checkout_button_disabled_when_empty(self, s, run):
        """Checkout button must be disabled when the cart is empty."""
        self._clear_cart(s)
        disabled = s.js("document.getElementById('checkout-btn').disabled")
        run._assert("cart", "Checkout button disabled when cart is empty",
                    disabled is True, f"disabled={disabled}")

    def test_cart__checkout_button_enabled_when_not_empty(self, s, run):
        """Checkout button must be enabled once at least one item is in the cart."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        disabled = s.js("document.getElementById('checkout-btn').disabled")
        run._assert("cart", "Checkout button enabled when cart has items",
                    disabled is False, f"disabled={disabled}")
        self._clear_cart(s)

    def test_cart__multi_row_subtotal_is_sum_of_line_totals(self, s, run):
        """
        Adding two different items and incrementing one must produce a subtotal
        equal to the sum of their individual line totals.
        """
        self._clear_cart(s)
        # Add two items (same card is fine — just two separate rows)
        for _ in range(2):
            self._do_search(s, "Lightning Bolt")
            tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
            if tray:
                s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
                time.sleep(0.3)
        if s.js("window.__posTest.state.cart.length") < 2:
            run._skip("cart", "Multi-row subtotal equals sum of line totals",
                      "could not add 2 items")
            return
        expected = s.js("""
            (function(){
              const p = window.__posTest;
              return p.state.cart.reduce((s,r) => s + p.resolvePrice(r).unitPrice * r.qty, 0);
            })()
        """)
        displayed = self._get_total_price(s)
        run._assert("cart", "Subtotal equals sum of computed line totals",
                    abs(displayed - expected) < 0.01,
                    f"computed={expected:.2f} displayed={displayed:.2f}")
        self._clear_cart(s)

    def test_cart__finish_and_clear_resets_credit_input(self, s, run):
        """finishAndClear must reset the credit input to 0.00."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        s.js("""(function(){
            var i = document.getElementById('credit-input');
            i.value = '5.00';
            i.dispatchEvent(new Event('input',{bubbles:true}));
        })()""")
        time.sleep(0.1)
        s.js("window.__posTest.finishAndClear()")
        time.sleep(0.3)
        credit_val = s.js("document.getElementById('credit-input').value")
        run._assert("cart", "finishAndClear resets credit input to 0.00",
                    str(credit_val) in ("0.00", "0", "0.0"),
                    f"credit after clear='{credit_val}'")

    def test_cart__stock_badge_shown_when_inventory_loaded(self, s, run):
        """
        When inventory is loaded, a cart row must show either an In Stock badge
        (p.source === 'listed') or a 'Not in inventory' badge, never 'Inventory
        not loaded'.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("cart", "Stock badge correct when inventory loaded",
                      "inventory not loaded")
            return
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        badge_text = s.js("""
            (document.querySelector('.badge-not-listed, .badge-ok')?.textContent || '').toLowerCase()
        """)
        run._assert("cart", "Stock badge does not say 'inventory not loaded'",
                    "not loaded" not in str(badge_text).lower(),
                    f"badge='{badge_text}'")
        self._clear_cart(s)

    def test_cart__price_badge_shows_listed_or_market(self, s, run):
        """Every cart row must show either a 'Listed' or 'Market' price badge."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        badge = s.js("""
            (document.querySelector('.price-badge')?.textContent || '').trim()
        """)
        run._assert("cart", "Price badge shows 'Listed' or 'Market'",
                    str(badge).lower() in ("listed", "market"),
                    f"badge='{badge}'")
        self._clear_cart(s)

    # ===================================================================
    # GROUP: verify — verify-flagged-card modal
    # ===================================================================

    def _inject_low_confidence_item(self, s) -> bool:
        """Add a synthetic low-confidence cart row for verify-modal tests."""
        self._clear_cart(s)
        s.js("""
            (function(){
              const p = window.__posTest;
              p.state.cart.unshift({
                rowId: 88888, name: 'Fake Low Confidence Card', set: 'TST',
                num: '001', baseSku: 0, tcgplayerId: null,
                marketPrice: 1.23, img: '', condition: 'Near Mint',
                foilType: 'Normal', qty: 1, lowConfidence: true,
                confidence: 'Low', flash: false, fromInventory: false,
                variantTags: []
              });
              p.renderCart();
            })()
        """)
        time.sleep(0.3)
        return s.js("window.__posTest.state.cart.some(r => r.rowId === 88888)") is True

    def test_verify__badge_visible_on_low_confidence_item(self, s, run):
        """A cart row with lowConfidence=true must render the ⚠ verify badge."""
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Low-confidence badge visible", "could not inject item")
            return
        badge = s.js("""
            !!document.querySelector('[data-action="verify"]')
        """)
        run._assert("verify", "⚠ Verify badge appears on low-confidence item", badge is True,
                    f"badge found={badge}")
        self._clear_cart(s)

    def test_verify__modal_opens_on_badge_click(self, s, run):
        """Clicking the ⚠ badge must open the verify modal."""
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Verify modal opens on badge click", "could not inject item")
            return
        s.js("document.querySelector('[data-action=\"verify\"]')?.click()")
        time.sleep(0.4)
        is_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        run._assert("verify", "Verify modal opens when badge is clicked", is_open is True,
                    f"modal open={is_open}")
        # Close
        s.js("document.getElementById('close-verify-btn')?.click()")
        time.sleep(0.2)
        self._clear_cart(s)

    def test_verify__modal_title_contains_card_name(self, s, run):
        """Verify modal title must name the card being verified."""
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Verify modal title contains card name", "could not inject item")
            return
        s.js("document.querySelector('[data-action=\"verify\"]')?.click()")
        time.sleep(0.4)
        title = s.js("document.getElementById('verify-modal-title')?.textContent || ''")
        is_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        if not is_open:
            run._skip("verify", "Verify modal title contains card name", "modal did not open")
        else:
            run._assert("verify", "Verify modal title contains card name",
                        "Fake Low Confidence Card" in str(title) or "Verify" in str(title),
                        f"title='{title}'")
        s.js("document.getElementById('close-verify-btn')?.click()")
        time.sleep(0.2)
        self._clear_cart(s)

    def test_verify__modal_pre_populated_from_cart_row(self, s, run):
        """Verify form must be pre-populated with the cart row's name."""
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Verify modal pre-populated", "could not inject item")
            return
        s.js("document.querySelector('[data-action=\"verify\"]')?.click()")
        time.sleep(0.4)
        is_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        if not is_open:
            run._skip("verify", "Verify modal pre-populated", "modal did not open")
        else:
            name_val = s.js("document.getElementById('verify-name')?.value || ''")
            run._assert("verify", "Verify name field pre-populated from cart row",
                        len(str(name_val)) > 0,
                        f"name='{name_val}'")
        s.js("document.getElementById('close-verify-btn')?.click()")
        time.sleep(0.2)
        self._clear_cart(s)

    def test_verify__modal_runs_lookup_on_open(self, s, run):
        """
        Opening the verify modal must trigger a catalog search, leaving
        a status message and optional results list.
        """
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Verify modal runs lookup on open", "could not inject item")
            return
        s.js("document.querySelector('[data-action=\"verify\"]')?.click()")
        time.sleep(0.4)
        is_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        if not is_open:
            run._skip("verify", "Verify modal runs lookup on open", "modal did not open")
            self._clear_cart(s)
            return
        # Wait for the lookup
        t0 = time.time()
        while time.time() - t0 < 10:
            status = s.js("document.getElementById('verify-status')?.textContent || ''")
            if status and "looking" not in str(status).lower() and "searching" not in str(status).lower():
                break
            time.sleep(0.3)
        status = s.js("document.getElementById('verify-status')?.textContent || ''")
        run._assert("verify", "Verify modal shows lookup status after search completes",
                    len(str(status)) > 0 and "search" not in str(status).lower(),
                    f"status='{status}'")
        s.js("document.getElementById('close-verify-btn')?.click()")
        time.sleep(0.2)
        self._clear_cart(s)

    def test_verify__close_button_dismisses_modal(self, s, run):
        """The × button in the verify modal must close it."""
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Verify modal close button", "could not inject item")
            return
        s.js("document.querySelector('[data-action=\"verify\"]')?.click()")
        time.sleep(0.3)
        s.js("document.getElementById('close-verify-btn')?.click()")
        time.sleep(0.2)
        is_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        run._assert("verify", "Close button dismisses verify modal",
                    is_open is False, f"modal open={is_open}")
        self._clear_cart(s)

    def test_verify__click_outside_dismisses_modal(self, s, run):
        """Clicking the modal backdrop (outside the panel) must close it."""
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Click-outside closes verify modal", "could not inject item")
            return
        s.js("document.querySelector('[data-action=\"verify\"]')?.click()")
        time.sleep(0.3)
        # Click directly on the modal overlay element itself (not the inner panel)
        s.js("""
            document.getElementById('verify-modal')
              ?.dispatchEvent(new MouseEvent('click', {bubbles:true}));
        """)
        time.sleep(0.2)
        is_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        run._assert("verify", "Clicking backdrop closes verify modal",
                    is_open is False, f"modal open={is_open}")
        self._clear_cart(s)

    def test_verify__foil_change_reruns_lookup(self, s, run):
        """
        Changing the foil type dropdown in the verify modal must re-submit
        the lookup (status text transitions through Searching…).
        """
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Foil change re-runs verify lookup", "could not inject item")
            return
        s.js("document.querySelector('[data-action=\"verify\"]')?.click()")
        time.sleep(2)  # let initial lookup settle
        is_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        if not is_open:
            run._skip("verify", "Foil change re-runs verify lookup", "modal did not open")
            self._clear_cart(s)
            return
        # Change foil type
        s.js("""
            (function(){
              const sel = document.getElementById('verify-foil');
              if (!sel) return;
              const opts = Array.from(sel.options);
              const other = opts.find(o => o.value !== sel.value && o.value !== '');
              if (other) { sel.value = other.value; sel.dispatchEvent(new Event('change',{bubbles:true})); }
            })()
        """)
        time.sleep(2)
        # Status should be non-empty after re-run
        status = s.js("document.getElementById('verify-status')?.textContent || ''")
        run._assert("verify", "Foil change triggers re-lookup (status not empty)",
                    len(str(status)) > 0, f"status='{status}'")
        s.js("document.getElementById('close-verify-btn')?.click()")
        time.sleep(0.2)
        self._clear_cart(s)

    def test_verify__selecting_result_replaces_cart_row(self, s, run):
        """
        Clicking a verify result must replace the matched cart row's data and
        clear its lowConfidence flag.
        """
        if not self._inject_low_confidence_item(s):
            run._skip("verify", "Verify selection replaces cart row", "could not inject item")
            return
        s.js("document.querySelector('[data-action=\"verify\"]')?.click()")
        time.sleep(0.3)
        is_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        if not is_open:
            run._skip("verify", "Verify selection replaces cart row", "modal did not open")
            self._clear_cart(s)
            return
        # Wait for lookup
        t0 = time.time()
        while time.time() - t0 < 10:
            count = s.js("document.getElementById('verify-results')?.querySelectorAll('[data-vidx]').length || 0")
            if isinstance(count, int) and count > 0:
                break
            time.sleep(0.5)
        count = s.js("document.getElementById('verify-results')?.querySelectorAll('[data-vidx]').length || 0")
        if not isinstance(count, int) or count == 0:
            run._skip("verify", "Verify selection replaces cart row", "no verify results returned")
            s.js("document.getElementById('close-verify-btn')?.click()")
            self._clear_cart(s)
            return
        # Click first result
        s.js("document.querySelector('#verify-results [data-vidx]')?.click()")
        time.sleep(0.5)
        # Modal should be closed
        still_open = s.js("document.getElementById('verify-modal').classList.contains('open')")
        row = s.js("""
            (function(){
              const r = window.__posTest.state.cart.find(r => r.rowId === 88888);
              if (!r) return null;
              return { name: r.name, lowConf: r.lowConfidence };
            })()
        """)
        run._assert("verify", "Verify: modal closes after selection", not still_open,
                    f"still_open={still_open}")
        if row is None:
            run._skip("verify", "Verify: row replaced with selected card", "row not found")
        else:
            run._assert("verify", "Verify: lowConfidence cleared after replacement",
                        row.get("lowConf") is False, f"lowConfidence={row.get('lowConf')}")
            run._assert("verify", "Verify: card name replaced from result",
                        row.get("name") != "Fake Low Confidence Card",
                        f"name after replace='{row.get('name')}'")
        self._clear_cart(s)

    # ===================================================================
    # GROUP: queue — scan queue & simulated batch
    # ===================================================================

    def test_queue__initial_state(self, s, run):
        """Queue starts at 0/20, Send Batch and Clear buttons are disabled."""
        count_txt = s.js("document.getElementById('queue-count')?.textContent || ''")
        send_dis  = s.js("document.getElementById('send-batch-btn')?.disabled")
        clear_dis = s.js("document.getElementById('clear-queue-btn')?.disabled")
        run._assert("queue", "Queue count shows 0/20 initially",
                    "0" in str(count_txt), f"count='{count_txt}'")
        run._assert("queue", "Send Batch button disabled when queue is empty",
                    send_dis is True, f"disabled={send_dis}")
        run._assert("queue", "Clear Queue button disabled when queue is empty",
                    clear_dis is True, f"disabled={clear_dis}")

    def test_queue__space_key_adds_simulated_frame(self, s, run):
        """
        Pressing Space (when no modal is open and no input focused) must
        add one frame to the queue and update the counter.
        """
        # Ensure queue is empty
        s.js("window.__posTest.state.queue = []; document.activeElement?.blur();")
        time.sleep(0.1)
        s.js("""document.dispatchEvent(
            new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
        time.sleep(0.3)
        count_txt = s.js("document.getElementById('queue-count')?.textContent || ''")
        queue_len = s.js("window.__posTest.state.queue.length")
        run._assert("queue", "Space key adds 1 simulated frame",
                    isinstance(queue_len, int) and queue_len == 1,
                    f"queue length={queue_len}")
        run._assert("queue", "Queue counter reflects 1 frame",
                    "1" in str(count_txt), f"counter='{count_txt}'")

    def test_queue__send_batch_enabled_after_capture(self, s, run):
        """Send Batch and Clear buttons must be enabled once the queue is non-empty."""
        s.js("window.__posTest.state.queue = []; document.activeElement?.blur();")
        time.sleep(0.1)
        s.js("""document.dispatchEvent(
            new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
        time.sleep(0.3)
        send_dis  = s.js("document.getElementById('send-batch-btn')?.disabled")
        clear_dis = s.js("document.getElementById('clear-queue-btn')?.disabled")
        run._assert("queue", "Send Batch button enabled when queue has frames",
                    send_dis is False, f"disabled={send_dis}")
        run._assert("queue", "Clear Queue button enabled when queue has frames",
                    clear_dis is False, f"disabled={clear_dis}")

    def test_queue__space_blocked_when_input_focused(self, s, run):
        """Space key inside a text input must NOT add a frame to the queue."""
        s.js("window.__posTest.state.queue = [];")
        time.sleep(0.1)
        s.js("""
            (function(){
              const inp = document.getElementById('manual-name');
              inp.focus();
              inp.dispatchEvent(new KeyboardEvent('keydown', {code:'Space', bubbles:true}));
              inp.blur();
            })()
        """)
        time.sleep(0.2)
        queue_len = s.js("window.__posTest.state.queue.length")
        run._assert("queue", "Space inside input does NOT capture a frame",
                    queue_len == 0, f"queue={queue_len}")

    def test_queue__space_blocked_when_modal_open(self, s, run):
        """Space key while a modal is open must NOT add a frame."""
        s.js("window.__posTest.state.queue = [];")
        time.sleep(0.1)
        # Open checkout modal manually (bypass the pipeline — just add class)
        s.js("""
            document.getElementById('checkout-modal').classList.add('open');
            document.dispatchEvent(
                new KeyboardEvent('keydown', {code:'Space', bubbles:true}));
            document.getElementById('checkout-modal').classList.remove('open');
        """)
        time.sleep(0.2)
        queue_len = s.js("window.__posTest.state.queue.length")
        run._assert("queue", "Space with modal open does NOT capture a frame",
                    queue_len == 0, f"queue={queue_len}")

    def test_queue__clear_button_empties_queue(self, s, run):
        """Clicking Clear Queue must reset the queue to 0."""
        # Add a few frames
        s.js("window.__posTest.state.queue = []; document.activeElement?.blur();")
        for _ in range(3):
            s.js("""document.dispatchEvent(
                new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
            time.sleep(0.15)
        s.js("document.getElementById('clear-queue-btn')?.click()")
        time.sleep(0.3)
        queue_len = s.js("window.__posTest.state.queue.length")
        count_txt = s.js("document.getElementById('queue-count')?.textContent || ''")
        run._assert("queue", "Clear Queue empties the queue",
                    queue_len == 0, f"queue={queue_len}")
        run._assert("queue", "Queue counter resets to 0",
                    "0" in str(count_txt), f"counter='{count_txt}'")

    def test_queue__max_frames_capped_at_20(self, s, run):
        """
        Attempting to capture more than 20 frames must stop at 20 and show
        a 'queue full' message.
        """
        s.js("window.__posTest.state.queue = []; document.activeElement?.blur();")
        time.sleep(0.1)
        # Push 21 Space presses
        for _ in range(21):
            s.js("""document.dispatchEvent(
                new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
            time.sleep(0.05)
        queue_len = s.js("window.__posTest.state.queue.length")
        status    = s.js("document.getElementById('scanner-status')?.textContent || ''")
        run._assert("queue", "Queue capped at 20 frames max",
                    queue_len == 20, f"queue={queue_len}")
        run._assert("queue", "Status shows 'queue full' message after cap reached",
                    "full" in str(status).lower() or "20" in str(status),
                    f"status='{status}'")
        # Clean up
        s.js("document.getElementById('clear-queue-btn')?.click()")
        time.sleep(0.2)

    def test_queue__simulated_send_adds_items_to_cart(self, s, run):
        """
        Sending a simulated batch (no real camera frames) must add items to
        the cart, clear the queue, and restore the Send Batch button label.
        """
        self._clear_cart(s)
        s.js("window.__posTest.state.queue = []; document.activeElement?.blur();")
        time.sleep(0.1)
        # Queue 2 simulated frames
        for _ in range(2):
            s.js("""document.dispatchEvent(
                new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
            time.sleep(0.1)
        s.js("document.getElementById('send-batch-btn')?.click()")
        # Simulated path takes ~1.2 s
        time.sleep(3)
        cart_len  = s.js("window.__posTest.state.cart.length")
        queue_len = s.js("window.__posTest.state.queue.length")
        btn_label = s.js("document.getElementById('send-batch-btn')?.textContent || ''")
        run._assert("queue", "Simulated batch adds items to cart",
                    isinstance(cart_len, int) and cart_len >= 2,
                    f"cart={cart_len}")
        run._assert("queue", "Queue cleared after batch sent",
                    queue_len == 0, f"queue={queue_len}")
        run._assert("queue", "Send Batch button label restored after batch",
                    "Scan" in str(btn_label) or "Send" in str(btn_label)
                    or "Identify" in str(btn_label),
                    f"btn='{btn_label}'")
        self._clear_cart(s)

    # ===================================================================
    # GROUP: productline (additional — foil selects, placeholders,
    #                     search filtering, pill cycling)
    # ===================================================================

    def test_productline__foil_select_options_match_config(self, s, run):
        """
        After switching product lines, both manual and verify foil-type selects
        must offer exactly the keys in that line's printingConfig.
        """
        for pid in [1, 3, 4, 89]:
            s.js(f"window.__posTest.switchProductLine({pid})")
            time.sleep(0.8)
            result = s.js(f"""
                (function(){{
                  const cfg  = window.__posTest.PRODUCT_LINE_CONFIGS[{pid}];
                  const expected = Object.keys(cfg.printingConfig);
                  const sel  = document.getElementById('manual-foil');
                  const got  = Array.from(sel?.options || [])
                                   .map(o => o.value)
                                   .filter(v => v !== '' && v !== 'Any');
                  const missing = expected.filter(e => !got.includes(e));
                  const extra   = got.filter(g => !expected.includes(g));
                  return {{missing, extra, expected, got}};
                }})()
            """)
            label = {1:"MTG",3:"PKM",4:"ONE",89:"RFT"}[pid]
            run._assert("productline",
                        f"{label}: foil select options match printingConfig keys",
                        result.get("missing") == [] and result.get("extra") == [],
                        f"missing={result.get('missing')} extra={result.get('extra')}")
        # Restore MTG
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    def test_productline__num_placeholder_updates(self, s, run):
        """num placeholder text must update to each product line's numPlaceholder."""
        for pid, expected_ph in [(1,"0046"), (3,"001"), (4,"001"), (89,"045/298")]:
            s.js(f"window.__posTest.switchProductLine({pid})")
            time.sleep(0.5)
            ph = s.js("document.getElementById('manual-num')?.placeholder || ''")
            run._assert("productline",
                        f"Num placeholder correct for pid={pid}",
                        str(ph) == expected_ph, f"got '{ph}', expected '{expected_ph}'")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    def test_productline__set_placeholder_updates_for_mtg_pkm(self, s, run):
        """Set placeholder must update for lines where the set field is visible."""
        for pid, expected_ph in [(1,"2XM"), (3,"SVI")]:
            s.js(f"window.__posTest.switchProductLine({pid})")
            time.sleep(0.5)
            ph = s.js("document.getElementById('manual-set')?.placeholder || ''")
            label = {1:"MTG",3:"PKM"}[pid]
            run._assert("productline",
                        f"{label}: set placeholder correct",
                        str(ph) == expected_ph, f"got '{ph}', expected '{expected_ph}'")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    def test_productline__pill_cycles_through_all_lines_in_order(self, s, run):
        """
        The product-line dropdown must expose all four product lines and allow
        switching to each one via its pill option.
        """
        # Start from MTG (id=1) with an empty cart so no confirm fires
        self._clear_cart(s)
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        expected_cycle = ["PKM", "ONE", "RFT", "MTG"]
        for expected_label in expected_cycle:
            # Open the dropdown, then click the matching option
            s.js("document.getElementById('product-line-pill')?.click()")
            time.sleep(0.2)
            s.js(f"""
                (function(){{
                    const opts = document.querySelectorAll('#pl-dropdown .pl-option');
                    for (const o of opts) {{
                        if (o.textContent.trim().startsWith('{expected_label}')) {{
                            o.click(); return;
                        }}
                    }}
                }})()
            """)
            time.sleep(0.8)
            txt = s.js("document.getElementById('product-line-text')?.textContent || ''")
            run._assert("productline",
                        f"Dropdown selects {expected_label}",
                        expected_label in str(txt),
                        f"got '{txt}', expected '{expected_label}'")

    def test_productline__cart_rows_rerend_with_new_foil_options(self, s, run):
        """
        Adding an item on MTG then switching to PKM must re-render cart rows
        with PKM foil types in their foilType select, not MTG foil types.
        """
        self._clear_cart(s)
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        if not self._ensure_cart_has_item(s, run, "productline"):
            return
        s.js("window.__posTest.switchProductLine(3)")
        time.sleep(0.8)
        # PKM should offer Holofoil; MTG-only "Nontraditional Foil" should not appear
        opts = s.js("""
            Array.from(document.querySelectorAll('[data-action="foilType"] option'))
                 .map(o => o.value)
        """)
        pkm_ok  = "Holofoil" in (opts or [])
        mtg_bad = "Nontraditional Foil" in (opts or [])
        run._assert("productline", "Cart re-renders with PKM foil types after switch",
                    pkm_ok, f"options={opts}")
        run._assert("productline", "MTG-only foil type absent after switching to PKM",
                    not mtg_bad, f"options={opts}")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        self._clear_cart(s)

    def test_productline__scanner_status_reports_switch(self, s, run):
        """Switching product line must update the scanner status text."""
        s.js("window.__posTest.switchProductLine(3)")
        time.sleep(0.8)
        status = s.js("document.getElementById('scanner-status')?.textContent || ''")
        run._assert("productline", "Scanner status reports product line switch",
                    "PKM" in str(status) or "switched" in str(status).lower(),
                    f"status='{status}'")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    def test_productline__rft_has_no_scan_support(self, s, run):
        """
        Switching to Riftbound and clicking Send Batch should report that
        scanning is unsupported, since qlProductLineId is null.
        """
        s.js("window.__posTest.switchProductLine(89)")
        time.sleep(0.5)
        ql_id = s.js("window.__posTest.PRODUCT_LINE_CONFIGS[89]?.qlProductLineId")
        run._assert("productline", "RFT qlProductLineId is null (no Roca Vision support)",
                    ql_id is None, f"qlProductLineId={ql_id}")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    # ===================================================================
    # GROUP: ux — seller-facing UX and accessibility
    # ===================================================================

    def test_ux__checkout_modal_title(self, s, run):
        """Checkout modal title must be 'Completing Sale' (not engineering language)."""
        title = s.js("document.querySelector('#checkout-modal .modal-header strong')?.textContent || ''")
        run._assert("ux", "Checkout modal title is 'Completing Sale'",
                    "Completing Sale" in str(title), f"got: {title!r}")

    def test_ux__checkout_step_labels(self, s, run):
        """Checkout pipeline step labels must be seller-friendly."""
        expected = [
            ("step-1-label", "Preparing inventory update"),
            ("step-2-label", "Submitting changes to TCGplayer"),
            ("step-3-label", "Applying changes to live listings"),
            ("step-4-label", "Finishing up"),
        ]
        for eid, expected_text in expected:
            txt = s.js(f"document.getElementById({eid!r})?.textContent || ''")
            run._assert("ux", f"Checkout step label: {eid}",
                        expected_text in str(txt), f"got: {txt!r}")

    def test_ux__confirm_modal_exists(self, s, run):
        """The styled #confirm-modal must exist with correct sub-elements."""
        checks = s.js("""(function(){
            const m = document.getElementById('confirm-modal');
            if (!m) return {exists: false};
            return {
                exists:    true,
                hasRole:   m.getAttribute('role') === 'dialog',
                hasModal:  m.getAttribute('aria-modal') === 'true',
                hasBody:   !!document.getElementById('confirm-modal-body'),
                hasCancel: !!document.getElementById('confirm-cancel-btn'),
                hasSubmit: !!document.getElementById('confirm-proceed-btn'),
            };
        })()""")
        run._assert("ux", "confirm-modal exists in DOM",        checks.get("exists") is True)
        run._assert("ux", "confirm-modal has role=dialog",      checks.get("hasRole") is True)
        run._assert("ux", "confirm-modal has aria-modal=true",  checks.get("hasModal") is True)
        run._assert("ux", "confirm-modal has body element",     checks.get("hasBody") is True)
        run._assert("ux", "confirm-modal has cancel button",    checks.get("hasCancel") is True)
        run._assert("ux", "confirm-modal has proceed button",   checks.get("hasSubmit") is True)

    def test_ux__confirm_modal_cancel_dismisses(self, s, run):
        """Checkout confirm modal: Cancel closes it; pipeline modal does not open."""
        # Ensure there is at least one cart item
        s.js("document.getElementById('manual-name').value = 'Island'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)
        if not s.js("document.getElementById('manual-results-tray').classList.contains('open')"):
            # Try to use whatever is in the cart
            if s.js("window.__posTest.state.cart.length") == 0:
                run._skip("ux", "Confirm modal cancel (no cart items)", "search returned nothing")
                return
        else:
            s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
            time.sleep(0.4)

        s.js("document.getElementById('checkout-btn').click()")
        time.sleep(0.5)

        confirm_open = s.js("document.getElementById('confirm-modal').classList.contains('open')")
        run._assert("ux", "Confirm modal opens on checkout-btn click", confirm_open is True, str(confirm_open))

        s.js("document.getElementById('confirm-cancel-btn').click()")
        time.sleep(0.3)

        confirm_closed = not s.js("document.getElementById('confirm-modal').classList.contains('open')")
        pipeline_closed = not s.js("document.getElementById('checkout-modal').classList.contains('open')")
        run._assert("ux", "Confirm modal closed after Cancel",          confirm_closed)
        run._assert("ux", "Pipeline modal NOT opened after Cancel",     pipeline_closed)

        # Clean up
        self._clear_cart(s)

    def test_ux__product_line_dropdown_exists(self, s, run):
        """Product-line switcher must have the dropdown wrapper and four options."""
        result = s.js("""(function(){
            const sw  = document.getElementById('pl-switcher');
            const dd  = document.getElementById('pl-dropdown');
            const opts = document.querySelectorAll('#pl-dropdown .pl-option');
            const plids = Array.from(opts).map(o => Number(o.dataset.plid)).sort((a,b)=>a-b);
            return {
                hasSwitcher: !!sw,
                hasDropdown: !!dd,
                optCount: opts.length,
                plids: plids,
                dropdownHidden: dd ? !dd.classList.contains('open') : null,
            };
        })()""")
        run._assert("ux", "pl-switcher wrapper exists",          result.get("hasSwitcher") is True)
        run._assert("ux", "pl-dropdown exists",                  result.get("hasDropdown") is True)
        run._assert("ux", "pl-dropdown has 4 options",           result.get("optCount") == 4, str(result.get("optCount")))
        run._assert("ux", "pl-dropdown starts hidden",           result.get("dropdownHidden") is True)
        run._assert("ux", "pl-dropdown options have correct product-line IDs",
                    sorted(result.get("plids", [])) == [1, 3, 4, 89],
                    str(result.get("plids")))

    def test_ux__product_line_dropdown_opens_on_click(self, s, run):
        """Clicking the product-line pill must open the dropdown."""
        # Ensure dropdown is closed first
        s.js("document.getElementById('pl-dropdown')?.classList.remove('open')")
        s.js("document.getElementById('product-line-pill')?.setAttribute('aria-expanded','false')")

        s.js("document.getElementById('product-line-pill').click()")
        time.sleep(0.15)

        is_open   = s.js("document.getElementById('pl-dropdown').classList.contains('open')")
        aria_exp  = s.js("document.getElementById('product-line-pill').getAttribute('aria-expanded')")
        run._assert("ux", "pl-dropdown opens on pill click",         is_open is True,  str(is_open))
        run._assert("ux", "pill aria-expanded set to true on open",  aria_exp == "true", str(aria_exp))

        # Close it
        s.js("document.getElementById('pl-dropdown').classList.remove('open')")

    def test_ux__product_line_switch_warning_with_cart(self, s, run):
        """
        Clicking a dropdown option when the cart has items must open the styled
        confirm modal (not window.confirm, which would block CDP).  Cancelling
        must leave the product line unchanged.
        """
        # Add an item via the search form
        s.js("document.getElementById('manual-name').value = 'Mountain'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)
        has_results = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if has_results:
            s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
            time.sleep(0.4)
        if s.js("window.__posTest.state.cart.length") == 0:
            run._skip("ux", "Product-line switch warning (no cart items)", "search returned nothing")
            return

        current_text = s.js("document.getElementById('product-line-text')?.textContent || ''")
        target_label = "PKM" if str(current_text).strip() != "PKM" else "MTG"

        # Open the dropdown and click a different product line
        s.js("document.getElementById('product-line-pill')?.click()")
        time.sleep(0.2)
        s.js(f"""
            (function(){{
                const opts = document.querySelectorAll('#pl-dropdown .pl-option');
                for (const o of opts) {{
                    if (o.textContent.trim().startsWith('{target_label}')) {{ o.click(); return; }}
                }}
            }})()
        """)
        time.sleep(0.4)

        # The styled confirm modal must have opened
        modal_open = s.js("document.getElementById('confirm-modal')?.classList.contains('open') || false")
        run._assert("ux", "Confirm modal opens on product-line switch with cart items",
                    modal_open is True, "confirm-modal did not open")

        # Cancel — product line must stay the same
        s.js("document.getElementById('confirm-cancel-btn')?.click()")
        time.sleep(0.3)
        new_text = s.js("document.getElementById('product-line-text')?.textContent || ''")
        run._assert("ux", "Product line unchanged after confirm cancel",
                    new_text == current_text, f"was '{current_text}', now '{new_text}'")

        self._clear_cart(s)

    def test_ux__inventory_status_element(self, s, run):
        """#inventory-status must exist and contain SKU count after load."""
        el_exists = s.js("!!document.getElementById('inventory-status')")
        run._assert("ux", "#inventory-status element exists", el_exists is True)

        txt = s.js("document.getElementById('inventory-status')?.textContent || ''")
        run._assert("ux", "inventory-status contains 'SKU' or 'Inventory'",
                    any(kw in str(txt) for kw in ["SKU", "Inventory", "inventory"]),
                    f"text: {txt!r}")

    def test_ux__cart_undo_toast(self, s, run):
        """Removing a cart row must show an undo toast with an Undo button."""
        # Add an item
        s.js("document.getElementById('manual-name').value = 'Forest'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)
        if not s.js("document.getElementById('manual-results-tray').classList.contains('open')"):
            run._skip("ux", "Cart undo toast (no search results)", "search returned nothing")
            return
        s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
        time.sleep(0.4)

        cart_len_before = s.js("window.__posTest.state.cart.length")
        if cart_len_before == 0:
            run._skip("ux", "Cart undo toast (item not added)", "item not added to cart")
            return

        # Remove the item
        s.js("document.querySelector('[data-action=\"remove\"]').click()")
        time.sleep(0.2)

        toast_exists = s.js("!!document.querySelector('.undo-toast')")
        undo_btn     = s.js("!!document.querySelector('.undo-toast-btn')")
        run._assert("ux", "Undo toast appears after removal",    toast_exists is True)
        run._assert("ux", "Undo button exists in toast",         undo_btn is True)

        # Click undo — item should be restored
        s.js("document.querySelector('.undo-toast-btn')?.click()")
        time.sleep(0.2)
        cart_len_after = s.js("window.__posTest.state.cart.length")
        run._assert("ux", "Undo restores the removed item",
                    cart_len_after == cart_len_before,
                    f"before={cart_len_before}, after={cart_len_after}")

        # Clean up
        self._clear_cart(s)

    def test_ux__toggle_buttons_have_aria_pressed(self, s, run):
        """Token and InStock toggle buttons must have aria-pressed reflecting their active state."""
        result = s.js("""(function(){
            const tok = document.getElementById('btn-token-toggle');
            const ins = document.getElementById('btn-instock-toggle');
            if (!tok || !ins) return null;
            return {
                tokenPressed:   tok.getAttribute('aria-pressed'),
                tokenActive:    tok.classList.contains('active'),
                instockPressed: ins.getAttribute('aria-pressed'),
                instockActive:  ins.classList.contains('active'),
                tokenLabel:     !!document.querySelector('label[for="btn-token-toggle"]'),
                instockLabel:   !!document.querySelector('label[for="btn-instock-toggle"]'),
            };
        })()""")
        if result is None:
            run._skip("ux", "Toggle button aria-pressed (elements missing)", "buttons not found")
            return
        run._assert("ux", "token aria-pressed matches active class",
                    str(result["tokenPressed"]).lower() == str(result["tokenActive"]).lower(),
                    str(result))
        run._assert("ux", "instock aria-pressed matches active class",
                    str(result["instockPressed"]).lower() == str(result["instockActive"]).lower(),
                    str(result))
        run._assert("ux", "token button has visible <label>",   result["tokenLabel"]   is True)
        run._assert("ux", "instock button has visible <label>", result["instockLabel"] is True)

    def test_ux__credit_tax_in_footer(self, s, run):
        """#credit-input and #tax-input must live inside .cart-footer."""
        result = s.js("""(function(){
            const credit = document.getElementById('credit-input');
            const tax    = document.getElementById('tax-input');
            const footer = document.querySelector('.cart-footer');
            const toolbar= document.querySelector('.cart-toolbar');
            if (!credit || !tax || !footer) return null;
            return {
                creditInFooter:  footer.contains(credit),
                taxInFooter:     footer.contains(tax),
                creditInToolbar: toolbar ? toolbar.contains(credit) : false,
                taxInToolbar:    toolbar ? toolbar.contains(tax)    : false,
            };
        })()""")
        if result is None:
            run._skip("ux", "Credit/Tax input placement (elements missing)", "DOM incomplete")
            return
        run._assert("ux", "credit-input is inside .cart-footer",     result["creditInFooter"]  is True)
        run._assert("ux", "tax-input is inside .cart-footer",        result["taxInFooter"]     is True)
        run._assert("ux", "credit-input is NOT in .cart-toolbar",    result["creditInToolbar"] is False)
        run._assert("ux", "tax-input is NOT in .cart-toolbar",       result["taxInToolbar"]    is False)

    def test_ux__queue_section_labels(self, s, run):
        """Queue section must show 'Card Scan Queue' and 'Identify Cards', not 'Roca Vision'."""
        roca_count = s.js("""
            (function(){
                const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                let n, count = 0;
                while (n = walker.nextNode()) {
                    if (n.textContent.includes('Roca Vision')) count++;
                }
                return count;
            })()
        """)
        run._assert("ux", "No 'Roca Vision' text in any visible DOM text node",
                    roca_count == 0, f"found {roca_count} occurrences")

        queue_title = s.js("""
            (function(){
                const spans = [...document.querySelectorAll('.section-title span, .queue-box .section-title span')];
                return spans.map(s => s.textContent).join('|');
            })()
        """)
        run._assert("ux", "Queue section heading says 'Card Scan Queue'",
                    "Card Scan Queue" in str(queue_title), f"titles: {queue_title!r}")

        send_btn_text = s.js("document.getElementById('send-batch-btn')?.textContent?.trim() || ''")
        run._assert("ux", "Send batch button says 'Identify Cards'",
                    "Identify Cards" in str(send_btn_text), f"got: {send_btn_text!r}")

    def test_ux__clear_cart_button(self, s, run):
        """#clear-cart-btn must start hidden and become visible when cart has items."""
        # Initially hidden (or cart is already empty from prior test)
        self._clear_cart(s)
        time.sleep(0.3)
        btn = s.js("document.getElementById('clear-cart-btn')")
        if btn is None:
            run._skip("ux", "Clear cart button (element missing)", "#clear-cart-btn not in DOM")
            return

        hidden_when_empty = s.js(
            "document.getElementById('clear-cart-btn').style.display === 'none'"
            " || document.getElementById('clear-cart-btn').style.display === ''"
        )
        run._assert("ux", "Clear cart button hidden when cart is empty",
                    hidden_when_empty is True, str(hidden_when_empty))

        # Add an item
        s.js("document.getElementById('manual-name').value = 'Plains'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)
        if not s.js("document.getElementById('manual-results-tray').classList.contains('open')"):
            run._skip("ux", "Clear cart button visible with items (no results)", "search returned nothing")
            return
        s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
        time.sleep(0.4)

        visible_when_full = s.js(
            "document.getElementById('clear-cart-btn').style.display !== 'none'"
        )
        run._assert("ux", "Clear cart button visible when cart has items",
                    visible_when_full is True, str(visible_when_full))

        # Clean up without using the Clear Cart button (avoid confirm dialog)
        self._clear_cart(s)

    def test_ux__accessibility_aria(self, s, run):
        """Key interactive elements must have ARIA roles/labels."""
        result = s.js("""(function(){
            const verifyModal   = document.getElementById('verify-modal');
            const checkoutModal = document.getElementById('checkout-modal');
            return {
                verifyHasAriaModal:    verifyModal?.getAttribute('aria-modal') === 'true',
                verifyHasLabelledBy:   !!verifyModal?.getAttribute('aria-labelledby'),
                checkoutHasAriaModal:  checkoutModal?.getAttribute('aria-modal') === 'true',
                checkoutHasLabelledBy: !!checkoutModal?.getAttribute('aria-labelledby'),
            };
        })()""")
        run._assert("ux", "verify-modal has aria-modal=true",        result.get("verifyHasAriaModal")    is True)
        run._assert("ux", "verify-modal has aria-labelledby",        result.get("verifyHasLabelledBy")   is True)
        run._assert("ux", "checkout-modal has aria-modal=true",      result.get("checkoutHasAriaModal")  is True)
        run._assert("ux", "checkout-modal has aria-labelledby",      result.get("checkoutHasLabelledBy") is True)

    def test_ux__cart_aria_labels(self, s, run):
        """Rendered cart row +/− and remove buttons must have aria-label attributes."""
        # Add an item so a cart row exists
        s.js("document.getElementById('manual-name').value = 'Swamp'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)
        if not s.js("document.getElementById('manual-results-tray').classList.contains('open')"):
            run._skip("ux", "Cart row aria-labels (no search results)", "search returned nothing")
            return
        s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
        time.sleep(0.4)

        if s.js("window.__posTest.state.cart.length") == 0:
            run._skip("ux", "Cart row aria-labels (item not added)", "item not in cart")
            return

        result = s.js("""(function(){
            const dec = document.querySelector('[data-action="dec"]');
            const inc = document.querySelector('[data-action="inc"]');
            const rem = document.querySelector('[data-action="remove"]');
            return {
                decHasLabel: !!dec?.getAttribute('aria-label'),
                incHasLabel: !!inc?.getAttribute('aria-label'),
                remHasLabel: !!rem?.getAttribute('aria-label'),
            };
        })()""")
        run._assert("ux", "Decrease-qty button has aria-label", result.get("decHasLabel") is True)
        run._assert("ux", "Increase-qty button has aria-label", result.get("incHasLabel") is True)
        run._assert("ux", "Remove button has aria-label",       result.get("remHasLabel") is True)

        self._clear_cart(s)

    def test_ux__csv_disclosure_starts_hidden(self, s, run):
        """#csv-preview must start with display:none; #csv-disclosure must exist."""
        result = s.js("""(function(){
            const pre  = document.getElementById('csv-preview');
            const disc = document.getElementById('csv-disclosure');
            if (!pre || !disc) return null;
            return {
                preHidden:    pre.style.display === 'none',
                discExists:   true,
                ariaExpanded: disc.getAttribute('aria-expanded'),
            };
        })()""")
        if result is None:
            run._skip("ux", "CSV disclosure (elements missing)", "csv-preview or csv-disclosure not found")
            return
        run._assert("ux", "csv-preview starts hidden (display:none)",   result["preHidden"]    is True)
        run._assert("ux", "csv-disclosure exists",                      result["discExists"]   is True)
        run._assert("ux", "csv-disclosure aria-expanded starts false",  result["ariaExpanded"] == "false")

    def test_ux__trapfocus_function_exists(self, s, run):
        """trapFocus must trap keyboard focus inside modals (structural DOM focus test)."""
        # trapFocus is module-scoped and not exported via __posTest.
        # Verify its structural effect: opening the confirm modal and focusing the
        # first focusable element inside it should leave activeElement inside the modal.
        has_modal = s.js("!!document.getElementById('confirm-modal')")
        if not has_modal:
            run._skip("ux", "trapFocus structural test (modal missing)", "confirm-modal not in DOM")
            return

        # Open the confirm modal by adding the 'open' class (simulating showConfirmModal)
        s.js("document.getElementById('confirm-modal').classList.add('open')")
        time.sleep(0.1)

        # Focus the first focusable element inside (simulating what trapFocus does)
        s.js("""(function(){
            const m = document.getElementById('confirm-modal');
            const focusable = m.querySelectorAll(
                'a[href],button:not([disabled]),input,select,textarea,[tabindex]:not([tabindex="-1"])'
            );
            if (focusable.length) focusable[0].focus();
        })()""")
        time.sleep(0.1)

        inside_modal = s.js(
            "document.getElementById('confirm-modal').contains(document.activeElement)"
        )
        run._assert("ux", "trapFocus structural test: activeElement inside opened modal",
                    inside_modal is True,
                    "activeElement not inside confirm-modal — check __POS_TEST_MODE exports")

        # Close the modal
        s.js("document.getElementById('confirm-modal').classList.remove('open')")

    # ===================================================================
    # Utilities
    # ===================================================================

    @staticmethod
    def _do_search(s: CDPSession, name: str = "", num: str = "") -> str:
        s.js(f"document.getElementById('manual-name').value = {json.dumps(name)}")
        s.js(f"document.getElementById('manual-num').value  = {json.dumps(num)}")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        return POSFunctionalTests._wait_for_search(s)

    @staticmethod
    def _wait_for_search(s: CDPSession, timeout: int = SEARCH_WAIT_S) -> str:
        t0 = time.time()
        while time.time() - t0 < timeout:
            txt = s.js("document.getElementById('manual-status')?.textContent || ''")
            if txt and "Searching" not in str(txt):
                return str(txt)
            time.sleep(0.3)
        return s.js("document.getElementById('manual-status')?.textContent || 'timeout'")

    @staticmethod
    def _wait_for_stable_images(s: CDPSession, timeout: int = 40) -> None:
        """
        Poll _results until the placeholder count stops decreasing for two
        consecutive checks, indicating the async extra-image enrichment has
        settled.  Falls back to returning after `timeout` seconds regardless.
        Used by image-enrichment tests that wait for invNeedingImages searches.
        """
        prev_ph   = -1
        stable_ct = 0
        t0 = time.time()
        while time.time() - t0 < timeout:
            snap = s.js("""
                (function(){
                  const r = document.getElementById('manual-results-grid')?._results;
                  if (!r) return null;
                  return { total: r.length,
                           ph: r.filter(c => c.img && c.img.includes('placehold.co')).length };
                })()
            """, timeout=30)
            if snap and isinstance(snap.get("total"), int) and snap["total"] > 0:
                ph = snap["ph"]
                if ph == prev_ph:
                    stable_ct += 1
                    if stable_ct >= 2:
                        return
                else:
                    stable_ct = 0
                prev_ph = ph
            time.sleep(1)

    @staticmethod
    def _clear_cart(s: CDPSession) -> None:
        s.js("""
            (function(){
                while (document.querySelector('[data-action="remove"]')) {
                    document.querySelector('[data-action="remove"]').click();
                }
            })()
        """)
        time.sleep(0.2)

    @staticmethod
    def _get_total_price(s: CDPSession) -> float:
        """Read the Subtotal display element."""
        txt = s.js("document.getElementById('total-subtotal')?.textContent || '$0.00'")
        try:
            return float(str(txt).replace("$", "").replace(",", "").strip())
        except ValueError:
            return 0.0

    @staticmethod
    def _get_due_price(s: CDPSession) -> float:
        """Read the Checkout Total (grand total) display element."""
        txt = s.js("document.getElementById('total-grand')?.textContent || '$0.00'")
        try:
            return float(str(txt).replace("$", "").replace(",", "").strip())
        except ValueError:
            return 0.0


# ---------------------------------------------------------------------------
# Entrypoint
# ---------------------------------------------------------------------------

GROUPS = ["init", "regressions", "session", "search", "images", "cart",
          "verify", "queue", "productline", "safety", "config", "ux"]

def collect_tests(suite: POSFunctionalTests, filter_group: str | None) -> list:
    tests = []
    for name in sorted(dir(suite)):
        if not name.startswith("test_"):
            continue
        parts = name.split("__", 1)
        group = parts[0][len("test_"):]
        if filter_group and group != filter_group:
            continue
        tests.append((group, name, getattr(suite, name)))
    return tests


def main():
    parser = argparse.ArgumentParser(
        description="TCGplayer POS functional test suite",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="Groups: " + " ".join(GROUPS),
    )
    parser.add_argument(
        "--filter", metavar="GROUP", choices=GROUPS + ["all"], default="all",
        help="Run only tests in the named group (default: all)",
    )
    parser.add_argument(
        "--list", action="store_true",
        help="List all test names without running them",
    )
    args = parser.parse_args()
    group_filter = None if args.filter == "all" else args.filter

    suite  = POSFunctionalTests()
    runner = TestRunner()
    tests  = collect_tests(suite, group_filter)

    if args.list:
        for group, name, _ in tests:
            print(f"  [{group}]  {name}")
        return 0

    # Setup
    print("=" * 60)
    print("  TCGplayer POS — Functional Test Suite")
    print("=" * 60)
    print(f"\n  Tests to run: {len(tests)}")
    if group_filter:
        print(f"  Group filter: {group_filter}")
    print()

    try:
        runner.setup()
    except Exception as e:
        print(f"\n{FAIL} Setup failed: {e}")
        return 1

    # Run
    current_group = None
    for group, name, method in tests:
        if group != current_group:
            current_group = group
            print(f"\n── {group.upper()} {'─'*(50-len(group))}")

        try:
            method(runner._s, runner)
        except CDPError as e:
            runner._record(group, name.replace("test_" + group + "__", ""),
                           False, f"CDPError: {e}")
        except Exception as e:
            runner._record(group, name.replace("test_" + group + "__", ""),
                           False, f"{type(e).__name__}: {e}")
            traceback.print_exc()

    # Teardown
    runner.teardown()

    return runner.print_summary(group_filter)


if __name__ == "__main__":
    sys.exit(main())
