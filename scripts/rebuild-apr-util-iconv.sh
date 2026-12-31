#!/bin/bash
# Rebuild apr-util with iconv and install it into an existing Subversion prefix.
# conda-forge's Intel macOS libaprutil is built without iconv, so svn cannot
# convert non-ASCII paths and fails with E000022.
set -euo pipefail

PREFIX="${1:-}"
if [[ -z "$PREFIX" || ! -x "$PREFIX/bin/svn" ]]; then
  echo "Usage: $0 <svn-prefix>" >&2
  exit 1
fi

APR_UTIL_VERSION="1.6.3"
APR_UTIL_SHA256="a41076e3710746326c3945042994ad9a4fcac0ce0277dd8fea076fec3c9772b5"
ARCHIVE_URL="https://archive.apache.org/dist/apr/apr-util-${APR_UTIL_VERSION}.tar.bz2"

if [[ ! -x "$PREFIX/bin/apr-1-config" ]]; then
  echo "ERROR: $PREFIX/bin/apr-1-config is missing; cannot rebuild apr-util" >&2
  exit 1
fi

SDK="$(xcrun --show-sdk-path)"
if [[ ! -f "$SDK/usr/include/expat.h" ]]; then
  echo "ERROR: expat.h not found in the macOS SDK at $SDK" >&2
  exit 1
fi
if [[ ! -f "$SDK/usr/include/iconv.h" && ! -f /usr/include/iconv.h ]]; then
  echo "ERROR: iconv.h not found" >&2
  exit 1
fi

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

echo "==> Downloading apr-util ${APR_UTIL_VERSION}"
curl -fsSL "$ARCHIVE_URL" -o "$WORKDIR/apr-util.tar.bz2"
ACTUAL_SHA="$(shasum -a 256 "$WORKDIR/apr-util.tar.bz2" | awk '{print $1}')"
if [[ "$ACTUAL_SHA" != "$APR_UTIL_SHA256" ]]; then
  echo "ERROR: apr-util checksum mismatch: $ACTUAL_SHA" >&2
  exit 1
fi
tar -xjf "$WORKDIR/apr-util.tar.bz2" -C "$WORKDIR"

SRC="$WORKDIR/apr-util-${APR_UTIL_VERSION}"
cd "$SRC"

# conda-forge's apr-1-config still names the compiler used to build the package.
# That compiler is not installed on the GitHub runner, so configure must use clang.
APR_CONFIG="$PREFIX/bin/apr-1-config"
python3 - "$APR_CONFIG" "$PREFIX" <<'PY'
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
prefix = sys.argv[2]
text = path.read_text()
text = re.sub(r'^prefix=".*"$', f'prefix="{prefix}"', text, count=1, flags=re.M)
text = re.sub(r'^CC=".*"$', 'CC="clang"', text, count=1, flags=re.M)
text = re.sub(r'^CPP=".*"$', 'CPP="clang -E"', text, count=1, flags=re.M)
path.write_text(text)

# apr-util's make uses the libtool and compiler flags recorded when conda built APR.
prefix_path = Path(prefix)
for candidate in prefix_path.rglob("*"):
    if not candidate.is_file() or candidate.is_symlink():
        continue
    if candidate.stat().st_size > 2_000_000:
        continue
    try:
        body = candidate.read_text()
    except (UnicodeDecodeError, OSError):
        continue
    updated = body.replace("x86_64-apple-darwin13.4.0-clang-cpp", "clang -E")
    updated = updated.replace("x86_64-apple-darwin13.4.0-clang", "clang")
    # conda's libtool also calls prefixed ar, ranlib, and similar tools.
    updated = updated.replace("x86_64-apple-darwin13.4.0-", "")
    if updated != body:
        candidate.write_text(updated)
        print(f"rewrote compiler name in {candidate}")
PY
export CC=clang
export CPP="clang -E"
echo "==> APR compiler: $("$PREFIX/bin/apr-1-config" --cc)"

echo "==> Configuring apr-util with iconv against $PREFIX"
if ! ./configure \
  CC=clang \
  CPP="clang -E" \
  --prefix="$PREFIX" \
  --with-apr="$PREFIX/bin/apr-1-config" \
  --with-expat="$SDK/usr" \
  --without-pgsql \
  --without-sqlite3 \
  --without-mysql \
  --without-odbc \
  --without-berkeley-db \
  CPPFLAGS="-I${SDK}/usr/include" \
  LDFLAGS="-L/usr/lib -L${PREFIX}/lib"; then
  echo "ERROR: apr-util configure failed" >&2
  if [[ -f config.log ]]; then
    echo "----- config.log -----" >&2
    tail -n 80 config.log >&2
  fi
  exit 1
fi

echo "==> Building apr-util"
make -j"$(sysctl -n hw.ncpu)" CC=clang

BUILT=""
for candidate in .libs/libaprutil-1.0.dylib .libs/libaprutil-1.dylib; do
  if [[ -f "$candidate" ]]; then
    BUILT="$candidate"
    break
  fi
done
if [[ -z "$BUILT" ]]; then
  echo "ERROR: rebuilt libaprutil dylib not found" >&2
  exit 1
fi

echo "==> Checking that the rebuilt library can convert encodings"
# iconv_open is imported from libiconv, so it is an undefined symbol.
# macOS nm -U hides undefined symbols. GNU libiconv also names it libiconv_open.
if ! nm -g "$BUILT" | grep -Eq '_?(lib)?iconv_open'; then
  echo "ERROR: rebuilt libaprutil has no iconv_open" >&2
  nm -g "$BUILT" | grep -i iconv >&2 || true
  otool -L "$BUILT" >&2 || true
  exit 1
fi
if ! otool -L "$BUILT" | grep -qi 'iconv'; then
  echo "ERROR: rebuilt libaprutil does not link iconv" >&2
  otool -L "$BUILT" >&2 || true
  exit 1
fi
nm -g "$BUILT" | grep -E '_?(lib)?iconv_open' || true
otool -L "$BUILT"

echo "==> Installing rebuilt libaprutil into $PREFIX/lib"
mkdir -p "$PREFIX/lib"
REAL_NAME="libaprutil-1.0.dylib"
cp "$BUILT" "$PREFIX/lib/$REAL_NAME"
chmod 755 "$PREFIX/lib/$REAL_NAME"
install_name_tool -id "@rpath/$REAL_NAME" "$PREFIX/lib/$REAL_NAME"
ln -sfn "$REAL_NAME" "$PREFIX/lib/libaprutil-1.dylib"
codesign --force --sign - "$PREFIX/lib/$REAL_NAME"
codesign --force --sign - "$PREFIX/bin/svn" || true
codesign --force --sign - "$PREFIX/bin/svnadmin" || true

echo "==> Rebuilt apr-util installed"
"$PREFIX/bin/svn" --version --quiet
