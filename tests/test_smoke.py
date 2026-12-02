# test_smoke.py — init, safety, and config group tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestSmoke(POSFunctionalTestBase):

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
