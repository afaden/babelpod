const crypto = require('crypto');

/*
  Unit identity. The unit id is broadcast on the LAN (state and mDNS TXT), so
  it is never the raw Pi serial: it is the first 16 hex digits of
  sha256(lowercase serial). Machines without a serial get a random id of the
  same shape, which is persisted in the config.

  The firmware image must derive the unit's default names the same way:
    unitId   = sha256(lowercase serial string) as hex, first 16 characters
    suffix   = last 4 characters of unitId
    display name = `AirSpin-${suffix uppercase}`  (e.g. AirSpin-C3D4)
    hostname     = `airspin-${suffix lowercase}`  (set at first boot)
  The image calls this file so both use one derivation:
    node lib/unitIdentity.js --hostname-suffix [--cpuinfo <path>]
  prints the 4 lowercase hex digits (exit 1 and a message on stderr if the
  machine has no usable serial).

  The unit id is an identifier, not a secret: it is broadcast on the LAN, and
  nothing may authenticate with it. A cloned SD card keeps the old id (two
  units then share one); that is accepted.
*/

// "airspin" is the image's hostname before first boot
const STOCK_HOSTNAMES = ['raspberrypi', 'airspin', 'localhost', ''];

// Raspberry Pi boards report a 16 hex digit `Serial` line in /proc/cpuinfo.
// Returns it lowercased, or null on machines without one (non-Pi dev machines).
function parseCpuSerial(cpuInfoText) {
  const match = /^Serial\s*:\s*([0-9a-fA-F]{16})\s*$/m.exec(cpuInfoText || '');
  if (!match) return null;
  const serial = match[1].toLowerCase();
  // An all-zero serial is a placeholder, not an identity
  return /^0+$/.test(serial) ? null : serial;
}

const UNIT_ID_PATTERN = /^[0-9a-f]{16}$/;

// Unit id for a Pi serial: truncated SHA-256, so the serial itself never leaves the unit.
function deriveUnitId(serial) {
  return crypto.createHash('sha256').update(String(serial).toLowerCase()).digest('hex').slice(0, 16);
}

// Choose the unit id. A persisted id wins so it cannot change if /proc/cpuinfo
// is unreadable later. A persisted raw serial (from before hashing) is replaced
// by its hash. A persisted value that is not 16 lowercase hex digits is
// rejected (`rejectedPersisted`) and re-derived. `shouldPersist` says whether
// the config needs updating. `source` is 'persisted', 'serial' or 'random'
// (no usable serial, so a new random id was generated).
function resolveUnitId({ persistedUnitId, cpuInfoText }) {
  const serial = parseCpuSerial(cpuInfoText);
  const persistedIsValid = typeof persistedUnitId === 'string' && UNIT_ID_PATTERN.test(persistedUnitId);
  if (persistedIsValid && persistedUnitId !== serial) return { unitId: persistedUnitId, source: 'persisted', shouldPersist: false, rejectedPersisted: false };
  const unitId = serial ? deriveUnitId(serial) : generateUnitId();
  return {
    unitId,
    source: serial ? 'serial' : 'random',
    shouldPersist: unitId !== persistedUnitId,
    rejectedPersisted: persistedUnitId !== undefined && persistedUnitId !== null && !persistedIsValid
  };
}

// The 4 characters the image puts in the hostname and the display name.
function hostnameSuffix(unitId) {
  return unitId.slice(-4);
}

// Fallback unit id with the same shape as a Pi serial: 16 random hex digits.
function generateUnitId() {
  return crypto.randomBytes(8).toString('hex');
}

// The image renames the unit to airspin-<last 4 hex of unit id> at first boot;
// that still counts as stock so the display name stays AirSpin-XXXX.
const FIRST_BOOT_HOSTNAME_PATTERN = /^airspin-[0-9a-f]{4}$/;

function isStockHostname(hostname) {
  const normalized = (hostname || '').trim().toLowerCase().replace(/\.local$/, '');
  return STOCK_HOSTNAMES.includes(normalized) || FIRST_BOOT_HOSTNAME_PATTERN.test(normalized);
}

// Stock hostnames are no use for telling units apart, so name the unit after
// the end of its id. Any other hostname is kept as it is.
function defaultDisplayName(hostname, unitId) {
  const cleanHostname = (hostname || '').replace('.local', '');
  if (!isStockHostname(cleanHostname)) return cleanHostname;
  return `AirSpin-${unitId.slice(-4).toUpperCase()}`;
}

module.exports = { hostnameSuffix, parseCpuSerial, deriveUnitId, resolveUnitId, generateUnitId, isStockHostname, defaultDisplayName };

// CLI for the firmware image's first-boot unit
if (require.main === module) {
  const arguments_ = process.argv.slice(2);
  if (arguments_[0] !== '--hostname-suffix') {
    console.error('usage: node lib/unitIdentity.js --hostname-suffix [--cpuinfo <path>]');
    process.exit(2);
  }
  const cpuinfoFlagIndex = arguments_.indexOf('--cpuinfo');
  const cpuinfoPath = cpuinfoFlagIndex === -1 ? '/proc/cpuinfo' : arguments_[cpuinfoFlagIndex + 1];
  let serial = null;
  try {
    serial = parseCpuSerial(require('fs').readFileSync(cpuinfoPath, 'utf8'));
  } catch (error) {
    console.error(`Cannot read ${cpuinfoPath}: ${error.message}`);
    process.exit(1);
  }
  if (!serial) {
    console.error(`No usable CPU serial in ${cpuinfoPath}`);
    process.exit(1);
  }
  console.log(hostnameSuffix(deriveUnitId(serial)));
}
