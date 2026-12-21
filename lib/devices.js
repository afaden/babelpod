/*
  Pure device-list helpers used by the server (index.js) and unit tests.
  No I/O here — callers read /proc/asound/pcm, mDNS records, etc. and pass
  the raw data in.
*/

// Parse the contents of /proc/asound/pcm into input/output device lists.
function parsePcmDevices(text) {
  const lines = text.split('\n').filter(line => line.trim() !== '');
  const all = lines.map(line => {
    const parts = line.split(':');
    if (parts.length < 3) return null;
    const deviceName = parts[2].trim();
    const deviceId = "plughw:" + parts[0].split("-").map(x => parseInt(x, 10)).join(",");
    return {
      id: deviceId,
      name: deviceName,
      output: parts.some(t => t.includes("playback")),
      input: parts.some(t => t.includes("capture"))
    };
  }).filter(Boolean);
  return {
    outputs: all.filter(d => d.output),
    inputs: all.filter(d => d.input)
  };
}

// Parse an mDNS _airplay._tcp service record into a device descriptor,
// or null if the record is not a usable AirPlay service.
function parseAirplayService(data) {
  if (!data.fullname || !data.addresses?.length) return null;
  const match = /(.*)\._airplay\._tcp\.local/.exec(data.fullname);
  if (!match || match.length < 2) return null;
  return {
    name: match[1],
    stereo: data.txt?.gpn || null,
    host: data.addresses[0],
    port: data.port,
    txt: airplayTxtRecords(data.txt)
  };
}

// Flatten an mDNS TXT record object into the `key=value` string list that
// node_airtunes2 reads receiver capabilities from.
function airplayTxtRecords(txt) {
  if (!txt || typeof txt !== 'object') return [];
  return Object.entries(txt).map(([key, value]) => `${key}=${value}`);
}

// Whether a receiver's TXT records advertise AirPlay 2 with transient pairing
// (features bit 48). That is the mode node_airtunes2's AirPlay 2 flow uses,
// and since HomePod software / tvOS 27 it is the only path HomePods and Apple
// TVs still render audio on — they accept a legacy RAOP session but stay
// silent. Receivers without the bit (older receivers, shairport-sync, no TXT
// yet) keep the RAOP path.
function airplaySupportsTransientPairing(txt) {
  const record = (txt || []).find(entry => /^(features|ft)=/.test(entry));
  if (!record) return false;
  const words = record.slice(record.indexOf('=') + 1).split(',');
  try {
    const low = BigInt.asUintN(32, BigInt(words[0]));
    const high = words.length > 1 ? BigInt.asUintN(32, BigInt(words[1])) : 0n;
    return (((high << 32n) | low) & (1n << 48n)) !== 0n;
  } catch {
    return false;
  }
}

// Organize available outputs into a single list for clients.
// Deduplicates AirPlay devices by name+host:port and groups stereo pairs
// (devices sharing a gpn TXT record) into one selectable output.
function buildUnifiedOutputs(availablePcmOutputs, availableAirplayOutputs) {
  let local = availablePcmOutputs.map(o => ({
    uiId: o.id,
    name: o.name + ' - Output',
    isStereo: false,
    devices: [{ localId: o.id }]
  }));

  // unify airplay outputs that might appear multiple times if it's the same device
  // we can unify them by name and host:port, ignoring duplicates
  let unique = {};
  for (const device of availableAirplayOutputs) {
    const key = (device.name || "") + "_" + device.host + "_" + device.port;
    if (!unique[key]) {
      unique[key] = device;
    }
  }
  let cleanedAirplayOutputs = Object.values(unique);

  let grouped = {};
  for (const device of cleanedAirplayOutputs) {
    const st = device.stereo || `${device.host}:${device.port}`;
    if (!grouped[st]) grouped[st] = [];
    grouped[st].push(device);
  }

  let air = [];
  for (const stereoName in grouped) {
    const arr = grouped[stereoName];
    if (arr.length === 1) {
      const d = arr[0];
      air.push({
        uiId: 'air:' + d.name,
        name: (d.name || d.host) + ' - AirPlay',
        isStereo: false,
        devices: [{ host: d.host, port: d.port, isStereo: false, txt: d.txt || [] }]
      });
    } else {
      air.push({
        uiId: 'airpair:' + stereoName,
        name: stereoName + ' - AirPlay Stereo',
        isStereo: true,
        devices: arr.map(d => ({ host: d.host, port: d.port, isStereo: true, txt: d.txt || [] }))
      });
    }
  }

  // Guarantee unique uiIds. The same device can be discovered on multiple
  // interfaces/addresses (same name, different host); since a single device's
  // uiId is name-only (`air:<name>`), those would otherwise collapse to two
  // entries with an identical id. Clients key on id, so keep the first.
  const seenUiIds = new Set();
  return local.concat(air).filter(output => {
    if (seenUiIds.has(output.uiId)) return false;
    seenUiIds.add(output.uiId);
    return true;
  });
}

