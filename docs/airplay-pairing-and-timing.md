# AirPlay pairing (PIN / password receivers) and PTP timing

Investigation only; no code changed. Checked 2026-12-21.

Claim tags: **[code]** from our code (fork `benlachman/node_airtunes2` branch `babelpod`, head `38b38ddd43b66dfec6b03d7e691e40d8217487dd` as of 2026-12-21, which is the commit every fork line reference below points at; or this repo), **[src]** from a third-party source (URL given), **[est]** my estimate.

## Summary

| Topic | Recommendation | Effort |
| --- | --- | --- |
| Answer receiver event-channel requests (new, see 2.1) | Cheap first experiment; confirm with a soak test on an Apple TV. | S |
| PIN / on-screen-code receivers | Build it: prompt in both clients, submit event, persist keys per receiver. | M |
| Password receivers (RAOP digest) | Same UI, cheaper: no persistence. | S on top of PIN |
| HomeKit "Only people sharing this home" | Not achievable. Show a clear "not supported" message. | S |
| PTP timing | Do not build now. Revisit only if the event-channel fix does not hold an Apple TV for 30+ minutes. | L |

## 1. PIN and password receivers

### 1.1 What the fork does today

- **Detection.** `lib/device_airtunes.js:98-132` reads the TXT `flags` bitfield: bit 7 = password required, bit 3 = PIN required, bit 9 = one-time pairing. Password sets `needPassword`; PIN or one-time pairing sets `needPin`. Anything with none of these is treated as transient. Sonos is forced to `needPin` (`device_airtunes.js:130`). **[code]**
- **PIN start.** When `needPassword || needPin`, the RTSP client starts in `PAIR_PIN_START` (`lib/rtsp.js:176`). With `needPin` it POSTs `/pair-pin-start`, which makes the TV display the code (`rtsp.js:579-586`). With only `needPassword` and no stored password it emits `need_password` (`rtsp.js:599`). **[code]**
- **Submitting the code.** `Client.setPasscode()` (`rtsp.js:283-287`) stores the code as `password` and jumps to `PAIR_SETUP_1` (AirPlay 2) or `PAIR_PIN_SETUP_1` (legacy SRP). It is exposed as `AirTunes.setPasscode(deviceKey, passcode)` (`lib/index.js:117`). **[code]**
- **Signal to the app.** `device_airtunes.js:228` re-emits `need_password` as `device status`. **[code]**
- **What BabelPod does with it: nothing.** `index.js` only listens for `device` status `stopped` (`index.js:175`), never `need_password`, and never calls `setPasscode`. The receiver waits for a code until it times out, which is the "fails silently" symptom. BabelPod also only enters the AirPlay 2 path when the receiver advertises transient pairing, feature bit 48 (`lib/devices.js:177-190`). **[code]**
- **Long-term keys are not persisted.** Each session generates a fresh `pairingId` (`crypto.randomUUID()`, `rtsp.js:569`), a fresh Ed25519 key (`randomPrivateKey()`, `rtsp.js:727`) and a fresh `seed`. After `PAIR_SETUP_3` they live only in `this.credentials` and `this.privateKey` (`rtsp.js:1538-1545`), and are dropped in cleanup (`rtsp.js:392`). So a PIN receiver would ask for a new code on every connection. `lib/homekit/credentials.js` has `parse()`/`toString()` for a string form, but nothing calls them to write to disk. **[code]**
- **Pair-verify already exists.** `PAIR_VERIFY_HAP_1/2` (`rtsp.js:764-812`) run after pair-setup, and sign with `this.privateKey`. The "skip setup, only verify" path is half built; it needs the saved key, `pairingId` and the receiver's identifier and public key. I did not test whether any receiver accepts it. **[code]** / **[est]**

### 1.2 What a BabelPod flow would need

