#!/bin/bash
# Builds ~/Applications/Flow Plus.app: a standalone Mac app (name, icon, menu bar, Dock) that opens Google Flow with
# outside video, image, voice, and music models added to Flow's own menus.
# Inside it is a renamed APFS clone of Chrome for Testing, so Google sign-in works natively (Electron and Safari web
# views are blocked by Google's sign-in checks).
#   Contents/MacOS/Flow Plus         launcher: starts the helper (src/bridge.mjs), then opens Flow in this app's window
#   Contents/MacOS/Flow Plus Engine  Chrome for Testing binary, renamed
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP="${FLOWPLUS_APP_PATH:-$HOME/Applications/Flow Plus.app}"
BUNDLE_ID="${FLOWPLUS_BUNDLE_ID:-com.flowplus.app}"
NODE="$(command -v node)"
REGEN_ICON=0
for arg in "$@"; do
  [[ "$arg" == "--regen-icon" ]] && REGEN_ICON=1
done

SRC="$("$DIR/app/find-chrome.sh" --app 2>/dev/null || true)"
if [[ -z "$SRC" ]]; then
  SRC="$("$DIR/app/get-chrome.sh")"
fi
if [[ ! -d "$SRC" ]]; then
  echo "Chrome for Testing not found. Run: bash app/get-chrome.sh" >&2
  exit 1
fi

C="$APP/Contents"
mkdir -p "$(dirname "$APP")"
rm -rf "$APP"
cp -cR "$SRC" "$APP" 2>/dev/null || cp -R "$SRC" "$APP"
mv "$C/MacOS/Google Chrome for Testing" "$C/MacOS/Flow Plus Engine"

cat > "$C/MacOS/Flow Plus" <<SH
#!/bin/bash
# Flow Plus launcher: starts the local helper if needed, then opens Google Flow in this app's window.
HERE="\$(cd "\$(dirname "\$0")" && pwd)"
DATA="\${FLOWPLUS_HOME:-\$HOME/.flow-plus}"
mkdir -p "\$DATA" "\$DATA/chrome-profile"
chmod 700 "\$DATA" "\$DATA/chrome-profile"

NODE_BIN="$NODE"
if [[ ! -x "\$NODE_BIN" ]]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node "\$HOME/.local/bin/node" "\$(command -v node 2>/dev/null || true)"; do
    if [[ -n "\$candidate" && -x "\$candidate" ]]; then
      NODE_BIN="\$candidate"
      break
    fi
  done
fi

if ! curl -s -m 1 "http://127.0.0.1:\${FLOWPLUS_PORT:-8905}/health" >/dev/null 2>&1; then
  ( cd "$DIR" && FLOWPLUS_NO_LAUNCH=1 FLOWPLUS_CHROME="\$HERE/Flow Plus Engine" \\
      nohup "\$NODE_BIN" src/bridge.mjs >> "\$DATA/bridge.out" 2>&1 < /dev/null & )
fi

# --disable-backgrounding-occluded-windows keeps the optional phone remote view drawing while off-screen.
# Optional: set "googleAccount" in ~/.flow-plus/config.json to pick a specific Google account when multiple are signed in.
URL="https://flow.google.com/?hl=en"
ACCOUNT="\${FLOWPLUS_GOOGLE_ACCOUNT-\$(/usr/bin/plutil -extract googleAccount raw -o - "\$DATA/config.json" 2>/dev/null || true)}"
if [[ "\$ACCOUNT" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\$ ]]; then
  URL="\$URL&authuser=\${ACCOUNT//@/%40}"
fi

exec "\$HERE/Flow Plus Engine" --user-data-dir="\$DATA/chrome-profile" --remote-debugging-port="\${FLOWPLUS_CDP_PORT:-9346}" \\
  --no-first-run --no-default-browser-check --use-mock-keychain --password-store=basic \\
  --disable-infobars --hide-crash-restore-bubble --disable-backgrounding-occluded-windows --app="\$URL"
SH
chmod +x "$C/MacOS/Flow Plus"

# App identity. Drop browser handler roles so Flow Plus never intercepts links from your normal browser.
PB=/usr/libexec/PlistBuddy
$PB -c "Set :CFBundleName Flow Plus" -c "Set :CFBundleDisplayName Flow Plus" \
    -c "Set :CFBundleIdentifier $BUNDLE_ID" -c "Set :CFBundleExecutable Flow Plus" \
    -c "Set :CFBundleIconFile app.icns" \
    "$C/Info.plist"
for key in CFBundleIconName LSHasLocalizedDisplayName CFBundleURLTypes CFBundleDocumentTypes NSUserActivityTypes UTExportedTypeDeclarations ASWebAuthenticationSessionWebBrowserSupportCapabilities; do
  $PB -c "Delete :$key" "$C/Info.plist" 2>/dev/null || true
done

# Chrome keeps its macOS permission strings (Bluetooth, camera, microphone, location, passkeys) in InfoPlist.strings.
# Copy them into Info.plist before removing InfoPlist.strings so passkey sign-in never crashes the app.
python3 - "$C/Info.plist" "$C/Resources/en.lproj/InfoPlist.strings" <<'PY'
import plistlib, subprocess, sys
info_path, strings_path = sys.argv[1:3]
texts = plistlib.loads(subprocess.run(["plutil", "-convert", "xml1", "-o", "-", strings_path],
                                      capture_output=True, check=True).stdout)
