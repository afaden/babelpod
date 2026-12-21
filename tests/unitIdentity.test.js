const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { deriveUnitId, resolveUnitId, parseCpuSerial, generateUnitId, isStockHostname, defaultDisplayName } = require('../lib/unitIdentity');

const piZero2WCpuInfo = [
  'processor\t: 0',
  'BogoMIPS\t: 108.00',
  'Features\t: fp asimd evtstrm crc32 cpuid',
  'CPU implementer\t: 0x41',
  'CPU part\t: 0xd03',
  '',
  'Hardware\t: BCM2835',
  'Revision\t:902120',
  'Serial\t\t: 10000000a1b2c3d4',
  'Model\t\t: Raspberry Pi Zero 2 W Rev 1.0',
  ''
].join('\n');

const nonPiCpuInfo = [
  'processor\t: 0',
  'vendor_id\t: GenuineIntel',
  'model name\t: Intel(R) Core(TM) i7',
  ''
].join('\n');

describe('parseCpuSerial', () => {
  test('reads the serial from Pi Zero 2 W cpuinfo', () => {
    expect(parseCpuSerial(piZero2WCpuInfo)).toBe('10000000a1b2c3d4');
  });

  test('lowercases the serial', () => {
    expect(parseCpuSerial('Serial\t\t: 10000000A1B2C3D4\n')).toBe('10000000a1b2c3d4');
  });

  test('returns null when there is no Serial line', () => {
    expect(parseCpuSerial(nonPiCpuInfo)).toBeNull();
  });

  test('returns null for empty or missing text', () => {
    expect(parseCpuSerial('')).toBeNull();
    expect(parseCpuSerial(undefined)).toBeNull();
  });

  test('returns null for an all-zero-length or malformed serial', () => {
    expect(parseCpuSerial('Serial\t\t: 1234\n')).toBeNull();
    expect(parseCpuSerial('Serial\t\t: zzzzzzzzzzzzzzzz\n')).toBeNull();
  });
});

describe('generateUnitId', () => {
  test('returns 16 lowercase hex digits and differs between calls', () => {
    const first = generateUnitId();
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(generateUnitId()).not.toBe(first);
  });
});

describe('isStockHostname', () => {
  test.each(['raspberrypi', 'RaspberryPi', 'airspin', 'AirSpin', 'localhost', '', undefined])('%p is stock', (hostname) => {
    expect(isStockHostname(hostname)).toBe(true);
  });

  test.each(['airspin-c3d4', 'AirSpin-C3D4', 'airspin-c3d4.local'])('first-boot hostname %p is stock', (hostname) => {
    expect(isStockHostname(hostname)).toBe(true);
  });

  test.each(['airspin-kitchen', 'airspin-c3d', 'airspin-c3d45', 'airspin-zzzz'])('%p is not stock', (hostname) => {
    expect(isStockHostname(hostname)).toBe(false);
  });

  test('a custom hostname is not stock', () => {
    expect(isStockHostname('PattyPi')).toBe(false);
  });
});

describe('defaultDisplayName', () => {
  const unitId = '10000000a1b2c3d4';

  test.each(['raspberrypi', 'raspberrypi.local', 'localhost', ''])('stock hostname %p becomes AirSpin-XXXX', (hostname) => {
    expect(defaultDisplayName(hostname, unitId)).toBe('AirSpin-C3D4');
  });

  test('a first-boot hostname still gives AirSpin-XXXX', () => {
    expect(defaultDisplayName('airspin-c3d4.local', unitId)).toBe('AirSpin-C3D4');
    expect(defaultDisplayName('airspin-kitchen', unitId)).toBe('airspin-kitchen');
  });

  test('keeps a custom hostname', () => {
    expect(defaultDisplayName('PattyPi', unitId)).toBe('PattyPi');
    expect(defaultDisplayName('PattyPi.local', unitId)).toBe('PattyPi');
  });
});

