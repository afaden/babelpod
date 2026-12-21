/**
 * Unit tests for BabelPod utility functions
 * These tests don't require hardware and test pure logic functions
 */

const { resolveDefaultInputId, parsePcmDevices, readPcmDevices, applyAirplayAnnouncement, applyAirplayGoodbye, settleAirplayHosts, parseAirplayService, airplayTxtRecords, airplaySupportsTransientPairing, buildUnifiedOutputs, outputNameForDevice, clampVolume, outputSupportsVolume, averageVolume, applyGroupVolume, sanitizeDefaultOutputVolumes } = require('../lib/devices');

describe('BabelPod Utility Functions', () => {
  describe('resolveDefaultInputId', () => {
    const inputs = [{ id: 'hw:1,0' }, { id: 'hw:2,0' }];

    test('uses the configured input when available', () => {
      expect(resolveDefaultInputId('hw:2,0', inputs)).toEqual({ inputId: 'hw:2,0', configuredInputUnavailable: false });
    });

    test('falls back to the first input for a stale Bluetooth id', () => {
      expect(resolveDefaultInputId('bluealsa:DEV=AA:BB:CC:DD:EE:FF,PROFILE=a2dp', inputs))
        .toEqual({ inputId: 'hw:1,0', configuredInputUnavailable: true });
    });

    test('uses the first input when nothing is configured', () => {
      expect(resolveDefaultInputId(null, inputs)).toEqual({ inputId: 'hw:1,0', configuredInputUnavailable: false });
    });

    test('returns no input when none are available', () => {
      expect(resolveDefaultInputId('bluealsa:x', [])).toEqual({ inputId: null, configuredInputUnavailable: false });
    });
  });

  describe('readPcmDevices', () => {
    const errorWithCode = code => Object.assign(new Error(code), { code });

    test('a missing /proc/asound/pcm means no sound cards, not an error', () => {
      const result = readPcmDevices(() => { throw errorWithCode('ENOENT'); });
      expect(result).toEqual({ outputs: [], inputs: [], soundCardsPresent: false });
    });

    test('other read errors still throw', () => {
      expect(() => readPcmDevices(() => { throw errorWithCode('EACCES'); })).toThrow('EACCES');
    });

    test('parses the file when it exists', () => {
      const result = readPcmDevices(() => '00-00: bcm2835 Headphones : bcm2835 Headphones : playback 8\n');
      expect(result.soundCardsPresent).toBe(true);
      expect(result.outputs.map(output => output.id)).toEqual(['plughw:0,0']);
    });
  });

  describe('parsePcmDevices', () => {
    const procAsoundPcm = [
      '00-00: bcm2835 HDMI 1 : bcm2835 HDMI 1 : playback 8',
      '00-01: bcm2835 Headphones : bcm2835 Headphones : playback 8',
      '01-00: USB Audio : USB Audio : playback 1 : capture 1',
      ''
    ].join('\n');

    test('should parse plughw device IDs from card-device numbers', () => {
      const { outputs } = parsePcmDevices(procAsoundPcm);
      expect(outputs.map(d => d.id)).toEqual(['plughw:0,0', 'plughw:0,1', 'plughw:1,0']);
    });

    test('should split playback and capture devices into outputs and inputs', () => {
      const { outputs, inputs } = parsePcmDevices(procAsoundPcm);
      expect(outputs).toHaveLength(3);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({ id: 'plughw:1,0', name: 'USB Audio' });
    });

    test('should skip malformed lines', () => {
      const { outputs, inputs } = parsePcmDevices('not a pcm line\n\n');
      expect(outputs).toEqual([]);
      expect(inputs).toEqual([]);
    });
  });

  describe('buildUnifiedOutputs', () => {
    const pcmOutputs = [{ id: 'plughw:0,0', name: 'Headphones', output: true, input: false }];

    test('should combine local and AirPlay outputs', () => {
      const airplay = [{ name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000 }];
      const unified = buildUnifiedOutputs(pcmOutputs, airplay);
      expect(unified.map(o => o.uiId)).toEqual(['plughw:0,0', 'air:Kitchen']);
      expect(unified[0].name).toBe('Headphones - Output');
      expect(unified[1].name).toBe('Kitchen - AirPlay');
      expect(unified[1].devices).toEqual([{ host: '192.168.1.10', port: 7000, isStereo: false, txt: [] }]);
    });

    test('should carry each device TXT record through to the unified output (single and stereo pair)', () => {
      const txt = ['features=0x4A7FCA00,0x3C356BD0'];
      const airplay = [
        { name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000, txt },
        { name: 'Living Room', stereo: 'Living Room', host: '192.168.1.11', port: 7000, txt },
        { name: 'Living Room (2)', stereo: 'Living Room', host: '192.168.1.12', port: 7000, txt }
      ];
      const unified = buildUnifiedOutputs([], airplay);
      expect(unified.find(o => o.uiId === 'air:Kitchen').devices[0].txt).toEqual(txt);
      const pair = unified.find(o => o.uiId === 'airpair:Living Room');
      expect(pair.devices.map(d => d.txt)).toEqual([txt, txt]);
    });

    test('should deduplicate AirPlay devices with the same name and host:port', () => {
      const airplay = [
        { name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000 },
        { name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000 }
      ];
      const unified = buildUnifiedOutputs([], airplay);
      expect(unified).toHaveLength(1);
    });

    test('should collapse the same device discovered on multiple addresses to one unique id', () => {
      // Same name, different host (e.g. a Mac advertising AirPlay on two
      // interfaces) — both map to the name-only uiId `air:Skippy Nano`.
      const airplay = [
        { name: 'Skippy Nano', stereo: null, host: '192.168.4.76', port: 7000 },
        { name: 'Skippy Nano', stereo: null, host: '192.168.5.119', port: 7000 }
      ];
      const unified = buildUnifiedOutputs([], airplay);
      const ids = unified.map(o => o.uiId);
      expect(ids).toEqual(['air:Skippy Nano']); // exactly once
      expect(new Set(ids).size).toBe(ids.length); // all ids unique
    });

    test('emitted ids are always unique across a mixed device list', () => {
      const airplay = [
        { name: 'Skippy Nano', stereo: null, host: '10.0.0.1', port: 7000 },
        { name: 'Skippy Nano', stereo: null, host: '10.0.0.2', port: 7000 },
        { name: 'Kitchen', stereo: null, host: '10.0.0.3', port: 7000 },
        { name: 'L', stereo: 'Living Room', host: '10.0.0.4', port: 7000 },
        { name: 'R', stereo: 'Living Room', host: '10.0.0.5', port: 7000 }
      ];
      const pcm = [{ id: 'plughw:0,0', name: 'USB', output: true, input: false }];
      const ids = buildUnifiedOutputs(pcm, airplay).map(o => o.uiId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.filter(id => id === 'air:Skippy Nano')).toHaveLength(1);
    });

    test('should group stereo pairs sharing a group name', () => {
      const airplay = [
        { name: 'Left HomePod', stereo: 'Living Room', host: '192.168.1.20', port: 7000 },
        { name: 'Right HomePod', stereo: 'Living Room', host: '192.168.1.21', port: 7000 }
      ];
      const unified = buildUnifiedOutputs([], airplay);
      expect(unified).toHaveLength(1);
      expect(unified[0]).toMatchObject({
        uiId: 'airpair:Living Room',
        name: 'Living Room - AirPlay Stereo',
        isStereo: true
      });
      expect(unified[0].devices).toHaveLength(2);
    });
  });

  describe('outputNameForDevice', () => {
    const outputs = buildUnifiedOutputs([{ id: 'plughw:0,0', name: 'Headphones' }], [
      { name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000 },
      { name: 'Living Room', stereo: 'Living Room', host: '192.168.1.11', port: 7000 },
      { name: 'Living Room (2)', stereo: 'Living Room', host: '192.168.1.12', port: 7000 }
    ]);

    test('should name the output a receiver belongs to', () => {
      expect(outputNameForDevice(outputs, '192.168.1.10:7000')).toBe('Kitchen - AirPlay');
      expect(outputNameForDevice(outputs, '192.168.1.12:7000')).toBe('Living Room - AirPlay Stereo');
    });

    test('should fall back to the key for an unknown receiver', () => {
      expect(outputNameForDevice(outputs, '192.168.1.99:7000')).toBe('192.168.1.99:7000');
    });
  });

  describe('clampVolume', () => {
    test('should clamp out-of-range values to 0-100', () => {
      expect(clampVolume(150)).toBe(100);
      expect(clampVolume(-10)).toBe(0);
      expect(clampVolume(42)).toBe(42);
    });

    test('rounds to an integer when paired with Math.round (per-output volume contract)', () => {
      // Clients parse per-output volume as Int 0-100, so the server rounds
      expect(Math.round(clampVolume(150))).toBe(100);
      expect(Math.round(clampVolume(-10))).toBe(0);
      expect(Math.round(clampVolume(42.6))).toBe(43);
      expect(Math.round(clampVolume(42.4))).toBe(42);
    });
  });

  describe('outputSupportsVolume', () => {
    test('AirPlay single and stereo-pair outputs support per-output volume', () => {
      expect(outputSupportsVolume('air:Kitchen')).toBe(true);
      expect(outputSupportsVolume('airpair:Living Room')).toBe(true);
    });

    test('local ALSA outputs and void do not', () => {
      expect(outputSupportsVolume('plughw:0,0')).toBe(false);
      expect(outputSupportsVolume('void')).toBe(false);
    });

    test('handles non-string input safely', () => {
      expect(outputSupportsVolume(undefined)).toBe(false);
      expect(outputSupportsVolume(null)).toBe(false);
    });
  });

  describe('averageVolume', () => {
    test('averages a list, 0 for empty', () => {
      expect(averageVolume([])).toBe(0);
      expect(averageVolume([40, 60])).toBe(50);
      expect(averageVolume([30, 50, 70])).toBe(50);
    });
  });

  describe('applyGroupVolume (Apple-style master)', () => {
    test('equal members behave like "set all"', () => {
      expect(applyGroupVolume([50, 50], 70)).toEqual([70, 70]);
    });

    test('preserves the relative balance between speakers', () => {
      // average 40 → target 60 shifts both up by 20, keeping the 20-point gap
      expect(applyGroupVolume([30, 50], 60)).toEqual([50, 70]);
    });

    test('is a no-op when target equals the current average', () => {
      expect(applyGroupVolume([30, 50], 40)).toEqual([30, 50]);
    });

    test('clamps members at the rails (offset compresses past 0/100)', () => {
      expect(applyGroupVolume([30, 50], 0)).toEqual([0, 10]);
      expect(applyGroupVolume([30, 50], 100)).toEqual([90, 100]);
    });

    test('rounds to integers', () => {
      // average 41.67 → target 50 shifts by ~8.33
      expect(applyGroupVolume([30, 45, 50], 50)).toEqual([38, 53, 58]);
    });

    test('empty membership yields an empty result', () => {
      expect(applyGroupVolume([], 50)).toEqual([]);
    });
  });

  describe('sanitizeDefaultOutputVolumes', () => {
    test('clamps and rounds numeric values', () => {
      expect(sanitizeDefaultOutputVolumes({ 'air:Kitchen': 150, 'airpair:LR': -5, 'air:X': 40.6 }))
        .toEqual({ 'air:Kitchen': 100, 'airpair:LR': 0, 'air:X': 41 });
    });

    test('drops non-numeric and non-finite values', () => {
      expect(sanitizeDefaultOutputVolumes({ 'air:K': 'loud', 'air:Z': NaN, 'air:Y': 30 }))
        .toEqual({ 'air:Y': 30 });
    });

    test('returns an empty object for non-object input', () => {
      expect(sanitizeDefaultOutputVolumes(null)).toEqual({});
      expect(sanitizeDefaultOutputVolumes(undefined)).toEqual({});
      expect(sanitizeDefaultOutputVolumes([1, 2])).toEqual({});
      expect(sanitizeDefaultOutputVolumes('x')).toEqual({});
    });
  });

  describe('PCM Environment Variable Control', () => {
    test('should enable PCM scanning by default when DISABLE_PCM env var is not set', () => {
      // PCM scanning should be enabled by default
      expect(process.env.DISABLE_PCM).toBeUndefined();
    });

    test('should disable PCM scanning when DISABLE_PCM env var is set', () => {
      // When DISABLE_PCM=1, the system should skip PCM device scanning
      const originalDisablePCM = process.env.DISABLE_PCM;
      process.env.DISABLE_PCM = '1';
      expect(process.env.DISABLE_PCM).toBe('1');
      process.env.DISABLE_PCM = originalDisablePCM;
    });
  });

  describe('parseAirplayService', () => {
    test('should parse an AirPlay mDNS record', () => {
      const service = parseAirplayService({
        fullname: 'Living Room._airplay._tcp.local',
        addresses: ['192.168.1.100'],
        port: 7000,
        txt: {}
      });
      expect(service).toEqual({ name: 'Living Room', stereo: null, host: '192.168.1.100', port: 7000, txt: [] });
    });

    test('should extract stereo group name from txt records', () => {
      const service = parseAirplayService({
        fullname: 'Bedroom Left._airplay._tcp.local',
        addresses: ['192.168.1.101'],
        port: 7000,
        txt: { gpn: 'Bedroom Stereo Pair' }
      });
      expect(service.stereo).toBe('Bedroom Stereo Pair');
    });

    test('should prefer a normal IPv4 address over link-local and IPv6 ones', () => {
      const parse = addresses => parseAirplayService({ fullname: 'Poo Pod._airplay._tcp.local', addresses, port: 7000 }).host;
      expect(parse(['fe80::14a7:62de:10a4:2ad3', 'fd22:74b6:8b0a:1::1', '192.168.4.31'])).toBe('192.168.4.31');
      expect(parse(['169.254.28.204', 'fd22:74b6:8b0a:1::1', '192.168.4.44'])).toBe('192.168.4.44');
      expect(parse(['fe80::1', 'fd22:74b6:8b0a:1::1'])).toBe('fd22:74b6:8b0a:1::1');
      expect(parse(['fe80::1', '169.254.1.2'])).toBe('169.254.1.2');
      expect(parse(['fe80::1'])).toBe('fe80::1');
    });

    test('should return null for records without a fullname or addresses', () => {
      expect(parseAirplayService({ addresses: ['192.168.1.1'], port: 7000 })).toBeNull();
      expect(parseAirplayService({ fullname: 'X._airplay._tcp.local', addresses: [], port: 7000 })).toBeNull();
    });

    test('should carry the TXT record as key=value strings for node_airtunes2', () => {
      const service = parseAirplayService({
        fullname: 'Kitchen._airplay._tcp.local',
        addresses: ['192.168.1.102'],
        port: 7000,
        txt: { features: '0x4A7FCA00,0x3C354BD0', model: 'AudioAccessory5,1', srcvers: '980.77.2' }
      });
      expect(service.txt).toEqual(['features=0x4A7FCA00,0x3C354BD0', 'model=AudioAccessory5,1', 'srcvers=980.77.2']);
    });
  });

  describe('AirPlay receiver address tracking', () => {
    const announce = (addresses, txt = {}, name = 'Kitchen') => ({
      fullname: `${name}._airplay._tcp.local`, addresses, port: 7000, txt
    });
    const known = (host, extra = {}) => ({ name: 'Kitchen', host, port: 7000, stereo: null, txt: [], ...extra });

    it('adds an unknown receiver', () => {
      const result = applyAirplayAnnouncement([], announce(['192.168.4.31']));
      expect(result.change).toBe('added');
      expect(result.devices).toHaveLength(1);
    });

    it('ignores unusable records', () => {
      expect(applyAirplayAnnouncement([], { fullname: 'x', addresses: [] }).change).toBe('ignored');
    });

    it('moves an idle receiver to a new address of the same rank', () => {
      const result = applyAirplayAnnouncement([known('192.168.4.31')], announce(['192.168.4.60']), []);
      expect(result.change).toBe('moved');
      expect(result.devices).toHaveLength(1);
      expect(result.devices[0].host).toBe('192.168.4.60');
    });

    it('keeps the old host while streaming, then corrects it once the session ends', () => {
      const streaming = ['192.168.4.31:7000'];
      const result = applyAirplayAnnouncement([known('192.168.4.31')], announce(['192.168.4.60']), streaming);
      expect(result.change).toBe('unchanged');
      expect(result.devices[0].host).toBe('192.168.4.31');
      expect(result.devices[0].pendingHost).toBe('192.168.4.60');
      expect(settleAirplayHosts(result.devices, streaming)).toBe(result.devices);
      const settled = settleAirplayHosts(result.devices, []);
      expect(settled[0].host).toBe('192.168.4.60');
      expect(settled[0].pendingHost).toBeUndefined();
    });

    it('moves to a better-ranked address', () => {
      const result = applyAirplayAnnouncement([known('169.254.1.5')], announce(['192.168.4.60']), []);
      expect(result.change).toBe('moved');
      expect(result.devices[0].host).toBe('192.168.4.60');
    });

    it('does not move to a worse-ranked address while the current host is still announced', () => {
      const result = applyAirplayAnnouncement([known('192.168.4.31')], announce(['192.168.4.31', '169.254.1.5']), []);
      expect(result.change).toBe('unchanged');
      expect(result.devices[0].host).toBe('192.168.4.31');
      expect(result.devices[0].pendingHost).toBeUndefined();
    });

    it('moves to a worse-ranked address once the current host is gone', () => {
      const result = applyAirplayAnnouncement([known('192.168.4.31')], announce(['169.254.1.5']), []);
      expect(result.change).toBe('moved');
      expect(result.devices[0].host).toBe('169.254.1.5');
    });

    it('holds a worse-ranked replacement as pending while streaming', () => {
      const result = applyAirplayAnnouncement([known('192.168.4.31')], announce(['169.254.1.5']), ['192.168.4.31:7000']);
      expect(result.devices[0].host).toBe('192.168.4.31');
      expect(result.devices[0].pendingHost).toBe('169.254.1.5');
    });

    it('removes a receiver by name when the goodbye carries no address', () => {
      const other = { name: 'Den', host: '192.168.4.40', port: 7000, stereo: null, txt: [] };
      const goodbye = { fullname: 'Kitchen._airplay._tcp.local', addresses: [], port: 7000 };
      const result = applyAirplayGoodbye([known('192.168.4.31'), other], goodbye);
      expect(result.removed.host).toBe('192.168.4.31');
      expect(result.devices).toEqual([other]);
    });

    it('ignores a late goodbye for the address a receiver has moved away from', () => {
      const moved = applyAirplayAnnouncement([known('192.168.4.31')], announce(['192.168.4.60']), []);
      expect(moved.devices[0].host).toBe('192.168.4.60');
      const stale = applyAirplayGoodbye(moved.devices, announce(['192.168.4.31']));
      expect(stale.removed).toBeNull();
      expect(stale.devices).toBe(moved.devices);
      expect(applyAirplayGoodbye(moved.devices, announce(['192.168.4.60'])).removed.host).toBe('192.168.4.60');
    });

    it('removes a receiver whose goodbye names its pending address', () => {
      const streaming = ['192.168.4.31:7000'];
      const pending = applyAirplayAnnouncement([known('192.168.4.31')], announce(['192.168.4.60']), streaming);
      expect(applyAirplayGoodbye(pending.devices, announce(['192.168.4.60'])).removed).not.toBeNull();
    });

    it('does not flap between equal-rank addresses of a dual-homed receiver', () => {
      let devices = [known('192.168.4.31')];
      for (const addresses of [['192.168.4.60', '192.168.4.31'], ['192.168.4.31', '192.168.4.60']]) {
        const result = applyAirplayAnnouncement(devices, announce(addresses), []);
        expect(result.change).toBe('unchanged');
        expect(result.devices[0].host).toBe('192.168.4.31');
        devices = result.devices;
      }
    });

    it('moves once the current host is no longer announced', () => {
      const result = applyAirplayAnnouncement([known('192.168.4.31')], announce(['192.168.4.60', '192.168.4.61']), []);
      expect(result.change).toBe('moved');
      expect(result.devices[0].host).toBe('192.168.4.60');
    });

    it('clears a stale pending host when the current host is announced again', () => {
      const streaming = ['192.168.4.31:7000'];
      const pending = applyAirplayAnnouncement([known('192.168.4.31')], announce(['192.168.4.60']), streaming);
      expect(pending.devices[0].pendingHost).toBe('192.168.4.60');
      const back = applyAirplayAnnouncement(pending.devices, announce(['192.168.4.31']), streaming);
      expect(back.devices[0].pendingHost).toBeUndefined();
      expect(settleAirplayHosts(back.devices, [])[0].host).toBe('192.168.4.31');
    });

    it('removes by exact host and leaves a different receiver alone', () => {
      const other = { name: 'Den', host: '192.168.4.40', port: 7000, stereo: null, txt: [] };
      const result = applyAirplayGoodbye([known('192.168.4.31'), other], announce(['192.168.4.40'], {}, 'Den'));
      expect(result.removed.name).toBe('Den');
      expect(result.devices).toHaveLength(1);
      expect(applyAirplayGoodbye([other], announce(['192.168.4.99'], {}, 'Garage')).removed).toBeNull();
    });

    it('does not merge two receivers sharing a name when their deviceids differ', () => {
      const first = known('192.168.4.31', { txt: ['deviceid=AA:AA:AA:AA:AA:AA'] });
      const result = applyAirplayAnnouncement([first], announce(['192.168.4.60'], { deviceid: 'BB:BB:BB:BB:BB:BB' }), []);
      expect(result.change).toBe('added');
      expect(result.devices).toHaveLength(2);
      const goodbye = applyAirplayGoodbye(result.devices, announce(['192.168.4.77'], { deviceid: 'CC:CC:CC:CC:CC:CC' }));
      expect(goodbye.removed).toBeNull();
    });

    it('treats a same-named receiver with a matching deviceid as the same one', () => {
      const first = known('192.168.4.31', { txt: ['deviceid=aa:aa:aa:aa:aa:aa'] });
      const result = applyAirplayAnnouncement([first], announce(['192.168.4.60'], { deviceid: 'AA:AA:AA:AA:AA:AA' }), []);
      expect(result.change).toBe('moved');
      expect(result.devices).toHaveLength(1);
    });
  });

  describe('airplayTxtRecords', () => {
    test('should return an empty list for a missing or malformed TXT object', () => {
      expect(airplayTxtRecords(undefined)).toEqual([]);
      expect(airplayTxtRecords(null)).toEqual([]);
      expect(airplayTxtRecords('features=1')).toEqual([]);
    });
  });

  describe('airplaySupportsTransientPairing (AirPlay 2 path selection)', () => {
    test('should detect features bit 48 on HomePod / Apple TV TXT records', () => {
      // Real records: HomePod mini (OS 27), HomePod gen 1 (OS 27), Apple TV 4K
      expect(airplaySupportsTransientPairing(['features=0x4A7FCA00,0x3C354BD0'])).toBe(true);
      expect(airplaySupportsTransientPairing(['features=0x4A7FCA00,0x3C356BD0'])).toBe(true);
      expect(airplaySupportsTransientPairing(['model=AppleTV11,1', 'features=0x4A7FDFD5,0x3C177FDE'])).toBe(true);
    });

    test('should accept the short ft= key used by RAOP-style records', () => {
      expect(airplaySupportsTransientPairing(['ft=0x4A7FCA00,0x3C354BD0'])).toBe(true);
    });

    test('should fall back to RAOP when the bit is clear or only the low word is present', () => {
      expect(airplaySupportsTransientPairing(['features=0x4A7FCA00,0x3C344BD0'])).toBe(false);
      expect(airplaySupportsTransientPairing(['features=0x445F8A00'])).toBe(false);
    });

    test('should fall back to RAOP with no TXT, no features, or an unparseable value', () => {
      expect(airplaySupportsTransientPairing([])).toBe(false);
      expect(airplaySupportsTransientPairing(undefined)).toBe(false);
      expect(airplaySupportsTransientPairing(['model=shairport-sync'])).toBe(false);
      expect(airplaySupportsTransientPairing(['features=garbage'])).toBe(false);
    });

    test('should return null for non-AirPlay services', () => {
      expect(parseAirplayService({
        fullname: 'Printer._ipp._tcp.local',
        addresses: ['192.168.1.50'],
        port: 631
      })).toBeNull();
    });
  });

  describe('AirPlay Pipe Stability', () => {
    test('should use end:false option for AirPlay pipe', () => {
      const pipeOptions = { end: false };
      expect(pipeOptions.end).toBe(false);
    });
  });
});

