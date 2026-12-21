const { io: ioClient } = require('socket.io-client');
const path = require('path');

// The server is a single-file app that binds on require.
// We start it as a child process with DISABLE_PCM=1 to skip ALSA scanning.
const { spawn } = require('child_process');

const fs = require('fs');
const http = require('http');
const os = require('os');

const TEST_PORT = 3999;
const DATA_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-api-data-'));
// A stand-in `arecord` (first on PATH for the server) that streams a steady
// 2-channel S16_LE tone at 0.1 full scale (-20 dBFS) in real time
const FAKE_BIN_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-fake-bin-'));
const TONE_LEVEL_DB = -20;
// rebootHost runs this instead of rebooting the machine running the tests
const REBOOT_MARKER = path.join(os.tmpdir(), `babelpod-reboot-marker-${process.pid}`);
let serverProcess;
let client;

function connectClient(opts = {}, port = TEST_PORT) {
  return new Promise((resolve) => {
    const c = ioClient(`http://localhost:${port}`, {
      forceNew: true,
      transports: ['websocket'],
      ...opts
    });
    // The server emits `state` immediately on connection — attach the listener
    // before `connect` resolves so a fast `state` can't arrive before a test
    // registers its own listener (the source of intermittent state timeouts).
    c._bufferedState = null;
    c.on('state', (s) => { c._bufferedState = s; });
    c.on('connect', () => resolve(c));
  });
}

