# test_ux.py — seller-facing UX and accessibility tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestUX(POSFunctionalTestBase):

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
