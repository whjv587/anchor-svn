#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR"

if node -v >/dev/null 2>&1; then
  echo "==> Using Node/npm toolchain..."
  npx tsc --noEmit
  npm run build
  npx tauri build --bundles app
else
  echo "==> Node unavailable (using Bun runtime fallback)..."
  bun --bun ./node_modules/.bin/tsc --noEmit
  bun --bun ./node_modules/.bin/vite build
  bun --bun ./node_modules/.bin/tauri build --bundles app --config '{"build":{"beforeBuildCommand":""}}'
fi

APP_PATH="$PROJECT_DIR/src-tauri/target/release/bundle/macos/AnchorSVN.app"
DMG_DIR="$PROJECT_DIR/src-tauri/target/release/bundle/dmg"
VERSION="$(python3 -c 'import json; print(json.load(open("src-tauri/tauri.conf.json"))["version"])')"
ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then
  DMG_ARCH="aarch64"
else
  DMG_ARCH="$ARCH"
fi
DMG_PATH="$DMG_DIR/AnchorSVN_${VERSION}_${DMG_ARCH}.dmg"

if [[ ! -d "$APP_PATH" ]]; then
  echo "ERROR: Expected app bundle not found at $APP_PATH" >&2
  exit 1
fi

echo "==> Bundling self-contained Subversion runtime into AnchorSVN.app..."
python3 "$PROJECT_DIR/scripts/bundle-svn-macos.py" --app "$APP_PATH"

echo "==> Ad-hoc signing AnchorSVN.app..."
codesign --force --deep --sign - "$APP_PATH"

echo "==> Creating DMG installer at $DMG_PATH..."
mkdir -p "$DMG_DIR"
STAGING="$(mktemp -d)"
trap 'rm -rf "$STAGING"' EXIT

cp -R "$APP_PATH" "$STAGING/"
ln -s /Applications "$STAGING/Applications"

rm -f "$DMG_PATH"
hdiutil create \
  -volname "AnchorSVN" \
  -srcfolder "$STAGING" \
  -ov \
  -format UDZO \
  "$DMG_PATH"

echo "==> Verifying DMG..."
hdiutil verify "$DMG_PATH"

echo "==> Done!"
echo "APP: $APP_PATH"
echo "DMG: $DMG_PATH"