function waitForEvent(socket, event, timeout = 2000) {
  // `state` is connect-only and buffered at socket creation; return it if seen.
  if (event === 'state' && socket._bufferedState) {
    return Promise.resolve(socket._bufferedState);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for '${event}'`)), timeout);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

async function becomeOwner(socket) {
  const state = await waitForEvent(socket, 'state');
  if (state.sessionOwner === socket.id) return;
  const sessionPromise = waitForEvent(socket, 'session');
  socket.emit('takeover');
  await sessionPromise;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

beforeAll((done) => {
  const fakeArecordPath = path.join(FAKE_BIN_DIRECTORY, 'arecord');
  fs.writeFileSync(fakeArecordPath, `#!${process.execPath}
const chunk = Buffer.alloc(4096);
for (let offset = 0; offset < chunk.length; offset += 2) chunk.writeInt16LE(3277, offset);
setInterval(() => process.stdout.write(chunk), 23);
`, { mode: 0o755 });
  // A stand-in `aplay` that reads the stream until killed and records its pid
  fs.writeFileSync(path.join(FAKE_BIN_DIRECTORY, 'aplay'), `#!${process.execPath}
const device = process.argv[process.argv.indexOf('-D') + 1];
require('fs').writeFileSync(require('path').join(__dirname, 'aplay-' + device + '.pid'), String(process.pid));
process.stdin.resume();
`, { mode: 0o755 });

  serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: { ...process.env, PATH: `${FAKE_BIN_DIRECTORY}${path.delimiter}${process.env.PATH}`, BABEL_PORT: String(TEST_PORT), DISABLE_PCM: '1', BABELPOD_DATA_DIR: DATA_DIRECTORY, BABEL_REBOOT_COMMAND: `touch '${REBOOT_MARKER}'` },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  // Wait for the server to start listening
  serverProcess.stdout.on('data', (data) => {
    if (data.toString().includes('Babelpod listening')) {
      done();
    }
  });

  serverProcess.on('error', (err) => done(err));
});

afterAll((done) => {
  fs.rmSync(REBOOT_MARKER, { force: true });
  fs.rmSync(DATA_DIRECTORY, { recursive: true, force: true });
  fs.rmSync(FAKE_BIN_DIRECTORY, { recursive: true, force: true });
  if (client) client.disconnect();
  if (serverProcess) {
    const killTimer = setTimeout(() => {
      if (serverProcess && !serverProcess.killed) serverProcess.kill('SIGKILL');
    }, 2000);
    serverProcess.on('exit', () => {
      clearTimeout(killTimer);
      done();
    });
    serverProcess.kill('SIGTERM');
  } else {
    done();
  }
});

afterEach(() => {
  if (client) {
    client.disconnect();
    client = null;
  }
});

describe('Socket.IO API Contract', () => {

  describe('Connection and state', () => {
    test('state includes a stable unitId of 16 hex digits', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');
      expect(state.unitId).toMatch(/^[0-9a-f]{16}$/);

      const secondClient = await connectClient();
      const secondState = await waitForEvent(secondClient, 'state');
      secondClient.disconnect();
      expect(secondState.unitId).toBe(state.unitId);
    });

    test('receives state event on connection with correct shape', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');

      expect(state).toHaveProperty('version', 1);
      expect(state).toHaveProperty('sessionOwner');
      expect(state).toHaveProperty('inputs');
      expect(state).toHaveProperty('outputs');
      expect(state).toHaveProperty('selectedInput');
      expect(state).toHaveProperty('selectedOutputs');
      expect(state).toHaveProperty('volume');
      expect(state).toHaveProperty('config');
      expect(state).toHaveProperty('autoconnectState');
      expect(Array.isArray(state.inputs)).toBe(true);
      expect(Array.isArray(state.outputs)).toBe(true);
      expect(Array.isArray(state.selectedOutputs)).toBe(true);
      expect(typeof state.volume).toBe('number');
    });

    test('inputs list always includes void/None', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');
      const voidInput = state.inputs.find(i => i.id === 'void');
      expect(voidInput).toBeDefined();
      expect(voidInput.name).toBe('None');
    });

    test('first client becomes session owner', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');
      expect(state.sessionOwner).toBe(client.id);
    });
  });

  describe('Origin and Host checks', () => {
    test('refuses a websocket connection from another site', async () => {
      const error = await new Promise((resolve) => {
        const attacker = ioClient(`http://localhost:${TEST_PORT}`, {
          forceNew: true, transports: ['websocket'], reconnection: false,
          extraHeaders: { Origin: 'http://evil.example' }
        });
        attacker.on('connect', () => { attacker.disconnect(); resolve(null); });
        attacker.on('connect_error', (connectError) => { attacker.disconnect(); resolve(connectError); });
      });
      expect(error).not.toBeNull();
    });

    test('refuses a polling handshake from another site', async () => {
      const error = await new Promise((resolve) => {
        const attacker = ioClient(`http://localhost:${TEST_PORT}`, {
          forceNew: true, transports: ['polling'], reconnection: false,
          extraHeaders: { Origin: 'http://evil.example' }
        });
        attacker.on('connect', () => { attacker.disconnect(); resolve(null); });
        attacker.on('connect_error', (connectError) => { attacker.disconnect(); resolve(connectError); });
      });
      expect(error).not.toBeNull();
    });

    test('allows a connection whose Origin matches the Host', async () => {
      client = await connectClient({ extraHeaders: { Origin: `http://localhost:${TEST_PORT}` } });
      expect(client.connected).toBe(true);
    });

    function getWithHost(hostHeader) {
      return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: TEST_PORT, path: '/', headers: { Host: hostHeader } }, (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        }).on('error', reject);
      });
    }

    test('GET / with a rebinding Host header gets 403', async () => {
      expect(await getWithHost('evil.example')).toBe(403);
    });

    test('the 403 for a denied Host explains what is accepted and does not echo the Host', async () => {
      const body = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: TEST_PORT, path: '/', headers: { Host: 'evil-marker.example' } }, (response) => {
          let text = '';
          response.on('data', (chunk) => { text += chunk; });
          response.on('end', () => resolve(text));
        }).on('error', reject);
      });
      expect(body).toMatch(/\*\.local names/);
      expect(body).not.toMatch(/evil-marker/);
    });

    test('GET / with a .local Host header succeeds', async () => {
      expect(await getWithHost(`some-other-box.local:${TEST_PORT}`)).toBe(200);
    });

    test('GET / with an allowed Host header succeeds', async () => {
      expect(await getWithHost(`localhost:${TEST_PORT}`)).toBe(200);
    });

    // Raw Engine.IO requests, so headers can change after the handshake
    function engineRequest({ method = 'GET', query = '', headers = {}, body }) {
      return new Promise((resolve, reject) => {
        const request = http.request({
          host: '127.0.0.1', port: TEST_PORT, method,
          path: `/socket.io/?EIO=4&transport=polling${query}`,
          headers: { Host: `localhost:${TEST_PORT}`, 'Content-Type': 'text/plain;charset=UTF-8', ...headers }
        }, (response) => {
          let text = '';
          response.on('data', (chunk) => { text += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body: text }));
        });
        request.on('error', reject);
        request.end(body);
      });
    }

    async function openPollingSession() {
      const handshake = await engineRequest({});
      expect(handshake.status).toBe(200);
      return JSON.parse(handshake.body.slice(1)).sid;
    }

    // Engine.IO close packet, so the session does not linger as a connected client
    function closePollingSession(sid) {
      return engineRequest({ method: 'POST', query: `&sid=${sid}`, body: '1' });
    }

    function upgradeRequest(sid, headers) {
      return new Promise((resolve, reject) => {
        const request = http.request({
          host: '127.0.0.1', port: TEST_PORT, path: `/socket.io/?EIO=4&transport=websocket&sid=${sid}`,
          headers: {
            Host: `localhost:${TEST_PORT}`, Connection: 'Upgrade', Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers
          }
        });
        request.on('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
        request.on('response', (response) => { response.resume(); resolve(response.statusCode); });
        request.on('error', reject);
        request.end();
      });
    }

    test('re-checks long-polling requests that carry a session id', async () => {
      const sid = await openPollingSession();
      const query = `&sid=${sid}`;
      const foreignOrigin = await engineRequest({ method: 'POST', query, body: '40', headers: { Origin: 'http://evil.example' } });
      expect(foreignOrigin.status).toBe(403);
      expect(foreignOrigin.body).toMatch(/\*\.local names/);
      expect((await engineRequest({ method: 'POST', query, body: '40', headers: { Host: 'evil.example' } })).status).toBe(403);
      expect((await engineRequest({ query, headers: { Origin: 'http://evil.example' } })).status).toBe(403);

      const sameOrigin = { Origin: `http://localhost:${TEST_PORT}` };
      expect(await engineRequest({ method: 'POST', query, body: '40', headers: sameOrigin })).toEqual({ status: 200, body: 'ok' });
      const reply = await engineRequest({ query, headers: sameOrigin });
      expect(reply.status).toBe(200);
      expect(reply.body).toMatch(/^40/);
      await closePollingSession(sid);
    });

    test('closes a refused upgrade even when the client never closes its side', async () => {
      const net = require('net');
      const socket = net.connect({ host: '127.0.0.1', port: TEST_PORT, allowHalfOpen: true });
      const closed = new Promise((resolve) => socket.on('close', resolve));
      socket.on('error', () => {});
      let reply = '';
      socket.on('data', (chunk) => { reply += chunk; });
      socket.write([
        'GET /socket.io/?EIO=4&transport=websocket HTTP/1.1', `Host: localhost:${TEST_PORT}`,
        'Origin: http://evil.example', 'Connection: Upgrade', 'Upgrade: websocket',
        'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''
      ].join('\r\n'));
      await new Promise((resolve) => socket.once('end', resolve));
      expect(reply).toMatch(/^HTTP\/1\.1 403 Forbidden/);
      expect(reply).toMatch(/\*\.local names/);
      // Once the server has closed its socket fully, the first write from the
      // half-open client is answered with a reset and the second fails (EPIPE);
      // a server that only half-closed would accept both
      await new Promise((resolve) => setTimeout(resolve, 1500));
      socket.write('still here');
      setTimeout(() => { if (!socket.destroyed) socket.write('still here'); }, 200);
      const outcome = await Promise.race([closed.then(() => 'closed'), new Promise((resolve) => setTimeout(() => resolve('open'), 2000))]);
      socket.destroy();
      expect(outcome).toBe('closed');
    });

    test('re-checks the websocket upgrade of a polling session', async () => {
      const sid = await openPollingSession();
      expect(await upgradeRequest(sid, { Origin: 'http://evil.example' })).toBe(403);
      expect(await upgradeRequest(sid, { Host: 'evil.example' })).toBe(403);
      expect(await upgradeRequest(sid, { Origin: `http://localhost:${TEST_PORT}` })).toBe(101);
      await closePollingSession(sid);
    });

    test('setConfig validates allowedHosts', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const configPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { allowedHosts: [' Music.Example.Home ', ''] });
      expect((await configPromise).allowedHosts).toEqual(['music.example.home']);

      const invalidPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { allowedHosts: 'not-an-array' });
      expect((await invalidPromise).allowedHosts).toEqual(['music.example.home']);

      const resetPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { allowedHosts: [] });
      expect((await resetPromise).allowedHosts).toEqual([]);
    });
  });

  describe('Session ownership', () => {
    test('second client is not the owner', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const client2 = await connectClient();
      const state2 = await waitForEvent(client2, 'state');
      expect(state2.sessionOwner).not.toBe(client2.id);
      expect(state2.sessionOwner).toBe(client.id);
      client2.disconnect();
    });

    test('takeover transfers ownership', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const client2 = await connectClient();
      await waitForEvent(client2, 'state');

      const sessionPromise = waitForEvent(client, 'session');
      client2.emit('takeover');
      const session = await sessionPromise;
      expect(session.owner).toBe(client2.id);
      client2.disconnect();
    });

    test('sole remaining client gets ownership on disconnect', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const client2 = await connectClient();
      await waitForEvent(client2, 'state');
      client2.emit('takeover');
      await waitForEvent(client, 'session');

      const sessionPromise = waitForEvent(client, 'session');
      client2.disconnect();
      const session = await sessionPromise;
      expect(session.owner).toBe(client.id);
    });
  });

  describe('Input control', () => {
    test('setInput to void emits input event', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const inputPromise = waitForEvent(client, 'input');
      client.emit('setInput', { id: 'void' });
      const input = await inputPromise;
      expect(input).toEqual({ id: 'void' });
    });

    test('non-owner setInput is ignored', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const client2 = await connectClient();
      await waitForEvent(client2, 'state');

      // client2 is not owner — this should be ignored
      client2.emit('setInput', { id: 'void' });

      // Wait briefly — if an input event arrives, the test should fail
      await expect(
        waitForEvent(client, 'input', 500)
      ).rejects.toThrow('Timeout');

      client2.disconnect();
    });
  });

  describe('Output control', () => {
    test('setOutput emits output event with ids array', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const outputPromise = waitForEvent(client, 'output');
      client.emit('setOutput', { ids: [] });
      const output = await outputPromise;
      expect(output).toEqual({ ids: [] });
    });
  });

  describe('Local output that stops unexpectedly', () => {
    const pidFile = device => path.join(FAKE_BIN_DIRECTORY, `aplay-${device}.pid`);
    const isRunning = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    async function waitFor(condition, timeout = 3000) {
      for (const started = Date.now(); !condition(); await sleep(25)) {
        if (Date.now() - started > timeout) throw new Error('Timed out waiting');
      }
    }
    async function selectLocalOutputs(socket, ids) {
      ids.forEach(id => fs.rmSync(pidFile(id), { force: true }));
      socket.emit('setOutput', { ids });
      await waitFor(() => ids.every(id => fs.existsSync(pidFile(id))));
      return ids.map(id => Number(fs.readFileSync(pidFile(id), 'utf8')));
    }
    function collectServerErrors(socket) {
      const messages = [];
      socket.on('serverError', ({ message }) => messages.push(message));
      return messages;
    }

    test('an aplay killed from outside deselects that output and says so; a deselected one does not', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const serverErrors = collectServerErrors(client);
      let serverLog = '';
      const appendLog = data => { serverLog += data; };
      serverProcess.stdout.on('data', appendLog);
      serverProcess.stderr.on('data', appendLog);

      const [killedPid, keptPid] = await selectLocalOutputs(client, ['plughw:7,0', 'plughw:8,0']);
      const outputPromise = waitForEvent(client, 'output', 3000);
      const volumePromise = waitForEvent(client, 'volume', 3000);
      process.kill(killedPid, 'SIGKILL');
      expect(await outputPromise).toEqual({ ids: ['plughw:8,0'] });
      await volumePromise;
      expect(serverErrors).toEqual(['plughw:7,0 stopped unexpectedly and was turned off']);
      expect(isRunning(keptPid)).toBe(true);
      await waitFor(() => serverLog.includes('aplay for plughw:7,0 stopped unexpectedly (code=null signal=SIGKILL)'));

      // Deselecting normally kills the other aplay with no message
      client.emit('setOutput', { ids: [] });
      await waitFor(() => !isRunning(keptPid));
      await sleep(300);
      expect(serverErrors).toHaveLength(1);
      serverProcess.stdout.off('data', appendLog);
      serverProcess.stderr.off('data', appendLog);
    });

    test('when it was the only output, the selection empties as when the last output is deselected', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const serverErrors = collectServerErrors(client);

      const [pid] = await selectLocalOutputs(client, ['plughw:7,0']);
      const outputPromise = waitForEvent(client, 'output', 3000);
      process.kill(pid, 'SIGKILL');
      expect(await outputPromise).toEqual({ ids: [] });
      expect(serverErrors).toEqual(['plughw:7,0 stopped unexpectedly and was turned off']);

      // The server keeps running and no aplay is restarted
      const observer = await connectClient();
      const state = await waitForEvent(observer, 'state');
      observer.disconnect();
      expect(state.selectedOutputs).toEqual([]);
      expect(serverProcess.exitCode).toBeNull();
      await sleep(300);
      expect(fs.existsSync(pidFile('plughw:7,0'))).toBe(true);
      expect(Number(fs.readFileSync(pidFile('plughw:7,0'), 'utf8'))).toBe(pid);
    });
  });

  describe('Volume control', () => {
    test('setVolume emits volume event', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const volumePromise = waitForEvent(client, 'volume');
      client.emit('setVolume', { value: 75 });
      const volume = await volumePromise;
      expect(volume).toEqual({ value: 75 });
    });

    test('setVolume with non-number is ignored', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      client.emit('setVolume', { value: 'loud' });
      await expect(
        waitForEvent(client, 'volume', 500)
      ).rejects.toThrow('Timeout');
    });
  });

  describe('Input gain and level meter', () => {
    // Persisted in config and shared by every test: put it back to unity gain
    afterEach(async () => {
      const resetClient = await connectClient();
      await becomeOwner(resetClient);
      resetClient.emit('setInputGain', { db: 0 });
      resetClient.emit('setInput', { id: 'void' });
      await sleep(100);
      resetClient.disconnect();
    });

    test('state carries inputGainDb, 0 dB by default', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');
      expect(state.inputGainDb).toBe(0);
    });

    test('setInputGain broadcasts inputGain and later state reflects it', async () => {
      client = await connectClient();
      await becomeOwner(client);

      const gainPromise = waitForEvent(client, 'inputGain');
      client.emit('setInputGain', { db: 12.5 });
      expect(await gainPromise).toEqual({ db: 12.5 });

      const observer = await connectClient();
      const state = await waitForEvent(observer, 'state');
      expect(state.inputGainDb).toBe(12.5);
      expect(state.config.inputGainDb).toBe(12.5);
      observer.disconnect();
    });

    test('setInputGain clamps to 0..42 dB', async () => {
      client = await connectClient();
      await becomeOwner(client);

      let gainPromise = waitForEvent(client, 'inputGain');
      client.emit('setInputGain', { db: 100 });
      expect(await gainPromise).toEqual({ db: 42 });

      gainPromise = waitForEvent(client, 'inputGain');
      client.emit('setInputGain', { db: -5 });
      expect(await gainPromise).toEqual({ db: 0 });
    });

    test('setInputGain with a non-number is ignored', async () => {
      client = await connectClient();
      await becomeOwner(client);

      client.emit('setInputGain', { db: 'loud' });
      client.emit('setInputGain', {});
      await expect(waitForEvent(client, 'inputGain', 500)).rejects.toThrow('Timeout');
    });

    test('non-owner setInputGain is ignored', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const observer = await connectClient();
      await waitForEvent(observer, 'state');

      observer.emit('setInputGain', { db: 20 });
      await expect(waitForEvent(client, 'inputGain', 500)).rejects.toThrow('Timeout');
      observer.disconnect();
    });

    test('inputLevel reports peak and RMS in dBFS after gain', async () => {
      client = await connectClient();
      await becomeOwner(client);
      client.emit('setInput', { id: 'plughw:9,9' }); // served by the fake arecord

      const unityLevel = await waitForEvent(client, 'inputLevel', 3000);
      expect(Object.keys(unityLevel).sort()).toEqual(['peakDb', 'rmsDb']);
      expect(unityLevel.peakDb).toBeCloseTo(TONE_LEVEL_DB, 0);
      expect(unityLevel.rmsDb).toBeCloseTo(TONE_LEVEL_DB, 0);

      client.emit('setInputGain', { db: 6 });
      await waitForEvent(client, 'inputGain');
      // Readings in flight may predate the change; wait for one after it
      let boostedLevel;
      for (let attempt = 0; attempt < 5; attempt++) {
        boostedLevel = await waitForEvent(client, 'inputLevel', 3000);
        if (boostedLevel.peakDb > TONE_LEVEL_DB + 3) break;
      }
      expect(boostedLevel.peakDb).toBeCloseTo(TONE_LEVEL_DB + 6, 0);
    });

    test('inputLevel is rate limited to about five per second', async () => {
      client = await connectClient();
      await becomeOwner(client);
      client.emit('setInput', { id: 'plughw:9,9' });
      await waitForEvent(client, 'inputLevel', 3000);

      let count = 0;
      client.on('inputLevel', () => { count++; });
      await sleep(2000);
      expect(count).toBeGreaterThanOrEqual(5);
      expect(count).toBeLessThanOrEqual(11);
    });
  });

  describe('Per-output volume', () => {
    test('outputs carry an integer 0-100 volume only when they support it', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');

      for (const output of state.outputs) {
        if ('volume' in output) {
          // Capability by presence — must be an AirPlay output, integer 0-100
          expect(output.id).toMatch(/^air(pair)?:/);
          expect(Number.isInteger(output.volume)).toBe(true);
          expect(output.volume).toBeGreaterThanOrEqual(0);
          expect(output.volume).toBeLessThanOrEqual(100);
        } else {
          // Local ALSA outputs have no software gain, so no volume field
          expect(output.id).not.toMatch(/^air(pair)?:/);
        }
      }
    });

    test('non-owner setOutputVolume is ignored', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const client2 = await connectClient();
      await waitForEvent(client2, 'state');

      // client2 is not the owner — no outputVolume should be broadcast
      client2.emit('setOutputVolume', { id: 'air:Kitchen', value: 50 });
      await expect(
        waitForEvent(client, 'outputVolume', 500)
      ).rejects.toThrow('Timeout');
      client2.disconnect();
    });

    test('setOutputVolume for an unknown output id is ignored', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      client.emit('setOutputVolume', { id: 'air:__nonexistent_device__', value: 50 });
      await expect(
        waitForEvent(client, 'outputVolume', 500)
      ).rejects.toThrow('Timeout');
    });

    test('setOutputVolume with a non-number value is ignored', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      client.emit('setOutputVolume', { id: 'air:__nonexistent_device__', value: 'loud' });
      await expect(
        waitForEvent(client, 'outputVolume', 500)
      ).rejects.toThrow('Timeout');
    });

    test('setOutputVolume clamps to 0-100 and broadcasts an integer outputVolume', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');

      const capable = state.outputs.find(o => typeof o.volume === 'number');
      if (!capable) {
        // No AirPlay outputs discovered in this environment (e.g. CI without
        // discoverable devices) — fall back to verifying the no-op guard so the
        // test stays deterministic. The clamp logic is unit-tested separately.
        client.emit('setOutputVolume', { id: 'air:__nonexistent_device__', value: 150 });
        await expect(
          waitForEvent(client, 'outputVolume', 500)
        ).rejects.toThrow('Timeout');
        return;
      }

      const broadcast = waitForEvent(client, 'outputVolume');
      client.emit('setOutputVolume', { id: capable.id, value: 150 });
      const event = await broadcast;
      expect(event.id).toBe(capable.id);
      expect(event.value).toBe(100); // clamped from 150
      expect(Number.isInteger(event.value)).toBe(true);
    });
  });

  describe('Config', () => {
    test('setConfig emits config and status events', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const configPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { defaultVolume: 60 });
      const config = await configPromise;
      expect(config.defaultVolume).toBe(60);
    });

    test('setConfig cannot change unitId', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');
      await becomeOwner(client);

      const configPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { unitId: 'ffffffffffffffff', defaultVolume: 61 });
      const config = await configPromise;
      expect(config.defaultVolume).toBe(61);
      expect(config.unitId).not.toBe('ffffffffffffffff');

      const secondClient = await connectClient();
      const secondState = await waitForEvent(secondClient, 'state');
      secondClient.disconnect();
      expect(secondState.unitId).toBe(state.unitId);
    });

    test('setConfig persists and sanitizes per-speaker default volumes', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const configPromise = waitForEvent(client, 'config');
      client.emit('setConfig', {
        defaultOutputVolumes: { 'air:Kitchen': 150, 'air:Office': 40.4, 'air:Bad': 'loud' }
      });
      const config = await configPromise;
      expect(config.defaultOutputVolumes).toEqual({ 'air:Kitchen': 100, 'air:Office': 40 });
    });
  });

  describe('Rejected setConfig values', () => {
    // Everything the socket receives for one event we care about, within a short window
    const collectEvents = (socket, eventNames) => {
      const received = [];
      for (const eventName of eventNames) socket.on(eventName, (data) => received.push({ eventName, data }));
      return received;
    };

    const NOISE_FLOOR_MESSAGE =
      'Noise floor must be from \u221290 to \u221230 dB and at least 3 dB below the silence threshold; not saved.';

    test('one bad key sends the sender one serverError naming it, plus config', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const errorPromise = waitForEvent(client, 'serverError');
      const configPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { autoOffNoiseFloorDb: -20 });
      expect((await errorPromise).message).toBe(NOISE_FLOOR_MESSAGE);
      expect((await configPromise).autoOffNoiseFloorDb).not.toBe(-20);
    });

    test('several bad keys produce one message listing each; valid keys still save', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const received = collectEvents(client, ['serverError', 'config']);
      client.emit('setConfig', { defaultVolume: 150, autoOffIdleMinutes: 5, autoconnectEnabled: false });
      await sleep(300);
      const errors = received.filter((event) => event.eventName === 'serverError');
      expect(errors).toHaveLength(1);
      expect(errors[0].data.message).toBe(
        'Not saved: Default volume must be from 0 to 100; Idle minutes must be a whole number from 15 to 240.'
      );
      const config = received.filter((event) => event.eventName === 'config').pop().data;
      expect(config.autoconnectEnabled).toBe(false);
      expect(config.defaultVolume).not.toBe(150);
      client.emit('setConfig', { autoconnectEnabled: true });
      await sleep(100);
    });

    test('a broken noise floor / threshold pair names both settings', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const errorPromise = waitForEvent(client, 'serverError');
      client.emit('setConfig', { autoOffSilenceThresholdDb: -60, autoOffNoiseFloorDb: -58 });
      const { message } = await errorPromise;
      expect(message).toContain('Silence threshold must be from \u221290 to \u221220 dB and at least 3 dB above the noise floor');
      expect(message).toContain(NOISE_FLOOR_MESSAGE.replace('; not saved.', ''));
    });

    test('an all-rejected payload reaches only the sender, with error and config', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const observer = await connectClient();
      await waitForEvent(observer, 'state');
      const senderEvents = collectEvents(client, ['serverError', 'config', 'status']);
      const observerEvents = collectEvents(observer, ['serverError', 'config', 'status']);
      try {
        client.emit('setConfig', { autoOffNoiseFloorDb: -20, defaultVolume: -1 });
        await sleep(300);
        expect(senderEvents.map((event) => event.eventName).sort()).toEqual(['config', 'serverError']);
        expect(observerEvents).toEqual([]);
      } finally {
        observer.disconnect();
      }
    });

    test('a rejected pair is reported even when other keys in the payload saved', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const received = collectEvents(client, ['serverError', 'status', 'config']);
      const statusPromise = waitForEvent(client, 'status', 5000);
      client.emit('setConfig', { defaultVolume: 62, autoOffSilenceThresholdDb: -60, autoOffNoiseFloorDb: -58 });
      await statusPromise;
      await sleep(100);
      const errors = received.filter((event) => event.eventName === 'serverError');
      expect(errors).toHaveLength(1);
      expect(errors[0].data.message).toMatch(/^Not saved: Silence threshold must be .*; Noise floor must be .*\.$/);
      expect(received.some((event) => event.eventName === 'status' && event.data.message === 'Settings saved')).toBe(true);
      expect(received.filter((event) => event.eventName === 'config').pop().data.defaultVolume).toBe(62);
    });

    test('a non-owner setConfig is ignored and gets no rejection serverError', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const observer = await connectClient();
      const observerState = await waitForEvent(observer, 'state');
      const received = collectEvents(observer, ['serverError', 'config', 'status']);
      const ownerReceived = collectEvents(client, ['serverError', 'config', 'status']);
      try {
        observer.emit('setConfig', { defaultVolume: 999, autoOffNoiseFloorDb: -20 });
        observer.emit('setConfig', { defaultVolume: 3 });
        await sleep(300);
        expect(received).toEqual([]);
        expect(ownerReceived).toEqual([]);
        const refreshed = await connectClient();
        expect((await waitForEvent(refreshed, 'state')).config.defaultVolume).toBe(observerState.config.defaultVolume);
        refreshed.disconnect();
      } finally {
        observer.disconnect();
      }
    });

    test('a rejected allowedHosts value is reported', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const errorPromise = waitForEvent(client, 'serverError');
      client.emit('setConfig', { allowedHosts: 'not-an-array' });
      expect((await errorPromise).message).toBe('Allowed hosts must be a list of at most 32 valid host names; not saved.');
    });

    test('a fully valid payload sends no serverError', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const received = collectEvents(client, ['serverError']);
      client.emit('setConfig', { defaultVolume: 61 });
      await sleep(300);
      expect(received).toEqual([]);
    });
  });

  describe('Idle auto-off config', () => {
    test('state.config carries both idle settings', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');
      expect(typeof state.config.autoOffIdleEnabled).toBe('boolean');
      expect(Number.isInteger(state.config.autoOffIdleMinutes)).toBe(true);
    });

    test('setConfig accepts autoOffIdleEnabled and autoOffIdleMinutes', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const configPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { autoOffIdleEnabled: false, autoOffIdleMinutes: 45 });
      const config = await configPromise;
      expect(config.autoOffIdleEnabled).toBe(false);
      expect(config.autoOffIdleMinutes).toBe(45);
    });

    test('setConfig ignores a silence threshold outside -90..-20 dBFS', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const validConfigPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { autoOffSilenceThresholdDb: -50 });
      expect((await validConfigPromise).autoOffSilenceThresholdDb).toBe(-50);

      for (const invalidThreshold of [-19, 0, -91, '-40', null]) {
        const configPromise = waitForEvent(client, 'config');
        client.emit('setConfig', { autoOffSilenceThresholdDb: invalidThreshold });
        expect((await configPromise).autoOffSilenceThresholdDb).toBe(-50);
      }
    });

    test('setConfig validates autoOffNoiseFloorDb', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const setConfig = async (payload) => {
        const configPromise = waitForEvent(client, 'config');
        client.emit('setConfig', payload);
        return configPromise;
      };

      // Both in one payload, valid: dead band of 20 dB
      let config = await setConfig({ autoOffSilenceThresholdDb: -50, autoOffNoiseFloorDb: -70 });
      expect(config.autoOffSilenceThresholdDb).toBe(-50);
      expect(config.autoOffNoiseFloorDb).toBe(-70);

      // Not a finite number in -90..-30
      for (const invalid of ['-65', null, NaN, {}, -91, -29, 0]) {
        config = await setConfig({ autoOffNoiseFloorDb: invalid });
        expect(config.autoOffNoiseFloorDb).toBe(-70);
      }

      // At, above or within 3 dB below the threshold: no usable dead band
      for (const noDeadBand of [-47, -48, -49, -50, -40]) {
        config = await setConfig({ autoOffNoiseFloorDb: noDeadBand });
        expect(config.autoOffNoiseFloorDb).toBe(-70);
      }

      // A threshold that closes the gap to the stored floor is rejected too
      config = await setConfig({ autoOffSilenceThresholdDb: -72 });
      expect(config.autoOffSilenceThresholdDb).toBe(-50);

      // A payload whose pair has no dead band changes neither field
      config = await setConfig({ autoOffSilenceThresholdDb: -60, autoOffNoiseFloorDb: -58, autoOffSilenceMinutes: 12 });
      expect(config.autoOffSilenceThresholdDb).toBe(-50);
      expect(config.autoOffNoiseFloorDb).toBe(-70);
      expect(config.autoOffSilenceMinutes).toBe(12);

      // Moving the pair together works, and exactly 3 dB is allowed
      config = await setConfig({ autoOffSilenceThresholdDb: -80, autoOffNoiseFloorDb: -83 });
      expect(config.autoOffSilenceThresholdDb).toBe(-80);
      expect(config.autoOffNoiseFloorDb).toBe(-83);

      // Restore sensible values for later tests
      config = await setConfig({ autoOffSilenceThresholdDb: -43, autoOffNoiseFloorDb: -62 });
      expect(config.autoOffNoiseFloorDb).toBe(-62);
    });

    test('setConfig validates every other scalar key by type and range', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const setConfig = async (payload) => {
        const configPromise = waitForEvent(client, 'config');
        client.emit('setConfig', payload);
        return configPromise;
      };

      const good = await setConfig({
        displayName: 'Valid Name', defaultInputId: 'plughw:1,0', defaultOutputIds: ['air:Kitchen'],
        defaultVolume: 40, autoconnectEnabled: true, autoconnectThreshold: 0.02,
        autoOffEnabled: false, autoOffSilenceMinutes: 20
      });
      expect(good.displayName).toBe('Valid Name');
      expect(good.defaultVolume).toBe(40);

      const bad = await setConfig({
        displayName: 'x'.repeat(65), defaultInputId: 5, defaultOutputIds: ['ok', 7],
        defaultVolume: 101, autoconnectEnabled: 'yes', autoconnectThreshold: 0,
        autoOffEnabled: 1, autoOffSilenceMinutes: 0
      });
      expect(bad.displayName).toBe('Valid Name');
      expect(bad.defaultInputId).toBe('plughw:1,0');
      expect(bad.defaultOutputIds).toEqual(['air:Kitchen']);
      expect(bad.defaultVolume).toBe(40);
      expect(bad.autoconnectEnabled).toBe(true);
      expect(bad.autoconnectThreshold).toBe(0.02);
      expect(bad.autoOffEnabled).toBe(false);
      expect(bad.autoOffSilenceMinutes).toBe(20);

      for (const volume of [-1, '50', NaN, null]) {
        expect((await setConfig({ defaultVolume: volume })).defaultVolume).toBe(40);
      }
      expect((await setConfig({ defaultInputId: null })).defaultInputId).toBeNull();
    });

    test('setConfig rejects allowedHosts with too many entries, long names or odd characters', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');
      const goodPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { allowedHosts: ['music.example.home', '[::1]:3000'] });
      expect((await goodPromise).allowedHosts).toEqual(['music.example.home', '::1']);

      const invalidLists = [
        Array.from({ length: 33 }, (_, index) => `h${index}.home`),
        ['a'.repeat(254)],
        ['bad host'],
        ['a/b.home']
      ];
      for (const invalid of invalidLists) {
        const configPromise = waitForEvent(client, 'config');
        client.emit('setConfig', { allowedHosts: invalid });
        const config = await configPromise;
        expect(config.allowedHosts).toEqual(['music.example.home', '::1']);
      }
      const resetPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { allowedHosts: [] });
      await resetPromise;
    });

    test('setConfig ignores out-of-range or non-integer idle settings', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const validConfigPromise = waitForEvent(client, 'config');
      client.emit('setConfig', { autoOffIdleEnabled: false, autoOffIdleMinutes: 45 });
      await validConfigPromise;

      for (const invalidMinutes of [0, -5, 14, 241, 30.5, '30', null]) {
        const configPromise = waitForEvent(client, 'config');
        client.emit('setConfig', { autoOffIdleMinutes: invalidMinutes, autoOffIdleEnabled: 'yes' });
        const config = await configPromise;
        expect(config.autoOffIdleMinutes).toBe(45);
        expect(config.autoOffIdleEnabled).toBe(false);
      }
    });
  });

  describe('Autoconnect', () => {
    test('setAutoconnect to listening emits autoconnect state', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const autoconnectPromise = waitForEvent(client, 'autoconnect');
      client.emit('setAutoconnect', { state: 'listening' });
      const autoconnect = await autoconnectPromise;
      expect(autoconnect.state).toBe('idle');
    });

    test('setAutoconnect to paused stops outputs and emits state', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      const autoconnectPromise = waitForEvent(client, 'autoconnect');
      client.emit('setAutoconnect', { state: 'paused' });
      const autoconnect = await autoconnectPromise;
      expect(autoconnect.state).toBe('paused');
    });

    test('invalid autoconnect state is ignored', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      client.emit('setAutoconnect', { state: 'invalid' });
      await expect(
        waitForEvent(client, 'autoconnect', 500)
      ).rejects.toThrow('Timeout');
    });
  });

  describe('Payload validation', () => {
    test('setInput with missing id is ignored', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      client.emit('setInput', {});
      await expect(
        waitForEvent(client, 'input', 500)
      ).rejects.toThrow('Timeout');
    });

    test('setOutput with non-array ids is ignored', async () => {
      client = await connectClient();
      await waitForEvent(client, 'state');

      client.emit('setOutput', { ids: 'not-an-array' });
      await expect(
        waitForEvent(client, 'output', 500)
      ).rejects.toThrow('Timeout');
    });
  });
  // Runs last: a reboot request releases all outputs
  describe('Host reboot', () => {
    test('state advertises canRebootHost when a reboot command is available', async () => {
      client = await connectClient();
      const state = await waitForEvent(client, 'state');
      expect(state.canRebootHost).toBe(true);
    });

    test('rebootHost from a non-owner is ignored', async () => {
      client = await connectClient();
      await becomeOwner(client);
      const observer = await connectClient();
      await waitForEvent(observer, 'state');

      observer.emit('rebootHost');
      await sleep(1500);
      expect(fs.existsSync(REBOOT_MARKER)).toBe(false);
      observer.disconnect();
    });

    test('rebootHost from the owner announces the restart, releases outputs, and runs the reboot command', async () => {
      client = await connectClient();
      await becomeOwner(client);

      const statusPromise = waitForEvent(client, 'status');
      const outputPromise = waitForEvent(client, 'output');
      client.emit('rebootHost');

      expect((await statusPromise).message).toMatch(/^Restarting /);
      expect(await outputPromise).toEqual({ ids: [] });

      const deadline = Date.now() + 4000;
      while (!fs.existsSync(REBOOT_MARKER) && Date.now() < deadline) await sleep(100);
      expect(fs.existsSync(REBOOT_MARKER)).toBe(true);
    });
  });
});

