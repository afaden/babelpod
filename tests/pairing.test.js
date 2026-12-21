// POST /api/pair and the pairing window (docs/auth-design.md § 3). Each server
// runs on its own free port and data directory. The rate limit (5 a minute) is
// global, so each describe block that sends many requests gets its own server.
const { spawn } = require('child_process');
const { io: ioClient } = require('socket.io-client');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { createClientTokenStore, MAXIMUM_CLIENTS } = require('../lib/clientTokens');

jest.setTimeout(30000); // each test starts a real server

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
const temporaryDirectories = [];
afterAll(() => temporaryDirectories.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));

function makeDataDirectory(config) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-pairing-test-'));
  temporaryDirectories.push(directory);
  if (config) writeConfig(directory, config);
  return directory;
}

function writeConfig(directory, config) {
  fs.writeFileSync(path.join(directory, 'babelpod.config.json'), JSON.stringify(config));
}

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

function waitForOutput(output, text) {
  return new Promise((resolve) => {
    const check = () => (output.stdout.includes(text) ? resolve() : setTimeout(check, 20));
    check();
  });
}

async function startServer(dataDirectory) {
  const port = await findFreePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: { ...process.env, BABEL_PORT: String(port), DISABLE_PCM: '1', BABELPOD_DATA_DIR: dataDirectory },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (data) => { output.stdout += data; });
  child.stderr.on('data', (data) => { output.stderr += data; });
  await waitForOutput(output, 'Babelpod listening');
  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.on('exit', resolve);
    child.kill('SIGTERM');
  });
  const openPairingWindow = async () => {
    const previousOutput = output.stdout.length;
    child.kill('SIGUSR2');
    await new Promise((resolve) => {
      const check = () => (output.stdout.slice(previousOutput).includes('Pairing window open for 2 minutes') ? resolve() : setTimeout(check, 20));
      check();
    });
  };
  return { port, output, stop, openPairingWindow, child };
}

// POST /api/pair. `body` is sent as-is when it is a string, as JSON otherwise.
function pair(port, body = { label: 'Test phone' }, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, path: '/api/pair', method: 'POST',
      headers: { Host: `localhost:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers }
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ statusCode: response.statusCode, headers: response.headers, text, json });
      });
    });
    request.on('error', reject);
    request.end(payload);
  });
}

// Resolves { state } on connection or { error } on connect_error.
function attemptConnection(port, options = {}) {
  return new Promise((resolve) => {
    const socket = ioClient(`http://localhost:${port}`, { forceNew: true, transports: ['websocket'], reconnection: false, ...options });
    socket.on('state', (state) => { socket.disconnect(); resolve({ state }); });
    socket.on('connect_error', (error) => { socket.disconnect(); resolve({ error }); });
  });
}

const storedClients = (directory) => {
  const clientsPath = path.join(directory, 'clients.json');
  return fs.existsSync(clientsPath) ? JSON.parse(fs.readFileSync(clientsPath, 'utf8')).clients : [];
};

describe('authMode off: pairing is open', () => {
  let server;
  let dataDirectory;
  let paired;

  beforeAll(async () => {
    dataDirectory = makeDataDirectory();
    server = await startServer(dataDirectory);
    paired = await pair(server.port, { label: '  Kitchen\u0007 iPad  ' });
  });
  afterAll(() => server?.stop());

  test('returns id, token and the cleaned label, with an HttpOnly SameSite=Strict cookie', () => {
    expect(paired.statusCode).toBe(200);
    expect(paired.headers['cache-control']).toBe('no-store');
    expect(paired.json).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), token: expect.any(String), label: 'Kitchen iPad' });
    const [cookie] = paired.headers['set-cookie'];
    expect(cookie).toContain(`babelpod_token=${paired.json.token};`);
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Strict/);
    expect(cookie).toMatch(/; Path=\//);
    expect(cookie).toMatch(/; Max-Age=315360000/);
    expect(cookie).not.toMatch(/Secure/);
    expect(storedClients(dataDirectory)).toEqual([expect.objectContaining({ id: paired.json.id, label: 'Kitchen iPad' })]);
  });

  test('an oversized body gets 413', async () => {
    const response = await pair(server.port, { label: 'x'.repeat(2000) });
    expect(response.statusCode).toBe(413);
    expect(response.json.error).toMatch(/too large/);
  });

  test('a non-string label gets 400', async () => {
    const response = await pair(server.port, { label: 42 });
    expect(response.statusCode).toBe(400);
    expect(response.json.error).toBe('label must be a string.');
  });

  test('malformed JSON and a non-JSON content type get 400', async () => {
    expect((await pair(server.port, '{"label":')).statusCode).toBe(400);
    const plainText = await pair(server.port, 'label=Phone', { 'Content-Type': 'text/plain' });
    expect(plainText.statusCode).toBe(400);
    expect(plainText.json.error).toMatch(/JSON/);
    expect(storedClients(dataDirectory)).toHaveLength(1);
  });

  test('a bad Host or a cross-origin Origin gets 403 before the route', async () => {
    const badHost = await pair(server.port, undefined, { Host: 'evil.example' });
    expect(badHost.statusCode).toBe(403);
    expect(badHost.headers['set-cookie']).toBeUndefined();
    const crossOrigin = await pair(server.port, undefined, { Origin: 'http://evil.example' });
    expect(crossOrigin.statusCode).toBe(403);
    expect(crossOrigin.headers['set-cookie']).toBeUndefined();
    expect(storedClients(dataDirectory)).toHaveLength(1);
  });

  test('the token works in a later required-mode server on the same data directory', async () => {
    await server.stop();
    writeConfig(dataDirectory, { authMode: 'required' });
    server = await startServer(dataDirectory);
    expect((await attemptConnection(server.port)).error.message).toBe('unauthorized');
    const { state } = await attemptConnection(server.port, { auth: { token: paired.json.token } });
    expect(state.config.authMode).toBe('required');
  });
});

