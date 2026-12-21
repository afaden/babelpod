# AirSpin firmware image

> **No image goes to any user before the QEMU boot test passes.**
>
> **Status: never booted, not for end users.** CI only builds the image and checks it by loop-mounting the root filesystem (files, units, users, kernel command line). Nobody has booted it on a Pi Zero 2 W or under QEMU yet, so it may not start, join Wi-Fi or play audio. Don't flash it for anything but development.

Builds a flashable Raspberry Pi Zero 2 W image that runs BabelPod. The design is in `docs/firmware-image.md` (on the `docs/claude_local_firmware-image` branch). This is the first slice: a bootable system with BabelPod installed. A/B updates, provisioning and the rest come later.

## Builder

[`rpi-image-gen`](https://github.com/raspberrypi/rpi-image-gen), pinned to a commit in `build.sh`. It runs as a regular user and builds the root filesystem with mmdebstrap, so the build executes the image's arm64 binaries natively. Use an arm64 host (the CI workflow uses `ubuntu-24.04-arm`).

## Build locally

On a Debian trixie or Ubuntu 24.04 arm64 machine with sudo and about 15 GB free:

```bash
image/build.sh 0.1.0        # writes image/work/airspin-0.1.0.img.xz
sudo image/smoke-test.sh image/work/airspin-0.1.0.img.xz
```

`build.sh` installs rpi-image-gen's host dependencies (`install_deps.sh`, needs sudo) unless `AIRSPIN_SKIP_DEPENDENCIES` is set. Flash the result with Raspberry Pi Imager ("Use custom"), or `xz -dc airspin-0.1.0.img.xz | sudo dd of=/dev/sdX bs=4M`.

## Layout

| Path | Purpose |
|---|---|
| `config/airspin.yaml` | Device (`rpizero2w`), partition sizes, hostname `airspin` |
| `layer/airspin.yaml` | Packages, node/version pins, units to mask |
| `layer/airspin.d/customize.overlay/` | Files copied into the image (the `babelpod.service` unit) |
| `layer/airspin.d/scripts/install-babelpod` | Installs Node and BabelPod, then removes the build tools |
| `build.sh`, `smoke-test.sh` | Build driver and the loop-mount checks CI runs |

## What's in the image

- Debian 13 (trixie) arm64 with the Raspberry Pi kernel and firmware, from the Raspberry Pi archive.
- NetworkManager (with wpa_supplicant), avahi, ALSA utilities, systemd-timesyncd.
- Node 24 from the official tarball in `/usr/local`, pinned in `layer/airspin.yaml` and checked against its SHA-256. npm is removed after the build.
- BabelPod in `/opt/babelpod`, installed with `npm ci --omit=dev` at build time. `babelpod.service` runs it as the `babelpod` user, enabled, with `BABELPOD_DATA_DIR=/data`. `/opt/babelpod` is `root:root` and not writable by the service user; the unit is sandboxed (see below).
- Hostname `airspin` in the image. On first boot `airspin-hostname.service` (before NetworkManager and avahi) renames the unit to `airspin-XXXX` and does nothing once the hostname already has that form. XXXX is the app's own derivation (`lib/unitIdentity.js`: unit id = first 16 hex of `sha256(lowercase Pi serial)`, XXXX = its last 4): once PR 43 is merged the script uses its CLI (`node /opt/babelpod/lib/unitIdentity.js --hostname-suffix`; exit 1 means no usable serial, so the hostname is left alone), and until then the shell fallback with the same derivation (sha256 of the lowercase serial, hex characters 13–16). The CLI is on PR 43's branch but not merged, so today every unit uses the fallback. The serial must be 16 hex digits and not all zeros. The smoke test checks the shell derivation against an independent reference and, once `lib/unitIdentity.js` is present, against `deriveUnitId`. `/etc/hostname` will need to live on `/data` when the root goes read-only.
- `airspin-seed-config` (run as the `babelpod` user before BabelPod starts) writes `/data/babelpod.config.json` with `"autoOffIdleEnabled": true` only if no config exists there. BabelPod does not read `/data` yet (see below), so this takes effect once it does.
- No SSH server. The `pi` account that rpi-image-gen always creates is locked (no password, no sudo, shell `/usr/sbin/nologin`). No console autologin is configured, the serial console is removed from the kernel command line, and `serial-getty@` is masked. The smoke test asserts each.
- Wi-Fi regulatory country `US` (`ieee80211.regdom` in `config/airspin.yaml`, written by rpi-image-gen to `/etc/modprobe.d/cfg80211_regdomain.conf`, and `cfg80211.ieee80211_regdom=US` on the kernel command line). Without a country the kernel uses the restrictive world domain, which would break the setup network. The image saves no rfkill state, so Wi-Fi is not blocked. Units sold elsewhere will need a country decision.
- `make` stays installed (something in the base depends on it); gcc and g++ are gone.
- Masked: apt-daily and apt-daily-upgrade timers, man-db, e2scrub, ModemManager, cloud-init units. No man pages, no compilers (they are installed for the build and autoremoved).

## Service sandbox

The image's `babelpod.service` sets `NoNewPrivileges`, an empty capability set, `ProtectSystem=strict` with only `/data` writable, private `/tmp`, no `/home`, protected kernel tunables/modules/logs/cgroups/clock, ALSA-only device access (`DevicePolicy=closed`, `DeviceAllow=char-alsa rw`), `AF_INET AF_INET6 AF_UNIX AF_NETLINK` sockets, no namespaces, and `@system-service` system calls. CI scores it with `systemd-analyze security --offline` and fails above 4.0.

Left off on purpose: `MemoryDenyWriteExecute` (V8's JIT needs writable+executable memory), `RestrictRealtime` (the unit uses realtime I/O scheduling), `PrivateDevices` and `ProcSubset=pid` (ALSA devices and `/proc/asound`). **Not verified on a real boot with audio.** The repository's top-level `babelpod.service` (the home Pi) is unchanged.

**Host reboot:** the app's default reboot command is `sudo -n systemctl reboot`, which cannot work here (no sudo rule for `babelpod`, and `NoNewPrivileges` rules sudo out). The image unit sets `BABEL_REBOOT_COMMAND=` (empty), so the server leaves `canRebootHost` out of `state` and ignores `rebootHost` (see `API.md`). A working reboot through a polkit rule is a later item.

## Known gaps in this slice

- **Native addon:** the airtunes2 release tarball only has a prebuilt addon for Node 20, so the image build compiles it with `node-gyp` (that is why `g++`, `make` and `python3` are installed temporarily). Node 24's headers need C++20 while the fork's `binding.gyp` pins C++17, so the install script patches it in the installed copy. npm 11 also gates dependency install scripts and cannot approve a tarball-URL package, so the script runs airtunes2's install script explicitly. Both go away once the fork ships a Node 24 release (F2 item 2).
- **Lockfile:** dependencies are installed with `npm ci --omit=dev` from `package-lock.json`, which records an `integrity` hash for the airtunes2 tarball.
- Bluetooth is not installed (the design removes Bluetooth input), so `bluetoothctl` is absent and BabelPod logs that Bluetooth support is unavailable.

## Deferred to later changes

- `/data` as its own partition, `rootA`/`rootB` A/B layout and `tryboot`, read-only root with tmpfs overlays, journal in `/data`.
- First-boot Wi-Fi setup network, captive portal and provisioning API.
- Client tokens and `authMode: required`.
- Diagnostics bundle, ADC device-tree overlay, status LED and button GPIO config, removing `vc4-kms-v3d` / CMA reservation (check `config.txt` in the built image).
- Signed update bundles (RAUC) and release signing.
- QEMU boot test and the on-hardware timing rig.
- Publishing the image on a release. The release step was removed on purpose: until it is decided, the image is a workflow artifact only (7 days). It returns later as an unsigned draft release for offline signing, with the AGPL source offer.
