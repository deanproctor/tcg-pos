"""
POS CDP debug helper
====================
Quick-start script for diagnosing POS search / fetch behaviour via Chrome
remote debugging.  Import or run directly.

⚠️  Before debugging, read: tests/cdp_session_skill.md
    It documents the common failure modes (app not on window, reload doesn't
    pick up code changes, ERR_BLOCKED_BY_CLIENT, data polling, etc.).

Usage (interactive):
    python3 tests/cdp_debug.py

Usage (import):
    from tests.cdp_debug import CDP, search_tcg, do_search, verify_source

Key discoveries made during debugging (saves future rediscovery time):
  • storeFetch() calls window.fetch() directly in the popup — no background
    script relay.  The spy below intercepts it reliably.
  • Page.addScriptToEvaluateOnNewDocument does NOT fire for extension popups.
    Install the spy with js_fire() after the page is already loaded.
  • After Page.reload the spy is gone — reinstall it.  The spy checks
    window.__spy_on to avoid double-installation in a session.
  • awaitPromise=false is safe for simple value reads (window.X, element.value).
    Use js_await() (awaitPromise=true) only for async expressions.
  • TCGplayer searchcatalog body is nested under "SearchOptions"; response
    fields are TotalResults / Products[].{ProductName, Number, SetName}.
  • Product names embed the collector number WITHOUT zero-padding:
      "Plains (251)"   not  "Plains (0251)"
    so a SearchValue of "251 plains" finds it; "0251 plains" returns 0.
  • Form IDs: manual-add-form, inputs: manual-set / manual-num / manual-name.
    Submit button: #manual-add-form [type=submit]
  • Load the live source to confirm a code change is active:
      fetch(chrome.runtime.getURL('src/ui/pos.js'))  — see verify_source() below.
"""

import json, threading, time
import urllib.request, websocket   # pip install websocket-client

CDP_HOST = "172.31.192.1"
CDP_PORT = 19222

# ---------------------------------------------------------------------------
# Connection
# ---------------------------------------------------------------------------

class CDP:
    """Thin synchronous CDP wrapper."""

    def __init__(self, host=CDP_HOST, port=CDP_PORT, title_substr="TCGplayer"):
        no_proxy = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        targets  = json.loads(no_proxy.open(f"http://{host}:{port}/json").read())
        target   = next(t for t in targets if title_substr in t.get("title", ""))
        self._ws       = websocket.create_connection(
            target["webSocketDebuggerUrl"], suppress_origin=True, timeout=10)
        self._mid      = 0
        self._pending  = {}
        self._values   = {}
        self._lock     = threading.Lock()
        t = threading.Thread(target=self._reader, daemon=True)
        t.start()
        print(f"Connected to: {target['title']} ({target['id'][:8]}…)")

    def _reader(self):
        while True:
            try: raw = self._ws.recv()
            except: break
            try: msg = json.loads(raw)
            except: continue
            mid = msg.get("id")
            if mid is not None:
                with self._lock:
                    self._values[mid] = msg.get("result", {})
                    if mid in self._pending:
                        self._pending[mid].set()

    def _send(self, method, params=None, timeout=15):
        with self._lock:
            self._mid += 1
            mid = self._mid
            ev  = threading.Event()
            self._pending[mid] = ev
        self._ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        ok = ev.wait(timeout)
        with self._lock:
            val = self._values.pop(mid, {})
        return val if ok else None

    def fire(self, expr):
        """Evaluate JS and discard the result (fastest, non-blocking)."""
        self._send("Runtime.evaluate", {
            "expression": expr, "awaitPromise": False, "returnByValue": False})

    def get(self, expr, timeout=8):
        """Read a plain (non-Promise) JS value synchronously."""
        r = self._send("Runtime.evaluate", {
            "expression": expr, "awaitPromise": False,
            "returnByValue": True, "timeout": 5000}, timeout=timeout)
        if r is None:
            return None
        exc = r.get("exceptionDetails")
        if exc:
            return f"ERR: {exc.get('text', '')[:100]}"
        return r.get("result", {}).get("value")

    def wait(self, expr, timeout=20):
        """Evaluate an async JS expression and await its Promise."""
        r = self._send("Runtime.evaluate", {
            "expression": expr, "awaitPromise": True,
            "returnByValue": True,
            "timeout": max(1, timeout - 3) * 1000}, timeout=timeout)
        if r is None:
            return None
        exc = r.get("exceptionDetails")
        if exc:
            return f"ERR: {exc.get('text', '')[:120]}"
        res = r.get("result", {})
        if res.get("subtype") == "error":
            return f"ERR: {res.get('description', '')[:120]}"
        return res.get("value")

    def reload(self, wait_secs=8):
        """Hard-reload the page and wait for it to settle."""
        self._send("Page.reload", {"ignoreCache": True})
        time.sleep(wait_secs)

    def install_spy(self):
        """
        Wrap window.fetch so every call is logged in window.__fetchLog.
        Safe to call multiple times (skipped if already installed).
        Each log entry: { url, body (raw string), status, resp (raw text) }
        """
        self.fire("""(function(){
          if (window.__spy_on) return;
          window.__spy_on = true;
          window.__fetchLog = [];
          var _orig = window.fetch;
          window.fetch = function(url, opts) {
            var body = opts && opts.body ? String(opts.body) : '';
            var e = { url: String(url), body: body, status: 0, resp: '' };
            window.__fetchLog.push(e);
            var i = window.__fetchLog.length - 1;
            return _orig.apply(this, arguments).then(function(r) {
              window.__fetchLog[i].status = r.status;
              r.clone().text().then(function(t){ window.__fetchLog[i].resp = t; });
              return r;
            });
          };
        })()""")

    def clear_log(self):
        self.fire("window.__fetchLog = []")

    def dump_log(self, include_all=False):
        """Print a summary of every intercepted fetch to stdout."""
        n = self.get("(window.__fetchLog||[]).length") or 0
        print(f"{n} fetch entries")
        for i in range(n):
            url  = self.get(f"window.__fetchLog[{i}].url")
            body = self.get(f"window.__fetchLog[{i}].body")
            stat = self.get(f"window.__fetchLog[{i}].status")
            resp = self.get(f"window.__fetchLog[{i}].resp")
            if not include_all and "tcgplayer" not in str(url).lower() and \
                                   "scryfall"  not in str(url).lower():
                continue
            print(f"\n  [{i}] {url}")
            print(f"       status={stat}")
            if body:
                try:
                    b = json.loads(body)
                    sv = b.get("SearchOptions", b).get("SearchValue", "?")
                    print(f"       SearchValue={repr(sv)}")
                except Exception:
                    print(f"       body={body[:200]}")
            if resp:
                try:
                    rj = json.loads(resp)
                    total = rj.get("TotalResults", rj.get("totalItems", "?"))
                    prods = rj.get("Products", rj.get("results", []))
                    names = [(p.get("ProductName","?"), p.get("Number","?"),
                              p.get("SetName","?")) for p in prods[:5]]
                    print(f"       total={total}  first5={names}")
                except Exception:
                    print(f"       resp={resp[:150]}")


