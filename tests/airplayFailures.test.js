const { EventEmitter } = require('events');
const { buildUnifiedOutputs, outputForDevice } = require('../lib/devices');
const {
  AIRPLAY_FAILURE_STATUSES,
  sanitizeSpeakerName,
  ALL_DEFAULT_OUTPUTS_REFUSED_MESSAGE,
  airplayFailureMessage,
  createFailedOutputs,
  selectDefaultOutputs,
  createAirplayFailureHandler,
} = require('../lib/airplayFailures');

const HOME_APP_SETTING = "In the Home app, set Speakers & TV Access to 'Everyone' or 'Anyone on the Same Network'";

describe('outputForDevice', () => {
  const outputs = buildUnifiedOutputs([], [
    { name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000 },
    { name: 'Living Room', stereo: 'Living Room', host: '192.168.1.11', port: 7000 },
    { name: 'Living Room (2)', stereo: 'Living Room', host: '192.168.1.12', port: 7000 },
  ]);

  test('finds the output, or the whole stereo pair, a receiver belongs to', () => {
    expect(outputForDevice(outputs, '192.168.1.10:7000').uiId).toBe('air:Kitchen');
    expect(outputForDevice(outputs, '192.168.1.12:7000').uiId).toBe('airpair:Living Room');
    expect(outputForDevice(outputs, '192.168.1.99:7000')).toBeUndefined();
  });
});

describe('sanitizeSpeakerName', () => {
  test('strips control characters, including forged log lines', () => {
    expect(sanitizeSpeakerName('Kitchen\n[ERROR] fake\u001b[31m\u0000')).toBe('Kitchen[ERROR] fake[31m');
  });

  test('caps the length at 64 characters', () => {
    expect(sanitizeSpeakerName('x'.repeat(200))).toHaveLength(64);
  });

  test('caps by code points, so an emoji is never cut in half', () => {
    const name = sanitizeSpeakerName('😀'.repeat(100));
    expect(Array.from(name)).toHaveLength(64);
    expect(name).toBe('😀'.repeat(64));
  });

  test('trims whitespace left at the end by the cap', () => {
    expect(sanitizeSpeakerName(`${'x'.repeat(63)}  tail`)).toBe('x'.repeat(63));
  });

  test('strips bidirectional and zero-width format characters', () => {
    expect(sanitizeSpeakerName('Kit\u202Echen\u200B\u2066 Room\uFEFF')).toBe('Kitchen Room');
  });

  test('never cuts a ZWJ family emoji at the cap: it is kept whole or dropped whole', () => {
    const family = '👨‍👩‍👧‍👦';
    expect(sanitizeSpeakerName(`${'x'.repeat(63)}${family}`)).toBe(`${'x'.repeat(63)}${family}`);
    expect(sanitizeSpeakerName(`${'x'.repeat(64)}${family}`)).toBe('x'.repeat(64));
    expect(sanitizeSpeakerName(`${'x'.repeat(63)}${family}${family}`)).toBe(`${'x'.repeat(63)}${family}`);
  });

  test('never cuts a flag at the cap', () => {
    const flag = '🇩🇪';
    expect(sanitizeSpeakerName(`${'x'.repeat(63)}${flag}`)).toBe(`${'x'.repeat(63)}${flag}`);
    expect(sanitizeSpeakerName(`${'x'.repeat(64)}${flag}`)).toBe('x'.repeat(64));
  });

  test('keeps the zero-width non-joiner a Persian name needs', () => {
    expect(sanitizeSpeakerName('می‌خواهم')).toBe('می‌خواهم');
  });

  test('keeps the zero-width joiner in an emoji sequence', () => {
    expect(sanitizeSpeakerName('Kids 👩‍👧')).toBe('Kids 👩‍👧');
  });

  test('strips every bidirectional control but keeps the text', () => {
    const controls = ['\u061C', '\u200E', '\u200F', '\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069'];
    expect(sanitizeSpeakerName(`a${controls.join('b')}c`)).toBe('abbbbbbbbbbbc');
    expect(sanitizeSpeakerName('Kitchen\u202Egpj.exe')).toBe('Kitchengpj.exe');
  });

  test('copes with a missing name', () => {
    expect(sanitizeSpeakerName(undefined)).toBe('');
  });
});

