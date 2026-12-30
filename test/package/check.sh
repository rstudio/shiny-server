#!/bin/bash
# Installs a Shiny Server package (.deb or .rpm) and checks that it works, with
# real apps in real R.
#
#   test/package/check.sh [--upgrade-from <old package>] <package>
#   test/package/check.sh --no-systemd <package>
#
# It adds users and changes the system's Shiny Server, so run it on a machine
# you can throw away. Run test/package/install-r.sh first.
#
# --no-systemd is for a plain container: this starts the server itself, and
# leaves out what the service does: starting, stopping and upgrading.

set -o pipefail

systemd=1
old=
while [ $# -gt 1 ]; do
  case "$1" in
    --no-systemd) systemd=; shift ;;
    --upgrade-from) old="$(realpath -e "$2")" || exit 1; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done
package="$(realpath -e "$1")" || exit 1
cd "$(dirname "$0")" || exit 1

if [ "$(id -u)" != 0 ]; then
  echo "Run this as root." >&2
  exit 1
fi
if [ -e /opt/shiny-server ] || [ -e /etc/shiny-server ]; then
  echo "Shiny Server is, or was, installed here. This needs a clean system." >&2
  exit 1
fi
if [ -z "$systemd" ] && [ -n "$old" ]; then
  echo "--upgrade-from needs systemd." >&2
  exit 1
fi
if [ -n "$systemd" ] && [ ! -d /run/systemd/system ]; then
  echo "This system doesn't run systemd. See --no-systemd." >&2
  exit 1
fi

CONF=/etc/shiny-server/shiny-server.conf
SERVER=/opt/shiny-server/ext/node/bin/shiny-server
failed=

# check <description> <command...>
check() {
  local name="$1"
  shift
  if "$@"; then
    echo "ok    $name"
  else
    echo "FAIL  $name"
    failed=1
  fi
}

must() {
  "$@" || { echo "Can't go on: '$*' failed." >&2; failed=1; finish; }
}

# systemd refuses to start the service more than 3 times in 45 seconds. That is
# about crashes, so don't let all the starting here count.
forget_starts() {
  [ -z "$systemd" ] || systemctl reset-failed shiny-server 2>/dev/null || true
}

install_package() {
  forget_starts
  case "$1" in
    # Not the recommended r-base: install-r.sh installed R.
    *.deb) DEBIAN_FRONTEND=noninteractive \
      apt-get install -y --no-install-recommends "$1" ;;
    *.rpm)
      if command -v zypper > /dev/null; then
        zypper -n --no-gpg-checks install --allow-unsigned-rpm "$1"
      else
        dnf install -y "$1"
      fi
      ;;
  esac
}

remove_package() {
  case "$package" in
    *.deb) DEBIAN_FRONTEND=noninteractive apt-get remove -y shiny-server ;;
    *.rpm)
      if command -v zypper > /dev/null; then
        zypper -n remove shiny-server
      else
        dnf remove -y shiny-server
      fi
      ;;
  esac
}

package_version() {
  case "$1" in
    *.deb) dpkg-deb -f "$1" Version ;;
    *.rpm) rpm -qp --qf '%{VERSION}' "$1" 2>/dev/null ;;
  esac
}

node_checks() {
  /opt/shiny-server/bin/node checks.ts "$@" || failed=1
}

page_loads() {
  local end=$((SECONDS + 90))
  while [ "$SECONDS" -lt "$end" ]; do
    curl -fsS --max-time 30 -o /dev/null "http://127.0.0.1:3838$1" 2>/dev/null && return
    sleep 0.5
  done
  return 1
}

server_stops() {
  for _ in $(seq 40); do
    pgrep -f "^$SERVER" > /dev/null || return 0
    sleep 0.5
  done
  return 1
}

use_test_config() {
  cp shiny-server.conf "$CONF"
  forget_starts
  systemctl restart shiny-server
}

finish() {
  if [ -n "$failed" ]; then
    echo
    echo "Some checks failed. The logs of the server and of the apps:"
    tail -n 200 /var/log/shiny-server.log \
      /var/log/shiny-server/*.log /home/pkg-*/ShinyApps/log/*.log 2>/dev/null
    [ -z "$systemd" ] || systemctl --no-pager status shiny-server
    exit 1
  fi
  echo "All checks passed."
  exit 0
}

# Before the server starts, because it remembers accounts for a while.
must groupadd pkg-team
must useradd -m -G pkg-team pkg-alice
must useradd -m pkg-bob
for user in pkg-alice pkg-bob; do
  must mkdir "/home/$user/ShinyApps"
  must cp -r apps/hello "/home/$user/ShinyApps/"
  must chown -R "$user:" "/home/$user/ShinyApps"
  # The run_as account must be able to enter it.
  must chmod 755 "/home/$user"
done
must mkdir -p /srv/pkg-check
must cp -r apps/hello apps/doc /srv/pkg-check/

must install_package "$package"

if [ -z "$systemd" ]; then
  must cp shiny-server.conf "$CONF"
  shiny-server >> /var/log/shiny-server.log 2>&1 &
  must page_loads /hello/
  node_checks apps
  finish
fi

check "installing starts the service" page_loads /
check "pgrep finds the server" sh -c 'pgrep -x shiny-server > /dev/null'
must use_test_config
must page_loads /hello/
node_checks apps

must remove_package
check "removing the package stops the server" server_stops

if [ -n "$old" ]; then
  pkill -f "^$SERVER"
  must server_stops
  must rm -rf /etc/shiny-server
  must install_package "$old"
  must use_test_config
  must page_loads /hello/
  node_checks version "$(package_version "$old")"

  must install_package "$package"
  check "upgrading keeps the changed config" cmp shiny-server.conf "$CONF"
  check "the server runs after upgrading" page_loads /hello/
  node_checks version "$(package_version "$package")"
fi

finish
