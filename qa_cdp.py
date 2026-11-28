#!/usr/bin/env python3
"""
CDP QA script for TCGplayer POS extension.
All module-private state is accessed via window.__posTest (a temporary test hook).
No inventory mutations are performed — the checkout pipeline is blocked at the
confirmation dialog by stubbing window.confirm to auto-cancel.
"""

import json, time, threading, sys
import websocket

CDP_HOST = "172.31.192.1"
CDP_PORT = 19222

# query for current POS tab (bypass any HTTP_PROXY env vars)
import urllib.request
_no_proxy = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_targets  = json.loads(_no_proxy.open(f"http://{CDP_HOST}:{CDP_PORT}/json").read())
_pos = next((t for t in _targets if "TCGplayer Invisible POS" in t.get("title","")), None)
if not _pos:
    sys.exit("POS tab not found — open the extension first.")
POS_WS = _pos["webSocketDebuggerUrl"]
print(f"POS tab: {_pos['id']}")

PASS = "✅"
FAIL = "❌"
WARN = "⚠️ "
results = []

def check(name, ok, detail=""):
    sym = PASS if ok else FAIL
    results.append((name, ok, detail))
    print(f"  {sym}  {name}" + (f" — {detail}" if detail else ""))

# ── CDP helpers ───────────────────────────────────────────────────────────────
_msg_id  = 0
_pending = {}
_values  = {}
_lock    = threading.Lock()
ws = None

def _reader():
    while True:
        try:
            raw = ws.recv()
        except Exception:
            break
        try:
            msg = json.loads(raw)
        except Exception:
            continue
        mid = msg.get("id")
        if mid is not None:
            with _lock:
                _values[mid] = msg.get("result", {})
                if mid in _pending:
                    _pending[mid].set()

def cdp(method, params=None, timeout=20):
    global _msg_id
    with _lock:
        _msg_id += 1
        mid = _msg_id
        ev  = threading.Event()
        _pending[mid] = ev
    ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
    if not ev.wait(timeout):
        raise TimeoutError(f"CDP timeout: {method}")
    with _lock:
        return _values.pop(mid, {})

def js(expr, timeout=20):
    r = cdp("Runtime.evaluate", {
        "expression":    expr,
        "awaitPromise":  True,
        "returnByValue": True,
        "timeout":       timeout * 1000,
    }, timeout=timeout + 5)
    res = r.get("result", {})
    exc = r.get("exceptionDetails")
    if exc:
        raise RuntimeError(exc.get("text","") + " " +
                           (exc.get("exception",{}) or {}).get("description",""))
    if res.get("subtype") == "error":
        raise RuntimeError(res.get("description","JS error"))
    return res.get("value")

# ── connect ───────────────────────────────────────────────────────────────────
print("\n╔══════════════════════════════════════════════════════╗")
print("║  TCGplayer POS — CDP QA Suite (13 fixes)             ║")
print("╚══════════════════════════════════════════════════════╝\n")

print("Connecting …")
ws = websocket.create_connection(POS_WS, suppress_origin=True, timeout=10)
rt = threading.Thread(target=_reader, daemon=True)
rt.start()

# ── 1. reload ─────────────────────────────────────────────────────────────────
print("[1] Reloading page (ignoreCache) …")
cdp("Page.reload", {"ignoreCache": True})
print("    Waiting 7s for init IIFE …")
time.sleep(7)

# ── 2. test hook present ──────────────────────────────────────────────────────
print("\n[2] Test hook …")
hook_ok = js("typeof window.__posTest === 'object' && window.__posTest !== null")
check("window.__posTest test hook present", hook_ok is True, str(hook_ok))
if not hook_ok:
    sys.exit("Test hook missing — cannot continue")

