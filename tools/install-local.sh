#!/bin/bash
# Local macOS install for Stream Quality HUD + automatic display refresh matcher.
# 1) Compiles tools/display-refresh.swift -> ~/Library/Caches/stream-quality-hud/display-refresh
# 2) Generates (or reuses) a 256-bit per-install token in ~/Library/Caches/stream-quality-hud/refresh-token (0600)
# 3) Builds clean dist/stream-quality-hud.user.js (zero secrets in git)
# 4) Installs unpacked Chrome copy and Safari Userscript copy with local token injected ONLY into those local copies
# 5) Installs/reloads LaunchAgent com.cornishandy.stream-quality-hud for 127.0.0.1:9791
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE_DIR="$HOME/Library/Caches/stream-quality-hud"
SHARE_DIR="$HOME/.local/share/stream-quality-hud"
BIN_PATH="$CACHE_DIR/display-refresh"
TOKEN_FILE="$CACHE_DIR/refresh-token"
CHROME_DIR="$HOME/Library/Application Support/chrome-unpacked-extensions/stream-quality-hud"
SAFARI_DIR="$HOME/Library/Containers/com.userscripts.macos.Userscripts-Extension/Data/Documents/scripts"
PLIST_PATH="$HOME/Library/LaunchAgents/com.cornishandy.stream-quality-hud.plist"
if [ -x /opt/homebrew/bin/node ]; then
  NODE_BIN="/opt/homebrew/bin/node"
else
  NODE_BIN="$(command -v node)"
fi

mkdir -p "$CACHE_DIR" "$SHARE_DIR"

echo "1/5 Compiling macOS display helper..."
swiftc -O "$ROOT/tools/display-refresh.swift" -o "$BIN_PATH" -framework AppKit -framework CoreGraphics

echo "2/5 Ensuring per-install loopback token..."
TOKEN="$(node -e "import('$ROOT/tools/card-box.mjs').then(m => console.log(m.ensureToken(process.argv[1])))" "$TOKEN_FILE")"
chmod 600 "$TOKEN_FILE"

echo "3/5 Building clean Safari userscript (dist/)..."
"$ROOT/tools/build-userscript.sh"

echo "4/5 Installing local Chrome extension and Safari userscript copies..."
if [ -d "$CHROME_DIR" ]; then
  cp "$ROOT/extension/manifest.json" "$ROOT/extension/background.js" "$ROOT/extension/hud.js" "$ROOT/extension/page-hook.js" "$CHROME_DIR/"
  cp "$ROOT/extension/"icon*.png "$CHROME_DIR/"
  python3 -c '
import pathlib, sys
p = pathlib.Path(sys.argv[1])
tok = sys.argv[2]
src = p.read_text()
target = "const SQH_DISPLAY_TOKEN = \x27\x27;"
assert target in src, "token placeholder missing in " + str(p)
p.write_text(src.replace(target, f"const SQH_DISPLAY_TOKEN = \x27{tok}\x27;", 1))
' "$CHROME_DIR/background.js" "$TOKEN"
  echo "   Updated Chrome unpacked extension: $CHROME_DIR"
else
  echo "   Skipped Chrome (folder not found: $CHROME_DIR)"
fi

if [ -d "$SAFARI_DIR" ]; then
  cp "$ROOT/dist/stream-quality-hud.user.js" "$SAFARI_DIR/stream-quality-hud.user.js"
  python3 -c '
import pathlib, sys
p = pathlib.Path(sys.argv[1])
tok = sys.argv[2]
src = p.read_text()
target = "const SQH_DISPLAY_TOKEN = \x27\x27;"
assert target in src, "token placeholder missing in " + str(p)
p.write_text(src.replace(target, f"const SQH_DISPLAY_TOKEN = \x27{tok}\x27;", 1))
' "$SAFARI_DIR/stream-quality-hud.user.js" "$TOKEN"
  echo "   Updated Safari userscript: $SAFARI_DIR/stream-quality-hud.user.js"
else
  echo "   Skipped Safari Userscripts (folder not found: $SAFARI_DIR)"
fi

echo "5/5 Installing LaunchAgent (127.0.0.1:9791)..."
cp "$ROOT/tools/card-box.mjs" "$ROOT/tools/refresh-matcher.mjs" "$SHARE_DIR/"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.cornishandy.stream-quality-hud</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$SHARE_DIR/card-box.mjs</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SQHUD_DISPLAY_BIN</key>
    <string>$BIN_PATH</string>
    <key>SQHUD_TOKEN_FILE</key>
    <string>$TOKEN_FILE</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$CACHE_DIR/daemon.log</string>
  <key>StandardErrorPath</key>
  <string>$CACHE_DIR/daemon.err.log</string>
</dict>
</plist>
PLIST

UID_NUM="$(id -u)"
launchctl bootout "gui/$UID_NUM/com.cornishandy.stream-quality-hud" 2>/dev/null || true
sleep 0.2
launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH"
launchctl kickstart -k "gui/$UID_NUM/com.cornishandy.stream-quality-hud"

sleep 0.8
echo "Done. Verifying local helper status..."
curl -fsS -H "X-SQHUD-Token: $TOKEN" "http://127.0.0.1:9791/display/status" | python3 -m json.tool | head -n 45
