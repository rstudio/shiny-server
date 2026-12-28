#!/usr/bin/env bash
# Installs, upgrades and removes a .deb or .rpm in Docker, with and without
# systemd, and checks the result each time. CI runs this too.
#
#   tools/test-package.sh <image> <package> [<older package>]
#
# Without an older package, the upgrade isn't tested. Set PLATFORM (such as
# linux/amd64) to test a package for another processor.

set -eo pipefail

# --- Inside the container -----------------------------------------------------

fail () { echo "FAILED: $*" >&2; exit 1; }

install_package () {
  case "$1" in
    *.deb) apt-get install -y --no-install-recommends "$1" ;;
    *.rpm) rpm -U "$1" ;;
  esac
}

remove_package () {
  case "$1" in
    *.deb) apt-get remove -y shiny-server ;;
    *.rpm) rpm -e shiny-server ;;
  esac
}

server_pid () {
  local exe
  for exe in /proc/[0-9]*/exe; do
    case "$(readlink "$exe")" in
      /opt/shiny-server/ext/node/bin/shiny-server*) basename "$(dirname "$exe")" ;;
    esac
  done
}

get_page () {
  local attempt
  for attempt in $(seq 60); do
    if (exec 3<>/dev/tcp/127.0.0.1/3838; printf 'GET / HTTP/1.0\r\n\r\n' >&3
        grep -qi "welcome to shiny server" <&3) 2>/dev/null; then return; fi
    sleep 0.5
  done
  cat /var/log/shiny-server.log server.log 2>/dev/null || true
  fail "no page from the server"
}

LEFTOVERS=(/etc/init/shiny-server.conf /etc/init.d/shiny-server /etc/rc3.d/S80shiny-server)
if command -v rpm >/dev/null; then
  # Where Red Hat and SUSE have them.
  LEFTOVERS+=(/etc/rc.d/rc3.d/S80shiny-server /etc/init.d/rc3.d/S80shiny-server)
fi

# What earlier versions could leave behind.
add_leftovers () {
  local file
  for file in "${LEFTOVERS[@]}"; do
    mkdir -p "$(dirname "$file")"
    printf '#!/bin/sh\nexit 0\n' > "$file"
    chmod +x "$file"
  done
}

check_no_leftovers () {
  local file
  for file in "${LEFTOVERS[@]}"; do
    [ ! -e "$file" ] || fail "$file is still there"
  done
}

check_installed () {
  check_no_leftovers
  [ -x /usr/bin/shiny-server ] || fail "no /usr/bin/shiny-server"
  if [ "$INIT" = systemd ]; then
    systemctl is-enabled shiny-server || fail "the service is not enabled"
    get_page
    systemctl is-active shiny-server || fail "the service is not running"
    [ "$(cat "/proc/$(server_pid)/comm")" = shiny-server ] || fail "wrong process name"
  else
    sleep 2
    [ -z "$(server_pid)" ] || fail "installing started the server"
    shiny-server > server.log 2>&1 &
    get_page
    kill $!
    wait $! || true
  fi
}

# The command that sets up an example configuration, and restarts the server.
check_deploy_example () {
  local old_pid; old_pid="$(server_pid)"
  echo y | /opt/shiny-server/bin/deploy-example default > deploy.log 2>&1 ||
    fail "deploy-example: $(cat deploy.log)"
  if [ "$INIT" = systemd ]; then
    get_page
    [ "$(server_pid)" != "$old_pid" ] || fail "deploy-example didn't restart the server"
  else
    grep -q "was not restarted" deploy.log ||
      fail "deploy-example doesn't say that the server was not restarted"
  fi
}