1. **Server to client:** `pairingRequested` `{ outputId, name, kind: 'pin' | 'password', attempt }`, sent to all clients when the fork reports `need_password` and BabelPod is waiting. This is a new event, so per the repo workflow it needs sign-off and an `API.md` entry. Event naming follows the noun convention.
2. **Client to server:** `setPairingCode` `{ outputId, code }`, session owner only like other control events. The server calls `airtunes.setPasscode(deviceKey, code)`.
3. **Failure:** a `serverError` on wrong code or timeout. Receivers rate-limit; the fork already parses `BackOff` (`rtsp.js:1465-1470`), so surface it.
4. **UI:** a code dialog in `index.html` and in the iOS app (feature parity rule). The TV shows a 4-digit code (Apple TV) or the user types a password.
5. **Persistence.** Per receiver, keyed by the receiver's device id TXT value (stable across IP changes), storing `{ pairingId, privateKey, receiverIdentifier, receiverPublicKey }`. Store in a `.airplay-pairings/` directory next to `.matter-storage/` (`index.js:615`), one file per receiver, mode `0600`, directory `0700`, under `BABELPOD_DATA_DIR` (`/data` on the firmware image, `docs/firmware-image.md:62`; the app directory otherwise), gitignored, never included in `config` or `state` broadcasts (same rule as the Matter pairing code). The fork needs an option to load and save these. **[est]** Without persistence the flow works, but the user re-enters a code every time speakers are selected, which is poor for a living-room appliance.
6. **Key handling.** The Ed25519 private keys would be stored in plaintext, mode 0600, under `/data`. That is accepted on the Pi. A factory reset wipes `/data`, so every PIN receiver asks for a code again afterwards.
7. **Forget this speaker.** A `forgetPairing` action (see API design) deletes that receiver's file and ends any session. Re-pairing replaces the stored key with a new one. The receiver may keep the old pairing entry until someone removes it on the receiver's side; I do not know whether tvOS or HomePod shows or limits such entries. **[unverified]**
8. **Tests:** every new event needs API test coverage, as with the rest of the API.

Password receivers (RAOP, digest auth, `rtsp.js:1272-1301`) need no key storage, only a saved password. Treat the password as a secret with the same 0600 rule.

### 1.3 "Only people sharing this home"

- Receivers with HomeKit access control set the TXT record `acl=1`. pyatv treats that as pairing disabled: "only devices belonging to the same home (not supported by pyatv)" (`pyatv/protocols/airplay/utils.py:266-269`, pyatv `b277a4c`, 2026-06-19). **[src]** https://github.com/postlund/pyatv/blob/b277a4c8222ecdcbaab8a24e3e713ca44765adb4/pyatv/protocols/airplay/utils.py, checked 2026-12-21. That `acl=1` means "home members only" is pyatv's code comment; I found no Apple documentation, so treat the exact meaning as **unverified**.
- Feature bit 46 is `SupportsHKPairingAndAccessControl` (same file, line 86). **[src]**
- Joining a home needs a HomeKit identity authorised by the home's owner through Apple's iCloud-backed home membership. I found no open-source sender (pyatv, OwnTone, node_airtunes2) that does this. I could not find an Apple document describing it, so this is **unverified** beyond "no known non-Apple implementation". **[est]**
- Recommendation: detect `acl=1` and show "This speaker only accepts devices in its Home. Change Speaker Access to Anyone on the Same Network in the Home app." Do not try to work around it.

## API design (not implemented, needs Ben's sign-off)

Follows `API.md` conventions: wrapped payloads, server-to-client nouns, client-to-server `set` verbs, session owner only, errors via `serverError`.

| Event | Direction | Payload |
| --- | --- | --- |
| `pairingRequested` | server to all clients | `{ outputId: "air:...", name: "Living Room TV", kind: "pin" \| "password", attempt: 1 }` |
| `setPairingCode` | client to server (owner) | `{ outputId: "air:...", code: "1234" }` |
| `forgetPairing` | client to server (owner) | `{ outputId: "air:..." }` |

- `pairingRequested` means "the receiver is waiting; show a code dialog". Clients show one dialog per `outputId` and close it on the next `output` broadcast that includes that id, or on `serverError`. A client that connects later gets it through `state` (a `pendingPairing` field), so late joiners are not stuck. The server never echoes the code back.
- `setPairingCode`: `code` must be a string of 4 to 8 digits (PIN) or any non-empty string up to 64 characters (password); anything else is ignored. Unknown `outputId`, or an output not awaiting a code, is ignored. Not echoed and not logged.
- `forgetPairing`: deletes the stored key for that receiver and releases it if active. The server answers with `status` (`"Forgot <name>"`).
- **Server-side limits:** the server caps attempts itself, whatever the clients do: at most 3 codes per receiver per pairing request, then a cool-down that honours the receiver's `BackOff`. Once client tokens exist (`docs/auth-design.md`), `setPairingCode` and `forgetPairing` require an authenticated owner.
- Errors, all `serverError` with a `message`: wrong code (`"<name>: wrong code, try again"`, then a new `pairingRequested` with `attempt` + 1, at most 3), receiver rate-limit (`"<name>: too many attempts, try again in N s"`, from the TLV `BackOff` the fork already parses), and no answer within 60 s (`"<name>: pairing timed out"`).
- Adding fields to `state` and new events is additive, not a breaking change, but the repo workflow still asks for discussion before API changes. The iOS app must get the same dialogs.

