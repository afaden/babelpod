/**
 * @jest-environment jsdom
 *
 * Web UI tests for authentication (v1.1): the pairing screen shown on
 * connect_error 'unauthorized', the POST /api/pair flow (200, 403 polling,
 * 409, 429, errors), pairing from settings in off mode, and the paired-client
 * list with revokeClient. Same harness as ui.test.js: the real index.html body
 * with a stubbed socket.io client, plus a stubbed fetch.
 */

const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const bodyInner = html.match(/<body>([\s\S]*)<\/body>/)[1];
const scripts = [...bodyInner.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const appScript = scripts[scripts.length - 1][1];

let handlers;
let emitted;
let socket;

function loadUi() {
  handlers = {};
  emitted = [];
  document.body.innerHTML = bodyInner;
  window.localStorage.clear();
  if (!window.CSS) window.CSS = { escape: (s) => s };
  socket = {
    id: 'test-owner',
    connectCalls: 0,
    disconnectCalls: 0,
    on: (e, cb) => { (handlers[e] = handlers[e] || []).push(cb); },
    once: (e, cb) => { (handlers[e] = handlers[e] || []).push(cb); },
    emit: (e, d) => { emitted.push({ event: e, data: d }); },
    connect() { this.connectCalls += 1; return this; },
    disconnect() { this.disconnectCalls += 1; return this; },
  };
  window.io = () => socket;
  window.fetch = jest.fn();
  window.confirm = jest.fn(() => true);
  (0, eval)(appScript);
}

function fire(event, data) {
  (handlers[event] || []).forEach((cb) => cb(data));
}

// body: an object is sent as JSON; a string is sent as is (plain text)
function pairingResponse(status, body = {}, headers = {}) {
  const bodyText = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: (name) => headers[name] ?? null },
    text: async () => bodyText,
    json: async () => JSON.parse(bodyText),
  };
}

const closedWindow = { error: 'Pairing is closed. Press the button on your AirSpin, then try again.' };

const byId = (id) => document.getElementById(id);
const pairingFetchCalls = () => window.fetch.mock.calls.filter(([url]) => url === '/api/pair');

const baseState = {
  version: 1,
  sessionOwner: 'test-owner',
  inputs: [{ id: 'void', name: 'None' }],
  outputs: [],
  selectedInput: 'void',
  selectedOutputs: [],
  volume: 50,
  config: { authMode: 'off' },
  autoconnectState: 'paused',
};

const kitchenPhone = { id: 'aaaaaaaaaaaaaaaa', label: 'Kitchen iPhone', createdAt: 1766300000000, lastUsedAt: null, isYou: false };
const thisBrowser = { id: 'bbbbbbbbbbbbbbbb', label: 'Safari on Mac', createdAt: 1766300000000, lastUsedAt: 1766310000000, isYou: true };

afterEach(() => {
  jest.useRealTimers();
});