keys = [k for k in texts if k.endswith("UsageDescription")]
if not keys:
    sys.exit(f"no permission texts in {strings_path}")
info = plistlib.load(open(info_path, "rb"))
for k in keys:
    info[k] = texts[k].replace("Chromium", "Flow Plus")
plistlib.dump(info, open(info_path, "wb"))
PY
find "$C/Resources" -name InfoPlist.strings -delete

# Rename menu items from "Google Chrome for Testing" / "Chrome for Testing" to "Flow Plus".
python3 - "$C/Frameworks" <<'PY'
import glob, struct, sys
for path in glob.glob(f"{sys.argv[1]}/*/Versions/*/Resources/*.lproj/locale.pak"):
    b = open(path, "rb").read()
    ver, = struct.unpack_from("<I", b, 0)
    if ver != 5:
        continue
    n, na = struct.unpack_from("<HH", b, 8)
    ents = [struct.unpack_from("<HI", b, 12 + 6 * i) for i in range(n + 1)]
    head = 12 + 6 * (n + 1) + 4 * na
    blobs = [b[ents[i][1]:ents[i + 1][1]] for i in range(n)]
    new = [x.replace(b"Google Chrome for Testing", b"Flow Plus").replace(b"Chrome for Testing", b"Flow Plus") for x in blobs]
    if new == blobs:
        continue
    out = bytearray(b[:12])
    off = head
    for i in range(n):
        out += struct.pack("<HI", ents[i][0], off)
        off += len(new[i])
    out += struct.pack("<HI", ents[n][0], off)
    out += b[12 + 6 * (n + 1):head]
    for x in new:
        out += x
    open(path, "wb").write(out)
PY

# App icon: uses the bundled app/icon.png directly (no Pillow needed). Pass --regen-icon to redraw it with Pillow.
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ICON_PNG="$DIR/app/icon.png"
if [[ "$REGEN_ICON" == "1" || ! -f "$ICON_PNG" ]]; then
  python3 - "$TMP" <<'PY'
import sys
from PIL import Image, ImageDraw, ImageFilter
out = sys.argv[1]
S = 1024
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
pad, r = 100, 185
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([pad, pad, S - pad, S - pad], r, fill=255)
bg = Image.new("RGBA", (S, S))
d = ImageDraw.Draw(bg)
for y in range(S):
    t = y / S
    d.line([(0, y), (S, y)], fill=(int(22 + 10 * t), int(22 + 8 * t), int(28 + 14 * t), 255))
glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
g = ImageDraw.Draw(glow)
for cx, cy, col in [(380, 470, (66, 133, 244)), (560, 420, (161, 66, 244)), (640, 600, (234, 67, 125)), (430, 640, (82, 162, 196))]:
    g.ellipse([cx - 230, cy - 230, cx + 230, cy + 230], fill=col + (200,))
glow = glow.filter(ImageFilter.GaussianBlur(90))
bg = Image.alpha_composite(bg, glow)
tri = Image.new("RGBA", (S, S), (0, 0, 0, 0))
ImageDraw.Draw(tri).polygon([(400, 330), (400, 694), (690, 512)], fill=(255, 255, 255, 235))
bg = Image.alpha_composite(bg, tri)
b = ImageDraw.Draw(bg)
cx, cy, br = 720, 720, 120
b.ellipse([cx - br, cy - br, cx + br, cy + br], fill=(255, 255, 255, 255))
w, l = 30, 68
b.rounded_rectangle([cx - l, cy - w // 2, cx + l, cy + w // 2], 10, fill=(30, 30, 38, 255))
b.rounded_rectangle([cx - w // 2, cy - l, cx + w // 2, cy + l], 10, fill=(30, 30, 38, 255))
img.paste(bg, (0, 0), mask)
img.save(f"{out}/icon.png")
PY
  cp "$TMP/icon.png" "$ICON_PNG"
fi

mkdir -p "$TMP/AppIcon.iconset"
for s in 16 32 128 256 512; do
  sips -z $s $s "$ICON_PNG" --out "$TMP/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) "$ICON_PNG" --out "$TMP/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
rm -f "$C/Resources/app.icns"
iconutil -c icns "$TMP/AppIcon.iconset" -o "$C/Resources/app.icns"

# Build the free VideoToolbox upscaler if Swift is available and the binary is missing or outdated.
if command -v swiftc >/dev/null 2>&1; then
  if [[ ! -x "$DIR/app/flowplus-upscale" || "$DIR/app/upscale.swift" -nt "$DIR/app/flowplus-upscale" ]]; then
    if swiftc -O "$DIR/app/upscale.swift" -o "$DIR/app/flowplus-upscale" 2>/dev/null; then
      echo "Built $DIR/app/flowplus-upscale"
    else
      echo "Note: skipped optional upscaler (requires macOS 26 SDK and Xcode Command Line Tools)."
    fi
  fi
fi

touch "$APP"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP"
echo "Built $APP"
