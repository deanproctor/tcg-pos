#!/usr/bin/env bash
# .githooks/run-lint.sh
# Runs ESLint against the extension source files.
# Called by pre-commit via .pre-commit-config.yaml.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

# ESLint 9 requires Node >=18. The system node may be older (nvm default),
# so we prefer Node 22 from nvm if available.
NODE_BIN=""
for candidate in \
    "$HOME/.nvm/versions/node/v22.22.0/bin/node" \
    "$HOME/.nvm/versions/node/v21.7.3/bin/node"  \
    "$HOME/.nvm/versions/node/v18.20.8/bin/node" \
    "$(which node 2>/dev/null)"; do
  if [[ -x "$candidate" ]]; then
    ver=$("$candidate" --version 2>/dev/null | sed 's/v//')
    major="${ver%%.*}"
    if [[ "$major" -ge 18 ]]; then
      NODE_BIN="$candidate"
      break
    fi
  fi
done

if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: ESLint 9 requires Node >=18. No suitable Node found." >&2
  echo "       Install Node 18+ via nvm: nvm install 18" >&2
  exit 1
fi

echo "→ ESLint  (node $("$NODE_BIN" --version))"
"$NODE_BIN" node_modules/.bin/eslint 'src/**/*.js' 'scripts/**/*.js'
