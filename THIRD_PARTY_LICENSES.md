# Third-Party Licenses

Audit of every production dependency (`npm ls --omit=dev --all`, 119 packages, installed with Node on macOS) plus BabelPod's own license. **This table reflects the dependency tree after PR 46 is applied (Bluetooth input removed)**; it was regenerated from `npm ls --omit=dev --all` on that branch. Generated 2026-12-21 from `npm install` at `v2.4.9-babelpod.5` of `airtunes2`. Development dependencies (Jest, jsdom, etc.) are not shipped and are not listed. Operating-system packages on the Raspberry Pi image (ALSA, BlueZ, Node.js itself, and so on) are outside the scope of this file.

## Summary: compatibility with distributing the combined work under AGPL-3.0

**Nothing found that is incompatible, and there are no GPL packages in the production tree** (the only GPL-licensed code is the `aes_utils` C source inside `airtunes2`, GPL-2.0-or-later, covered below). Every production dependency is permissive (MIT, ISC, BSD-3-Clause, Apache-2.0, Unlicense) except `airtunes2`, which is AGPL-3.0 and is the reason the combined work must be offered under AGPL-3.0 with source. Apache-2.0 (matter.js, mdns-js) is compatible with GPL-3.0/AGPL-3.0. There is no GPL-2.0-only, SSPL, proprietary, or field-of-use-restricted code in the production tree.

### Ambiguous or needing attention

1. `bluetoothctl` (and its dependency `node-pty`) was removed with Bluetooth input in PR 46; its missing-license question was removed rather than resolved. The old `strip-ansi@3.0.1` and `ansi-regex@2.1.1` copies that came with it are gone too. The `strip-ansi@6.0.1` and `ansi-regex@5.0.1` copies still in the lock come only from dev dependencies (Jest and similar), so they are not shipped and not listed here.
2. **BabelPod's own license.** `LICENSE.md` is MIT, copyright 2018 Andrew Faden (the upstream fork). `package.json` has no `license` field. MIT code can be included in an AGPL-3.0 combined work, but the MIT notice must be kept, and the combined firmware should state clearly that it is distributed under AGPL-3.0 (for example a short note in `LICENSE.md` or README, and `"license"` in `package.json`). This is a decision for the maintainers; this PR does not change it.
3. **`airtunes2` license string.** `package.json` uses the non-SPDX value `AGPLv3` and the repository LICENSE is the full AGPL-3.0 text (GitHub detects AGPL-3.0). It does not say "or later". Treat it as AGPL-3.0-only unless the author says otherwise.
4. **`airtunes2` native sources carry mixed headers** (details below). Files with Apple's sample-code license are in the package but are **not compiled** on any platform.
5. **Missing license files in a few MIT/Unlicense packages** (`bplist-parser`, `brorand`, `cookie-signature`, `elliptic`, `hash.js`, `hmac-drbg`, `minimalistic-crypto-utils`, `stream-buffers`, `varint`). Each declares its license in `package.json` and the README, and the upstream repositories are standard permissive projects. Copies of the license text are not shipped in the tarball, so a full notices bundle would need to take them from upstream.
6. `axlsign` 1.0.0 ships an MIT LICENSE with a blank copyright holder ("Copyright (c) 2016 "). Harmless.

## `airtunes2` native source files

Checked in `benlachman/node_airtunes2` branch `babelpod` (commit `38b38dd`), `src/`. The release tarball includes the same `src/` directory.

