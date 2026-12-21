// authMode and the Socket.IO handshake gate (docs/auth-design.md § 2 and § 4).
// Each server runs on its own free port and data directory; tokens are made
// by pointing the client token store at that directory before the server starts.
const { spawn } = require('child_process');
const { io: ioClient } = require('socket.io-client');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { createClientTokenStore } = require('../lib/clientTokens');
const { tokenFromCookieHeader, tokenFromHandshake, clientForHandshake, MAXIMUM_TOKEN_LENGTH } = require('../lib/clientAuthentication');
const { removeStaleTemporaryFiles } = require('../lib/dataDirectory');

jest.setTimeout(30000); // each test starts a real server

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
const temporaryDirectories = [];
afterAll(() => temporaryDirectories.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));

function makeDataDirectory(config) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-auth-test-'));
  temporaryDirectories.push(directory);
  if (config) fs.writeFileSync(path.join(directory, 'babelpod.config.json'), JSON.stringify(config));
  return directory;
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

async function startServer(dataDirectory) {
  const port = await findFreePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: { ...process.env, BABEL_PORT: String(port), DISABLE_PCM: '1', BABELPOD_DATA_DIR: dataDirectory },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const output = { stdout: '', stderr: '' };
  child.stderr.on('data', (data) => { output.stderr += data; });
  await new Promise((resolve) => {
    child.stdout.on('data', (data) => {
      output.stdout += data;
      if (output.stdout.includes('Babelpod listening')) resolve();
    });
  });
  const stop = () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGTERM'); });
  return { port, output, stop };
}

// Resolves { state } on connection or { error } on connect_error.
function attemptConnection(port, options = {}) {
  return new Promise((resolve) => {
    const socket = ioClient(`http://localhost:${port}`, { forceNew: true, transports: ['websocket'], reconnection: false, ...options });
    socket.on('state', (state) => { socket.disconnect(); resolve({ state }); });
    socket.on('connect_error', (error) => { socket.disconnect(); resolve({ error }); });
  });
}

function get(port, requestPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: requestPath, headers: { Host: `localhost:${port}` } }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ statusCode: response.statusCode, body }));
    }).on('error', reject);
  });
}

describe('clientAuthentication', () => {
  const store = { verifyToken: jest.fn((token) => (token === 'good' ? { id: 'abc', label: 'Phone' } : null)) };

  test('reads the babelpod_token cookie among others', () => {
    expect(tokenFromCookieHeader('theme=dark; babelpod_token=abc123; other=1')).toBe('abc123');
    expect(tokenFromCookieHeader('babelpod_token_x=no; x=babelpod_token')).toBeNull();
    expect(tokenFromCookieHeader(undefined)).toBeNull();
  });

  test('prefers auth.token and never falls back to the cookie', () => {
    expect(tokenFromHandshake({ auth: { token: 'a' }, headers: { cookie: 'babelpod_token=b' } })).toBe('a');
    expect(tokenFromHandshake({ auth: { token: 42 }, headers: { cookie: 'babelpod_token=b' } })).toBeNull();
    expect(tokenFromHandshake({ auth: {}, headers: { cookie: 'babelpod_token=b' } })).toBe('b');
  });

  test('refuses an over-long or empty token without hashing it', () => {
    store.verifyToken.mockClear();
    expect(clientForHandshake({ auth: { token: 'x'.repeat(MAXIMUM_TOKEN_LENGTH + 1) }, headers: {} }, store)).toBeNull();
    expect(clientForHandshake({ auth: { token: '' }, headers: {} }, store)).toBeNull();
    expect(store.verifyToken).not.toHaveBeenCalled();
    expect(clientForHandshake({ auth: { token: 'x'.repeat(MAXIMUM_TOKEN_LENGTH) }, headers: {} }, store)).toBeNull();
    expect(store.verifyToken).toHaveBeenCalledTimes(1);
    expect(clientForHandshake({ auth: { token: 'good' }, headers: {} }, store)).toEqual({ id: 'abc', label: 'Phone' });
  });
});

