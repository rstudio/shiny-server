#!/usr/bin/env bash

set -e
set -x

cd "$(dirname $0)"

./make-package.sh "$@"

if [[ $(git diff --stat) != '' ]]; then
  echo "Repo is dirty, possibly tsc output was not checked in?" >&2
	git status >&2
	exit 1
fi