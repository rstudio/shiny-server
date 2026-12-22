#!/bin/bash
# Runs the tests that need Linux and root, in Docker, so they work on any
# machine and never run as root on the host. CI runs this too.

set -eo pipefail
cd "$(dirname "$0")/.."

IMAGE=shiny-server-root-tests
NODE_VERSION="$(tr -d 'v[:space:]' < .nvmrc)"

# --quiet still prints the output if the build fails.
echo "Building the test image. The first time takes a few minutes."
docker build --quiet --build-arg NODE_VERSION="$NODE_VERSION" \
  -f docker/root-tests/Dockerfile -t "$IMAGE" .

LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT
docker run --rm "$IMAGE" 2>&1 | tee "$LOG"

# These tests skip themselves when they can't run. Here that is a failure.
if grep -qE '^ +[0-9]+ pending' "$LOG"; then
  echo "Some root-only tests were skipped." >&2
  exit 1
fi
