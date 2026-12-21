// The paired-client list (state.clients, the clients event) and revokeClient
// (API.md § "Paired clients"). Each test starts a real server on a free port
// with its own data directory; tokens are made by pointing the client token
// store at that directory before the server starts.
const { spawn } = require('child_process');
const { io: ioClient } = require('socket.io-client');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { createClientTokenStore } = require('../lib/clientTokens');

jest.setTimeout(30000); // each test starts a real server

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
const CLIENT_KEYS = ['createdAt', 'id', 'isYou', 'label', 'lastUsedAt'];
const PAIRING_NEEDED_MESSAGE = 'Pair this device before changing authentication; not saved.';
const temporaryDirectories = [];
afterAll(() => temporaryDirectories.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));

// A data directory with the given config and paired clients; returns the
// directory and each client's { id, token } by label.
function makeDataDirectory(config, labels = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-clients-test-'));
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

// Resolves { error } on connect_error or { state } on connection.
function attemptConnection(port, options = {}) {
  return new Promise((resolve) => {
    const socket = ioClient(`http://localhost:${port}`, { forceNew: true, transports: ['websocket'], reconnection: false, ...options });
    socket.on('state', (state) => { socket.disconnect(); resolve({ state }); });
    socket.on('connect_error', (error) => { socket.disconnect(); resolve({ error }); });
  });
}

const nextEvent = (socket, eventName) => new Promise((resolve) => socket.once(eventName, resolve));
const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
// Replies a revokeClient could cause; device discovery may send other events at any time.
const revokeReplies = (socket) => socket.received.filter((event) => ['clients', 'serverError'].includes(event.eventName));

function pair(port, label) {
  const payload = JSON.stringify({ label });
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, path: '/api/pair', method: 'POST',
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

// Every key anywhere in a payload, so no token or hash field can hide in it.
function allKeys(value) {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...allKeys(child)]);
}

const storedClientIds = (directory) => JSON.parse(fs.readFileSync(path.join(directory, 'clients.json'), 'utf8')).clients.map((client) => client.id);

describe('the paired-client list', () => {
  test('state.clients marks only the socket\'s own client and carries no token or hash', async () => {
    const { directory, clients } = makeDataDirectory(null, ['Phone', 'Laptop']);
    const storedHashes = JSON.parse(fs.readFileSync(path.join(directory, 'clients.json'), 'utf8')).clients.map((client) => client.tokenHash);
    const server = await startServer(directory);
    const sockets = [];
    try {
      const phone = await connect(server.port, { auth: { token: clients.Phone.token } });
      const unpaired = await connect(server.port);
      sockets.push(phone.socket, unpaired.socket);

      expect(phone.state.clients.map(({ label, isYou }) => ({ label, isYou }))).toEqual([
        { label: 'Phone', isYou: true }, { label: 'Laptop', isYou: false }
      ]);
      expect(phone.state.clients[0].id).toBe(clients.Phone.id);
      phone.state.clients.forEach((client) => expect(Object.keys(client).sort()).toEqual(CLIENT_KEYS));
      expect(unpaired.state.clients.map((client) => client.isYou)).toEqual([false, false]);

      for (const { state } of [phone, unpaired]) {
        const keys = allKeys(state.clients).map((key) => key.toLowerCase());
        expect(keys.some((key) => key.includes('token') || key.includes('hash'))).toBe(false);
        const text = JSON.stringify(state);
        [clients.Phone.token, clients.Laptop.token, ...storedHashes].forEach((secret) => expect(text).not.toContain(secret));
      }
    } finally {
      sockets.forEach((socket) => socket.disconnect());
      await server.stop();
    }
  });

  test('POST /api/pair sends every connection the new list', async () => {
    const { directory, clients } = makeDataDirectory(null, ['Phone']);
    const server = await startServer(directory);
    const sockets = [];
    try {
      const phone = await connect(server.port, { auth: { token: clients.Phone.token } });
      const unpaired = await connect(server.port);
      sockets.push(phone.socket, unpaired.socket);
      const phoneUpdate = nextEvent(phone.socket, 'clients');
      const unpairedUpdate = nextEvent(unpaired.socket, 'clients');

      const { statusCode, json } = await pair(server.port, 'Tablet');
      expect(statusCode).toBe(200);
      const [phoneList, unpairedList] = await Promise.all([phoneUpdate, unpairedUpdate]);
      expect(phoneList.clients.map(({ label, isYou }) => ({ label, isYou }))).toEqual([
        { label: 'Phone', isYou: true }, { label: 'Tablet', isYou: false }
      ]);
      expect(phoneList.clients[1].id).toBe(json.id);
      expect(unpairedList.clients.map((client) => client.isYou)).toEqual([false, false]);
      phoneList.clients.forEach((client) => expect(Object.keys(client).sort()).toEqual(CLIENT_KEYS));
      expect(JSON.stringify(phoneList)).not.toContain(json.token);
    } finally {
      sockets.forEach((socket) => socket.disconnect());
      await server.stop();
    }
  });
});