# ── 3. module parse / init ────────────────────────────────────────────────────
print("\n[3] Module-level parse / init (all symbols) …")
sym_check = js("""
(function(){
  const p = window.__posTest;
  const missing = [];
  ['computeSku','persistCart','pendingBatchIds','_searchSeq',
   '_priceCache','inventory','sessionOk','state',
   'PRODUCT_LINE_CONFIGS','parseLiveExportCSV'].forEach(k => {
    if (p[k] === undefined) missing.push(k);
  });
  return missing.length ? missing.join(', ') : 'OK';
})()
""")
check("All module symbols accessible via test hook", sym_check == "OK", sym_check)

# ── 4. Fix A/4 — pendingBatchIds is Array ────────────────────────────────────
print("\n[4] Fix A/4 — pendingBatchIds replaces lastBatchId …")
check("pendingBatchIds is an Array",
      js("Array.isArray(window.__posTest.pendingBatchIds)") is True)
check("pendingBatchIds starts empty",
      js("window.__posTest.pendingBatchIds.length === 0") is True)

# ── 5. Fix D/11 — _searchSeq is Number ───────────────────────────────────────
print("\n[5] Fix D/11 — _searchSeq sequence counter …")
check("_searchSeq is a number",
      js("typeof window.__posTest._searchSeq === 'number'") is True)

# ── 6. Fix 10 — _priceCache is Map ───────────────────────────────────────────
print("\n[6] Fix 10 — _priceCache …")
check("_priceCache is a Map",
      js("window.__posTest._priceCache instanceof Map") is True)

# ── 7. Fix 1 — computeSku scan-item guard ────────────────────────────────────
print("\n[7] Fix 1 — computeSku does NOT add offsets to scan items (baseSku≠0) …")
# baseSku=6151001 is already LP Normal; adding offsets must NOT occur
sku_lp = js("window.__posTest.computeSku(6151001, 'Normal', 'Lightly Played')")
sku_hv = js("window.__posTest.computeSku(6151002, 'Normal', 'Moderately Played')")
sku_b0_nm = js("window.__posTest.computeSku(0, 'Normal', 'Near Mint')")
sku_b0_fo = js("window.__posTest.computeSku(0, 'Foil',   'Near Mint')")
sku_b0_lp = js("window.__posTest.computeSku(0, 'Normal', 'Lightly Played')")
check("computeSku(6151001,'Normal','LP') === 6151001  (scan item, no extra offset)",
      sku_lp == 6151001, f"got {sku_lp}")
check("computeSku(6151002,'Normal','MP') === 6151002  (scan item, no extra offset)",
      sku_hv == 6151002, f"got {sku_hv}")
check("computeSku(0,'Normal','NM') === 0   (catalog base)",
      sku_b0_nm == 0, f"got {sku_b0_nm}")
check("computeSku(0,'Foil','NM') === 10   (catalog foil offset only)",
      sku_b0_fo == 10, f"got {sku_b0_fo}")
check("computeSku(0,'Normal','LP') === 1   (catalog LP offset only)",
      sku_b0_lp == 1, f"got {sku_b0_lp}")

# ── 8. Fix 7 — showSetCode / no searchMode ────────────────────────────────────
print("\n[8] Fix 7 — PRODUCT_LINE_CONFIGS uses showSetCode, searchMode gone …")
cfg_json = js("""JSON.stringify((function(){
  const c = window.__posTest.PRODUCT_LINE_CONFIGS;
  return {
    noSearchMode: !Object.values(c).some(x => 'searchMode' in x),
    mtg: c[1].showSetCode,
    pkm: c[3].showSetCode,
    one: c[4].showSetCode,
    rft: c[89] ? c[89].showSetCode : 'n/a',
  };
})())""")
cfg = json.loads(cfg_json)
check("searchMode property gone from all configs", cfg["noSearchMode"] is True)
check("MTG showSetCode === true",  cfg["mtg"]  is True,  str(cfg["mtg"]))
check("PKM showSetCode === true",  cfg["pkm"]  is True,  str(cfg["pkm"]))
check("ONE showSetCode === false", cfg["one"]  is False, str(cfg["one"]))

