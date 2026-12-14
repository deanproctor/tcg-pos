# CDP Debugging Skill — Lessons from Live Sessions

> **⚠️ Read this before writing a single line of CDP code.**
> Every section below records a failure that actually happened in this project.
> The quick checklist is in §8.

This document records hard-won lessons from CDP debugging sessions in this project.
Consult it before starting any new session that uses the Chrome remote debugging protocol.

---

## 1. Connection

### 1.1 Title matching

The `CDP` class matches by `title_substr`. Titles change:

| Situation | Title used |
|---|---|
| Extension just loaded | `"chrome-extension://…/public/pos.html"` |
| Extension fully running | `"Magickal POS"` |
| Page in error state | `"chrome-extension://…/public/pos.html"` (title doesn't update) |

**Rule:** Always `CDP(title_substr="Magickal")` once the extension has started. If that
raises `StopIteration`, fall back to `title_substr="pos.html"`. Never assume the title
is stable — list targets first when unsure:

```python
import json, urllib.request
o = urllib.request.build_opener(urllib.request.ProxyHandler({}))
ts = json.loads(o.open("http://172.31.192.1:19222/json").read())
for t in ts:
    print(t["id"], repr(t.get("title","")), t.get("type"))
```

### 1.2 `app` is not a global

`app` is a module-scoped variable in `src/ui/pos.js` — **not** on `window`. Expressions
like `cdp.get("app.inventory.size")` always fail silently with `undefined`.

**Workaround:** Temporarily add `window.__dbgApp = app;` at the bottom of `pos.js`, then
reload the extension (not just the page — see §2). Remove it when done.

The debug line must be **outside** the `if (window.__POS_TEST_MODE)` block to always
run. The end of pos.js (after the closing `}` of the test hook block) is the right place.

### 1.3 CDP methods that don't exist on `cdp_debug.CDP`

The class has: `.fire()`, `.get()`, `.wait()`, `.reload()`, `.install_spy()`,
`.dump_log()`, `._send()`.

It does **not** have `.js_fire()` or `.eval()`. Using those raises `AttributeError`.
Use `.fire()` for fire-and-forget JS and `.get()` / `.wait()` for values.

---

## 2. Reloading the Extension vs the Page

This is the most common source of wasted time.

| What you want | What to do | What doesn't work |
|---|---|---|
| Pick up a JS source change | Reload the extension at `chrome://extensions/` (click ↺), then refresh the POS tab | `cdp.reload()` only refreshes the HTML page; JS modules served by the extension runtime are **not** re-read |
| Reload data (inventory, orders) | `cdp.reload()` or manually refresh | Sufficient for data, not for code |
| Confirm a code change is live | `verify_source(cdp, "symbol_name")` from `cdp_debug.py` | — |

**After an extension reload at `chrome://extensions/`:**
- The active tab may crash to `ERR_BLOCKED_BY_CLIENT` — especially if uBlock is running.
- `Page.navigate` to the extension URL also triggers `ERR_BLOCKED_BY_CLIENT`.
- The only reliable recovery is to **open a new tab manually** and paste the URL, or use
  `PUT http://172.31.192.1:19222/json/new?<url>` to open a tab via CDP, then wait for
  the user to dismiss any block:

```python
import urllib.request, json
o = urllib.request.build_opener(urllib.request.ProxyHandler({}))
req = urllib.request.Request(
    "http://172.31.192.1:19222/json/new?chrome-extension://miekgonajioafbnknaocdpkhiaegelal/public/pos.html",
    method="PUT"
)
t = json.loads(o.open(req).read())
print("New tab:", t["id"])
```

---

## 3. Waiting for Data to Load

The extension loads asynchronously: inventory, Scryfall sets, unshipped orders, and
Shopify auth all resolve at different times after page load.

**Pattern:** Poll with a short sleep rather than a fixed delay:

```python
import time
for i in range(20):
    time.sleep(2)
    inv    = cdp.get("window.__dbgApp?.inventory?.size")
    orders = cdp.get("window.__dbgApp?.unshippedOrders?.items?.length")
    if inv and orders:
        print(f"Ready: inv={inv} orders={orders}")
        break
    print(f"  t+{(i+1)*2}s: inv={inv} orders={orders}")
```

**Typical times after page load:**
- Inventory: ~3–5 s (from cached IDB) or ~10–20 s (fresh CSV)
- Scryfall sets: ~2–4 s (from cached IDB)
- Unshipped orders: ~5–15 s (live API call)

Do not assume data is present immediately after `cdp.reload()`.

---

## 4. Evaluating JS in the Extension Context

### 4.1 Return value size

CDP's `returnByValue` silently returns `None` / `undefined` when the serialized return
value is too large (Chrome's limit is ~100 KB). **Always** slice/truncate before
returning from complex expressions, or break queries into smaller pieces.

```js
// Bad — may hit size limit:
JSON.stringify(app.inventory)

// Good — targeted extraction:
JSON.stringify([...app.inventory.entries()].slice(0,5).map(([k,v]) => ({k, name: v.cardName})))
```

### 4.2 `awaitPromise`

- Use `.get()` (awaitPromise=false) for synchronous property reads.
- Use `.wait()` (awaitPromise=true) for `async` IIFE expressions with `await`.
- Never mix: a `.get()` on a Promise returns `undefined`, not an error.

### 4.3 Return `JSON.stringify(...)` not raw objects

CDP can only serialize primitives, plain objects, and arrays via `returnByValue`. 
Maps, Sets, class instances, and DOM nodes come back as `undefined`.  
Always convert to plain JSON inside the expression:

```js
// Bad — Map returns undefined:
app.setCodeByName

// Good:
JSON.stringify([...app.setCodeByName.entries()].slice(0,10))
```

### 4.4 `fetch()` from extension context

The extension popup **can** make cross-origin requests to TCGplayer APIs directly —
no background relay is needed. Use `credentials: "omit"` for public catalog endpoints,
`credentials: "include"` for authenticated QL/store endpoints:

```python
result = cdp.wait(r"""
(async () => {
  const r = await fetch(
    'https://mp-search-api.tcgplayer.com/v2/product/499456/details?mpfev=5762',
    { credentials: "omit", headers: { Accept: "application/json" } }
  );
  const d = await r.json();
  return JSON.stringify({ setCode: d.setCode, name: d.productName });
})()
""", timeout=15)
```

### 4.5 Fetching extension source files

`chrome.runtime.getURL()` works from within an extension page. Use it to verify that a
code change is live. From **outside** the extension page (e.g. a plain `fetch()`),
extension resources are not accessible — the helper in `cdp_debug.py`'s `verify_source`
does this correctly:

```python
from tests.cdp_debug import verify_source
verify_source(cdp, "__dbgApp")  # checks if the debug line made it into the loaded bundle
```

---

## 5. The ERR_BLOCKED_BY_CLIENT Trap

**Symptom:** `Page.navigate` returns `errorText: "net::ERR_BLOCKED_BY_CLIENT"` and the
tab is permanently stuck on `chrome-error://chromewebdata/`.

**Cause:** uBlock Origin (or another content blocker) intercepts programmatic navigations
to the extension URL. The same thing happens after an extension reload leaves the existing
tab in a crashed state.

**Recovery path:**
1. Ask the user to open a new tab manually and paste the extension URL.
2. OR use the `PUT /json/new?<url>` CDP endpoint (this opens a fresh tab that loads
   without being blocked in practice, but may still show the error — if so, fall back
   to asking the user).
3. Once in this state, `cdp.reload()` also fails. The only escape is a new tab.

**Prevention:** After an extension reload at `chrome://extensions/`, always ask the user
to refresh the POS tab manually rather than trying to navigate programmatically.

---

## 6. WebSocket Connection Lifecycle

The `CDP` class in `cdp_debug.py` uses a synchronous `create_connection`. It does **not**
reconnect automatically if Chrome closes or replaces the WebSocket (which happens after
a page navigate or extension reload). Symptoms:

- `WebSocketConnectionClosedException` on any subsequent `.send()` call
- Silent `None` return from `.get()` / `.wait()`

**Fix:** Create a fresh `CDP()` instance after any page navigate or reload rather than
reusing the old one. The target ID shown in the target list changes after a navigate, so
you must re-query `/json` anyway.

---

## 7. Multiple Tabs Pitfall

When multiple "Magickal POS" tabs are open, `title_substr` matching returns the **first**
one found in the `/json` response. This is not necessarily the newest or the most
recently reloaded one.

**Rule:** When debugging after a reload or new-tab open, list all targets first and
connect by explicit ID if needed:

```python
targets = json.loads(o.open("http://172.31.192.1:19222/json").read())
pos_tabs = [t for t in targets if "Magickal" in t.get("title","") or "pos.html" in t.get("url","")]
# Pick the newest (last in list is usually most recent)
target = pos_tabs[-1]
```

Or close stale tabs before opening a new one.

---

## 8. Quick Diagnostic Checklist

When a CDP session produces unexpected `None` / `undefined` / `ERR`:

1. **Is the right tab connected?** List `/json` and check titles.
2. **Is `window.__dbgApp` defined?** If not, the debug export wasn't picked up → extension needs reloading at `chrome://extensions/`.
3. **Has data loaded?** Poll `__dbgApp?.inventory?.size` and `__dbgApp?.unshippedOrders?.items?.length` before querying.
4. **Is the expression returning a non-serializable value?** Add `JSON.stringify(...)` wrapper.
5. **Is the tab in an error state?** Check `window.location.href` — if it's `chrome-error://chromewebdata/`, open a new tab.
6. **Is the expression too large?** Add `.slice(0, N)` or extract only the fields you need.