describe('Web UI — pairing screen', () => {
  test('connect_error unauthorized shows the pairing screen, stops reconnecting and does not pair', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });

    expect(byId('pairingOverlay').style.display).toBe('flex');
    expect(byId('pairingTitle').textContent).toBe('This AirSpin requires pairing.');
    expect(byId('pairingLabel').value).not.toBe('');
    expect(socket.disconnectCalls).toBe(1);
    await jest.advanceTimersByTimeAsync(10000);
    expect(window.fetch).not.toHaveBeenCalled();
  });

  test('other connection errors do not show the pairing screen', () => {
    loadUi();
    fire('connect_error', { message: 'xhr poll error' });
    expect(byId('pairingOverlay').style.display).not.toBe('flex');
  });

  test('Pair → 200 hides the screen and opens a new handshake; the token is never read', async () => {
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    byId('pairingLabel').value = 'Kitchen laptop';
    const response = pairingResponse(200);
    response.json = jest.fn(async () => ({ token: 'secret' }));
    response.text = jest.fn(async () => '{"token":"secret"}');
    window.fetch.mockResolvedValue(response);
    const connectsBefore = socket.connectCalls;

    byId('pairingButton').click();
    await Promise.resolve();
    await Promise.resolve();

    expect(pairingFetchCalls()).toHaveLength(1);
    const [, options] = pairingFetchCalls()[0];
    expect(options.method).toBe('POST');
    expect(options.credentials).toBe('same-origin');
    expect(JSON.parse(options.body)).toEqual({ label: 'Kitchen laptop' });
    expect(socket.connectCalls).toBe(connectsBefore + 1);
    expect(byId('pairingOverlay').style.display).toBe('none');
    expect(response.json).not.toHaveBeenCalled();
    expect(response.text).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
  });

  test('403 polls about every 2 s, never overlapping, and stops after 2 minutes', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    window.fetch.mockResolvedValue(pairingResponse(403, closedWindow));

    byId('pairingButton').click();
    byId('pairingButton').click(); // a second click while pairing sends nothing more
    await jest.advanceTimersByTimeAsync(0);
    expect(pairingFetchCalls()).toHaveLength(1);
    expect(byId('pairingMessage').textContent).toBe('Press the button on your AirSpin');

    await jest.advanceTimersByTimeAsync(1999);
    expect(pairingFetchCalls()).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(pairingFetchCalls()).toHaveLength(2);

    await jest.advanceTimersByTimeAsync(2 * 60 * 1000);
    const callsAtTimeout = pairingFetchCalls().length;
    expect(callsAtTimeout).toBe(61); // t = 0, 2, …, 120 s
    expect(byId('pairingMessage').textContent).toBe('Pairing timed out. Try again.');
    expect(byId('pairingButton').textContent).toBe('Try Again');
    expect(byId('pairingButton').disabled).toBe(false);
    await jest.advanceTimersByTimeAsync(60000);
    expect(pairingFetchCalls()).toHaveLength(callsAtTimeout);
  });

  test('never more than one request in flight', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    window.fetch.mockReturnValue(new Promise(() => {})); // never answers

    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(30000);
    byId('pairingButton').click();
    expect(pairingFetchCalls()).toHaveLength(1);
  });

  test('Cancel stops polling', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    window.fetch.mockResolvedValue(pairingResponse(403, closedWindow));

    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(0);
    byId('pairingCancelButton').click();
    await jest.advanceTimersByTimeAsync(10000);
    expect(pairingFetchCalls()).toHaveLength(1);
    expect(byId('pairingButton').disabled).toBe(false);
    expect(byId('pairingOverlay').style.display).toBe('flex'); // still unpaired
  });

  test('409 says to remove a client from another device', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    window.fetch.mockResolvedValue(pairingResponse(409, { error: 'Too many paired clients. Remove one in settings first.' }));

    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(10000);
    expect(pairingFetchCalls()).toHaveLength(1);
    expect(byId('pairingMessage').textContent)
      .toBe('Too many paired clients. Remove one from another paired device first.');
  });

  test('429 waits Retry-After seconds, then polls again', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    window.fetch
      .mockResolvedValueOnce(pairingResponse(429, { error: 'Too many pairing requests. Wait a minute, then try again.' }, { 'Retry-After': '7' }))
      .mockResolvedValue(pairingResponse(403, closedWindow));

    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(0);
    expect(byId('pairingMessage').textContent).toBe('Too many pairing requests. Wait a minute, then try again.');
    await jest.advanceTimersByTimeAsync(6999);
    expect(pairingFetchCalls()).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(pairingFetchCalls()).toHaveLength(2);
  });

  test('a plain-text 403 (Host/Origin refusal) stops polling and says so', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    window.fetch.mockResolvedValue(pairingResponse(403, 'Forbidden <host>'));

    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(0);
    expect(byId('pairingMessage').textContent).toBe('Forbidden <host>');
    expect(byId('pairingMessage').children).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(10000);
    expect(pairingFetchCalls()).toHaveLength(1);
    expect(byId('pairingButton').disabled).toBe(false);

    window.fetch.mockResolvedValue(pairingResponse(403, ''));
    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(10000);
    expect(pairingFetchCalls()).toHaveLength(2);
    expect(byId('pairingMessage').textContent).toBe('This address is not allowed to pair.');
  });

  test('a negative Retry-After does not retry at once; it waits 60 s', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    window.fetch
      .mockResolvedValueOnce(pairingResponse(429, { error: 'Too many pairing requests. Wait a minute, then try again.' }, { 'Retry-After': '-5' }))
      .mockResolvedValue(pairingResponse(403, closedWindow));

    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(59999);
    expect(pairingFetchCalls()).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(pairingFetchCalls()).toHaveLength(2);
  });

  test('400 shows the server error as text', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('connect_error', { message: 'unauthorized' });
    window.fetch.mockResolvedValue(pairingResponse(400, { error: '<b>label</b> must be a string' }));

    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(0);
    expect(byId('pairingMessage').textContent).toBe('<b>label</b> must be a string');
    expect(byId('pairingMessage').querySelector('b')).toBeNull();
    await jest.advanceTimersByTimeAsync(10000);
    expect(pairingFetchCalls()).toHaveLength(1);
  });

  test('a server disconnect (revoked, or auth turned on) reconnects to find out why', () => {
    loadUi();
    fire('disconnect', 'io server disconnect');
    expect(socket.connectCalls).toBe(1);
    fire('disconnect', 'transport close'); // Socket.IO retries this one itself
    expect(socket.connectCalls).toBe(1);
  });
});