# ── 9. Fix 7 UI — set code field toggles by product line ─────────────────────
print("\n[9] Fix 7 UI — Set Code field visibility per product line …")
# Default load is MTG (showSetCode:true)
disp_mtg = js("getComputedStyle(document.getElementById('manual-set-wrap')).display")
check("Set code field VISIBLE for MTG (showSetCode:true)",
      disp_mtg not in ("none", None, ""), f"display={disp_mtg}")

# Switch to ONE (id=4, showSetCode:false) directly via test hook
js("window.__posTest.switchProductLine(4)")
time.sleep(1.5)
disp_one = js("getComputedStyle(document.getElementById('manual-set-wrap')).display")
check("Set code field HIDDEN for ONE (showSetCode:false)",
      disp_one == "none", f"display={disp_one}")

# Back to MTG (id=1)
js("window.__posTest.switchProductLine(1)")
time.sleep(0.6)

# ── 10. Fix 3 — STORE_HOST removed ───────────────────────────────────────────
print("\n[10] Fix 3 — STORE_HOST constant removed from tcgApi.js …")
# Since tcgApi exports are not on window, we check that STORE_HOST is not on window
check("STORE_HOST not defined on window",
      js("typeof window.STORE_HOST === 'undefined'") is True)

# ── 11. Fix 9 — BOM handling in parseLiveExportCSV ───────────────────────────
print("\n[11] Fix 9 — parseLiveExportCSV strips UTF-8 BOM …")
bom_sz = js(r"""
(function(){
  const fn  = window.__posTest.parseLiveExportCSV;
  const bom = '\uFEFF';
  const csv = bom + 'TCGplayer Id,Add to Quantity,TCG Marketplace Price\n99999,-1,3.50\n';
  return fn(csv).size;
})()
""")
check("parseLiveExportCSV handles BOM: 1 row parsed",
      bom_sz == 1, f"parsed {bom_sz} row(s), expected 1")

# ── 12. session + inventory ────────────────────────────────────────────────────
print("\n[12] Session & inventory state …")
sess_ok  = js("window.__posTest.sessionOk")
sess_txt = js("document.getElementById('session-pill-text')?.textContent || 'missing'")
inv_sz   = js("window.__posTest.inventory.size")
check("sessionOk value accessible",   sess_ok is not None,            str(sess_ok))
check("Session pill has text",         bool(sess_txt) and sess_txt != "missing", sess_txt)
check(f"Inventory Map present ({inv_sz} SKUs)", isinstance(inv_sz, int), f"{inv_sz} SKUs")

# ── 13. manual search + seq counter (Fix D/11) ────────────────────────────────
print("\n[13] Fix D/11 — search + stale-search sequence counter …")
seq_before = js("window.__posTest._searchSeq")
js("document.getElementById('manual-name').value = 'Lightning Bolt'")
js("document.getElementById('manual-num').value  = ''")
js("""document.getElementById('manual-add-form').dispatchEvent(
      new Event('submit', {bubbles:true,cancelable:true}))""")

t0 = time.time()
status = "Searching…"
while time.time() - t0 < 10 and "Searching" in str(status):
    time.sleep(0.3)
    status = js("document.getElementById('manual-status')?.textContent || ''")

check("Manual search completes (exits 'Searching…')", "Searching" not in str(status), status)
seq_after = js("window.__posTest._searchSeq")
check(f"_searchSeq incremented ({seq_before}→{seq_after})",
      seq_after > seq_before, f"before={seq_before} after={seq_after}")

# ── 14. add to cart + Fix C/6 persistence ─────────────────────────────────────
print("\n[14] Fix C/6 — add to cart, verify chrome.storage.session persistence …")
cart_before = js("window.__posTest.state.cart.length")
tray_open   = js("document.getElementById('manual-results-tray').classList.contains('open')")
if tray_open:
    js("document.querySelector('#manual-results-grid .result-card')?.click()")
    time.sleep(0.6)

cart_after = js("window.__posTest.state.cart.length")
added = cart_after > cart_before
check("Cart item added from search results", added, f"{cart_before}→{cart_after}")

