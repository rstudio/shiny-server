#!/usr/bin/env bash
# Has GitHub Actions build and test the packages for the current commit, waits
# for all of its checks, and puts the packages in packaging/build, with VERSION.
#
#   docker/jenkins/get-packages.sh
#
# Needs these environment variables, and curl, jq and unzip:
#
#   BRANCH_NAME   the branch on GitHub that has this commit as its latest
#   BUILD_NUMBER  the last part of the version
#   GITHUB_PAT    a token that may start workflows and read their files

set -eo pipefail

# The files that ci.yml keeps, and the package that must be in each.
ARTIFACTS=(
  "deb-x64 amd64.deb"
  "rpm-x64 x86_64.rpm"
  "deb-arm64 arm64.deb"
  "rpm-arm64 aarch64.rpm"
)

: "${BRANCH_NAME:?}" "${BUILD_NUMBER:?}" "${GITHUB_PAT:?}"
cd "$(dirname "$0")/../.."
api="${GITHUB_API_URL:-https://api.github.com}/repos/rstudio/shiny-server/actions"
commit="$(git rev-parse HEAD)"
version="$(jq -r .version package.json).$BUILD_NUMBER"

# Reads the token from a file descriptor, so that it isn't in the process list.
# When a download moves to another host, curl doesn't send the token there.
github() {
  curl -fsSL -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2026-03-10" \
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_PAT") "$@"
}
# Only for reading: trying again must not start a second run.
github_get() { github --retry 5 --retry-all-errors "$@"; }

run="$(jq -n --arg ref "$BRANCH_NAME" --arg number "$BUILD_NUMBER" \
    '{ref: $ref, inputs: {build_number: $number}}' |
  github --json @- "$api/workflows/ci.yml/dispatches" | jq -er .workflow_run_id)"
state="$(github_get "$api/runs/$run")"
echo "Started $(jq -r .html_url <<< "$state") for $version"

# GitHub starts a run for a branch, not for a commit.
run_commit="$(jq -r .head_sha <<< "$state")"
if [ "$run_commit" != "$commit" ]; then
  github -X POST "$api/runs/$run/cancel" > /dev/null || true
  echo "$BRANCH_NAME has moved on from $commit to $run_commit, so this build is out of date." >&2
  exit 1
fi

while [ "$(jq -r .status <<< "$state")" != completed ]; do
  sleep "${POLL_SECONDS:-15}"
  state="$(github_get "$api/runs/$run")"
done
conclusion="$(jq -r .conclusion <<< "$state")"
echo "The checks ended with: $conclusion"
[ "$conclusion" = success ] || exit 1

rm -rf packaging/build
mkdir -p packaging/build
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
artifacts="$(github_get "$api/runs/$run/artifacts?per_page=100")"
for artifact in "${ARTIFACTS[@]}"; do
  read -r name suffix <<< "$artifact"
  url="$(jq -er --arg name "$name" \
    '.artifacts[] | select(.name == $name) | .archive_download_url' <<< "$artifacts")"
  github_get -o "$work/$name.zip" "$url"
  unzip -q "$work/$name.zip" -d "$work/$name"

  package="shiny-server-$version-$suffix"
  if [ ! -f "$work/$name/$package" ] || [ "$(cat "$work/$name/VERSION")" != "$version" ]; then
    echo "Expected $package in '$name', but it has:" >&2
    ls "$work/$name" >&2
    exit 1
  fi
  mv "$work/$name/$package" "$work/$name/VERSION" packaging/build/
done
ls -l packaging/build
