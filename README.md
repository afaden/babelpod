# BabelPod

BabelPod is a lightweight Node.js application that captures audio from a selected input device (like a USB mic or line-in) and sends it in real-time to multiple output devices, including:

- AirPlay speakers or receivers (via [node_airtunes2](https://github.com/ciderapp/node_airtunes2))
- Local aplay processes on a Raspberry Pi or similar

## Features

- Select input devices (`arecord`-recognized hardware).
- Stream to multiple outputs in parallel (local or AirPlay).
- Automatic discovery of AirPlay devices via mDNS with support for stereo paired HomePods.
- Optional PCM device scanning (can be disabled for better performance on systems that don't use ALSA devices).
- Enhanced mDNS service handling for dynamic IP address changes.
- Simple UI served by Express + Socket.IO.
- **Optional:** Turntable power control via a Matter/HomeKit smart plug, with automatic power-off after sustained silence (record left spinning in the runout groove). See `API.md` § "Turntable Power & Silence Auto-Off" for setup.

## Prerequisites

- Node.js (LTS version recommended)
- `arecord` and `aplay` installed (often in `alsa-utils` package on Linux).
- On macOS, `sox` or other tools might be needed for capturing audio, but this is primarily tested on Linux.
- **Optional:** For PCM device support, ensure your ALSA devices are properly configured. PCM scanning is enabled by default.

## Installation & Setup

### [Start here: Overarching instructions to set up and use BabelPod.](http://faden.me/2018/03/18/babelpod.html)

### Then…

1. **Clone** this repository.
2. **Install dependencies** in `babelpod` folder:

```bash
cd babelpod
npm install
```

   **Note for Raspberry Pi Zero/Zero 2 W**: If you're running on a low-memory device like the Raspberry Pi Zero or Zero 2 W, you may need to use a lower-memory npm install option:

   ```bash
   npm install --omit=dev --omit=peer --omit=optional --no-audit --no-fund --jobs=1 --fetch-retries=5 --fetch-retry-factor=2 --fetch-retry-mintimeout=10000 --fetch-timeout=600000
   ```

   If `npm install` fails with out-of-memory errors, check your swap space with `swapon --show` to determine if you're running out of swap space.

3. **node_airtunes2** must also be installed (the dependency is included in package.json).

### _Note: Potential Node-Gyp Issues_

airtunes2 includes a native addon prebuilt for linux-arm64 with Node 20 (such as 64-bit Raspberry Pi OS). Elsewhere it is compiled during `npm install`. If you have trouble building it, ensure:

- You have a proper C++ build environment (e.g., build-essential on Debian/Ubuntu or Xcode Command Line Tools on macOS).
- Node.js version is not too new to break older C++ code. If you get errors like “C++20 or later required,” you can consider installing an LTS version of Node (e.g., 18 or 20).

## Usage

### Environment Variables

BabelPod supports the following environment variables for configuration:

- **`DISABLE_PCM=1`**: Disable PCM device scanning. By default, PCM scanning is enabled. Set this to `1` if you don't use ALSA PCM input/output devices and want better performance.
- **`BABEL_PORT=3000`**: Set the HTTP server port (default: 3000).
- **`BABELPOD_DATA_DIR=/path`**: Directory holding `babelpod.config.json` and `.matter-storage` (default: the app directory). Created if missing.
- **`LOG_LEVEL=info`**: `debug`, `info`, `warn` or `error` (default: `info`). `warn` and `error` also quiet matter.js, but `debug` does not raise it.
- **`BABELPOD_DISABLE_MDNS_ADVERTISE=1`**: For tests and development. Skips only BabelPod's own `_babelpod._tcp` advertisement, so clients will not discover the server; AirPlay discovery still runs. Only the value `1` turns it on; any other value, or none, advertises as usual. The server logs one info line saying it is not advertising. The test helper (`tests/helpers/server.js`) sets it for every server it starts.
- **`MATTER_LOG_LEVEL=info`**: `debug`, `info`, `warn` or `error` for matter.js (the Matter smart plug library) alone. `debug` may log commissioning material (pairing codes, passcodes, discriminators), which BabelPod cannot redact, so use it only briefly and do not share the logs.

Example:
```bash
DISABLE_PCM=1 node index.js
```

### Starting the Server

1. Start:

`node index.js`

or if you have nodemon:

`nodemon index.js`

2. Open `http://<your-pi-ip>:3000` in a web browser (mobile or desktop).
3. Select an input device from the dropdown. If using a microphone or USB interface, choose the correct `plughw:{...}`.
4. Adjust volume and choose outputs. You can select multiple AirPlay or local outputs simultaneously.

### Verifying Audio

1. Manual **arecord** test

`arecord -D plughw:1,0 -c2 -f S16_LE -r44100 test.wav`

- Speak or play audio, then **Ctrl+C** to stop.

`aplay test.wav`

- You should hear your recording on local playback. This ensures your input device is working.

2. **BabelPod**

- Start the server: `node index.js`
- Go to the UI, pick the same input device used above, select your AirPlay or local device. You should hear real-time audio.

### Debugging

    •	Use console.log lines or the Node process logs to see activity.
    •	mDNS scanning logs can be checked if needed: watch for “update” events or data.txt.
    •	If audio is silent, confirm volumes, passcodes, or if your device demands a pin. Check if any firewall blocks UDP traffic.

### Error Handling & Reliability

BabelPod now includes comprehensive error handling to prevent crashes and provide better visibility:

- **UI Error Messages**: The web interface displays error and status messages so you can see what's happening without checking server logs.
- **Process Error Handling**: The server won't crash if `arecord` or `aplay` processes fail - errors are logged and reported to the UI.
- **Network Resilience**: AirPlay connection errors and mDNS issues are handled gracefully.
- **Graceful Shutdown**: Clean shutdown on Ctrl+C (SIGINT) or SIGTERM properly stops all audio processes.

### Running as a System Service

BabelPod can be configured to run automatically as a systemd service on boot. This is especially useful for permanent installations on Raspberry Pi.

#### Installing the Service

1. Copy the service file to the systemd directory:

```bash
sudo cp babelpod.service /etc/systemd/system/
```

2. Edit the service file to match your setup:

```bash
sudo nano /etc/systemd/system/babelpod.service
```

   Update the following fields (and others) as needed:
   - `User` and `Group`: Change from `pi` to your username
   - `WorkingDirectory`: Set to the full path of your babelpod installation
   - `ExecStart`: Update the path to your babelpod installation
   - `XDG_RUNTIME_DIR`: Update the UID (1000) to match your user's UID (run `id -u` to find it)

3. Reload systemd to recognize the new service:

```bash
sudo systemctl daemon-reload
```

4. Enable the service to start on boot:

```bash
sudo systemctl enable babelpod
```

5. Start the service:

```bash
sudo systemctl start babelpod
```

#### Useful Service Commands

- Check service status:
  ```bash
  sudo systemctl status babelpod
  ```

- View service logs:
  ```bash
  sudo journalctl -u babelpod # add -f to follow logs in real-time, which is useful for debugging
  ```
  

### API Documentation

See [API.md](API.md) for the complete Socket.IO API reference (v1). This documents all events, payload shapes, session ownership, and echo detection — everything needed to build a new client.

### Security

The server refuses requests whose `Host` header isn't an IP address, `localhost`, a `.local` name, the box's bare `<hostname>`, or listed in `allowedHosts`, which defeats DNS rebinding. It also refuses requests whose `Origin` header (sent by browsers, not by native apps) points at a different site, which stops web pages from other sites from controlling the server. If you reach the server by a custom DNS name, add it to `allowedHosts` in `babelpod.config.json` (or via `setConfig`), for example `"allowedHosts": ["music.example.home"]`. Denials show up in the log as `Denied request: …`.

Behind a reverse proxy, the proxy must pass the original `Host` header through (for nginx, `proxy_set_header Host $host;`), or the proxy's own name must be added to `allowedHosts`. The `Origin` check compares the browser's `Origin` to the `Host` the server sees, so a proxy that rewrites `Host` to something else makes every browser WebSocket connection fail.

Authentication (`authMode` in `babelpod.config.json`, default `"off"`) is described in [API.md § Authentication](API.md#authentication-v11). A paired session owner can turn it on from a client. If you're locked out of an existing install, either stop the service (`sudo systemctl stop babelpod`), set `"authMode": "off"` in `babelpod.config.json` (in `BABELPOD_DATA_DIR`, or the app directory) or delete `clients.json` from the same directory, then start it again (`sudo systemctl start babelpod`): stop it first, because the server keeps the client list in memory and writes it back to `clients.json` when it shuts down; or open the pairing window with `sudo systemctl kill --kill-whom=main -s USR2 babelpod` (`--kill-who=main` on systemd before 252; without the option the signal also stops audio capture and playback) and pair again within 2 minutes. While auth is off, any device on your network can pair and, if it is the session owner, turn auth on; that's an accepted risk, since you can always recover this way from a shell.

### Backlog & Roadmap

See [BACKLOG.md](BACKLOG.md) for planned features and improvements, and [IMPROVEMENT_PLAN.md](IMPROVEMENT_PLAN.md) for the prioritized codebase-health roadmap.

### Testing

See [TESTING.md](TESTING.md) for a comprehensive testing guide including manual test checklists and expected behavior documentation.

Run unit tests with:
```bash
npm test
```

### Streaming test (CI, no hardware)

`.github/workflows/streaming.yml` runs the real server against a real receiver, [shairport-sync](https://github.com/mikebrady/shairport-sync) 5.8.2 in a container with host networking (images pinned by digest), once per AirPlay generation. `tests/streaming/run.js` puts a stand-in `arecord` first on `PATH` that loops a stereo test tone, 1 kHz on the left and 1.5 kHz on the right, each at -12 dBFS peak (-15.01 dBFS RMS), so `index.js` has no test-only code path. It selects the receiver over Socket.IO, sets volume 100 straight away (while the session is still connecting), and captures the PCM the receiver decodes from shairport-sync's `pipe` backend. The sender identifiers the receiver logged (`User-Agent`, `DACP-ID`, `Active-Remote`, `X-Apple-Client-Name`, and for AirPlay 2 the `SETUP` `deviceID` and `sessionUUID`) are printed in the job output and uploaded (7 days) as `sender-identifiers.txt`.

- **AirPlay 1 (classic build, RAOP):** streams 60 s and asserts, for each channel on its own, so a swap, a mono sum or a dead channel fails:

  | Check | Threshold | Observed |
  |---|---|---|
  | RMS level vs -15.01 dBFS | within 1 dB | -15.01 dB on both channels |
  | Dominant frequency | within 15 Hz of 1000 / 1500 Hz | exact |
  | Tone purity: tone power over everything else, worst 1 s window after a 2 s settling period | at least 60 dB | 86 dB (16-bit quantization limit) |
  | Longest run of both channels near zero (below -54 dBFS) | at most 20 ms | 0.02 ms |
  | Audio from first sound to the end of the stream | at least 55 of 60 s | 58.9 s |

  The classic build only advertises `_raop._tcp`, which BabelPod does not browse, so the test publishes the `_airplay._tcp` record (without AirPlay 2 features) that a RAOP-only speaker would. Everything after discovery is the production RAOP path against a real RAOP receiver.
- **AirPlay 2 (AirPlay 2 build with `nqptp`):** asserts mDNS discovery, that BabelPod takes its AirPlay 2 path from the `features` bit 48, that HAP transient pairing completed (both pair-setup requests reached the receiver), that `SETUP` was sent after pairing, and that the receiver then refused it with exactly one `400`, after "Shairport Sync can not handle NTP streams". Any other failure point fails the job. **It does not verify audio.** node_airtunes2 sends `timingProtocol: NTP`, which HomePods accept, and shairport-sync only supports PTP for AirPlay 2. If audio ever does arrive the job fails with "AirPlay 2 audio now accepted: switch this job to full analysis".

The two BabelPod bugs this test found are fixed, and the job guards against both: [#58](https://github.com/benlachman/babelpod/issues/58) (a `setVolume` sent while an AirPlay session is still connecting was lost: the job sets volume 100 straight after selecting and checks the level) and [#59](https://github.com/benlachman/babelpod/issues/59) (a session started on a link-local address was never retried on the IPv4 address: the job selects the receiver as soon as it is discovered).

To run locally, start a receiver container as in the workflow (pipe backend writing to a FIFO), then run `node tests/streaming/run.js` with the variables listed at its top, adding `STREAMING_STOP_CONTAINER=1` to remove the container afterwards.

What the AirPlay 2 shairport-sync instance can and cannot stand in for versus a HomePod:

- It does exercise discovery, the AirPlay 2 code path selection, HAP transient pairing and the first RTSP request after pairing against an independent implementation.
- It does not exercise the audio leg of AirPlay 2: no realtime stream setup, no encryption or timing of audio packets.
- It does not enforce HomePod software / tvOS 27 dropping RAOP audio. The AirPlay 1 job passes because shairport-sync renders RAOP, which a current HomePod would not, so a green AirPlay 1 job says nothing about HomePods.
- Timing differs: shairport-sync wants PTP via `nqptp`, a HomePod accepts NTP, and a container on a CI VM has no real network clock to sync to. Clock sync, buffering depth and recovery from late packets are not tested.
- Pairing runs against shairport-sync's HAP implementation with no password or PIN, not Apple's.
- It is one receiver advertising shairport-sync's own mDNS record: no stereo pair (`gpn`), no multi-room group, no HomePod volume behaviour.

## Contributing

Please open issues or PRs for improvements or bugfixes.

## License

MIT License (See LICENSE.md)
