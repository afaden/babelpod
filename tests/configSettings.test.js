const { configFromFile, validConfigSettings, rejectedSettingsMessage, VALIDATED_CONFIG_KEYS } = require('../lib/configSettings');

const defaults = {
  displayName: 'Pi', defaultVolume: 50, autoconnectThreshold: 0.01, autoOffSilenceThresholdDb: -43,
  autoOffNoiseFloorDb: -62, autoOffSilenceMinutes: 20
};

describe('configFromFile', () => {
  test('reads authMode strictly: missing means off, anything but off or required fails closed', () => {
    const warn = jest.fn();
    expect(configFromFile({}, defaults, warn)).not.toHaveProperty('authMode');
    expect(configFromFile({ authMode: 'off' }, defaults, warn)).toEqual({ authMode: 'off' });
    expect(configFromFile({ authMode: 'required' }, defaults, warn)).toEqual({ authMode: 'required' });
    expect(warn).not.toHaveBeenCalled();
    for (const invalid of [null, false, 'OFF', 'none', 0, {}]) {
      expect(configFromFile({ authMode: invalid }, defaults, warn)).toEqual({ authMode: 'required' });
    }
    expect(warn).toHaveBeenCalledTimes(6);
    expect(warn.mock.calls[2][0]).toContain('"OFF"');
  });

  test('keeps a finite pair without a dead band and warns once', () => {
    const warn = jest.fn();
    expect(configFromFile({ autoOffSilenceThresholdDb: -50, autoOffNoiseFloorDb: -49 }, defaults, warn))
      .toEqual({ autoOffSilenceThresholdDb: -50, autoOffNoiseFloorDb: -49 });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('checks the pair against the stored value merged over the defaults', () => {
    const warn = jest.fn();
    // Kept, not dropped; the default floor -62 is above -70, so it warns about the pair
    expect(configFromFile({ autoOffSilenceThresholdDb: -70 }, defaults, warn)).toEqual({ autoOffSilenceThresholdDb: -70 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('(-62)');
    warn.mockClear();
    configFromFile({ autoOffSilenceThresholdDb: -50 }, defaults, warn); // default floor -62 leaves 12 dB
    expect(warn).not.toHaveBeenCalled();
  });

  test('silence minutes: any finite positive value is kept as stored; 0, negative and non-numeric fall back', () => {
    const warn = jest.fn();
    for (const [stored, expected] of [[0.5, 0.5], [1.5, 1.5], [300, 300], ['12.6', 12.6]]) {
      expect(configFromFile({ autoOffSilenceMinutes: stored }, defaults, warn)).toEqual({ autoOffSilenceMinutes: expected });
    }
    expect(warn).not.toHaveBeenCalled();
    for (const stored of [0, -5, 'abc']) {
      expect(configFromFile({ autoOffSilenceMinutes: stored }, defaults, warn)).toEqual({});
    }
    expect(warn).toHaveBeenCalledTimes(3);
  });

  test('display name is truncated by code point, never splitting a surrogate pair', () => {
    const emojiAtBoundary = `${'a'.repeat(63)}😀tail`;
    const { displayName } = configFromFile({ displayName: emojiAtBoundary }, defaults, jest.fn());
    expect(displayName).toBe(`${'a'.repeat(63)}😀`);
    expect(Array.from(displayName)).toHaveLength(64);
    expect(configFromFile({ displayName: '😀'.repeat(64) }, defaults, jest.fn()).displayName).toBe('😀'.repeat(64));
  });

  test('autoconnectThreshold 0 reads as 0.002, as it did before; display name is truncated', () => {
    const warn = jest.fn();
    expect(configFromFile({ autoconnectThreshold: 0, displayName: 'x'.repeat(70) }, defaults, warn))
      .toEqual({ autoconnectThreshold: 0.002, displayName: 'x'.repeat(64) });
    expect(configFromFile({ autoconnectThreshold: -1 }, defaults, warn)).toEqual({});
  });

  test('still rejects what the previous version rejected: threshold outside -90..-20', () => {
    expect(configFromFile({ autoOffSilenceThresholdDb: -10 }, defaults, jest.fn())).toEqual({});
  });
});

describe('rejectedSettingsMessage', () => {
  test('returns null when nothing was rejected', () => {
    expect(rejectedSettingsMessage([])).toBeNull();
  });

  test('names one setting with its range and pair rule', () => {
    expect(rejectedSettingsMessage(['autoOffNoiseFloorDb'])).toBe(
      'Noise floor must be from \u221290 to \u221230 dB and at least 3 dB below the silence threshold; not saved.'
    );
  });

  test('lists every rejected setting in one message', () => {
    expect(rejectedSettingsMessage(['defaultVolume', 'autoOffIdleMinutes'])).toBe(
      'Not saved: Default volume must be from 0 to 100; Idle minutes must be a whole number from 15 to 240.'
    );
  });

  test('has a human rule for every validated key and allowedHosts', () => {
    for (const key of [...VALIDATED_CONFIG_KEYS, 'allowedHosts']) {
      const message = rejectedSettingsMessage([key]);
      expect(message).not.toContain('undefined');
      expect(message.endsWith('; not saved.')).toBe(true);
    }
  });

  test('stated ranges match what validConfigSettings accepts', () => {
    expect(validConfigSettings({ autoOffSilenceMinutes: 240 })).toHaveProperty('autoOffSilenceMinutes');
    expect(validConfigSettings({ autoOffSilenceMinutes: 241 })).not.toHaveProperty('autoOffSilenceMinutes');
    expect(validConfigSettings({ autoOffIdleMinutes: 14 })).not.toHaveProperty('autoOffIdleMinutes');
    expect(validConfigSettings({ defaultVolume: 100 })).toHaveProperty('defaultVolume');
    expect(validConfigSettings({ defaultVolume: 101 })).not.toHaveProperty('defaultVolume');
  });
});