describe('airplayFailureMessage', () => {
  test('names the speaker and what to change when a code or password is needed', () => {
    for (const status of ['need_password', 'auth_required']) {
      expect(airplayFailureMessage('Living Room - AirPlay Stereo', status, ['features=0x1']))
        .toBe(`Living Room needs a code or password to accept AirPlay from AirSpin. ${HOME_APP_SETTING}, or remove the password.`);
    }
  });

  test('does not claim a password is needed when pairing merely failed', () => {
    expect(airplayFailureMessage('Kitchen - AirPlay', 'pair_failed', []))
      .toBe("Kitchen didn't accept AirSpin's pairing. Check Speakers & TV Access in the Home app.");
  });

  test('reports the response code when the receiver refused the connection', () => {
    expect(airplayFailureMessage('Kitchen - AirPlay', 'refused', [], 500))
      .toBe('Kitchen refused the connection (code 500).');
  });

  test("explains that 'Only People Sharing This Home' cannot be joined", () => {
    for (const status of ['need_password', 'pair_failed', 'auth_required']) {
      expect(airplayFailureMessage('Kitchen - AirPlay', status, ['acl=1']))
        .toBe(`Kitchen is set to 'Only People Sharing This Home', which AirSpin can't join. ${HOME_APP_SETTING}.`);
    }
  });

  test('sanitises the speaker name', () => {
    const message = airplayFailureMessage(`Evil\nName${'y'.repeat(100)} - AirPlay`, 'refused', [], 403);
    expect(message).not.toMatch(/\n/);
    expect(message.length).toBeLessThan(64 + 40);
  });

  test('treats a missing TXT record like any other speaker', () => {
    expect(airplayFailureMessage('Kitchen - AirPlay', 'auth_required', undefined)).toMatch(/needs a code or password/);
  });
});

describe('createFailedOutputs', () => {
  const kitchen = txt => ({ uiId: 'air:Kitchen', devices: [{ host: '192.168.1.10', port: 7000, txt }] });

  test('remembers a failure until it is cleared', () => {
    const failed = createFailedOutputs();
    expect(failed.isFailed(kitchen(['acl=1']))).toBe(false);
    failed.mark(kitchen(['acl=1']));
    expect(failed.isFailed(kitchen(['acl=1']))).toBe(true);
    failed.clear('air:Kitchen');
    expect(failed.isFailed(kitchen(['acl=1']))).toBe(false);
  });

  test('forgets a failure when the TXT record changes, whatever its order', () => {
    const failed = createFailedOutputs();
    failed.mark(kitchen(['acl=1', 'pw=true']));
    expect(failed.isFailed(kitchen(['pw=true', 'acl=1']))).toBe(true);
    expect(failed.isFailed(kitchen(['acl=0', 'pw=true']))).toBe(false);
    expect(failed.isFailed(kitchen(['acl=1', 'pw=true']))).toBe(false);
  });
});

// Drives the handler the way index.js wires it: from an AirTunes `device` event.
describe('createAirplayFailureHandler', () => {
  function setUp() {
    const outputs = buildUnifiedOutputs([], [
      { name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000, txt: ['acl=1'] },
      { name: 'Living Room', stereo: 'Living Room', host: '192.168.1.11', port: 7000, txt: [] },
      { name: 'Living Room (2)', stereo: 'Living Room', host: '192.168.1.12', port: 7000, txt: [] },
    ]);
    const state = { active: ['192.168.1.10:7000', '192.168.1.11:7000', '192.168.1.12:7000'], deselected: [], messages: [], warnings: [] };
    const failedOutputs = createFailedOutputs();
    const handler = createAirplayFailureHandler({
      getUnifiedOutputs: () => outputs,
      isDeviceActive: key => state.active.includes(key),
      deselect: output => {
        state.deselected.push(output.uiId);
        const keys = output.devices.map(({ host, port }) => `${host}:${port}`);
        state.active = state.active.filter(key => !keys.includes(key));
      },
      announce: message => state.messages.push(message),
      warn: message => state.warnings.push(message),
      failedOutputs,
    });
    const airtunes = new EventEmitter();
    airtunes.on('device', (key, status, detail) => handler(key, status, detail));
    return { airtunes, state, failedOutputs, outputs };
  }

  test('covers the sender statuses that mean the receiver will not accept us', () => {
    expect(AIRPLAY_FAILURE_STATUSES).toEqual(['need_password', 'pair_failed', 'auth_required', 'refused']);
  });

  test('announces once, logs once, deselects the output and remembers the failure', () => {
    const { airtunes, state, failedOutputs, outputs } = setUp();
    airtunes.emit('device', '192.168.1.10:7000', 'auth_required', 403);
    expect(state.messages).toEqual([airplayFailureMessage('Kitchen - AirPlay', 'auth_required', ['acl=1'], 403)]);
    expect(state.warnings).toHaveLength(1);
    expect(state.deselected).toEqual(['air:Kitchen']);
    expect(failedOutputs.isFailed(outputs.find(output => output.uiId === 'air:Kitchen'))).toBe(true);
  });

  test('says the receiver refused the connection with its code', () => {
    const { airtunes, state } = setUp();
    airtunes.emit('device', '192.168.1.11:7000', 'refused', 500);
    expect(state.messages).toEqual(['Living Room refused the connection (code 500).']);
  });

  test('deselects a stereo pair as one output and reports it once', () => {
    const { airtunes, state } = setUp();
    airtunes.emit('device', '192.168.1.11:7000', 'pair_failed');
    airtunes.emit('device', '192.168.1.12:7000', 'pair_failed');
    expect(state.deselected).toEqual(['airpair:Living Room']);
    expect(state.messages).toHaveLength(1);
    expect(state.warnings).toHaveLength(1);
  });

  test('ignores a report for a receiver that is no longer active', () => {
    const { airtunes, state } = setUp();
    airtunes.emit('device', '192.168.1.99:7000', 'need_password');
    expect(state.messages).toEqual([]);
    expect(state.deselected).toEqual([]);
  });

  test('leaves other statuses to the caller', () => {
    const { airtunes, state } = setUp();
    const handled = [];
    airtunes.on('device', (key, status, detail) => handled.push(createAirplayFailureHandler({
      getUnifiedOutputs: () => [], isDeviceActive: () => true, deselect() {}, announce() {}, warn() {}, failedOutputs: createFailedOutputs(),
    })(key, status, detail)));
    airtunes.emit('device', '192.168.1.10:7000', 'stopped');
    airtunes.emit('device', '192.168.1.10:7000', 'ready');
    expect(handled).toEqual([false, false]);
    expect(state.messages).toEqual([]);
  });

  test('sanitises the speaker name in the log line', () => {
    const outputs = buildUnifiedOutputs([], [{ name: 'Bad\nName', stereo: null, host: '10.0.0.1', port: 7000, txt: [] }]);
    const warnings = [];
    const handler = createAirplayFailureHandler({
      getUnifiedOutputs: () => outputs, isDeviceActive: () => true, deselect() {}, announce() {}, warn: message => warnings.push(message), failedOutputs: createFailedOutputs(),
    });
    handler('10.0.0.1:7000', 'refused', 403);
    expect(warnings[0]).not.toMatch(/\n/);
    expect(warnings[0]).toContain('BadName');
  });
});

