#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR"

UNIVERSAL=0
SVN_BIN="${SVN_BIN:-}"
SVN_ARM64_BIN="${SVN_ARM64_BIN:-/opt/homebrew/opt/subversion/bin/svn}"
SVN_X86_64_BIN="${SVN_X86_64_BIN:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --universal)
      UNIVERSAL=1
      shift
      ;;
    --svn)
      SVN_BIN="$2"
      shift 2
      ;;
    --svn-arm64)
      SVN_ARM64_BIN="$2"
      shift 2
      ;;
    --svn-x86_64)
      SVN_X86_64_BIN="$2"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 [--universal] [--svn <path>] [--svn-arm64 <path>] [--svn-x86_64 <path>]" >&2
      exit 1
      ;;
  esac
done

chmod +x "$PROJECT_DIR/scripts/bundle-svn-macos.py"

VERSION="$(python3 -c 'import json; print(json.load(open("src-tauri/tauri.conf.json"))["version"])')"

if [[ "$UNIVERSAL" -eq 1 ]]; then
  if [[ -d "/opt/homebrew/opt/rustup/bin" ]]; then
    export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"
  fi
  if [[ -z "$SVN_X86_64_BIN" || ! -f "$SVN_X86_64_BIN" ]]; then
    echo "ERROR: --universal requires SVN_X86_64_BIN (or --svn-x86_64 <path>) pointing to an x86_64 svn binary" >&2
    exit 1
  fi
  APP_PATH="$PROJECT_DIR/src-tauri/target/universal-apple-darwin/release/bundle/macos/AnchorSVN.app"
  DMG_DIR="$PROJECT_DIR/src-tauri/target/universal-apple-darwin/release/bundle/dmg"
  DMG_ARCH="universal"
else
  APP_PATH="$PROJECT_DIR/src-tauri/target/release/bundle/macos/AnchorSVN.app"
  DMG_DIR="$PROJECT_DIR/src-tauri/target/release/bundle/dmg"
  ARCH="$(uname -m)"
  if [[ "$ARCH" == "arm64" ]]; then
    DMG_ARCH="aarch64"
  else
    DMG_ARCH="$ARCH"
  fi
fi

if node -v >/dev/null 2>&1; then
  echo "==> Using Node/npm toolchain..."
  npx tsc --noEmit
  npm run build
  if [[ "$UNIVERSAL" -eq 1 ]]; then
    npx tauri build --target universal-apple-darwin --bundles app
  else
    npx tauri build --bundles app
  fi
else
  echo "==> Node unavailable (using Bun runtime fallback)..."
  bun --bun ./node_modules/.bin/tsc --noEmit
  bun --bun ./node_modules/.bin/vite build
  if [[ "$UNIVERSAL" -eq 1 ]]; then
    bun --bun ./node_modules/.bin/tauri build --target universal-apple-darwin --bundles app --config '{"build":{"beforeBuildCommand":""}}'
  else
    bun --bun ./node_modules/.bin/tauri build --bundles app --config '{"build":{"beforeBuildCommand":""}}'
  fi
fi

DMG_PATH="$DMG_DIR/AnchorSVN_${VERSION}_${DMG_ARCH}.dmg"

if [[ ! -d "$APP_PATH" ]]; then
  echo "ERROR: Expected app bundle not found at $APP_PATH" >&2
  exit 1
fi

if [[ "$UNIVERSAL" -eq 1 ]]; then
  echo "==> Bundling dual-arch (arm64 + x86_64) self-contained Subversion runtime into AnchorSVN.app..."
  python3 "$PROJECT_DIR/scripts/bundle-svn-macos.py" \
    --app "$APP_PATH" \
    --svn-arm64 "$SVN_ARM64_BIN" \
    --svn-x86_64 "$SVN_X86_64_BIN"
elif [[ -n "$SVN_BIN" ]]; then
  echo "==> Bundling self-contained Subversion runtime from $SVN_BIN into AnchorSVN.app..."
  python3 "$PROJECT_DIR/scripts/bundle-svn-macos.py" --app "$APP_PATH" --svn "$SVN_BIN"
else
  echo "==> Bundling self-contained Subversion runtime into AnchorSVN.app..."
  python3 "$PROJECT_DIR/scripts/bundle-svn-macos.py" --app "$APP_PATH"
fi

echo "==> Ad-hoc signing AnchorSVN.app..."
codesign --force --deep --sign - "$APP_PATH"

echo "==> Creating DMG installer at $DMG_PATH..."
mkdir -p "$DMG_DIR"
STAGING="$(mktemp -d)"
trap 'rm -rf "$STAGING"' EXIT

cp -R "$APP_PATH" "$STAGING/"
ln -s /Applications "$STAGING/Applications"

rm -f "$DMG_PATH"
for attempt in 1 2 3; do
  if hdiutil create \
    -volname "AnchorSVN" \
    -srcfolder "$STAGING" \
    -ov \
    -format UDZO \
    "$DMG_PATH"; then
    break
  fi
  if [[ "$attempt" -eq 3 ]]; then
    echo "ERROR: hdiutil create failed after 3 attempts" >&2
    exit 1
  fi
  echo "hdiutil create failed (attempt $attempt), retrying in 2s..." >&2
  sleep 2
done

echo "==> Verifying DMG..."
hdiutil verify "$DMG_PATH"

echo "==> Done!"
echo "APP: $APP_PATH"
echo "DMG: $DMG_PATH"
