#!/usr/bin/env bash
# .githooks/run-tests.sh
# Runs the CDP functional test suite.
# Called by pre-commit (pre-push stage) via .pre-commit-config.yaml.
#
# Prerequisites:
#   - Chrome running with --remote-debugging-port=19222
#   - "TCGplayer Invisible POS" tab open
#   - Authenticated TCGplayer Seller Portal session
#   - websocket-client installed: pip install websocket-client
#
# To skip on a machine without Chrome:
#   SKIP=run-tests git push

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

CDP_HOST="${POS_CDP_HOST:-172.31.192.1}"
CDP_PORT="${POS_CDP_PORT:-19222}"

# Check Chrome is reachable before bothering Python
echo "→ Checking Chrome at ${CDP_HOST}:${CDP_PORT} …"
if ! curl -sf --connect-timeout 3 "http://${CDP_HOST}:${CDP_PORT}/json" > /dev/null 2>&1; then
  echo ""
  echo "  Chrome remote debugging not reachable at ${CDP_HOST}:${CDP_PORT}."
  echo "  The functional test suite requires a running Chrome instance with"
  echo "  the POS tab open and an authenticated TCGplayer session."
  echo ""
  echo "  To skip this check on a machine without Chrome:"
  echo "    SKIP=run-tests git push"
  echo ""
  exit 1
fi

# Check Python has websocket-client
if ! python3 -c "import websocket" 2>/dev/null; then
  echo "ERROR: websocket-client not installed. Run: pip install websocket-client" >&2
  exit 1
fi

echo "→ Functional test suite …"
python3 tests/pos_functional_tests.py