test('removeStaleTemporaryFiles also removes a stale clients.json temporary file', () => {
  const directory = makeDataDirectory();
  fs.writeFileSync(path.join(directory, '.clients.json.77.tmp'), '{"partial');
  fs.writeFileSync(path.join(directory, '.clients.json.tmp'), 'not ours');
  expect(removeStaleTemporaryFiles(directory, silentLogger)).toEqual(['.clients.json.77.tmp']);
  expect(fs.readdirSync(directory)).toEqual(['.clients.json.tmp']);
});

describe('authMode off (default)', () => {
  test('a tokenless client connects and sees authMode off', async () => {
    const server = await startServer(makeDataDirectory());
    try {
      const { state, error } = await attemptConnection(server.port);
      expect(error).toBeUndefined();
      expect(state.config.authMode).toBe('off');
    } finally {
      await server.stop();
    }
  });
});

describe('authMode required', () => {
  let server;
  let dataDirectory;
  let validToken;
  let revokedToken;

  beforeAll(async () => {
    dataDirectory = makeDataDirectory({ authMode: 'required', displayName: 'StateMarkerName' });
    const store = createClientTokenStore({ directory: dataDirectory, logger: silentLogger });
    validToken = store.createClient('Test phone').token;
    const revoked = store.createClient('Lost phone');
    revokedToken = revoked.token;
    store.revokeClient(revoked.id);
    server = await startServer(dataDirectory);
  });
  afterAll(() => server?.stop());

  test('refuses a tokenless connection with unauthorized', async () => {
    const { error } = await attemptConnection(server.port);
    expect(error.message).toBe('unauthorized');
  });

  test('accepts a valid auth.token and sends state', async () => {
    const { state } = await attemptConnection(server.port, { auth: { token: validToken } });
    expect(state.config.authMode).toBe('required');
  });

  test('accepts a valid babelpod_token cookie and sends state', async () => {
    const { state } = await attemptConnection(server.port, { extraHeaders: { Cookie: `theme=dark; babelpod_token=${validToken}` } });
    expect(state.config.authMode).toBe('required');
  });

  test('refuses a 129-character token', async () => {
    const { error } = await attemptConnection(server.port, { auth: { token: 'a'.repeat(129) } });
    expect(error.message).toBe('unauthorized');
  });

  test('refuses a revoked token and an unknown token', async () => {
    expect((await attemptConnection(server.port, { auth: { token: revokedToken } })).error.message).toBe('unauthorized');
    expect((await attemptConnection(server.port, { auth: { token: 'not-a-real-token' } })).error.message).toBe('unauthorized');
  });

  test('a cross-origin handshake carrying a valid cookie is refused by the Origin check', async () => {
    const { error } = await attemptConnection(server.port, {
      extraHeaders: { Cookie: `babelpod_token=${validToken}`, Origin: 'http://evil.example' }
    });
    expect(error).toBeDefined();
    expect(error.message).not.toBe('unauthorized');
  });

  test('GET / and the Socket.IO client script are served without a token and carry no state', async () => {
    const page = await get(server.port, '/');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<html');
    expect(page.body).not.toContain('StateMarkerName');
    expect((await get(server.port, '/socket.io/socket.io.js')).statusCode).toBe(200);
  });

  test('never logs a token', () => {
    const logs = server.output.stdout + server.output.stderr;
    expect(logs).toContain('authenticated as paired client "Test phone"');
    expect(logs).not.toContain(validToken);
    expect(logs).not.toContain(revokedToken);
  });

  test('records the last-used time on shutdown', async () => {
    await server.stop();
    const { clients } = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'clients.json'), 'utf8'));
    expect(clients).toHaveLength(1);
    expect(clients[0].lastUsedAt).toEqual(expect.any(Number));
    server = null;
  });
});