describe('BABEL_REBOOT_COMMAND switch', () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-reboot-switch-'));
  afterAll(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));

  // `rebootEnvironment` is merged over the environment; a value of undefined removes the variable
  async function withServer(rebootEnvironment, run) {
    const port = TEST_PORT + 2;
    const environment = { ...process.env, BABEL_PORT: String(port), DISABLE_PCM: '1', BABELPOD_DATA_DIR: dataDirectory, ...rebootEnvironment };
    Object.keys(environment).forEach((key) => environment[key] === undefined && delete environment[key]);
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.stdout.on('data', (data) => data.toString().includes('Babelpod listening') && resolve());
    });
    const socket = await connectClient({}, port);
    try {
      await run(socket);
    } finally {
      socket.disconnect();
      await new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGTERM'); });
    }
  }

  test('an empty BABEL_REBOOT_COMMAND turns reboot off: no canRebootHost, and rebootHost does nothing', async () => {
    await withServer({ BABEL_REBOOT_COMMAND: '' }, async (socket) => {
      const state = await waitForEvent(socket, 'state');
      expect(state).not.toHaveProperty('canRebootHost');
      await becomeOwner(socket);

      const events = [];
      socket.on('status', (event) => events.push(['status', event]));
      socket.on('output', (event) => events.push(['output', event]));
      socket.on('serverError', (event) => events.push(['serverError', event]));
      socket.emit('rebootHost');
      await sleep(1500);
      expect(events).toEqual([]);
    });
  }, 20000);

  test('with BABEL_REBOOT_COMMAND unset, the platform default applies (Linux can reboot, others cannot)', async () => {
    // Only the advertised state is checked: emitting rebootHost here would run the real default command
    await withServer({ BABEL_REBOOT_COMMAND: undefined }, async (socket) => {
      const state = await waitForEvent(socket, 'state');
      if (process.platform === 'linux') {
        expect(state.canRebootHost).toBe(true);
      } else {
        expect(state).not.toHaveProperty('canRebootHost');
      }
    });
  }, 20000);
});

