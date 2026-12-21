const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createClientTokenStore,
  cleanLabel,
  TooManyClientsError,
  CLIENTS_FILE_NAME,
  MAXIMUM_CLIENTS,
  DEFAULT_LABEL,
  LAST_USED_SAVE_DELAY_MS,
} = require('../lib/clientTokens');

describe('client token store', () => {
  let directory;
  let currentTime;
  let logLines;
  const now = () => currentTime;
  const logger = {
    debug: (...args) => logLines.push(['debug', ...args].join(' ')),
    info: (...args) => logLines.push(['info', ...args].join(' ')),
    warn: (...args) => logLines.push(['warn', ...args].join(' ')),
    error: (...args) => logLines.push(['error', ...args].join(' ')),
  };
  const clientsPath = () => path.join(directory, CLIENTS_FILE_NAME);
  const createStore = () => createClientTokenStore({ directory, now, logger });
  const readStoredClients = () => JSON.parse(fs.readFileSync(clientsPath(), 'utf8')).clients;
  const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-clients-'));
    currentTime = 1_000_000;
    logLines = [];
  });
  afterEach(() => {
    jest.useRealTimers();
    fs.chmodSync(directory, 0o700);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test('a missing file means no clients', () => {
    expect(createStore().listClients()).toEqual([]);
    expect(fs.existsSync(clientsPath())).toBe(false);
  });

  test('createClient returns a token that verifies, and survives a reload', () => {
    const store = createStore();
    const { id, token } = store.createClient("Ben's iPhone");
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/); // 256 bits, base64url
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(token).not.toContain(id);
    currentTime = 2_000_000;
    expect(store.verifyToken(token)).toEqual({ id, label: "Ben's iPhone", createdAt: 1_000_000, lastUsedAt: 2_000_000 });
    expect(createStore().verifyToken(token)).toMatchObject({ id });
  });

  test('each client gets a different token and id', () => {
    const store = createStore();
    const first = store.createClient('A');
    const second = store.createClient('B');
    expect(first.token).not.toBe(second.token);
    expect(first.id).not.toBe(second.id);
    expect(store.verifyToken(second.token).id).toBe(second.id);
  });

  test('wrong, empty and non-string tokens are rejected', () => {
    const store = createStore();
    const { token } = store.createClient('Phone');
    for (const candidate of [token.slice(1), `${token}x`, 'nope', '', null, undefined, 42, {}, [token], Buffer.from(token)]) {
      expect(store.verifyToken(candidate)).toBeNull();
    }
  });

  test('only the hash is stored, in an owner-only file', () => {
    const store = createStore();
    const { token } = store.createClient('Phone');
    const contents = fs.readFileSync(clientsPath(), 'utf8');
    expect(contents).not.toContain(token);
    expect(readStoredClients()[0].tokenHash).toBe(sha256(token));
    expect(fs.statSync(clientsPath()).mode & 0o777).toBe(0o600);
  });

  test('listClients leaves out the token hash', () => {
    const store = createStore();
    const { id } = store.createClient('Phone');
    expect(store.listClients()).toEqual([{ id, label: 'Phone', createdAt: 1_000_000, lastUsedAt: null }]);
  });

  test('revokeClient removes one client and persists', () => {
    const store = createStore();
    const kept = store.createClient('Kept');
    const revoked = store.createClient('Lost phone');
    expect(store.revokeClient(revoked.id)).toBe(true);
    expect(store.revokeClient(revoked.id)).toBe(false);
    expect(store.revokeClient('unknown')).toBe(false);
    expect(store.verifyToken(revoked.token)).toBeNull();
    expect(store.verifyToken(kept.token)).not.toBeNull();
    expect(readStoredClients().map(client => client.id)).toEqual([kept.id]);
  });

  test('clearClients removes every client and persists', () => {
    const store = createStore();
    const { token } = store.createClient('Phone');
    store.clearClients();
    expect(store.verifyToken(token)).toBeNull();
    expect(readStoredClients()).toEqual([]);
    expect(createStore().listClients()).toEqual([]);
  });

  test(`at most ${MAXIMUM_CLIENTS} clients; the next one throws and writes nothing`, () => {
    const store = createStore();
    for (let index = 0; index < MAXIMUM_CLIENTS; index++) store.createClient(`Client ${index}`);
    const before = fs.readFileSync(clientsPath(), 'utf8');
    expect(() => store.createClient('One too many')).toThrow(TooManyClientsError);
    expect(() => store.createClient('One too many')).toThrow('Too many paired clients');
    expect(fs.readFileSync(clientsPath(), 'utf8')).toBe(before);
    expect(store.listClients()).toHaveLength(MAXIMUM_CLIENTS);
  });

  describe('label cleaning', () => {
    test('strips control and format characters, including newlines, and trims', () => {
      expect(cleanLabel('  Ben\'s\niPhone\u0000\u202E\u200B\t ')).toBe("Ben'siPhone");
    });

    test('caps at 64 code points, counting an emoji as one', () => {
      const label = '🎵'.repeat(70);
      expect(cleanLabel(label)).toBe('🎵'.repeat(64));
      expect(Array.from(cleanLabel(`${'a'.repeat(63)}🎵🎵`))).toHaveLength(64);
    });

    test('an empty label or a non-string becomes the default', () => {
      for (const label of ['', '   ', '\n\u0007', undefined, null, 7]) expect(cleanLabel(label)).toBe(DEFAULT_LABEL);
    });

    test('createClient stores the cleaned label', () => {
      const store = createStore();
      store.createClient('Kitchen\r\niPad');
      expect(store.listClients()[0].label).toBe('KitcheniPad');
    });
  });

  describe('last used time', () => {
    test('is updated in memory at once and written after the delay', () => {
      jest.useFakeTimers();
      const store = createStore();
      const { id, token } = store.createClient('Phone');
      currentTime = 5_000_000;
      store.verifyToken(token);
      expect(store.listClients()[0].lastUsedAt).toBe(5_000_000);
      expect(readStoredClients()[0].lastUsedAt).toBeNull();
      jest.advanceTimersByTime(LAST_USED_SAVE_DELAY_MS);
      expect(readStoredClients()[0]).toMatchObject({ id, lastUsedAt: 5_000_000 });
    });

    test('a burst of verifications writes once', () => {
      jest.useFakeTimers();
      const store = createStore();
      const { token } = store.createClient('Phone');
      const writeSpy = jest.spyOn(fs, 'renameSync');
      try {
        for (let index = 0; index < 20; index++) {
          currentTime += 1000;
          store.verifyToken(token);
        }
        jest.advanceTimersByTime(LAST_USED_SAVE_DELAY_MS);
        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(readStoredClients()[0].lastUsedAt).toBe(currentTime);
      } finally {
        writeSpy.mockRestore();
      }
    });

    test('flush writes a pending update right away and the timer is unref\'d', () => {
      const unrefSpy = jest.spyOn(global, 'setTimeout');
      const store = createStore();
      const { token } = store.createClient('Phone');
      currentTime = 7_000_000;
      store.verifyToken(token);
      const timer = unrefSpy.mock.results.at(-1).value;
      unrefSpy.mockRestore();
      expect(timer.hasRef()).toBe(false);
      store.flush();
      expect(readStoredClients()[0].lastUsedAt).toBe(7_000_000);
      expect(createStore().listClients()[0].lastUsedAt).toBe(7_000_000);
    });

    test('flush with nothing pending writes nothing', () => {
      const store = createStore();
      store.flush();
      expect(fs.existsSync(clientsPath())).toBe(false);
    });
  });

  describe('loading', () => {
    test.each([
      ['invalid JSON', '{not json'],
      ['a JSON array', '[]'],
      ['no clients list', '{"clients":"nope"}'],
      ['null', 'null'],
    ])('a file with %s is moved to clients.json.corrupt with one warning', (description, contents) => {
      fs.writeFileSync(clientsPath(), contents);
      expect(createStore().listClients()).toEqual([]);
      expect(fs.existsSync(clientsPath())).toBe(false);
      expect(fs.readFileSync(`${clientsPath()}.corrupt`, 'utf8')).toBe(contents);
      expect(logLines.filter(line => line.startsWith('warn'))).toHaveLength(1);
    });

    test('a file that cannot be read throws rather than counting as empty', () => {
      if (process.getuid?.() === 0) return; // root reads anything
      fs.writeFileSync(clientsPath(), '{"clients":[]}');
      fs.chmodSync(clientsPath(), 0o000);
      expect(() => createStore()).toThrow(/could not read/);
      expect(fs.existsSync(`${clientsPath()}.corrupt`)).toBe(false);
    });

    test('a corrupt file that cannot be moved aside throws', () => {
      if (process.getuid?.() === 0) return;
      fs.writeFileSync(clientsPath(), '{not json');
      fs.chmodSync(directory, 0o500);
      expect(() => createStore()).toThrow(/could not be moved/);
    });

    test('malformed entries are dropped with a warning and the rest load', () => {
      const good = { id: '0123456789abcdef', label: 'Good', tokenHash: sha256('good-token'), createdAt: 1, lastUsedAt: null };
      const malformed = [
        { ...good, id: 'short' },
        { ...good, id: 'fedcba9876543210', tokenHash: 'not-a-hash' },
        { ...good, id: 'fedcba9876543211', createdAt: 'yesterday' },
        { ...good, id: 'fedcba9876543212', lastUsedAt: -5 },
        { ...good, id: 'fedcba9876543213', label: 5 },
        { ...good }, // duplicate id
        null,
        'text',
      ];
      fs.writeFileSync(clientsPath(), JSON.stringify({ clients: [good, ...malformed] }));
      const store = createStore();
      expect(store.listClients()).toEqual([{ id: good.id, label: 'Good', createdAt: 1, lastUsedAt: null }]);
      expect(store.verifyToken('good-token')).toMatchObject({ id: good.id });
      expect(logLines.filter(line => line.startsWith('warn'))).toHaveLength(malformed.length);
    });
  });

  test('no token or token hash ever reaches the log', () => {
    jest.useFakeTimers();
    const store = createStore();
    const created = [];
    for (let index = 0; index < 3; index++) created.push(store.createClient(`Client ${index}`));
    for (const { token } of created) store.verifyToken(token);
    store.verifyToken('wrong');
    jest.advanceTimersByTime(LAST_USED_SAVE_DELAY_MS);
    store.flush();
    store.revokeClient(created[0].id);
    store.clearClients();
    fs.writeFileSync(clientsPath(), JSON.stringify({ clients: [{ id: 'bad', label: 'x', tokenHash: sha256(created[1].token), createdAt: 1, lastUsedAt: null }] }));
    createStore();
    expect(logLines.length).toBeGreaterThan(0);
    const allLogText = logLines.join('\n');
    for (const { token } of created) {
      expect(allLogText).not.toContain(token);
      expect(allLogText).not.toContain(sha256(token));
    }
  });
});
