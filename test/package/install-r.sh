#!/bin/bash
# Installs R, and the shiny and rmarkdown packages, where every account finds
# them. For test/package/check.sh, on a machine you can throw away.
#
# All of it is ready-built, except for some packages on arm64: there, only newer
# systems have them ready-built. The packages go into R's site library, because
# Shiny Server starts apps without R_LIBS_USER.

set -eo pipefail

R_VERSION=4.5.2

if [ "$(id -u)" != 0 ]; then
  echo "Run this as root." >&2
  exit 1
fi

. /etc/os-release
arch="$(uname -m)"
snapshot=latest
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# How R compiles packages, where the compiler of the system is old.
export R_MAKEVARS_USER="$tmp/Makevars"
touch "$R_MAKEVARS_USER"

case "$ID-$VERSION_ID" in
  ubuntu-*)
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    apt-get install -y --no-install-recommends ca-certificates curl
    curl -fsSL --retry 3 -o "$tmp/r.deb" \
      "https://cdn.posit.co/r/ubuntu-${VERSION_ID/./}/pkgs/r-${R_VERSION}_1_$(dpkg --print-architecture).deb"
    chmod 755 "$tmp"
    apt-get install -y --no-install-recommends "$tmp/r.deb"
    repo="$VERSION_CODENAME"
    [ "$arch-$VERSION_ID" != aarch64-20.04 ] && [ "$arch-$VERSION_ID" != aarch64-22.04 ] ||
      apt-get install -y --no-install-recommends g++ make libuv1-dev
    # Newer snapshots don't have all packages ready-built for this one.
    [ "$VERSION_ID" != 20.04 ] || snapshot=2026-02-01
    ;;
  rocky-*)
    major="${VERSION_ID%%.*}"
    dnf install -y dnf-plugins-core epel-release
    if [ "$major" = 8 ]; then
      dnf config-manager --set-enabled powertools
      build=centos-8 repo=centos8
    else
      dnf config-manager --set-enabled crb
      build="rhel-$major" repo="rhel$major"
    fi
    dnf install -y --setopt=install_weak_deps=False \
      "https://cdn.posit.co/r/$build/pkgs/R-$R_VERSION-1-1.$arch.rpm"
    if [ "$arch-$major" = aarch64-8 ]; then
      dnf install -y gcc-c++ make libuv-devel
      # GCC 8 has C++17's <filesystem> in a library of its own.
      echo 'SHLIB_LIBADD = -lstdc++fs' > "$R_MAKEVARS_USER"
    fi
    ;;
  sles-15.7)
    # openSUSE Leap 15 has the same base, and the packages for R that SLES only
    # has with a subscription. The low priority keeps the rest from SLES.
    zypper -n addrepo -p 200 \
      https://download.opensuse.org/distribution/leap/15.6/repo/oss/ leap
    zypper -n --gpg-auto-import-keys refresh
    zypper -n --no-gpg-checks install --no-recommends --allow-unsigned-rpm \
      "https://cdn.posit.co/r/opensuse-156/pkgs/R-$R_VERSION-1-1.$arch.rpm"
    if [ "$arch" = aarch64 ]; then
      # The default compiler, GCC 7, has no <filesystem>.
      zypper -n install gcc13-c++ make libuv-devel
      printf '%s\n' 'CC = gcc-13' 'CXX = g++-13' 'CXX17 = g++-13' > "$R_MAKEVARS_USER"
    fi
    repo=opensuse157
    ;;
  *)
    echo "Don't know how to install R on $PRETTY_NAME." >&2
    exit 1
    ;;
esac

ln -sf "/opt/R/$R_VERSION/bin/R" /usr/bin/R
ln -sf "/opt/R/$R_VERSION/bin/Rscript" /usr/bin/Rscript

# R looks here with no environment variable set, but only if it exists.
export SITE_LIB="/opt/R/$R_VERSION/lib/R/site-library"
export REPO="https://packagemanager.posit.co/cran/__linux__/$repo/$snapshot"
mkdir -p "$SITE_LIB"
# The repo picks the build from the user agent.
Rscript - <<'EOF'
options(HTTPUserAgent = sprintf("R/%s R (%s)", getRversion(),
  paste(getRversion(), R.version$platform, R.version$arch, R.version$os)))
install.packages(c("shiny", "rmarkdown"), lib = Sys.getenv("SITE_LIB"),
  repos = Sys.getenv("REPO"), Ncpus = parallel::detectCores())
EOF

# With as little environment as an app gets.
env -i HOME=/ PATH=/usr/bin:/bin Rscript -e 'library(shiny); library(rmarkdown)'