describe('Local output whose aplay cannot start', () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-no-aplay-data-'));
  const emptyBinDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-no-aplay-bin-'));
  afterAll(() => {
    fs.rmSync(dataDirectory, { recursive: true, force: true });
    fs.rmSync(emptyBinDirectory, { recursive: true, force: true });
  });

  test('a missing aplay binary deselects the output with one message and the server keeps running', async () => {
    const port = TEST_PORT + 3;
    // No aplay anywhere on PATH, so the spawn fails (error then close, no exit)
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
      env: { ...process.env, PATH: emptyBinDirectory, BABEL_PORT: String(port), DISABLE_PCM: '1', BABELPOD_DATA_DIR: dataDirectory },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.stdout.on('data', (data) => data.toString().includes('Babelpod listening') && resolve());
    });
    const socket = await connectClient({}, port);
    try {
      await becomeOwner(socket);
      const serverErrors = [];
      socket.on('serverError', ({ message }) => serverErrors.push(message));
      const outputs = [];
      socket.on('output', ({ ids }) => outputs.push(ids));

      socket.emit('setOutput', { ids: ['plughw:7,0'] });
      await sleep(1000);
      expect(outputs).toEqual([['plughw:7,0'], []]);
      expect(serverErrors).toEqual(['plughw:7,0 could not be started and was turned off']);

      const observer = await connectClient({}, port);
      const state = await waitForEvent(observer, 'state');
      observer.disconnect();
      expect(state.selectedOutputs).toEqual([]);
      expect(child.exitCode).toBeNull();
    } finally {
      socket.disconnect();
      await new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGTERM'); });
    }
  }, 20000);
});