describe('revokeClient in required mode', () => {
  test('a paired owner revokes another client: its connection drops, its token is refused, everyone gets the list', async () => {
    const { directory, clients } = makeDataDirectory({ authMode: 'required' }, ['Owner', 'Lost phone', 'Laptop']);
    const server = await startServer(directory);
    const sockets = [];
    try {
      const owner = await connect(server.port, { auth: { token: clients.Owner.token } });
      expect(owner.state.sessionOwner).toBe(owner.socket.id);
      const lost = await connect(server.port, { auth: { token: clients['Lost phone'].token } });
      const laptop = await connect(server.port, { auth: { token: clients.Laptop.token } });
      sockets.push(owner.socket, lost.socket, laptop.socket);
      const lostDropped = nextEvent(lost.socket, 'disconnect');
      const ownerUpdate = nextEvent(owner.socket, 'clients');
      const laptopUpdate = nextEvent(laptop.socket, 'clients');

      owner.socket.emit('revokeClient', { id: clients['Lost phone'].id });
      expect(await lostDropped).toBe('io server disconnect');
      const [ownerList, laptopList] = await Promise.all([ownerUpdate, laptopUpdate]);
      expect(ownerList.clients.map(({ label, isYou }) => ({ label, isYou }))).toEqual([
        { label: 'Owner', isYou: true }, { label: 'Laptop', isYou: false }
      ]);
      expect(laptopList.clients.map(({ label, isYou }) => ({ label, isYou }))).toEqual([
        { label: 'Owner', isYou: false }, { label: 'Laptop', isYou: true }
      ]);
      expect(storedClientIds(directory)).not.toContain(clients['Lost phone'].id);
      expect((await attemptConnection(server.port, { auth: { token: clients['Lost phone'].token } })).error.message).toBe('unauthorized');
      expect(owner.socket.connected).toBe(true);

      const logs = server.output.stdout + server.output.stderr;
      expect(logs).toContain(`Revoked paired client "Lost phone" (${clients['Lost phone'].id})`);
      Object.values(clients).forEach(({ token }) => expect(logs).not.toContain(token));
    } finally {
      sockets.forEach((socket) => socket.disconnect());
      await server.stop();
    }
  });

  test('an owner who revokes their own client is disconnected and ownership is released for others to take', async () => {
    const { directory, clients } = makeDataDirectory({ authMode: 'required' }, ['Owner', 'Phone', 'Laptop']);
    const server = await startServer(directory);
    const sockets = [];
    try {
      const owner = await connect(server.port, { auth: { token: clients.Owner.token } });
      expect(owner.state.sessionOwner).toBe(owner.socket.id);
      const phone = await connect(server.port, { auth: { token: clients.Phone.token } });
      const laptop = await connect(server.port, { auth: { token: clients.Laptop.token } });
      sockets.push(owner.socket, phone.socket, laptop.socket);
      const ownerDropped = nextEvent(owner.socket, 'disconnect');
      const sessionFreed = nextEvent(phone.socket, 'session');
      const phoneUpdate = nextEvent(phone.socket, 'clients');

      owner.socket.emit('revokeClient', { id: clients.Owner.id });
      expect(await ownerDropped).toBe('io server disconnect');
      expect(await sessionFreed).toEqual({ owner: null });
      expect((await phoneUpdate).clients.map((client) => client.label)).toEqual(['Phone', 'Laptop']);
      expect((await attemptConnection(server.port, { auth: { token: clients.Owner.token } })).error.message).toBe('unauthorized');

      const phoneOwns = nextEvent(laptop.socket, 'session');
      phone.socket.emit('takeover');
      expect(await phoneOwns).toEqual({ owner: phone.socket.id });
      const saved = nextEvent(phone.socket, 'config');
      phone.socket.emit('setConfig', { displayName: 'Taken over' });
      expect((await saved).displayName).toBe('Taken over');
    } finally {
      sockets.forEach((socket) => socket.disconnect());
      await server.stop();
    }
  });
});

