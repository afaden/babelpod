# Performance Baselines

Measured on PattyPi, the development Pi: Raspberry Pi Zero 2 W, Debian 13 (trixie), kernel 6.12, Node 20.19.5, BabelPod with airtunes2 `2.4.9-babelpod.5`, USB audio CODEC input. Update this file when a change could move these numbers.

## Idle (no audio streaming)

Dec 21 2026 at 03:15 EST, 24 days and 16 hours after the last boot (Nov 26 at 10:45), a 300 s sample.

| | Value |
|---|---|
| BabelPod CPU | 3.7% of one core |
| Whole system busy | 1.4% of all 4 cores |
| BabelPod memory (RSS) | 104 MB now, 150 MB high-water mark since boot |
| JS heap | 62 of 70 MB |
| Free memory | 187 MB of 415 MB, 41 MB in zram swap |
| SoC temperature | 41 °C, never throttled |

From Nov 26 to Dec 21, BabelPod's RSS went from about 140 MB in its first hour to about 100 MB, and free memory stayed between 172 and 193 MB. Memory didn't grow.

## Streaming, by speaker count

Silent test audio (±1 LSB noise through `snd-aloop`), which costs the same as music because ALAC packets are a fixed size. AirPlay 2 receivers, mostly HomePods.

| Receivers | BabelPod CPU | BabelPod RSS | Date | Notes |
|---|---|---|---|---|
| 6 | 20–35% of one core, 48% peak | ≤ 127 MB | Nov 24 2026 | No errors or drops in about 6 minutes, including two all-at-once reconnects |
| 8 | about 30% of one core | about 137 MB, flat | Nov 23 2026 | Connecting all 8 at once stalls about 1.8 s and skips about 1.3 s of audio, once |

Not yet measured: 1, 2 and 4 receivers.

## Boot

From `systemd-analyze` on Dec 21 2026 (boot of Nov 26):

| | Value |
|---|---|
| Kernel | 6.4 s |
| Userspace to `Startup finished` | 44.5 s |
| BabelPod service ready | about 47 s after power-on, 16 s of it inside the service, mostly waiting for an IPv4 address |
| Slowest units | `cloud-init-main` 8.7 s, `apt-daily` 7.9 s, `NetworkManager` 6.5 s |

After every restart, audio capture stalls for 2.5–3.5 s in the first minute, and up to about 6.6 s of audio is skipped.

## Not yet measured

- **Power-on to first audio:** needs a timed reboot of the test Pi.
- **End-to-end latency** (line in to sound out of a HomePod): needs a loopback measurement with a microphone or a second input.