describe('deriveUnitId', () => {
  test('is the first 16 hex digits of sha256 of the lowercase serial', () => {
    const expected = crypto.createHash('sha256').update('10000000a1b2c3d4').digest('hex').slice(0, 16);
    expect(deriveUnitId('10000000a1b2c3d4')).toBe(expected);
    expect(deriveUnitId('10000000A1B2C3D4')).toBe(expected);
  });

  test('is 16 lowercase hex digits', () => {
    expect(deriveUnitId('10000000a1b2c3d4')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('resolveUnitId', () => {
  test('reports where the id came from', () => {
    expect(resolveUnitId({ persistedUnitId: null, cpuInfoText: piZero2WCpuInfo }).source).toBe('serial');
    expect(resolveUnitId({ persistedUnitId: hashedSerial, cpuInfoText: '' }).source).toBe('persisted');
    const fallback = resolveUnitId({ persistedUnitId: null, cpuInfoText: '' });
    expect(fallback.source).toBe('random');
    expect(fallback.unitId).toMatch(/^[0-9a-f]{16}$/);
    expect(resolveUnitId({ persistedUnitId: null, cpuInfoText: 'Serial\t\t: 0000000000000000\n' }).source).toBe('random');
  });

  const hashedSerial = deriveUnitId('10000000a1b2c3d4');

  test('hashes the Pi serial and asks to persist it on first run', () => {
    expect(resolveUnitId({ persistedUnitId: null, cpuInfoText: piZero2WCpuInfo })).toMatchObject({ unitId: hashedSerial, shouldPersist: true });
  });

  test('does not persist again when the stored id already matches', () => {
    expect(resolveUnitId({ persistedUnitId: hashedSerial, cpuInfoText: piZero2WCpuInfo })).toMatchObject({ unitId: hashedSerial, shouldPersist: false });
  });

  test('prefers the persisted id when /proc/cpuinfo is unreadable', () => {
    expect(resolveUnitId({ persistedUnitId: hashedSerial, cpuInfoText: '' })).toMatchObject({ unitId: hashedSerial, shouldPersist: false });
  });

  test('prefers the persisted id over a different serial', () => {
    expect(resolveUnitId({ persistedUnitId: 'abcdef0123456789', cpuInfoText: piZero2WCpuInfo })).toMatchObject({ unitId: 'abcdef0123456789', shouldPersist: false });
  });

  test('replaces a persisted raw serial with its hash', () => {
    expect(resolveUnitId({ persistedUnitId: '10000000a1b2c3d4', cpuInfoText: piZero2WCpuInfo })).toMatchObject({ unitId: hashedSerial, shouldPersist: true });
  });

  test('generates and persists a random id without a serial', () => {
    const result = resolveUnitId({ persistedUnitId: null, cpuInfoText: nonPiCpuInfo });
    expect(result.unitId).toMatch(/^[0-9a-f]{16}$/);
    expect(result.shouldPersist).toBe(true);
  });
});

describe('unit id validation', () => {
  const hashedSerial = deriveUnitId('10000000a1b2c3d4');

  test.each([['corrupt', 'not-a-unit-id'], ['short', 'abc123'], ['uppercase', 'ABCDEF0123456789'], ['numeric', 1234567890123456], ['object', {}]])(
    'a %s stored id is rejected and re-derived', (label, stored) => {
      const result = resolveUnitId({ persistedUnitId: stored, cpuInfoText: piZero2WCpuInfo });
      expect(result).toEqual({ unitId: hashedSerial, source: 'serial', shouldPersist: true, rejectedPersisted: true });
    });

  test('a rejected stored id without a serial becomes a new random id', () => {
    const result = resolveUnitId({ persistedUnitId: 42, cpuInfoText: nonPiCpuInfo });
    expect(result.unitId).toMatch(/^[0-9a-f]{16}$/);
    expect(result).toMatchObject({ shouldPersist: true, rejectedPersisted: true });
  });

  test('a missing stored id is not reported as rejected', () => {
    expect(resolveUnitId({ persistedUnitId: null, cpuInfoText: piZero2WCpuInfo }).rejectedPersisted).toBe(false);
  });

  test('an all-zero serial counts as no serial', () => {
    expect(parseCpuSerial('Serial\t\t: 0000000000000000\n')).toBeNull();
    const result = resolveUnitId({ persistedUnitId: null, cpuInfoText: 'Serial\t\t: 0000000000000000\n' });
    expect(result.unitId).not.toBe(deriveUnitId('0000000000000000'));
    expect(result.unitId).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('isStockHostname case and suffix', () => {
  test.each(['RASPBERRYPI', 'RaspberryPi.local', 'LOCALHOST', 'AIRSPIN', 'AirSpin.local'])('%p is stock', (hostname) => {
    expect(isStockHostname(hostname)).toBe(true);
  });
});

describe('--hostname-suffix command line', () => {
  const script = path.join(__dirname, '..', 'lib', 'unitIdentity.js');
  let directory;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-cpuinfo-')); });
  afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });

  test('prints the 4 lowercase hex digits used by the hostname and display name', () => {
    const cpuinfoPath = path.join(directory, 'cpuinfo');
    fs.writeFileSync(cpuinfoPath, piZero2WCpuInfo);
    const expected = crypto.createHash('sha256').update('10000000a1b2c3d4').digest('hex').slice(0, 16).slice(-4);
    const output = execFileSync(process.execPath, [script, '--hostname-suffix', '--cpuinfo', cpuinfoPath], { encoding: 'utf8' });
    expect(output).toBe(`${expected}\n`);
    expect(expected).toMatch(/^[0-9a-f]{4}$/);
    expect(defaultDisplayName('raspberrypi', deriveUnitId('10000000a1b2c3d4'))).toBe(`AirSpin-${expected.toUpperCase()}`);
  });

  test('fails with a message when there is no usable serial', () => {
    const cpuinfoPath = path.join(directory, 'cpuinfo');
    fs.writeFileSync(cpuinfoPath, nonPiCpuInfo);
    const result = spawnSync(process.execPath, [script, '--hostname-suffix', '--cpuinfo', cpuinfoPath], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('No usable CPU serial');
  });
});
