# AirSpin Firmware Image, Provisioning and Updates

Status: **approved by the product owner on Dec 21 2026; not implemented** (implementation is milestone F2, order at the end).

AirSpin is BabelPod on a Raspberry Pi Zero 2 W (512 MB RAM, one 2.4 GHz Wi-Fi radio) with an analog ADC, set up and controlled by the AirSpin iOS app. This doc covers the image, first-boot Wi-Fi setup, factory reset, updates and diagnostics.

## Where we start (measured on PattyPi, Dec 21 2026)

PattyPi is a hand-built Debian 13 (trixie) Raspberry Pi OS install, kernel 6.12, Node 20.19.5.

| | Measured |
|---|---|
| Boot to `Startup finished` | 51 s (6.4 s kernel + 44.5 s userspace) |
| BabelPod service ready | about 47 s after power-on, 16 s of it inside the service, mostly waiting for an IPv4 address |
| Slow units at boot | `cloud-init-main` 8.7 s, `apt-daily` 7.9 s, `NetworkManager` 6.5 s, `apt-daily-upgrade` 3.9 s, `cloud-final` 3.4 s, `e2scrub_reap` 3 s, `man-db` 2.7 s, `ModemManager` 2.2 s |
| RAM visible to Linux | 415 MB. `config.txt` has `dtoverlay=vc4-kms-v3d,cma-128`, reserving 128 MB of contiguous memory for a display the box doesn't have |
| BabelPod memory | 150 MB high-water mark since boot, about 100 MB steady over 24 days, about 137 MB with 8 receivers streaming (see `docs/baselines.md`) |
| Free memory | 172–193 MB over 24 days, plus zram swap |
| Disk | One 6.8 GB ext4 root, 88% used, plus a 512 MB FAT boot partition |

Time from power-on to first audio and end-to-end latency aren't measured yet (F1 item 8).

**Node 20 reached end of life in April 2026.** The image ships Node 24 (Node 22 ends in April 2027, before the boxes ship), and CI moves to 24. The airtunes2 release tarball carries its native addon prebuilt for Node 20 only, so the fork's `pack-release` is rebuilt for Node 24 as part of the image work.

## Budgets

| | Target | Notes |
|---|---|---|
| Status LED shows "starting" | ≤ 5 s after power-on | Set by the Pi firmware before Linux starts: a `gpio=<pin>=op,dh` line in `config.txt` turns the LED on during the firmware stage. A `gpio-leds` device-tree node then takes it over and blinks it until BabelPod takes control. The kernel alone takes 6.4 s, so this can't wait for userspace. |
| Power-on to BabelPod ready | ≤ 30 s (47 s today) | Drop cloud-init, ModemManager, apt timers, man-db and e2scrub. A read-only root needs no fsck or journal flush. "Ready" means the server is listening and advertised over mDNS. |
| Power-on to audio, known Wi-Fi | ≤ 25 s after Wi-Fi joins, ≤ 35 s from power-on | Autoconnect starts the first session once the input has signal |
| Power-on to setup network visible, first boot | ≤ 30 s | |
| OS and services, excluding BabelPod | ≤ 110 MB | |
| BabelPod, 8 receivers, peak | ≤ 160 MB | |
| Free memory at peak | ≥ 100 MB | Remove `vc4-kms-v3d` (no display), so its 128 MB pool goes back to Linux |
| Root image | ≤ 600 MB | Compressed update bundle ≤ 250 MB |

## Image build

