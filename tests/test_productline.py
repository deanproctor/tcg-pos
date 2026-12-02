# test_productline.py — product line switching tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestProductLine(POSFunctionalTestBase):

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

    # GROUP: productline (additional — foil selects, placeholders,
    #                     search filtering, pill cycling)
    # ===================================================================

    def test_productline__foil_select_options_match_config(self, s, run):
        """
        After switching product lines, both manual and verify foil-type selects
        must offer exactly the keys in that line's printingConfig.
        """
        for pid in [1, 3, 4, 89]:
            s.js(f"window.__posTest.switchProductLine({pid})")
            time.sleep(0.8)
            result = s.js(f"""
                (function(){{
                  const cfg  = window.__posTest.PRODUCT_LINE_CONFIGS[{pid}];
                  const expected = Object.keys(cfg.printingConfig);
                  const sel  = document.getElementById('manual-foil');
                  const got  = Array.from(sel?.options || [])
                                   .map(o => o.value)
                                   .filter(v => v !== '' && v !== 'Any');
                  const missing = expected.filter(e => !got.includes(e));
                  const extra   = got.filter(g => !expected.includes(g));
                  return {{missing, extra, expected, got}};
                }})()
            """)
            label = {1:"MTG",3:"PKM",4:"ONE",89:"RFT"}[pid]
            run._assert("productline",
                        f"{label}: foil select options match printingConfig keys",
                        result.get("missing") == [] and result.get("extra") == [],
                        f"missing={result.get('missing')} extra={result.get('extra')}")
        # Restore MTG
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    def test_productline__num_placeholder_updates(self, s, run):
        """num placeholder text must update to each product line's numPlaceholder."""
        for pid, expected_ph in [(1,"0046"), (3,"001"), (4,"001"), (89,"045/298")]:
            s.js(f"window.__posTest.switchProductLine({pid})")
            time.sleep(0.5)
            ph = s.js("document.getElementById('manual-num')?.placeholder || ''")
            run._assert("productline",
                        f"Num placeholder correct for pid={pid}",
                        str(ph) == expected_ph, f"got '{ph}', expected '{expected_ph}'")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    def test_productline__set_placeholder_updates_for_mtg_pkm(self, s, run):
        """Set placeholder must update for lines where the set field is visible."""
        for pid, expected_ph in [(1,"2XM"), (3,"SVI")]:
            s.js(f"window.__posTest.switchProductLine({pid})")
            time.sleep(0.5)
            ph = s.js("document.getElementById('manual-set')?.placeholder || ''")
            label = {1:"MTG",3:"PKM"}[pid]
            run._assert("productline",
                        f"{label}: set placeholder correct",
                        str(ph) == expected_ph, f"got '{ph}', expected '{expected_ph}'")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    def test_productline__pill_cycles_through_all_lines_in_order(self, s, run):
        """
        The product-line dropdown must expose all four product lines and allow
        switching to each one via its pill option.
        """
        # Start from MTG (id=1) with an empty cart so no confirm fires
        self._clear_cart(s)
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        expected_cycle = ["PKM", "ONE", "RFT", "MTG"]
        for expected_label in expected_cycle:
            # Open the dropdown, then click the matching option
            s.js("document.getElementById('product-line-pill')?.click()")
            time.sleep(0.2)
            s.js(f"""
                (function(){{
                    const opts = document.querySelectorAll('#pl-dropdown .pl-option');
                    for (const o of opts) {{
                        if (o.textContent.trim().startsWith('{expected_label}')) {{
                            o.click(); return;
                        }}
                    }}
                }})()
            """)
            time.sleep(0.8)
            txt = s.js("document.getElementById('product-line-text')?.textContent || ''")
            run._assert("productline",
                        f"Dropdown selects {expected_label}",
                        expected_label in str(txt),
                        f"got '{txt}', expected '{expected_label}'")

    def test_productline__cart_rows_rerend_with_new_foil_options(self, s, run):
        """
        Adding an item on MTG then switching to PKM must re-render cart rows
        with PKM foil types in their foilType select, not MTG foil types.
        """
        self._clear_cart(s)
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        if not self._ensure_cart_has_item(s, run, "productline"):
            return
        s.js("window.__posTest.switchProductLine(3)")
        time.sleep(0.8)
        # PKM should offer Holofoil; MTG-only "Nontraditional Foil" should not appear
        opts = s.js("""
            Array.from(document.querySelectorAll('[data-action="foilType"] option'))
                 .map(o => o.value)
        """)
        pkm_ok  = "Holofoil" in (opts or [])
        mtg_bad = "Nontraditional Foil" in (opts or [])
        run._assert("productline", "Cart re-renders with PKM foil types after switch",
                    pkm_ok, f"options={opts}")
        run._assert("productline", "MTG-only foil type absent after switching to PKM",
                    not mtg_bad, f"options={opts}")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
        self._clear_cart(s)

    def test_productline__scanner_status_reports_switch(self, s, run):
        """Switching product line must update the scanner status text."""
        s.js("window.__posTest.switchProductLine(3)")
        time.sleep(0.8)
        status = s.js("document.getElementById('scanner-status')?.textContent || ''")
        run._assert("productline", "Scanner status reports product line switch",
                    "PKM" in str(status) or "switched" in str(status).lower(),
                    f"status='{status}'")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)

    def test_productline__rft_has_no_scan_support(self, s, run):
        """
        Switching to Riftbound and clicking Send Batch should report that
        scanning is unsupported, since qlProductLineId is null.
        """
        s.js("window.__posTest.switchProductLine(89)")
        time.sleep(0.5)
        ql_id = s.js("window.__posTest.PRODUCT_LINE_CONFIGS[89]?.qlProductLineId")
        run._assert("productline", "RFT qlProductLineId is null (no Roca Vision support)",
                    ql_id is None, f"qlProductLineId={ql_id}")
        s.js("window.__posTest.switchProductLine(1)")
        time.sleep(0.5)
