#!/bin/bash
# For GitHub's Ubuntu runners. Some download from the Azure mirror at about
# 100 kB/s, which makes installing packages take minutes. apt only moves to the
# next mirror when a download stalls, not when it is slow, so put the Ubuntu
# archive first and keep Azure as the last fallback. Copied from
# setup-r-package in rstudio/shiny-workflows; see
# https://github.com/rstudio/shiny-workflows/issues/75

set -e

if [ -f /etc/apt/apt-mirrors.txt ]; then
  sudo sed -i \
    -e '\|^http://azure\.archive\.ubuntu\.com/ubuntu/[[:space:]]|s/priority:1$/priority:3/' \
    -e '\|^https://archive\.ubuntu\.com/ubuntu/[[:space:]]|s/priority:2$/priority:1/' \
    -e '\|^https://security\.ubuntu\.com/ubuntu/[[:space:]]|s/priority:3$/priority:2/' \
    /etc/apt/apt-mirrors.txt
  cat /etc/apt/apt-mirrors.txt
fi