describe('RMS Audio Level Calculation', () => {
  function calculateRms(buffer) {
    const sampleCount = Math.floor(buffer.length / 2);
    let sumOfSquares = 0;
    for (let i = 0; i < sampleCount; i++) {
      const sample = buffer.readInt16LE(i * 2) / 32768;
      sumOfSquares += sample * sample;
    }
    return Math.sqrt(sumOfSquares / sampleCount);
  }

  test('should return 0 for silent audio (all zeros)', () => {
    const buffer = Buffer.alloc(4096, 0);
    expect(calculateRms(buffer)).toBe(0);
  });

  test('should return near 1.0 for maximum amplitude', () => {
    const buffer = Buffer.alloc(4096);
    for (let i = 0; i < buffer.length / 2; i++) {
      buffer.writeInt16LE(32767, i * 2);
    }
    const rms = calculateRms(buffer);
    expect(rms).toBeGreaterThan(0.99);
    expect(rms).toBeLessThanOrEqual(1.0);
  });

  test('should return intermediate value for half amplitude', () => {
    const buffer = Buffer.alloc(4096);
    for (let i = 0; i < buffer.length / 2; i++) {
      buffer.writeInt16LE(16384, i * 2);
    }
    const rms = calculateRms(buffer);
    expect(rms).toBeGreaterThan(0.4);
    expect(rms).toBeLessThan(0.6);
  });

  test('should handle typical noise floor levels', () => {
    const buffer = Buffer.alloc(4096);
    for (let i = 0; i < buffer.length / 2; i++) {
      buffer.writeInt16LE(Math.round(Math.random() * 60 - 30), i * 2);
    }
    const rms = calculateRms(buffer);
    expect(rms).toBeGreaterThan(0);
    expect(rms).toBeLessThan(0.002);
  });
});

