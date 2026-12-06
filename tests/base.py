# base.py — shared test helpers inherited by all test-group classes
import json, time
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, SEARCH_WAIT_S


class POSFunctionalTestBase:
    """Shared helper methods used by all test-group classes."""

    def _ensure_cart_has_item(self, s, run, group: str) -> bool:
        """Add one item to the cart.  Returns False and skips if search yields nothing."""
        if s.js("window.__posTest.state.cart.length") > 0:
            return True
        self._do_search(s, "Lightning Bolt")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip(group, "__setup__ — ensure cart has item", "no search results")
            return False
        s.js("document.querySelector('#manual-results-grid .result-card')?.click()")
        time.sleep(0.5)
        return s.js("window.__posTest.state.cart.length") > 0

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
                    const r = await fetch('/admin/product/searchcatalog', {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json; charset=UTF-8'},
                        credentials: 'include',
                        body: JSON.stringify({SearchOptions:{
                            SearchValue: 'Lightning Bolt',
                            OnlyMyInventory: false, ListingType: 'AllListings',
                            SortColumn: 'GameName', SortDirection: 'ASC',
                            PageIndex: 1, ItemsPerPage: '1',
                            CategoryId: '1', SetNameId: '0', Rarity: '0', IsSealed: ''
                        }})
                    });
                    const d = await r.json();
                    const prods = d.products || d.Products || [];
                    return prods.length > 0;
                } catch (e) { return false; }
            })()
        """, timeout=20)
        return bool(result)

    @staticmethod
    def _do_search(s: CDPSession, name: str = "", num: str = "") -> str:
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
                           ph: r.filter(c => !c.img || c.img.includes('placehold.co') || c.img.startsWith('data:image/svg+xml')).length };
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
