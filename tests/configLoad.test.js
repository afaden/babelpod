// Starts the real server against a hand-written config file and checks what
// it loads. Uses its own port and data directory so it never touches the
// developer's babelpod.config.json.
const { io: ioClient } = require('socket.io-client');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./helpers/server');

// `afterState(socket)` may act on the running server (and wait) before it is stopped
async function loadedConfigFor(fileContents, afterState) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-config-test-'));
  const configPath = path.join(dataDirectory, 'babelpod.config.json');
  if (fileContents !== null) {
    fs.writeFileSync(configPath, JSON.stringify(fileContents));
  }
  let server = null;
  try {
    server = await startServer({ dataDirectory });
    const socket = ioClient(`http://localhost:${server.port}`, { forceNew: true, transports: ['websocket'] });
    const state = await new Promise((resolve) => socket.once('state', resolve));
    await afterState?.(socket, state);
    socket.disconnect();
    // SIGKILL, so a graceful shutdown cannot save anything more before the file is read
    await server.stop('SIGKILL');
    const fileAfterStart = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
    return { ...state.config, standardError: server.output.stderr, fileAfterStart };
  } finally {
    await server?.stop('SIGKILL');
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
}

jest.setTimeout(30000); // each test starts a real server

describe('config loading validation', () => {
  test('idle limit is off by default with an empty config file', async () => {
    const config = await loadedConfigFor({});
    expect(config.autoOffIdleEnabled).toBe(false);
    expect(config.autoOffIdleMinutes).toBe(30);
    expect(config.autoOffSilenceThresholdDb).toBe(-43);
  });

  test('hand-edited invalid values fall back to defaults', async () => {
    const config = await loadedConfigFor({
      autoOffIdleEnabled: 'false', autoOffIdleMinutes: 0, autoOffSilenceThresholdDb: -5
    });
    expect(config.autoOffIdleEnabled).toBe(false);
    expect(config.autoOffIdleMinutes).toBe(30);
    expect(config.autoOffSilenceThresholdDb).toBe(-43);
  });

  test('negative minutes and below-range thresholds fall back too', async () => {
    const config = await loadedConfigFor({ autoOffIdleMinutes: -10, autoOffSilenceThresholdDb: -120 });
    expect(config.autoOffIdleMinutes).toBe(30);
    expect(config.autoOffSilenceThresholdDb).toBe(-43);
  });

  test('valid values are kept', async () => {
    const config = await loadedConfigFor({
      autoOffIdleEnabled: true, autoOffIdleMinutes: 60, autoOffSilenceThresholdDb: -50
    });
    expect(config.autoOffIdleEnabled).toBe(true);
    expect(config.autoOffIdleMinutes).toBe(60);
    expect(config.autoOffSilenceThresholdDb).toBe(-50);
  });

  test('logs a warning naming each rejected key and value', async () => {
    const config = await loadedConfigFor({ autoOffSilenceThresholdDb: -10, autoOffIdleMinutes: 0 });
    expect(config.autoOffSilenceThresholdDb).toBe(-43);
    expect(config.standardError).toContain('Ignoring invalid autoOffSilenceThresholdDb in config file (-10)');
    expect(config.standardError).toContain('Ignoring invalid autoOffIdleMinutes in config file (0)');
  });
  test('a noise floor that is not a number falls back to the default with one warning naming key and value', async () => {
    for (const invalid of ['loud', null, {}]) {
      const config = await loadedConfigFor({ autoOffNoiseFloorDb: invalid });
      expect(config.autoOffNoiseFloorDb).toBe(-62);
      const warnings = config.standardError.split('\n').filter(line => line.includes('Ignoring invalid autoOffNoiseFloorDb'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`(${JSON.stringify(invalid)})`);
    }
  }, 60000); // starts three servers

  test('a stored pair without a dead band is kept as is, with one warning', async () => {
    const config = await loadedConfigFor({ autoOffSilenceThresholdDb: -55, autoOffNoiseFloorDb: -55 });
    expect(config.autoOffSilenceThresholdDb).toBe(-55);
    expect(config.autoOffNoiseFloorDb).toBe(-55);
    expect(config.standardError.match(/silence auto-off may not fire/g)).toHaveLength(1);
    const oldUiFloor = await loadedConfigFor({ autoOffNoiseFloorDb: -10 });
    expect(oldUiFloor.autoOffNoiseFloorDb).toBe(-10);
  });

  test('a stored threshold with no stored floor is checked against the file merged over defaults', async () => {
    const config = await loadedConfigFor({ autoOffSilenceThresholdDb: -70 });
    expect(config.autoOffSilenceThresholdDb).toBe(-70);
    expect(config.standardError).not.toContain('Ignoring invalid');
  });

  test('a valid noise floor and threshold pair is kept', async () => {
    const config = await loadedConfigFor({ autoOffSilenceThresholdDb: -70, autoOffNoiseFloorDb: -80 });
    expect(config.autoOffSilenceThresholdDb).toBe(-70);
    expect(config.autoOffNoiseFloorDb).toBe(-80);
  });

  test('rejected values fall back in memory only: the file is not rewritten at startup', async () => {
    const fileContents = {
      unitId: '0123456789abcdef', displayName: 'x'.repeat(65), defaultVolume: 'loud',
      autoOffNoiseFloorDb: -10, allowedHosts: ['bad host!']
    };
    const config = await loadedConfigFor(fileContents);
    expect(config.defaultVolume).toBe(50);
    expect(config.displayName).not.toBe('x'.repeat(65));
    expect(config.allowedHosts).toEqual([]);
    expect(config.standardError).toContain('Ignoring invalid defaultVolume in config file ("loud")');
    expect(config.standardError).toContain('Ignoring invalid allowedHosts entry in config file');
    expect(config.fileAfterStart).toBe(JSON.stringify(fileContents));
  });

  test('the first-start unitId save adds only unitId and leaves rejected values in the file untouched', async () => {
    const fileContents = {
      displayName: 'Kept Name', autoOffSilenceThresholdDb: -55, autoOffNoiseFloorDb: -55, defaultVolume: 'loud'
    };
    const config = await loadedConfigFor(fileContents);
    expect(config.defaultVolume).toBe(50); // in memory the default applies
    expect(config.unitId).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.parse(config.fileAfterStart)).toEqual({ ...fileContents, unitId: config.unitId });
    expect(config.fileAfterStart).toContain('"autoOffNoiseFloorDb": -55');
  });


  test('allowedHosts from an older version keep every valid entry, including underscores', async () => {
    const config = await loadedConfigFor({ allowedHosts: ['my_pi.home', 'music.home', 'bad host', 7] });
    expect(config.allowedHosts).toEqual(['my_pi.home', 'music.home']);
    expect(config.standardError.match(/Ignoring invalid allowedHosts entry/g)).toHaveLength(2);
  });

  test('values an older version accepted are normalised in memory', async () => {
    const config = await loadedConfigFor({
      autoconnectEnabled: 1, autoOffEnabled: 'true', defaultVolume: '65', autoconnectThreshold: 0,
      autoOffSilenceMinutes: 999, autoOffNoiseFloorDb: '-70', displayName: 'n'.repeat(80)
    });
    expect(config.autoconnectEnabled).toBe(true);
    expect(config.autoOffEnabled).toBe(true);
    expect(config.defaultVolume).toBe(65);
    expect(config.autoconnectThreshold).toBe(0.002);
    expect(config.autoOffSilenceMinutes).toBe(999);
    expect(config.autoOffNoiseFloorDb).toBe(-70);
    expect(config.displayName).toBe('n'.repeat(64));
  });

  describe('saves that are not a settings save', () => {
    const pause = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds));
    const moveInputGain = async (socket, state) => {
      if (state.sessionOwner !== socket.id) socket.emit('takeover');
      await pause(100);
      socket.emit('setInputGain', { db: 6 });
      await pause(1200); // the gain save is debounced
    };

    test('moving the input gain writes only inputGainDb: unknown keys and out-of-rule values stay', async () => {
      const fileContents = {
        unitId: '0123456789abcdef', displayName: 'Kept', unknownKey: { nested: true },
        autoOffSilenceThresholdDb: -55, autoOffNoiseFloorDb: -55, defaultVolume: 'loud'
      };
      const config = await loadedConfigFor(fileContents, moveInputGain);
      expect(JSON.parse(config.fileAfterStart)).toEqual({ ...fileContents, inputGainDb: 6 });
    }, 30000);

    test('with no config file, a gain save writes only its own key (and the unit id)', async () => {
      const config = await loadedConfigFor(null, moveInputGain);
      const stored = JSON.parse(config.fileAfterStart);
      expect(stored.inputGainDb).toBe(6);
      expect(Object.keys(stored)).not.toContain('autoOffNoiseFloorDb');
      expect(Object.keys(stored)).not.toContain('defaultVolume');
    }, 30000);

    test('a settings save still writes the whole config', async () => {
      const config = await loadedConfigFor({ unitId: '0123456789abcdef' }, async (socket, state) => {
        if (state.sessionOwner !== socket.id) socket.emit('takeover');
        await pause(100);
        socket.emit('setConfig', { defaultVolume: 61 });
        await pause(500);
      });
      const stored = JSON.parse(config.fileAfterStart);
      expect(stored.defaultVolume).toBe(61);
      expect(stored.autoOffNoiseFloorDb).toBe(-62);
    }, 30000);
  });
});