describe('Web UI — pairing from settings (off mode)', () => {
  test('shows "Pair this browser" when off and this browser is not paired', () => {
    loadUi();
    fire('state', { ...baseState, clients: [kitchenPhone] });
    expect(byId('pairedClientsSection').style.display).toBe('');
    expect(byId('pairThisBrowserButton').style.display).toBe('');
    expect(byId('thisBrowserPaired').style.display).toBe('none');
    expect(byId('authenticationModeText').textContent).toBe('Authentication: off');
  });

  test('shows "This browser is paired" and no pair button when a client isYou', () => {
    loadUi();
    fire('state', { ...baseState, clients: [kitchenPhone, thisBrowser] });
    expect(byId('pairThisBrowserButton').style.display).toBe('none');
    expect(byId('thisBrowserPaired').style.display).toBe('');
  });

  test('no pair button in required mode', () => {
    loadUi();
    fire('state', { ...baseState, config: { authMode: 'required' }, clients: [kitchenPhone] });
    expect(byId('pairThisBrowserButton').style.display).toBe('none');
    expect(byId('authenticationModeText').textContent).toBe('Authentication: required');
  });

  test('the section is hidden when the server sends no clients', () => {
    loadUi();
    fire('state', { ...baseState, config: {} });
    expect(byId('pairedClientsSection').style.display).toBe('none');
  });

  test('never pairs by itself; Pair this browser → 200 reconnects', async () => {
    jest.useFakeTimers();
    loadUi();
    fire('state', { ...baseState, clients: [] });
    await jest.advanceTimersByTimeAsync(10000);
    expect(window.fetch).not.toHaveBeenCalled();

    window.fetch.mockResolvedValue(pairingResponse(200));
    byId('pairThisBrowserButton').click();
    expect(byId('pairingTitle').textContent).toBe('Pair this browser');
    byId('pairingButton').click();
    await jest.advanceTimersByTimeAsync(0);
    expect(pairingFetchCalls()).toHaveLength(1);
    expect(socket.disconnectCalls).toBe(1);
    expect(socket.connectCalls).toBe(1);
    expect(byId('pairingOverlay').style.display).toBe('none');
  });

  test('Cancel closes the settings pairing screen', () => {
    loadUi();
    fire('state', { ...baseState, clients: [] });
    byId('pairThisBrowserButton').click();
    byId('pairingCancelButton').click();
    expect(byId('pairingOverlay').style.display).toBe('none');
  });
});

