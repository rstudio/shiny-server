#!/usr/bin/env bash
# Runs the tests on FreeBSD, and then starts the server as root with an app that
# runs as another user. CI runs this in a virtual machine that it throws away:
# it needs root, and it adds two accounts.

set -eo pipefail
cd "$(dirname "$0")/.."

if [ "$(uname -s)" != FreeBSD ] || [ "$(id -u)" != 0 ]; then
  echo "This needs FreeBSD and root." >&2
  exit 1
fi

external/node/install-node.sh
export PATH="$PWD/ext/node/bin:$PATH"
bin/npm ci
bin/npm run build

# The tests are meant to run without root. The app's account can't log in, as
# is usual for a service.
pw useradd tester -m -s /bin/sh
pw useradd shiny -m -s /usr/sbin/nologin
DIR="$(mktemp -d)"
cp -R . "$DIR/tests"
chown -R tester "$DIR"
chmod 755 "$DIR"
su tester -c "cd '$DIR/tests' && bin/npm test && bin/npm run test:r" 2>&1 | tee "$DIR/tests.log"
if grep -q "SKIPPING the real-R tier" "$DIR/tests.log"; then exit 1; fi

mkdir -p "$DIR/site" "$DIR/log" "$DIR/bookmarks"
cp -R test/apps/01_hello "$DIR/site/hello"
echo hello > "$DIR/site/file.txt"
chown -R shiny "$DIR/site" "$DIR/log" "$DIR/bookmarks"
cat > "$DIR/shiny-server.conf" <<CONF
run_as shiny;
bookmark_state_dir $DIR/bookmarks;
server {
  listen 3838 127.0.0.1;
  location / { site_dir $DIR/site; log_dir $DIR/log; app_init_timeout 90; }
}
CONF

fail () {
  echo "FAILED: $1" >&2
  cat "$DIR/server.log" "$DIR"/log/* >&2 || true
  exit 1
}

bin/shiny-server "$DIR/shiny-server.conf" --pidfile "$DIR/server.pid" > "$DIR/server.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT
curl -fsS --retry 20 --retry-delay 1 --retry-connrefused -m 100 \
  -o "$DIR/page.html" http://127.0.0.1:3838/hello/ || fail "no page from the app"
grep -q 'shiny-server-client' "$DIR/page.html" || fail "not the page of the app"
[ "$(curl -fsS http://127.0.0.1:3838/file.txt)" = hello ] || fail "no static file"
[ "$(cat "$DIR/server.pid")" = "$server" ] || fail "wrong pidfile"
pgrep -U shiny -f SockJSAdapter.R || fail "the app doesn't run as shiny"

# A second server must see that the first one holds the pidfile.
if bin/shiny-server "$DIR/shiny-server.conf" --pidfile "$DIR/server.pid" > "$DIR/second.log" 2>&1; then
  fail "a second server started"
fi
grep -q "Could not lock pidfile" "$DIR/second.log" || fail "$(cat "$DIR/second.log")"

kill "$server"
for attempt in $(seq 40); do
  if ! pgrep -U shiny -f SockJSAdapter.R > /dev/null && ! kill -0 "$server" 2>/dev/null; then
    echo "FreeBSD: all passed"
    exit 0
  fi
  sleep 0.5
done
fail "the server or the app still runs"