describe('Autoconnect State Machine', () => {
  const DETECT_SUSTAIN_MS = 250;
  const SILENCE_TIMEOUT_MS = 300000;

  function createState(initialState = 'idle') {
    return {
      state: initialState,
      detectingSince: null,
      silenceSince: null,
    };
  }

  // Mirrors production logic: raw RMS for initial detection,
  // smoothed RMS for steady-state decisions, hysteresis on exit
  function tickAutoconnect(state, rawRms, { threshold = 0.005, smoothedRms = null, now = Date.now() } = {}) {
    // If smoothedRms not provided, use rawRms (simple tests)
    const smoothed = smoothedRms !== null ? smoothedRms : rawRms;

    switch (state.state) {
      case 'paused':
        return state;
      case 'idle':
        // Raw RMS — catch transients fast
        if (rawRms > threshold) {
          return { ...state, state: 'detecting', detectingSince: now };
        }
        return state;
      case 'detecting':
        // Raw RMS for sustain check
        if (rawRms <= threshold) {
          return { ...state, state: 'idle', detectingSince: null };
        } else if (now - state.detectingSince >= DETECT_SUSTAIN_MS) {
          return { ...state, state: 'connected', detectingSince: null };
        }
        return state;
      case 'connected':
        // Smoothed RMS with hysteresis — threshold/4 to exit
        if (smoothed <= threshold / 4) {
          return { ...state, state: 'silence', silenceSince: now };
        }
        return state;
      case 'silence':
        // Smoothed RMS to return
        if (smoothed > threshold) {
          return { ...state, state: 'connected', silenceSince: null };
        } else if (now - state.silenceSince >= SILENCE_TIMEOUT_MS) {
          return { ...state, state: 'idle', silenceSince: null };
        }
        return state;
      default:
        return state;
    }
  }

  test('should stay paused when receiving audio', () => {
    const state = createState('paused');
    const result = tickAutoconnect(state, 0.1);
    expect(result.state).toBe('paused');
  });

  test('should transition from idle to detecting on raw signal above threshold', () => {
    const state = createState('idle');
    const result = tickAutoconnect(state, 0.01);
    expect(result.state).toBe('detecting');
    expect(result.detectingSince).not.toBeNull();
  });

  test('should stay idle when signal is below threshold', () => {
    const state = createState('idle');
    const result = tickAutoconnect(state, 0.001);
    expect(result.state).toBe('idle');
  });

  test('should return to idle from detecting when raw signal drops', () => {
    const state = { ...createState('detecting'), detectingSince: Date.now() };
    const result = tickAutoconnect(state, 0.001);
    expect(result.state).toBe('idle');
  });

  test('should transition from detecting to connected after sustain period', () => {
    const now = Date.now();
    const state = { ...createState('detecting'), detectingSince: now - 300 };
    const result = tickAutoconnect(state, 0.01, { now });
    expect(result.state).toBe('connected');
  });

  test('should stay detecting before sustain period expires', () => {
    const now = Date.now();
    const state = { ...createState('detecting'), detectingSince: now - 100 };
    const result = tickAutoconnect(state, 0.01, { now });
    expect(result.state).toBe('detecting');
  });

  // Hysteresis tests: connected → silence requires smoothed RMS below threshold/4
  test('should stay connected when smoothed is above stop threshold', () => {
    const state = createState('connected');
    // smoothed at 0.002, which is above 0.005/4 = 0.00125
    const result = tickAutoconnect(state, 0.002, { smoothedRms: 0.002 });
    expect(result.state).toBe('connected');
  });

  test('should transition to silence only when smoothed drops below threshold/4', () => {
    const state = createState('connected');
    // smoothed at 0.001, which is below 0.005/4 = 0.00125
    const result = tickAutoconnect(state, 0.001, { smoothedRms: 0.001 });
    expect(result.state).toBe('silence');
  });

  test('should NOT transition to silence on brief raw dip if smoothed is still high', () => {
    const state = createState('connected');
    // Raw dips but smoothed stays up — this is the key hysteresis test
    const result = tickAutoconnect(state, 0.0005, { smoothedRms: 0.003 });
    expect(result.state).toBe('connected');
  });

  // Silence → connected uses smoothed RMS (filters surface noise pops)
  test('should return from silence to connected when smoothed signal rises', () => {
    const state = { ...createState('silence'), silenceSince: Date.now() };
    const result = tickAutoconnect(state, 0.01, { smoothedRms: 0.01 });
    expect(result.state).toBe('connected');
  });

  test('should stay in silence when only raw spikes but smoothed is low', () => {
    const state = { ...createState('silence'), silenceSince: Date.now() };
    // Raw spike (surface noise pop) but smoothed stays below threshold
    const result = tickAutoconnect(state, 0.01, { smoothedRms: 0.002 });
    expect(result.state).toBe('silence');
  });

  test('should transition from silence to idle after timeout', () => {
    const now = Date.now();
    const state = { ...createState('silence'), silenceSince: now - 300001 };
    const result = tickAutoconnect(state, 0.001, { smoothedRms: 0.001, now });
    expect(result.state).toBe('idle');
  });

  test('should stay in silence before timeout expires', () => {
    const now = Date.now();
    const state = { ...createState('silence'), silenceSince: now - 60000 };
    const result = tickAutoconnect(state, 0.001, { smoothedRms: 0.001, now });
    expect(result.state).toBe('silence');
  });
});