# ---------------------------------------------------------------------------
# Higher-level helpers
# ---------------------------------------------------------------------------

def search_tcg(cdp_conn, search_value, category_id="1", items_per_page="25"):
    """
    Make a synchronous searchcatalog POST and return the parsed response.
    Returns dict with keys: total, products (list of {name, num, set}).
    """
    body = json.dumps({"SearchOptions": {
        "SearchValue": search_value,
        "OnlyMyInventory": False,
        "ListingType": "AllListings",
        "SortColumn": "GameName",
        "SortDirection": "ASC",
        "PageIndex": 1,
        "ItemsPerPage": str(items_per_page),
        "CategoryId": str(category_id),
        "SetNameId": "0",
        "Rarity": "0",
        "IsSealed": "",
    }})
    result = cdp_conn.wait(f"""(async()=>{{
      const r = await fetch(
        'https://store.tcgplayer.com/admin/product/searchcatalog',
        {{ credentials:'include', method:'POST',
           headers:{{'X-Requested-With':'XMLHttpRequest',
                    'Content-Type':'application/json'}},
           body:{json.dumps(body)} }});
      const j = await r.json();
      return {{
        total: j.TotalResults,
        products: (j.Products||[]).map(p => ({{
          name: p.ProductName, num: p.Number, set: p.SetName
        }}))
      }};
    }})()""", timeout=20)
    return result


def do_search(cdp_conn, num="", name="", set_code="", wait_secs=12):
    """
    Fill the POS manual-add-form and click Add, then dump the fetch log.
    Requires the spy to already be installed (call cdp_conn.install_spy() first).
    """
    cdp_conn.clear_log()
    cdp_conn.fire(f"document.getElementById('manual-set').value={json.dumps(set_code)}")
    cdp_conn.fire(f"document.getElementById('manual-num').value={json.dumps(num)}")
    cdp_conn.fire(f"document.getElementById('manual-name').value={json.dumps(name)}")
    time.sleep(0.2)
    cdp_conn.fire("document.querySelector('#manual-add-form [type=submit]').click()")
    print(f"Searching: set={repr(set_code)} num={repr(num)} name={repr(name)}")
    print(f"Waiting {wait_secs}s for responses…")
    time.sleep(wait_secs)
    cdp_conn.dump_log()
    status = cdp_conn.get(
        "document.getElementById('manual-status')?.textContent?.trim()")
    print(f"\nStatus: {repr(status)}")


def verify_source(cdp_conn, symbol, context=300):
    """
    Fetch the live pos.js source from the extension bundle and return
    the text around the first occurrence of `symbol`.  Use this to confirm
    that a code change has actually been picked up by the browser.

        verify_source(c, 'altNumForNameQuery')
    """
    src = cdp_conn.wait("""(async()=>{
      const r = await fetch(chrome.runtime.getURL('src/ui/pos.js'));
      return await r.text();
    })()""", timeout=15)
    if not src or isinstance(src, str) and src.startswith("ERR"):
        print(f"Could not load pos.js: {src}")
        return
    idx = src.find(symbol)
    if idx < 0:
        print(f"'{symbol}' not found in pos.js")
        return
    snippet = src[max(0, idx - 20): idx + context]
    print(f"--- pos.js around '{symbol}' ---")
    print(snippet)


# ---------------------------------------------------------------------------
# Quick self-test when run directly
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    c = CDP()

    print("\n--- Verifying altNumForNameQuery fix is loaded ---")
    verify_source(c, "altNumForNameQuery")

    print("\n--- Confirming '251 plains' finds #251 cards ---")
    r = search_tcg(c, "251 plains")
    if r:
        print(f"TotalResults: {r.get('total')}")
        for p in (r.get("products") or [])[:8]:
            flag = " ← #251!" if str(p.get("num")) == "251" else ""
            print(f"  {p.get('name','?'):40s}  num={p.get('num','?'):5}  set={p.get('set','?')}{flag}")

    print("\n--- Installing spy, then testing POS form with 251+plains ---")
    c.install_spy()
    do_search(c, num="251", name="plains")
