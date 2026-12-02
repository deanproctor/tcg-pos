# framework.py — test infrastructure: constants, TestResult, TestRunner
#!/usr/bin/env python3
"""
TCGplayer POS — Functional Test Suite
================================================

Exercises the POS extension via Chrome DevTools Protocol (CDP) against a live
browser instance.  All tests are READ-ONLY with respect to TCGplayer inventory:
the checkout pipeline is blocked at the confirmation-dialog stage and never
proceeds to the deduction API.

Usage:
    python3 tests/pos_functional_tests.py [--filter GROUP]

Groups:
    init        Initialisation & module load
    regressions Fix-regression tests (one per issue)
    session     Session detection & inventory
    search      Manual search
    cart        Cart operations
    productline Product-line switching
    safety      Safety guards (empty cart, session expiry, cancel)
    config      Product-line configuration correctness (live API + CSV validation)

Prerequisites: see tests/README.md
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import traceback
import os

# Allow running from the workspace root or from tests/
sys.path.insert(0, os.path.dirname(__file__))
from cdp import CDPSession, CDPError

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

CDP_HOST       = "172.31.192.1"
CDP_PORT       = 19222
POS_TAB_TITLE  = "TCGplayer POS"
RELOAD_WAIT_S  = 8      # seconds to allow after a forced reload for init IIFE
SEARCH_WAIT_S  = 12     # max seconds to wait for a search to complete
MANIFEST_PATH  = os.path.join(os.path.dirname(__file__), "..", "manifest.json")

# ---------------------------------------------------------------------------
# Test runner
# ---------------------------------------------------------------------------

PASS = "✅"
FAIL = "❌"
SKIP = "⏭ "

class TestResult:
    def __init__(self, name: str, group: str, passed: bool, detail: str = "", skipped: bool = False):
        self.name    = name
        self.group   = group
        self.passed  = passed
        self.detail  = detail
        self.skipped = skipped

    def __str__(self):
        sym = SKIP if self.skipped else (PASS if self.passed else FAIL)
        d   = f" — {self.detail}" if self.detail else ""
        return f"  {sym}  {self.name}{d}"


class TestRunner:
    def __init__(self):
        self.results: list[TestResult] = []
        self._s: CDPSession | None = None
        self._hook_script_id: str | None = None

    # ------------------------------------------------------------------
    # Setup / teardown
    # ------------------------------------------------------------------

    def setup(self) -> CDPSession:
        """
        Open the CDP session, inject the __POS_TEST_MODE flag so that the
        module creates window.__posTest, then reload.
        """
        self._s = CDPSession(CDP_HOST, CDP_PORT)
        self._s.connect_to_title(POS_TAB_TITLE)

        # Inject the flag before reloading so the module sees it on init
        self._hook_script_id = self._s.inject_on_load("window.__POS_TEST_MODE = true;")
        self._s.reload(ignore_cache=True)
        print(f"    Page reloaded — waiting {RELOAD_WAIT_S}s for init IIFE …")
        time.sleep(RELOAD_WAIT_S)

        # Confirm hook is present
        if not self._s.js("typeof window.__posTest === 'object'"):
            raise CDPError("window.__posTest not created — check __POS_TEST_MODE gate in pos.js")

        return self._s

    def teardown(self) -> None:
        """Remove the injected on-load script and close the session."""
        if self._s and self._hook_script_id:
            self._s.remove_on_load(self._hook_script_id)
            self._hook_script_id = None
        if self._s:
            self._s.close()
            self._s = None

    # ------------------------------------------------------------------
    # Assertion helpers
    # ------------------------------------------------------------------

    def _record(self, group: str, name: str, ok: bool, detail: str = "") -> bool:
        r = TestResult(name, group, ok, detail)
        self.results.append(r)
        print(str(r))
        return ok

    def _skip(self, group: str, name: str, reason: str) -> None:
        r = TestResult(name, group, passed=False, detail=reason, skipped=True)
        self.results.append(r)
        print(str(r))

    def _assert(self, group: str, name: str, expr: bool, detail: str = "") -> bool:
        return self._record(group, name, bool(expr), detail)

    def _assertEqual(self, group: str, name: str, got, expected, fmt=None) -> bool:
        ok  = got == expected
        det = f"got={fmt(got) if fmt else got!r}, expected={fmt(expected) if fmt else expected!r}"
        return self._record(group, name, ok, "" if ok else det)

    # ------------------------------------------------------------------
    # Report
    # ------------------------------------------------------------------

    def print_summary(self, filter_group: str | None = None) -> int:
        """Print summary and return exit code (0=pass, 1=fail)."""
        all_r  = [r for r in self.results if not filter_group or r.group == filter_group]
        passed = sum(1 for r in all_r if r.passed and not r.skipped)
        failed = sum(1 for r in all_r if not r.passed and not r.skipped)
        skipped= sum(1 for r in all_r if r.skipped)

        print("\n" + "═" * 60)
        print(f"  PASSED: {passed}   FAILED: {failed}   SKIPPED: {skipped}   TOTAL: {len(all_r)}")
        print("═" * 60)

        if failed:
            print("\nFAILED:")
            for r in all_r:
                if not r.passed and not r.skipped:
                    print(f"  {FAIL}  [{r.group}] {r.name}")
                    if r.detail:
                        print(f"        {r.detail}")
        return 0 if failed == 0 else 1


GROUPS = ["init", "regressions", "session", "search", "images", "cart",
          "verify", "queue", "productline", "safety", "config", "ux"]

# ---------------------------------------------------------------------------
# Test suite
# ---------------------------------------------------------------------------

