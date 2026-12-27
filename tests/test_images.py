# test_images.py — image enrichment quality tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestImages(POSFunctionalTestBase):

    def test_images__inventory_items_with_known_patterns_get_real_images(self, s, run):
        """
        Inventory items whose product name contains a parenthesised collector
        number like '(0284)' or a keyword variant like '(Showcase)' must
        have a real TCGplayer image URL after enrichment, not an SVG placeholder.
        These are the patterns the two-stage extra-search retry was written to fix.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("images",
                      "Zero-padded / keyword variants get real images",
                      "inventory not loaded")
            return

        s.js("window.__posTest.switchProductLine(1)")   # MTG
        time.sleep(0.8)
        self._do_search(s, "Island")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("images",
                      "Zero-padded / keyword variants get real images",
                      "Island search returned nothing")
            return

        # Wait for the extra-image searches to settle (poll for stability rather
        # than a fixed sleep — Forest/Island can generate many invNeedingImages entries).
        self._wait_for_stable_images(s, timeout=40)

        failing = s.js(r"""
            (function(){
              const PAT = /\(0\d+\)|\(Showcase\)|\(Borderless\)|\(Extended Art\)|\(Surge Foil\)/i;
              return (document.getElementById('manual-results-grid')._results || [])
                .filter(r => r.fromInventory && PAT.test(r.name) &&
                             (!r.img || r.img.startsWith('data:image/svg+xml')))
                .map(r => r.name + ' #' + r.num);
            })()
        """)
        run._assert("images",
                    "Zero-padded / keyword variant items all get real images",
                    failing == [],
                    f"still on placeholder: {failing}")

    def test_images__regression_uniquepairs_dedup_shared_basekey(self, s, run):
        """
        Regression: uniquePairs was deduplicated by baseNameKey, so two inventory
        items that share the same stripped-name + number (same baseNameKey) but
        have different full names collapsed to a single extra-search entry.  The
        last item in the array overwrote the earlier one; if its search failed,
        BOTH items were left with placeholder images even though the other item's
        search would have returned a real image.

        Invariant tested: within a broad name search result, for any group of
        fromInventory items that share the same collector number, if AT LEAST ONE
        member of the group has a real image then ALL members must have a real
        image.  A mix (some real, some placeholder at the same number) is the
        precise signature of this regression.

        Canonical example: 'Forest (0286)' and 'Forest (B)' both #286.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("images",
                      "Regression: uniquePairs shared-baseNameKey items all enriched",
                      "inventory not loaded")
            return

        s.js("window.__posTest.switchProductLine(1)")   # MTG
        time.sleep(0.8)
        self._do_search(s, "Forest")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("images",
                      "Regression: uniquePairs shared-baseNameKey items all enriched",
                      "Forest search returned nothing")
            return

        # Poll until placeholder count stabilises rather than using a fixed sleep.
        # 'Forest' triggers many invNeedingImages entries (one per unique collector
        # number) so enrichment can take 20–30 s; a fixed sleep risks a CDP timeout.
        self._wait_for_stable_images(s, timeout=40)

        mixed_groups = s.js(r"""
            (function(){
              const results = document.getElementById('manual-results-grid')._results || [];
              const inv = results.filter(r => r.fromInventory);

              // Group by collector number.  Within each group check for mixed state.
              const byNum = {};
              for (const r of inv) {
                const k = String(r.num || '');
                (byNum[k] = byNum[k] || []).push(r);
              }

              const mixed = [];
              for (const [num, group] of Object.entries(byNum)) {
                if (group.length < 2) continue;
                const isPh    = u => !u || u.startsWith('data:image/svg+xml');
                const hasReal = group.some(r => !isPh(r.img));
                const hasPh   = group.some(r => isPh(r.img));
                if (hasReal && hasPh) {
                  mixed.push({
                    num,
                    items: group.map(r => r.name + ' img=' + (isPh(r.img) ? 'PH' : 'REAL')),
                  });
                }
              }
              return mixed;
            })()
        """)
        run._assert("images",
                    "Regression: no same-number group has mixed real/placeholder images",
                    mixed_groups == [],
                    f"mixed groups: {mixed_groups}")

    def test_images__regression_coreNameKey_variant_suffix(self, s, run):
        """
        Regression: baseNameKey stripped only the trailing paren group.  When the
        catalog returns a name like 'Forest (254) - Full Art' for an inventory item
        named simply 'Forest' #254, the keys diverged:
          catalog  baseNameKey → 'forest (254) - full art|254'
          inventory baseNameKey → 'forest|254'
        No match was found, so the item kept its placeholder image.

        Fix: coreNameKey strips ALL paren groups and any ' - Variant' suffix,
        producing 'forest|254' for both sides.

        Invariant tested: within a broad name search result, for any fromInventory
        item whose name contains no parentheses ('plain name'), if another item with
        the SAME collector number has a real image, the plain-name item must also
        have a real image (they refer to the same card; the catalog just uses a
        different naming convention for it).

        Canonical example: inventory 'Forest' #254  vs  catalog 'Forest (254) - Full Art'.
        """
        inv_size = s.js("window.__posTest.inventory.size")
        if not isinstance(inv_size, int) or inv_size == 0:
            run._skip("images",
                      "Regression: plain-name items matched via coreNameKey",
                      "inventory not loaded")
            return

        s.js("window.__posTest.switchProductLine(1)")   # MTG
        time.sleep(0.8)
        self._do_search(s, "Forest")
        tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
        if not tray:
            run._skip("images",
                      "Regression: plain-name items matched via coreNameKey",
                      "Forest search returned nothing")
            return

        self._wait_for_stable_images(s, timeout=40)

        # Build the assertion entirely in JS to avoid re-serialising the whole results array.
        failing = s.js(r"""
            (function(){
              const results = document.getElementById('manual-results-grid')._results || [];
              const inv = results.filter(r => r.fromInventory);

              // Index all inv items by number.
              const byNum = {};
              for (const r of inv) {
                const k = String(r.num || '');
                (byNum[k] = byNum[k] || []).push(r);
              }

              // For each plain-name item (no parens in name), check whether any
              // other item at the same number has a real image.  If so, the
              // plain-name item must also be real.
              const failed = [];
              const isPh = u => !u || u.startsWith('data:image/svg+xml');
              for (const r of inv) {
                if (/\(/.test(r.name)) continue;          // skip items that already have parens
                if (!isPh(r.img)) continue;               // already real
                const siblings = (byNum[String(r.num)] || [])
                  .filter(s2 => s2 !== r && !isPh(s2.img));
                if (siblings.length > 0) {
                  failed.push(r.name + ' #' + r.num +
                              ' (sibling with real img: ' + siblings[0].name + ')');
                }
              }
              return failed;
            })()
        """)
        run._assert("images",
                    "Regression: plain-name items get real images when "
                    "sibling at same number has a real image",
                    failing == [],
                    f"plain-name items left on placeholder: {failing}")

    def test_images__catalog_results_never_have_empty_img(self, s, run):
        """
        Every catalog-sourced result (fromInventory=false) must have a non-empty
        img field.  An empty src is worse than a placeholder — it generates a
        broken-image icon and fires no error event for the fallback handler.
        """
        prev_instock = bool(s.js("document.getElementById('btn-instock-toggle')?.classList.contains('active') || false"))
        try:
            self._do_search(s, "Lightning Bolt", catalog=True)
            tray = s.js("document.getElementById('manual-results-tray').classList.contains('open')")
            if not tray:
                run._skip("images", "Catalog results never have empty img", "search returned nothing")
                return
            empty_img = s.js("""
                (document.getElementById('manual-results-grid')._results || [])
                .filter(r => !r.fromInventory && (!r.img || r.img === ''))
                .map(r => r.name)
            """)
            run._assert("images", "No catalog result has an empty img",
                        empty_img == [], f"empty img: {empty_img}")
        finally:
            self._set_instock_only(s, prev_instock)

    def test_images__image_error_handler_replaces_broken_src(self, s, run):
        """
        Injecting a broken img src into a .card-img-fallback element must trigger
        the delegated error handler and replace it with the activeConfig fallback
        or an inline SVG placeholder, never leaving src empty.
        """
        result = s.js("""
            (function(){
              // Create a detached img, attach to body so event capture works
              const img = document.createElement('img');
              img.className = 'card-img-fallback';
              img.src = 'https://tcgplayer-cdn.tcgplayer.com/product/__broken_test__.jpg';
              document.body.appendChild(img);
              // Poll after a short delay — error fires async
              return new Promise(resolve => {
                setTimeout(() => {
                  const src = img.src;
                  document.body.removeChild(img);
                  resolve(src);
                }, 1500);
              });
            })()
        """, timeout=5)
        run._assert("images", "Error handler replaces broken img src",
                    result and "data:image/svg+xml" in str(result),
                    f"src after error='{str(result)[:80]}'")

    def test_images__preview_hidden_for_placeholder_images(self, s, run):
        """
        Hovering over a card-img-fallback that has a data:image/svg+xml placeholder
        src must NOT show the card-preview panel.
        """
        result = s.js("""
            (async function(){
              const img = document.createElement('img');
              img.className = 'card-img-fallback';
              img.src = 'data:image/svg+xml;charset=UTF-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2296%22%20height%3D%22134%22%3E%3C%2Fsvg%3E';
              document.body.appendChild(img);

              img.dispatchEvent(new MouseEvent('mouseover', {bubbles:false, clientX:200, clientY:300}));
              await new Promise(r => setTimeout(r, 250));
              const previewDisplay = document.getElementById('card-preview')?.style.display;
              document.body.removeChild(img);
              return previewDisplay;
            })()
        """, timeout=5)
        run._assert("images", "Preview panel stays hidden for SVG placeholder images",
                    result in ("none", "", None),
                    f"card-preview display='{result}'")

    def test_images__preview_shown_for_real_tcgplayer_image(self, s, run):
        """
        Hovering over a card-img-fallback with a real tcgplayer-cdn URL must
        make the card-preview panel visible after the hover debounce.
        """
        result = s.js("""
            (async function(){
              const img = document.createElement('img');
              img.className = 'card-img-fallback';
              img.src = 'https://tcgplayer-cdn.tcgplayer.com/product/449179_200w.jpg';
              document.body.appendChild(img);

              img.dispatchEvent(new MouseEvent('mouseover', {bubbles:false, clientX:400, clientY:300}));
              await new Promise(r => setTimeout(r, 250));
              const previewDisplay = document.getElementById('card-preview')?.style.display;
              img.dispatchEvent(new MouseEvent('mouseout', {bubbles:false}));
              document.body.removeChild(img);
              return previewDisplay;
            })()
        """, timeout=5)
        run._assert("images", "Preview panel shown for real TCGplayer image",
                    result == "block",
                    f"card-preview display='{result}'")
