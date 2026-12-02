#!/usr/bin/env python3
# run_tests.py — TCGplayer POS functional test suite entrypoint
import argparse, sys, os, traceback
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framework import TestRunner, CDPError, FAIL, GROUPS
from test_smoke       import TestSmoke
from test_regressions import TestRegressions
from test_session     import TestSession
from test_search      import TestSearch
from test_images      import TestImages
from test_cart        import TestCart
from test_verify      import TestVerify
from test_queue       import TestQueue
from test_productline import TestProductLine
from test_ux          import TestUX

# All suite classes, ordered to match GROUPS
SUITE_CLASSES = [
    TestSmoke, TestRegressions, TestSession, TestSearch,
    TestImages, TestCart, TestVerify, TestQueue, TestProductLine, TestUX,
]


def collect_tests(filter_group=None):
    tests = []
    for cls in SUITE_CLASSES:
        instance = cls()
        for name in sorted(dir(instance)):
            if not name.startswith("test_"):
                continue
            parts = name.split("__", 1)
            group = parts[0][len("test_"):]
            if filter_group and group != filter_group:
                continue
            tests.append((group, name, getattr(instance, name)))
    return tests


def main():
    parser = argparse.ArgumentParser(
        description="TCGplayer POS functional test suite",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="Groups: " + " ".join(GROUPS),
    )
    parser.add_argument(
        "--filter", metavar="GROUP", choices=GROUPS + ["all"], default="all",
        help="Run only tests in the named group (default: all)",
    )
    parser.add_argument(
        "--list", action="store_true",
        help="List all test names without running them",
    )
    args = parser.parse_args()
    group_filter = None if args.filter == "all" else args.filter

    runner = TestRunner()
    tests  = collect_tests(group_filter)

    if args.list:
        for group, name, _ in tests:
            print(f"  [{group}]  {name}")
        return 0

    # Setup
    print("=" * 60)
    print("  TCGplayer POS — Functional Test Suite")
    print("=" * 60)
    print(f"\n  Tests to run: {len(tests)}")
    if group_filter:
        print(f"  Group filter: {group_filter}")
    print()

    try:
        runner.setup()
    except Exception as e:
        print(f"\n{FAIL} Setup failed: {e}")
        return 1

    # Run
    current_group = None
    for group, name, method in tests:
        if group != current_group:
            current_group = group
            print(f"\n── {group.upper()} {'─'*(50-len(group))}")

        try:
            method(runner._s, runner)
        except CDPError as e:
            runner._record(group, name.replace("test_" + group + "__", ""),
                           False, f"CDPError: {e}")
        except Exception as e:
            runner._record(group, name.replace("test_" + group + "__", ""),
                           False, f"{type(e).__name__}: {e}")
            traceback.print_exc()

    # Teardown
    runner.teardown()

    return runner.print_summary(group_filter)


if __name__ == "__main__":
    sys.exit(main())
