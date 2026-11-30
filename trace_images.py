#!/usr/bin/env python3
"""
Reload the extension, re-run the Island search, and check how many
previously-failing items now get real images.
"""
import json, sys, time
sys.path.insert(0, "/home/dean/repos/tcg-pos/tests")
from cdp import CDPSession

cdp = CDPSession()
cdp.connect_to_title("TCGplayer POS")

# Reload the page so the new code is active
print("Reloading POS page…")
cdp.reload(ignore_cache=True)
time.sleep(3)

# Re-run the same 'island' name search
print("Submitting 'island' search…")
# The search form is opened via a UI action; find it and submit
cdp.js("""
(function() {
  const n = document.getElementById('manual-num');
  const m = document.getElementById('manual-name');
  const s = document.getElementById('manual-set');
  if (n) n.value = '';
  if (m) m.value = 'island';
  if (s) s.value = '';
  document.getElementById('manual-form')
    ?.dispatchEvent(new Event('submit', {bubbles:true,cancelable:true}));
})()
""")

print("Waiting 8s for search + extra image fetches…")
time.sleep(8)

results = cdp.js("""
(function() {
  const grid = document.getElementById('manual-results-grid');
  if (!grid || !grid._results) return null;
  return grid._results.map(c => ({
    name:         c.name,
    num:          c.num,
    fromInventory:c.fromInventory ?? false,
    imgType:      !c.img                           ? 'EMPTY'
                : c.img.includes('placehold.co')   ? 'PLACEHOLDER'
                : c.img.includes('tcgplayer')      ? 'TCGPLAYER'
                : 'OTHER',
  }));
})()
""")

if results is None:
    print("No _results on grid (form may not be open yet).")
else:
    total      = len(results)
    real       = [r for r in results if r['imgType'] not in ('PLACEHOLDER','EMPTY')]
    ph         = [r for r in results if r['imgType'] == 'PLACEHOLDER']

    print(f"\nTotal : {total}   Real images : {len(real)}   Placeholders : {len(ph)}")

    if ph:
        print("\nStill placeholder:")
        for r in ph:
            print(f"  {r['name']!r}  #{r['num']}")
    else:
        print("\nAll items have real images! ✓")

    print("\nFull breakdown:")
    for r in results:
        inv = '[I]' if r['fromInventory'] else '[C]'
        ok  = '✓' if r['imgType'] != 'PLACEHOLDER' else '✗'
        print(f"  {ok} {inv} [{r['imgType']:<18}] {r['name'][:42]:<42} #{r['num']}")

cdp.close()
print("\nDone.")
