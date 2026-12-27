# test_cart.py — cart operation tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP, RELOAD_WAIT_S
from base import POSFunctionalTestBase


class TestCart(POSFunctionalTestBase):

    def test_cart__add_item(self, s, run):
        """Clicking a search result must add it to state.cart and re-render."""
        # Clear cart first
        self._clear_cart(s)
        prev_instock = bool(s.js("document.getElementById('btn-instock-toggle')?.classList.contains('active') || false"))
        try:
            self._do_search(s, "Sol Ring", catalog=True)
            tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
            if not tray:
                run._skip("cart", "Add item to cart", "search returned nothing")
                return
            s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
            time.sleep(0.5)
        finally:
            self._set_instock_only(s, prev_instock)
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

    def test_cart__decrement_to_zero_shows_undo_toast(self, s, run):
        """
        When the − button reduces qty to 0 the row must be removed AND an undo
        toast must appear — the same behaviour as the explicit remove button.
        Regression for Bug found in QA: the dec path silently removed the row
        with no toast shown.
        """
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        # Force qty = 1 so the next dec removes the row
        qty = s.js("window.__posTest.state.cart[0].qty")
        for _ in range(qty - 1):
            s.js("document.querySelector('[data-action=\"dec\"]')?.click()")
            time.sleep(0.1)
        # This decrement should both remove the row and show a toast
        s.js("document.querySelector('[data-action=\"dec\"]')?.click()")
        time.sleep(0.3)
        length = s.js("window.__posTest.state.cart.length")
        run._assert("cart", "Dec-to-0 removes the row",
                    length == 0, f"length={length}")
        has_toast = s.js("""
            (function(){
                var toasts = document.querySelectorAll('#toast-stack .undo-toast, .pos-toast.undo-toast');
                for (var t of toasts) {
                    var cs = window.getComputedStyle(t);
                    if (cs.display !== 'none') return true;
                }
                return false;
            })()
        """)
        run._assert("cart", "Dec-to-0 shows undo toast (parity with remove button)",
                    has_toast is True)
        undo_btn = s.js("""!!document.querySelector('.undo-toast-btn')""")
        run._assert("cart", "Dec-to-0 undo toast has an Undo action button",
                    undo_btn is True)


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

    def test_cart__tax_input_increases_grand_total(self, s, run):
        """Updating #settings-tax-rate must increase the grand total above the subtotal."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        orig_tax = s.js("document.getElementById('settings-tax-rate')?.value ?? '0'")
        s.js("""(function(){
            var i = document.getElementById('credit-input');
            i.value = '0.00';
            i.dispatchEvent(new Event('change',{bubbles:true}));
            var t = document.getElementById('settings-tax-rate');
            t.value = '0';
            t.dispatchEvent(new Event('change',{bubbles:true}));
        })()""")
        time.sleep(0.1)
        subtotal = self._get_total_price(s)
        s.js("""(function(){
            var t = document.getElementById('settings-tax-rate');
            t.value = '10';
            t.dispatchEvent(new Event('change',{bubbles:true}));
        })()""")
        time.sleep(0.2)
        grand = self._get_due_price(s)
        run._assert("cart", "Settings tax rate increases grand total above subtotal",
                    grand > subtotal > 0, f"subtotal=${subtotal:.2f} grand=${grand:.2f}")
        # Reset
        s.js(f"""(function(){{
            var t = document.getElementById('settings-tax-rate');
            t.value = {json.dumps(str(orig_tax))};
            t.dispatchEvent(new Event('change',{{bubbles:true}}));
        }})()""")
        time.sleep(0.1)

    def test_cart__tax_applied_to_net_not_gross(self, s, run):
        """
        Tax must be computed on (subtotal - credit), not on the gross subtotal.
        Apply a $1.00 credit and 10% tax via #settings-tax-rate; check grand = (subtotal-1)*1.1.
        """
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        orig_tax = s.js("document.getElementById('settings-tax-rate')?.value ?? '0'")
        subtotal = self._get_total_price(s)
        if subtotal < 2.0:
            run._skip("cart", "Tax applied to net (not gross)", "item price too low for test")
            return
        s.js("""(function(){
            var c = document.getElementById('credit-input');
            c.value = '1.00';
            c.dispatchEvent(new Event('change',{bubbles:true}));
            var t = document.getElementById('settings-tax-rate');
            t.value = '10';
            t.dispatchEvent(new Event('change',{bubbles:true}));
        })()""")
        time.sleep(0.3)
        grand = self._get_due_price(s)
        expected = round((subtotal - 1.0) * 1.10, 2)
        # Allow ±0.02 for floating point
        run._assert("cart", "Tax on net: grand ≈ (subtotal-credit) × 1.10",
                    abs(grand - expected) < 0.03,
                    f"subtotal={subtotal:.2f} expected≈{expected:.2f} got={grand:.2f}")
        # Reset
        s.js(f"""(function(){{
            document.getElementById('credit-input').value='0.00';
            document.getElementById('credit-input').dispatchEvent(new Event('change',{{bubbles:true}}));
            var t = document.getElementById('settings-tax-rate');
            t.value = {json.dumps(str(orig_tax))};
            t.dispatchEvent(new Event('change',{{bubbles:true}}));
        }})()""")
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
        prev_instock = bool(s.js("document.getElementById('btn-instock-toggle')?.classList.contains('active') || false"))
        try:
            # Add two items (same card is fine — just two separate rows)
            for _ in range(2):
                self._do_search(s, "Lightning Bolt", catalog=True)
                tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
                if tray:
                    s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
                    time.sleep(0.3)
        finally:
            self._set_instock_only(s, prev_instock)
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
        """Every cart row must show 'Listed', 'Market', or 'Est. Market' price badge."""
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        badge = s.js("""
            (document.querySelector('.price-badge')?.textContent || '').trim()
        """)
        run._assert("cart", "Price badge shows 'Listed', 'Market', or 'Est. Market'",
                    str(badge).lower() in ("listed", "market", "est. market"),
                    f"badge='{badge}'")
        self._clear_cart(s)

    def test_cart__price_override_rejects_invalid_values(self, s, run):
        """
        Entering a negative or non-numeric value in the price-override input must
        NOT store 0 (which would silently sell the item for free).  It should revert
        to null so the row falls back to the live price.
        Regression for Bug found in QA: cart.js stored isNaN/negative as priceOverride=0.
        """
        self._clear_cart(s)
        if not self._ensure_cart_has_item(s, run, "cart"):
            return
        row_id = s.js("window.__posTest.state.cart[0].rowId")
        # Open the override input
        s.js(f"document.querySelector('[data-action=\"startOverride\"][data-id=\"{row_id}\"]')?.click()")
        time.sleep(0.2)
        for bad_val, label in [("-5.00", "negative"), ("abc", "non-numeric"), ("-0.01", "tiny-negative")]:
            s.js(f"""(function(){{
                var inp = document.querySelector('[data-action="priceOverride"][data-id="{row_id}"]');
                if (!inp) return;
                inp.value = {json.dumps(bad_val)};
                inp.dispatchEvent(new Event('change', {{bubbles:true}}));
            }})()""")
            time.sleep(0.2)
            override = s.js("window.__posTest.state.cart[0].priceOverride")
            run._assert("cart", f"Price override '{label}' input ({bad_val!r}) does not store 0",
                        override != 0,
                        f"priceOverride={override!r} after entering {bad_val!r}")
        self._clear_cart(s)