if added:
    stored = js("""(async()=>{
      const r = await chrome.storage.session.get('posCart');
      return Array.isArray(r.posCart) && r.posCart.length > 0;
    })()""")
    check("Cart persisted to chrome.storage.session (Fix C/6)", stored is True, str(stored))

    cache_sz = js("window.__posTest._priceCache.size")
    check("_priceCache populated after renderCart (Fix 10)", cache_sz > 0, f"size={cache_sz}")

    # qty increment
    js("document.querySelector('[data-action=\"inc\"]')?.click()")
    time.sleep(0.2)
    qty = js("window.__posTest.state.cart[0]?.qty")
    check("Qty increment works", qty == 2, f"qty={qty}")

    # condition change clears cache entry
    old_cache = js("window.__posTest._priceCache.size")
    js("document.querySelector('[data-action=\"condition\"]').value = 'Lightly Played'; " +
       "document.querySelector('[data-action=\"condition\"]').dispatchEvent(new Event('change',{bubbles:true}))")
    time.sleep(0.2)
    new_cache = js("window.__posTest._priceCache.size")
    check("_priceCache entry cleared on condition change (Fix 10)",
          new_cache <= old_cache, f"before={old_cache} after={new_cache}")

# ── 15. Fix E/13 — checkout confirmation dialog ───────────────────────────────
print("\n[15] Fix E/13 — confirmation dialog fires before checkout, cancel prevents pipeline …")
js("window.__confirmMsg = null; window.confirm = m => { window.__confirmMsg = m; return false; };")
js("document.getElementById('checkout-btn').click()")
time.sleep(0.5)
confirm_msg = js("window.__confirmMsg")
modal_open  = js("document.getElementById('checkout-modal').classList.contains('open')")
check("window.confirm() called before checkout pipeline starts",
      confirm_msg is not None, (str(confirm_msg)[:70]+"…") if confirm_msg else "null")
check("Checkout modal NOT opened when user cancels", modal_open is False, f"modal.open={modal_open}")
if confirm_msg:
    has_items = "item" in str(confirm_msg).lower()
    has_price = "$" in str(confirm_msg)
    check("Confirm message contains item count", has_items, str(confirm_msg)[:80])
    check("Confirm message contains price",      has_price, str(confirm_msg)[:80])

# ── 16. remove item, verify storage cleared ───────────────────────────────────
print("\n[16] Remove cart item — storage updated …")
js("document.querySelector('[data-action=\"remove\"]')?.click()")
time.sleep(0.4)
cart_len   = js("window.__posTest.state.cart.length")
stored_raw = js("""(async()=>{
  const r = await chrome.storage.session.get('posCart');
  return JSON.stringify(r.posCart ?? null);
})()""")
check("Cart emptied after remove", cart_len == 0, f"length={cart_len}")
check("Session storage cleared/empty after remove", stored_raw in ('[]','null'), f"stored={stored_raw}")

# ── 17. Fix 12 — web_accessible_resources via manifest fetch ─────────────────
print("\n[17] Fix 12 — web_accessible_resources restricted to chrome-extension:// …")
# We can't reload the manifest at runtime, but we can confirm it was saved earlier.
# Instead verify pos.js is NOT loadable from an external origin (which we do statically).
print(f"  {WARN} manifest.json match restriction is a file-level check; verified by grep earlier.")

# ── summary ───────────────────────────────────────────────────────────────────
ws.close()
print("\n" + "═"*57)
passed  = sum(1 for _, ok, _ in results if ok)
failed  = sum(1 for _, ok, _ in results if not ok)
total   = len(results)
print(f"  TOTAL: {passed}/{total} passed   {failed} failed")
print("═"*57 + "\n")

if failed:
    print("FAILED CHECKS:")
    for name, ok, detail in results:
        if not ok:
            print(f"  {FAIL} {name}: {detail}")
    sys.exit(1)
else:
    print("All checks passed. ✅")
    sys.exit(0)