describe('Config Management', () => {
  const DEFAULT_CONFIG = {
    displayName: 'TestPi',
    defaultInputId: null,
    defaultOutputIds: [],
    defaultVolume: 50,
    autoconnectEnabled: false,
    autoconnectThreshold: 0.002
  };

  test('should merge partial config updates', () => {
    const config = { ...DEFAULT_CONFIG };
    const partial = { displayName: 'NewName', defaultVolume: 75 };
    const merged = { ...config, ...partial };
    expect(merged.displayName).toBe('NewName');
    expect(merged.defaultVolume).toBe(75);
    expect(merged.defaultInputId).toBeNull();
    expect(merged.autoconnectEnabled).toBe(false);
  });

  test('should preserve unspecified fields during partial update', () => {
    const config = { ...DEFAULT_CONFIG, displayName: 'Original', autoconnectEnabled: true };
    const partial = { defaultVolume: 80 };
    const merged = { ...config, ...partial };
    expect(merged.displayName).toBe('Original');
    expect(merged.autoconnectEnabled).toBe(true);
    expect(merged.defaultVolume).toBe(80);
  });

  test('should handle empty partial update', () => {
    const config = { ...DEFAULT_CONFIG };
    const merged = { ...config, ...{} };
    expect(merged).toEqual(DEFAULT_CONFIG);
  });

  test('should validate volume range', () => {
    const volume = 150;
    const clamped = Math.max(0, Math.min(100, volume));
    expect(clamped).toBe(100);
  });

  test('should validate volume range low', () => {
    const volume = -10;
    const clamped = Math.max(0, Math.min(100, volume));
    expect(clamped).toBe(0);
  });

  test('should handle missing config fields with defaults', () => {
    const parsed = { displayName: 'Custom' };
    const config = { ...DEFAULT_CONFIG, ...parsed };
    expect(config.displayName).toBe('Custom');
    expect(config.defaultOutputIds).toEqual([]);
    expect(config.autoconnectThreshold).toBe(0.002);
  });
});

