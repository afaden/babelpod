#!/bin/bash
# Boots a built AirSpin image under QEMU and runs image/boot-test/guest inside it.
# Needs root, an arm64 or x86-64 host with qemu-system-aarch64 and qemu-img.
#
# Usage: sudo image/boot-test/run.sh <airspin.img | airspin.img.xz> <output directory>
#
# The image is copied first; the copy gets the test files (and nothing else) added to
# its root filesystem. QEMU's raspi3b machine has the same BCM2710 SoC as the
# Pi Zero 2 W, so the image's own Pi kernel and device tree boot from an emulated SD card.
set -euo pipefail

image_path=${1:?usage: run.sh <image or image.xz> <output directory>}
output_directory=$(mkdir -p "${2:?output directory required}" && cd "$2" && pwd)
boot_test_directory=$(cd "$(dirname "$0")" && pwd)
timeout_seconds=${BOOT_TEST_TIMEOUT_SECONDS:-1800}
scratch_directory=$(mktemp -d)
loop_device=
trap 'mountpoint -q "$scratch_directory/root" && umount "$scratch_directory/root"; mountpoint -q "$scratch_directory/boot" && umount "$scratch_directory/boot"; [ -z "$loop_device" ] || losetup --detach "$loop_device"; rm -rf --one-file-system "$scratch_directory"' EXIT

echo "host: $(uname -m), $(nproc) CPUs, $(qemu-system-aarch64 --version | head -n 1)"
echo "/dev/kvm: $(ls -l /dev/kvm 2>&1 || true) (not used: no KVM machine emulates a Pi)"

case $image_path in
  *.xz) xz --decompress --stdout "$image_path" > "$scratch_directory/disk.img" ;;
  *) cp "$image_path" "$scratch_directory/disk.img" ;;
esac

# Prepare the copy: take the kernel, device tree and command line the Pi firmware would use, add the test files
mkdir "$scratch_directory/root" "$scratch_directory/boot"
loop_device=$(losetup --partscan --find --show "$scratch_directory/disk.img")
mount "${loop_device}p2" "$scratch_directory/root"
mount -o ro "${loop_device}p1" "$scratch_directory/boot"
echo "boot partition:"; ls -l "$scratch_directory/boot"
echo "config.txt:"; grep -v '^#' "$scratch_directory/boot/config.txt" | grep . || true
echo "cmdline.txt: $(cat "$scratch_directory/boot/cmdline.txt")"
echo "kernel modules: $(ls "$scratch_directory/root/lib/modules")"
df -h "$scratch_directory/root" | tail -n 1

kernel=$(find "$scratch_directory/boot" -maxdepth 1 -name 'kernel8.img' | head -n 1)
device_tree=${BOOT_TEST_DEVICE_TREE:-bcm2710-rpi-zero-2-w.dtb}
device_tree=$(find "$scratch_directory/boot" -name "$device_tree" | head -n 1)
[ -n "$kernel" ] && [ -n "$device_tree" ] || { echo "no kernel8.img or device tree on the boot partition" >&2; exit 1; }
cp "$kernel" "$scratch_directory/kernel8.img"
cp "$device_tree" "$scratch_directory/device-tree.dtb"
# Root device as the emulated SD card names it; the console goes to the emulated PL011 UART (ttyAMA1 in the Pi device tree; ttyAMA0 is Bluetooth)
kernel_command_line="$(sed -E 's#root=[^ ]+#root=/dev/mmcblk0p2#' "$scratch_directory/boot/cmdline.txt" | tr -d '\n') console=ttyAMA1,115200 rootwait loglevel=3"

install -d "$scratch_directory/root/usr/local/lib/airspin-boot-test"
install -m 0755 "$boot_test_directory/guest/airspin-boot-test" "$boot_test_directory/guest/api-check.js" "$boot_test_directory/guest/probe.js" "$scratch_directory/root/usr/local/lib/airspin-boot-test/"
install -m 0644 "$boot_test_directory/guest/airspin-boot-test.service" "$scratch_directory/root/etc/systemd/system/"
# The Pi firmware tells the image which device it booted from (RPI_ONBOOTDEV), and the image's
# udev rules turn that into /dev/disk/by-slot/{boot,system}, which fstab uses. QEMU has no firmware, so say it here.
echo 'SUBSYSTEM=="block", KERNEL=="mmcblk0p[12]", ENV{RPI_ONBOOTDEV}="1"' > "$scratch_directory/root/etc/udev/rules.d/98-boot-test-onbootdev.rules"
ln -s ../airspin-boot-test.service "$scratch_directory/root/etc/systemd/system/multi-user.target.wants/airspin-boot-test.service"
umount "$scratch_directory/root"; umount "$scratch_directory/boot"
losetup --detach "$loop_device"; loop_device=

# QEMU wants an SD card whose size is a power of two
size=$(stat -c %s "$scratch_directory/disk.img"); power=1
while [ "$power" -lt "$size" ]; do power=$((power * 2)); done
truncate -s "$power" "$scratch_directory/disk.img"

serial_log=$output_directory/serial.log
: > "$serial_log"
tail -n +1 -F "$serial_log" 2>/dev/null &
tail_pid=$!
echo "starting QEMU (limit ${timeout_seconds} s): $kernel_command_line"
qemu_status=0
timeout --foreground "$timeout_seconds" qemu-system-aarch64 \
  -M raspi3b -m 1G -smp 4 -display none -monitor none -no-reboot \
  -kernel "$scratch_directory/kernel8.img" -dtb "$scratch_directory/device-tree.dtb" \
  -append "$kernel_command_line" \
  -drive "file=$scratch_directory/disk.img,format=raw,if=sd" \
  -netdev user,id=network0 -device usb-net,netdev=network0 \
  -serial "file:$serial_log" || qemu_status=$?
sleep 1; kill "$tail_pid" 2>/dev/null || true
echo "QEMU exited with status $qemu_status (124 = hit the time limit)"

# Collect what the guest wrote, from the powered-off copy
loop_device=$(losetup --partscan --find --show "$scratch_directory/disk.img")
mount -o ro "${loop_device}p2" "$scratch_directory/root"
cp -r "$scratch_directory/root/var/tmp/airspin-boot-test/." "$output_directory/" 2>/dev/null || echo "the guest left no output files"
umount "$scratch_directory/root"; losetup --detach "$loop_device"; loop_device=
chmod -R a+rX "$output_directory"

# journald puts a "[ time] airspin-boot-test[pid]:" prefix on each console line; keep from BOOT-TEST on
tr -d '\r' < "$serial_log" | grep -a -o 'BOOT-TEST .*' > "$output_directory/results.txt" || true
echo; echo "=== Boot test results ==="; cat "$output_directory/results.txt"
if grep -q '^BOOT-TEST RESULT failures=0$' "$output_directory/results.txt" && ! grep -q '^BOOT-TEST FAIL' "$output_directory/results.txt"; then
  echo "Boot test passed"
else
  echo "Boot test FAILED (see serial.log and journal.txt in the artifact)"
  [ -s "$output_directory/results.txt" ] || tail -n 60 "$serial_log"
  exit 1
fi
