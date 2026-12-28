#!/usr/bin/env bash

set -e

cd "$(dirname $0)"

sudo apt-get install make git cmake

./_setup-devenv-common.sh