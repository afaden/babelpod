// Starts the real server against a hand-written config file and checks what
// it loads. Uses its own port and data directory so it never touches the
// developer's babelpod.config.json.
const { spawn } = require('child_process');
const { io: ioClient } = require('socket.io-client');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

// Ask the OS for a free port so this never collides with another test run
function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function loadedConfigFor(fileContents) {
  const PORT = await findFreePort();
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-config-test-'));
  if (fileContents !== null) {
    fs.writeFileSync(path.join(dataDirectory, 'babelpod.config.json'), JSON.stringify(fileContents));
  }
  return new Promise((resolve, reject) => {
    let standardError = '';
    const serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
      env: { ...process.env, BABEL_PORT: String(PORT), DISABLE_PCM: '1', BABELPOD_DATA_DIR: dataDirectory },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const finish = (error, config) => {
      serverProcess.kill('SIGKILL');
      fs.rmSync(dataDirectory, { recursive: true, force: true });
      error ? reject(error) : resolve({ ...config, standardError });
    };
    serverProcess.stdout.on('data', data => {
      if (!data.toString().includes('Babelpod listening')) return;
      const socket = ioClient(`http://localhost:${PORT}`, { forceNew: true, transports: ['websocket'] });
      socket.on('state', state => {
        socket.disconnect();
        finish(null, state.config);
      });
    });
    serverProcess.stderr.on('data', data => { standardError += data; });
    serverProcess.on('error', finish);
  });
}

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
});