// Display name of the output that contains a receiver (`host:port`), or the
// key itself if no output does.
function outputNameForDevice(unifiedOutputs, deviceKey) {
  const output = unifiedOutputs.find(({ devices }) =>
    devices.some(({ host, port }) => host && `${host}:${port}` === deviceKey));
  return output ? output.name : deviceKey;
}

// Clamp a volume value to the 0-100 range.
function clampVolume(value) {
  return Math.max(0, Math.min(100, value));
}

// Whether an output supports independent per-output volume. Only AirPlay
// outputs have a software gain knob (via node_airtunes2 per-device volume);
// local ALSA outputs are piped raw to aplay with no volume control.
function outputSupportsVolume(uiId) {
  return typeof uiId === 'string' && (uiId.startsWith('air:') || uiId.startsWith('airpair:'));
}

// Average of a list of volumes (0 for an empty list).
function averageVolume(values) {
  if (!values.length) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

// Apple-style group (master) volume. The group level is the average of its
// members; moving it shifts every member by the same delta needed to reach
// `target`, preserving the relative balance between speakers (a speaker set
// quieter stays proportionally quieter). Members clamp at 0-100. Returns new
// integer volumes in the same order as the input.
//
// When all members are equal this is identical to "set all"; balance is only
// preserved once individual speakers have been trimmed apart. Note: when a
// member clamps at a rail its offset is compressed (the additive model can't
// preserve an offset past 0/100).
function applyGroupVolume(values, target) {
  if (!values.length) return [];
  const delta = clampVolume(target) - averageVolume(values);
  return values.map(v => Math.round(clampVolume(v + delta)));
}

// Sanitize a default per-output volume map ({ outputId: volume }). Keeps only
// entries with a finite numeric value, clamped to an integer 0-100. Returns a
// new plain object (drops anything malformed).
function sanitizeDefaultOutputVolumes(map) {
  const clean = {};
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const [id, value] of Object.entries(map)) {
      if (typeof id === 'string' && typeof value === 'number' && Number.isFinite(value)) {
        clean[id] = Math.round(clampVolume(value));
      }
    }
  }
  return clean;
}

// Pick the input to start with: the configured default when it is still
// available, otherwise the first available input. A saved default can be stale,
// e.g. a Bluetooth id (`bluealsa:...`) from before Bluetooth input was removed.
function resolveDefaultInputId(configuredInputId, availableInputs) {
  if (availableInputs.length === 0) return { inputId: null, configuredInputUnavailable: false };
  const isAvailable = Boolean(configuredInputId) && availableInputs.some(input => input.id === configuredInputId);
  return {
    inputId: isAvailable ? configuredInputId : availableInputs[0].id,
    configuredInputUnavailable: Boolean(configuredInputId) && !isAvailable
  };
}

module.exports = {
  resolveDefaultInputId,
  parsePcmDevices,
  parseAirplayService,
  airplayTxtRecords,
  airplaySupportsTransientPairing,
  buildUnifiedOutputs,
  outputNameForDevice,
  clampVolume,
  outputSupportsVolume,
  averageVolume,
  applyGroupVolume,
  sanitizeDefaultOutputVolumes
};