// Only the setConfig allowlist keeps authMode out today; these must fail if it
// is ever added there without the pairing and token-holder checks.
describe('setConfig cannot change authMode', () => {
  function connectAsOwner(port, options = {}) {
    return new Promise((resolve, reject) => {
      const socket = ioClient(`http://localhost:${port}`, { forceNew: true, transports: ['websocket'], reconnection: false, ...options });
      socket.on('connect_error', reject);
      socket.once('state', () => {
        socket.once('session', () => resolve(socket));
        socket.emit('takeover');
        setTimeout(() => resolve(socket), 300); // already the owner: no session event
      });
    });
  }

  function sendConfig(socket, settings) {
    return new Promise((resolve) => {
      socket.once('config', resolve);
      socket.emit('setConfig', settings);
    });
  }

  const storedAuthMode = (dataDirectory) => {
    const configPath = path.join(dataDirectory, 'babelpod.config.json');
    return fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')).authMode : undefined;
  };

  test('in off mode the owner cannot turn auth on', async () => {
    const dataDirectory = makeDataDirectory();
    const server = await startServer(dataDirectory);
    try {
      const owner = await connectAsOwner(server.port);
      expect((await sendConfig(owner, { authMode: 'required' })).authMode).toBe('off');
      const saved = await sendConfig(owner, { authMode: 'required', displayName: 'Saved name' });
      owner.disconnect();
      expect(saved.displayName).toBe('Saved name');
      expect(saved.authMode).toBe('off');
      expect([undefined, 'off']).toContain(storedAuthMode(dataDirectory));
      const { state, error } = await attemptConnection(server.port);
      expect(error).toBeUndefined();
      expect(state.config.authMode).toBe('off');
    } finally {
      await server.stop();
    }
  });

  test('in required mode a token-holding owner cannot turn auth off', async () => {
    const dataDirectory = makeDataDirectory({ authMode: 'required' });
    const { token } = createClientTokenStore({ directory: dataDirectory, logger: silentLogger }).createClient('Owner');
    const server = await startServer(dataDirectory);
    try {
      const owner = await connectAsOwner(server.port, { auth: { token } });
      expect((await sendConfig(owner, { authMode: 'off' })).authMode).toBe('required');
      const saved = await sendConfig(owner, { authMode: 'off', displayName: 'Saved name' });
      expect(saved.displayName).toBe('Saved name');
      expect(saved.authMode).toBe('required');
      owner.disconnect();
      expect(storedAuthMode(dataDirectory)).toBe('required');
      const { error } = await attemptConnection(server.port);
      expect(error.message).toBe('unauthorized');
      const { state } = await attemptConnection(server.port, { auth: { token } });
      expect(state.config.authMode).toBe('required');
    } finally {
      await server.stop();
    }
  });
});

describe('authMode in the config file', () => {
  test('an invalid value fails closed: required, with one warning naming it', async () => {
    const server = await startServer(makeDataDirectory({ authMode: 'Off' }));
    try {
      const { error } = await attemptConnection(server.port);
      expect(error.message).toBe('unauthorized');
      const warnings = server.output.stderr.split('\n').filter((line) => line.includes('authMode'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"Off"');
    } finally {
      await server.stop();
    }
  });

  test('an unreadable clients.json is fatal', async () => {
    if (process.getuid && process.getuid() === 0) return; // root can read anything
    const dataDirectory = makeDataDirectory({ authMode: 'required' });
    const clientsPath = path.join(dataDirectory, 'clients.json');
    fs.writeFileSync(clientsPath, '{"clients":[]}');
    fs.chmodSync(clientsPath, 0o000);
    const port = await findFreePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
      env: { ...process.env, BABEL_PORT: String(port), DISABLE_PCM: '1', BABELPOD_DATA_DIR: dataDirectory },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let standardError = '';
    child.stderr.on('data', (data) => { standardError += data; });
    const exitCode = await new Promise((resolve) => child.on('exit', resolve));
    expect(exitCode).toBe(1);
    expect(standardError).toContain('Fatal: could not read');
  });
});
