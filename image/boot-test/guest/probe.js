'use strict';
// Runs as babelpod.service's own sandbox (a copy of the installed unit with only
// ExecStart replaced), so every restriction in the unit applies. Prints
// "PROBE ok|FAIL <name>" lines; exits 1 on any FAIL.
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');
const { spawnSync } = require('child_process');

let failures = 0;
function report(ok, name, detail = '') {
  console.log(`PROBE ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures++;
}
function attempt(action) {
  try { action(); return null; } catch (error) { return error; }
}

// The unit's restrictions are really in force for this process
const status = fs.readFileSync('/proc/self/status', 'utf8');
report(/^NoNewPrivs:\s*1$/m.test(status), 'NoNewPrivs is set');
report(/^Seccomp:\s*2$/m.test(status), 'a seccomp filter is installed');
report(/^CapEff:\s*0+$/m.test(status), 'no effective capabilities');
report(process.getuid() !== 0, 'runs as the service user', `uid ${process.getuid()}`);

// Writable only under /data. Only EROFS proves ProtectSystem=strict: EACCES
// would come from plain file ownership with no sandbox at all.
const writeToData = attempt(() => { fs.writeFileSync('/data/boot-test-probe', 'x'); fs.unlinkSync('/data/boot-test-probe'); });
report(!writeToData, 'can write to /data', writeToData && writeToData.code);
const writeToApplication = attempt(() => fs.writeFileSync('/opt/babelpod/boot-test-probe', 'x'));
report(writeToApplication && writeToApplication.code === 'EROFS', 'cannot write to /opt/babelpod', writeToApplication ? writeToApplication.code : 'the write succeeded');
const writeToEtc = attempt(() => fs.writeFileSync('/etc/boot-test-probe', 'x'));
report(writeToEtc && writeToEtc.code === 'EROFS', 'cannot write to /etc', writeToEtc ? writeToEtc.code : 'the write succeeded');

// ALSA: /proc/asound readable, and a capture and a playback device open under DevicePolicy=closed
const listing = attempt(() => fs.readdirSync('/proc/asound'));
const cards = (() => { try { return fs.readFileSync('/proc/asound/cards', 'utf8'); } catch (error) { return error.code; } })();
report(!listing, '/proc/asound is readable', listing && listing.code);
report(/Dummy/.test(cards), 'the snd-dummy card is listed', cards.trim().split('\n')[0]);
const capture = spawnSync('arecord', ['-D', 'plughw:CARD=Dummy,DEV=0', '-d', '1', '-f', 'S16_LE', '-r', '44100', '-c', '2', '-t', 'raw', '/dev/null'], { encoding: 'utf8' });
report(capture.status === 0, 'arecord opens the capture device', capture.stderr.trim().split('\n').pop());
const playback = spawnSync('aplay', ['-D', 'plughw:CARD=Dummy,DEV=0', '-d', '1', '-f', 'S16_LE', '-r', '44100', '-c', '2', '-t', 'raw', '/dev/zero'], { encoding: 'utf8' });
report(playback.status === 0, 'aplay opens the playback device', playback.stderr.trim().split('\n').pop());

// mDNS: join the multicast groups from inside the sandbox
function joinGroup(type, group, interfaceAddress, send) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type, reuseAddr: true });
    const finish = (error) => { try { socket.close(); } catch (ignored) { /* already closed */ } resolve(error || null); };
    socket.on('error', finish);
    socket.bind(0, () => {
      try {
        socket.addMembership(group, interfaceAddress);
        if (send) { socket.setMulticastTTL(255); socket.send(Buffer.alloc(12), 5353, group, finish); } else finish();
      } catch (error) { finish(error); }
    });
  });
}
(async () => {
  const addresses = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => list.filter((entry) => !entry.internal).map((entry) => ({ name, ...entry })));
  const ipv4 = addresses.find((entry) => entry.family === 'IPv4');
  const ipv6 = addresses.find((entry) => entry.family === 'IPv6' && entry.address.startsWith('fe80'));
  const ipv4Error = ipv4 ? await joinGroup('udp4', '224.0.0.251', ipv4.address, true) : new Error('no IPv4 interface');
  report(!ipv4Error, `joins 224.0.0.251 and sends from ${ipv4 ? ipv4.name : '?'}`, ipv4Error && (ipv4Error.code || ipv4Error.message));
  if (ipv6) {
    const ipv6Error = await joinGroup('udp6', 'ff02::fb', `${ipv6.address}%${ipv6.name}`, false);
    const blocked = ipv6Error && ['EPERM', 'EACCES', 'EAFNOSUPPORT'].includes(ipv6Error.code);
    report(!blocked, `joins ff02::fb on ${ipv6.name}`, ipv6Error ? ipv6Error.code : '');
  } else {
    console.log('PROBE note no IPv6 link-local address in the guest, IPv6 multicast not tried');
  }
  process.exit(failures ? 1 : 0);
})();
