#!/usr/bin/env bash

set -e

cd $(dirname $0)
cd ../..

NODE_VERSION=$(cat .nvmrc)

check_node_needed () {
  if [ -x ext/node/bin/node ]
  then
    local CURRENT_NODE_VERSION=$(ext/node/bin/node --version 2>/dev/null)
    if [[ "$CURRENT_NODE_VERSION" == "$NODE_VERSION" ]]
    then
      echo "Node $NODE_VERSION is already installed, skipping" >&2
      exit 0
    fi
  fi
}

sha256 () {
  # Not every macOS has sha256sum, and not every Linux has shasum.
  if command -v sha256sum >/dev/null
  then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi | cut -d' ' -f1
}

# Compares a download with the checksum that nodejs.org publishes for it. This
# finds damaged downloads, but not a file that was replaced on nodejs.org
# together with its checksum.
verify_checksum () {
  local FILE=$1
  local NAME=$2
  local SUMS_URL="https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt"

  local SUMS
  if ! SUMS=$(wget -nv -O - "$SUMS_URL")
  then
    echo "Error: Could not download ${SUMS_URL}" >&2
    return 1
  fi

  local EXPECTED=$(awk -v name="$NAME" '$2 == name { print $1 }' <<< "$SUMS")
  if [ -z "$EXPECTED" ]
  then
    echo "Error: No checksum for ${NAME} in ${SUMS_URL}" >&2
    return 1
  fi

  local ACTUAL=$(sha256 "$FILE")
  if [ "$ACTUAL" != "$EXPECTED" ]
  then
    echo "Error: The checksum of ${NAME} is wrong: expected ${EXPECTED}, got ${ACTUAL}" >&2
    return 1
  fi
}

download_node () {
  # Determine the operating system
  local OS_TYPE=$(uname -s)
  case "$OS_TYPE" in
      Linux*)     OS=linux;;
      Darwin*)    OS=darwin;;
      CYGWIN*|MINGW*|MSYS*) OS=win;;
      AIX*)       OS=aix;;
      *)          echo "Error: Unknown operating system: $OS_TYPE"; exit 1;;
  esac

  # Determine the architecture
  local ARCH_TYPE=$(uname -m)
  case "$ARCH_TYPE" in
      x86_64)     ARCH=x64;;
      arm64)      ARCH=arm64;;
      aarch64)    ARCH=arm64;;
      armv7l)     ARCH=armv7l;;
      ppc64le)    ARCH=ppc64le;;
      i[3456]86)  ARCH=x86;;
      s390x)      ARCH=s390x;;
      *)          echo "Error: Unknown architecture: $ARCH_TYPE"; exit 1;;
  esac

  local NODE_FILENAME="node-${NODE_VERSION}-${OS}-${ARCH}.tar.xz"
  local NODE_URL="https://nodejs.org/dist/${NODE_VERSION}/${NODE_FILENAME}"
  local NODE_ARCHIVE_DEST="/tmp/${NODE_FILENAME}"
  echo "Downloading Node ${NODE_VERSION} from ${NODE_URL}"

  wget -O "$NODE_ARCHIVE_DEST" "$NODE_URL"
  if ! verify_checksum "$NODE_ARCHIVE_DEST" "$NODE_FILENAME"
  then
    rm "$NODE_ARCHIVE_DEST"
    exit 1
  fi

  rm -rf ext/node
  mkdir -p ext/node
  echo "Extracting ${NODE_FILENAME}"
  tar xf "${NODE_ARCHIVE_DEST}" --strip-components=1 -C "ext/node"

  # Clean up temp file
  rm "${NODE_ARCHIVE_DEST}"

  cp ext/node/bin/node ext/node/bin/shiny-server
  rm ext/node/bin/npm
}

# There are no FreeBSD downloads on nodejs.org, so use the packages of FreeBSD.
# Links, because that node needs libraries that are updated together with it.
link_freebsd_node () {
  local MAJOR=${NODE_VERSION%%.*}
  local PREFIX=/usr/local
  local INSTALLED=$($PREFIX/bin/node --version 2>/dev/null)
  if [[ "${INSTALLED%%.*}" != "$MAJOR" || ! -d $PREFIX/lib/node_modules/npm ]]
  then
    echo "Error: Node $MAJOR and npm are needed. Fix: pkg install node${MAJOR#v} npm-node${MAJOR#v}" >&2
    exit 1
  fi

  rm -rf ext/node
  mkdir -p ext/node/bin ext/node/lib
  ln -s $PREFIX/bin/node ext/node/bin/node
  ln -s $PREFIX/bin/node ext/node/bin/shiny-server
  ln -s $PREFIX/lib/node_modules ext/node/lib/node_modules
}

check_node_needed
if [ "$(uname -s)" = FreeBSD ]
then
  link_freebsd_node
else
  download_node
fi
