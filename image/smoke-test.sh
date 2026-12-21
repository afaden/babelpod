#!/bin/bash
# Mounts a built image and checks its contents. Needs root and an arm64 host
# (it runs the image's own Node through chroot).
#
# Usage: sudo image/smoke-test.sh <airspin-version.img | airspin-version.img.xz>
#        sudo image/smoke-test.sh --self-test    (checks the cleanup guard; needs no image)
set -uo pipefail

# Everything cleanup() reads is set here, before the trap, so an early failure
# can't make cleanup itself fail.
scratch_directory=
mount_point=
boot_mount_point=
loop_device=
failures=0

# Deletes the scratch directory only if nothing under it is still mounted.
# Never recurses across filesystems either (--one-file-system).
remove_scratch_directory() {
  if [ -z "$scratch_directory" ] || [ ! -d "$scratch_directory" ]; then
    return 0
  fi
  local mounts
  if ! mounts=$(findmnt --raw --noheadings --output TARGET); then
    echo "WARNING: cannot list mounts, not removing $scratch_directory" >&2
    return 1
  fi
  local still_mounted
  still_mounted=$(printf '%s\n' "$mounts" | awk -v directory="$scratch_directory" '$0 == directory || index($0, directory "/") == 1')
  if [ -n "$still_mounted" ]; then
    echo "WARNING: not removing $scratch_directory, still mounted:" >&2
    echo "$still_mounted" >&2
    return 1
  fi
  rm -r --one-file-system -- "$scratch_directory"
}

# Unmounts in reverse order of mounting, checking each, then detaches the loop device
cleanup() {
  local target
  for target in "$mount_point/dev" "$mount_point/mnt" "$boot_mount_point" "$mount_point"; do
    if [ "$target" != /dev ] && [ "$target" != /mnt ] && mountpoint -q "$target" 2>/dev/null; then
      umount "$target" || echo "WARNING: could not unmount $target" >&2
    fi
  done
  if [ -n "$loop_device" ]; then
    losetup --detach "$loop_device" || echo "WARNING: could not detach $loop_device" >&2
  fi
  remove_scratch_directory
}

# Proof that the guard refuses to delete while something is mounted underneath.
# Usage: sudo image/smoke-test.sh --self-test   (needs no image)
if [ "${1:-}" = --self-test ]; then
  scratch_directory=$(mktemp -d) || exit 1
  mkdir "$scratch_directory/busy"
  mount -t tmpfs tmpfs "$scratch_directory/busy"
  touch "$scratch_directory/busy/canary"
  if remove_scratch_directory 2>/dev/null; then
    echo "FAIL  removal went ahead with a mount still under the scratch directory"
    umount "$scratch_directory/busy"
    exit 1
  fi
  if [ ! -e "$scratch_directory/busy/canary" ]; then
    echo "FAIL  the guard refused but the contents are gone"
    exit 1
  fi
  echo "ok    removal refused while a mount is still under the scratch directory"
  umount "$scratch_directory/busy" || exit 1
  remove_scratch_directory || exit 1
  if [ -e "$scratch_directory" ]; then
    echo "FAIL  scratch directory not removed once unmounted"
    exit 1
  fi
  echo "ok    removed once nothing is mounted"
  exit 0
fi

image_path=${1:?usage: smoke-test.sh <image or image.xz> | --self-test}
scratch_directory=$(mktemp -d) || exit 1
mount_point=$scratch_directory/root
boot_mount_point=$scratch_directory/boot
trap cleanup EXIT

check() {
  local description=$1
  shift
  if "$@" >/dev/null 2>&1; then
    echo "ok    $description"
  else
    echo "FAIL  $description"
    failures=$((failures + 1))
  fi
}

case $image_path in
  *.xz)
    raw_image=$scratch_directory/image.img
    xz --decompress --stdout "$image_path" > "$raw_image"
    ;;
  *) raw_image=$image_path ;;
esac

loop_device=$(losetup --partscan --find --show "$raw_image")
partprobe "$loop_device" 2>/dev/null || true
mkdir "$mount_point"
mount -o ro "${loop_device}p2" "$mount_point"
mkdir "$boot_mount_point"
mount -o ro "${loop_device}p1" "$boot_mount_point"
echo "Root filesystem usage:"
df -h "$mount_point" | tail -1
du -sh "$mount_point" 2>/dev/null

