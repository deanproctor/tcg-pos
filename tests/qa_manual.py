#!/usr/bin/env python3
"""
qa_manual.py — Manual QA session for TCGplayer POS extension.

Connects to the live extension via CDP and exercises UI areas NOT covered
(or only lightly covered) by the automated regression suite.

SAFETY CONTRACT: This script NEVER clicks "Proceed" on the checkout modal
or any button that would submit changes to TCGplayer or Google Sheets.
All network writes are blocked at the confirmation-dialog stage.

Run from workspace root:
    python3 tests/qa_manual.py

Requirements: websocket-client, Chrome at 172.31.192.1:19222 with POS tab open.
"""

from __future__ import annotations
import json, sys, os, time, traceback

sys.path.insert(0, os.path.join(os.path.dirname(__file__)))
from cdp import CDPSession, CDPError
from framework import TestRunner, PASS, FAIL, SKIP

# ─── connection constants ───────────────────────────────────────────────────
CDP_HOST      = "172.31.192.1"
CDP_PORT      = 19222
POS_TAB_TITLE = "Magickal POS"
RELOAD_WAIT   = 10   # seconds to let init IIFE complete after reload

# ─── helpers ────────────────────────────────────────────────────────────────

def connect_and_inject() -> CDPSession:
    """Connect to POS tab; inject test-mode flag and reload once."""
    s = CDPSession(CDP_HOST, CDP_PORT)
    s.connect_to_title(POS_TAB_TITLE)
    hook = s.inject_on_load("window.__POS_TEST_MODE = true;")
    s.reload(ignore_cache=True)
    print(f"    Reloaded — waiting {RELOAD_WAIT}s for init …")
    time.sleep(RELOAD_WAIT)
    if not s.js("typeof window.__posTest === 'object'"):
        raise CDPError("window.__posTest not created — extension may not be loaded")
    return s, hook


def clear_cart(s: CDPSession) -> None:
    """Remove all items from the cart without side effects."""
    s.js("""
        (function(){
            var btns = document.querySelectorAll('[data-action="remove"]');
            for (var b of btns) b.click();
        })()
    """)
    time.sleep(0.3)


def wait_for_search(s: CDPSession, timeout: int = 14) -> str:
    """Wait for the manual-status element to show a non-"Searching" value."""
    t0 = time.time()
    while time.time() - t0 < timeout:
        txt = s.js("document.getElementById('manual-status')?.textContent || ''")
        if txt and "Searching" not in str(txt):
            return str(txt)
        time.sleep(0.3)
    return s.js("document.getElementById('manual-status')?.textContent || 'timeout'") or "timeout"


