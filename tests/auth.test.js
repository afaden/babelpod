// authMode and the Socket.IO handshake gate (docs/auth-design.md § 2 and § 4).
// Each server runs on its own free port and data directory; tokens are made
// by pointing the client token store at that directory before the server starts.
const { io: ioClient } = require('socket.io-client');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createClientTokenStore } = require('../lib/clientTokens');
const {
  tokenFromCookieHeader, tokenFromHandshake, clientForHandshake, checkHandshake, isPairedClient, MAXIMUM_TOKEN_LENGTH
} = require('../lib/clientAuthentication');
const { removeStaleTemporaryFiles } = require('../lib/dataDirectory');
const { startServer: startTestServer } = require('./helpers/server');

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

const startServer = (dataDirectory, environment = {}) => startTestServer({ dataDirectory, environment });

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

  test('off mode identifies a paired client but never refuses', () => {
    const paired = { id: 'abc', label: 'Phone' };
    expect(checkHandshake({ auth: { token: 'good' }, headers: {} }, store, 'off')).toEqual({ client: paired, refused: false });
    expect(checkHandshake({ auth: { token: 'bad' }, headers: {} }, store, 'off')).toEqual({ client: null, refused: false });
    expect(checkHandshake({ headers: {} }, store, 'off')).toEqual({ client: null, refused: false });
    expect(checkHandshake({ headers: { cookie: 'babelpod_token=good' } }, store, 'off')).toEqual({ client: paired, refused: false });
    store.verifyToken.mockClear();
    expect(checkHandshake({ auth: { token: 'x'.repeat(MAXIMUM_TOKEN_LENGTH + 1) }, headers: {} }, store, 'off').refused).toBe(false);
    expect(store.verifyToken).not.toHaveBeenCalled();
  });

  test('required mode refuses a handshake without a paired client', () => {
    expect(checkHandshake({ auth: { token: 'good' }, headers: {} }, store, 'required')).toEqual({ client: { id: 'abc', label: 'Phone' }, refused: false });
    expect(checkHandshake({ auth: { token: 'bad' }, headers: {} }, store, 'required')).toEqual({ client: null, refused: true });
  });

  test('a client revoked after its handshake is no longer paired', () => {
    const realStore = createClientTokenStore({ directory: makeDataDirectory(), logger: silentLogger });
    const { token } = realStore.createClient('Phone');
    const { client } = checkHandshake({ auth: { token }, headers: {} }, realStore, 'off');
    expect(isPairedClient(client.id, realStore)).toBe(true);
    realStore.revokeClient(client.id);
    expect(isPairedClient(client.id, realStore)).toBe(false);
    expect(isPairedClient(undefined, realStore)).toBe(false);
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

// setConfig changes authMode only for a session owner that is a paired client
// (docs/auth-design.md § 4): a tokenless connection can never lock the owner out.
describe('setConfig and authMode', () => {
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

  function connectAsObserver(port, options = {}) {
    return new Promise((resolve, reject) => {
      const socket = ioClient(`http://localhost:${port}`, { forceNew: true, transports: ['websocket'], reconnection: false, ...options });
      socket.on('connect_error', reject);
      socket.once('state', () => resolve(socket));
    });
  }

  function sendConfig(socket, settings) {
    return new Promise((resolve) => {
      socket.once('config', resolve);
      socket.emit('setConfig', settings);
    });
  }

  // Resolves with the serverError message and the config that follow a setConfig.
  function sendConfigExpectingError(socket, settings) {
    const error = new Promise((resolve) => socket.once('serverError', ({ message }) => resolve(message)));
    return Promise.all([error, sendConfig(socket, settings)]).then(([message, config]) => ({ message, config }));
  }

  const waitForDisconnect = (socket) => new Promise((resolve) => socket.once('disconnect', resolve));

  const storedAuthMode = (dataDirectory) => {
    const configPath = path.join(dataDirectory, 'babelpod.config.json');
    return fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')).authMode : undefined;
  };

  test('in off mode a tokenless owner cannot turn auth on', async () => {
    const dataDirectory = makeDataDirectory();
    const server = await startServer(dataDirectory);
    try {
      const owner = await connectAsOwner(server.port);
      const rejected = await sendConfigExpectingError(owner, { authMode: 'required' });
      expect(rejected.message).toBe('Pair this device before changing authentication; not saved.');
      expect(rejected.config.authMode).toBe('off');
      const saved = await sendConfigExpectingError(owner, { authMode: 'required', displayName: 'Saved name' });
      owner.disconnect();
      expect(saved.message).toBe('Pair this device before changing authentication; not saved.');
      expect(saved.config.displayName).toBe('Saved name');
      expect(saved.config.authMode).toBe('off');
      expect([undefined, 'off']).toContain(storedAuthMode(dataDirectory));
      const { state, error } = await attemptConnection(server.port);
      expect(error).toBeUndefined();
      expect(state.config.authMode).toBe('off');
    } finally {
      await server.stop();
    }
  });

  test('in off mode an owner with an unknown token cannot turn auth on', async () => {
    const server = await startServer(makeDataDirectory());
    try {
      const owner = await connectAsOwner(server.port, { auth: { token: 'not-a-real-token' } });
      const rejected = await sendConfigExpectingError(owner, { authMode: 'required' });
      owner.disconnect();
      expect(rejected.message).toBe('Pair this device before changing authentication; not saved.');
      expect(rejected.config.authMode).toBe('off');
    } finally {
      await server.stop();
    }
  });

  test('a paired owner turns auth on, which drops tokenless connections, then turns it off again', async () => {
    const dataDirectory = makeDataDirectory();
    const { token } = createClientTokenStore({ directory: dataDirectory, logger: silentLogger }).createClient('Owner');
    // Advertises, unlike the helper's default, to check the TXT record follows authMode
    const server = await startServer(dataDirectory, { BABELPOD_DISABLE_MDNS_ADVERTISE: undefined });
    const sockets = [];
    try {
      const observer = await connectAsObserver(server.port);
      sockets.push(observer);
      const owner = await connectAsOwner(server.port, { auth: { token } });
      sockets.push(owner);
      let ownerDisconnected = false;
      owner.on('disconnect', () => { ownerDisconnected = true; });
      const observerDropped = waitForDisconnect(observer);

      expect((await sendConfig(owner, { authMode: 'required' })).authMode).toBe('required');
      expect(await observerDropped).toBe('io server disconnect');
      expect(storedAuthMode(dataDirectory)).toBe('required');
      expect((await attemptConnection(server.port)).error.message).toBe('unauthorized');
      expect((await attemptConnection(server.port, { auth: { token } })).state.config.authMode).toBe('required');
      expect(ownerDisconnected).toBe(false);
      expect(owner.connected).toBe(true);
      await server.waitForOutput('[mdns] Advertising auth=required');

      expect((await sendConfig(owner, { authMode: 'off' })).authMode).toBe('off');
      expect(storedAuthMode(dataDirectory)).toBe('off');
      expect((await attemptConnection(server.port)).state.config.authMode).toBe('off');
      await server.waitForOutput('[mdns] Advertising auth=off');
      expect(server.output.stdout + server.output.stderr).not.toContain(token);
    } finally {
      sockets.forEach((socket) => socket.disconnect());
      await server.stop();
    }
  });

  test('with BABELPOD_DISABLE_MDNS_ADVERTISE=1 the server serves, says so once, and renames and auth changes skip the advertisement', async () => {
    const dataDirectory = makeDataDirectory();
    const { token } = createClientTokenStore({ directory: dataDirectory, logger: silentLogger }).createClient('Owner');
    // debug, so a fallback that started an advertisement would show in the log
    const server = await startServer(dataDirectory, { BABELPOD_DISABLE_MDNS_ADVERTISE: '1', LOG_LEVEL: 'debug' });
    let owner;
    try {
      expect((await get(server.port, '/')).statusCode).toBe(200);
      owner = await connectAsOwner(server.port, { auth: { token } });
      expect((await sendConfig(owner, { displayName: 'Renamed Box' })).displayName).toBe('Renamed Box');
      expect((await sendConfig(owner, { authMode: 'required' })).authMode).toBe('required');
      expect((await sendConfig(owner, { authMode: 'off' })).authMode).toBe('off');
      expect((await attemptConnection(server.port)).state.config.displayName).toBe('Renamed Box');

      const log = server.output.stdout + server.output.stderr;
      expect(log.split('[mdns] Not advertising _babelpod._tcp').length - 1).toBe(1);
      expect(log).not.toContain('[mdns] Advertising');
      expect(log).not.toContain('Advertising BabelPod service');
      expect(log).not.toMatch(/Error (renaming the advertisement|updating the advertisement)/);
    } finally {
      owner?.disconnect();
      await server.stop();
    }
  });

  test('BABELPOD_DISABLE_MDNS_ADVERTISE=0 still advertises', async () => {
    // debug, so the start of the advertisement shows in the log
    const server = await startServer(makeDataDirectory(), { BABELPOD_DISABLE_MDNS_ADVERTISE: '0', LOG_LEVEL: 'debug' });
    try {
      await server.waitForOutput('Advertising BabelPod service');
      expect(server.output.stdout + server.output.stderr).not.toContain('Not advertising');
    } finally {
      await server.stop();
    }
  });

  test('a paired owner sending an invalid value gets the rule text', async () => {
    const dataDirectory = makeDataDirectory({ authMode: 'required' });
    const { token } = createClientTokenStore({ directory: dataDirectory, logger: silentLogger }).createClient('Owner');
    const server = await startServer(dataDirectory);
    try {
      const owner = await connectAsOwner(server.port, { auth: { token } });
      const rejected = await sendConfigExpectingError(owner, { authMode: 'Off' });
      owner.disconnect();
      expect(rejected.message).toBe('Auth mode must be off or required; not saved.');
      expect(rejected.config.authMode).toBe('required');
      expect(storedAuthMode(dataDirectory)).toBe('required');
    } finally {
      await server.stop();
    }
  });

  test('a paired client that is not the session owner is ignored', async () => {
    const dataDirectory = makeDataDirectory();
    const { token } = createClientTokenStore({ directory: dataDirectory, logger: silentLogger }).createClient('Guest');
    const server = await startServer(dataDirectory);
    const sockets = [];
    try {
      sockets.push(await connectAsOwner(server.port));
      const guest = await connectAsObserver(server.port, { auth: { token } });
      sockets.push(guest);
      let reply = null;
      guest.on('config', () => { reply = 'config'; });
      guest.on('serverError', () => { reply = 'serverError'; });
      guest.emit('setConfig', { authMode: 'required' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(reply).toBeNull();
      expect([undefined, 'off']).toContain(storedAuthMode(dataDirectory));
    } finally {
      sockets.forEach((socket) => socket.disconnect());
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
    const server = await startTestServer({ dataDirectory, waitUntilListening: false });
    expect(await server.exited).toBe(1);
    expect(server.output.stderr).toContain('Fatal: could not read');
  });
});

describe('a corrupt config file with paired clients fails closed', () => {
  const configPath = (directory) => path.join(directory, 'babelpod.config.json');

  // Writes a config file that will be set aside as corrupt, and clients.json as given
  function corruptDataDirectory(configText, clientsText) {
    const directory = makeDataDirectory();
    fs.writeFileSync(configPath(directory), configText);
    if (clientsText !== undefined) fs.writeFileSync(path.join(directory, 'clients.json'), clientsText);
    return directory;
  }

  function failClosedWarnings(output) {
    return output.stderr.split('\n').filter((line) => line.includes('the config file was unusable'));
  }

  async function expectRequiredAcrossRestart(dataDirectory, pairedToken) {
    let server = await startServer(dataDirectory);
    try {
      expect((await attemptConnection(server.port)).error.message).toBe('unauthorized');
      if (pairedToken) {
        const { state } = await attemptConnection(server.port, { auth: { token: pairedToken } });
        expect(state.config.authMode).toBe('required');
      }
      expect(JSON.parse(fs.readFileSync(configPath(dataDirectory), 'utf8')).authMode).toBe('required');
      const warnings = failClosedWarnings(server.output);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Recovering from a lockout');
      if (pairedToken) expect(server.output.stdout + server.output.stderr).not.toContain(pairedToken);
    } finally {
      await server.stop();
    }
    // The saved file now parses, so the second start reads "required" from it
    server = await startServer(dataDirectory);
    try {
      expect((await attemptConnection(server.port)).error.message).toBe('unauthorized');
      expect(failClosedWarnings(server.output)).toHaveLength(0);
    } finally {
      await server.stop();
    }
  }

  test.each([
    ['truncated JSON', '{"authMode": "required", "displayN'],
    ['an array', '[]'],
    ['a string', '"x"']
  ])('config that is %s, with a paired client: required, saved, and still required after a restart', async (description, configText) => {
    const dataDirectory = corruptDataDirectory(configText);
    const store = createClientTokenStore({ directory: dataDirectory, logger: silentLogger });
    const { token } = store.createClient('Test phone');
    await expectRequiredAcrossRestart(dataDirectory, token);
  });

  test('corrupt config and corrupt clients.json: required, saved, and still required after a restart', async () => {
    const dataDirectory = corruptDataDirectory('{"authMode": "requ', '{"clients": [{"id"');
    await expectRequiredAcrossRestart(dataDirectory, null);
    expect(fs.existsSync(path.join(dataDirectory, 'clients.json.corrupt'))).toBe(true);
  });

  test('corrupt config and a clients.json holding only malformed entries: required, saved, and still required after a restart', async () => {
    const dataDirectory = corruptDataDirectory('{"authMode": "requ', JSON.stringify({ clients: [{ id: 'not-hex', label: 'Phone' }, { label: 42 }] }));
    await expectRequiredAcrossRestart(dataDirectory, null);
  });

  test('saving "required" fails after the corrupt config is set aside: the next start, with no config, is still required', async () => {
    const dataDirectory = corruptDataDirectory('{"authMode": "requ');
    const store = createClientTokenStore({ directory: dataDirectory, logger: silentLogger });
    const { token } = store.createClient('Test phone');
    const failConfigWrites = { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require "${path.join(__dirname, 'helpers', 'failConfigWrites.js')}"` };
    let server = await startServer(dataDirectory, failConfigWrites);
    try {
      expect((await attemptConnection(server.port)).error.message).toBe('unauthorized');
      expect(server.output.stderr).toContain('Error saving config: ENOSPC');
      expect(fs.existsSync(configPath(dataDirectory))).toBe(false);
      expect(fs.existsSync(`${configPath(dataDirectory)}.corrupt`)).toBe(true);
    } finally {
      await server.stop();
    }
    server = await startServer(dataDirectory);
    try {
      expect((await attemptConnection(server.port)).error.message).toBe('unauthorized');
      const { state } = await attemptConnection(server.port, { auth: { token } });
      expect(state.config.authMode).toBe('required');
      const warnings = failClosedWarnings(server.output);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('babelpod.config.json.corrupt');
      expect(JSON.parse(fs.readFileSync(configPath(dataDirectory), 'utf8')).authMode).toBe('required');
    } finally {
      await server.stop();
    }
  });

  test.each([
    ['a set-aside config and no clients', true, false],
    ['paired clients and no set-aside config', false, true]
  ])('no config file with %s stays off', async (description, hasCorruptConfig, hasClients) => {
    const dataDirectory = makeDataDirectory();
    if (hasCorruptConfig) fs.writeFileSync(`${configPath(dataDirectory)}.corrupt`, '{"authMode": "requ');
    if (hasClients) createClientTokenStore({ directory: dataDirectory, logger: silentLogger }).createClient('Test phone');
    const server = await startServer(dataDirectory);
    try {
      const { state, error } = await attemptConnection(server.port);
      expect(error).toBeUndefined();
      expect(state.config.authMode).toBe('off');
      expect(failClosedWarnings(server.output)).toHaveLength(0);
    } finally {
      await server.stop();
    }
  });

  test.each([
    ['no clients.json', undefined],
    ['a clients.json with no clients', '{"clients":[]}']
  ])('corrupt config with %s stays off, as before', async (description, clientsText) => {
    const dataDirectory = corruptDataDirectory('{"authMode": "requ', clientsText);
    const server = await startServer(dataDirectory);
    try {
      const { state, error } = await attemptConnection(server.port);
      expect(error).toBeUndefined();
      expect(state.config.authMode).toBe('off');
      expect(failClosedWarnings(server.output)).toHaveLength(0);
    } finally {
      await server.stop();
    }
  });
});
