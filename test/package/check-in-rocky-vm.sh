#!/bin/bash
# Runs check.sh in a new Rocky Linux virtual machine, with SELinux on.
#
#   test/package/check-in-rocky-vm.sh <8, 9 or 10> <package.rpm> <old package.rpm>
#
# Needs x64 Linux with KVM, root, and qemu-system-x86_64, qemu-img, genisoimage.

set -eo pipefail

version="$1"
package="$(realpath -e "$2")"
old="$(realpath -e "$3")"
here="$(cd "$(dirname "$0")" && pwd)"
image="Rocky-$version-GenericCloud-Base.latest.x86_64.qcow2"

work="$(mktemp -d)"
cleanup() {
  [ ! -f "$work/pid" ] || kill "$(cat "$work/pid")" || true
  rm -rf "$work"
}
trap cleanup EXIT

cd "$work"
url="https://dl.rockylinux.org/pub/rocky/$version/images/x86_64"
curl -fsS --retry 3 -O "$url/$image" -O "$url/$image.CHECKSUM"
sha256sum --ignore-missing -c "$image.CHECKSUM"
qemu-img resize -q "$image" 20G

ssh-keygen -q -t ed25519 -N '' -f key
echo "instance-id: check" > meta-data
cat > user-data <<EOF
#cloud-config
disable_root: false
users:
  - name: root
    ssh_authorized_keys: ["$(cat key.pub)"]
EOF
genisoimage -quiet -output seed.iso -volid cidata -joliet -rock user-data meta-data

qemu-system-x86_64 -enable-kvm -cpu host -smp "$(nproc)" -m 6G \
  -drive "file=$image,if=virtio" -drive file=seed.iso,media=cdrom \
  -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:2222-:22 \
  -display none -serial file:console.log -daemonize -pidfile pid

options=(-i key -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
  -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=15)
in_vm() { ssh "${options[@]}" -p 2222 root@127.0.0.1 "$@"; }

for attempt in $(seq 60); do
  if in_vm true 2>/dev/null; then break; fi
  if [ "$attempt" = 60 ]; then
    tail -n 50 console.log
    echo "The virtual machine didn't start." >&2
    exit 1
  fi
  sleep 2
done

in_vm 'cat /etc/rocky-release; test "$(getenforce)" = Enforcing'
scp -q "${options[@]}" -P 2222 -r "$here" root@127.0.0.1:/root/check
scp -q "${options[@]}" -P 2222 "$package" root@127.0.0.1:/root/new.rpm
scp -q "${options[@]}" -P 2222 "$old" root@127.0.0.1:/root/old.rpm

in_vm /root/check/install-r.sh
failed=
in_vm /root/check/check.sh --upgrade-from /root/old.rpm /root/new.rpm || failed=1
echo
echo "What SELinux refused:"
in_vm 'ausearch -m avc -ts boot 2>&1 || true'
[ -z "$failed" ]
