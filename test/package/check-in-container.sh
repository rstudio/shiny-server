#!/bin/bash
# Runs check.sh in a new container with systemd, where a virtual machine isn't
# possible. A container has no SELinux of its own.
#
#   test/package/check-in-container.sh <image> <package.rpm> [<old package.rpm>]
#
# Needs Docker. The image must be one with zypper or dnf. Without an old package,
# the upgrade isn't checked.

set -eo pipefail

image="$1"
package="$(realpath "$2")"
case "$package" in
  *aarch64.rpm) platform=linux/arm64 ;;
  *) platform=linux/amd64 ;;
esac
mounts=(-v "$package:/new.rpm:ro")
upgrade=()
if [ -n "$3" ]; then
  mounts+=(-v "$(realpath "$3"):/old.rpm:ro")
  upgrade=(--upgrade-from /old.rpm)
fi
here="$(cd "$(dirname "$0")" && pwd)"
name="shiny-server-check-$$"

cleanup() {
  docker rm -f "$name" > /dev/null 2>&1 || true
  docker rmi "$name" > /dev/null 2>&1 || true
}
trap cleanup EXIT

docker build --platform $platform -t "$name" -f - "$here" <<EOF
FROM $image
RUN if command -v zypper; then \
      zypper -n install systemd curl procps shadow util-linux diffutils; \
    else \
      dnf install -y systemd procps-ng shadow-utils util-linux diffutils; \
    fi
COPY install-r.sh /
RUN /install-r.sh
CMD ["/usr/lib/systemd/systemd"]
EOF

docker run -d --platform $platform --name "$name" --privileged \
  --cgroupns=private --tmpfs /run -v "$here:/check:ro" \
  "${mounts[@]}" "$name" > /dev/null
for _ in $(seq 60); do
  case "$(docker exec "$name" systemctl is-system-running 2>/dev/null)" in
    running|degraded) break ;;
  esac
  sleep 0.5
done
docker exec "$name" /check/check.sh ${upgrade[@]+"${upgrade[@]}"} /new.rpm
