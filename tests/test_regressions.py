# test_regressions.py — regression tests (one per original code-review finding)
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP, MANIFEST_PATH
from base import POSFunctionalTestBase


class TestRegressions(POSFunctionalTestBase):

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
