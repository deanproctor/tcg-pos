#!/usr/bin/env python3
"""Quick verification script for the DTK+plains and 251+plains fixes.
Run this after reopening the POS popup fresh."""

import sys, time, json
sys.path.insert(0, '/home/dean/repos/tcg-pos')
from tests.cdp_debug import CDP

c = CDP()

# Wait for idle
print("Waiting for fresh idle page...")
for i in range(15):
    time.sleep(1)
    st = c.get("document.getElementById('manual-status')?.textContent?.trim()")
    if st is not None and 'Scryfall' not in st and 'Searching' not in st:
        print(f"  Ready: {repr(st)}")
        break
    print(f"  t+{i+1}s: {repr(st)}")
else:
    print("FAIL: page never became idle — close and reopen the popup first")
    sys.exit(1)

def run_search(label, set_code, num, name, wait=20):
    c.fire(f"document.getElementById('manual-set').value={json.dumps(set_code)}")
    c.fire(f"document.getElementById('manual-num').value={json.dumps(num)}")
    c.fire(f"document.getElementById('manual-name').value={json.dumps(name)}")
    time.sleep(0.3)
    c.fire("document.querySelector('#manual-add-form [type=submit]').click()")
    for i in range(wait):
        time.sleep(1)
        st = c.get("document.getElementById('manual-status')?.textContent?.trim()")
        if st and 'Scryfall' not in st and 'Searching' not in st:
            tray = c.get("document.getElementById('manual-results-tray')?.classList?.contains('open')")
            items = c.get("""Array.from(document.querySelectorAll('#manual-results-tray li'))
              .map(e => e.textContent.trim().slice(0,80)).slice(0,5)""") or []
            dtk_items = [x for x in items if 'Dragon' in x or 'DTK' in x or '250' in x or '251' in x or '252' in x]
            ok = tray and len(items) > 0
            print(f"[{'PASS' if ok else 'FAIL'}] {label}: {repr(st)}")
            for it in items[:3]:
                print(f"       {it}")
            return ok
    print(f"[FAIL] {label}: timed out at {repr(st)}")
    return False

# Close tray between tests
def close_tray():
    c.fire("document.getElementById('manual-results-tray')?.classList.remove('open')")
    time.sleep(0.5)

r1 = run_search("DTK+plains", set_code="DTK", num="", name="plains")
time.sleep(1); close_tray()
r2 = run_search("251+plains", set_code="", num="251", name="plains")

print(f"\n{'All tests passed!' if r1 and r2 else 'Some tests failed.'}")