| File | Header | Compiled? |
| --- | --- | --- |
| `CAHostTimeBase.cpp`, `CAHostTimeBase.h`, `CADebugMacros.h` | **Apple Computer sample-code license**: "Copyright 2005 Apple Computer, Inc. All rights reserved" (2004 for `CADebugMacros.h`). Grants "a personal, non-exclusive license, under Apple's copyrights ... to use, reproduce, modify and redistribute" with or without modification, in source and/or binary form, provided that the notice is retained if redistributed unmodified; no patent grant; no endorsement. | **No.** Not in `binding.gyp` `sources` on any OS. Only `coreaudio.cc` includes them. |
| `coreaudio.cc` | No license header. Includes `<AudioToolbox/AudioToolbox.h>` (macOS only) and `CAHostTimeBase.h`. | **No.** Not listed in `binding.gyp`; the per-OS `sources` lists for mac, linux and win are all empty. |
| `aes_utils.c`, `aes_utils.h` | Christophe Devine, 2001-2004, **GPL-2.0-or-later** ("version 2 of the License, or (at your option) any later version"). Compatible with AGPL-3.0 via the "or later" clause. `aes_utils.h` has no header. | **Yes**, on all platforms. |
| `base64.c`, `base64.h` | Kungliga Tekniska Hogskolan (KTH), 3-clause BSD. | **Yes** |
| `codec.cc`, `bindings.cc` | No license header (project code, covered by the repository's AGPL-3.0). | **Yes** |

Result: the Apple-licensed files are present in the source package and tarball but are never built, so they do not end up in the Linux prebuilt addon (`prebuilds/linux-arm64-node-115/airtunes.node`). Apple's license is a permissive "redistribute with or without modification" grant but it is not an OSI license and has a notice-retention condition; since the source is redistributed, their headers must stay intact. If you want the cleanest published source, delete `coreaudio.cc`, `CAHostTimeBase.*` and `CADebugMacros.h` from the fork (nothing on Linux uses them), which is a change to the fork, not this repo.

## Production dependencies

Sorted by license, then name. "Source" is the repository URL from package metadata. The root package, `babelpod` itself, is MIT (see `LICENSE.md`).

| Package | Version | License | Source |
| --- | --- | --- | --- |
| airtunes2 | 2.4.9-babelpod.5 | AGPL-3.0 | https://github.com/benlachman/node_airtunes2 (fork of ciderapp/node_airtunes2) |
| @matter/general | 0.17.9 | Apache-2.0 | https://github.com/matter-js/matter.js |
| @matter/main | 0.17.9 | Apache-2.0 | https://github.com/matter-js/matter.js |
| @matter/model | 0.17.9 | Apache-2.0 | https://github.com/matter-js/matter.js |
| @matter/node | 0.17.9 | Apache-2.0 | https://github.com/matter-js/matter.js |
| @matter/nodejs | 0.17.9 | Apache-2.0 | https://github.com/matter-js/matter.js |
| @matter/protocol | 0.17.9 | Apache-2.0 | https://github.com/matter-js/matter.js |
| @matter/types | 0.17.9 | Apache-2.0 | https://github.com/matter-js/matter.js |
| @project-chip/matter.js | 0.17.9 | Apache-2.0 | https://github.com/matter-js/matter.js |
| long | 4.0.0 | Apache-2.0 | https://github.com/dcodeIO/long.js |
| mdns-js | 1.0.3 | Apache-2.0 | https://github.com/mdns-js/node-mdns-js |
| qs | 6.17.2 | BSD-3-Clause | https://github.com/ljharb/qs |
| inherits | 2.0.4 | ISC | https://github.com/isaacs/inherits |
| minimalistic-assert | 1.0.1 | ISC | https://github.com/calvinmetcalf/minimalistic-assert |
| semver | 7.8.6 | ISC | https://github.com/npm/node-semver |
| setprototypeof | 1.2.0 | ISC | https://github.com/wesleytodd/setprototypeof |
| @noble/curves | 2.5.1 | MIT | https://github.com/paulmillr/noble-curves |
| @noble/ed25519 | 1.7.5 | MIT | https://github.com/paulmillr/noble-ed25519 |
| @noble/hashes | 2.5.1 | MIT | https://github.com/paulmillr/noble-hashes |
| @socket.io/component-emitter | 3.1.2 | MIT | https://github.com/socketio/emitter |
| @types/cors | 2.8.19 | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/node | 26.6.12 | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |
| @types/ws | 8.18.2 | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |
| accepts | 1.3.9 | MIT | https://github.com/jshttp/accepts |
| array-flatten | 1.1.1 | MIT | https://github.com/blakeembrey/array-flatten |
| async | 3.2.6 | MIT | https://github.com/caolan/async |
| axlsign | 1.0.0 | MIT | https://www.npmjs.com/package/axlsign |
| bn.js | 4.12.5 | MIT | https://github.com/indutny/bn.js |
| body-parser | 1.20.9 | MIT | https://github.com/expressjs/body-parser |
| bplist-creator | 0.1.0 | MIT | https://github.com/nearinfinity/node-bplist-creator |
| bplist-parser | 0.3.1 | MIT | https://github.com/nearinfinity/node-bplist-parser |
| brorand | 1.1.0 | MIT | https://github.com/indutny/brorand |
| bytes | 3.1.2 | MIT | https://github.com/visionmedia/bytes.js |
| call-bind-apply-helpers | 1.0.2 | MIT | https://github.com/ljharb/call-bind-apply-helpers |
| call-bound | 1.0.4 | MIT | https://github.com/ljharb/call-bound |
| content-disposition | 0.5.4 | MIT | https://github.com/jshttp/content-disposition |
| content-type | 1.0.5 | MIT | https://github.com/jshttp/content-type |
| cookie | 0.7.2 | MIT | https://github.com/jshttp/cookie |
| cookie-signature | 1.0.7 | MIT | https://github.com/visionmedia/node-cookie-signature |
| cors | 2.8.6 | MIT | https://github.com/expressjs/cors |
| curve25519-js | 0.0.4 | MIT | https://github.com/harveyconnor/curve25519-js |
| debug | 2.6.9 | MIT | https://github.com/visionmedia/debug |
| debug | 3.1.0 | MIT | https://github.com/visionmedia/debug |
| debug | 4.4.3 | MIT | https://github.com/debug-js/debug |
| depd | 2.0.0 | MIT | https://github.com/dougwilson/nodejs-depd |
| destroy | 1.2.0 | MIT | https://github.com/stream-utils/destroy |
| dns-js | 0.2.1 | MIT | https://github.com/mdns-js/node-dns-js |
| dnssd2 | 1.0.0 | MIT | https://github.com/tkurki/dnssd.js |
| dunder-proto | 1.0.1 | MIT | https://github.com/es-shims/dunder-proto |
| ee-first | 1.1.1 | MIT | https://github.com/jonathanong/ee-first |
| elliptic | 6.6.1 | MIT | https://github.com/indutny/elliptic |
| encodeurl | 2.0.3 | MIT | https://github.com/pillarjs/encodeurl |
| engine.io | 6.6.13 | MIT | https://github.com/socketio/socket.io |
| engine.io-parser | 5.2.3 | MIT | https://github.com/socketio/socket.io |
| es-define-property | 1.0.1 | MIT | https://github.com/ljharb/es-define-property |
| es-errors | 1.3.0 | MIT | https://github.com/ljharb/es-errors |
| es-object-atoms | 1.1.2 | MIT | https://github.com/ljharb/es-object-atoms |
| escape-html | 1.0.3 | MIT | https://github.com/component/escape-html |
| etag | 1.8.1 | MIT | https://github.com/jshttp/etag |
| express | 4.22.3 | MIT | https://github.com/expressjs/express |
| finalhandler | 1.3.2 | MIT | https://github.com/pillarjs/finalhandler |
| forwarded | 0.2.0 | MIT | https://github.com/jshttp/forwarded |
| fresh | 0.5.2 | MIT | https://github.com/jshttp/fresh |
| function-bind | 1.1.2 | MIT | https://github.com/Raynos/function-bind |
| get-intrinsic | 1.3.0 | MIT | https://github.com/ljharb/get-intrinsic |
| get-proto | 1.0.1 | MIT | https://github.com/ljharb/get-proto |
| gopd | 1.2.0 | MIT | https://github.com/ljharb/gopd |
| has-symbols | 1.1.0 | MIT | https://github.com/inspect-js/has-symbols |
| hash.js | 1.1.7 | MIT | https://github.com/indutny/hash.js |
| hasown | 2.0.4 | MIT | https://github.com/inspect-js/hasOwn |
| hmac-drbg | 1.0.1 | MIT | https://github.com/indutny/hmac-drbg |
| http-errors | 2.0.1 | MIT | https://github.com/jshttp/http-errors |
| iconv-lite | 0.4.24 | MIT | https://github.com/ashtuchkin/iconv-lite |
| ipaddr.js | 1.9.1 | MIT | https://github.com/whitequark/ipaddr.js |
| js-sha1 | 0.4.1 | MIT | https://github.com/emn178/js-sha1 |
| lodash | 4.18.1 | MIT | https://github.com/lodash/lodash |
| math-intrinsics | 1.1.0 | MIT | https://github.com/es-shims/math-intrinsics |
| media-typer | 0.3.0 | MIT | https://github.com/jshttp/media-typer |
| merge-descriptors | 1.0.3 | MIT | https://github.com/sindresorhus/merge-descriptors |
| methods | 1.1.2 | MIT | https://github.com/jshttp/methods |
| mime | 1.6.0 | MIT | https://github.com/broofa/node-mime |
| mime-db | 1.52.0 | MIT | https://github.com/jshttp/mime-db |
| mime-types | 2.1.35 | MIT | https://github.com/jshttp/mime-types |
| minimalistic-crypto-utils | 1.0.1 | MIT | https://github.com/indutny/minimalistic-crypto-utils |
| ms | 2.0.0 | MIT | https://github.com/zeit/ms |
| ms | 2.1.3 | MIT | https://github.com/vercel/ms |
| negotiator | 0.6.5 | MIT | https://github.com/jshttp/negotiator |
| object-assign | 4.1.1 | MIT | https://github.com/sindresorhus/object-assign |
| object-inspect | 1.14.0 | MIT | https://github.com/inspect-js/object-inspect |
| on-finished | 2.4.2 | MIT | https://github.com/jshttp/on-finished |
| parseurl | 1.3.3 | MIT | https://github.com/pillarjs/parseurl |
| path-to-regexp | 0.1.13 | MIT | https://github.com/pillarjs/path-to-regexp |
| proxy-addr | 2.0.8 | MIT | https://github.com/jshttp/proxy-addr |
| python-struct | 1.1.3 | MIT | https://github.com/danielgindi/node-python-struct |
| qap | 3.3.1 | MIT | https://github.com/rootslab/qap |
| range-parser | 1.2.1 | MIT | https://github.com/jshttp/range-parser |
| raw-body | 2.5.3 | MIT | https://github.com/stream-utils/raw-body |
| safe-buffer | 5.2.1 | MIT | https://github.com/feross/safe-buffer |
| safer-buffer | 2.1.2 | MIT | https://github.com/ChALkeR/safer-buffer |
| send | 0.19.2 | MIT | https://github.com/pillarjs/send |
| serve-static | 1.16.3 | MIT | https://github.com/expressjs/serve-static |
| side-channel | 1.1.1 | MIT | https://github.com/ljharb/side-channel |
| side-channel-list | 1.0.1 | MIT | https://github.com/ljharb/side-channel-list |
| side-channel-map | 1.0.1 | MIT | https://github.com/ljharb/side-channel-map |
| side-channel-weakmap | 1.0.2 | MIT | https://github.com/ljharb/side-channel-weakmap |
| socket.io | 4.8.4 | MIT | https://github.com/socketio/socket.io |
| socket.io-adapter | 2.5.9 | MIT | https://github.com/socketio/socket.io |
| socket.io-parser | 4.2.8 | MIT | https://github.com/socketio/socket.io |
| statuses | 2.0.2 | MIT | https://github.com/jshttp/statuses |
| toidentifier | 1.0.1 | MIT | https://github.com/component/toidentifier |
| type-is | 1.6.18 | MIT | https://github.com/jshttp/type-is |
| undici-types | 8.9.0 | MIT | https://github.com/nodejs/undici |
| unpipe | 1.0.0 | MIT | https://github.com/stream-utils/unpipe |
| utils-merge | 1.0.1 | MIT | https://github.com/jaredhanson/utils-merge |
| varint | 6.0.0 | MIT | https://github.com/chrisdickinson/varint |
| vary | 1.1.2 | MIT | https://github.com/jshttp/vary |
| ws | 8.23.4 | MIT | https://github.com/websockets/ws |
| big-integer | 1.6.52 | Unlicense | https://github.com/peterolson/BigInteger.js |
| stream-buffers | 2.2.0 | Unlicense | https://github.com/samcday/node-stream-buffer |

Counts: MIT 101, Apache-2.0 10, ISC 4, BSD-3-Clause 1, Unlicense 2, AGPL-3.0 1.

## How this was produced

```
npm install
npx license-checker-rseidelsohn --production --json
npm ls --omit=dev --all --json   # cross-checked: same 119 packages
```

Git and tarball dependencies (`airtunes2`) were checked by reading their `package.json` and LICENSE files directly. `mdns-js`, `dns-js`, `axlsign` and `curve25519-js` resolve from the npm registry in this tree and were checked the same way (Apache-2.0, MIT, MIT, MIT). Note that `npm install` on Linux may resolve optional or platform-specific packages differently.