describe('selectDefaultOutputs (autoconnect after a failure)', () => {
  const outputs = buildUnifiedOutputs([], [
    { name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000, txt: ['acl=1'] },
    { name: 'Den', stereo: null, host: '192.168.1.13', port: 7000, txt: [] },
  ]);
  const defaults = ['air:Kitchen', 'air:Den', 'air:Gone'];

  test('skips a speaker that refused us on every record, without another message', () => {
    const failedOutputs = createFailedOutputs();
    const messages = [];
    const handler = createAirplayFailureHandler({
      getUnifiedOutputs: () => outputs, isDeviceActive: () => true, deselect() {}, announce: message => messages.push(message), warn() {}, failedOutputs,
    });
    expect(selectDefaultOutputs(defaults, outputs, failedOutputs).usable).toEqual(['air:Kitchen', 'air:Den']);
    handler('192.168.1.10:7000', 'refused', 403);
    for (let record = 0; record < 3; record += 1) {
      expect(selectDefaultOutputs(defaults, outputs, failedOutputs))
        .toMatchObject({ available: ['air:Kitchen', 'air:Den'], usable: ['air:Den'], allRefused: false });
    }
    expect(messages).toHaveLength(1);
  });

  test('reports when every available default speaker has refused, and not otherwise', () => {
    const failedOutputs = createFailedOutputs();
    expect(selectDefaultOutputs(defaults, outputs, failedOutputs).allRefused).toBe(false);
    failedOutputs.mark(outputs[0]);
    expect(selectDefaultOutputs(defaults, outputs, failedOutputs).allRefused).toBe(false);
    failedOutputs.mark(outputs[1]);
    expect(selectDefaultOutputs(defaults, outputs, failedOutputs).allRefused).toBe(true);
    expect(ALL_DEFAULT_OUTPUTS_REFUSED_MESSAGE).toBe('All default speakers refused AirSpin; select one to try again.');
  });

  test('is not "all refused" when no default speaker is available at all', () => {
    expect(selectDefaultOutputs(['air:Gone'], outputs, createFailedOutputs()).allRefused).toBe(false);
  });

  test('uses the speaker again once the user selects it or its TXT record changes', () => {
    const failedOutputs = createFailedOutputs();
    failedOutputs.mark(outputs[0]);
    failedOutputs.clear('air:Kitchen');
    expect(selectDefaultOutputs(defaults, outputs, failedOutputs).usable).toEqual(['air:Kitchen', 'air:Den']);
    failedOutputs.mark(outputs[0]);
    const changed = buildUnifiedOutputs([], [{ name: 'Kitchen', stereo: null, host: '192.168.1.10', port: 7000, txt: ['acl=0'] }]);
    expect(selectDefaultOutputs(['air:Kitchen'], changed, failedOutputs).usable).toEqual(['air:Kitchen']);
  });
});
