# base.py — shared test helpers inherited by all test-group classes
import json, time
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, SEARCH_WAIT_S


class POSFunctionalTestBase:
    """Shared helper methods used by all test-group classes."""

    @staticmethod
    def _set_instock_only(s: CDPSession, active: bool) -> bool:
        """Set #btn-instock-toggle to `active`, returning the previous boolean state."""
        prev = bool(s.js("document.getElementById('btn-instock-toggle')?.classList.contains('active') || false"))
        if prev != bool(active):
            s.js("document.getElementById('btn-instock-toggle')?.click()")
            time.sleep(0.1)
        return prev

    def _ensure_cart_has_item(self, s, run, group: str) -> bool:
        """Add one item to the cart.  Returns False and skips if search yields nothing."""
        if s.js("window.__posTest.state.cart.length") > 0:
            return True
        prev_instock = bool(s.js("document.getElementById('btn-instock-toggle')?.classList.contains('active') || false"))
        try:
            self._do_search(s, "Lightning Bolt")
            tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
            if not tray:
                self._do_search(s, "Lightning Bolt", catalog=True)
                tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
            if not tray:
                run._skip(group, "__setup__ — ensure cart has item", "no search results")
                return False
            s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
            time.sleep(0.5)
            return s.js("window.__posTest.state.cart.length") > 0
        finally:
            self._set_instock_only(s, prev_instock)

    @staticmethod
    def _api_available(s: CDPSession) -> bool:
        """
        Return True if the TCGplayer catalog API is reachable and returning products.
        Uses a lightweight direct fetch rather than driving the UI, so it does not
        disturb the search tray or sequence counter.
        """
        result = s.js("""
            (async () => {
                try {
                    const r = await fetch('https://mp-search-api.tcgplayer.com/v1/search/request?q=Lightning+Bolt&isList=false', {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({
                            algorithm: 'sales_synonym_v2',
                            from: 0,
                            size: 1,
                            filters: { term: { productLineName: ['magic'] }, range: {}, match: {} },
                            listingSearch: { context: { cart: {} }, filters: { term: { sellerStatus: 'Live', channelId: 0 }, range: { quantity: { gte: 1 } }, exclude: { channelExclusion: 0 } } },
                            context: { cart: {}, shippingCountry: 'US', userProfile: {} },
                            settings: { useFuzzySearch: true, didYouMean: {} },
                            sort: {}
                        })
                    });
                    const d = await r.json();
                    const prods = d?.results?.[0]?.results || [];
                    return prods.length > 0;
                } catch (e) { return false; }
            })()
        """, timeout=20)
        return bool(result)

    @staticmethod
    def _do_search(s: CDPSession, name: str = "", num: str = "", catalog: bool = False) -> str:
        """Submit a search. When `catalog=True`, turns In Stock Only off so the tray keeps catalog results.
        Callers that need the prior toggle state restored should restore it after inspecting/clicking the tray."""
        if catalog:
            POSFunctionalTestBase._set_instock_only(s, False)
        s.js(f"document.getElementById('manual-name').value = {json.dumps(name)}")
        s.js(f"document.getElementById('manual-num').value  = {json.dumps(num)}")
        s.js("""document.getElementById('manual-add-form')
                   .dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))""")
        return POSFunctionalTestBase._wait_for_search(s)

    @staticmethod
    def _wait_for_search(s: CDPSession, timeout: int = SEARCH_WAIT_S) -> str:
        t0 = time.time()
        while time.time() - t0 < timeout:
            txt = s.js("document.getElementById('manual-status')?.textContent || ''")
            if txt and "Searching" not in str(txt):
                return str(txt)
            time.sleep(0.3)
        return s.js("document.getElementById('manual-status')?.textContent || 'timeout'")

    @staticmethod
    def _wait_for_stable_images(s: CDPSession, timeout: int = 40) -> None:
        """
        Poll _results until the placeholder count stops decreasing for two
        consecutive checks, indicating the async extra-image enrichment has
        settled.  Falls back to returning after `timeout` seconds regardless.
        Used by image-enrichment tests that wait for invNeedingImages searches.
        """
        prev_ph   = -1
        stable_ct = 0
        t0 = time.time()
        while time.time() - t0 < timeout:
            snap = s.js("""
                (function(){
                  const r = document.getElementById('manual-results-grid')?._results;
                  if (!r) return null;
                  return { total: r.length,
                           ph: r.filter(c => !c.img || c.img.startsWith('data:image/svg+xml')).length };
                })()
            """, timeout=30)
            if snap and isinstance(snap.get("total"), int) and snap["total"] > 0:
                ph = snap["ph"]
                if ph == prev_ph:
                    stable_ct += 1
                    if stable_ct >= 2:
                        return
                else:
                    stable_ct = 0
                prev_ph = ph
            time.sleep(1)

    @staticmethod
    def _clear_cart(s: CDPSession) -> None:
        s.js("""
            (function(){
                while (document.querySelector('[data-action="remove"]')) {
                    document.querySelector('[data-action="remove"]').click();
                }
            })()
        """)
        time.sleep(0.2)

    @staticmethod
    def _get_total_price(s: CDPSession) -> float:
        """Read the Subtotal display element."""
        txt = s.js("document.getElementById('total-subtotal')?.textContent || '$0.00'")
        try:
            return float(str(txt).replace("$", "").replace(",", "").strip())
        except ValueError:
            return 0.0

    @staticmethod
    def _get_due_price(s: CDPSession) -> float:
        """Read the Checkout Total (grand total) display element."""
        txt = s.js("document.getElementById('total-grand')?.textContent || '$0.00'")
        try:
            return float(str(txt).replace("$", "").replace(",", "").strip())
        except ValueError:
            return 0.0