def search_for(s: CDPSession, name="", num="", set_code="") -> str:
    s.js(f"document.getElementById('manual-name').value = {json.dumps(name)}")
    s.js(f"document.getElementById('manual-num').value  = {json.dumps(num)}")
    if set_code:
        s.js(f"document.getElementById('manual-set').value = {json.dumps(set_code)}")
    s.js("""document.getElementById('manual-add-form')
               .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
    return wait_for_search(s)


def add_first_result(s: CDPSession) -> bool:
    """Click the first result card in the search tray.  Returns True if one existed."""
    card = s.js("document.querySelector('#manual-results-grid .result-card') !== null")
    if not card:
        return False
    s.js("document.querySelector('#manual-results-grid .result-card').click()")
    time.sleep(0.5)
    return True


def read_grand_total(s: CDPSession) -> float:
    txt = s.js("document.getElementById('total-grand')?.textContent || '$0.00'")
    try:
        return float(str(txt).replace("$","").replace(",","").strip())
    except ValueError:
        return 0.0


def read_subtotal(s: CDPSession) -> float:
    txt = s.js("document.getElementById('total-subtotal')?.textContent || '$0.00'")
    try:
        return float(str(txt).replace("$","").replace(",","").strip())
    except ValueError:
        return 0.0


# ─── test groups ────────────────────────────────────────────────────────────

class QARunner(TestRunner):
    """Thin TestRunner subclass that reuses its assertion helpers."""
    def run_group(self, label: str, fn, s: CDPSession):
        print(f"\n── {label.upper()} {'─'*(55-len(label))}")
        try:
            fn(s, self)
        except CDPError as e:
            self._record(label, "CDPError in group", False, str(e))
        except Exception as e:
            self._record(label, f"Unexpected: {type(e).__name__}", False, str(e))
            traceback.print_exc()


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 1: DOM completeness — settings panel & secondary tabs
# ─────────────────────────────────────────────────────────────────────────────

def test_settings_panel(s: CDPSession, run: QARunner):
    """Settings panel renders with all expected tabs and key fields."""

    # Settings tab must exist and be clickable
    has_settings_tab = s.js("""
        !!document.querySelector('[data-tab="settings"], #settings-tab, .settings-tab, [href="#settings"]')
        || document.getElementById('settings-panel') !== null
    """)
    run._assert("settings", "Settings panel/section exists in DOM", has_settings_tab)

    # Shopify tab within settings
    shopify_tab = s.js("""
        !!document.querySelector('[data-tab="shopify"], #shopify-tab, [id*="shopify"]')
    """)
    run._assert("settings", "Shopify settings element present in DOM", shopify_tab)

    # Key settings fields
    for field_id in ["shopify-domain", "settings-tax-rate", "settings-credit-rate"]:
        present = s.js(f"document.getElementById({field_id!r}) !== null")
        run._assert("settings", f"Field #{field_id} present", present)

    # Tax-rate and credit-rate inputs should be numbers, not NaN
    tax_val = s.js("""
        (function(){
            var el = document.getElementById('settings-tax-rate');
            return el ? parseFloat(el.value) : null;
        })()
    """)
    credit_val = s.js("""
        (function(){
            var el = document.getElementById('settings-credit-rate');
            return el ? parseFloat(el.value) : null;
        })()
    """)
    run._assert("settings", "Tax-rate input has a numeric value", isinstance(tax_val, (int, float)) and tax_val >= 0,
                f"got: {tax_val!r}")
    run._assert("settings", "Credit-rate input has a numeric value", isinstance(credit_val, (int, float)) and credit_val >= 0,
                f"got: {credit_val!r}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 2: Cart arithmetic — subtotal, credit deduction, tax
# ─────────────────────────────────────────────────────────────────────────────

def test_cart_arithmetic(s: CDPSession, run: QARunner):
    """Grand total = subtotal − credit + tax.  Numbers must be consistent."""
    clear_cart(s)

    # Need at least one item
    status = search_for(s, name="Lightning Bolt")
    tray_open = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    if not tray_open:
        run._skip("cart_math", "Cart arithmetic (no search results available)", f"status={status!r}")
        return

    added = add_first_result(s)
    if not added:
        run._skip("cart_math", "Cart arithmetic (no result card to click)", "")
        return

    cart_len = s.js("window.__posTest.state.cart.length")
    run._assert("cart_math", "Cart has 1 item after add", cart_len == 1, f"len={cart_len}")

    subtotal = read_subtotal(s)
    grand    = read_grand_total(s)
    run._assert("cart_math", "Subtotal > 0 for Lightning Bolt", subtotal > 0, f"subtotal={subtotal}")

    # With zero credit the grand total should equal subtotal (possibly +tax)
    credit_input = s.js("document.getElementById('credit-input')?.value")
    if str(credit_input).strip() in ("", "0", "0.0", "0.00"):
        # Read tax rate and compute expected grand
        tax_pct  = s.js("parseFloat(document.getElementById('settings-tax-rate')?.value || '0')")
        tax_pct  = tax_pct if isinstance(tax_pct, (int, float)) else 0.0
        expected = round(subtotal * (1 + tax_pct / 100), 2)
        # Allow ±$0.02 for rounding
        ok = abs(grand - expected) <= 0.02
        run._assert("cart_math", f"Grand total ({grand:.2f}) ≈ subtotal ({subtotal:.2f}) × (1 + tax {tax_pct}%)",
                    ok, f"expected≈{expected:.2f} got={grand:.2f}")
    else:
        run._skip("cart_math", "Tax/credit parity check (credit already filled in)", "")

    # Apply $1.00 credit; grand should drop by ~$1
    s.js("document.getElementById('credit-input').value = '1.00'")
    s.js("document.getElementById('credit-input').dispatchEvent(new Event('input', {bubbles:true}))")
    time.sleep(0.3)
    grand_after_credit = read_grand_total(s)
    run._assert("cart_math", "Grand total decreases when $1 credit applied",
                grand_after_credit < grand, f"before={grand:.2f} after={grand_after_credit:.2f}")

    # Remove credit
    s.js("document.getElementById('credit-input').value = ''")
    s.js("document.getElementById('credit-input').dispatchEvent(new Event('input', {bubbles:true}))")
    time.sleep(0.3)
    grand_reset = read_grand_total(s)
    run._assert("cart_math", "Grand total restores after credit removed",
                abs(grand_reset - grand) <= 0.02,
                f"original={grand:.2f} after_reset={grand_reset:.2f}")

    clear_cart(s)


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 3: Cart item UI — condition/foil dropdowns, remove button, undo toast
# ─────────────────────────────────────────────────────────────────────────────

def test_cart_item_ui(s: CDPSession, run: QARunner):
    """Cart row renders correctly and remove + undo work."""
    clear_cart(s)

    status = search_for(s, name="Island")
    tray_open = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    if not tray_open:
        run._skip("cart_ui", "Cart item UI (no search results)", f"status={status!r}")
        return

    if not add_first_result(s):
        run._skip("cart_ui", "Cart item UI (no result card)", "")
        return

    # Cart list should have at least one row
    rows = s.js("document.querySelectorAll('#cart-list .cart-item, #cart-list [data-action=\"remove\"]').length")
    run._assert("cart_ui", "Cart row appears in #cart-list", rows and rows > 0, f"rows={rows}")

    # Condition selector in cart row
    cond_sel = s.js("""
        (function(){
            var row = document.querySelector('#cart-list .cart-item, #cart-list li');
            if (!row) return null;
            var sel = row.querySelector('select[data-field="condition"], select.condition-select, select');
            return sel ? sel.options.length : 0;
        })()
    """)
    run._assert("cart_ui", "Cart row has a condition <select> with options",
                isinstance(cond_sel, int) and cond_sel > 0, f"options={cond_sel}")

    # Remove button present
    remove_btn = s.js("!!document.querySelector('#cart-list [data-action=\"remove\"]')")
    run._assert("cart_ui", "Cart row has a remove button", remove_btn is True)

    # Click remove; undo toast should appear briefly
    s.js("document.querySelector('#cart-list [data-action=\"remove\"]').click()")
    time.sleep(0.4)

    cart_empty = s.js("window.__posTest.state.cart.length == 0")
    run._assert("cart_ui", "Cart empty after remove click", cart_empty is True,
                f"len={s.js('window.__posTest.state.cart.length')}")

    # Undo toast — look for any toast/snackbar/undo element
    undo_visible = s.js("""
        (function(){
            var el = document.querySelector('#undo-toast, .undo-toast, [id*="undo"], [class*="undo"]');
            if (!el) return 'no-element';
            var style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
                ? 'visible' : 'hidden';
        })()
    """)
    run._assert("cart_ui", "Undo toast appears after remove",
                undo_visible == "visible", f"result={undo_visible!r}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 4: Search edge cases
# ─────────────────────────────────────────────────────────────────────────────

def test_search_edge_cases(s: CDPSession, run: QARunner):
    """Search handles empty inputs, whitespace, and garbage gracefully."""

    # 1. Submit with completely empty fields → should not hang or crash
    s.js("document.getElementById('manual-name').value = ''")
    s.js("document.getElementById('manual-num').value  = ''")
    s.js("""document.getElementById('manual-add-form')
               .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
    time.sleep(1.0)
    tray_after_empty = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    status_after_empty = s.js("document.getElementById('manual-status')?.textContent || ''")
    run._assert("search_edge", "Empty submit does not open tray or crash",
                # either the tray is closed, or status says something (not in mid-search forever)
                not tray_after_empty or "Searching" not in str(status_after_empty),
                f"tray_open={tray_after_empty} status={status_after_empty!r}")

    # 2. Very short name (1 char) — should not crash
    try:
        status_one_char = search_for(s, name="a")
        crashed = False
    except CDPError:
        crashed = True
    run._assert("search_edge", "1-character search doesn't crash CDP session", not crashed)

    # 3. Name with HTML special chars — injection guard
    try:
        status_xss = search_for(s, name='<script>alert(1)</script>')
        xss_in_dom = s.js("document.getElementById('manual-status')?.innerHTML?.includes('<script>') || false")
        run._assert("search_edge", "HTML in search name not injected raw into status DOM",
                    xss_in_dom is False, f"innerHTML contains literal <script>: {xss_in_dom}")
    except CDPError as e:
        run._assert("search_edge", "HTML in search name not injected raw", True,
                    f"JS exception (acceptable): {e}")

    # 4. Search results tray closes when Escape is pressed
    search_for(s, name="Island")
    tray_open = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    if tray_open:
        s.js("document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))")
        time.sleep(0.3)
        tray_after_esc = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        run._assert("search_edge", "Escape key closes search results tray",
                    tray_after_esc is False, f"tray still open={tray_after_esc}")
    else:
        run._skip("search_edge", "Escape closes tray (tray was not open)", f"status={status_one_char!r}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 5: Search result card rendering
# ─────────────────────────────────────────────────────────────────────────────

def test_result_card_rendering(s: CDPSession, run: QARunner):
    """Result cards render all required visual fields correctly."""
    status = search_for(s, name="Lightning Bolt")
    tray_open = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    if not tray_open:
        run._skip("result_cards", "Result card rendering (no results)", f"status={status!r}")
        return

    n_cards = s.js("document.querySelectorAll('#manual-results-grid .result-card').length")
    run._assert("result_cards", "At least one result card rendered",
                isinstance(n_cards, int) and n_cards > 0, f"cards={n_cards}")

    # Check fields on first card
    card_data = s.js("""
        (function(){
            var card = document.querySelector('#manual-results-grid .result-card');
            if (!card) return null;
            var img  = card.querySelector('img');
            var name = card.querySelector('.result-name, .card-name, [class*="name"]');
            var set  = card.querySelector('.result-set,  .card-set,  [class*="set"]');
            var price= card.querySelector('.result-price,.card-price,[class*="price"]');
            return {
                hasImg:   !!img,
                imgSrc:   img ? img.src.slice(0,60) : null,
                hasName:  !!name,
                nameText: name ? name.textContent.trim().slice(0,40) : null,
                hasSet:   !!set,
                hasPrice: !!price,
                priceText:price ? price.textContent.trim() : null,
            };
        })()
    """)
    if card_data is None:
        run._skip("result_cards", "Card data extraction", "null result")
        return

    run._assert("result_cards", "Result card has an <img>",          card_data.get("hasImg") is True)
    run._assert("result_cards", "Result card img.src is non-empty",   bool(card_data.get("imgSrc")),
                f"src={card_data.get('imgSrc')!r}")
    run._assert("result_cards", "Result card has a name element",     card_data.get("hasName") is True,
                f"name={card_data.get('nameText')!r}")
    run._assert("result_cards", "Result card name is non-empty",      bool(card_data.get("nameText")))
    run._assert("result_cards", "Result card has a price element",    card_data.get("hasPrice") is True,
                f"price={card_data.get('priceText')!r}")

    price_text = card_data.get("priceText") or ""
    run._assert("result_cards", "Result card price text starts with $",
                price_text.startswith("$") or price_text == "—" or price_text == "",
                f"price={price_text!r}")

    # Inventory count on card: if card has an inventory badge, it must be a non-negative integer
    inv_badge = s.js("""
        (function(){
            var card = document.querySelector('#manual-results-grid .result-card');
            if (!card) return null;
            var badge = card.querySelector('.inv-count, .inventory-count, [class*="inv"]');
            return badge ? badge.textContent.trim() : 'none';
        })()
    """)
    run._assert("result_cards", "Inventory badge (if present) is non-negative number or absent",
                inv_badge == "none" or (inv_badge or "").isdigit() or inv_badge is None,
                f"badge text={inv_badge!r}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 6: Product line quick-tabs
# ─────────────────────────────────────────────────────────────────────────────

def test_product_line_tabs(s: CDPSession, run: QARunner):
    """Product-line quick tabs exist for all configured lines and switching works."""
    tabs = s.js("""
        (function(){
            var tabs = document.querySelectorAll('#pl-quick-tabs [data-plid], #pl-quick-tabs .pl-tab');
            return Array.from(tabs).map(t => ({
                id:    t.getAttribute('data-plid'),
                label: t.textContent.trim(),
            }));
        })()
    """)
    run._assert("pl_tabs", "Product line tabs rendered", isinstance(tabs, list) and len(tabs) >= 2,
                f"tabs={tabs}")

    if not isinstance(tabs, list) or len(tabs) == 0:
        return

    # Click each tab and check the PL switches
    for tab in tabs:
        plid = tab.get("id")
        label = tab.get("label", "")
        if plid is None:
            continue
        s.js(f"document.querySelector('#pl-quick-tabs [data-plid=\"{plid}\"]')?.click()")
        time.sleep(0.5)
        active_pl = s.js("window.__posTest.state.currentProductLineId")
        # currentProductLineId may be a number or string
        ok = str(active_pl) == str(plid)
        run._assert("pl_tabs", f"Clicking '{label}' (id={plid}) switches currentProductLineId",
                    ok, f"expected={plid!r} got={active_pl!r}")

        # Manual-set wrap visibility — showSetCode drives it
        cfg = s.js(f"JSON.stringify(window.__posTest.PRODUCT_LINE_CONFIGS[{plid}]?.showSetCode)")
        should_show_set = cfg == "true"
        set_wrap = s.js("""
            (function(){
                var el = document.getElementById('manual-set-wrap');
                if (!el) return 'missing';
                var s = window.getComputedStyle(el);
                return s.display !== 'none' ? 'visible' : 'hidden';
            })()
        """)
        # If showSetCode is True, wrapper should be visible (not hidden / display:none)
        if should_show_set:
            run._assert("pl_tabs", f"'{label}': set-code input visible when showSetCode=true",
                        set_wrap == "visible", f"display={set_wrap}")
        else:
            run._assert("pl_tabs", f"'{label}': set-code input hidden when showSetCode=false",
                        set_wrap == "hidden", f"display={set_wrap}")

    # Switch back to MTG (id=1) for subsequent tests
    s.js("document.querySelector('#pl-quick-tabs [data-plid=\"1\"]')?.click()")
    time.sleep(0.4)


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 7: Checkout modal safety (read-only — never clicks Proceed)
# ─────────────────────────────────────────────────────────────────────────────

def test_checkout_modal_safety(s: CDPSession, run: QARunner):
    """Confirm modal appears on checkout; dismiss it without proceeding."""
    clear_cart(s)

    # Add an item so checkout doesn't early-exit on empty cart
    status = search_for(s, name="Island")
    tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    if not tray or not add_first_result(s):
        run._skip("checkout_safety", "Checkout modal safety (no results)", f"status={status!r}")
        return

    # Click checkout
    s.js("document.getElementById('checkout-btn').click()")
    time.sleep(0.5)

    confirm_open = s.js("document.getElementById('confirm-modal').classList.contains('open')")
    run._assert("checkout_safety", "Confirm modal opens on Checkout click",
                confirm_open is True, f"open={confirm_open}")

    checkout_pipeline_open = s.js("document.getElementById('checkout-modal').classList.contains('open')")
    run._assert("checkout_safety", "Checkout pipeline modal NOT open yet (waiting for confirm)",
                checkout_pipeline_open is False, f"open={checkout_pipeline_open}")

    # Read the confirm body — should describe what will happen
    body_text = s.js("document.getElementById('confirm-modal-body')?.textContent?.trim() || ''")
    run._assert("checkout_safety", "Confirm modal body has descriptive text",
                len(str(body_text)) > 10, f"text={body_text[:80]!r}")

    # Must have both Cancel and Proceed buttons
    cancel_btn  = s.js("document.getElementById('confirm-cancel-btn') !== null")
    proceed_btn = s.js("document.getElementById('confirm-proceed-btn') !== null")
    run._assert("checkout_safety", "Confirm modal has Cancel button",  cancel_btn is True)
    run._assert("checkout_safety", "Confirm modal has Proceed button", proceed_btn is True)

    # SAFETY: dismiss with Cancel — do NOT click Proceed
    s.js("document.getElementById('confirm-cancel-btn').click()")
    time.sleep(0.3)
    confirm_closed   = not s.js("document.getElementById('confirm-modal').classList.contains('open')")
    pipeline_closed  = not s.js("document.getElementById('checkout-modal').classList.contains('open')")
    run._assert("checkout_safety", "Confirm modal closed after Cancel",        confirm_closed)
    run._assert("checkout_safety", "Checkout pipeline still closed after Cancel", pipeline_closed)

    clear_cart(s)


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 8: History modal
# ─────────────────────────────────────────────────────────────────────────────

def test_history_modal(s: CDPSession, run: QARunner):
    """History modal opens, renders a table, and closes."""
    # Find the history button
    history_btn = s.js("""
        !!document.querySelector('#history-btn, [id*="history"], [data-modal="history"], .history-btn')
    """)
    if not history_btn:
        run._skip("history", "History modal (no trigger button found)", "")
        return

    run._assert("history", "History trigger button exists", history_btn is True)

    s.js("document.querySelector('#history-btn, [id*=\"history\"], [data-modal=\"history\"], .history-btn').click()")
    time.sleep(1.5)   # allow sheet data to populate

    modal_open = s.js("""
        (function(){
            var m = document.querySelector('[id*="history-modal"], .history-modal, #history-modal');
            return m ? m.classList.contains('open') : false;
        })()
    """)
    run._assert("history", "History modal opens", modal_open is True, f"open={modal_open}")

    if modal_open:
        # Check for a table or list of rows
        rows = s.js("""
            (function(){
                var m = document.querySelector('[id*="history-modal"], #history-modal');
                if (!m) return 0;
                return m.querySelectorAll('tr, .history-row, li').length;
            })()
        """)
        run._assert("history", "History modal shows content rows",
                    isinstance(rows, int) and rows > 0, f"rows={rows}")

        # Close with Escape
        s.js("document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))")
        time.sleep(0.3)
        still_open = s.js("""
            (function(){
                var m = document.querySelector('[id*="history-modal"], #history-modal');
                return m ? m.classList.contains('open') : false;
            })()
        """)
        run._assert("history", "Escape closes history modal", still_open is False, f"still_open={still_open}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 9: Inventory status display
# ─────────────────────────────────────────────────────────────────────────────

def test_inventory_status(s: CDPSession, run: QARunner):
    """Inventory status element shows sensible data."""
    inv_el = s.js("""
        (function(){
            var el = document.getElementById('inventory-status');
            if (!el) return null;
            return {
                text:    el.textContent.trim().slice(0, 80),
                visible: window.getComputedStyle(el).display !== 'none',
            };
        })()
    """)
    if inv_el is None:
        run._skip("inventory_status", "Inventory status element (not found)", "#inventory-status missing")
        return

    run._assert("inventory_status", "#inventory-status is visible", inv_el.get("visible") is True,
                f"display=none")
    text = inv_el.get("text", "")
    run._assert("inventory_status", "#inventory-status has non-empty text", len(text) > 0, f"text={text!r}")

    # Text should contain a number (inventory size) or the word "loading"
    has_number_or_loading = any(c.isdigit() for c in text) or "load" in text.lower() or "sync" in text.lower()
    run._assert("inventory_status", "#inventory-status text contains a count or status word",
                has_number_or_loading, f"text={text!r}")

    # Inventory map should have entries
    inv_size = s.js("window.__posTest.inventory?.size")
    run._assert("inventory_status", "Inventory map has entries",
                isinstance(inv_size, int) and inv_size > 0, f"size={inv_size}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 10: Session / connection indicator
# ─────────────────────────────────────────────────────────────────────────────

def test_session_indicator(s: CDPSession, run: QARunner):
    """The session / connection indicator shows a valid state."""
    # scanner-status or connection indicator
    scan_status = s.js("document.getElementById('scanner-status')?.textContent?.trim() || null")
    conn_gate   = s.js("document.getElementById('connection-gate-modal') !== null")

    run._assert("session_ui", "#connection-gate-modal exists in DOM", conn_gate is True)

    # Gate modal should NOT be open (we're connected)
    gate_open = s.js("document.getElementById('connection-gate-modal').classList.contains('open')")
    run._assert("session_ui", "Connection gate modal is NOT open (session active)",
                gate_open is False, f"open={gate_open}")

    # sessionOk should be true (or the test-hook reports it)
    session_ok = s.js("window.__posTest.sessionOk")
    run._assert("session_ui", "sessionOk is true", session_ok is True, f"sessionOk={session_ok}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 11: Pricing display — resolvePrice vs cart row price
# ─────────────────────────────────────────────────────────────────────────────

def test_pricing_display(s: CDPSession, run: QARunner):
    """resolvePrice output matches what is displayed in the cart row."""
    clear_cart(s)

    status = search_for(s, name="Black Lotus")
    tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    if not tray:
        # Fall back to something we know exists
        status = search_for(s, name="Mountain")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    if not tray or not add_first_result(s):
        run._skip("pricing", "Pricing display (no search results)", f"status={status!r}")
        return

    # Get cart item's price as displayed
    displayed_price = s.js("""
        (function(){
            var row = document.querySelector('#cart-list .cart-item, #cart-list li');
            if (!row) return null;
            var el = row.querySelector('[class*="price"], .item-price, .cart-price');
            return el ? el.textContent.trim() : null;
        })()
    """)
    run._assert("pricing", "Cart row shows a price",
                displayed_price is not None and "$" in str(displayed_price),
                f"displayed={displayed_price!r}")

    # resolvePrice on the state cart item
    computed_price = s.js("""
        (function(){
            var item = window.__posTest.state.cart[0];
            if (!item) return null;
            return window.__posTest.resolvePrice(item);
        })()
    """)
    run._assert("pricing", "resolvePrice returns a positive number for cart[0]",
                isinstance(computed_price, (int, float)) and computed_price > 0,
                f"resolvePrice={computed_price!r}")

    if displayed_price and computed_price:
        try:
            disp_val = float(str(displayed_price).replace("$","").replace(",","").strip())
            # Allow small rounding difference
            ok = abs(disp_val - computed_price) < 0.02
            run._assert("pricing", "Displayed price matches resolvePrice",
                        ok, f"displayed={disp_val:.4f} resolvePrice={computed_price:.4f}")
        except ValueError:
            run._skip("pricing", "Price numeric comparison (parse failed)", f"text={displayed_price!r}")

    clear_cart(s)


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 12: Keyboard accessibility — focus trap and Escape handling
# ─────────────────────────────────────────────────────────────────────────────

def test_keyboard_accessibility(s: CDPSession, run: QARunner):
    """Modal focus trap and Escape key dismissal."""
    clear_cart(s)

    # Open confirm modal via checkout (need item in cart)
    status = search_for(s, name="Forest")
    tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
    if not tray or not add_first_result(s):
        run._skip("keyboard", "Keyboard accessibility (need cart item)", f"status={status!r}")
        return

    s.js("document.getElementById('checkout-btn').click()")
    time.sleep(0.5)
    confirm_open = s.js("document.getElementById('confirm-modal').classList.contains('open')")

    if not confirm_open:
        run._skip("keyboard", "Focus trap check (confirm modal didn't open)", "")
        clear_cart(s)
        return

    # Focus should be inside the modal (focus trap)
    focused_in_modal = s.js("""
        (function(){
            var m = document.getElementById('confirm-modal');
            var focused = document.activeElement;
            return m && m.contains(focused);
        })()
    """)
    run._assert("keyboard", "Focus trapped inside confirm modal", focused_in_modal is True,
                f"focus_in_modal={focused_in_modal}")

    # Escape closes it
    s.js("document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))")
    time.sleep(0.3)
    closed = not s.js("document.getElementById('confirm-modal').classList.contains('open')")
    run._assert("keyboard", "Escape key closes confirm modal", closed is True, f"still_open={not closed}")

    # After close, focus should return to checkout button (or body)
    focus_ok = s.js("""
        (function(){
            var el = document.activeElement;
            return el.id === 'checkout-btn'
                || el.tagName === 'BODY'
                || document.getElementById('checkout-btn').contains(el);
        })()
    """)
    run._assert("keyboard", "Focus returns to checkout-btn or body after modal close",
                focus_ok is True, f"focused_id={s.js('document.activeElement?.id')}")

    clear_cart(s)


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 13: Clear Cart button
# ─────────────────────────────────────────────────────────────────────────────

def test_clear_cart_button(s: CDPSession, run: QARunner):
    """Clear Cart button exists, removes all items, shows undo."""
    # Find the button
    btn_id = s.js("""
        (function(){
            var ids = ['clear-cart-btn','clear-cart','btn-clear-cart'];
            for (var id of ids) if (document.getElementById(id)) return id;
            var el = Array.from(document.querySelectorAll('button')).find(
                b => /clear.?cart/i.test(b.textContent)
            );
            return el ? (el.id || el.className) : null;
        })()
    """)
    run._assert("clear_cart_btn", "Clear Cart button found in DOM", btn_id is not None, f"id={btn_id!r}")

    if btn_id is None:
        return

    # Add two items
    clear_cart(s)
    for name in ["Lightning Bolt", "Mountain"]:
        st = search_for(s, name=name)
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if tray:
            add_first_result(s)
            time.sleep(0.3)

    cart_len = s.js("window.__posTest.state.cart.length")
    if not (isinstance(cart_len, int) and cart_len > 0):
        run._skip("clear_cart_btn", "Clear Cart (could not add items to cart)", f"len={cart_len}")
        return

    # Click Clear Cart
    s.js(f"document.getElementById({btn_id!r})?.click() || "
         f"Array.from(document.querySelectorAll('button'))"
         f".find(b => /clear.?cart/i.test(b.textContent))?.click()")
    time.sleep(0.5)

    cart_after = s.js("window.__posTest.state.cart.length")
    run._assert("clear_cart_btn", "Cart is empty after Clear Cart click",
                cart_after == 0, f"len={cart_after}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 14: Shopify settings panel rendering
# ─────────────────────────────────────────────────────────────────────────────

def test_shopify_settings(s: CDPSession, run: QARunner):
    """Shopify settings tab renders all expected fields (no form submission)."""
    # Find the Shopify tab trigger
    shopify_trigger = s.js("""
        (function(){
            var el = document.querySelector(
                '[data-tab="shopify"], [data-panel="shopify"], '
                '#shopify-tab, [id*="shopify-tab"], [class*="shopify-tab"]'
            );
            return el ? (el.id || el.getAttribute('data-tab') || 'found') : null;
        })()
    """)
    if shopify_trigger is None:
        # Try clicking a tab labelled "Shopify"
        s.js("""
            (function(){
                Array.from(document.querySelectorAll('.tab, [role="tab"], button'))
                     .find(e => /shopify/i.test(e.textContent))?.click();
            })()
        """)
        time.sleep(0.3)
    else:
        s.js("""
            (function(){
                var el = document.querySelector(
                    '[data-tab="shopify"], [data-panel="shopify"], '
                    '#shopify-tab, [id*="shopify-tab"], [class*="shopify-tab"]'
                );
                if (el) el.click();
            })()
        """)
        time.sleep(0.3)

    # Check fields
    shopify_fields = {
        "shopify-domain":          "Shopify store domain input",
        "shopify-sync-toggle":     "Shopify sync toggle",
    }
    for fid, label in shopify_fields.items():
        present = s.js(f"document.getElementById({fid!r}) !== null")
        run._assert("shopify_settings", f"#{fid} present ({label})", present is True)

    # Sync status button/indicator
    sync_ui = s.js("""
        !!document.querySelector('#shopify-backfill-btn, #shopify-sync-btn, '
            + '[id*="shopify-backfill"], [id*="shopify-sync"], '
            + '[class*="shopify-sync"]')
    """)
    run._assert("shopify_settings", "Shopify sync button/indicator present", sync_ui is True)

    # The domain input should NOT contain credentials or be pre-filled with garbage
    domain_val = s.js("document.getElementById('shopify-domain')?.value || ''")
    # Must be empty or a valid shopify store name (no spaces, no protocol)
    ok = domain_val == "" or ("://" not in domain_val and " " not in domain_val)
    run._assert("shopify_settings", "Shopify domain field value is clean (no protocol/spaces)",
                ok, f"value={domain_val!r}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 15: Number formatting utility functions (pure JS, no network)
# ─────────────────────────────────────────────────────────────────────────────

def test_utility_functions(s: CDPSession, run: QARunner):
    """Core utility functions (roundCents, stripLeadingZeros, normNum) behave correctly."""

    cases_round = [
        ("roundCents(1.005)",       1.01),
        ("roundCents(1.004)",       1.00),
        ("roundCents(-0.5)",       -0.5),
        ("roundCents(0)",           0.0),
        ("roundCents(null)",        0.0),
        ("roundCents(undefined)",   0.0),
        ("roundCents('2.50')",      2.5),
    ]
    for expr, expected in cases_round:
        got = s.js(f"window.__posTest.roundCents ? window.__posTest.roundCents({expr.split('(')[1][:-1]}) : window.__posTest.resolvePrice && null")
        # Try direct module call via test hook
        got = s.js(f"(function(){{ var f=window.__posTest.roundCents; return f?f({expr.split('(', 1)[1][:-1]}):null; }})()")
        if got is None:
            run._skip("utils", f"roundCents: {expr} → {expected}", "roundCents not exported to test hook")
            continue
        run._assert("utils", f"roundCents({expr.split('(', 1)[1][:-1]}) = {expected}",
                    abs(float(got) - expected) < 0.001, f"got={got!r}")

    # normNum from httpHelpers — available via __posTest if exported
    norm_cases = [
        ("'0251'",  "251"),
        ("'001'",   "1"),
        ("'251'",   "251"),
        ("'71/99'", "71/99"),
        ("'OP06-018'", "OP06-018"),
    ]
    for inp, expected in norm_cases:
        got = s.js(f"(function(){{ var f=window.__posTest.normNum; return f?f({inp}):null; }})()")
        if got is None:
            run._skip("utils", f"normNum({inp}) = {expected!r}", "normNum not exported to test hook")
            break
        run._assert("utils", f"normNum({inp}) = {expected!r}", got == expected, f"got={got!r}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 16: Chip/scanner UI
# ─────────────────────────────────────────────────────────────────────────────

def test_chip_ui(s: CDPSession, run: QARunner):
    """Chip container exists; scanner-status shows a coherent value."""
    chip_container = s.js("document.getElementById('chip-container') !== null")
    run._assert("chip_ui", "#chip-container exists", chip_container is True)

    chip_count = s.js("document.getElementById('chip-container')?.children.length")
    run._assert("chip_ui", "#chip-container children count is a non-negative number",
                isinstance(chip_count, int) and chip_count >= 0, f"count={chip_count}")

    scanner_status = s.js("document.getElementById('scanner-status')?.textContent?.trim() || null")
    run._assert("chip_ui", "#scanner-status element exists",
                scanner_status is not None, "element missing")

    # scanner-status should not contain raw JS variable names or errors
    if scanner_status:
        bad_strings = ["undefined", "null", "NaN", "TypeError", "ReferenceError"]
        for bad in bad_strings:
            run._assert("chip_ui", f"scanner-status text does not contain '{bad}'",
                        bad.lower() not in str(scanner_status).lower(),
                        f"text={scanner_status!r}")


# ─────────────────────────────────────────────────────────────────────────────
# GROUP 17: pendingBatchIds / queue display
# ─────────────────────────────────────────────────────────────────────────────

def test_queue_state(s: CDPSession, run: QARunner):
    """pendingBatchIds starts as empty array; batchQueue counter shows 0."""
    batch_ids = s.js("JSON.stringify(window.__posTest.pendingBatchIds)")
    run._assert("queue", "pendingBatchIds is a JSON array",
                isinstance(batch_ids, str) and batch_ids.startswith("["), f"got={batch_ids!r}")

    parsed = json.loads(batch_ids) if isinstance(batch_ids, str) else []
    run._assert("queue", "pendingBatchIds starts empty (no leftover batches)",
                len(parsed) == 0, f"ids={parsed}")

    # Queue counter element (if present)
    queue_el = s.js("""
        (function(){
            var el = document.querySelector('#batch-queue-count, #queue-count, [id*="queue-count"]');
            return el ? el.textContent.trim() : 'missing';
        })()
    """)
    if queue_el != "missing":
        run._assert("queue", "Queue counter shows 0 on fresh load",
                    queue_el == "0" or queue_el == "", f"text={queue_el!r}")


# ─────────────────────────────────────────────────────────────────────────────
# ENTRY POINT
# ─────────────────────────────────────────────────────────────────────────────

GROUPS_TO_RUN = [
    ("SETTINGS PANEL",           test_settings_panel),
    ("CART ARITHMETIC",          test_cart_arithmetic),
    ("CART ITEM UI",             test_cart_item_ui),
    ("SEARCH EDGE CASES",        test_search_edge_cases),
    ("RESULT CARD RENDERING",    test_result_card_rendering),
    ("PRODUCT LINE TABS",        test_product_line_tabs),
    ("CHECKOUT MODAL SAFETY",    test_checkout_modal_safety),
    ("HISTORY MODAL",            test_history_modal),
    ("INVENTORY STATUS",         test_inventory_status),
    ("SESSION INDICATOR",        test_session_indicator),
    ("PRICING DISPLAY",          test_pricing_display),
    ("KEYBOARD ACCESSIBILITY",   test_keyboard_accessibility),
    ("CLEAR CART BUTTON",        test_clear_cart_button),
    ("SHOPIFY SETTINGS",         test_shopify_settings),
    ("UTILITY FUNCTIONS",        test_utility_functions),
    ("CHIP / SCANNER UI",        test_chip_ui),
    ("QUEUE STATE",              test_queue_state),
]


def main():
    print("=" * 62)
    print("  TCGplayer POS — Manual QA Session")
    print("  (read-only: no sheet or TCGplayer writes)")
    print("=" * 62)

    try:
        s, hook = connect_and_inject()
    except Exception as e:
        print(f"\n{FAIL} Could not connect: {e}")
        return 1

    run = QARunner()

    try:
        for label, fn in GROUPS_TO_RUN:
            run.run_group(label, fn, s)
    finally:
        # Remove injected hook and close
        try:
            s.remove_on_load(hook)
        except Exception:
            pass
        try:
            s.close()
        except Exception:
            pass

    return run.print_summary()


if __name__ == "__main__":
    sys.exit(main())