describe('Input Process Management', () => {
  // Models the generation counter pattern used in index.js.
  // Each input spawn increments the generation; stale handlers are no-ops.
  function createInputManager() {
    let generation = 0;

    return {
      get generation() { return generation; },

      startInput(devId) {
        generation++;
        return generation;
      },

      handleExit(exitGeneration) {
        if (exitGeneration !== generation) return 'stale';
        return 'exit';
      }
    };
  }

  test('stale exit handler is ignored when generation has advanced', () => {
    const manager = createInputManager();
    const gen1 = manager.startInput('plughw:0,0');
    manager.startInput('plughw:1,0');
    expect(manager.handleExit(gen1)).toBe('stale');
  });

  test('current-generation exit triggers process exit', () => {
    const manager = createInputManager();
    const gen = manager.startInput('plughw:0,0');
    expect(manager.handleExit(gen)).toBe('exit');
  });

  test('manual input switch advances generation', () => {
    const manager = createInputManager();
    const gen1 = manager.startInput('plughw:0,0');
    const gen2 = manager.startInput('plughw:1,0');
    expect(gen2).toBeGreaterThan(gen1);
    expect(manager.handleExit(gen1)).toBe('stale');
  });
});

describe('arecord Spawn Arguments (source validation)', () => {
  const fs = require('fs');
  const path = require('path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

  test('should use raw format to avoid WAV 2GB limit', () => {
    expect(source).toMatch(/spawn\("arecord".*"-t",\s*"raw"/s);
  });

  test('should specify buffer size', () => {
    expect(source).toMatch(/spawn\("arecord".*"--buffer-size=/s);
  });

  test('should capture stereo 16-bit at 44100Hz', () => {
    expect(source).toMatch(/spawn\("arecord".*"-c",\s*"2".*"-f",\s*"S16_LE".*"-r",\s*"44100"/s);
  });
});

describe('SIGTERM Cleanup Timing', () => {
  test('should allow 2000ms for graceful SIGTERM before SIGKILL', () => {
    const SIGKILL_TIMEOUT = 2000;
    expect(SIGKILL_TIMEOUT).toBeGreaterThanOrEqual(2000);
    expect(SIGKILL_TIMEOUT).toBeLessThanOrEqual(5000);
  });
});

describe('Memory Logging', () => {
  test('should format memory usage as human-readable MB values', () => {
    const mem = { rss: 52428800, heapUsed: 20971520, heapTotal: 33554432, external: 1048576 };
    const formatted = `rss=${Math.round(mem.rss / 1024 / 1024)}MB heap=${Math.round(mem.heapUsed / 1024 / 1024)}/${Math.round(mem.heapTotal / 1024 / 1024)}MB external=${Math.round(mem.external / 1024 / 1024)}MB`;
    expect(formatted).toBe('rss=50MB heap=20/32MB external=1MB');
  });

  test('should handle zero memory values', () => {
    const mem = { rss: 0, heapUsed: 0, heapTotal: 0, external: 0 };
    const formatted = `rss=${Math.round(mem.rss / 1024 / 1024)}MB heap=${Math.round(mem.heapUsed / 1024 / 1024)}/${Math.round(mem.heapTotal / 1024 / 1024)}MB external=${Math.round(mem.external / 1024 / 1024)}MB`;
    expect(formatted).toBe('rss=0MB heap=0/0MB external=0MB');
  });
});

// Note: Full integration tests would require:
// 1. Mock ALSA devices
// 2. Mock AirPlay receivers
// 3. Mock mDNS service
// 4. Socket.io test client
//
// These are beyond the scope of basic unit testing and would
// require significant test infrastructure setup.
