/*
  Validation for the scalar settings accepted by `setConfig` and read from
  babelpod.config.json. Invalid values are rejected (dropped), never clamped,
  so the previous value stays. `defaultOutputVolumes` (sanitized, clamped per
  entry) and `allowedHosts` (normalizeAllowedHosts) have their own handling.
*/
const { validAutoOffSettings, MINIMUM_DEAD_BAND_DB } = require('./turntable');

const MAXIMUM_TEXT_LENGTH = 256;
const MAXIMUM_DISPLAY_NAME_LENGTH = 64;
const MAXIMUM_DEFAULT_OUTPUTS = 64;

const isTextWithin = (value, maximumLength) => typeof value === 'string' && value.length <= maximumLength;

const GENERAL_RULES = {
  displayName: (value) => isTextWithin(value, MAXIMUM_DISPLAY_NAME_LENGTH),
  defaultInputId: (value) => value === null || isTextWithin(value, MAXIMUM_TEXT_LENGTH),
  defaultOutputIds: (value) => Array.isArray(value) && value.length <= MAXIMUM_DEFAULT_OUTPUTS &&
    value.every((entry) => isTextWithin(entry, MAXIMUM_TEXT_LENGTH)),
  defaultVolume: (value) => Number.isFinite(value) && value >= 0 && value <= 100,
  autoconnectEnabled: (value) => typeof value === 'boolean',
  // Linear RMS, 0.0-1.0; 0 would trigger on digital silence
  autoconnectThreshold: (value) => Number.isFinite(value) && value > 0 && value <= 1
};

const AUTO_OFF_KEYS = [
  'autoOffEnabled', 'autoOffSilenceThresholdDb', 'autoOffNoiseFloorDb', 'autoOffSilenceMinutes',
  'autoOffIdleEnabled', 'autoOffIdleMinutes'
];

const VALIDATED_CONFIG_KEYS = [...Object.keys(GENERAL_RULES), ...AUTO_OFF_KEYS];

// Returns only the settings in `settings` that pass their rule. `current` is
// the configuration the result will be applied on top of (for the noise
// floor / threshold pair rule).
function validConfigSettings(settings = {}, current = {}) {
  const valid = {};
  for (const [key, isValid] of Object.entries(GENERAL_RULES)) {
    if (key in settings && isValid(settings[key])) valid[key] = settings[key];
  }
  return { ...valid, ...validAutoOffSettings(settings, current) };
}