run_inside () {
  INIT="$1"; local steps="$2" new="$3" old="$4" old_pid=
  cd /tmp
  add_leftovers
  if [ "$steps" = upgrade ]; then
    install_package "$old"
    if [ "$INIT" = systemd ]; then get_page; old_pid="$(server_pid)"; fi
    add_leftovers
  fi
  install_package "$new" | tee install.log
  if [ "$INIT" = systemd ]; then
    ! grep "was not started" install.log || fail "says that the server was not started"
  else
    grep -q "was not started" install.log || fail "doesn't say that the server was not started"
  fi
  check_installed
  if [ -n "$old_pid" ] && [ "$(server_pid)" = "$old_pid" ]; then
    fail "the old server is still running"
  fi
  check_deploy_example

  remove_package "$new"
  [ -z "$(server_pid)" ] || fail "the server is still running after removal"
  check_no_leftovers
  local file
  for file in /usr/bin/shiny-server /etc/systemd/system/shiny-server.service \
      /etc/systemd/system/multi-user.target.wants/shiny-server.service; do
    [ ! -e "$file" ] && [ ! -L "$file" ] || fail "$file is still there after removal"
  done
}

if [ "$1" = --inside ]; then
  shift
  run_inside "$@"
  exit
fi

# --- On the host --------------------------------------------------------------

if [ $# -lt 2 ]; then
  sed -n '2,9s/^# \{0,1\}//p' "$0"
  exit 1
fi

IMAGE="$1"
SCRIPT="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
PLATFORM_ARGS=(${PLATFORM:+--platform "$PLATFORM"})
WORK="$(mktemp -d)"
NAME="shiny-server-test-$$"

cleanup () {
  local containers
  containers="$(docker ps -aq --filter "name=^$NAME-")"
  # shellcheck disable=SC2086
  [ -z "$containers" ] || docker rm -f $containers >/dev/null
  docker rmi "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

mount_args () { # <path> <name in the container>
  echo "$(cd "$(dirname "$1")" && pwd)/$(basename "$1"):/packages/$2:ro"
}
EXT="${2##*.}"
MOUNTS=(-v "$SCRIPT:/test-package.sh:ro" -v "$(mount_args "$2" "new.$EXT")")
STEPS=(install)
if [ -n "$3" ]; then
  MOUNTS+=(-v "$(mount_args "$3" "old.$EXT")")
  STEPS+=(upgrade)
fi

# The images for containers come without systemd, or without the parts to boot.
echo "Adding systemd to $IMAGE"
docker build --quiet ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} -t "$NAME" - <<EOF >/dev/null
FROM $IMAGE
RUN if command -v apt-get; then \
      apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus; \
    elif command -v zypper; then zypper -n install systemd; \
    else dnf -y install systemd; fi
EOF

run_test () { # <none|systemd> <install|upgrade>
  local container="$NAME-$1-$2"
  if [ "$1" = systemd ]; then
    docker run -d --name "$container" ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} --privileged \
      --cgroupns=private --tmpfs /run "${MOUNTS[@]}" "$NAME" /sbin/init
    local attempt
    for attempt in $(seq 60); do
      case "$(docker exec "$container" systemctl is-system-running 2>/dev/null)" in
        running|degraded) break ;;
      esac
      sleep 0.5
    done
  else
    docker run -d --name "$container" ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} --init \
      "${MOUNTS[@]}" "$IMAGE" sleep infinity
  fi
  # The older .deb needs lsb-release, which comes from the package lists.
  if [ "$2" = upgrade ] && [ "$EXT" = deb ]; then
    docker exec "$container" apt-get update
  fi
  docker exec "$container" bash /test-package.sh --inside "$1" "$2" \
    "/packages/new.$EXT" "/packages/old.$EXT"
}

PIDS=()
TESTS=()
for init in none systemd; do
  for steps in "${STEPS[@]}"; do
    run_test "$init" "$steps" > "$WORK/$init-$steps.log" 2>&1 &
    PIDS+=($!)
    TESTS+=("$init-$steps")
  done
done

FAILED=0
for i in "${!PIDS[@]}"; do
  if wait "${PIDS[$i]}"; then
    echo "ok      $IMAGE, init: ${TESTS[$i]%-*}, ${TESTS[$i]#*-} and remove"
  else
    FAILED=1
    echo "FAILED  $IMAGE, init: ${TESTS[$i]%-*}, ${TESTS[$i]#*-} and remove"
    sed 's/^/    /' "$WORK/${TESTS[$i]}.log"
  fi
done
exit $FAILED
