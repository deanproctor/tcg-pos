#!/usr/bin/env bash
# Installs the TCGplayer POS Chrome ExtensionInstallForcelist policy on macOS.
# Requires sudo. For fleet management, prefer deploying a .mobileconfig via MDM.

set -euo pipefail

EXT_ID="${1:-miekgonajioafbnknaocdpkhiaegelal}"
UPDATE_URL="${2:-https://github.com/deanproctor/tcg-pos/releases/latest/download/updates.xml}"
ENTRY="${EXT_ID};${UPDATE_URL}"
PLIST="/Library/Preferences/com.google.Chrome"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run with sudo: sudo $0" >&2
  exit 1
fi

if defaults read "$PLIST" ExtensionInstallForcelist 2>/dev/null | grep -Fq "$ENTRY"; then
  echo "Policy entry already present in ${PLIST}.plist"
  exit 0
fi

defaults write "$PLIST" ExtensionInstallForcelist -array-add "$ENTRY"
chmod 644 "${PLIST}.plist"
echo "Added policy entry to ${PLIST}.plist:"
echo "  ${ENTRY}"
echo "Restart Chrome or open chrome://policy and click 'Reload policies'."
