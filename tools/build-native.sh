#!/usr/bin/env bash

# Builds src/posix.cc for Linux on x64 and arm64, into lib/native. Commit the
# result, so that installing Shiny Server there needs no compiler. Works on Linux
# and macOS, and needs `npm install` first.
#
# These two are where Node.js has full (Tier 1) support on Linux. Other Linux
# machines compile it themselves (tools/compile-native.mts). There is none for
# macOS, because it has no permissions per thread: lib/core/posix.ts loads nothing
# there, and its callers have a fallback for development.
#
# It uses Zig's C++ compiler, which can build for other platforms and for an
# older glibc. The same source gives the same files on any machine, and CI checks
# that the committed ones came from the committed source. So the version is
# fixed, and so are the hashes, from https://ziglang.org/download/index.json.

set -eo pipefail
cd "$(dirname "$0")/.."

ZIG_VERSION=0.17.1
# The oldest glibc that the bundled Node.js supports.
GLIBC=2.28

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    HOST=aarch64-macos
    SHA=75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d ;;
  Darwin-x86_64)
    HOST=x86_64-macos
    SHA=9af07b20319fbd0c92ee46ad23e81d6a782b1aaea2cfb8dcbff35f1d2c7ddbb7 ;;
  Linux-x86_64)
    HOST=x86_64-linux
    SHA=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a ;;
  Linux-aarch64)
    HOST=aarch64-linux
    SHA=a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795 ;;
  *)
    echo "Can't build on this kind of machine." >&2
    exit 1 ;;
esac

NAME="zig-$HOST-$ZIG_VERSION"
if [ ! -x "build/$NAME/zig" ]; then
  mkdir -p build
  ARCHIVE="$(mktemp)"
  trap 'rm -f "$ARCHIVE"' EXIT
  curl -fsSL -o "$ARCHIVE" "https://ziglang.org/download/$ZIG_VERSION/$NAME.tar.xz"
  if [ "$(openssl dgst -sha256 -r "$ARCHIVE" | cut -d' ' -f1)" != "$SHA" ]; then
    echo "$NAME.tar.xz isn't the expected file." >&2
    exit 1
  fi
  tar xJf "$ARCHIVE" -C build
fi

mkdir -p lib/native
for target in x64:x86_64 arm64:aarch64; do
  out="lib/native/posix-linux-${target%%:*}.node"
  "build/$NAME/zig" c++ -target "${target##*:}-linux-gnu.$GLIBC" \
    -std=c++17 -O2 -Wall -Wextra -Werror -DNAPI_VERSION=8 \
    -fPIC -fvisibility=hidden -fno-exceptions -fno-rtti -shared -s \
    -Wl,-z,relro -Wl,-z,now -Wl,--build-id=none \
    -I node_modules/node-api-headers/include \
    -o "$out" src/posix.cc
  echo "Built $out"
done
