# Backlog

## Soak test the AirPlay 2 event channel on real HomePods before the v2.4.9-babelpod.6 tag

Whether the fork's event-channel HKDF info strings and framing match a real HomePod, and whether the drop-outs actually stop, is unproven until a soak on the owner's speakers. The CI streaming test cannot show it (AirPlay 2 there is handshake-only). This gates the `v2.4.9-babelpod.6` tag.

## Replace mdns-js for the `_babelpod._tcp` advertisement

BabelPod advertises itself with mdns-js 1.0.3, which looks unmaintained (1.0.3 is the last release) and has bugs we now work around (AirPlay discovery uses dnssd2 and is not affected):

- `Advertisement.stop()` filters `internal.services` the wrong way round (`service === self`, `lib/advertisement.js` lines 176–177), keeping the stopped advertisement and dropping every other one, so a stopped name keeps answering. `probeAndAdvertise` has the same wrong-way filter on `internal.probes` (line 111).
- The goodbye sent by `stop()` calls `networking.stop()` on the single process-wide `Networking` (lines 179–184), closing every socket, including ones a newer advertisement has just bound.
- `Networking.started` is never set to true, so each `start()` opens new sockets.
- Every announcement sets the cache-flush bit on the shared `_babelpod._tcp` PTR record, which can briefly flush other BabelPods' PTR records from browsers' caches.
- We depend on two private paths (`lib/babelpodAdvertisement.js`): `mdns-js/lib/packetfactory` (`buildANPacket`), and the advertisement's internal fields (`options.name`, `options.txt`, `nameSuffix`, `alias`, `status`), to update the TXT record and rename in place (PRs #82 and #85).
- A rename is not conflict-probed: mdns-js cannot re-probe a running advertisement, so two boxes given the same display name would both claim it.

A replacement must pass, as a scripted test rather than by hand, the checks run manually for PR #85: start the server, rename it twice with `setConfig` `displayName`, and confirm with `dns-sd -L` (or `avahi-browse -rt`) that only the newest name resolves; and flip `authMode` with `setConfig` and confirm the `auth=` TXT value changes within a few seconds without a restart. It must also probe for conflicts on first publish and on rename.

## Test turntable plug commissioning from scratch (real hardware)