// A finite number, or a numeric string (an older version coerced those); else null.
function numberFrom(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

const withNumber = (convert) => (value) => {
  const number = numberFrom(value);
  return number === null ? undefined : convert(number);
};

// What an older version accepted from the file, normalised in memory.
// Returns undefined for a value that is unusable (the key then falls back to
// its default).
const LENIENT_LOAD_RULES = {
  displayName: (value) => typeof value === 'string' ? Array.from(value).slice(0, MAXIMUM_DISPLAY_NAME_LENGTH).join('') : undefined,
  defaultInputId: (value) => value === null || typeof value === 'string' ? value : undefined,
  defaultOutputIds: (value) => Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : undefined,
  defaultVolume: withNumber((number) => Math.min(100, Math.max(0, number))),
  autoconnectEnabled: Boolean,
  // 0 was read as 0.002 by `|| 0.002`; negative made no sense
  autoconnectThreshold: withNumber((number) => number < 0 ? undefined : (number === 0 ? 0.002 : Math.min(1, number))),
  autoOffEnabled: Boolean,
  // Any positive number worked before (0.5 is 30 s, 300 is 5 h); 0 and below meant 20 via `|| 20`
  autoOffSilenceMinutes: withNumber((number) => number > 0 ? number : undefined),
  // The old UI allowed -90..0 here; the pair rule is only warned about on load
  autoOffNoiseFloorDb: withNumber((number) => number)
};
// Already validated strictly before this version, so they still are
const STRICT_LOAD_KEYS = ['autoOffIdleEnabled', 'autoOffIdleMinutes', 'autoOffSilenceThresholdDb'];

const AUTH_MODES = ['off', 'required'];

// authMode is new: no older version stored anything else, so it is read
// strictly and fails closed. Any value but 'off' or 'required' means 'required'.
function authModeFromFile(value, warn) {
  if (AUTH_MODES.includes(value)) return value;
  warn(`Invalid authMode in config file (${JSON.stringify(value)}); treating it as "required"`);
  return 'required';
}

// The settings to use from a config file: lenient, so an upgrade keeps how the
// unit behaved (a stored floor less than 3 dB below the threshold is kept and
// warned about: the dead band is then too narrow to be reliable, and a floor at
// or above the threshold means silence auto-off never fires). Anything unusable
// is left out, with one warning, so the default applies.
function configFromFile(fileSettings, defaults, warn) {
  const strict = validAutoOffSettings(Object.fromEntries(STRICT_LOAD_KEYS.map((key) => [key, fileSettings[key]])));
  const loaded = {};
  for (const key of VALIDATED_CONFIG_KEYS) {
    if (!(key in fileSettings)) continue;
    const value = key in LENIENT_LOAD_RULES ? LENIENT_LOAD_RULES[key](fileSettings[key]) : strict[key];
    if (value === undefined) {
      warn(`Ignoring invalid ${key} in config file (${JSON.stringify(fileSettings[key])}); using default ${defaults[key]}`);
    } else {
      loaded[key] = value;
    }
  }
  if ('authMode' in fileSettings) loaded.authMode = authModeFromFile(fileSettings.authMode, warn);
  const effective = { ...defaults, ...loaded };
  if ('autoOffNoiseFloorDb' in loaded || 'autoOffSilenceThresholdDb' in loaded) {
    if (effective.autoOffNoiseFloorDb > effective.autoOffSilenceThresholdDb - MINIMUM_DEAD_BAND_DB) {
      warn(`autoOffNoiseFloorDb (${effective.autoOffNoiseFloorDb}) is not at least ${MINIMUM_DEAD_BAND_DB} dB below ` +
        `autoOffSilenceThresholdDb (${effective.autoOffSilenceThresholdDb}), so silence auto-off may not fire; ` +
        'kept as stored, fix it the next time you edit these settings');
    }
  }
  return loaded;
}

// What each setting accepts, as shown to the user when `setConfig` drops it.
// Keep in step with the rules above and with API.md. No rule contains a
// semicolon: `rejectedSettingsMessage` uses it as the separator.
const SETTING_RULE_TEXT = {
  displayName: 'Display name must be at most 64 characters',
  defaultInputId: 'Default input must be text of at most 256 characters, or empty',
  defaultOutputIds: 'Default outputs must be a list of at most 64 entries, each at most 256 characters',
  defaultVolume: 'Default volume must be from 0 to 100',
  autoconnectEnabled: 'Autoconnect must be on or off',
  autoconnectThreshold: 'Autoconnect threshold must be greater than 0 and at most 1',
  allowedHosts: 'Allowed hosts must be a list of at most 32 valid host names',
  autoOffEnabled: 'Silence auto-off must be on or off',
  autoOffSilenceThresholdDb: 'Silence threshold must be from \u221290 to \u221220 dB and at least 3 dB above the noise floor',
  autoOffNoiseFloorDb: 'Noise floor must be from \u221290 to \u221230 dB and at least 3 dB below the silence threshold',
  autoOffSilenceMinutes: 'Silence minutes must be a whole number from 1 to 240',
  autoOffIdleEnabled: 'Idle limit must be on or off',
  autoOffIdleMinutes: 'Idle minutes must be a whole number from 15 to 240',
  authMode: 'Auth mode must be off or required',
  // Not a setting: authMode from a sender that is not a paired client (lib/clientAuthentication.js)
  authModeNeedsPairing: 'Pair this device before changing authentication'
};

// One message for every setting a `setConfig` payload had rejected, or null
// when nothing was rejected.
function rejectedSettingsMessage(rejectedKeys) {
  const rules = rejectedKeys.map((key) => SETTING_RULE_TEXT[key]);
  if (rules.length === 0) return null;
  if (rules.length === 1) return `${rules[0]}; not saved.`;
  return `Not saved: ${rules.join('; ')}.`;
}

module.exports = { validConfigSettings, rejectedSettingsMessage, VALIDATED_CONFIG_KEYS, configFromFile, AUTH_MODES };
