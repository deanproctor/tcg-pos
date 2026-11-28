# TCGplayer Invisible POS — Functional Test Suite

Exercises the POS extension via Chrome DevTools Protocol (CDP).  All tests
are **read-only** with respect to TCGplayer inventory: the checkout pipeline
is blocked at the confirmation-dialog stage and never calls the deduction API.

---

## Prerequisites

| Requirement | Notes |
|---|---|
| Python 3.9 + | Ships with most Linux/macOS installs |
| `websocket-client` | `pip install websocket-client` |
| Chrome / Chromium | Running with `--remote-debugging-port=19222` |
| Extension installed | Loaded as an unpacked extension, POS tab open |

The remote-debugging host and port are configured at the top of
`tests/pos_functional_tests.py`:

```python
CDP_HOST = "172.31.192.1"   # Windows host IP (WSL default gateway)
CDP_PORT = 19222
```

Change these to match your environment if different.

---

## Running the tests

```bash
# From the workspace root — run all groups
python3 tests/pos_functional_tests.py

# Run one group only
python3 tests/pos_functional_tests.py --filter regressions

# List all test names without running
python3 tests/pos_functional_tests.py --list
```

Available groups: `init`, `regressions`, `session`, `search`, `cart`,
`productline`, `safety`

---

## How it works

The test runner:

1. **Discovers** the POS tab by title via `http://<host>:<port>/json`.
2. **Injects** `window.__POS_TEST_MODE = true` via
   `Page.addScriptToEvaluateOnNewDocument` — this runs before the module on
   every subsequent page load.
3. **Reloads** the page; the module initialises and, seeing the flag, creates
   `window.__posTest` which exposes module-private state through read-only
   getters.
4. **Runs** each test method against the live page via `Runtime.evaluate`.
5. **Removes** the injected script on teardown so normal use is unaffected.

> The `window.__posTest` hook is a **no-op block** in production — it only
> executes when `window.__POS_TEST_MODE` is set, which only happens when the
> test runner injects it via CDP.  It is never present in a user's normal
> session.

---

## Test groups

| Group | What it covers |
|---|---|
| `init` | Page loads, DOM elements present, all module symbols accessible |
| `regressions` | One test per code-review finding (Fixes 1–13); prevents them from regressing |
| `session` | Session detection, inventory loading and structure |
| `search` | Manual search by name, no-results handling, sequence counter, set code field |
| `cart` | Add, increment, decrement, remove, condition change, totals, credit, persistence |
| `productline` | Switching between MTG/PKM/ONE/RFT; set-code field visibility; price cache invalidation |
| `safety` | Empty-cart guard, cancel-prevents-pipeline, confirmation message content |

---

## What cannot be tested here

- **Camera / scan flow** — requires a physical webcam or virtual camera device
- **Actual checkout completion** — intentionally blocked; tests would mutate live inventory
- **Roca Vision API responses** — external service, not available in a sandboxed test run
- **S3 presigned upload** — same reason

---

## Adding a test

1. Open `tests/pos_functional_tests.py`.
2. Add a method to `POSFunctionalTests` following the naming convention:
   ```python
   def test_<group>__<description>(self, s: CDPSession, run: TestRunner):
       ...
   ```
   Where `<group>` is one of the groups listed above (or a new one).
3. Use `s.js(expr)` to evaluate JavaScript in the page context and
   `run._assert(group, name, condition, detail)` to record a result.
4. The method is discovered and run automatically — no registration needed.

### CDPSession quick reference

```python
s.js(expr)                     # evaluate JS, return Python value
s.cdp(method, params)          # raw CDP call
s.reload(ignore_cache=True)    # reload page
s.inject_on_load(script)       # returns handle
s.remove_on_load(handle)       # de-registers
```
