# test_session.py — session detection and inventory tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestSession(POSFunctionalTestBase):

    def test_session__gate_hidden_when_connected(self, s, run):
        """When logged into Seller Portal, sessionOk is true and connection gate stays hidden."""
        sess_ok   = s.js("window.__posTest.sessionOk")
        gate_open = s.js("document.getElementById('connection-gate-modal')?.classList.contains('open') || false")
        run._assert("session", "Seller Portal session connected & gate hidden",
                    sess_ok is True and gate_open is False,
                    f"sessionOk={sess_ok}, gate_open={gate_open}")

    def test_session__sessionok_matches_gate_state(self, s, run):
        """Connection gate visibility must match sessionOk status."""
        sess_ok   = s.js("window.__posTest.sessionOk")
        gate_open = s.js("document.getElementById('connection-gate-modal')?.classList.contains('open') || false")
        run._assert("session", "sessionOk matches connection gate state",
                    sess_ok == (not gate_open), f"sessionOk={sess_ok}, gate_open={gate_open}")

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
