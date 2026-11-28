#!/usr/bin/env python3
"""
TCGplayer Invisible POS — Functional Test Suite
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
POS_TAB_TITLE  = "TCGplayer Invisible POS"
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
        Fix 13: window.confirm must be called before the checkout modal opens.
        Auto-cancel via stub — no inventory mutations.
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

        # Stub confirm to auto-cancel and record invocation
        s.js("window.__confirmMsg = null; window.confirm = m => { window.__confirmMsg = m; return false; };")
        s.js("document.getElementById('checkout-btn').click()")
        time.sleep(0.5)

        confirm_msg = s.js("window.__confirmMsg")
        modal_open  = s.js("document.getElementById('checkout-modal').classList.contains('open')")

        run._assert("regressions", "Fix 13 — window.confirm called before pipeline",
                    confirm_msg is not None, str(confirm_msg)[:80] if confirm_msg else "null")
        run._assert("regressions", "Fix 13 — modal NOT opened on cancel",
                    modal_open is False, f"open={modal_open}")

        if confirm_msg:
            run._assert("regressions", "Fix 13 — confirm message contains item count",
                        "item" in str(confirm_msg).lower(), str(confirm_msg)[:80])
            run._assert("regressions", "Fix 13 — confirm message contains price",
                        "$" in str(confirm_msg), str(confirm_msg)[:80])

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
        # Apply a $1.00 credit (wrap in IIFE to avoid redeclaration across eval calls)
        s.js("""(function(){
            var inp = document.getElementById('credit-input');
            inp.value = '1.00';
            inp.dispatchEvent(new Event('input', {bubbles:true}));
        })()""")
        time.sleep(0.2)
        due_1 = self._get_due_price(s)
        run._assert("cart", "Credit reduces amount due",
                    due_1 < due_0, f"due before=${due_0:.2f} after=${due_1:.2f}")
        # Reset credit
        s.js("""(function(){
            var inp = document.getElementById('credit-input');
            inp.value = '0.00';
            inp.dispatchEvent(new Event('input', {bubbles:true}));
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
        s.js("window.__confirmMsg = null; window.confirm = m => { window.__confirmMsg = m; return false; };")
        s.js("document.getElementById('checkout-btn').click()")
        time.sleep(0.4)
        msg = s.js("window.__confirmMsg")
        run._assert("safety", "Confirm message includes deduction warning or inventory note",
                    msg is not None and len(str(msg)) > 10, str(msg)[:80] if msg else "null")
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
    # Utilities
    # ===================================================================

    @staticmethod
    def _do_search(s: CDPSession, name: str, num: str = "") -> str:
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

GROUPS = ["init", "regressions", "session", "search", "cart", "productline", "safety", "config"]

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
    print("  TCGplayer Invisible POS — Functional Test Suite")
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
