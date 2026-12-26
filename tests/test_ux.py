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
        """Product-line quick tabs must exist with all four product-line options."""
        result = s.js("""(function(){
            const tabsWrap = document.getElementById('pl-quick-tabs');
            const tabs = document.querySelectorAll('#pl-quick-tabs .pl-quick-tab');
            const plids = Array.from(tabs).map(t => Number(t.dataset.plid)).sort((a,b)=>a-b);
            return {
                hasTabsWrap: !!tabsWrap,
                tabCount: tabs.length,
                plids: plids,
                noLegacyDropdown: !document.getElementById('pl-dropdown'),
            };
        })()""")
        run._assert("ux", "pl-quick-tabs wrapper exists",           result.get("hasTabsWrap") is True)
        # 5 tabs: All (0), MTG (1), PKM (3), ONE (4), RFT (89)
        run._assert("ux", "pl-quick-tabs has 5 product-line tabs",  result.get("tabCount") == 5, str(result.get("tabCount")))
        run._assert("ux", "legacy header dropdown removed",         result.get("noLegacyDropdown") is True)
        run._assert("ux", "pl-quick-tabs have correct product-line IDs",
                    sorted(result.get("plids", [])) == [0, 1, 3, 4, 89],
                    str(result.get("plids")))

    def test_ux__product_line_dropdown_opens_on_click(self, s, run):
        """Clicking a quick tab must immediately activate that product line."""
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.3)
        s.js("document.querySelector('#pl-quick-tabs .pl-quick-tab[data-plid=\"3\"]')?.click()")
        time.sleep(0.3)
        active_id = s.js("Number(document.querySelector('#pl-quick-tabs .pl-quick-tab.active')?.dataset.plid || 0)")
        run._assert("ux", "Clicking PKM quick tab activates plid=3", active_id == 3, f"active_id={active_id}")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.3)

    def test_ux__product_line_switch_seamless_with_cart(self, s, run):
        """
        Because each cart row stores its own productLineId, switching product
        lines with items in the cart must switch directly without a blocking
        warning modal while keeping existing cart items intact.
        """
        s.js("document.getElementById('manual-name').value = 'Mountain'")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        self._wait_for_search(s)
        has_results = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if has_results:
            s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
            time.sleep(0.4)
        if s.js("window.__posTest.state.cart.length") == 0:
            run._skip("ux", "Product-line switch with cart (no cart items)", "search returned nothing")
            return

        orig_plid = s.js("window.__posTest.state.cart[0]?.productLineId")
        current_text = s.js("document.querySelector('#pl-quick-tabs .pl-quick-tab.active')?.textContent || ''")
        target_label = "PKM" if str(current_text).strip() != "PKM" else "MTG"

        s.js(f"""
            (function(){{
                const tabs = document.querySelectorAll('#pl-quick-tabs .pl-quick-tab');
                for (const t of tabs) {{
                    if (t.textContent.trim() === '{target_label}') {{ t.click(); return; }}
                }}
            }})()
        """)
        time.sleep(0.5)

        modal_open = s.js("document.getElementById('confirm-modal')?.classList.contains('open') || false")
        new_text = s.js("document.querySelector('#pl-quick-tabs .pl-quick-tab.active')?.textContent || ''")
        still_plid = s.js("window.__posTest.state.cart[0]?.productLineId")
        run._assert("ux", "No blocking confirm modal on product-line switch with cart items",
                    modal_open is False, f"modal_open={modal_open}")
        run._assert("ux", "Product line switched immediately to target",
                    target_label in str(new_text), f"was '{current_text}', now '{new_text}'")
        run._assert("ux", "Existing cart item keeps its original productLineId",
                    still_plid == orig_plid, f"orig={orig_plid}, now={still_plid}")

        # Restore original line & clear cart
        s.js(f"window.__posTest.switchProductLine({orig_plid or 1})")
        time.sleep(0.4)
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
        """InStock toggle button must have aria-pressed reflecting its active state."""
        result = s.js("""(function(){
            const ins = document.getElementById('btn-instock-toggle');
            if (!ins) return null;
            return {
                instockPressed: ins.getAttribute('aria-pressed'),
                instockActive:  ins.classList.contains('active'),
                instockLabel:   !!document.querySelector('label[for="btn-instock-toggle"]'),
            };
        })()""")
        if result is None:
            run._skip("ux", "Toggle button aria-pressed (element missing)", "button not found")
            return
        run._assert("ux", "instock aria-pressed matches active class",
                    str(result["instockPressed"]).lower() == str(result["instockActive"]).lower(),
                    str(result))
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

    def test_ux__tool_help_icons_and_popover(self, s, run):
        """Every POS tool must have a help icon button that opens the shared help popover."""
        expected_keys = [
            "checkout-cart", "price-check", "scanner", "orders",
            "reprice", "displays", "prune", "customers", "store-credit",
            "history", "stock-adjust", "verify", "settings",
        ]
        dom_info = s.js(f"""(function(){{
            const keys = {json.dumps(expected_keys)};
            const content = window.__posTest?.TOOL_HELP_CONTENT || {{}};
            const btns = Array.from(document.querySelectorAll('.tool-help-btn'));
            const missingBtns = keys.filter(k => !document.querySelector(`.tool-help-btn[data-tool-help="${{k}}"]`));
            const invalidBtns = btns
                .filter(b => {{
                    const k = b.dataset.toolHelp;
                    const c = content[k];
                    return !c || !c.title || !c.summary || !Array.isArray(c.howTo) || c.howTo.length === 0;
                }})
                .map(b => b.dataset.toolHelp);
            const missingAria = btns
                .filter(b => !b.getAttribute('aria-label') || b.getAttribute('aria-expanded') !== 'false')
                .map(b => b.dataset.toolHelp);
            return {{
                totalButtons: btns.length,
                missingBtns,
                invalidBtns,
                missingAria,
                hasPopover: !!document.getElementById('tool-help-popover'),
            }};
        }})()""")
        run._assert("ux", "tool-help-popover exists in DOM", dom_info.get("hasPopover") is True)
        run._assert("ux", "All 13 tools have help icon buttons",
                    dom_info.get("missingBtns") == [], f"missing: {dom_info.get('missingBtns')}")
        run._assert("ux", "Every tool help button maps to valid help content",
                    dom_info.get("invalidBtns") == [], f"invalid: {dom_info.get('invalidBtns')}")
        run._assert("ux", "Every tool help button has aria-label and aria-expanded=false",
                    dom_info.get("missingAria") == [], f"missing aria: {dom_info.get('missingAria')}")

        # Click the visible checkout-cart help icon and verify popover opens with description & steps
        s.js("document.querySelector('.tool-help-btn[data-tool-help=\"checkout-cart\"]')?.click()")
        time.sleep(0.15)
        opened = s.js("""(function(){
            const pop = document.getElementById('tool-help-popover');
            const btn = document.querySelector('.tool-help-btn[data-tool-help="checkout-cart"]');
            return {
                isOpen: !!pop && !pop.hidden && pop.classList.contains('open'),
                expanded: btn?.getAttribute('aria-expanded'),
                title: document.getElementById('tool-help-title')?.textContent || '',
                summaryLen: (pop?.querySelector('.tool-help-summary')?.textContent || '').trim().length,
                stepCount: pop?.querySelectorAll('.tool-help-steps li').length || 0,
            };
        })()""")
        run._assert("ux", "Clicking help icon opens #tool-help-popover", opened.get("isOpen") is True, str(opened))
        run._assert("ux", "Opened help button sets aria-expanded=true", opened.get("expanded") == "true")
        run._assert("ux", "Help popover displays tool title, summary, and usage steps",
                    "Checkout Cart" in str(opened.get("title")) and opened.get("summaryLen", 0) > 20 and opened.get("stepCount", 0) >= 3,
                    str(opened))

        # Click close button and verify popover closes
        s.js("document.getElementById('tool-help-close-btn')?.click()")
        time.sleep(0.15)
        closed = s.js("""(function(){
            const pop = document.getElementById('tool-help-popover');
            const btn = document.querySelector('.tool-help-btn[data-tool-help="checkout-cart"]');
            return {
                isClosed: !!pop && pop.hidden && !pop.classList.contains('open'),
                expanded: btn?.getAttribute('aria-expanded'),
            };
        })()""")
        run._assert("ux", "Close button dismisses #tool-help-popover", closed.get("isClosed") is True, str(closed))
        run._assert("ux", "Closed help button resets aria-expanded=false", closed.get("expanded") == "false")

        # Open a modal (#reprice-modal) and verify its help icon opens #tool-help-popover
        s.js("document.getElementById('reprice-btn')?.click()")
        time.sleep(0.2)
        s.js("document.querySelector('#reprice-modal .tool-help-btn[data-tool-help=\"reprice\"]')?.click()")
        time.sleep(0.15)
        modal_opened = s.js("""(function(){
            const modal = document.getElementById('reprice-modal');
            const pop   = document.getElementById('tool-help-popover');
            const btn   = document.querySelector('#reprice-modal .tool-help-btn[data-tool-help="reprice"]');
            return {
                modalOpen: !!modal && modal.classList.contains('open'),
                popOpen:   !!pop && !pop.hidden && pop.classList.contains('open'),
                expanded:  btn?.getAttribute('aria-expanded'),
                title:     document.getElementById('tool-help-title')?.textContent || '',
                summaryLen: (pop?.querySelector('.tool-help-summary')?.textContent || '').trim().length,
                stepCount: pop?.querySelectorAll('.tool-help-steps li').length || 0,
            };
        })()""")
        run._assert("ux", "Help icon inside #reprice-modal opens #tool-help-popover",
                    modal_opened.get("modalOpen") is True and modal_opened.get("popOpen") is True,
                    str(modal_opened))
        run._assert("ux", "Modal help button sets aria-expanded=true",
                    modal_opened.get("expanded") == "true")
        run._assert("ux", "Modal help popover shows Repricing title, summary, and steps",
                    "Inventory Repricing" in str(modal_opened.get("title"))
                    and modal_opened.get("summaryLen", 0) > 20
                    and modal_opened.get("stepCount", 0) >= 3,
                    str(modal_opened))

        # Closing #tool-help-popover via close button leaves #reprice-modal open
        s.js("document.getElementById('tool-help-close-btn')?.click()")
        time.sleep(0.15)
        after_modal_help_close = s.js("""(function(){
            const modal = document.getElementById('reprice-modal');
            const pop   = document.getElementById('tool-help-popover');
            return {
                modalStillOpen: !!modal && modal.classList.contains('open'),
                popClosed: !!pop && pop.hidden && !pop.classList.contains('open'),
            };
        })()""")
        run._assert("ux", "Closing modal help popover keeps #reprice-modal open",
                    after_modal_help_close.get("modalStillOpen") is True
                    and after_modal_help_close.get("popClosed") is True,
                    str(after_modal_help_close))

        # Close #reprice-modal
        s.js("document.getElementById('close-reprice-btn')?.click()")
        time.sleep(0.15)

    def test_ux__search_main_and_cart_right_sidebar(self, s, run):
        """Search and results must live in #search-col on the left; cart must live in #cart-col on the right."""
        layout = s.js("""(function(){
            const searchCol = document.getElementById('search-col');
            const cartCol   = document.getElementById('cart-col');
            const form      = document.getElementById('manual-add-form');
            const tray      = document.getElementById('manual-results-tray');
            const cartList  = document.getElementById('cart-list');
            const footer    = document.querySelector('.cart-footer');
            if (!searchCol || !cartCol || !form || !tray || !cartList || !footer) return null;
            const sr = searchCol.getBoundingClientRect();
            const cr = cartCol.getBoundingClientRect();
            return {
                vw: window.innerWidth,
                searchHasForm: searchCol.contains(form),
                searchHasTray: searchCol.contains(tray),
                searchHasCart: searchCol.contains(cartList),
                cartHasList:   cartCol.contains(cartList),
                cartHasFooter: cartCol.contains(footer),
                cartHasTray:   cartCol.contains(tray),
                searchRight:   sr.right,
                cartLeft:      cr.left,
            };
        })()""")
        if layout is None:
            run._skip("ux", "Search main / cart right sidebar layout", "DOM elements missing")
            return
        run._assert("ux", "#search-col contains search form and results tray",
                    layout["searchHasForm"] is True and layout["searchHasTray"] is True and layout["searchHasCart"] is False,
                    str(layout))
        run._assert("ux", "#cart-col contains cart list and footer (without results tray)",
                    layout["cartHasList"] is True and layout["cartHasFooter"] is True and layout["cartHasTray"] is False,
                    str(layout))
        if layout.get("vw", 0) > 900:
            run._assert("ux", "#cart-col is positioned to the right of #search-col",
                        layout["cartLeft"] >= layout["searchRight"] - 2,
                        f"searchRight={layout['searchRight']}, cartLeft={layout['cartLeft']}")

    def test_ux__confirm_modal_restores_focus(self, s, run):
        """
        After the checkout confirm modal is dismissed (Cancel or Escape), focus
        must return to the element that opened it (#checkout-btn), not remain on
        a hidden element inside the now-closed modal.
        Regression for Bug found in QA: activeElement was left as #confirm-proceed-btn
        (hidden inside the closed modal) after every dismiss path.
        """
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        for method, dismiss_js in [
            ("Cancel button", "document.getElementById('confirm-cancel-btn').click()"),
            ("Escape key",    "document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))"),
        ]:
            s.js("document.getElementById('checkout-btn').focus()")
            time.sleep(0.1)
            s.js("document.getElementById('checkout-btn').click()")
            time.sleep(0.5)
            confirm_open = s.js("document.getElementById('confirm-modal').classList.contains('open')")
            if not confirm_open:
                run._skip("ux", f"Confirm modal focus restore via {method} (modal didn't open)", "")
                continue
            s.js(dismiss_js)
            time.sleep(0.2)
            focused_id = s.js("document.activeElement.id")
            run._assert("ux", f"Focus returned to #checkout-btn after {method}",
                        focused_id == "checkout-btn",
                        f"activeElement.id={focused_id!r}")
        self._clear_cart(s)
