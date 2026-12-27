#!/bin/bash
# Downloads Google's official Chrome for Testing for macOS into ~/.flow-plus/chrome/.
# Flow Plus uses Chrome for Testing instead of Electron or WebKit because Google blocks sign-in in embedded web views.
set -euo pipefail

DEST_ROOT="${FLOWPLUS_HOME:-$HOME/.flow-plus}/chrome"
APP_DEST="$DEST_ROOT/Google Chrome for Testing.app"

if [[ -x "$APP_DEST/Contents/MacOS/Google Chrome for Testing" ]]; then
  echo "$APP_DEST"
  exit 0
fi

ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then
  PLATFORM="mac-arm64"
else
  PLATFORM="mac-x64"
fi

echo "Downloading Google Chrome for Testing ($PLATFORM)..." >&2
FEED="https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json"
URL="$(curl -fsSL "$FEED" | node -e '
const fs = require("node:fs");
const platform = process.argv[1];
const data = JSON.parse(fs.readFileSync(0, "utf8"));
const hit = (data?.channels?.Stable?.downloads?.chrome ?? []).find((d) => d.platform === platform);
if (!hit?.url) {
  console.error(`Could not find Chrome for Testing download for ${platform}`);
  process.exit(1);
}
process.stdout.write(hit.url);
' "$PLATFORM")"

if [[ "$URL" != https://storage.googleapis.com/* ]]; then
  echo "Refused unexpected Chrome for Testing download URL: $URL" >&2
  exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

curl -fL --progress-bar "$URL" -o "$TMP/chrome.zip"
unzip -q "$TMP/chrome.zip" -d "$TMP/out"
FOUND="$(find "$TMP/out" -maxdepth 3 -name "Google Chrome for Testing.app" -type d | head -n 1)"
if [[ -z "$FOUND" ]]; then
  echo "Downloaded archive did not contain Google Chrome for Testing.app." >&2
  exit 1
fi

mkdir -p "$DEST_ROOT"
rm -rf "$APP_DEST"
mv "$FOUND" "$APP_DEST"
xattr -dr com.apple.quarantine "$APP_DEST" 2>/dev/null || true

echo "$APP_DEST"