- **Builder:** try Raspberry Pi's newer, declarative `rpi-image-gen` first, timeboxed to one day, and fall back to `pi-gen` (Raspberry Pi's Debian-based image builder) if it isn't working by then.
- **Runs in GitHub Actions** on an arm64 runner (no emulation), on tags. Output: a flashable `.img.xz` for manufacturing and an unsigned update bundle, attached to a draft GitHub release with their source, as the AGPL requires. The bundle is signed offline before the release is published (see [Updates](#updates)).
- **Contents:** Raspberry Pi OS Lite (trixie, arm64), NetworkManager, avahi, ALSA utilities, Node 24, BabelPod and its production dependencies installed at build time (`npm install --omit=dev`, prebuilt addon), and the systemd unit. No compilers, no man pages, no cloud-init.
- **Image settings:** the image ships with hostname `airspin`. A oneshot unit at first boot, ordered before NetworkManager and avahi, renames it to `airspin-xxxx`, so every box has a unique, stable mDNS name. It does nothing if the name is already set.
  - **Unit id:** the first 16 hex characters of SHA-256 of the lowercase Pi serial from `/proc/cpuinfo`. The raw serial isn't used, because the id is broadcast on the LAN. BabelPod stores the id in `/data` once computed.
  - **Names:** `xxxx` is the last 4 hex characters of the unit id, lowercase in the hostname. The default display name is `AirSpin-XXXX`, the same 4 characters in uppercase. BabelPod treats `airspin`, `raspberrypi`, `localhost` and an empty hostname as stock.
  - **One derivation:** the first-boot unit and `lib/unitIdentity.js` must derive the id the same way.
  - **Not a secret:** the unit id is an identifier, not a credential. Pi serials are guessable, and the id is broadcast on the LAN. Nothing may use it to authenticate or to derive a key or password.
- **Other settings:** SSH off by default (diagnostics instead). `authMode: required` (see `docs/auth-design.md`). Device-tree overlay for the ADC.

### Measuring boot in CI

- **Every image build** boots the image under QEMU and checks that BabelPod starts and the right units are enabled and disabled. QEMU doesn't model the Zero 2 W's timing, so it can't check the budgets above.
- **The timing budgets** need real hardware: a self-hosted GitHub Actions runner wired to a Zero 2 W with a USB power switch and a USB serial console. It flashes the image, cuts and restores power, and checks two things. First, the time to the LED GPIO going high, read by a second Pi or a GPIO-to-USB adapter. Second, the time to BabelPod's `listening` log line on the serial console. It fails the build if either budget is missed. Until that rig exists, the boot times are measured by hand on each release candidate and recorded in `docs/baselines.md`.

## Disk layout

| Partition | Size | Contents |
|---|---|---|
| `boot` (FAT) | 256 MB | Firmware, kernels, `config.txt`, `autoboot.txt` |
| `rootA` (read-only, squashfs or ext4) | 1 GB | The system |
| `rootB` | 1 GB | The other system, for A/B updates |
| `data` (ext4, `/data`) | rest of the card | `BABELPOD_DATA_DIR`: config, `.matter-storage`, paired clients, NetworkManager connections, a size-capped journal |

- Root is mounted read-only, with tmpfs over `/tmp` and `/var/tmp`. Anything that must survive a reboot lives in `/data`.
- NetworkManager stores its connections in `/data/NetworkManager/system-connections`.
- Journal: `Storage=persistent` under `/data/journal`, `SystemMaxUse=64M`, so diagnostics can see the previous boot.
- `/data` is ext4 with `data=journal` for config safety, alongside BabelPod's atomic writes (F1 item 2).

## First-boot Wi-Fi setup

With no saved Wi-Fi network, or after factory reset, the box runs a setup network.

1. **Setup network.** NetworkManager hotspot (shared mode, which runs its own DHCP and DNS) with SSID `AirSpin-XXXX`, XXXX matching the display name. WPA2, with a per-unit password.
   - **Manufacturing:** the factory test jig generates the password (random, at least 12 characters from an alphabet without look-alike characters), writes it to the unit's `/data`, and prints it on the label next to a Wi-Fi QR code (`WIFI:T:WPA;S:AirSpin-XXXX;P:<password>;;`), so the app or the phone's camera can join without typing.
   - The password and the "provisioned before" marker (see `docs/auth-design.md`) live in a separate file under `/data` that factory reset keeps, so the label stays valid.
2. **Captive portal.** DNS answers every name with the box's address, `10.42.0.1`. The portal page explains that setup happens in the AirSpin app and offers a plain web form as a fallback. Apple's captive-network check (`captive.apple.com`) gets the portal page.
   - BabelPod's Host check (`docs/auth-design.md`) normally refuses names like `captive.apple.com`, so it's off while the box is in setup mode and back on once the box joins the home network.
3. **The iOS app** joins the setup network itself (`NEHotspotConfiguration`, join once), then calls the provisioning API.
4. **Provisioning API**, plain HTTP on port 80, only while in setup mode:

   | Request | Response |
   |---|---|
   | `GET /api/provision/info` | `{ unitId, name, firmwareVersion, authMode }` |
   | `GET /api/provision/networks` | Networks seen, strongest first: `[{ ssid, signal, security }]`. The single radio can't scan well while it's the access point, so the box scans just before starting the setup network and caches the result; `?rescan=1` drops the setup network for about 5 s to scan again. |
   | `POST /api/provision/wifi` `{ ssid, password, name? }` | `202 { clientToken }`: the first pairing token (`docs/auth-design.md`). The box then stops the setup network and joins. |
   | `GET /api/provision/status` | `{ state: "setup" \| "joining" \| "failed", error? }`, read after a failure |

5. **Joining.** The box tries the network for up to 60 s. On success it advertises `_babelpod._tcp` with `id=<unitId>` in its TXT record, and the app finds it by that id on the home network. On failure it brings the setup network back, and `status` says why (`wrong-password`, `not-found`, `no-address`).
6. **Saved network lost later** (router replaced): the box keeps retrying, and brings the setup network up only after 5 minutes without any saved network, so a router reboot doesn't trigger it.

BLE provisioning is a later stretch goal.

## Button and LED

One momentary button and one status LED on the board.

**GPIO needs:** two free GPIO pins, avoiding the ones the ADC uses (I2S: GPIO 18–21; I²C for codec configuration, if the ADC has it: GPIO 2–3).
- Button: an input with the internal pull-up enabled, pressed pulls it to ground, debounced in software (50 ms).
- LED: an output driving the LED through a resistor (about 3 mA). Steady and blinking patterns only, so no PWM is needed.

| Action | Effect |
|---|---|
| Short press | Opens the 2-minute pairing window (`docs/auth-design.md`) |
| Hold 5–10 s, in setup mode only | Asks to enable developer mode, which the owner then confirms in the local web UI (see [Updates](#updates)). Releasing before 10 s keeps it from becoming a factory reset. |
| Hold 10 s | Factory reset: the LED flashes fast, then the box wipes everything in `/data` (settings, plug pairing, paired clients, Wi-Fi, logs) except the kept file (setup-network password, "provisioned before" marker, anti-rollback minimum), turns developer mode off, reboots and comes up in setup mode. The system partitions aren't touched. |

LED: on from the firmware stage then a steady blink means starting, slow blink means setup mode, solid means connected, double blink means the pairing window is open, fast blink means factory reset or an update in progress.

## Updates

- **A/B with automatic rollback.** Updates write the inactive root partition. The Pi firmware's `tryboot` (via `autoboot.txt`) boots the new one once. If BabelPod doesn't report healthy within 3 minutes of boot (service up, Wi-Fi joined), the next reboot falls back to the old one. Once healthy, the new partition becomes the default.
- **Tool:** RAUC. It supports signed bundles, A/B slots, custom bootloader hooks for `tryboot`, and adaptive updates that download only changed blocks over HTTP. Mender and SWUpdate also work but are heavier, or need a server.
- **Signing:** the release signing key is kept offline only, never in GitHub Actions secrets. CI builds the unsigned bundle and attaches it to a draft release. Ben signs it by hand on an offline machine and uploads the signed bundle, which publishes the release. The box verifies every bundle against a certificate in the read-only root and rejects anything unsigned or signed by another key (except in developer mode, below).
- **Key rotation:** a new certificate ships inside an update signed with the old key. For that one release the box accepts both; the release after it is signed with the new key only.
- **Anti-rollback:** each signed bundle carries the minimum version it may be installed over, in a custom field of its RAUC manifest, covered by the signature. RAUC has no built-in minimum-version check, so a custom install hook enforces it: the box refuses any bundle older than its recorded minimum, and raises the minimum when a release sets a higher one.
  - A forged or stale `latest.json` can't push an old, vulnerable release onto a box, because the check doesn't trust the manifest.
  - The recorded minimum lives outside `/data`, in the same kept file as the setup-network password, so factory reset can't be used to roll a box back.
- **Size on a Zero 2 W:** a full bundle of ≤ 250 MB downloads in a few minutes on 2.4 GHz Wi-Fi. Writing 1 GB to the SD card takes about 2–4 minutes. Adaptive updates cut both for small releases. Installation runs at low I/O priority, and audio keeps playing; the switch happens at the next reboot the user chooses, or overnight with nothing playing.
- **Where updates come from:** GitHub release assets, with a small signed manifest (`latest.json`: version, bundle URL, sha256) used only to find updates; the minimum version that matters is the one inside the signed bundle.
- **Automatic overnight updates are on by default,** with an opt-out in settings. They never install while audio is playing or has played in the last 30 minutes. The reason: if Apple breaks the AirPlay sender again, the fleet has to recover without every owner opening the app. The app also shows when an update exists and can start it at once.
- **Developer mode (owner-installed firmware):** an owner can run their own firmware, as AGPL-3.0 section 6 requires for a consumer device and as the open-firmware decision intends.
  - **Turning it on:** with the box in setup mode, the owner holds the button for 5 s, then confirms in the local web UI. Both steps need physical access.
  - **Effect:** the box then accepts bundles signed with a key the owner uploads, or unsigned local bundles. Automatic updates from us turn off.
  - **Visible:** the mode shows in the web UI and in `state` (e.g. `developerMode: true`), so the app can say the box is running owner firmware.
  - **Turning it off:** factory reset clears developer mode and the owner's key, and restores our certificate as the only trusted one. The anti-rollback minimum still applies to our bundles afterwards.
  - **Docs:** the README will describe the steps once the image exists.
- **Data:** `/data` is shared by both slots, so any config format change has to work in both directions for one release, or rollback breaks settings.

## Diagnostics bundle (opt-in)

- The user starts it in the app (settings → Send diagnostics). The box builds a `.tar.gz` and returns it to the app, which shares it through the iOS share sheet. Nothing is uploaded automatically.
- Contents: journal from this boot and the previous one, BabelPod `[memory]` samples, `systemd-analyze` output, firmware and package versions, the receiver list, and config with secrets removed (plug pairing code, client tokens, Wi-Fi passwords).
- Needs a client token, so only paired clients can get it.

## Decisions (Dec 21 2026)

1. Builder: `rpi-image-gen`, timeboxed to a day, then `pi-gen`.
2. Node 24, with the airtunes2 addon rebuilt for it; CI moves to 24.
3. Setup network: WPA2 with a printed per-unit password and Wi-Fi QR code, generated by the factory test jig.
4. Automatic overnight updates on by default, with an opt-out, never while audio is playing or played in the last 30 minutes.
5. SD card: 16 GB, industrial grade.
6. Bluetooth input is not part of the product: BlueZ and the `bluetoothctl` dependency are removed.

## F2 implementation order

1. Origin and Host checks (`docs/auth-design.md`)
2. Node 24 and the airtunes2 addon rebuild
3. Image build in CI
4. SoftAP provisioning
5. Client tokens
6. A/B updates
7. Diagnostics bundle
