# test_session.py — session detection and inventory tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestSession(POSFunctionalTestBase):

    def test_session__pill_connected(self, s, run):
        """Session pill must show 'Connected' text when logged into Seller Portal."""
        txt = s.js("document.getElementById('session-pill-text')?.textContent || ''")
        ok  = "Connected" in str(txt) or "connected" in str(txt).lower()
        run._assert("session", "Session pill shows Connected", ok, txt)

    def test_session__sessionok_matches_pill(self, s, run):
        """sessionOk boolean must be true when the pill says Connected."""
        sess_ok = s.js("window.__posTest.sessionOk")
        txt     = s.js("document.getElementById('session-pill-text')?.textContent || ''")
        pill_ok = "connected" in str(txt).lower()
        run._assert("session", "sessionOk matches pill text",
                    sess_ok == pill_ok, f"sessionOk={sess_ok}, pill='{txt}'")

    def test_session__inventory_loaded(self, s, run):
        """Inventory Map must be populated after startup."""
        sz = s.js("window.__posTest.inventory.size")
        run._assert("session", "Inventory loaded (size > 0)",
                    isinstance(sz, int) and sz > 0, f"{sz} SKUs")

    def test_session__inventory_entries_have_expected_fields(self, s, run):
        """A sample inventory entry must have qty and price fields."""
        entry = s.js("""
            (function(){
                const first = window.__posTest.inventory.values().next().value;
                if (!first) return null;
                return { hasQty: 'qty' in first, hasPrice: 'price' in first };
            })()
        """)
        if entry is None:
            run._skip("session", "Inventory entry fields", "inventory is empty")
            return
        run._assert("session", "Inventory entries have qty field",   entry["hasQty"])
        run._assert("session", "Inventory entries have price field", entry["hasPrice"])
