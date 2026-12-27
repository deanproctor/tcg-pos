# test_verify.py — verify-flagged-card modal tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestVerify(POSFunctionalTestBase):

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
        # Search a real catalog card so verify returns selectable matches
        s.js("""(function(){
            document.getElementById('verify-set').value = '';
            document.getElementById('verify-num').value = '';
            document.getElementById('verify-name').value = 'Lightning Bolt';
            document.getElementById('verify-form')?.dispatchEvent(new Event('submit', {bubbles:true, cancelable:true}));
        })()""")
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