describe('Web UI — paired-client list', () => {
  const listItems = () => [...byId('pairedClientsList').querySelectorAll('li')];

  test('renders label, this-browser marker and dates, and updates on clients', () => {
    loadUi();
    fire('state', { ...baseState, clients: [kitchenPhone] });
    expect(listItems()).toHaveLength(1);
    expect(listItems()[0].textContent).toContain('Kitchen iPhone');
    expect(listItems()[0].textContent).toContain('Last used never');
    expect(listItems()[0].textContent).not.toContain('(this browser)');

    fire('clients', { clients: [kitchenPhone, thisBrowser] });
    expect(listItems()).toHaveLength(2);
    expect(listItems()[1].textContent).toContain('Safari on Mac (this browser)');
    expect(listItems()[1].textContent).toContain(new Date(thisBrowser.lastUsedAt).toLocaleString());

    fire('clients', { clients: [] });
    expect(listItems()).toHaveLength(0);
  });

  test('Remove emits revokeClient only after confirm', () => {
    loadUi();
    fire('state', { ...baseState, clients: [kitchenPhone, thisBrowser] });
    const [kitchenRemove, thisBrowserRemove] = listItems().map((item) => item.querySelector('button'));

    window.confirm.mockReturnValueOnce(false);
    kitchenRemove.click();
    expect(window.confirm).toHaveBeenLastCalledWith('Remove "Kitchen iPhone"? It will need to pair again.');
    expect(emitted.filter((e) => e.event === 'revokeClient')).toHaveLength(0);

    kitchenRemove.click();
    expect(emitted.filter((e) => e.event === 'revokeClient')).toEqual([
      { event: 'revokeClient', data: { id: 'aaaaaaaaaaaaaaaa' } },
    ]);

    thisBrowserRemove.click();
    expect(window.confirm).toHaveBeenLastCalledWith('Remove this browser? You will need to pair again.');
  });

  test('non-owners see the list read-only, and the buttons follow ownership', () => {
    loadUi();
    fire('state', { ...baseState, sessionOwner: 'someone-else', clients: [kitchenPhone] });
    expect(listItems()[0].querySelector('button')).toBeNull();

    fire('session', { owner: 'test-owner' });
    expect(listItems()[0].querySelector('button')).not.toBeNull();
    fire('session', { owner: 'someone-else' });
    expect(listItems()[0].querySelector('button')).toBeNull();
  });

  test('a revokeClient serverError appears in the error area', () => {
    loadUi();
    fire('state', { ...baseState, clients: [kitchenPhone] });
    fire('serverError', { message: 'That client is no longer paired.' });
    expect(byId('errorMessage').textContent).toBe('That client is no longer paired.');
  });

  test('a label with markup is shown as literal text and creates no element', () => {
    loadUi();
    const markupLabel = '<img src=x onerror=alert(1)><b>x</b>';
    fire('state', { ...baseState, clients: [{ ...kitchenPhone, label: markupLabel }] });
    const list = byId('pairedClientsList');
    expect(list.textContent).toContain(markupLabel);
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('b')).toBeNull();
    expect(document.querySelector('img')).toBeNull();

    list.querySelector('button').click();
    expect(window.confirm).toHaveBeenLastCalledWith(`Remove "${markupLabel}"? It will need to pair again.`);
  });
});

describe('Web UI — no authentication toggle', () => {
  test('no control in the page sends setConfig with authMode', () => {
    loadUi();
    fire('state', {
      ...baseState,
      config: { authMode: 'off', displayName: 'Test' },
      clients: [kitchenPhone, thisBrowser],
      canRebootHost: true,
    });
    window.fetch.mockReturnValue(new Promise(() => {}));
    document.querySelectorAll('input[type=checkbox]').forEach((checkbox) => checkbox.click());
    document.querySelectorAll('button').forEach((button) => button.click());
    window.saveSettings();

    const setConfigs = emitted.filter((e) => e.event === 'setConfig');
    expect(setConfigs.length).toBeGreaterThan(0);
    setConfigs.forEach(({ data }) => expect(data).not.toHaveProperty('authMode'));
    // The only uses of authMode in the page are reads of the current config
    expect(appScript.match(/authMode/g).length).toBe(appScript.match(/currentConfig\.authMode/g).length);
  });
});
