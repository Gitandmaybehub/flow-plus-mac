#!/bin/bash
# Finds a Chrome for Testing .app bundle or binary on macOS.
# Usage:
#   app/find-chrome.sh --app           prints path to a Chrome for Testing .app bundle
#   app/find-chrome.sh --bin           prints path to the executable binary
#   app/find-chrome.sh --bin --allow-app   also accepts an existing ~/Applications/Flow Plus.app engine
set -euo pipefail

MODE="bin"
ALLOW_APP=0
for arg in "$@"; do
  case "$arg" in
    --app) MODE="app" ;;
    --bin) MODE="bin" ;;
    --allow-app) ALLOW_APP=1 ;;
  esac
done

emit_app() {
  local app="$1"
  [[ -d "$app" ]] || return 1
  local resolved
  resolved="$(cd "$app" && pwd -P)"
  if [[ "$MODE" == "app" ]]; then
    echo "$resolved"
    return 0
  fi
  for bin in \
    "$resolved/Contents/MacOS/Google Chrome for Testing" \
    "$resolved/Contents/MacOS/Flow Plus Engine"; do
    if [[ -x "$bin" ]]; then
      echo "$bin"
      return 0
    fi
  done
  return 1
}

if [[ "$MODE" == "bin" && -n "${FLOWPLUS_CHROME:-}" && -x "${FLOWPLUS_CHROME}" ]]; then
  echo "$FLOWPLUS_CHROME"
  exit 0
fi

if [[ -n "${FLOWPLUS_CHROME_APP:-}" ]]; then
  emit_app "$FLOWPLUS_CHROME_APP" && exit 0
fi

CANDIDATES=(
  "${FLOWPLUS_HOME:-$HOME/.flow-plus}/chrome/Google Chrome for Testing.app"
  "$HOME/.cache/flow-plus/chrome/Google Chrome for Testing.app"
  "$HOME/.cache/robot-chrome/Robot Chrome.app"
)
if [[ "$ALLOW_APP" == "1" ]]; then
  CANDIDATES+=("$HOME/Applications/Flow Plus.app")
fi

for app in "${CANDIDATES[@]}"; do
  emit_app "$app" && exit 0
done

# Also check Puppeteer's Chrome for Testing cache if the user already has it.
if [[ -d "$HOME/.cache/puppeteer/chrome" ]]; then
  found="$(find "$HOME/.cache/puppeteer/chrome" -maxdepth 4 -name "Google Chrome for Testing.app" -type d 2>/dev/null | sort -r | head -n 1 || true)"
  if [[ -n "$found" ]]; then
    emit_app "$found" && exit 0
  fi
fi

exit 1
