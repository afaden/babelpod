# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Structure

BabelPod is an audio streaming system with two repositories:

- **This repo** (`benlachman/babelpod`) — Node.js server + web UI. The server (`index.js`) captures audio from a selected input and streams it to multiple outputs. The web UI (`index.html`) is served by Express. Both are plain JavaScript, no build step.
- **iOS/macOS app** (`nicemohawk/airspin`) — SwiftUI client that connects to the same server. Separate repo, separate release cycle, but must maintain API parity.

The server runs on a **Raspberry Pi Zero 2 W** (ARM64, 512MB RAM, Debian/Trixie). Audio capture and playback use ALSA tools (`arecord`, `aplay`) via spawned child processes. AirPlay streaming uses `node_airtunes2` — pinned to a release tarball of our fork (`benlachman/node_airtunes2` release `v2.4.9-babelpod.5`, branch `babelpod`, from `ciderapp`'s `v2.4.9`). The fork adds a `name` option to `add()` so the AirPlay receiver prompt shows the server's display name, and replaces `fast-srp-hap`'s pure-JS SRP with a native-BigInt client (`lib/hap_srp.js`) so AirPlay 2 pairing takes ~0.3 s per receiver on the Pi instead of ~2.5 s. It encodes each packet once and encrypts with Node's native cipher (0.65 ms per packet for 7 HomePods, of a 7.98 ms budget), skips audio that is too late instead of bursting the backlog, and drops a single receiver on a malformed response. The fork is AGPL-3.0 (see `THIRD_PARTY_LICENSES.md`). It is pinned by release-tarball URL in `package.json` (currently `v2.4.9-babelpod.5`), with the same URL and an `integrity` hash in `package-lock.json`. Changing it means a fork PR and a fork release first: merge to the fork's `babelpod` branch with `version` bumped to `2.4.9-babelpod.N`, run `npm run pack-release` there (needs Docker), attach the tarball to a new `v2.4.9-babelpod.N` GitHub release, then bump the URL in `package.json` and regenerate the lockfile here in a separate PR. The tarball carries the native addon prebuilt for linux-arm64 Node 20, so nothing is compiled on the Pi; other platforms and Node versions compile it with `node-gyp`. Never pin the fork as a git dependency: npm then clones it, installs everything twice, and takes 14-30 minutes on the Pi; BabelPod passes `config.displayName`. Receivers advertising AirPlay 2 transient pairing (`features` bit 48 — HomePods, Apple TVs) are streamed over node_airtunes2's AirPlay 2 path (`airplay2: true` + the mDNS TXT record); others use legacy RAOP. This is mandatory since HomePod software / tvOS 27, which silently drop RAOP audio (see `airplay2Enabled` in API.md). Device discovery uses `dnssd2` (mDNS) and `mdns-js`.

## Commands

- **Install:** `npm ci` (the lockfile is tracked; use `npm ci --omit=dev` on the Pi)
- **Run server:** `node index.js`
- **Run tests:** `npm test` (Jest)
- **Run single test:** `npx jest --testPathPattern='unit' -t 'test name pattern'`
- **Watch tests:** `npm run test:watch`
- **Lint:** `npm run lint` (ESLint; CI runs `npx eslint .`)
- **Syntax check:** `node -c index.js`
- **Stale-lockfile check (CI):** `npm install --package-lock-only --ignore-scripts --no-audit --no-fund && git diff --exit-code package-lock.json` (npm ci ignores lock entries package.json no longer uses)
- **Firmware image (arm64 Debian/Ubuntu host, sudo, ~15 GB):** `image/build.sh <version>` then `sudo image/smoke-test.sh image/work/airspin-<version>.img.xz`; see `image/README.md`. CI (`.github/workflows/image.yml`) runs it only for changes under `image/`.
- **Unit hardening check:** `image/check-unit-security.sh <unit file> [max score, default 4.0]` parses `systemd-analyze security --offline` and fails above the maximum (systemd 255's own `--threshold` does not fail). CI runs it on the image unit and requires the unhardened top-level unit to fail.
- **Streaming test (CI, no hardware):** `.github/workflows/streaming.yml` runs on every PR. It streams a stereo tone from the real server to a shairport-sync container and checks level, frequency, per-channel purity and gaps for AirPlay 1. AirPlay 2 is handshake-only (shairport-sync refuses NTP-timed AirPlay 2 audio), so it says nothing about HomePod or Apple TV behaviour. To run it locally, start a receiver container as the workflow does, then `node tests/streaming/run.js` with the `STREAMING_*` variables documented at the top of that file (`STREAMING_STOP_CONTAINER=1` removes the container afterwards).
- **Environment variables:** `BABEL_PORT=3000` (default), `DISABLE_PCM=1` (skip ALSA scanning), `BABELPOD_DATA_DIR=/path` (where `babelpod.config.json` and `.matter-storage` live; default: the app directory), `LOG_LEVEL=debug|info|warn|error` (default `info`; `warn`/`error` also quiet matter.js, but `debug` does not raise it: use `MATTER_LOG_LEVEL`); `MATTER_LOG_LEVEL=debug|info|warn|error` (matter.js's own level, capped at `info` unless set; `debug` may log commissioning material that BabelPod cannot redact); `BABEL_REBOOT_COMMAND=<cmd>` (overrides the host reboot command; empty turns reboot off and leaves `canRebootHost` absent, as the firmware image does); `BABELPOD_DISABLE_MDNS_ADVERTISE=1` (test and development switch: skips only the `_babelpod._tcp` self-advertisement and logs one info line saying so; AirPlay discovery is unaffected; only the exact value `1` counts)

## Deployment

Target is a Raspberry Pi (Pi Zero 2 W). Deploy via git, never `scp`: `git pull origin master`, `npm ci --omit=dev`, `sudo systemctl restart babelpod`. Unit file changes also need `sudo cp babelpod.service /etc/systemd/system/ && sudo systemctl daemon-reload`.

**Never deploy to, or run new code on, the owner's home Pi (PattyPi) without the owner's explicit go-ahead.** Reading its logs (`journalctl -u babelpod`) is fine.

## Architecture

The server lives in `index.js` (~1700 lines). Pure or hardware-free helpers live in `lib/` so they can be unit tested directly (one `tests/<name>.test.js` each, plus `api`, `ui`, `unit` and `configLoad` tests for the whole server and web UI):
- `devices.js` — PCM device parsing, AirPlay mDNS record parsing, output unification
- `turntable.js` — silence and idle auto-off detection
- `plugController.js` — Matter smart plug control (matter.js is lazy-loaded inside `start()` so unconfigured servers never pay its memory cost); `plugSetup.js` — in-app plug commissioning flow
- `inputGain.js` — software input gain and level meter
- `unitIdentity.js` — unit id and default names; `requestOrigin.js` — Host/Origin checks
- `airplayFailures.js` — pairing and refusal messages, failed-output marks; `airplayVolume.js` — applies volume once a session accepts it; `airplaySessionRestart.js` — waits for a reachable address and restarts sessions that never became ready
- `dataDirectory.js`, `atomicWrite.js`, `debouncedSave.js` — config and data persistence
- `configSettings.js` — `setConfig` validation, lenient loading of the config file, and the rejection messages
- `discoveryWatchdog.js`, `retry.js` — discovery restarts and retry backoff
- `clientTokens.js` — paired-client store (`clients.json`, token hashes only); `clientAuthentication.js` — token from a handshake, paired-client checks; `pairingWindow.js`, `rateLimiter.js`, `pairingRoute.js` — `POST /api/pair`
- `babelpodAdvertisement.js` — the `_babelpod._tcp` TXT record and its in-place update

The web UI is a single file (`index.html`). `image/` builds the AirSpin firmware image; design docs are in `docs/` (`firmware-image.md`, `auth-design.md`, `airplay-pairing-and-timing.md`, `baselines.md`).

### Runtime facts

- **Data directory:** `BABELPOD_DATA_DIR` holds `babelpod.config.json` and `.matter-storage/`; unset means the app directory. Files are written atomically (temp file, fsync, rename, owner-only permissions). A config that fails to parse is moved to `babelpod.config.json.corrupt` and defaults are used, except that `authMode` comes up `required` (and is saved) if the unit has had paired clients; a config that cannot be read or moved is fatal (the process exits rather than overwrite it).
- **Request checks:** HTTP and Socket.IO requests are rejected unless `Host` is an IP literal, `localhost`, a `.local` name, the box's own hostname, or in the `allowedHosts` config array; `Origin`, when present, must match `Host`. See `API.md` § "Request origin checks".
- **Authentication (default off):** `authMode` is `off` or `required`. In `required` mode every Socket.IO connection needs a paired client's token (handshake `auth.token`, or the web UI's HttpOnly `babelpod_token` cookie), checked after the Origin and Host checks. A client gets a token from `POST /api/pair`: always open in `off` mode (still rate-limited to 5 a minute and capped at 32 clients), and in `required` mode only while the pairing window is open (2 minutes, one token per opening; `SIGUSR2` to the Node process opens it until the box has a button: `sudo systemctl kill --kill-whom=main -s USR2 babelpod`, never without `--kill-whom=main`, which would also signal `arecord` and `aplay`). Only a session owner that is a paired client right now can change `authMode`; a connection opened before pairing stays unpaired until it reconnects. `clients.json` holds token hashes only; a token or hash is never logged or sent in `state`. An invalid `authMode` in the config file means `required`. The firmware image stays `off` until the button and provisioning token exist. See `API.md` § "Authentication" (including lockout recovery) and `docs/auth-design.md`.
- **Auth changes need both clients:** the web UI has no `authMode` toggle until the iOS app ships pairing; do not add one before then. The `auth` TXT key is a hint, and clients must still handle `connect_error` `unauthorized`.
- **Unit id:** `unitId` is the first 16 hex digits of the SHA-256 of the Pi serial (random on machines without one), persisted in the config. It is an identifier broadcast on the LAN, not a secret; never authenticate with it. Default display name on a stock hostname is `AirSpin-XXXX`.
- **Inputs:** Bluetooth input and `bluetoothctl` were removed; inputs are ALSA devices. Software input gain (0 to +42 dB, default 0) applies to the capture stream.
- **Auto-off:** silence auto-off and the idle limit both default to off (`autoOffEnabled`, `autoOffIdleEnabled`), so upgrading never adds a power cut.
- **Settings validation:** `setConfig` is strict: a scalar value outside its rule (`lib/configSettings.js`, listed in `API.md`) is dropped, never clamped (`defaultOutputVolumes` entries are clamped per entry), and the sender alone gets a `serverError` naming the rule (`<Rule>; not saved.` or `Not saved: <Rule>; <Rule>.`). Clients recognise the `Not saved` / `; not saved.` envelope and show the server's text, and the iOS app's tests compare the rule texts in `SETTING_RULE_TEXT`; change the envelope or the rule texts only together with `API.md`, `index.html` and the iOS app.
- **Config file loading is lenient:** a value an older version accepted is kept or coerced as that version did (a noise floor less than 3 dB below the threshold is kept with a warning; a floor at or above the threshold means silence auto-off never fires), so an upgrade never changes how a unit behaves. Unusable values fall back to the default in memory. Lenient loading never rewrites a stored value; startup only adds `unitId` and the default `displayName` through `persistConfigKeys`, and a file that fails to parse is moved aside.
- **Who writes the config file:** only a user `setConfig` (`saveConfig`) rewrites the whole file. Server-initiated saves (unit id, default name, input gain, plug flag) go through `persistConfigKeys`, which writes only the named keys into the file as loaded.
- **Clients and stored values:** a stored value outside today's rules that the user did not touch must never block a save or be changed by one. Clients send only the settings the user changed (the auto-off threshold and noise floor travel as a pair when either changed).
- **Logging:** never log a config object or client payload directly; use `logRedacted` (`lib/logger.js`). No secret (Matter pairing code, passwords, tokens) may reach a log at any level or be sent to clients.
- **Two unit files:** the image unit (`image/layer/airspin.d/customize.overlay/etc/systemd/system/babelpod.service`) is sandboxed (`ProtectSystem=strict`, `ReadWritePaths=/data`, ALSA devices only, `SystemCallFilter=@system-service`) and `/opt/babelpod` is root-owned, so the service may write only under the data directory. The top-level `babelpod.service` (existing installs) is not sandboxed. CI boots the image under QEMU (`image/boot-test/`, see `image/README.md`) and runs the service under this sandbox with a virtual sound card before the image artifact is uploaded; it has never booted on a real Pi Zero 2 W, so no image goes to a user yet.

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

`arecord` can fail (for example "Device or resource busy"); the server handles it with:
- SIGTERM with SIGKILL fallback for cleanup
- No in-process retry: when the current `arecord` exits for any reason (a busy device included), the server tells clients, exits with status 1, and systemd restarts it (`Restart=always`, `RestartSec=5`)

## Companion iOS/macOS App

The SwiftUI client lives in a separate repo (`nicemohawk/airspin`). It consumes the same v1 API. Key files:
- `BabelPodClientView.swift` — ViewModel with Socket.IO client, Combine publishers for state sync
- `ContentView.swift` — NavigationStack with connection Menu
- `ServiceDiscoveryManager.swift` — Bonjour discovery via NWBrowser

## Workflow

- **Branch names:** `<type>/<agent>_<description>`, type one of `feature`, `fix`, `refactor`, `docs`, `test`, `chore`; agent is the AI flavor (e.g. `claude_local`); description lowercase with hyphens.
- **Always use branches and PRs.** Do not commit directly to master/main. Squash merge and delete the branch after merging.
- **Prefer new commits over amending.** Amending pushed commits should be extremely rare. Only amend unpushed commits when the change is a correction to that commit, not new work. When in doubt, create a new commit.
- **Lint and build after every change.** Run `node -c index.js` and `npm run lint` after any server edit. Build the iOS app after any Swift edit.
- **Ask before making breaking API changes.** The API has multiple clients (web UI, iOS app). Discuss versioning strategy before changing event names, payload shapes, or removing events.
- **iOS and web UI must have feature parity.** Any feature added to one client must be added to the other.
- **Always include PR URLs.** When referencing pull requests, include the full URL so they're clickable.
- **Always use `--repo benlachman/babelpod` with `gh` commands.** The repo has an `upstream` remote pointing to `afaden/babelpod` (the original fork). Without `--repo`, `gh` may target the fork instead of this repo.

## Code Style

- **Readable names everywhere.** No abbreviations or non-well-known acronyms in variables, functions, methods, parameters, or files. Use `selectedOutputs` not `selOuts`, `deviceIdentifier` not `devId`. Well-known acronyms like `id`, `url`, `tcp` are fine.
- **Modern, idiomatic code.** JavaScript should use modern Node.js patterns (destructuring, async/await where appropriate, const/let). Swift should follow Apple conventions — use the sosumi MCP server (`searchAppleDocumentation`, `fetchAppleDocumentation`) to verify API usage and follow platform idioms.
- **Don't guess at fixes.** If the same approach hasn't worked after two attempts, do a web search before trying a third variation.

## Engineering Standard

- The default branch is the product: it builds, passes tests and is what ships.
- Small, single-purpose PRs (about 400 changed lines, excluding generated files).
- CI (build, lint, tests) must be green; fix red CI before new work.
- An independent reviewer that did not write the change reviews each diff before merge.
- Tests travel with the change; bug fixes carry a regression test. Never delete or skip tests to get green.
- No secrets in the repo or in logs.
- API changes are documented in `API.md` in the same PR.
- Feature or breaking releases wait for the owner's greenlight; bug-fix releases do not.

## Testing

- **Tests are required.** Write tests for new functionality wherever possible.
- **100% API test coverage is required.** Every Socket.IO event (both directions) must have corresponding test cases.
- Run `npm test` to verify before committing.
- Tests that need a server start it through `tests/helpers/server.js` (`startServer`): it picks a free port, so runs in separate clones can run at the same time, and it sets `BABELPOD_DISABLE_MDNS_ADVERTISE=1` and `LOG_LEVEL=info` for the child. A test that needs the advertisement passes `BABELPOD_DISABLE_MDNS_ADVERTISE: undefined`.
- Most Socket.IO setters are owner-only: a test that sends one calls `becomeOwner(client)` first and does not rely on connecting first.

## Known Issues

See `BACKLOG.md` for tracked issues including an unresolved iOS first-interaction gesture delay.
