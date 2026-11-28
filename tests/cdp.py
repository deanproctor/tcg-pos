"""
cdp.py — Chrome DevTools Protocol session helper.

Usage:
    from cdp import CDPSession

    with CDPSession("172.31.192.1", 19222) as s:
        s.connect_to_title("TCGplayer Invisible POS")
        s.reload(ignore_cache=True)
        value = s.js("document.title")
"""

from __future__ import annotations

import json
import threading
import time
import urllib.request
from typing import Any

import websocket


class CDPError(Exception):
    """Raised when a CDP call returns an error or times out."""


class CDPSession:
    """
    Thin synchronous wrapper around the Chrome DevTools Protocol WebSocket API.

    - ``cdp(method, params)``    — raw CDP call, returns the result dict.
    - ``js(expr)``               — evaluates JavaScript and returns the Python value.
    - ``reload()``               — full page reload (ignoreCache by default).
    - ``inject_on_load(script)`` — registers a script to run before every load;
                                   returns a handle that ``remove_on_load`` accepts.
    - ``remove_on_load(handle)`` — de-registers the script.
    """

    # ------------------------------------------------------------------
    # Construction
    # ------------------------------------------------------------------

    def __init__(self, host: str = "172.31.192.1", port: int = 19222):
        self.host = host
        self.port = port
        self._ws: websocket.WebSocket | None = None
        self._reader_thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._pending: dict[int, threading.Event] = {}
        self._results: dict[int, dict] = {}
        self._msg_id = 0

    # ------------------------------------------------------------------
    # Context manager
    # ------------------------------------------------------------------

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    # ------------------------------------------------------------------
    # Connection management
    # ------------------------------------------------------------------

    def connect_to_title(self, title_fragment: str, timeout: int = 10) -> str:
        """
        Finds the first Chrome page whose title contains *title_fragment*,
        opens a WebSocket to its debugger URL, and starts the reader thread.
        Returns the target's page ID.
        """
        targets = self._list_targets()
        target = next(
            (t for t in targets
             if t.get("type") == "page" and title_fragment in t.get("title", "")),
            None,
        )
        if target is None:
            available = [t.get("title", "") for t in targets if t.get("type") == "page"]
            raise CDPError(
                f"No page containing '{title_fragment}' found.\n"
                f"Available pages: {available}"
            )
        ws_url = target["webSocketDebuggerUrl"]
        self._connect(ws_url, timeout)
        return target["id"]

    def connect_to_url(self, ws_url: str, timeout: int = 10) -> None:
        """Connect directly to a known WebSocket debugger URL."""
        self._connect(ws_url, timeout)

    def _connect(self, ws_url: str, timeout: int) -> None:
        self._ws = websocket.create_connection(
            ws_url,
            suppress_origin=True,   # Chrome rejects default Origin header
            timeout=timeout,
        )
        self._reader_thread = threading.Thread(target=self._reader, daemon=True)
        self._reader_thread.start()
        # Enable the Page domain so that addScriptToEvaluateOnNewDocument works
        self.cdp("Page.enable")

    def close(self) -> None:
        if self._ws:
            try:
                self._ws.close()
            except Exception:
                pass
            self._ws = None

    # ------------------------------------------------------------------
    # Internal reader
    # ------------------------------------------------------------------

    def _reader(self) -> None:
        while True:
            try:
                raw = self._ws.recv()
            except Exception:
                break
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            mid = msg.get("id")
            if mid is not None:
                with self._lock:
                    self._results[mid] = msg.get("result", {})
                    if mid in self._pending:
                        self._pending[mid].set()

    # ------------------------------------------------------------------
    # Core CDP send / receive
    # ------------------------------------------------------------------

    def cdp(self, method: str, params: dict | None = None, timeout: int = 20) -> dict:
        """
        Send a CDP command and block until the response arrives.
        Returns the ``result`` dict (never None).
        Raises CDPError on timeout.
        """
        with self._lock:
            self._msg_id += 1
            mid = self._msg_id
            ev = threading.Event()
            self._pending[mid] = ev

        self._ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))

        if not ev.wait(timeout):
            raise CDPError(f"Timeout waiting for CDP reply: {method} (id={mid})")

        with self._lock:
            return self._results.pop(mid, {})

    # ------------------------------------------------------------------
    # JavaScript evaluation
    # ------------------------------------------------------------------

    def js(self, expr: str, timeout: int = 20) -> Any:
        """
        Evaluate *expr* in the page context, await Promises, and return the
        Python-equivalent value.  Raises CDPError on JS exceptions.
        """
        result = self.cdp(
            "Runtime.evaluate",
            {
                "expression":    expr,
                "awaitPromise":  True,
                "returnByValue": True,
                "timeout":       timeout * 1000,
            },
            timeout=timeout + 5,
        )

        exc = result.get("exceptionDetails")
        if exc:
            desc = (exc.get("exception") or {}).get("description", exc.get("text", "JS error"))
            raise CDPError(f"JS exception: {desc}")

        res = result.get("result", {})
        if res.get("subtype") == "error":
            raise CDPError(f"JS error: {res.get('description', 'unknown')}")

        return res.get("value")

    # ------------------------------------------------------------------
    # Page helpers
    # ------------------------------------------------------------------

    def reload(self, ignore_cache: bool = True) -> None:
        """Reload the page."""
        self.cdp("Page.reload", {"ignoreCache": ignore_cache})

    def inject_on_load(self, script: str) -> str:
        """
        Register *script* to run on every future page load (before any other
        script).  Returns a handle string for ``remove_on_load``.
        """
        result = self.cdp("Page.addScriptToEvaluateOnNewDocument", {"source": script})
        return result.get("identifier", "")

    def remove_on_load(self, handle: str) -> None:
        """Remove a previously-injected on-load script."""
        if handle:
            self.cdp("Page.removeScriptToEvaluateOnNewDocument", {"identifier": handle})

    # ------------------------------------------------------------------
    # Target discovery
    # ------------------------------------------------------------------

    def _list_targets(self) -> list[dict]:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        raw = opener.open(f"http://{self.host}:{self.port}/json").read()
        return json.loads(raw)