## 2. PTP timing

### 2.1 What the evidence says about the tvOS 27 drop

- Roon community thread, Oct 14 to Nov 9, 2026: one poster, "benjamin" (staff status not confirmed), says the Apple TV "sometimes sends" a request on the AirPlay event connection about a minute into a session, and ends the session about 30 s after it goes unanswered. The same poster says PTP would not change the outcome. A different staff post says only that changes are in Early Access. The "fix works" report came from the original poster, not from Roon. **[src, secondary only]** https://community.roonlabs.com/t/apple-tv-airplay-disconnection-after-92s-on-tvos-27-ref-pyrtlh/326789, checked 2026-12-21. The cause is a forum claim; I found no Apple documentation or packet capture of our own.
- Our fork opens the event socket and discards everything: `this.eventsocket.resume(); // receiver events are not used` (`lib/rtsp.js:1030-1033`). It never replies. **[code]**
- pyatv answers every request on the event channel with `200 OK`, echoing `CSeq` and `Server`, plus `Audio-Latency: 0` (`pyatv/protocols/airplay/channels.py:60-97`, pyatv `b277a4c`). **[src]** https://github.com/postlund/pyatv
- HomePods on OS 27.0 and 27.2.1 have streamed 75+ minutes for us over NTP. **[user report, not re-verified]**

So an unanswered event request is a plausible cause, but only on secondary evidence. It is cheap to test and does not need PTP.

**Encryption.** Replies on the event channel must be encrypted with the event channel's own keys, not the control-channel keys. pyatv derives them from the pair-verify shared secret with salt `Events-Salt` and infos `Events-Read-Encryption-Key` (outgoing) and `Events-Write-Encryption-Key` (incoming) (`pyatv/protocols/raop/protocols/airplayv2.py:21-23`, `:88-95`; `pyatv/auth/hap_channel.py:79-97`). **[src]** The fork already derives the same pair as `event_credentials` (`rtsp.js:1037-1055`; its `writeKey` uses the `...Read...` label, matching pyatv's outgoing key), but only from the transient-pairing session key `this.srp.computeK()`, and nothing reads or writes the socket with them. **[code]** For non-transient pairing the keys would come from pair-verify instead; not checked.

### 2.2 What AirPlay 2 PTP involves

- shairport-sync (receiver) uses a companion daemon, nqptp, which "monitors timing data from PTP clocks it sees on ports 319 and 320", is "not a PTP clock", needs exclusive use of both ports, and gets them on Linux via systemd `AmbientCapabilities`. **[src]** https://github.com/mikebrady/nqptp
- nqptp follows the sender's clock. For a sender, the clock role is opposite: libairptp's README says its daemon airptpd "is designed to always become master clock, which a sender like OwnTone needs, while nqptp wants to become slave". **[src]** https://github.com/owntone/libairptp, `README.md`, `56a54e6`.
- libairptp binds ports 319/320 itself and fails without privileges or with several instances; airptpd exists to share one clock between instances. **[src]** same README.
- Receivers advertise PTP support in feature bit 41 (`SupportsPTP`). **[src]** OwnTone `src/outputs/airplay.c:458`; pyatv `pyatv/protocols/airplay/utils.py:82`.

### 2.3 What pyatv and OwnTone do today

| Project | Timing | Evidence |
| --- | --- | --- |
| pyatv | NTP only for audio streaming. `"timingProtocol": "NTP"` in the RAOP AirPlay 2 SETUP, `"None"` in the AirPlay session setup. No PTP code. | `pyatv/protocols/raop/protocols/airplayv2.py:61`, `.../airplay/ap2_session.py:124` (pyatv `b277a4c`, 2026-06-19) |
| OwnTone | PTP when the receiver has bit 41 and PTP is not disabled (`ptp_disable` per-device setting); otherwise NTP. Falls back to NTP-only if its PTP daemon cannot start. | `src/outputs/airplay.c:4660`, `:4935-4939` (owntone-server `69975f7`, 2026-12-20) |

