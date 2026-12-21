# BabelPod Socket.IO API (v1)

BabelPod uses [Socket.IO](https://socket.io/) for real-time communication between clients and the server. All payloads are JSON objects. The API version is included in the `state` event on connection.

Additions marked **v1.1** are additive and backward compatible — v1 clients keep working unchanged. New capabilities are signaled by the *presence* of their field in `state` (capability by presence); servers without a feature omit the field entirely and clients hide the corresponding controls.

## Connection

Connect to the server's Socket.IO endpoint (default `http://<host>:3000`). On connection, the server emits a single `state` event containing the full current state. Subsequent changes are sent as individual events.

## Server to Client Events

### `state`

Sent once immediately after connection. Contains the full server state.

```json
{
  "version": 1,
  "unitId": "10000000a1b2c3d4",
  "sessionOwner": "socket-id" | null,
  "inputs": [{ "id": "plughw:0,0", "name": "USB Audio" }, ...],
  "outputs": [{ "id": "air:Kitchen", "name": "Kitchen (AirPlay)", "volume": 50 }, ...],
  "selectedInput": "plughw:0,0",
  "selectedOutputs": ["air:Kitchen", "air:Bedroom"],
  "volume": 50,
  "turntablePower": { "on": true, "reachable": true },
  "canRebootHost": true,
  "inputGainDb": 0,
  "clients": [{ "id": "3f9a0c1d2e4b5a69", "label": "Ben's iPhone", "createdAt": 1766300000000, "lastUsedAt": 1766310000000, "isYou": true }]
}
```

`unitId` (additive) is the unit's stable identity: the first 16 hex digits of the SHA-256 of the lowercase Raspberry Pi serial (the serial itself is never sent), or, on machines without one, a random id of the same shape. Either way it is computed once and kept in `babelpod.config.json`, so it cannot change later. It survives restarts and renaming, so clients can use it to recognise a unit; it also appears in `state.config.unitId`. It is read-only (`setConfig` ignores it). Clients should treat it as an opaque string and tolerate its absence on older servers. It is an identifier, not a secret: it is broadcast on the LAN (state and mDNS), so nothing may authenticate with it. A cloned SD card keeps the original id.

Each output's optional `volume` (v1.1) is present only on outputs that support per-output volume — see [Per-Output Volume](#per-output-volume-v11). `turntablePower` (v1.1) is present only when the server has a turntable smart plug configured — see [Turntable Power & Silence Auto-Off](#turntable-power--silence-auto-off-v11). `canRebootHost` (v1.1) is present (always `true`) only when the server can be rebooted from a client — see [`rebootHost`](#reboothost-v11). `inputGainDb` (v1.1) is present only when the server has software input gain — see [Input Gain & Level Meter](#input-gain--level-meter-v11). `clients` (v1.1) is the paired-client list, sent to every connection in both `authMode`s — see [`clients`](#clients-v11).

### `inputs`

Sent when the available input device list changes.

```json
{ "inputs": [{ "id": "void", "name": "None" }, { "id": "plughw:0,0", "name": "USB Audio" }] }
```

### `outputs`

Sent when the available output device list changes (AirPlay devices discovered/lost, etc.).

```json
{ "outputs": [{ "id": "air:Kitchen", "name": "Kitchen (AirPlay)", "volume": 50 }] }
```

Each output object may carry an optional integer `volume` (0–100) — see [Per-Output Volume](#per-output-volume-v11) (v1.1).

### `input`

Sent when the active input device changes.

```json
{ "id": "plughw:0,0" }
```

### `output`

Sent when the active output selection changes.

```json
{ "ids": ["air:Kitchen", "air:Bedroom"] }
```

### `inputGain` (v1.1)

Sent when the software input gain changes. `db` is 0–42, in 0.1 dB steps. See [Input Gain & Level Meter](#input-gain--level-meter-v11).

```json
{ "db": 12.5 }
```

### `inputLevel` (v1.1)

Input level meter, in dBFS **after** gain. Sent at most ~5 times per second (one reading per ≥200 ms window), and only while at least one client is connected and audio is flowing. `peakDb` is the highest sample magnitude in the window, `rmsDb` the RMS over it; both are rounded to 0.1 dB and floored at `-90` (silence). `peakDb` of `0` means full scale (clipping).

```json
{ "peakDb": -14.3, "rmsDb": -22.1 }
```

### `volume`

Sent when the master volume changes.

```json
{ "value": 75 }
```

### `outputVolume` (v1.1)

Sent whenever one output's per-output volume changes — including changes the server makes itself (e.g. a master `setVolume` "set all" emits one `outputVolume` per affected output). `value` is an integer 0–100.

```json
{ "id": "air:Kitchen", "value": 60 }
```

Only AirPlay outputs have independent volume; see [Per-Output Volume](#per-output-volume-v11).

### `turntablePower` (v1.1)

Sent on **every** turntable plug state or reachability change — including changes made from Apple Home, the plug's physical button, or the server's silence auto-off — not just in response to `setTurntablePower`. The payload always reflects the real hardware state (the server subscribes to the plug's Matter OnOff attribute and never synthesizes this from a command).

```json
{ "on": true, "reachable": true }
```

`reachable: false` means the server currently cannot confirm or command the plug (Matter node offline); `on` is then the last known state and may be stale. Clients should disable their power toggle while unreachable.

Only sent by servers with a configured turntable plug. The `state` event includes the same object as `turntablePower` — its presence is the capability signal for showing the power control.

### `session`

Sent when session ownership changes. The owner is the only client allowed to make changes. `null` means no owner.

```json
{ "owner": "socket-id" }
```

### `clients` (v1.1)

The paired-client list ([Authentication](#authentication-v11)), in pairing order. Also in `state.clients`. Sent to every connection whenever the list changes: a client pairs ([`POST /api/pair`](#pairing-post-apipair)) or is revoked ([`revokeClient`](#revokeclient-v11)). A change to a last-used time alone sends nothing, so `lastUsedAt` may be stale until the next update.

```json
{ "clients": [{ "id": "3f9a0c1d2e4b5a69", "label": "Ben's iPhone", "createdAt": 1766300000000, "lastUsedAt": null, "isYou": false }] }
```

`id` is 16 hex digits; `label` is the cleaned label; `createdAt` and `lastUsedAt` are milliseconds since the epoch (`lastUsedAt` is `null` until the client first connects with its token). `isYou` is `true` only on the entry for the paired client this connection presented a token for, so each connection gets its own copy. Neither a token nor its hash is ever sent. It is sent in both modes: in `required` mode every connection is a paired client; in `off` mode anyone can control the box anyway, and an owner must be able to see and clear the list.

### `status`

Informational message from the server.

```json
{ "message": "Input switched to plughw:0,0" }
```

### `serverError`

Error message from the server.

```json
{ "message": "Failed to switch input: Device or resource busy" }
```

**AirPlay refusals.** When an AirPlay receiver will not accept the session, the server emits one `serverError` naming the speaker and then deselects it. No new events: clients see the `serverError` followed by an `output` broadcast without that speaker's id (for a stereo pair, the pair's id), plus the usual `volume` update. The speaker is remembered as failed: autoconnect and the default outputs skip it (no repeat message per record) until a client selects it again with `setOutput` or its TXT record changes. `<Speaker>` is the output name without the "- AirPlay" suffix. Messages:

- Needs a code or password (`need_password`, or `auth_required` after a 401/403/470): `"<Speaker> needs a code or password to accept AirPlay from AirSpin. In the Home app, set Speakers & TV Access to 'Everyone' or 'Anyone on the Same Network', or remove the password."`
- Pairing rejected (`pair_failed`, cause unknown): `"<Speaker> didn't accept AirSpin's pairing. Check Speakers & TV Access in the Home app."`
- Any other refusal during setup (`refused`, with the response code): `"<Speaker> refused the connection (code 500)."`
- Receivers advertising `acl=1` in their TXT record, for any of the pairing failures above: `"<Speaker> is set to 'Only People Sharing This Home', which AirSpin can't join. In the Home app, set Speakers & TV Access to 'Everyone' or 'Anyone on the Same Network'."`

**Speaker names in these messages** are cleaned because they come off the network: control characters and format characters (bidirectional overrides, zero-width spaces, the byte order mark) are removed, then the name is capped at 64 graphemes, so an emoji, flag or accented letter is never cut in half. The zero-width joiner and non-joiner are kept, since emoji sequences and Persian and Indic names need them. The tag characters of England, Scotland and Wales flags are format characters, so those flags arrive as a plain black flag.

**Receivers with no usable address.** A receiver announced only on an unscoped link-local IPv6 address (`fe80::…` with no interface) cannot be connected to, so no session is started on it. If a usable address does not arrive within 10 seconds, the server emits one `serverError` (`"<Speaker> has no reachable address yet. Check that it is on the same network, then select it again."`) and deselects it (an `output` broadcast without its id). If one arrives sooner, the session starts then, with no message. A session whose receiver moves to a new address before it is ready is started again on it, at most three times per selection (the third after a 5 s delay); after that the server emits `"<Speaker> keeps changing address and could not be connected. Select it again to retry."` and deselects it. **A stereo pair that loses a member** (its announcement goes away) while the other member is playing is not deselected and the message above is not sent. The pair is no longer an output, so the server replaces its id in the selection with the remaining member's own id (`air:<name>`), emits `output` with the new ids and `volume`, and emits one `serverError`: `"<Member> dropped out; <Other> is still playing."` The `outputs` broadcast no longer lists the pair. If no member is playing, the pair is deselected as above. A session that disconnected (`"<Speaker> disconnected. Deselect and reselect it to reconnect."`) is not reconnected by an address change.

**All default speakers refused.** When autoconnect finds that every available default output has refused the connection (and so skips them), it emits one `serverError` instead of selecting anything: `"All default speakers refused AirSpin; select one to try again."`. This is once per autoconnect attempt, not per mDNS record. Selecting one of them with `setOutput` clears its failure.

**Local outputs that stop.** When the `aplay` process playing a selected local output (`plughw:`) exits without the server stopping it (killed by a signal, an ALSA error, out of memory), the server emits one `serverError`, `"<Output> stopped unexpectedly and was turned off"`, and deselects it as it does a refusing AirPlay speaker: an `output` broadcast without its id and a `volume` update. If it was the only output, the selection becomes empty, as when a client deselects the last output. If `aplay` cannot be started at all (for example, it is not installed), the same happens with the message `"<Output> could not be started and was turned off"`, sent once. It is not restarted; select it again to retry. `<Output>` is the output name without the " - Output" suffix, or the device id if the device is no longer listed. Outputs the server stops itself (deselecting, shutdown) produce no message. `serverError` rather than `status` because this, like the AirPlay messages above, reports a device failure the user may need to act on.

`auth_required` and `refused` come from node_airtunes2 and arrive only with the next fork release; until then only `need_password` and `pair_failed` occur.

## Client to Server Events

All commands require session ownership. If a non-owner sends a command, it is silently ignored. Use `takeover` to claim ownership.

### `setInput`

Select an input device.

```json
{ "id": "plughw:0,0" }
```

Special values:
- `"void"` - No input (silence)

### `setOutput`

Set the active outputs. Always send the full list of desired outputs (not a toggle).

```json
{ "ids": ["air:Kitchen", "air:Bedroom"] }
```

Output ID prefixes:
- `plughw:` - Local ALSA PCM device
- `air:` - Single AirPlay device
- `airpair:` - Stereo-paired AirPlay devices

### `setInputGain` (v1.1)

Set the software input gain. Requires session ownership. `db` must be a finite number (otherwise ignored); the server clamps it to 0–42 and rounds to 0.1 dB, persists it as `inputGainDb` in config, and broadcasts `inputGain` with the applied value. See [Input Gain & Level Meter](#input-gain--level-meter-v11).

```json
{ "db": 12.5 }
```

### `setVolume`

Set the master (group) volume (0-100). Requires session ownership. Follows Apple's group-volume model: the master is the *average* of the selected speakers, and changing it shifts every selected speaker by the same delta, **preserving the relative balance** between them (rather than flattening them to one number). Emits `volume` plus one `outputVolume` per affected speaker. See [Per-Output Volume](#per-output-volume-v11).

```json
{ "value": 75 }
```

### `setOutputVolume` (v1.1)

Set one output's per-output volume. Requires session ownership. `value` is clamped to 0–100 and rounded to an integer; unknown ids and outputs that don't support volume are ignored. Applies the gain to that output's stream and broadcasts `outputVolume`.

```json
{ "id": "air:Kitchen", "value": 60 }
```

### `setTurntablePower` (v1.1)

Request a turntable plug power change. Requires session ownership. The server does **not** echo this back directly — it commands the plug and lets the Matter OnOff subscription drive the `turntablePower` broadcast, so the confirmation always reflects actual hardware state (and self-corrects if the command failed). Clients should show a pending state rather than flipping their toggle optimistically, and give up after ~8 seconds without a `turntablePower` broadcast.

```json
{ "on": false }
```

If the plug is unreachable, the server broadcasts `serverError` plus `turntablePower` with the last known state and `reachable: false`.

### `setupTurntablePlug` (v1.1)

Commission a Matter smart plug at runtime from a manual pairing code (no server restart). Requires session ownership. Ignored if a plug is already configured. The server discovers the plug on the LAN using the code (which encodes a discriminator), commissions it onto BabelPod's fabric, and persists only a "configured" flag — never the code.

```json
{ "pairingCode": "1406-013-3112" }
```

Dashes are optional. Flow for clients: emit this, show a pending state (commissioning can take up to ~60s), then resolve on the **first `turntablePower` broadcast** (success — the power control now appears) or a **`serverError`** (failure — stay on the setup form). The server also emits a `status` while commissioning and on success. Only one plug is supported; there is no in-app removal.

### `rebootHost` (v1.1)

Reboot the machine BabelPod runs on (the Raspberry Pi). Requires session ownership; ignored unless `state.canRebootHost` is present, and ignored while a reboot is already under way. No payload.

```json
{}
```

The server broadcasts a `status` (`"Restarting <displayName>…"`), releases every output (`output` with `ids: []`, so AirPlay receivers get a proper teardown), then about a second later runs `sudo -n systemctl reboot`. If the command can't run, it emits `serverError` (`"Restart failed: …"`) and the server keeps going. On success, clients simply see the connection drop; Socket.IO reconnects when the Pi is back (typically about a minute) and the new `state` resets any "restarting" UI. Clients should confirm before emitting.

Availability: on Linux the command is `sudo -n systemctl reboot`, which needs passwordless sudo for the service user (true on the Pi). Elsewhere `canRebootHost` is absent unless `BABEL_REBOOT_COMMAND` is set, which also overrides the command (the API tests use it to run a harmless marker command). Setting `BABEL_REBOOT_COMMAND` to an empty string turns reboot off even on Linux: `canRebootHost` is absent (clients treat that as unsupported) and `rebootHost` is ignored. The firmware image does this, because its sandboxed service has no sudo.

### `revokeClient` (v1.1)

Remove a paired client, by its id from [`clients`](#clients-v11).

```json
{ "id": "3f9a0c1d2e4b5a69" }
```

Who may send it:

- **`authMode` `required`:** the session owner, and only if its own connection is still a paired client (checked when the event arrives). Otherwise the sender gets `serverError` `Pair this device before removing paired clients.`
- **`authMode` `off`:** any session owner, paired or not, so an owner that has not paired can still clear a full list of 32.
- Anyone else: ignored, like every owner-only command.

A payload without a non-empty string `id` gets `serverError` `Choose a paired client to remove.`; an id that is not paired (already revoked, or never was) gets `That client is no longer paired.`; if `clients.json` cannot be written, `The client could not be removed.` and nothing changes. Each of these goes to the sender only.

On success the client's token stops working at once, and the server logs its label and id (never the token). Then:

- **`required`:** every connection that presented that client's token is disconnected; reconnecting with it gets `connect_error` `unauthorized`. If one of them was the session owner, ownership is released exactly as when an owner disconnects (`session` to everyone else). An owner may revoke their own client, and is then disconnected.
- **`off`:** those connections stay up but are no longer paired: `isYou` is `false` for them, and they can no longer change `authMode` until they pair again and reconnect.

Every remaining connection then receives a [`clients`](#clients-v11) event with the new list.

### `takeover`

Claim session ownership. No payload required.

```json
{}
```

### `setConfig`

Update instance configuration. Partial updates allowed — only fields present are changed. Requires session ownership.

```json
{
  "displayName": "Living Room Pi",
  "defaultInputId": "plughw:0,0",
  "defaultOutputIds": ["air:Kitchen", "air:Living Room"],
  "defaultVolume": 50,
  "autoconnectEnabled": true,
  "autoconnectThreshold": 0.01,
  "autoOffEnabled": true,
  "autoOffSilenceThresholdDb": -43,
  "autoOffNoiseFloorDb": -62,
  "autoOffSilenceMinutes": 20,
  "autoOffIdleEnabled": false,
  "autoOffIdleMinutes": 30
}
```

`allowedHosts` (v1.1) is an array of extra host names the server accepts in the `Host` header, for people who reach the box by a custom DNS name. It is validated: anything other than an array of strings is ignored; entries are trimmed and lowercased. See [Request origin checks](#request-origin-checks-v11).

The `autoOff*` fields (v1.1) configure silence auto-off for the turntable plug. To calibrate: watch `rmsLevel` (20·log10(level) = dBFS) with the turntable off to find the line's noise floor, and again with a record spinning in the runout groove to find the surface-noise level. Set `autoOffNoiseFloorDb` a few dB above the former and `autoOffSilenceThresholdDb` ~5 dB above the latter — runout noise must land *between* the two or auto-off will never fire (music is far louder, typically −30 dBFS and up, so the threshold has plenty of headroom). `autoOffIdleEnabled` (boolean, default `false`, so upgrading never adds a power cut) and `autoOffIdleMinutes` (integer 15–240, default `30`) configure the idle limit described under [Turntable Power & Silence Auto-Off](#turntable-power--silence-auto-off-v11); invalid values are ignored and the previous value is kept (see the table below; the same checks apply when `babelpod.config.json` loads, where an invalid value falls back to its default with one warning naming the key and value). A threshold at or above music level would cut the plug mid-record, hence its −20 ceiling. `autoOffEnabled` remains the master switch for both rules. The plug itself (`turntablePlugEnabled`, `turntablePlugPairingCode`) can only be configured in `babelpod.config.json` on the server, since commissioning is a one-time operator step that requires a server restart.

#### `setConfig` field rules

Invalid values are **rejected, never clamped**: that key is ignored and the previous value is kept; other valid keys in the same payload still apply. "Number" means a finite JSON number (no strings, `null`, `NaN`). Clients should enforce the same ranges before sending.

**Rejection feedback.** When a payload has one or more rejected keys, the sending socket (only) receives a single `serverError` whose `message` names each rejected setting and its rule, e.g. `Noise floor must be from −90 to −30 dB and at least 3 dB below the silence threshold; not saved.` (several keys: `Not saved: <rule>; <rule>.`). Valid keys in the same payload are still saved and broadcast as usual. The `serverError` is sent even when other keys applied (the usual `status` `Settings saved` still follows), so clients must show it in addition to the success status. If nothing in the payload could be saved, nothing is written and no `status` is sent; only the sender receives a `config` event with the stored values so its controls snap back, and other clients receive nothing.

The rule text for each key (`SETTING_RULE_TEXT` in `lib/configSettings.js`), in the order the keys appear in the payload; the message ends with `; not saved.` for one key, or is `Not saved: ` followed by the rules joined with `; ` and a final `.` for several:

| Key | Rule text |
| --- | --- |
| `displayName` | Display name must be at most 64 characters |
| `defaultInputId` | Default input must be text of at most 256 characters, or empty |
| `defaultOutputIds` | Default outputs must be a list of at most 64 entries, each at most 256 characters |
| `defaultVolume` | Default volume must be from 0 to 100 |
| `autoconnectEnabled` | Autoconnect must be on or off |
| `autoconnectThreshold` | Autoconnect threshold must be greater than 0 and at most 1 |
| `autoOffEnabled` | Silence auto-off must be on or off |
| `autoOffSilenceThresholdDb` | Silence threshold must be from −90 to −20 dB and at least 3 dB above the noise floor |
| `autoOffNoiseFloorDb` | Noise floor must be from −90 to −30 dB and at least 3 dB below the silence threshold |
| `autoOffSilenceMinutes` | Silence minutes must be a whole number from 1 to 240 |
| `autoOffIdleEnabled` | Idle limit must be on or off |
| `autoOffIdleMinutes` | Idle minutes must be a whole number from 15 to 240 |
| `allowedHosts` | Allowed hosts must be a list of at most 32 valid host names |
| `authMode` | Auth mode must be off or required |
| `authMode`, from a sender that is not a paired client | Pair this device before changing authentication |

A non-owner's `setConfig` is ignored entirely: no rejection `serverError`, no `config`, no change.

| Key | Rule |
| --- | --- |
| `displayName` | string, at most 64 characters (empty allowed) |
| `defaultInputId` | string of at most 256 characters, or `null` |
| `defaultOutputIds` | array of at most 64 strings, each at most 256 characters |
| `defaultVolume` | number, 0–100 |
| `defaultOutputVolumes` | object of `{ outputId: number }`; entries are rounded and clamped to 0–100, malformed entries dropped |
| `autoconnectEnabled` | boolean |
| `autoconnectThreshold` | number, greater than 0 and at most 1 (linear RMS) |
| `allowedHosts` | array of at most 32 strings, each at most 253 characters of letters, digits, `-`, `_`, `.`, `:` and `[` `]` (IPv6 literals); entries are trimmed, lowercased, ports stripped, blanks dropped; any invalid entry ignores the whole value |
| `autoOffEnabled` | boolean |
| `autoOffSilenceMinutes` | integer, 1–240 |
| `autoOffSilenceThresholdDb` | number, −90 to −20 dBFS |
| `autoOffNoiseFloorDb` | number, −90 to −30 dBFS |
| `autoOffIdleEnabled` | boolean |
| `autoOffIdleMinutes` | integer, 15–240 |
| `authMode` | exactly `"off"` or `"required"`; only from a paired client (see below) |

**Noise floor / threshold pair rule.** `autoOffNoiseFloorDb` must be at least **3 dB below** `autoOffSilenceThresholdDb` (`floor ≤ threshold − 3`); otherwise there is no dead band and silence auto-off would never fire. The rule is checked after both fields in the payload are applied, against the stored value of whichever one the payload omits, so a payload that moves both works. If the resulting pair breaks the rule, **both** are ignored and the stored pair is kept. On config load a broken pair is kept as stored and warned about (see below).

**Loading the config file is lenient.** The table is enforced strictly on `setConfig`. When `babelpod.config.json` loads, an upgrade keeps what an older version accepted (see "Values from older versions" below); a value that is unusable falls back to its default **in memory only**, with one warning per key. The file is not rewritten because of it; it changes only when a client next saves settings. Startup saves (`unitId`, a default `displayName`) write only the keys they add, merged into the file's parsed contents; the file is re-serialised (formatting is normalised), not kept byte-for-byte, but no stored value changes. The input gain save (`setInputGain`) and plug commissioning persist only their own key the same way; only a `setConfig` save rewrites the whole file. A rejected `setConfig` value is not saved and the sender gets a `serverError` (see "Rejection feedback" above); clients should still enforce these ranges so it rarely happens.

##### Values from older versions

| Key | Accepted on load | Normalised to |
| --- | --- | --- |
| `autoconnectEnabled`, `autoOffEnabled` | any value | `true` if truthy (`true`, `1`, `"true"`), else `false` |
| `defaultVolume`, `autoconnectThreshold`, `autoOffSilenceMinutes`, `autoOffNoiseFloorDb` | numbers or numeric strings | the number |
| `defaultVolume` | any finite number | clamped to 0–100 |
| `autoconnectThreshold` | `0` | `0.002` (what the old `\|\| 0.002` fallback gave); above 1 clamps to 1; negative falls back to the default |
| `autoOffSilenceMinutes` | any finite positive number (0.5 stays 30 s, 1.5 stays 1.5 min, 300 stays 300 min) | kept as stored, no rounding or capping; `0`, a negative or a non-numeric value gives the default 20, as `\|\| 20` did |
| `autoOffNoiseFloorDb` | any finite number, including the old UI's −90…0 | kept as stored |
| `autoOffNoiseFloorDb` / `autoOffSilenceThresholdDb` pair | a floor within 3 dB of, or above, the threshold | kept as stored (the dead band is then narrow, and with the floor at or above the threshold silence auto-off never fires), with one warning to fix it the next time these are edited. The pair is checked with the file's own values merged over the defaults |
| `displayName` | any string | truncated to 64 characters (code points, so an emoji is never split) |
| `defaultInputId`, `defaultOutputIds` | any string / array of strings | kept (no length caps); non-string entries dropped |
| `defaultOutputVolumes` | any | kept as stored (only `setConfig` sanitises it) |
| `allowedHosts` | array of strings | each invalid entry is dropped with its own warning and the valid ones are kept (no 32-entry cap; `_` is allowed); a value that is not an array becomes `[]` |
| `autoOffSilenceThresholdDb`, `autoOffIdleEnabled`, `autoOffIdleMinutes` | strict, as in the previous version | invalid falls back to the default |
| `authMode` | strict: exactly `"off"` or `"required"` (new, so no older value exists); a missing key means `"off"` | any other value (including `"Off"`, `null`, `false`) **fails closed** to `"required"`, with one warning naming the value |

Not accepted by `setConfig` (ignored): `unitId`, `inputGainDb` (use `setInputGain`), `airplay2Enabled`, and the plug fields `turntablePlugEnabled` / `turntablePlugPairingCode`.

`authMode` (v1.1) is accepted only from a session owner whose connection is a paired client: it presented a valid token at its handshake ([`auth.token` or the cookie](#authentication-v11), in either mode), and that client has not been revoked since (checked again when the `setConfig` arrives). From anyone else it is rejected with `Pair this device before changing authentication`, using the rejection feedback above; other keys in the same payload still save. A client therefore pairs first ([`POST /api/pair`](#pairing-post-apipair), open with no window while `authMode` is `off`), reconnects with its token, and then turns auth on. A tokenless connection can never change it either way. When `authMode` changes to `"required"`, the server saves, broadcasts `config` and `status` as usual, then disconnects every connection that is not a paired client; those clients get `connect_error` `unauthorized` when they reconnect, and the owner's connection stays up. Changing it to `"off"` does nothing else. See [Recovering from a lockout](#recovering-from-a-lockout).

### `setAutoconnect`

Toggle the autoconnect state machine. `"listening"` arms autoconnect (enters idle/listening). `"paused"` is a master kill switch — stops all outputs immediately. Requires session ownership.

```json
{ "state": "listening" }
```

## Instance Configuration

BabelPod stores instance configuration in `babelpod.config.json` alongside the server. Configuration persists across restarts and is editable from any client via the `setConfig` event.

### Server to Client

**`config`** — Sent when configuration changes. Also included in the `state` event on connection.

```json
{
  "displayName": "PattyPi",
  "defaultInputId": "plughw:0,0",
  "defaultOutputIds": ["air:Kitchen", "airpair:Living Room"],
  "defaultVolume": 50,
  "defaultOutputVolumes": { "air:Kitchen": 65, "airpair:Living Room": 40 },
  "autoconnectEnabled": true,
  "autoconnectThreshold": 0.01
}
```

`airplay2Enabled` (default `true`, **file-only** — not settable via `setConfig` and not surfaced in any client) selects the AirPlay 2 path (HAP transient pairing + `SETUP` plist) for receivers whose mDNS `features` advertise transient pairing (bit 48: HomePods, Apple TVs). Everything else keeps the legacy RAOP path. HomePod software / tvOS 27 accept a RAOP session (every RTSP request `200 OK`) but never render its audio, so this is required for those receivers; set it to `false` in `babelpod.config.json` only to force RAOP everywhere while debugging.

`defaultOutputVolumes` (v1.1) is a per-speaker default volume map (`{ outputId: 0–100 }`). When autoconnect brings up the default outputs, each speaker comes up at its own level here, falling back to `defaultVolume` for any default speaker without an entry — so the default setup keeps its balance instead of all speakers starting at one number. AirPlay outputs only; the server clamps/rounds values and drops malformed entries on save. Settable via `setConfig` (the web UI Settings shows a slider per default speaker).

## Request origin checks (v1.1)

Every HTTP request and every Socket.IO request (the handshake and each later long-polling request and websocket upgrade, which carry a session id) is checked, and refused with `403` (Socket.IO: `connect_error`) when:

- the `Host` header is not an IPv4/IPv6 literal, `localhost`, any name ending in `.local` (case-insensitive, with or without port), the box's bare `<hostname>`, or an entry in config `allowedHosts` (default `[]`). A DNS-rebinding attacker's Host is their own domain, never `.local`, so this stops DNS rebinding. The `403` body is a plain-text message listing the accepted kinds of Host; it never echoes the request's Host.
- an `Origin` header is present and is not `http(s)://` plus the same host and port as `Host` (including `null`). This stops cross-site WebSocket hijacking.

A missing `Origin` is allowed (native apps don't send one). Behind a reverse proxy, pass the original `Host` through (or add the proxy's name to `allowedHosts`): `Origin` is compared to the `Host` the server sees. While the future provisioning setup mode (captive portal, see `docs/firmware-image.md`) is active, the `Host` check is skipped because the portal answers every name; the `Origin` check still applies. The same-origin web UI and the iOS app are unaffected. Denials are logged at warn level, at most once a minute per reason.

## Authentication (v1.1)

Design: `docs/auth-design.md`. `authMode` in `babelpod.config.json` (`"off"` or `"required"`, default `"off"`) is included in `config` and `state.config`, so clients can see it; it is not secret.

- **`off`** (default): no token is needed and no connection is refused. A connection that sends a valid token (the same `auth.token` or cookie rules, and 128-character cap, as below) is identified as that paired client, which is what lets it change `authMode` with [`setConfig`](#setconfig); an invalid or missing token just connects without one.
- **`required`**: every Socket.IO connection needs a paired client's token, checked after the [Origin and Host checks](#request-origin-checks-v11). The client sends it in the handshake auth payload, `io(url, { auth: { token } })` (Swift: `connect(withPayload: ["token": token])`), or the web UI's browser sends it as the cookie `babelpod_token`. When `auth.token` is present it is used on its own, even if invalid; the cookie is read only when there is no `auth.token`. A missing, unknown or revoked token, a non-string, an empty string, or one longer than **128 characters** (refused before it is hashed) gets `connect_error` with message `unauthorized` and no `state`. A cookie does not bypass the Origin check: a cross-origin handshake carrying a valid cookie is still refused by it. The server never logs a token; it logs the paired client's id and label.

**Before connecting:** the [`_babelpod._tcp` TXT record](#service-discovery) carries `auth=off` or `auth=required`, so a client knows to pair before it connects to a `required` box. Older servers have no `auth` key, which means `off`.

**Unauthenticated in `required` mode:** `GET /` (the web UI page, a static file with no state in it) and `GET /socket.io/socket.io.js` (the Socket.IO client library it loads). Also [`POST /api/pair`](#pairing-post-apipair). There are no other HTTP routes; state and control are only on the Socket.IO connection.

**Paired clients** are listed to every connection in [`clients`](#clients-v11) and removed with [`revokeClient`](#revokeclient-v11). They are stored in `clients.json` in the data directory (`BABELPOD_DATA_DIR`): a SHA-256 hash of each token, never the token, with a label, creation time and last-used time (written at most once a minute, and on shutdown). Entries dropped when the file loads (malformed, a duplicate id, or over the 32-client cap; each with a warning) are gone from the file at its next save, which is the same as revoking them. A `clients.json` that is not valid JSON is moved to `clients.json.corrupt` and no clients are paired; one that cannot be read stops the server, as an unreadable config does. Stale `.clients.json.<pid>.tmp` files from an interrupted write are removed at startup, as for the config, whether the data directory is `BABELPOD_DATA_DIR` or the app directory; only those exact names (and `.babelpod.config.json.<pid>.tmp`) are touched. An install that sets `BABELPOD_DATA_DIR` later has its `clients.json` copied there from the app directory, with the config and Matter storage.

### Recovering from a lockout

If no paired client can connect to an existing install (for example the only paired phone was lost), with a shell on the server either:

- stop the service (`sudo systemctl stop babelpod`), set `"authMode": "off"` in `babelpod.config.json` (in `BABELPOD_DATA_DIR`, or the app directory when that is unset) or delete `clients.json` from the same directory (with no paired clients, a `required` box can only pair through the window below), then start it (`sudo systemctl start babelpod`). Stop it first: the server keeps the client list in memory and writes it back to `clients.json` when it shuts down, so a file deleted while it runs can be restored by a restart; or
- open the pairing window with `sudo systemctl kill --kill-whom=main -s USR2 babelpod` and pair again within 2 minutes.

**A corrupt config does not turn auth off.** If `babelpod.config.json` cannot be parsed or is not a JSON object, it is moved to `babelpod.config.json.corrupt` and defaults are used, but when the unit has paired clients (`clients.json` lists at least one, had entries dropped as malformed when it loaded, or was itself unusable and moved to `clients.json.corrupt`) `authMode` loads as `"required"`, is written to the new config file, and a warning points here; only a missing `clients.json` or one with an empty client list leaves it `"off"`. The same applies when `babelpod.config.json` is missing but `babelpod.config.json.corrupt` is still there (for example the earlier save of `"required"` failed), on every start until a config file exists. Recover with the first step above. A leftover `babelpod.config.json.corrupt` keeps a unit that has had paired clients in `required` until a config file exists, so create or edit `babelpod.config.json` with `{"authMode": "off"}` (a minimal file is accepted), or remove the `.corrupt` file as well.

**Review `allowedHosts` when turning auth on:** entries added to [`allowedHosts`](#setconfig) while auth was `off` (when any session owner could add one) stay in the config after `authMode` becomes `required` and are not re-checked. Look over the list and remove any you did not add.

**Accepted risk:** in `off` mode pairing is open, so any device on the LAN can pair and then, if it is the session owner, turn auth on and lock out every unpaired client. Anyone could already take control in `off` mode, and DIY installs have a shell to recover with the steps above. Firmware images stay `off` until the box's button and provisioning exist.

### Pairing: `POST /api/pair`

A client gets its token here. The request goes through the [Origin and Host checks](#request-origin-checks-v11) first (a bad `Host` or a cross-origin `Origin` gets `403` text/plain, as for every route).

Request: `Content-Type: application/json`, body `{ "label": "Ben's iPhone" }`, at most **1 KB**. `label` is optional; it is cleaned as stored labels are (control characters removed, trimmed, at most 64 characters; empty becomes `"Unnamed client"`).

| Status | When | Body |
|---|---|---|
| `200` | Paired | `{ "id": "<16 hex digits>", "token": "<token>", "label": "<cleaned label>" }` |
| `400` | Not `application/json`, malformed JSON, not a JSON object, or `label` not a string | `{ "error": "..." }` |
| `403` | `authMode` is `required` and the pairing window is closed | `{ "error": "Pairing is closed. Press the button on your AirSpin, then try again." }` |
| `409` | 32 clients are already paired; nothing is written | `{ "error": "Too many paired clients. Remove one in settings first." }` |
| `413` | Body over 1 KB | `{ "error": "The request body is too large." }` |
| `429` | Over the rate limit; `Retry-After` gives the seconds to wait | `{ "error": "Too many pairing requests. Wait a minute, then try again." }` |
| `500` | Anything else (for example the write failed); details are logged, not sent | `{ "error": "Pairing failed." }` |

Every response carries `Cache-Control: no-store`. A `200` also sets the cookie `babelpod_token=<token>` with `Path=/`, `HttpOnly`, `SameSite=Strict` and `Max-Age=315360000` (ten years, with a matching `Expires`); it is not `Secure`, as there is no TLS on the LAN, so the web UI's next Socket.IO handshake is authenticated without its JavaScript seeing the token. Native apps keep the `token` from the body and send it as `auth.token`.

- **Rate limit:** 5 requests a minute in total, from all senders together (not per address: this is a single-owner box, and per-address limits are easy to dodge on a LAN), in both modes. Requests are checked in this order: the 1 KB body limit (`413`), then the body and `label` (`400`), then, in `required` mode, the pairing window (`403`). Only a request that passes all of these counts against the limit (`429` when it is exceeded); it then pairs, or gets `409` or `500`. So `400`, `403`, `413` and `429` answers never use up the limit, and a client waiting for the button cannot lock the route by polling.
- **`authMode` `off`:** pairing is always open, so the web UI and apps can pair ahead of turning auth on. The rate limit and the 32-client cap still apply.
- **`authMode` `required`:** a token is issued only while the **pairing window** is open: 2 minutes from when it is opened; opening it again restarts the 2 minutes. The first successful pairing closes it (one token per opening). The box's button will open it; until that exists, sending the server `SIGUSR2` does (`sudo systemctl kill --kill-whom=main -s USR2 babelpod`; systemd before 252 spells it `--kill-who=main`), logged as `Pairing window open for 2 minutes`. Signal only the main process: plain `systemctl kill` signals every process in the unit, and `arecord` and `aplay` exit on `SIGUSR2`, which stops the audio and, with an input selected, restarts the service, closing the window it just opened. The window's state is not sent to clients yet.
- **Waiting for the button (clients):** a client that gets `403` in `required` mode shows "Press the button on your AirSpin" and repeats the same `POST /api/pair` about every 2 seconds while it keeps getting `403`, stopping after 2 minutes. The web UI and the iOS app both follow this rule.
- **Accepted risk:** the window is first-come on the LAN. Anyone on the network who sends `POST /api/pair` during those 2 minutes gets the token, not necessarily the person who opened it. The new client appears in the paired-client list with its label and creation time, so the owner can spot it and revoke it.
- **Reconnect after pairing:** a Socket.IO connection opened before pairing stays unpaired; pairing does not upgrade it. After a `200`, the client must reconnect (native apps with `auth.token`; the web UI with a new handshake, so the cookie is sent) before `setConfig` `authMode` is accepted from it, and before it would survive auth being turned on. Without the reconnect it gets `Pair this device before changing authentication; not saved.`, and it is disconnected when anyone turns auth on.
- The server logs the label and id of each paired client, never the token.

## Autoconnect

BabelPod can automatically detect audio on the input and route it to configured default speakers. Uses RMS level monitoring with an exponential moving average to distinguish sustained music from transient surface noise.

### Server to Client

**`autoconnect`** — Sent when the autoconnect state changes.

```json
{ "state": "idle" }
```

Valid states: `"paused"`, `"idle"`, `"detecting"`, `"connected"`, `"silence"`

**`rmsLevel`** — Sent at ~4Hz with the current input audio level (0.0-1.0 range).

```json
{ "level": 0.042 }
```

### State Machine

- **paused** — Master kill switch. All outputs stopped. Autoconnect won't trigger.
- **idle** — Armed and listening. Monitoring input RMS level. Outputs disconnected.
- **detecting** — Signal above threshold detected, sustaining for 250ms to filter transient bumps (e.g., table bumps). Uses raw RMS.
- **connected** — Audio routing active. Default outputs connected. Uses smoothed RMS with hysteresis (threshold/4) to avoid flip-flopping during quiet passages.
- **silence** — Silence detected while connected. Outputs disconnect after 5 minutes of sustained silence. Uses smoothed RMS.

The `"listening"` client command enters `idle` (arms autoconnect). The `"paused"` command stops everything immediately. On server restart, state is determined by `config.autoconnectEnabled`.

### Threshold Configuration

- **Phono mode** (with preamp): threshold `0.01` — music at 0.03-0.08 smoothed, surface noise at 0.001-0.002 smoothed
- **Line mode** (no preamp): threshold `0.0005` — much quieter signal

### Extended `state` Event

The `state` event includes config and autoconnect state:

```json
{
  ...existing fields...,
  "config": { ... },
  "autoconnectState": "idle"
}
```

## Per-Output Volume (v1.1)

Each output can carry its own volume independent of the master. The contract is additive over v1:

- **Capability by presence.** Every output object in `state.outputs` and the `outputs` event may include an optional integer `volume` (0–100). Clients enable per-speaker control based on the *presence* of this field on any output; a server without the feature omits it entirely and clients fall back to the single master slider.
- **Which outputs support it.** Only AirPlay outputs (`air:` / `airpair:`) have a software gain knob (via `node_airtunes2` per-device volume), so only they carry `volume`. Local ALSA (`plughw:`) outputs are piped raw to `aplay` with no gain control and omit the field.
- **Per-output volume is the authoritative device gain** (an absolute 0–100 level). `setOutputVolume {id, value}` sets one speaker directly.
- **Master volume follows Apple's group model.** `state.volume` is the *average* of the selected speakers' per-output volumes. `setVolume` shifts every selected speaker by the same delta to reach the requested average, **preserving their relative balance** — so a speaker you set quieter stays proportionally quieter (60 on a stereo pair and 45 on a mini hold their offset when you move the group). When all speakers are equal this is identical to "set all"; balance is only preserved once you've trimmed speakers apart. At the 0/100 rails a clamped speaker's offset compresses (the additive model can't preserve an offset past a rail). Changing one speaker via `setOutputVolume` likewise re-broadcasts `volume` with the new average, and a newly selected speaker joins at the current group level.
- **Events:** `setOutputVolume {id, value}` (client→server, owner-only, clamped/rounded, unknown ids ignored) → applies the gain and broadcasts `outputVolume {id, value}` to all clients. `setVolume` broadcasts `volume` plus one `outputVolume` per shifted speaker.
- **Persistence.** Live per-output volumes are runtime state, like the master `volume` — they survive reconnects (re-read from `state`) but reset on server restart. (This is deliberate: persisting every slider movement to `babelpod.config.json` would hammer the Pi's SD card.) For a setup that should *start* balanced, configure `defaultOutputVolumes` (see [Instance Configuration](#instance-configuration)) — those per-speaker defaults are saved to config and applied each time autoconnect brings the default speakers up.

## Turntable Power & Silence Auto-Off (v1.1)

The turntable can be plugged into a HomeKit-enabled **Matter** smart plug. BabelPod commissions the plug onto its own Matter fabric (multi-admin — it stays paired with Apple Home) and:

- Exposes the plug over the API: `setTurntablePower` / `turntablePower` and `state.turntablePower`.
- Subscribes to the plug's OnOff attribute, so changes made from Apple Home or the physical button are broadcast to all clients. It also reads the state from the plug on every connection, after each command, and every 5 minutes, so a missed report cannot leave auto-off disarmed.
- Retries with backoff if connecting at startup fails, and repeats auto-off after another full window if the power could not be cut.
- Optionally powers the plug **off** after sustained input silence (a record left spinning in the runout groove). The silence detector taps the same RMS pipeline as autoconnect, converts to dBFS (with ~1s smoothing), and fires only after `autoOffSilenceMinutes` of continuous signal in the dead band between `autoOffNoiseFloorDb` and `autoOffSilenceThresholdDb` — the signature of a powered turntable with nothing playing. Louder audio (music) resets the window, so inter-track gaps and quiet passages never trigger; so does a level **below the noise floor**, which means the turntable itself is already off and cutting the outlet would only be an annoyance. After firing it disarms until power returns.
- Also powers the plug **off** after an **idle limit**: while the plug is on and reachable, if the input level has not been at or above `autoOffSilenceThresholdDb` for `autoOffIdleMinutes` (default 30), the plug is cut — regardless of how quiet the line is. This covers a turntable that is powered but stopped, whose line reads the same (about −74 dBFS) as an unpowered one and is therefore invisible to the dead-band rule. The timer starts when the server first learns the plug is on and reachable (at startup, when the plug connects) and restarts whenever the level reaches the threshold, so it never fires during playback. Time only counts while audio is arriving: if the input stalls (no readings for 5 s), both auto-off windows restart rather than counting the gap. It is disabled by `autoOffIdleEnabled: false` or by the master `autoOffEnabled: false`. Both rules cut power through the same privileged path (no session-owner check, ownership unchanged) and log `[auto-off] ...`.

### Setup

**In-app (recommended):** open the web UI Settings → Turntable Power Plug. In Apple Home, open the plug's settings and **Turn On Pairing Mode** to get a fresh setup code, enter it, and Set Up. The server commissions the plug live (no restart) via `setupTurntablePlug`; on success the power control appears. Only one plug is supported.

**File-based (still works):** set `"turntablePlugEnabled": true` and `"turntablePlugPairingCode": "<code>"` in `babelpod.config.json` and restart — the server commissions from the code on boot.

Either way, commissioning credentials persist in `.matter-storage/`, so the code is only needed once; the plug stays paired with Apple Home (multi-admin). The pairing code is a setup secret and is **never broadcast** — it's stripped from the `config` event and `state.config`. A Wi-Fi Matter plug is reachable directly over IP; a Thread-only plug would additionally require a Thread Border Router on the Pi.

### Ownership and automation

`setTurntablePower` is owner-gated like every other client command. Internal automation (the silence auto-off) uses a privileged path that bypasses the session-owner check without changing session ownership — it never emits `session`, only the resulting `turntablePower`/`status` broadcasts.

## Session Ownership

Only one client controls BabelPod at a time. The session model works as follows:

- The first client to connect becomes the owner automatically.
- Additional clients connect as observers and can see all state but cannot make changes.
- A non-owner can call `takeover` to claim control.
- When the owner disconnects, if only one client remains it automatically becomes the owner. Otherwise ownership is released (`session.owner` becomes `null`).
- All clients receive `session` events when ownership changes.

## Service Discovery

BabelPod advertises itself via mDNS/Bonjour as `_babelpod._tcp` on the configured port. Clients can use this to discover servers on the local network without manual configuration. A server started with `BABELPOD_DISABLE_MDNS_ADVERTISE=1` (tests and development; see README) does not advertise, and is reached only by address.

The TXT record carries `id=<unitId>`, the same value as `state.unitId`, so a client can recognise a unit before connecting (and keep recognising it if its display name or IP address changes). Older servers omit the key.

It also carries `auth=off` or `auth=required`, the current `authMode` (see [Authentication](#authentication-v11)): a client that sees `auth=required` pairs before connecting. Older servers omit the key, which means `off`. When a paired owner changes `authMode` with `setConfig`, the server updates the record in place and announces it once with the cache-flush bit, so browsing clients see the new value without waiting for the record to expire. The `auth` key is a hint, not a guarantee: it can be stale for up to the record's TTL (one hour), for example if the in-place update fails. A client must still handle `connect_error` `unauthorized` when the record said `off`, and must not refuse to connect because it said `required` while the client holds a stored token.

On a fresh unit with no saved `displayName` and a stock hostname (`raspberrypi`, `airspin`, `localhost` or empty), the default display name is `AirSpin-XXXX`, where `XXXX` is the last four hex digits of `unitId`, uppercase. Any other hostname is used as before, and a display name set by the user is never replaced.

## Echo Detection

The server broadcasts state changes to all connected clients, including the client that initiated the change. Clients should implement echo detection to avoid feedback loops (e.g., a volume slider snapping back when the server echoes the client's own change). A recommended approach:

1. Track the last value emitted to the server (`lastEmitted`).
2. When a server event arrives, compare against `lastEmitted`.
3. If they match, skip updating the UI (it already reflects the user's action).
4. Reset `lastEmitted` on reconnection and ownership changes.

## Input Gain & Level Meter (v1.1)

A software preamp on the capture stream, for sources that are too quiet (a line-level source measures about −55 dBFS and needs ~42 dB), plus a level meter to set it by.

- **Capability by presence.** Servers with the feature include a numeric `inputGainDb` in `state` (and in `config`). Clients show the gain slider and meter only when it is present.
- **Range and default.** 0 to +42 dB, default 0 dB (unity: audio passes through untouched). Samples are multiplied and hard-clipped at the 16-bit rails, so too much gain distorts; the meter reads `0` dBFS at clipping.
- **Events.** `setInputGain {db}` (client→server, owner-only, non-numbers ignored, clamped to 0–42, rounded to 0.1 dB) → `inputGain {db}` broadcast to all clients, including the sender (use echo detection, like `volume`). `inputLevel {peakDb, rmsDb}` (server→client) is the meter, see above. Clients should treat a missing `inputLevel` stream as "no audio" and let the meter fall to empty.
- **Persistence.** `inputGainDb` is saved to `babelpod.config.json` (it is a setting, not a live level) and applies at server start. It is also visible in the `config` event. It is not an accepted field of `setConfig`; use `setInputGain`. If the debounced write fails, all clients receive `serverError` `Input gain could not be saved.` (the gain stays applied until restart).
- **Where gain is applied.** After the RMS monitor, before the output fan-out, so every output (AirPlay and local) hears the boosted audio. `rmsLevel`, autoconnect, and silence auto-off still measure the **raw, pre-gain** signal, so their dBFS thresholds are unaffected by the gain setting. `inputLevel` is post-gain by design: it shows what the outputs receive.
