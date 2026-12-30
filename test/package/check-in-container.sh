#!/bin/bash
# Runs check.sh in a new container with systemd, for systems without a public
# virtual machine image. A container has no SELinux of its own.
#
#   test/package/check-in-container.sh <image> <package.rpm> <old package.rpm>
#
# Needs Docker. The image must be one with zypper.

set -eo pipefail

image="$1"
package="$(realpath "$2")"
old="$(realpath "$3")"
here="$(cd "$(dirname "$0")" && pwd)"
name="shiny-server-check-$$"

cleanup() {
  docker rm -f "$name" > /dev/null 2>&1 || true
  docker rmi "$name" > /dev/null 2>&1 || true
}
trap cleanup EXIT

docker build --platform linux/amd64 -t "$name" -f - "$here" <<EOF
FROM $image
RUN zypper -n install systemd curl procps shadow util-linux diffutils
COPY install-r.sh /
RUN /install-r.sh
CMD ["/usr/lib/systemd/systemd"]
EOF

docker run -d --platform linux/amd64 --name "$name" --privileged \
  --cgroupns=private --tmpfs /run -v "$here:/check:ro" \
  -v "$package:/new.rpm:ro" -v "$old:/old.rpm:ro" "$name" > /dev/null
for _ in $(seq 60); do
  case "$(docker exec "$name" systemctl is-system-running 2>/dev/null)" in
    running|degraded) break ;;
  esac
  sleep 0.5
done
docker exec "$name" /check/check.sh --upgrade-from /old.rpm /new.rpm