check "BabelPod is installed" test -f "$mount_point/opt/babelpod/index.js"
check "BabelPod dependencies are installed" test -d "$mount_point/opt/babelpod/node_modules/express"
check "node is 24.x" bash -c "chroot '$mount_point' /usr/local/bin/node --version | grep -q '^v24\.'"
check "airtunes2 native binding loads under this node" chroot "$mount_point" /usr/local/bin/node -e "require('/opt/babelpod/node_modules/airtunes2/build/Release/airtunes')"
check "airtunes2 loads under this node" chroot "$mount_point" /usr/local/bin/node -e "require('/opt/babelpod/node_modules/airtunes2')"
check "babelpod.service is enabled" bash -c "[ \"\$(systemctl --root='$mount_point' is-enabled babelpod.service)\" = enabled ]"
check "babelpod.service sets BABELPOD_DATA_DIR=/data" grep -q '^Environment=BABELPOD_DATA_DIR=/data$' "$mount_point/etc/systemd/system/babelpod.service"
check "avahi-daemon is enabled" bash -c "[ \"\$(systemctl --root='$mount_point' is-enabled avahi-daemon.service)\" = enabled ]"
check "NetworkManager is enabled" bash -c "[ \"\$(systemctl --root='$mount_point' is-enabled NetworkManager.service)\" = enabled ]"
for unit in apt-daily.timer apt-daily-upgrade.timer e2scrub_all.timer e2scrub_reap.service \
  man-db.timer ModemManager.service cloud-init-main.service cloud-final.service ssh.service; do
  check "$unit is masked" bash -c "[ \"\$(systemctl --root='$mount_point' is-enabled '$unit' 2>&1)\" = masked ]"
done
check "hostname is airspin" bash -c "[ \"\$(cat '$mount_point/etc/hostname')\" = airspin ]"
check "airspin-hostname.service is enabled" bash -c "[ \"\$(systemctl --root='$mount_point' is-enabled airspin-hostname.service)\" = enabled ]"
check "first-boot scripts are executable" test -x "$mount_point/usr/local/sbin/airspin-set-hostname" -a -x "$mount_point/usr/local/sbin/airspin-seed-config"
check "no SSH server installed" test ! -e "$mount_point/usr/sbin/sshd"
check "no gcc" bash -c "! ls '$mount_point'/usr/bin/gcc* '$mount_point'/usr/bin/*-gcc* 2>/dev/null | grep -q ."
check "no g++" bash -c "! ls '$mount_point'/usr/bin/g++* '$mount_point'/usr/bin/*-g++* 2>/dev/null | grep -q ."
check "no man-db" test ! -e "$mount_point/usr/bin/man"
check "/data exists" test -d "$mount_point/data"
check "/opt/babelpod and index.js are owned by root:root" bash -c "[ \"\$(stat -c %U:%G '$mount_point/opt/babelpod' '$mount_point/opt/babelpod/index.js' | sort -u)\" = root:root ]"
check "nothing under /opt/babelpod is owned by the babelpod user" bash -c "[ -z \"\$(find '$mount_point/opt/babelpod' -xdev -user babelpod -print -quit)\" ]"
check "nothing under /opt/babelpod is group- or world-writable" bash -c "[ -z \"\$(find '$mount_point/opt/babelpod' -xdev ! -type l -perm /022 -print -quit)\" ]"
check "babelpod.service sets NoNewPrivileges=yes" grep -q '^NoNewPrivileges=yes$' "$mount_point/etc/systemd/system/babelpod.service"
check "babelpod.service sets ProtectSystem=strict" grep -q '^ProtectSystem=strict$' "$mount_point/etc/systemd/system/babelpod.service"
check "babelpod.service sets ReadWritePaths=/data" grep -q '^ReadWritePaths=/data$' "$mount_point/etc/systemd/system/babelpod.service"
check "babelpod.service sets DeviceAllow=char-alsa" grep -q '^DeviceAllow=char-alsa ' "$mount_point/etc/systemd/system/babelpod.service"
check "babelpod.service sets SupplementaryGroups=audio" grep -q '^SupplementaryGroups=audio$' "$mount_point/etc/systemd/system/babelpod.service"
check "babelpod.service sets SystemCallErrorNumber=EPERM" grep -q '^SystemCallErrorNumber=EPERM$' "$mount_point/etc/systemd/system/babelpod.service"
check "babelpod.service sets an empty CapabilityBoundingSet" grep -q '^CapabilityBoundingSet=$' "$mount_point/etc/systemd/system/babelpod.service"
check "babelpod.service sets BABEL_REBOOT_COMMAND empty (reboot off)" grep -q '^Environment=BABEL_REBOOT_COMMAND=$' "$mount_point/etc/systemd/system/babelpod.service"
# The image is mounted read-only, so "can't write" is checked from modes and ownership: the
# directory and its files are root-owned with no group/world write, and the service user is neither root nor in root's group.
check "babelpod is not in the root group" bash -c "! chroot '$mount_point' id -nG babelpod | tr ' ' '\n' | grep -qx root"
check "the babelpod user can load the app and airtunes2" chroot "$mount_point" runuser -u babelpod -- /usr/local/bin/node -e "require('/opt/babelpod/node_modules/airtunes2')"
check "the babelpod user can read index.js" chroot "$mount_point" runuser -u babelpod -- test -r /opt/babelpod/index.js
check "babelpod user exists" grep -q '^babelpod:' "$mount_point/etc/passwd"
check "firmware version is recorded" test -s "$mount_point/etc/airspin-version"

