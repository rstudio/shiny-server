#!/usr/bin/env bash

set -e

cd "$(dirname $0)"

sudo yum install make git cmake28

./_setup-devenv-common.sh