describe('BABELPOD_DATA_DIR', () => {
  const temporaryRoots = [];
  afterAll(() => { temporaryRoots.forEach((root) => fs.rmSync(root, { recursive: true, force: true })); });

  function makeRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-data-'));
    temporaryRoots.push(root);
    return root;
  }

  // Start a server on the data directory, wait until it listens, and return its output.
  function startServer(dataDirectory, port, workingDirectory = process.cwd()) {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
      env: { ...process.env, BABEL_PORT: String(port), DISABLE_PCM: '1', BABELPOD_DATA_DIR: dataDirectory },
      cwd: workingDirectory,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    const output = { stdout: '', stderr: '' };
    child.stderr.on('data', (data) => { output.stderr += data.toString(); });
    const ready = new Promise((resolve) => {
      child.stdout.on('data', (data) => {
        output.stdout += data.toString();
        if (output.stdout.includes('Babelpod listening')) resolve();
      });
    });
    const stop = () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGTERM'); });
    return { ready, stop, exited, output };
  }

  test('creates a missing directory and starts with defaults when the config file is corrupt', async () => {
    const dataDirectory = path.join(makeRoot(), 'nested', 'deeper');
    expect(fs.existsSync(dataDirectory)).toBe(false);
    // Corrupt config can only exist once the directory does, so check creation first
    const first = startServer(dataDirectory, TEST_PORT + 1);
    await first.ready;
    expect(fs.statSync(dataDirectory).isDirectory()).toBe(true);
    await first.stop();

    fs.writeFileSync(path.join(dataDirectory, 'babelpod.config.json'), '');
    const second = startServer(dataDirectory, TEST_PORT + 1);
    await second.ready;
    await second.stop();
    expect(second.output.stderr).toContain('Error parsing config file, using defaults');
  }, 30000);

  test('removes stale temporary files left by an interrupted write', async () => {
    const dataDirectory = makeRoot();
    const staleFile = path.join(dataDirectory, '.babelpod.config.json.123.tmp');
    fs.writeFileSync(staleFile, '{"partial');
    const server = startServer(dataDirectory, TEST_PORT + 1);
    await server.ready;
    await server.stop();
    expect(fs.existsSync(staleFile)).toBe(false);
  }, 20000);

  const runningAsRoot = process.getuid && process.getuid() === 0;
  const unlessRoot = runningAsRoot ? test.skip : test;

  unlessRoot('does not update the in-memory config when the save fails', async () => {
    const dataDirectory = makeRoot();
    const server = startServer(dataDirectory, TEST_PORT + 1);
    await server.ready;
    const socket = await connectClient({}, TEST_PORT + 1);
    await becomeOwner(socket);
    const originalVolume = socket._bufferedState.config.defaultVolume;
    // A read-only directory makes the atomic write fail
    fs.chmodSync(dataDirectory, 0o500);
    try {
      const errorPromise = waitForEvent(socket, 'serverError');
      socket.emit('setConfig', { defaultVolume: originalVolume === 77 ? 12 : 77 });
      expect((await errorPromise).message).toContain('Failed to save settings');
    } finally {
      fs.chmodSync(dataDirectory, 0o700);
    }
    const second = await connectClient({}, TEST_PORT + 1);
    const reconnected = await waitForEvent(second, 'state');
    expect(reconnected.config.defaultVolume).toBe(originalVolume);
    second.disconnect();
    socket.disconnect();
    await server.stop();
  }, 20000);

  unlessRoot('a failed input gain save sends a serverError', async () => {
    const dataDirectory = makeRoot();
    const server = startServer(dataDirectory, TEST_PORT + 1);
    await server.ready;
    const socket = await connectClient({}, TEST_PORT + 1);
    await becomeOwner(socket);
    fs.chmodSync(dataDirectory, 0o500);
    try {
      const errorPromise = waitForEvent(socket, 'serverError', 4000);
      socket.emit('setInputGain', { db: 6 });
      expect((await errorPromise).message).toBe('Input gain could not be saved.');
    } finally {
      fs.chmodSync(dataDirectory, 0o700);
    }
    socket.disconnect();
    await server.stop();
  }, 20000);

  test('persists the unit id in the config file and reuses it on restart', async () => {
    const dataDirectory = makeRoot();
    const first = startServer(dataDirectory, TEST_PORT + 1);
    await first.ready;
    await first.stop();
    const configPath = path.join(dataDirectory, 'babelpod.config.json');
    const { unitId } = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(unitId).toMatch(/^[0-9a-f]{16}$/);

    const second = startServer(dataDirectory, TEST_PORT + 1);
    await second.ready;
    await second.stop();
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).unitId).toBe(unitId);
  }, 30000);

  test('exits instead of running on defaults when the config path cannot be read', async () => {
    const dataDirectory = makeRoot();
    const configPath = path.join(dataDirectory, 'babelpod.config.json');
    fs.mkdirSync(configPath); // reading a directory fails with EISDIR
    const server = startServer(dataDirectory, TEST_PORT + 1);
    expect(await server.exited).toBe(1);
    const errorLines = server.output.stderr.trim().split('\n');
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toContain(`Fatal: cannot read config file ${configPath}`);
    expect(fs.statSync(configPath).isDirectory()).toBe(true);
  }, 20000);

  unlessRoot('exits instead of running on defaults when the config file is not readable', async () => {
    const dataDirectory = makeRoot();
    const configPath = path.join(dataDirectory, 'babelpod.config.json');
    fs.writeFileSync(configPath, '{"displayName":"Keep"}');
    fs.chmodSync(configPath, 0o000);
    const server = startServer(dataDirectory, TEST_PORT + 1);
    expect(await server.exited).toBe(1);
    expect(server.output.stderr.trim().split('\n')).toHaveLength(1);
    expect(server.output.stderr).toContain('Fatal: cannot read config file');
    fs.chmodSync(configPath, 0o600);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{"displayName":"Keep"}');
  }, 20000);

  test('exits when a corrupt config file cannot be moved aside', async () => {
    const dataDirectory = makeRoot();
    const configPath = path.join(dataDirectory, 'babelpod.config.json');
    fs.writeFileSync(configPath, '{"broken');
    // A non-empty directory in the way makes the rename fail
    fs.mkdirSync(`${configPath}.corrupt`);
    fs.writeFileSync(path.join(`${configPath}.corrupt`, 'file'), 'x');
    const server = startServer(dataDirectory, TEST_PORT + 1);
    expect(await server.exited).toBe(1);
    expect(server.output.stderr).toContain('could not be moved to');
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{"broken');
  }, 20000);

  test('replaces an existing .corrupt file with the newest corrupt config', async () => {
    const dataDirectory = makeRoot();
    const configPath = path.join(dataDirectory, 'babelpod.config.json');
    fs.writeFileSync(`${configPath}.corrupt`, 'older corrupt file');
    fs.writeFileSync(configPath, '{"newer');
    const server = startServer(dataDirectory, TEST_PORT + 1);
    await server.ready;
    await server.stop();
    expect(fs.readFileSync(`${configPath}.corrupt`, 'utf8')).toBe('{"newer');
  }, 20000);

  test('names the data directory when the legacy migration fails', () => {
    const { migrateLegacyData } = require('../lib/dataDirectory');
    const legacyDirectory = makeRoot();
    const dataDirectory = makeRoot();
    fs.writeFileSync(path.join(legacyDirectory, 'babelpod.config.json'), '{}');
    const copySpy = jest.spyOn(fs, 'cpSync').mockImplementation(() => { throw new Error('disk full'); });
    try {
      expect(() => migrateLegacyData(legacyDirectory, dataDirectory, { info: () => {} }))
        .toThrow(`data directory ${dataDirectory}: disk full`);
    } finally {
      copySpy.mockRestore();
    }
  });

  test('flushes copied files to disk before the rename', () => {
    const { migrateLegacyData } = require('../lib/dataDirectory');
    const legacyDirectory = makeRoot();
    const dataDirectory = makeRoot();
    fs.mkdirSync(path.join(legacyDirectory, '.matter-storage'));
    fs.writeFileSync(path.join(legacyDirectory, '.matter-storage', 'fabric'), 'secret');
    const order = [];
    const originalRename = fs.renameSync;
    const syncSpy = jest.spyOn(fs, 'fsyncSync').mockImplementation(() => { order.push('fsync'); });
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => { order.push('rename'); return originalRename(from, to); });
    try {
      migrateLegacyData(legacyDirectory, dataDirectory, { info: () => {} });
    } finally {
      syncSpy.mockRestore();
      renameSpy.mockRestore();
    }
    expect(order.indexOf('fsync')).toBeGreaterThanOrEqual(0);
    expect(order.lastIndexOf('fsync')).toBeLessThan(order.indexOf('rename'));
  });

  test('keeps an unreadable config file as .corrupt instead of overwriting it', async () => {
    const dataDirectory = makeRoot();
    const configPath = path.join(dataDirectory, 'babelpod.config.json');
    fs.writeFileSync(configPath, '{"displayName": "Kitch');
    const server = startServer(dataDirectory, TEST_PORT + 1);
    await server.ready;
    const socket = await connectClient({}, TEST_PORT + 1);
    await becomeOwner(socket);
    socket.emit('setConfig', { defaultVolume: 33 });
    await waitForEvent(socket, 'status');
    socket.disconnect();
    await server.stop();
    expect(fs.readFileSync(`${configPath}.corrupt`, 'utf8')).toBe('{"displayName": "Kitch');
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).defaultVolume).toBe(33);
    expect(server.output.stderr).toContain('Corrupt config file moved to');
  }, 30000);

  test('only removes its own temporary files, never foreign .tmp files', async () => {
    const dataDirectory = makeRoot();
    fs.writeFileSync(path.join(dataDirectory, 'x.tmp'), 'keep me');
    fs.writeFileSync(path.join(dataDirectory, '.other.tmp'), 'keep me too');
    fs.writeFileSync(path.join(dataDirectory, '.babelpod.config.json.42.tmp'), 'stale');
    const server = startServer(dataDirectory, TEST_PORT + 1);
    await server.ready;
    await server.stop();
    const remaining = fs.readdirSync(dataDirectory);
    expect(remaining).toEqual(expect.arrayContaining(['.other.tmp', 'x.tmp']));
    expect(remaining).not.toContain('.babelpod.config.json.42.tmp');
  }, 20000);

  test('in the app directory it removes only stale atomic-write temporary files', () => {
    const { removeStaleTemporaryFiles } = require('../lib/dataDirectory');
    const directory = makeRoot();
    const kept = [
      'index.js', 'package.json', 'babelpod.config.json', 'clients.json', '.gitignore',
      '.babelpod.config.json.tmp', 'babelpod.config.json.42.tmp', '.babelpod.config.json.42.tmp.bak',
      '.package.json.42.tmp', '.clients.json.4x.tmp', `.clients.json.${process.pid}.tmp`
    ];
    for (const name of [...kept, '.babelpod.config.json.42.tmp', '.clients.json.43.tmp']) {
      fs.writeFileSync(path.join(directory, name), 'contents');
    }
    fs.mkdirSync(path.join(directory, '.clients.json.44.tmp'));
    const removed = removeStaleTemporaryFiles(directory, { info: () => {} });
    expect(removed.sort()).toEqual(['.babelpod.config.json.42.tmp', '.clients.json.43.tmp']);
    expect(fs.readdirSync(directory).sort()).toEqual([...kept, '.clients.json.44.tmp'].sort());
  });

  test('without BABELPOD_DATA_DIR the server cleans stale temporary files from the app directory', async () => {
    const appDirectory = makeRoot();
    const repositoryDirectory = path.join(__dirname, '..');
    fs.copyFileSync(path.join(repositoryDirectory, 'index.js'), path.join(appDirectory, 'index.js'));
    for (const name of ['lib', 'node_modules', 'index.html', 'package.json']) {
      fs.symlinkSync(path.join(repositoryDirectory, name), path.join(appDirectory, name));
    }
    fs.writeFileSync(path.join(appDirectory, '.clients.json.42.tmp'), 'stale');
    fs.writeFileSync(path.join(appDirectory, 'x.tmp'), 'keep');
    const environment = { ...process.env, BABEL_PORT: String(TEST_PORT + 1), DISABLE_PCM: '1' };
    delete environment.BABELPOD_DATA_DIR;
    const child = spawn(process.execPath, [path.join(appDirectory, 'index.js')], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise((resolve) => {
      let stdout = '';
      child.stdout.on('data', (data) => {
        stdout += data;
        if (stdout.includes('Babelpod listening')) resolve();
      });
    });
    await new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGTERM'); });
    const remaining = fs.readdirSync(appDirectory);
    expect(remaining).toContain('x.tmp');
    expect(remaining).not.toContain('.clients.json.42.tmp');
  }, 20000);

  test('carries paired clients across when moving to BABELPOD_DATA_DIR', () => {
    const { migrateLegacyData } = require('../lib/dataDirectory');
    const legacyDirectory = makeRoot();
    const dataDirectory = makeRoot();
    fs.writeFileSync(path.join(legacyDirectory, 'clients.json'), '{"clients":[]}');
    expect(migrateLegacyData(legacyDirectory, dataDirectory, { info: () => {} })).toEqual(['clients.json']);
    expect(fs.readFileSync(path.join(dataDirectory, 'clients.json'), 'utf8')).toBe('{"clients":[]}');
    expect(fs.existsSync(path.join(legacyDirectory, 'clients.json'))).toBe(true);
  });

  test('without BABELPOD_DATA_DIR it leaves foreign .tmp files in the app directory alone', () => {
    const { removeStaleTemporaryFiles } = require('../lib/dataDirectory');
    const directory = makeRoot();
    fs.writeFileSync(path.join(directory, 'x.tmp'), 'keep');
    expect(removeStaleTemporaryFiles(directory, { info: () => {} })).toEqual([]);
    expect(fs.existsSync(path.join(directory, 'x.tmp'))).toBe(true);
  });

  test('exits with one clear error line when the directory cannot be created', async () => {
    const root = makeRoot();
    const blocker = path.join(root, 'a-file');
    fs.writeFileSync(blocker, '');
    const server = startServer(path.join(blocker, 'data'), TEST_PORT + 1);
    expect(await server.exited).toBe(1);
    const errorLines = server.output.stderr.trim().split('\n');
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toContain('Fatal: BABELPOD_DATA_DIR');
    expect(errorLines[0]).toContain(path.join(blocker, 'data'));
  }, 20000);

  unlessRoot('exits with one clear error line when the directory is not writable', async () => {
    const dataDirectory = makeRoot();
    fs.chmodSync(dataDirectory, 0o500);
    try {
      const server = startServer(dataDirectory, TEST_PORT + 1);
      expect(await server.exited).toBe(1);
      expect(server.output.stderr.trim().split('\n')).toHaveLength(1);
      expect(server.output.stderr).toContain('is not usable');
    } finally {
      fs.chmodSync(dataDirectory, 0o700);
    }
  }, 20000);

  test('resolves a relative path against the working directory and logs it', async () => {
    const root = fs.realpathSync(makeRoot());
    const server = startServer('relative-data', TEST_PORT + 1, root);
    await server.ready;
    await server.stop();
    expect(fs.statSync(path.join(root, 'relative-data')).isDirectory()).toBe(true);
    expect(server.output.stdout).toContain(`Data directory: ${path.join(root, 'relative-data')}`);
  }, 20000);

  test('finishes an interrupted migration and ignores a half-copied leftover', () => {
    const { migrateLegacyData } = require('../lib/dataDirectory');
    const legacyDirectory = makeRoot();
    const dataDirectory = makeRoot();
    const quietLog = { info: () => {} };
    fs.mkdirSync(path.join(legacyDirectory, '.matter-storage'));
    fs.writeFileSync(path.join(legacyDirectory, '.matter-storage', 'fabric'), 'full credentials');
    fs.writeFileSync(path.join(legacyDirectory, 'babelpod.config.json'), '{"displayName":"Old"}');
    // What a power cut mid-copy leaves behind
    fs.mkdirSync(path.join(dataDirectory, '.matter-storage.partial'));
    fs.writeFileSync(path.join(dataDirectory, '.matter-storage.partial', 'fabric'), 'full cred');
    fs.writeFileSync(path.join(dataDirectory, 'babelpod.config.json.partial'), '{"displayN');

    migrateLegacyData(legacyDirectory, dataDirectory, quietLog);
    expect(fs.readFileSync(path.join(dataDirectory, '.matter-storage', 'fabric'), 'utf8')).toBe('full credentials');
    expect(fs.readFileSync(path.join(dataDirectory, 'babelpod.config.json'), 'utf8')).toBe('{"displayName":"Old"}');
    expect(fs.readdirSync(dataDirectory).sort()).toEqual(['.matter-storage', 'babelpod.config.json']);
  });

  test('a copy that fails midway leaves no destination, so the next boot retries', () => {
    const { migrateLegacyData } = require('../lib/dataDirectory');
    const legacyDirectory = makeRoot();
    const dataDirectory = makeRoot();
    fs.mkdirSync(path.join(legacyDirectory, '.matter-storage'));
    const copySpy = jest.spyOn(fs, 'cpSync').mockImplementation((source, destination) => {
      fs.mkdirSync(destination);
      throw new Error('power cut');
    });
    try {
      expect(() => migrateLegacyData(legacyDirectory, dataDirectory, { info: () => {} })).toThrow('power cut');
    } finally {
      copySpy.mockRestore();
    }
    expect(fs.readdirSync(dataDirectory)).toEqual([]);
    expect(migrateLegacyData(legacyDirectory, dataDirectory, { info: () => {} })).toEqual(['.matter-storage']);
  });

  test('copies legacy config and Matter storage once, leaving the originals', () => {
    const { migrateLegacyData } = require('../lib/dataDirectory');
    const legacyDirectory = makeRoot();
    const dataDirectory = makeRoot();
    fs.writeFileSync(path.join(legacyDirectory, 'babelpod.config.json'), '{"displayName":"Old"}');
    fs.mkdirSync(path.join(legacyDirectory, '.matter-storage'));
    fs.writeFileSync(path.join(legacyDirectory, '.matter-storage', 'fabric'), 'secret');
    const quietLog = { info: () => {} };

    expect(migrateLegacyData(legacyDirectory, dataDirectory, quietLog)).toEqual(['babelpod.config.json', '.matter-storage']);
    expect(fs.readFileSync(path.join(dataDirectory, 'babelpod.config.json'), 'utf8')).toBe('{"displayName":"Old"}');
    expect(fs.readFileSync(path.join(dataDirectory, '.matter-storage', 'fabric'), 'utf8')).toBe('secret');
    expect(fs.existsSync(path.join(legacyDirectory, 'babelpod.config.json'))).toBe(true);
    expect(fs.existsSync(path.join(legacyDirectory, '.matter-storage', 'fabric'))).toBe(true);

    // A second run never overwrites what is already in the data directory
    fs.writeFileSync(path.join(dataDirectory, 'babelpod.config.json'), '{"displayName":"New"}');
    expect(migrateLegacyData(legacyDirectory, dataDirectory, quietLog)).toEqual([]);
    expect(fs.readFileSync(path.join(dataDirectory, 'babelpod.config.json'), 'utf8')).toBe('{"displayName":"New"}');
    // Same directory: nothing to do
    expect(migrateLegacyData(legacyDirectory, legacyDirectory, quietLog)).toEqual([]);
  });
});