In-app plug setup (`setupTurntablePlug`, PR #26) is deployed, but only the **boot-reconnect** path (`init`→`connect` to the already-commissioned plug) and the runtime-engagement of matter.js (commissioning begins, fails cleanly on a bad code) have been verified on hardware. A **full from-scratch commission via the in-app flow has not been exercised on a real plug** — doing so requires decommissioning the current plug (stop service, clear `.matter-storage/`, then commission a fresh plug in pairing mode through the web UI Settings form). Verify this end-to-end before relying on the in-app path to onboard a new plug.

## node_airtunes2 fork: surface RTSP failures

Found while diagnosing the HomePod OS 27 silence (PR for `airplay2Enabled`): the sender's `Receiving request:` log prints only the method, never the response code; non-200 responses to `RECORD`/`SETVOLUME`/`SETPROGRESS` are swallowed (`rtsp.js` `processData`); and the device emits `ready` even when *every* request is `403 Forbidden` (observed against an Apple TV in RAOP mode). BabelPod can therefore report a speaker as connected that never accepted the session. Fix in the fork: log response codes, and fail the device (emit `error`/cleanup) on a non-200 `RECORD`.

## iOS App: First-Interaction Gesture Delay

The first tap on interactive controls (Toggle switches, Menu items) after the app connects to the server has a ~2-4 second delay before the action fires. Subsequent taps respond instantly. The console logs `Gesture: System gesture gate timed out.` when the delayed action finally resolves.

**What we know:**
- Timing logs confirm the tap is received by SwiftUI immediately (a `simultaneousGesture(TapGesture())` fires at the correct time), but the control's own action (Toggle binding setter, Button action) is delayed ~4 seconds
- The delay is consistent on first interaction after connection, then disappears for subsequent interactions
- The issue affects standard Apple controls: `Toggle(.switch)`, `Button`, and `Menu` items
- The `System gesture gate timed out` message comes from `_UISystemGestureGateGestureRecognizer`, an internal UIKit recognizer
- The app uses a `ScrollView` inside a `NavigationStack`, which is a common layout
- `UIScrollView.appearance().delaysContentTouches = false` was tried without effect
- Removing `NavigationStack` entirely did not resolve it
- Removing the `PulseAnimationModifier` (`.repeatForever` animation) did not resolve it
- Replacing controls with raw `onTapGesture` bypasses the delay but is not a real fix

**Reproduce:** Launch app → connect to server → immediately tap any Toggle or Menu item → observe ~4s delay and console warning

## Software Pre-amp / Input Gain Control

The Burr-Brown/TI USB Audio CODEC has no ALSA capture volume control — gain is fixed at the hardware level. Line-level input (e.g., laptop headphone out) measures ~-55dB RMS and needs ~42dB of boost to be usable. Currently the workaround is using the phono preamp stage on the external switch, which adds analog gain but also applies RIAA EQ coloring.

**Goal:** Add a configurable software gain stage so line-level sources work without external amplification.

**Status:** Server (`setInputGain`, `inputGain`, `inputLevel`; see API.md) and web UI are done, using an in-process Int16 gain transform rather than `sox`. Remaining: SwiftUI gain slider and level meter.


## Remaining items from the AirSpin server spec (v1.1)

`airspin/docs/babelpod-server-spec.md` (branch `claude/turntable-homekit-volume-LXDRd`) specifies four features. Turntable power (§0/§3: Matter plug + silence auto-off + `turntablePower` events) and per-output volume (§1) are implemented. Still open:

- **HTTP command endpoint (§4):** `POST /api/setVolume|setOutputVolume|setTurntablePower` + `GET /api/state` with a shared-secret token, for AirSpin App Intents / Siri Shortcuts. Privileged (bypasses session owner), routes through the same control core, LAN only.
- **HomeKit volume accessory (§5):** HAP-NodeJS Lightbulb whose `Brightness` maps to volume (the only Siri-controllable numeric), two-way sync, per-output Lightbulbs once §1 lands.

## iOS App: in-app turntable plug setup parity

The server + web UI support commissioning a Matter plug from the app via `setupTurntablePlug { pairingCode }` (runtime, no restart; see API.md). The power control is hidden until `state.turntablePower` is present (capability by presence), and config now redacts `turntablePlugPairingCode`. For parity, AirSpin should: show a plug-setup form in settings when `state.turntablePower` is absent (instructions + pairing-code field), emit `setupTurntablePlug`, show a pending state and resolve on the next `turntablePower` broadcast (success) or `serverError` (failure, ~60–75s timeout), and hide the form once configured. No removal needed (single plug, no in-app removal server-side).

## iOS App: per-speaker default volumes parity

The server + web UI support `defaultOutputVolumes` (per-speaker default volume map applied on autoconnect; see API.md "Instance Configuration"). AirSpin's "save current as defaults" (`BabelPodClientView.swift`, ~line 968) only saves `defaultOutputIds` + a single `defaultVolume`, so saving defaults from iOS loses the per-speaker balance. For parity, AirSpin should read `config.defaultOutputVolumes`, include it when saving defaults (e.g. from the current per-output volumes of the selected speakers), and ideally expose per-speaker default sliders in its settings. Degrades gracefully today — iOS ignores the field and balanced autoconnect still works regardless of which client armed it.

## iOS App: Push Notification to Turn Off Record Player

When autoconnect transitions from silence to idle (speakers released after 5 minutes of silence), send a push notification from the iOS app reminding the user to turn off the record player. The record is still spinning in the runout groove — the user may have walked away.

*Partially superseded:* the server can now power the turntable off itself after sustained silence via the Matter smart plug (`autoOffEnabled`). A notification remains useful for setups without a smart plug, or as a heads-up that auto-off happened.

Should be gated by a toggle in settings (off by default). Requires the server to emit the silence→idle transition event.

- **iOS:** Register for push notifications, display alert when backgrounded
- **Web:** Use the Web Notifications API (`Notification.requestPermission()` + `new Notification(...)`) — works even when the tab is in the background, no server-side push infrastructure needed

## iOS App: Unused ServicePickerView

`BabelUI/ServicePickerView.swift` defines a service picker component that is not integrated into the app. Either integrate it into the connection flow or remove it to reduce dead code.

## iOS App: Error History

Server errors and status messages are shown as transient toasts. There is no persistent error log in the app — once dismissed, messages are gone. Consider adding an error history view for debugging.
