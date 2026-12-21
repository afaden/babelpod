# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Structure

BabelPod is an audio streaming system with two repositories:

- **This repo** (`benlachman/babelpod`) — Node.js server + web UI. The server (`index.js`) captures audio from a selected input and streams it to multiple outputs. The web UI (`index.html`) is served by Express. Both are plain JavaScript, no build step.
- **iOS/macOS app** (`nicemohawk/airspin`) at `/Users/ben/Development/BabelUI` — SwiftUI client that connects to the same server. Separate repo, separate release cycle, but must maintain API parity.

The server runs on a **Raspberry Pi Zero 2 W** (ARM64, 512MB RAM, Debian/Trixie). Audio capture and playback use ALSA tools (`arecord`, `aplay`) via spawned child processes. AirPlay streaming uses `node_airtunes2` — pinned to a release tarball of our fork (`benlachman/node_airtunes2` release `v2.4.9-babelpod.5`, branch `babelpod`, from `ciderapp`'s `v2.4.9`). The fork adds a `name` option to `add()` so the AirPlay receiver prompt shows the server's display name, and replaces `fast-srp-hap`'s pure-JS SRP with a native-BigInt client (`lib/hap_srp.js`) so AirPlay 2 pairing takes ~0.3 s per receiver on the Pi instead of ~2.5 s. It encodes each packet once and encrypts with Node's native cipher (0.65 ms per packet for 7 HomePods, of a 7.98 ms budget), skips audio that is too late instead of bursting the backlog, and drops a single receiver on a malformed response. To change the fork: merge to its `babelpod` branch with `version` bumped to `2.4.9-babelpod.N`, run `npm run pack-release` there (needs Docker), attach the tarball to a new `v2.4.9-babelpod.N` GitHub release, bump the URL here, and on the Pi pull and run `npm install --omit=dev`. The tarball carries the native addon prebuilt for linux-arm64 Node 20, so nothing is compiled on the Pi; other platforms and Node versions compile it with `node-gyp`. Never pin the fork as a git dependency: npm then clones it, installs everything twice, and takes 14-30 minutes on the Pi; BabelPod passes `config.displayName`. Receivers advertising AirPlay 2 transient pairing (`features` bit 48 — HomePods, Apple TVs) are streamed over node_airtunes2's AirPlay 2 path (`airplay2: true` + the mDNS TXT record); others use legacy RAOP. This is mandatory since HomePod software / tvOS 27, which silently drop RAOP audio (see `airplay2Enabled` in API.md). Device discovery uses `dnssd2` (mDNS) and `mdns-js`.

## Commands

- **Run server:** `node index.js`
- **Run tests:** `npm test` (Jest)
- **Run single test:** `npx jest --testPathPattern='unit' -t 'test name pattern'`
- **Watch tests:** `npm run test:watch`
- **Syntax check:** `node -c index.js`
- **Environment variables:** `BABEL_PORT=3000` (default), `DISABLE_PCM=1` (skip ALSA scanning), `BABELPOD_DATA_DIR=/path` (where `babelpod.config.json` and `.matter-storage` live; default: the app directory), `LOG_LEVEL=debug|info|warn|error` (default `info`; also sets the matter.js log level)

## Deployment

Target is a Raspberry Pi (currently Pi Zero 2 W at `pi@PattyPi.local`, passwordless sudo). Deploy via git:

```bash
ssh pi@PattyPi.local 'cd /home/pi/babelpod && git pull origin master && sudo systemctl restart babelpod'
```

Do not use `scp` to deploy files — always commit and pull through git so the Pi stays in sync.

Check logs: `ssh pi@PattyPi.local 'journalctl -u babelpod -f'`

## Architecture

The server lives in `index.js` (~1300 lines). Pure or hardware-free helpers live in `lib/` so they can be unit tested directly: `lib/devices.js` (PCM device parsing, AirPlay mDNS record parsing, output unification), `lib/turntable.js` (silence auto-off detection), `lib/plugController.js` (Matter smart plug control — matter.js is lazy-loaded inside `start()` so unconfigured servers never pay its memory cost). The web UI is a single file (`index.html`).

### Audio Pipeline

```
Input (arecord/void)
  → inputStream
    → duplicator (PassThrough)
      → airtunes (AirPlay devices)
      → aplay processes (local ALSA outputs)
      → fallbackSink (discard)
```

All audio is 2-channel, signed 16-bit LE, 44.1kHz. The duplicator is the central fan-out point — one input pipes in, multiple outputs pipe out.

### Socket.IO API (v1)

Documented in `API.md`. Key design points:

- **All payloads are wrapped objects** — no bare strings or numbers
- **Single `state` event on connection** replaces multiple initial emits
- **Session ownership** — one client controls at a time, others observe. Controlled by `takeover` event
- **Echo detection** — server broadcasts to ALL clients including sender. Clients must track `lastEmitted` values to avoid feedback loops
- **Event naming:** server-to-client uses nouns (`input`, `output`, `volume`, `session`), client-to-server uses `set`-prefixed verbs (`setInput`, `setOutput`, `setVolume`)
- **`serverError` not `error`** — `error` is a reserved Socket.IO event name

### Turntable Power (Matter smart plug)

The turntable's power outlet is a Matter smart plug commissioned onto BabelPod's own fabric (multi-admin — it stays paired with Apple Home). Commissioned in-app from a pairing code via the `setupTurntablePlug` event (runtime, no restart — `MatterPlugController.init()`/`commission()`/`connect()`), or the legacy file-based path (`turntablePlugEnabled`/`turntablePlugPairingCode` in `babelpod.config.json`). Credentials persist in `.matter-storage/`; the pairing code is never broadcast (stripped from `config`/`state` via `publicConfig()`). Single plug only. Every `turntablePower` broadcast comes from the plug (OnOff reports, plus `refreshState()` remote reads on connect, after each command, and every 5 minutes), never synthesized from commands. The remote reads are required: matter.js starts from its stored copy, which is stale after a power cut, and emits no event for values received in the initial sync, so without them auto-off can stay disarmed while the turntable runs. Silence auto-off (`autoOffEnabled`, threshold/noise floor in dBFS, duration in minutes) taps the same RMS pipeline as autoconnect and cuts the plug after sustained signal in the dead band between the noise floor and the threshold (a powered turntable with nothing playing); a line below the noise floor means the turntable is already off and the plug is left alone; it is a privileged automation path that bypasses the session-owner lock without changing ownership. See `API.md` § "Turntable Power & Silence Auto-Off".

### Device Discovery

- **AirPlay:** mDNS via `dnssd2`, browsing `_airplay._tcp`. Stereo pairs detected via `gpn` TXT record
- **Discovery watchdog** (`lib/discoveryWatchdog.js`): restarts the `dnssd2` browser whenever no AirPlay devices are known (checks every 60s, exponential backoff to 15 min while empty). Needed because on a cold boot the service can start before Wi-Fi associates, and discovery started without an address never recovers by itself. `babelpod.service` also waits up to 60s for an IPv4 address in `ExecStartPre` — `network-online.target` alone is reached before Wi-Fi is up on the Pi. Unit file changes need `sudo cp babelpod.service /etc/systemd/system/ && sudo systemctl daemon-reload` on the Pi, not just a `git pull`.
- **PCM:** Reads `/proc/asound/pcm` every 10 seconds
- **Self-advertisement:** Advertises as `_babelpod._tcp` for client discovery

### Process Management

`arecord` processes can fail with "Device or resource busy" — the server handles this with:
- SIGTERM with SIGKILL fallback for cleanup
- Orphaned process cleanup via `pkill` before starting new instances
- Exponential backoff retry (up to 5 attempts) on busy errors
- Auto-restart on unexpected exit (up to 3 attempts)

## Companion iOS/macOS App

The SwiftUI client lives at `/Users/ben/Development/BabelUI` (separate repo: `nicemohawk/airspin`). It consumes the same v1 API. Key files:
- `BabelPodClientView.swift` — ViewModel with Socket.IO client, Combine publishers for state sync
- `ContentView.swift` — NavigationStack with connection Menu
- `ServiceDiscoveryManager.swift` — Bonjour discovery via NWBrowser

## Workflow

- **Always use branches and PRs.** Do not commit directly to master/main. Squash merge and delete the branch after merging.
- **Prefer new commits over amending.** Amending pushed commits should be extremely rare. Only amend unpushed commits when the change is a correction to that commit, not new work. When in doubt, create a new commit.
- **Lint and build after every change.** Run `node -c index.js` after any server edit. Build the iOS app after any Swift edit.
- **Ask before making breaking API changes.** The API has multiple clients (web UI, iOS app). Discuss versioning strategy before changing event names, payload shapes, or removing events.
- **iOS and web UI must have feature parity.** Any feature added to one client must be added to the other.
- **Always include PR URLs.** When referencing pull requests, include the full URL so they're clickable.
- **Always use `--repo benlachman/babelpod` with `gh` commands.** The repo has an `upstream` remote pointing to `afaden/babelpod` (the original fork). Without `--repo`, `gh` may target the fork instead of this repo.

## Code Style

- **Readable names everywhere.** No abbreviations or non-well-known acronyms in variables, functions, methods, parameters, or files. Use `selectedOutputs` not `selOuts`, `deviceIdentifier` not `devId`. Well-known acronyms like `id`, `url`, `tcp` are fine.
- **Modern, idiomatic code.** JavaScript should use modern Node.js patterns (destructuring, async/await where appropriate, const/let). Swift should follow Apple conventions — use the sosumi MCP server (`searchAppleDocumentation`, `fetchAppleDocumentation`) to verify API usage and follow platform idioms.
- **Don't guess at fixes.** If the same approach hasn't worked after two attempts, do a web search before trying a third variation.

## Testing

- **Tests are required.** Write tests for new functionality wherever possible.
- **100% API test coverage is required.** Every Socket.IO event (both directions) must have corresponding test cases.
- Run `npm test` to verify before committing.

## Known Issues

See `BACKLOG.md` for tracked issues including an unresolved iOS first-interaction gesture delay.
