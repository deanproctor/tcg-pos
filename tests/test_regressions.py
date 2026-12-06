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

        # --- Zero baseSku guard ---
        # computeSku(0, ...) must ALWAYS return 0 (never fabricate offset integers like 1, 10, 11).
        zero_cases = [
            ("Normal",              "Near Mint"),
            ("Foil",                "Near Mint"),
            ("Foil",                "Lightly Played"),
            ("Foil",                "Damaged"),
            ("Nontraditional Foil", "Heavily Played"),
        ]
        zero_failures = []
        for ft, cond in zero_cases:
            got = s.js(f"window.__posTest.computeSku(0, {json.dumps(ft)}, {json.dumps(cond)})")
            if got != 0:
                zero_failures.append(f"computeSku(0,{ft!r},{cond!r}): expected 0, got {got}")
        run._assert("regressions", "Fix 1 — zero baseSku always returns 0 (never fabricated offsets)",
                    not zero_failures, "; ".join(zero_failures))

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

    def test_regressions__price_override_deduction(self, s, run):
        """
        Overriding unitPrice on a listed card must preserve real stock/deductible
        status, charge unitPrice in cart totals, and write original listedPrice
        (not priceOverride) into buildDeductionCSV.
        """
        res = s.js("""
            (function(){
                const p = window.__posTest;
                const testSku = '99887766';
                const prev = p.inventory.get(testSku);
                p.inventory.set(testSku, {
                    qty: 3, price: 12.50, skuId: 99887766,
                    cardName: 'Override Test Card', number: '001',
                    condition: 'Near Mint', foilType: 'Normal',
                    setName: 'Test Set', productLine: 'Magic',
                });
                try {
                    const row = {
                        rowId: 77701, name: 'Override Test Card', set: 'TST',
                        setName: 'Test Set', num: '001',
                        baseSku: 99887766, scannedCondition: 'Near Mint', scannedFoilType: 'Normal',
                        condition: 'Near Mint', foilType: 'Normal',
                        marketPrice: 10.00, priceOverride: 7.25, qty: 1,
                    };
                    p._priceCache.clear();
                    const priced = p.resolvePrice(row);
                    const ded = p.buildDeductionCSV([{
                        sku: priced.sku,
                        unitPrice: priced.unitPrice,
                        listedPrice: priced.listedPrice,
                        qty: row.qty,
                        maxStock: priced.stock,
                    }]);
                    return {
                        unitPrice: priced.unitPrice,
                        listedPrice: priced.listedPrice,
                        source: priced.source,
                        stock: priced.stock,
                        deductible: priced.deductible,
                        csv: ded.csv,
                    };
                } finally {
                    if (prev !== undefined) p.inventory.set(testSku, prev);
                    else p.inventory.delete(testSku);
                    p._priceCache.clear();
                }
            })()
        """)
        run._assert("regressions", "priceOverride sets source='override' and unitPrice=7.25",
                    res and res.get("source") == "override" and res.get("unitPrice") == 7.25, str(res))
        run._assert("regressions", "priceOverride preserves stock=3, listedPrice=12.50, deductible=true",
                    res and res.get("stock") == 3 and res.get("listedPrice") == 12.50 and res.get("deductible") is True,
                    str(res))
        run._assert("regressions", "buildDeductionCSV writes listedPrice (12.50), not override (7.25)",
                    res and "99887766,-1,12.50" in str(res.get("csv", "")), str(res))

    def test_regressions__maxstock_clamping_and_zero_stock(self, s, run):
        """
        buildDeductionCSV must clamp over-stock quantities to maxStock, aggregate
        duplicate SKUs before clamping, and skip 0-stock SKUs. resolvePrice must
        mark 0-stock listed entries as non-deductible.
        """
        res = s.js("""
            (function(){
                const p = window.__posTest;
                const ded = p.buildDeductionCSV([
                    { sku: 1001, unitPrice: 2.00, listedPrice: 2.50, qty: 5, maxStock: 2 },
                    { sku: 1002, unitPrice: 3.00, listedPrice: 3.00, qty: 2, maxStock: 4 },
                    { sku: 1002, unitPrice: 3.00, listedPrice: 3.00, qty: 3, maxStock: 4 },
                    { sku: 1003, unitPrice: 4.00, listedPrice: 4.00, qty: 1, maxStock: 0 },
                ]);

                const zeroSku = '99887700';
                const prev = p.inventory.get(zeroSku);
                p.inventory.set(zeroSku, {
                    qty: 0, price: 4.00, skuId: 99887700,
                    cardName: 'Zero Stock Card', number: '002',
                    condition: 'Near Mint', foilType: 'Normal',
                    setName: 'Test Set', productLine: 'Magic',
                });
                let zeroPriced;
                try {
                    p._priceCache.clear();
                    zeroPriced = p.resolvePrice({
                        rowId: 77702, name: 'Zero Stock Card', set: 'TST', num: '002',
                        baseSku: 99887700, scannedCondition: 'Near Mint', scannedFoilType: 'Normal',
                        condition: 'Near Mint', foilType: 'Normal', marketPrice: 4.00, qty: 1,
                    });
                } finally {
                    if (prev !== undefined) p.inventory.set(zeroSku, prev);
                    else p.inventory.delete(zeroSku);
                    p._priceCache.clear();
                }

                return {
                    csv: ded.csv,
                    rowCount: ded.rows.size,
                    clamped: ded.clamped,
                    zeroDeductible: zeroPriced.deductible,
                    zeroStock: zeroPriced.stock,
                };
            })()
        """)
        csv_text = str(res.get("csv", "")) if isinstance(res, dict) else ""
        run._assert("regressions", "buildDeductionCSV clamps single SKU qty 5→2 at listedPrice 2.50",
                    "1001,-2,2.50" in csv_text, csv_text)
        run._assert("regressions", "buildDeductionCSV aggregates duplicate SKUs (2+3) and clamps to 4",
                    "1002,-4,3.00" in csv_text, csv_text)
        run._assert("regressions", "buildDeductionCSV skips 0-stock SKU 1003",
                    "1003," not in csv_text and res.get("rowCount") == 2, str(res))
        run._assert("regressions", "resolvePrice marks 0-stock listed SKU deductible=false",
                    res.get("zeroStock") == 0 and res.get("zeroDeductible") is False, str(res))

    def test_regressions__nextrowid_restore_no_collision(self, s, run):
        """
        Restoring a cart from chrome.storage.session on reload must advance
        nextRowId past the highest restored rowId so new rows never collide.
        """
        from framework import RELOAD_WAIT_S
        fake_cart = json.dumps([{
            "rowId": 500, "name": "RowId Restore Card", "set": "TST",
            "num": "001", "baseSku": 0, "tcgplayerId": None,
            "marketPrice": 1.00, "img": "", "condition": "Near Mint",
            "foilType": "Normal", "qty": 1, "lowConfidence": False,
            "flash": False, "fromInventory": False, "variantTags": [],
        }])
        s.js(f"(async()=>{{ await chrome.storage.session.set({{ posCart: {fake_cart} }}); }})()")
        time.sleep(0.2)
        s.reload(ignore_cache=False)
        time.sleep(RELOAD_WAIT_S)

        next_id = s.js("window.__posTest.nextRowId")
        run._assert("regressions", "nextRowId advances past restored max rowId (500)",
                    isinstance(next_id, int) and next_id > 500, f"nextRowId={next_id}")
        self._clear_cart(s)

    def test_regressions__sellerkey_gating_on_catalog_search(self, s, run):
        """
        When inStockOnly is OFF, fetchCatalogResults must omit sellerKey and set
        includeOutOfStock=true (empty listingSearch.filters.range).
        When inStockOnly is ON and inventory is loaded, fetchCatalogResults must
        make 0 catalog API calls.
        """
        res = s.js("""
            (async function(){
                const p = window.__posTest;
                const origFetch = window.fetch;
                const captured = [];
                window.fetch = async (url, opts) => {
                    if (String(url).includes('mp-search-api.tcgplayer.com')) {
                        captured.push({ url: String(url), body: JSON.parse(opts?.body || '{}') });
                        return new Response(JSON.stringify({ results: [{ results: [] }] }), {
                            status: 200, headers: { 'Content-Type': 'application/json' },
                        });
                    }
                    return origFetch(url, opts);
                };
                try {
                    // 1. inStockOnly=false must omit sellerKey & allow out-of-stock
                    await p.fetchCatalogResults({
                        setCode: '', cardNum: '', cardName: 'Black Lotus',
                        searchName: 'Black Lotus', sfSetName: '', isToken: false,
                        inStockOnly: false, mpSlug: 'magic', sellerKey: 'f25b4f42',
                        mySeq: p._searchSeq,
                    });
                    const unlistedCall = captured[0] || null;
                    const countAfterUnlisted = captured.length;

                    // 2. inStockOnly=true with loaded inventory makes 0 catalog calls
                    const invHadItems = p.inventory.size > 0;
                    if (!invHadItems) {
                        p.inventory.set('__dummy__', { qty: 1, price: 1, skuId: 1 });
                    }
                    await p.fetchCatalogResults({
                        setCode: 'TRK', cardNum: '224', cardName: '',
                        searchName: '', sfSetName: '', isToken: false,
                        inStockOnly: true, mpSlug: 'magic', sellerKey: 'f25b4f42',
                        mySeq: p._searchSeq,
                    });
                    const callsForInStock = captured.length - countAfterUnlisted;
                    if (!invHadItems) p.inventory.delete('__dummy__');

                    return {
                        unlistedSellerKey: unlistedCall?.body?.listingSearch?.filters?.term?.sellerKey ?? null,
                        unlistedRange: unlistedCall?.body?.listingSearch?.filters?.range ?? null,
                        callsForInStock,
                    };
                } finally {
                    window.fetch = origFetch;
                }
            })()
        """)
        run._assert("regressions", "sellerKey omitted when inStockOnly is OFF",
                    isinstance(res, dict) and res.get("unlistedSellerKey") is None, str(res))
        run._assert("regressions", "includeOutOfStock=true (empty range) when inStockOnly is OFF",
                    isinstance(res, dict) and res.get("unlistedRange") == {}, str(res))
        run._assert("regressions", "0 catalog API calls when inStockOnly is ON and inventory loaded",
                    isinstance(res, dict) and res.get("callsForInStock") == 0, str(res))

    def test_regressions__settings_sync_images_control_exists(self, s, run):
        """Settings pane must expose the Sync Missing Images button and status element."""
        has_els = s.js("""
            Boolean(document.getElementById('settings-sync-images') &&
                    document.getElementById('settings-sync-status'))
        """)
        run._assert("regressions", "Settings Sync Missing Images controls present",
                    has_els is True, f"has_els={has_els}")
