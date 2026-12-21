// Regression cases from an independent security review of authentication
// (API.md § "Authentication (v1.1)", § "Pairing: POST /api/pair", `clients`,
// `revokeClient`). Each test starts a real server on a free port with its own
// data directory; tokens are made by pointing the client token store at that
// directory before the server starts.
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
const PAIRING_NEEDED_MESSAGE = 'Pair this device before changing authentication; not saved.';
const temporaryDirectories = [];
afterAll(() => temporaryDirectories.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));

// A data directory with the given config and paired clients; returns the
// directory and each client's { id, token } by label.
function makeDataDirectory(config, labels = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-auth-review-test-'));
  temporaryDirectories.push(directory);
  if (config) fs.writeFileSync(path.join(directory, 'babelpod.config.json'), JSON.stringify(config));
  const store = createClientTokenStore({ directory, logger: silentLogger });
  const clients = Object.fromEntries(labels.map((label) => [label, store.createClient(label)]));
  return { directory, clients };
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

function waitForOutput(output, text, startingAt = 0) {
  return new Promise((resolve) => {
    const check = () => (output.stdout.slice(startingAt).includes(text) ? resolve() : setTimeout(check, 20));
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
    const previousLength = output.stdout.length;
    child.kill('SIGUSR2');
    await waitForOutput(output, 'Pairing window open for 2 minutes', previousLength);
  };
  return { port, output, stop, openPairingWindow };
}

// Connects and resolves { socket, state } once state arrives. Every event is
// recorded in socket.received as { eventName, payload }.
function connect(port, options = {}) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(`http://localhost:${port}`, { forceNew: true, transports: ['websocket'], reconnection: false, ...options });
    socket.received = [];
    socket.onAny((eventName, payload) => socket.received.push({ eventName, payload }));
    socket.on('connect_error', reject);
    socket.once('state', (state) => resolve({ socket, state }));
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

const nextEvent = (socket, eventName) => new Promise((resolve) => socket.once(eventName, resolve));

function pair(port, label = 'Test phone') {
  const payload = JSON.stringify({ label });
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, path: '/api/pair', method: 'POST', agent: false,
      headers: { Host: `localhost:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ statusCode: response.statusCode, json: JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end(payload);
  });
}

const storedClientIds = (directory) => {
  const clientsPath = path.join(directory, 'clients.json');
  return fs.existsSync(clientsPath) ? JSON.parse(fs.readFileSync(clientsPath, 'utf8')).clients.map((client) => client.id) : [];
};
const storedConfig = (directory) => JSON.parse(fs.readFileSync(path.join(directory, 'babelpod.config.json'), 'utf8'));

describe('required mode over HTTP long-polling only', () => {
  let server;
  let clients;
  const polling = { transports: ['polling'] };

  beforeAll(async () => {
    let directory;
    ({ directory, clients } = makeDataDirectory({ authMode: 'required' }, ['Phone']));
    server = await startServer(directory);
  });
  afterAll(() => server?.stop());

  test('a tokenless handshake is refused with unauthorized', async () => {
    const { state, error } = await attemptConnection(server.port, polling);
    expect(state).toBeUndefined();
    expect(error.message).toBe('unauthorized');
  });

  test('the babelpod_token cookie authenticates the handshake', async () => {
    const { state, error } = await attemptConnection(server.port, { ...polling, extraHeaders: { Cookie: `babelpod_token=${clients.Phone.token}` } });
    expect(error).toBeUndefined();
    expect(state.config.authMode).toBe('required');
  });

  test('auth.token authenticates the handshake', async () => {
    const { state, error } = await attemptConnection(server.port, { ...polling, auth: { token: clients.Phone.token } });
    expect(error).toBeUndefined();
    expect(state.config.authMode).toBe('required');
  });
});

test('three simultaneous pairings in one required-mode window: exactly one gets a token', async () => {
  const { directory } = makeDataDirectory({ authMode: 'required' });
  const server = await startServer(directory);
  try {
    await server.openPairingWindow();
    const responses = await Promise.all(['First', 'Second', 'Third'].map((label) => pair(server.port, label)));
    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([200, 403, 403]);
    const paired = responses.find((response) => response.statusCode === 200);
    expect(storedClientIds(directory)).toEqual([paired.json.id]);
  } finally {
    await server.stop();
  }
});

test('a 409 at the client cap leaves the window open: after a revoke, the next pairing in the same window succeeds', async () => {
  const labels = Array.from({ length: MAXIMUM_CLIENTS }, (unused, index) => (index === 0 ? 'Owner' : `Client ${index}`));
  const { directory, clients } = makeDataDirectory({ authMode: 'required' }, labels);
  const server = await startServer(directory);
  let owner;
  try {
    owner = await connect(server.port, { auth: { token: clients.Owner.token } });
    expect(owner.state.sessionOwner).toBe(owner.socket.id);
    await server.openPairingWindow();
    const windowOpenings = server.output.stdout.split('Pairing window open for 2 minutes').length - 1;

    const full = await pair(server.port, 'One too many');
    expect(full.statusCode).toBe(409);
    expect(storedClientIds(directory)).toHaveLength(MAXIMUM_CLIENTS);

    const listUpdate = nextEvent(owner.socket, 'clients');
    owner.socket.emit('revokeClient', { id: clients['Client 1'].id });
    expect((await listUpdate).clients).toHaveLength(MAXIMUM_CLIENTS - 1);

    const retried = await pair(server.port, 'Retried phone');
    expect(retried.statusCode).toBe(200);
    expect(retried.json.label).toBe('Retried phone');
    // Same window: it was not opened again in between.
    expect(server.output.stdout.split('Pairing window open for 2 minutes').length - 1).toBe(windowOpenings);
    const storedIds = storedClientIds(directory);
    expect(storedIds).toHaveLength(MAXIMUM_CLIENTS);
    expect(storedIds).toContain(retried.json.id);
    expect(storedIds).not.toContain(clients['Client 1'].id);
  } finally {
    owner?.socket.disconnect();
    await server.stop();
  }
});

test('off mode: an unpaired owner\'s authMode is rejected to the sender alone, and the other keys still save', async () => {
  const { directory } = makeDataDirectory();
  const server = await startServer(directory);
  const sockets = [];
  try {
    const owner = await connect(server.port);
    expect(owner.state.sessionOwner).toBe(owner.socket.id);
    const observer = await connect(server.port);
    sockets.push(owner.socket, observer.socket);

    const rejection = nextEvent(owner.socket, 'serverError');
    const ownerConfig = nextEvent(owner.socket, 'config');
    const observerConfig = nextEvent(observer.socket, 'config');
    owner.socket.emit('setConfig', { authMode: 'required', displayName: 'X' });

    expect((await rejection).message).toBe(PAIRING_NEEDED_MESSAGE);
    for (const config of await Promise.all([ownerConfig, observerConfig])) {
      expect(config.displayName).toBe('X');
      expect(config.authMode).toBe('off');
    }
    const saved = storedConfig(directory);
    expect(saved.displayName).toBe('X');
    expect([undefined, 'off']).toContain(saved.authMode);

    // A second broadcast: events on one connection arrive in order, so any
    // serverError the first setConfig sent the observer has arrived by now.
    const laterConfig = nextEvent(observer.socket, 'config');
    owner.socket.emit('setConfig', { displayName: 'Y' });
    expect((await laterConfig).displayName).toBe('Y');
    expect(observer.socket.received.filter((event) => event.eventName === 'serverError')).toEqual([]);
    expect(owner.socket.received.filter((event) => event.eventName === 'serverError')).toHaveLength(1);
  } finally {
    sockets.forEach((socket) => socket.disconnect());
    await server.stop();
  }
});

test('off mode: a client revoked while connected is disconnected when auth is turned on, and its token is refused', async () => {
  const { directory, clients } = makeDataDirectory(null, ['Owner', 'Phone']);
  const server = await startServer(directory);
  const sockets = [];
  try {
    const owner = await connect(server.port, { auth: { token: clients.Owner.token } });
    expect(owner.state.sessionOwner).toBe(owner.socket.id);
    const phone = await connect(server.port, { auth: { token: clients.Phone.token } });
    sockets.push(owner.socket, phone.socket);
    let ownerDisconnected = false;
    owner.socket.on('disconnect', () => { ownerDisconnected = true; });

    const phoneUpdate = nextEvent(phone.socket, 'clients');
    owner.socket.emit('revokeClient', { id: clients.Phone.id });
    expect((await phoneUpdate).clients.map(({ label, isYou }) => ({ label, isYou }))).toEqual([{ label: 'Owner', isYou: false }]);
    expect(phone.socket.connected).toBe(true);

    const phoneDropped = nextEvent(phone.socket, 'disconnect');
    const saved = nextEvent(owner.socket, 'config');
    owner.socket.emit('setConfig', { authMode: 'required' });
    expect((await saved).authMode).toBe('required');
    expect(await phoneDropped).toBe('io server disconnect');
    expect((await attemptConnection(server.port, { auth: { token: clients.Phone.token } })).error.message).toBe('unauthorized');
    expect(ownerDisconnected).toBe(false);
    expect(owner.socket.connected).toBe(true);
  } finally {
    sockets.forEach((socket) => socket.disconnect());
    await server.stop();
  }
});