describe('revokeClient in off mode', () => {
  test('an unpaired owner can revoke; the revoked connection stays up but is no longer paired', async () => {
    const { directory, clients } = makeDataDirectory(null, ['Phone']);
    const server = await startServer(directory);
    const sockets = [];
    try {
      const owner = await connect(server.port);
      expect(owner.state.sessionOwner).toBe(owner.socket.id);
      const phone = await connect(server.port, { auth: { token: clients.Phone.token } });
      sockets.push(owner.socket, phone.socket);
      expect(phone.state.clients[0].isYou).toBe(true);
      const ownerUpdate = nextEvent(owner.socket, 'clients');
      const phoneUpdate = nextEvent(phone.socket, 'clients');

      owner.socket.emit('revokeClient', { id: clients.Phone.id });
      expect(await ownerUpdate).toEqual({ clients: [] });
      expect(await phoneUpdate).toEqual({ clients: [] });
      expect(storedClientIds(directory)).toEqual([]);
      await pause(200);
      expect(phone.socket.connected).toBe(true);

      // The phone's connection no longer counts as paired, even as owner.
      const phoneOwns = nextEvent(phone.socket, 'session');
      phone.socket.emit('takeover');
      await phoneOwns;
      const rejection = nextEvent(phone.socket, 'serverError');
      phone.socket.emit('setConfig', { authMode: 'required' });
      expect((await rejection).message).toBe(PAIRING_NEEDED_MESSAGE);
    } finally {
      sockets.forEach((socket) => socket.disconnect());
      await server.stop();
    }
  });

  test('a paired owner who revokes their own client can no longer set authMode', async () => {
    const { directory, clients } = makeDataDirectory(null, ['Owner']);
    const server = await startServer(directory);
    try {
      const owner = await connect(server.port, { auth: { token: clients.Owner.token } });
      expect(owner.state.sessionOwner).toBe(owner.socket.id);
      const update = nextEvent(owner.socket, 'clients');
      owner.socket.emit('revokeClient', { id: clients.Owner.id });
      expect(await update).toEqual({ clients: [] });
      const rejection = nextEvent(owner.socket, 'serverError');
      const config = nextEvent(owner.socket, 'config');
      owner.socket.emit('setConfig', { authMode: 'required' });
      expect((await rejection).message).toBe(PAIRING_NEEDED_MESSAGE);
      expect((await config).authMode).toBe('off');
      expect(owner.socket.connected).toBe(true);
      owner.socket.disconnect();
    } finally {
      await server.stop();
    }
  });
});

describe('revokeClient that is refused', () => {
  let server;
  let directory;
  let clients;
  let owner;
  let observer;

  beforeAll(async () => {
    ({ directory, clients } = makeDataDirectory(null, ['Phone']));
    server = await startServer(directory);
    owner = await connect(server.port);
    observer = await connect(server.port, { auth: { token: clients.Phone.token } });
  });
  afterAll(async () => {
    owner?.socket.disconnect();
    observer?.socket.disconnect();
    await server?.stop();
  });
  beforeEach(() => {
    owner.socket.received.length = 0;
    observer.socket.received.length = 0;
  });

  test('a non-owner is ignored entirely', async () => {
    observer.socket.emit('revokeClient', { id: clients.Phone.id });
    await pause(500);
    expect(revokeReplies(observer.socket)).toEqual([]);
    expect(revokeReplies(owner.socket)).toEqual([]);
    expect(storedClientIds(directory)).toEqual([clients.Phone.id]);
  });

  test('an unknown id gets a serverError to the sender only', async () => {
    const rejection = nextEvent(owner.socket, 'serverError');
    owner.socket.emit('revokeClient', { id: '0123456789abcdef' });
    expect((await rejection).message).toBe('That client is no longer paired.');
    await pause(200);
    expect(revokeReplies(owner.socket)).toEqual([{ eventName: 'serverError', payload: { message: 'That client is no longer paired.' } }]);
    expect(revokeReplies(observer.socket)).toEqual([]);
  });

  test.each([
    ['no payload', undefined],
    ['a bare string', '0123456789abcdef'],
    ['a number id', { id: 5 }],
    ['an empty id', { id: '' }],
  ])('a malformed payload (%s) gets a serverError', async (description, payload) => {
    const rejection = nextEvent(owner.socket, 'serverError');
    owner.socket.emit('revokeClient', payload);
    expect((await rejection).message).toBe('Choose a paired client to remove.');
    await pause(100);
    expect(revokeReplies(owner.socket)).toHaveLength(1);
    expect(revokeReplies(observer.socket)).toEqual([]);
    expect(storedClientIds(directory)).toEqual([clients.Phone.id]);
  });
});