describe('authMode required: the pairing window', () => {
  let server;
  let dataDirectory;
  let paired;

  beforeAll(async () => {
    dataDirectory = makeDataDirectory({ authMode: 'required' });
    server = await startServer(dataDirectory);
  });
  afterAll(() => server?.stop());

  test('closed: 403 with a clear message, nothing written', async () => {
    const response = await pair(server.port);
    expect(response.statusCode).toBe(403);
    expect(response.json.error).toBe('Pairing is closed. Press the button on your AirSpin, then try again.');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(storedClients(dataDirectory)).toEqual([]);
  });

  test('SIGUSR2 opens it; one pairing succeeds and closes it', async () => {
    await server.openPairingWindow();
    paired = await pair(server.port, { label: 'New phone' });
    expect(paired.statusCode).toBe(200);
    expect(paired.json.label).toBe('New phone');
    const [cookie] = paired.headers['set-cookie'];
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Strict/);
    const second = await pair(server.port, { label: 'Second phone' });
    expect(second.statusCode).toBe(403);
    expect(storedClients(dataDirectory)).toHaveLength(1);
  });

  test('the token authenticates a Socket.IO handshake, by auth.token and by cookie', async () => {
    const byToken = await attemptConnection(server.port, { auth: { token: paired.json.token } });
    expect(byToken.state.config.authMode).toBe('required');
    const cookie = paired.headers['set-cookie'][0].split(';')[0];
    const byCookie = await attemptConnection(server.port, { extraHeaders: { Cookie: cookie } });
    expect(byCookie.state.config.authMode).toBe('required');
  });

  test('never logs the token; logs the label and id', () => {
    const logs = server.output.stdout + server.output.stderr;
    expect(logs).toContain(`Paired client "New phone" (${paired.json.id})`);
    expect(logs).not.toContain(paired.json.token);
  });
});

describe('rate limit', () => {
  test('the sixth pairing in a minute gets 429 with Retry-After, in off mode', async () => {
    const server = await startServer(makeDataDirectory());
    try {
      const statuses = [];
      for (let request = 0; request < 5; request += 1) statuses.push((await pair(server.port)).statusCode);
      expect(statuses).toEqual([200, 200, 200, 200, 200]);
      const limited = await pair(server.port);
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
      expect(limited.json.error).toMatch(/Too many pairing requests/);
    } finally {
      await server.stop();
    }
  });

  test('invalid requests do not count against it', async () => {
    const server = await startServer(makeDataDirectory());
    try {
      for (let request = 0; request < 10; request += 1) expect((await pair(server.port, { label: 42 })).statusCode).toBe(400);
      expect((await pair(server.port)).statusCode).toBe(200);
    } finally {
      await server.stop();
    }
  });

  test('in required mode, polling while the window is closed is never limited, and pairing still works after SIGUSR2', async () => {
    const server = await startServer(makeDataDirectory({ authMode: 'required' }));
    try {
      const statuses = [];
      for (let request = 0; request < 20; request += 1) statuses.push((await pair(server.port)).statusCode);
      expect(statuses).toEqual(Array(20).fill(403));
      await server.openPairingWindow();
      expect((await pair(server.port)).statusCode).toBe(200);
    } finally {
      await server.stop();
    }
  });

  test('inside an open window, attempts are still limited', async () => {
    // At the client cap each attempt gets 409 and leaves the window open.
    const dataDirectory = makeDataDirectory({ authMode: 'required' });
    const store = createClientTokenStore({ directory: dataDirectory, logger: silentLogger });
    for (let client = 0; client < MAXIMUM_CLIENTS; client += 1) store.createClient(`Client ${client}`);
    const server = await startServer(dataDirectory);
    try {
      await server.openPairingWindow();
      for (let request = 0; request < 5; request += 1) expect((await pair(server.port)).statusCode).toBe(409);
      const limited = await pair(server.port);
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    } finally {
      await server.stop();
    }
  });
});

test(`with ${MAXIMUM_CLIENTS} paired clients the next pairing gets 409 and nothing is written`, async () => {
  const dataDirectory = makeDataDirectory();
  const store = createClientTokenStore({ directory: dataDirectory, logger: silentLogger });
  for (let client = 0; client < MAXIMUM_CLIENTS; client += 1) store.createClient(`Client ${client}`);
  const before = fs.readFileSync(path.join(dataDirectory, 'clients.json'), 'utf8');
  const server = await startServer(dataDirectory);
  try {
    const response = await pair(server.port);
    expect(response.statusCode).toBe(409);
    expect(response.json.error).toBe('Too many paired clients. Remove one in settings first.');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(fs.readFileSync(path.join(dataDirectory, 'clients.json'), 'utf8')).toBe(before);
  } finally {
    await server.stop();
  }
});
