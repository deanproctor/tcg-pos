# test_search.py — manual search tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestSearch(POSFunctionalTestBase):

    def test_search__by_name_returns_results(self, s, run):
        """Searching a common card name must open the results tray."""
        if not self._api_available(s):
            run._skip("search", "Search by name returns results (tray opens)",
                      "TCGplayer catalog API unavailable")
            return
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

    def test_search__by_number_only_returns_results(self, s, run):
        """Submitting a card number with no name must still produce results."""
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        if not self._api_available(s):
            run._skip("search", "Search by number only opens results tray",
                      "TCGplayer catalog API unavailable")
            return
        status = self._do_search(s, name="", num="1")
        tray   = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        run._assert("search", "Search by number only opens results tray", tray,
                    f"status='{status}'")

    def test_search__by_set_and_number_returns_results(self, s, run):
        """Set code + card number must both be forwarded and narrow the results."""
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        if not self._api_available(s):
            run._skip("search", "Search by set+number opens results tray",
                      "TCGplayer catalog API unavailable")
            s.js("document.getElementById('manual-set').value = ''")
            return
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
        if not self._api_available(s):
            run._skip("search", "Token toggle becomes active on click",
                      "TCGplayer catalog API unavailable")
            run._skip("search", "Token toggle: results contain only token-named cards",
                      "TCGplayer catalog API unavailable")
            return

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