OwnTone's PTP SETUP sends `timingProtocol: "PTP"`, plus `timingPeerInfo` (our UUID, `DeviceType`, `ClockID`, `SupportsClockPortMatchingOverride`, `Addresses`) and a `timingPeerList` (`airplay.c:1096-1114`, `:3305-3334`). It also sends a `SETPEERS` request, or `SETPEERSX` for receivers that support it (`airplay.c:3210-3260`). It reads the receiver's `timingPeerInfo` back and registers it as a slave in its PTP daemon (`airplay.c:3698-3743`). **[src]** https://github.com/owntone/owntone-server

Both are GitHub clones I read locally on 2026-12-21; line numbers are for those commits.

### 2.4 Size of adding PTP to the fork

- libairptp is about 2,160 lines of C in `src/` (`wc -l`), of which `ptp_msg_handle.c` is about 1,030. **[src]** https://github.com/owntone/libairptp `56a54e6`. A JS port would be smaller than that but is not trivial.
- Work items **[est]**:
  - UDP sockets on 319 (event) and 320 (general), IPv4, multicast group handling or unicast to peers.
  - IEEE 1588 messages: Announce, Sync, Follow_Up, Delay_Req/Delay_Resp, plus Signaling as libairptp uses. As master we send Announce and Sync, and answer Delay_Req.
  - A stable 64-bit clock id, and a monotonic clock shared with the RTP timestamps. `lib/monotonic_clock.js` already exists.
  - SETUP changes: `timingProtocol: 'PTP'`, `timingPeerInfo`, `timingPeerList`, `SETPEERS`/`SETPEERSX`; today the fork sends NTP plus a `timingPort` (`rtsp.js:927-931`).
  - Dropping the per-session NTP socket (`rtsp.js:939-968`) for PTP receivers.
- Can it run beside NTP? OwnTone does exactly this, choosing per receiver from bit 41. In the fork the choice is per session in SETUP, so yes. All PTP receivers would share one process-wide clock; NTP receivers keep their own sockets. **[est]**
- Total: roughly 1 to 2 weeks including live testing against HomePods. **[est]**

### 2.5 Pi Zero 2 W considerations

- Ports 319/320 are privileged. Options: `AmbientCapabilities=CAP_NET_BIND_SERVICE` in `babelpod.service` (nqptp's approach), `setcap` on the node binary (affects all Node use on the Pi), or an iptables redirect to high ports (but receivers send to 319/320 and may use the source port, so redirect needs testing). The service unit change also needs `sudo cp` and `daemon-reload` on the Pi. **[est]**; the capability approach is **[src]** nqptp README.
- CPU: PTP traffic is a few packets per second per peer, small beside the 0.65 ms per audio packet budget in CLAUDE.md. **[est]** Clock-offset estimation under a loaded Wi-Fi link could be the real risk, not CPU.
- Memory: negligible. **[est]**

### 2.6 How to verify

- **CI:** shairport-sync with AirPlay 2 plus nqptp in a container as receiver. It exercises the PTP exchange and SETUP shape, but it is not Apple firmware and does not model tvOS behaviour. It would also be a useful receiver for a pair-verify test. **[est]**
- **Real hardware:** an Apple TV on tvOS 27 (when Ben allows it) and the HomePods, for a 30 to 60 minute soak, checking the session survives past 90 s. No Pi access was used for this write-up.
- For the event-channel fix: the same soak on the Apple TV is the only meaningful test; unit tests can cover that the fork answers a request with `200 OK`.

## 3. Recommendation and effort

1. **Event-channel replies in the fork: S** (about half a day plus a fork release per CLAUDE.md steps). Answer each request with `200 OK`, echoing `CSeq`, as pyatv does. Needs the event socket's frames decrypted and the reply encrypted with `event_credentials` (see 2.1). Test on the Apple TV soak first.
2. **PIN/code flow: M** (about 3 to 5 days): `pairingRequested` / `setPairingCode` events, `API.md`, web and iOS dialogs, key persistence in the fork plus a new fork release, tests. Password-only receivers are a small subset. Needs an API-change discussion first.
3. **`acl=1` message: S.** Pure UI/status, can ship with item 2 or alone.
4. **PTP: L** (1 to 2 weeks, **[est]**). Skip for now.

**What would change this:**

- If the Apple TV still drops after the event-channel fix, PTP moves up, though a forum poster says it would not help.
- If Apple starts requiring PTP for HomePods, or other tvOS/HomePod versions fail on NTP, PTP becomes mandatory.
- If an Apple TV on tvOS 27 refuses PIN pair-setup the way we implement it, PIN work waits on a fork fix; I could not test this.
- If real users do not have PIN or password receivers, drop item 2 and keep only the message.
