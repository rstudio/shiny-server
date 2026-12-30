#!/usr/bin/env bash

set -e
set -x

cd "$(dirname $0)"

./make-package.sh "$@"

if [[ $(git diff --stat) != '' ]]; then
  echo "Repo is dirty: the build changed a committed file." >&2
	git status >&2
	exit 1
fi