# The first-boot hostname suffix must match the app's derivation (unit id = first
# 16 hex of sha256(lowercase serial); suffix = its last 4 characters).
reference_script="require('crypto').createHash('sha256').update(process.argv[1].toLowerCase()).digest('hex').slice(0, 16).slice(-4)"
# Serials go in through a bind mount over the image's /mnt (the root is read-only)
cpuinfo_directory=$scratch_directory/cpuinfo
mkdir "$cpuinfo_directory"
mount --bind "$cpuinfo_directory" "$mount_point/mnt"
# A private /dev with only /dev/null (the script redirects to it); the host's /dev is never mounted
mount -t tmpfs -o mode=755 tmpfs "$mount_point/dev"
mknod -m 666 "$mount_point/dev/null" c 1 3
cli=/opt/babelpod/lib/unitIdentity.js
check "lib/unitIdentity.js (with its CLI) is in the image" grep -q -- '--hostname-suffix' "$mount_point$cli"
for serial in 100000001234abcd 00000000DEADBEEF 10000000ABCDEF01 ffffffffffffffff; do
  printf 'Hardware\t: BCM2835\nSerial\t\t: %s\n' "$serial" > "$cpuinfo_directory/cpuinfo"
  from_shell=$(chroot "$mount_point" /usr/local/sbin/airspin-set-hostname --shell-suffix-for "$serial" 2>&1)
  from_reference=$(chroot "$mount_point" /usr/local/bin/node -p "$reference_script" "$serial" 2>&1)
  from_cli=$(chroot "$mount_point" /usr/local/bin/node "$cli" --hostname-suffix --cpuinfo /mnt/cpuinfo 2>&1)
  from_script=$(chroot "$mount_point" /usr/local/sbin/airspin-set-hostname --suffix-from-cpuinfo /mnt/cpuinfo 2>&1)
  check "shell suffix for $serial matches the reference derivation ($from_shell)" test "$from_shell" = "$from_reference"
  check "unitIdentity CLI for $serial matches the reference ($from_cli)" test "$from_cli" = "$from_reference"
  check "airspin-set-hostname (through the CLI) for $serial matches the CLI ($from_script)" test "$from_script" = "$from_cli"
done
printf 'Serial\t\t: 0000000000000000\n' > "$cpuinfo_directory/cpuinfo"
chroot "$mount_point" /usr/local/bin/node "$cli" --hostname-suffix --cpuinfo /mnt/cpuinfo >/dev/null 2>&1
check "the CLI exits 1 on an all-zero serial" test "$?" -eq 1
check "airspin-set-hostname leaves the hostname alone on an all-zero serial" bash -c "! chroot '$mount_point' /usr/local/sbin/airspin-set-hostname --suffix-from-cpuinfo /mnt/cpuinfo"
umount "$mount_point/dev" || exit 1
umount "$mount_point/mnt" || exit 1
check "an all-zero serial is rejected" bash -c "! chroot '$mount_point' /usr/local/sbin/airspin-set-hostname --shell-suffix-for 0000000000000000"
check "a short serial is rejected" bash -c "! chroot '$mount_point' /usr/local/sbin/airspin-set-hostname --shell-suffix-for 1234"
check "seed-config runs as the service user" bash -c "grep -q '^ExecStartPre=/usr/local/sbin/airspin-seed-config' '$mount_point/etc/systemd/system/babelpod.service'"

# Wi-Fi regulatory country: US in the modprobe option and on the kernel command line
check "cfg80211 regulatory domain is US" grep -q 'ieee80211_regdom=US' "$mount_point/etc/modprobe.d/cfg80211_regdomain.conf"
check "kernel command line sets cfg80211.ieee80211_regdom=US" grep -q 'cfg80211.ieee80211_regdom=US' "$boot_mount_point/cmdline.txt"
check "no saved rfkill block" bash -c "! grep -rqs '^1' '$mount_point/var/lib/systemd/rfkill'"

# Nobody can log in on the console or the default account
check "pi account password is locked" bash -c "awk -F: '\$1==\"pi\" {print \$2}' '$mount_point/etc/shadow' | grep -q '^[!*]'"
check "pi account has no login shell" grep -q '^pi:.*:/usr/sbin/nologin$' "$mount_point/etc/passwd"
check "pi is not in sudo" bash -c "! grep -q '^sudo:.*[:,]pi\(,\|\$\)' '$mount_point/etc/group'"
check "no console autologin configured" bash -c "! grep -rqsi autologin '$mount_point/etc/systemd' '$mount_point/etc/default' '$mount_point/usr/lib/systemd/system'"
check "serial-getty@ is masked" bash -c "[ \"\$(readlink '$mount_point/etc/systemd/system/serial-getty@.service')\" = /dev/null ]"
check "kernel command line has no serial console" bash -c "! grep -Eq 'console=(serial|ttyAMA|ttyS)' '$boot_mount_point/cmdline.txt'"

if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "All checks passed"
