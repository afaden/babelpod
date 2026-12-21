/**
 * @jest-environment jsdom
 *
 * Web UI tests for per-output volume. Renders the real index.html body in the
 * jsdom environment with a stubbed socket.io client, then drives socket events
 * to verify the per-output slider renders (capability by presence), emits
 * setOutputVolume, reflects incoming outputVolume, and degrades gracefully.
 */

const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const bodyInner = html.match(/<body>([\s\S]*)<\/body>/)[1];
// The app script is the last inline <script> (after the socket.io <script src>)
const scripts = [...bodyInner.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const appScript = scripts[scripts.length - 1][1];

let handlers;
let emitted;

function loadUi() {
  handlers = {};
  emitted = [];
  document.body.innerHTML = bodyInner;
  window.localStorage.clear(); // volume-mode preference must not leak between tests
  if (!window.CSS) window.CSS = { escape: (s) => s };
  // Stub socket.io: record handlers and emitted events
  window.io = () => ({
    id: 'test-owner',
    on: (e, cb) => { (handlers[e] = handlers[e] || []).push(cb); },
    once: (e, cb) => { (handlers[e] = handlers[e] || []).push(cb); },
    emit: (e, d) => { emitted.push({ event: e, data: d }); },
  });
  (0, eval)(appScript);
}

function fire(event, data) {
  (handlers[event] || []).forEach((cb) => cb(data));
}

const baseState = {
  version: 1,
  sessionOwner: 'test-owner',
  inputs: [{ id: 'void', name: 'None' }],
  selectedInput: 'void',
  selectedOutputs: [],
  volume: 50,
  config: {},
  autoconnectState: 'paused',
};

describe('Web UI — per-output volume', () => {
  test('renders a volume slider only for outputs that report a volume', () => {
    loadUi();
    fire('state', {
      ...baseState,
      outputs: [
        { id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 40 },
        { id: 'plughw:0,0', name: 'Headphones - Output' }, // no volume → no slider
      ],
    });

    const sliders = document.querySelectorAll('#outputsList input.output-volume');
    expect(sliders.length).toBe(1);
    expect(sliders[0].dataset.outputId).toBe('air:Kitchen');
    expect(sliders[0].value).toBe('40');
  });

  test('dragging a per-output slider emits setOutputVolume with id and value', async () => {
    loadUi();
    fire('state', {
      ...baseState,
      outputs: [{ id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 40 }],
    });

    const slider = document.querySelector('#outputsList input.output-volume');
    slider.value = '72';
    slider.dispatchEvent(new window.Event('input', { bubbles: true }));

    await new Promise((r) => setTimeout(r, 150)); // debounce ~100ms

    const setOutputVolumes = emitted.filter((e) => e.event === 'setOutputVolume');
    expect(setOutputVolumes).toHaveLength(1);
    expect(setOutputVolumes[0].data).toEqual({ id: 'air:Kitchen', value: 72 });
  });

  test('incoming outputVolume updates the matching slider', () => {
    loadUi();
    fire('state', {
      ...baseState,
      outputs: [{ id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 40 }],
    });

    fire('outputVolume', { id: 'air:Kitchen', value: 88 });

    expect(document.querySelector('#outputsList input.output-volume').value).toBe('88');
  });

  test('no per-output sliders when the server omits volume (graceful degrade)', () => {
    loadUi();
    fire('state', {
      ...baseState,
      outputs: [{ id: 'air:Kitchen', name: 'Kitchen - AirPlay' }],
    });

    expect(document.querySelectorAll('#outputsList input.output-volume').length).toBe(0);
  });
});

describe('Web UI — turntable plug setup (settings)', () => {
  test('shows the setup form (not the configured status) when no plug is present', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [] }); // no turntablePower in state
    expect(document.getElementById('plugSetup').style.display).toBe('block');
    expect(document.getElementById('plugConfigured').style.display).toBe('none');
  });

  test('shows configured status (not the form) when a plug is present', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [], turntablePower: { on: true, reachable: true } });
    expect(document.getElementById('plugConfigured').style.display).toBe('block');
    expect(document.getElementById('plugSetup').style.display).toBe('none');
    expect(document.getElementById('plugConfiguredDetail').textContent).toContain('on');
  });

  test('Set Up emits setupTurntablePlug with the entered code', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [] });
    document.getElementById('plugPairingCode').value = '1406-013-3112';
    window.setupPlug();
    const sent = emitted.filter((e) => e.event === 'setupTurntablePlug');
    expect(sent).toHaveLength(1);
    expect(sent[0].data).toEqual({ pairingCode: '1406-013-3112' });
  });

  test('Set Up with an empty code does not emit', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [] });
    document.getElementById('plugPairingCode').value = '   ';
    window.setupPlug();
    expect(emitted.filter((e) => e.event === 'setupTurntablePlug')).toHaveLength(0);
  });

  test('a turntablePower broadcast after setup flips the section to configured', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [] });
    document.getElementById('plugPairingCode').value = '14060133112';
    window.setupPlug();
    fire('turntablePower', { on: false, reachable: true }); // commissioning succeeded
    expect(document.getElementById('plugConfigured').style.display).toBe('block');
    expect(document.getElementById('plugSetup').style.display).toBe('none');
  });
});

describe('Web UI — per-speaker default volumes (settings)', () => {
  test('settings shows a default-volume slider per capable output, seeded from config', () => {
    loadUi();
    fire('state', {
      ...baseState,
      config: { defaultVolume: 55, defaultOutputVolumes: { 'air:Kitchen': 30 } },
      outputs: [
        { id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 50 },
        { id: 'air:Office', name: 'Office - AirPlay', volume: 50 }, // no explicit default → fallback
        { id: 'plughw:0,0', name: 'Headphones - Output' },          // no volume → no slider
      ],
    });

    const sliders = document.querySelectorAll('#settingsDefaultOutputs input.settings-default-volume');
    expect(sliders.length).toBe(2);
    const byId = {};
    sliders.forEach((s) => { byId[s.dataset.outputId] = s.value; });
    expect(byId['air:Kitchen']).toBe('30');  // from config.defaultOutputVolumes
    expect(byId['air:Office']).toBe('55');    // falls back to defaultVolume
  });
});

describe('Web UI — restart server (settings)', () => {
  const outputs = [{ id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 40 }];

  test('hides the restart section when the server does not advertise canRebootHost', () => {
    loadUi();
    fire('state', { ...baseState, outputs });
    expect(document.getElementById('hostRebootSection').style.display).toBe('none');
  });

  test('shows the restart section, named after the server, when canRebootHost is present', () => {
    loadUi();
    fire('state', { ...baseState, outputs, config: { displayName: 'PattyPi' }, canRebootHost: true });
    expect(document.getElementById('hostRebootSection').style.display).toBe('');
    expect(document.getElementById('rebootHostButton').textContent).toBe('Restart PattyPi');
  });

  test('confirming emits rebootHost and disables the button', () => {
    loadUi();
    fire('state', { ...baseState, outputs, config: { displayName: 'PattyPi' }, canRebootHost: true });
    window.confirm = jest.fn(() => true);
    document.getElementById('rebootHostButton').click();
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('Restart PattyPi?'));
    expect(emitted.filter((e) => e.event === 'rebootHost')).toHaveLength(1);
    const button = document.getElementById('rebootHostButton');
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Restarting…');
  });

  test('cancelling the confirmation does not emit', () => {
    loadUi();
    fire('state', { ...baseState, outputs, canRebootHost: true });
    window.confirm = jest.fn(() => false);
    document.getElementById('rebootHostButton').click();
    expect(emitted.filter((e) => e.event === 'rebootHost')).toHaveLength(0);
  });

  test('the state after reconnecting re-enables the button', () => {
    loadUi();
    fire('state', { ...baseState, outputs, config: { displayName: 'PattyPi' }, canRebootHost: true });
    window.confirm = jest.fn(() => true);
    document.getElementById('rebootHostButton').click();
    fire('state', { ...baseState, outputs, config: { displayName: 'PattyPi' }, canRebootHost: true });
    expect(document.getElementById('rebootHostButton').disabled).toBe(false);
  });
});

describe('Web UI — silence auto-off (settings)', () => {
  const outputs = [{ id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 40 }];
  const plugged = { turntablePower: { on: true, reachable: true } };
  const autoOffConfig = {
    displayName: 'PattyPi',
    autoOffEnabled: true,
    autoOffSilenceMinutes: 20,
    autoOffSilenceThresholdDb: -43,
    autoOffNoiseFloorDb: -62,
  };

  test('is hidden until a plug is configured', () => {
    loadUi();
    fire('state', { ...baseState, outputs, config: autoOffConfig });
    expect(document.getElementById('autoOffSettings').style.display).toBe('none');
  });

  test('is shown and filled from config when a plug is configured', () => {
    loadUi();
    fire('state', { ...baseState, outputs, config: autoOffConfig, ...plugged });
    expect(document.getElementById('autoOffSettings').style.display).toBe('');
    expect(document.getElementById('settingsAutoOffEnabled').checked).toBe(true);
    expect(document.getElementById('settingsAutoOffMinutes').value).toBe('20');
    expect(document.getElementById('settingsAutoOffThresholdDb').value).toBe('-43');
    expect(document.getElementById('settingsAutoOffNoiseFloorDb').value).toBe('-62');
  });

  test('turning it off hides the timing fields', () => {
    loadUi();
    fire('state', { ...baseState, outputs, config: autoOffConfig, ...plugged });
    const checkbox = document.getElementById('settingsAutoOffEnabled');
    checkbox.checked = false;
    checkbox.dispatchEvent(new window.Event('change'));
    expect(document.getElementById('autoOffDetails').style.display).toBe('none');
    expect(document.getElementById('autoOffDisabledHint').style.display).toBe('');
  });

  test('Save Settings sends the auto-off fields; an empty field keeps the current value', () => {
    loadUi();
    fire('state', { ...baseState, outputs, config: autoOffConfig, ...plugged });
    document.getElementById('settingsAutoOffMinutes').value = '240';
    document.getElementById('settingsAutoOffThresholdDb').value = '-40.4';
    document.getElementById('settingsAutoOffNoiseFloorDb').value = '';
    document.getElementById('saveSettingsButton').click();
    const setConfig = emitted.filter((e) => e.event === 'setConfig');
    expect(setConfig).toHaveLength(1);
    expect(setConfig[0].data).toMatchObject({
      autoOffEnabled: true,
      autoOffSilenceMinutes: 240,
      autoOffSilenceThresholdDb: -40,
      autoOffNoiseFloorDb: -62,
    });
    expect(document.getElementById('settingsError').textContent).toBe('');
  });

  test('Save Settings leaves auto-off out when no plug is configured', () => {
    loadUi();
    fire('state', { ...baseState, outputs, config: autoOffConfig });
    document.getElementById('saveSettingsButton').click();
    const setConfig = emitted.filter((e) => e.event === 'setConfig');
    expect(setConfig[0].data).not.toHaveProperty('autoOffEnabled');
  });
});

describe('Web UI — Shared vs Per Speaker volume', () => {
  const outputs = [
    { id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 40 },
    { id: 'plughw:0,0', name: 'Headphones - Output' },
  ];

  test('the mode control appears only when outputs support per-output volume', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [{ id: 'plughw:0,0', name: 'Headphones - Output' }] });
    expect(document.getElementById('volumeMode').style.display).toBe('none');
    fire('state', { ...baseState, outputs });
    expect(document.getElementById('volumeMode').style.display).toBe('flex');
  });

  test('Shared hides per-speaker sliders, Per Speaker brings them back with current volumes', () => {
    loadUi();
    fire('state', { ...baseState, outputs });
    document.querySelector('#volumeMode button[data-mode="shared"]').click();
    expect(document.querySelectorAll('#outputsList input.output-volume')).toHaveLength(0);
    fire('outputVolume', { id: 'air:Kitchen', value: 65 });
    document.querySelector('#volumeMode button[data-mode="perSpeaker"]').click();
    const sliders = document.querySelectorAll('#outputsList input.output-volume');
    expect(sliders).toHaveLength(1);
    expect(sliders[0].value).toBe('65');
  });

  test('the choice is remembered in this browser', () => {
    loadUi();
    fire('state', { ...baseState, outputs });
    document.querySelector('#volumeMode button[data-mode="shared"]').click();
    expect(window.localStorage.getItem('perSpeakerVolumeEnabled')).toBe('false');
  });
});

describe('Web UI — warnings', () => {
  const outputs = [{ id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 40 }];
  const shown = (id) => document.getElementById(id).style.display !== 'none';

  test('warns about no input and no speakers when nothing is selected and autoconnect is paused', () => {
    loadUi();
    fire('state', { ...baseState, outputs });
    expect(shown('inputWarning')).toBe(true);
    expect(shown('outputWarning')).toBe(true);
  });

  test('no speaker warning while autoconnect is listening with default speakers', () => {
    loadUi();
    fire('state', {
      ...baseState,
      outputs,
      autoconnectState: 'idle',
      config: { defaultOutputIds: ['air:Kitchen'] },
    });
    expect(shown('outputWarning')).toBe(false);
  });

  test('warnings clear as the user selects an input and a speaker', () => {
    loadUi();
    fire('state', {
      ...baseState,
      inputs: [{ id: 'void', name: 'None' }, { id: 'plughw:0,0', name: 'USB Audio' }],
      outputs,
    });
    fire('input', { id: 'plughw:0,0' });
    fire('output', { ids: ['air:Kitchen'] });
    expect(shown('inputWarning')).toBe(false);
    expect(shown('outputWarning')).toBe(false);
  });

  test('warns when the turntable plug is off, and clears when it turns on', () => {
    loadUi();
    fire('state', { ...baseState, outputs, turntablePower: { on: false, reachable: true } });
    expect(shown('turntableWarning')).toBe(true);
    fire('turntablePower', { on: true, reachable: true });
    expect(shown('turntableWarning')).toBe(false);
  });

  test('warnings are suppressed while disconnected', () => {
    loadUi();
    fire('state', { ...baseState, outputs });
    fire('disconnect');
    expect(shown('inputWarning')).toBe(false);
    expect(shown('outputWarning')).toBe(false);
  });
});

describe('Web UI — input gain and level meter', () => {
  const section = () => document.getElementById('inputGainSection');
  const slider = () => document.getElementById('inputGain');
  const bar = () => document.getElementById('inputLevelBar');

  test('is hidden when the server does not report inputGainDb', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [] });
    expect(section().style.display).toBe('none');
  });

  test('shows the slider with an accessible label and value text', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [], inputGainDb: 12.5 });
    expect(section().style.display).not.toBe('none');
    expect(slider().value).toBe('12.5');
    expect(slider().getAttribute('aria-valuetext')).toBe('+12.5 dB');
    expect(document.querySelector('label[for="inputGain"]').textContent).toBe('Input Gain');
    expect(document.getElementById('inputLevelMeter').getAttribute('role')).toBe('meter');
  });

  test('dragging the slider emits setInputGain with db', async () => {
    loadUi();
    fire('state', { ...baseState, outputs: [], inputGainDb: 0 });
    slider().value = '30';
    slider().dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    expect(emitted.filter((e) => e.event === 'setInputGain').map((e) => e.data)).toEqual([{ db: 30 }]);
  });

  test('incoming inputGain updates the slider', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [], inputGainDb: 0 });
    fire('inputGain', { db: 20 });
    expect(slider().value).toBe('20');
    expect(document.getElementById('inputGainLabel').textContent).toBe('+20 dB');
  });

  test('inputLevel drives the meter bar, turning red at clipping', () => {
    loadUi();
    fire('state', { ...baseState, outputs: [], inputGainDb: 0 });
    fire('inputLevel', { peakDb: -30, rmsDb: -40 });
    expect(bar().style.width).toBe('50%');
    expect(bar().classList.contains('clipping')).toBe(false);
    expect(document.getElementById('inputLevelMeter').getAttribute('aria-valuetext')).toBe('-30 dBFS');
    fire('inputLevel', { peakDb: 0, rmsDb: -3 });
    expect(bar().style.width).toBe('100%');
    expect(bar().classList.contains('clipping')).toBe(true);
    fire('inputLevel', { peakDb: -90, rmsDb: -90 });
    expect(bar().style.width).toBe('0%');
  });
});

describe('Web UI — settings ranges match the server', () => {
  const outputs = [{ id: 'air:Kitchen', name: 'Kitchen - AirPlay', volume: 40 }];
  const config = {
    displayName: 'PattyPi', defaultVolume: 50, autoOffEnabled: true, autoOffSilenceMinutes: 20,
    autoOffSilenceThresholdDb: -43, autoOffNoiseFloorDb: -62, autoOffIdleEnabled: true, autoOffIdleMinutes: 30,
  };
  const field = (id) => document.getElementById(id);
  const save = () => { field('saveSettingsButton').click(); };
  const setConfigEvents = () => emitted.filter((e) => e.event === 'setConfig');

  beforeEach(() => {
    loadUi();
    fire('state', { ...baseState, outputs, config, turntablePower: { on: true, reachable: true } });
  });

  test('inputs carry the server ranges', () => {
    expect(field('settingsDisplayName').maxLength).toBe(64);
    expect([field('settingsAutoOffThresholdDb').min, field('settingsAutoOffThresholdDb').max]).toEqual(['-90', '-20']);
    expect([field('settingsAutoOffNoiseFloorDb').min, field('settingsAutoOffNoiseFloorDb').max]).toEqual(['-90', '-30']);
    expect([field('settingsAutoOffMinutes').min, field('settingsAutoOffMinutes').max]).toEqual(['1', '240']);
    expect([field('settingsAutoOffIdleMinutes').min, field('settingsAutoOffIdleMinutes').max]).toEqual(['15', '240']);
    expect([field('settingsDefaultVolume').min, field('settingsDefaultVolume').max]).toEqual(['0', '100']);
    expect(document.querySelector('label[for="settingsDisplayName"]')).not.toBeNull();
  });

  test.each([
    ['settingsAutoOffThresholdDb', '-19', 'Silence threshold must be from \u221290 to \u221220.'],
    ['settingsAutoOffNoiseFloorDb', '-29', 'Noise floor must be from \u221290 to \u221230.'],
    ['settingsAutoOffMinutes', '0', 'Silence minutes must be from 1 to 240.'],
    ['settingsAutoOffMinutes', '241', 'Silence minutes must be from 1 to 240.'],
    ['settingsAutoOffIdleMinutes', '14', 'Idle minutes must be from 15 to 240.'],
  ])('%s = %s is not sent and shows an inline error', (elementId, value, message) => {
    field(elementId).value = value;
    save();
    expect(setConfigEvents()).toHaveLength(0);
    expect(field('settingsError').textContent).toBe(message);
    expect(field(elementId).getAttribute('aria-invalid')).toBe('true');
    expect(field(elementId).getAttribute('aria-describedby')).toBe('settingsError');
    expect(field('saveSettingsButton').textContent).toBe('Save Settings');
  });

  test('a display name over 64 characters is not sent', () => {
    field('settingsDisplayName').value = 'x'.repeat(65);
    save();
    expect(setConfigEvents()).toHaveLength(0);
    expect(field('settingsError').textContent).toBe('Display name must be at most 64 characters.');
    field('settingsDisplayName').value = 'x'.repeat(64);
    save();
    expect(setConfigEvents()).toHaveLength(1);
    expect(field('settingsError').textContent).toBe('');
  });

  test('the noise floor must be at least 3 dB below the threshold', () => {
    field('settingsAutoOffThresholdDb').value = '-50';
    field('settingsAutoOffNoiseFloorDb').value = '-48';
    save();
    expect(setConfigEvents()).toHaveLength(0);
    expect(field('settingsError').textContent).toBe('Noise floor must be at least 3 dB below the silence threshold.');
    expect(field('settingsAutoOffNoiseFloorDb').closest('details').open).toBe(true);

    field('settingsAutoOffNoiseFloorDb').value = '-53'; // exactly 3 dB: allowed
    save();
    expect(setConfigEvents()).toHaveLength(1);
    expect(setConfigEvents()[0].data).toMatchObject({ autoOffSilenceThresholdDb: -50, autoOffNoiseFloorDb: -53 });
    expect(field('settingsAutoOffNoiseFloorDb').hasAttribute('aria-invalid')).toBe(false);
  });

  test('the pair rule uses the stored value for an empty field', () => {
    field('settingsAutoOffThresholdDb').value = '-64'; // stored floor is -62
    field('settingsAutoOffNoiseFloorDb').value = '';
    save();
    expect(setConfigEvents()).toHaveLength(0);
  });

  test('out-of-range values in switched-off sections do not block saving', () => {
    field('settingsAutoOffIdleMinutes').value = '5';
    field('settingsAutoOffIdleEnabled').checked = false;
    save();
    expect(setConfigEvents()).toHaveLength(1);
    expect(setConfigEvents()[0].data).not.toHaveProperty('autoOffIdleMinutes');
  });

  test('the server serverError for the save appears beside the form and re-enables Save', () => {
    save();
    expect(field('saveSettingsButton').textContent).toBe('Saving...');
    fire('serverError', { message: 'Default volume must be from 0 to 100; not saved.' });
    expect(field('settingsError').textContent).toBe('Default volume must be from 0 to 100; not saved.');
    expect(field('saveSettingsButton').textContent).toBe('Save Settings');
    expect(field('saveSettingsButton').disabled).toBe(false);
    fire('config', { ...config }); // the snap-back that follows must not claim success
    expect(field('saveSettingsButton').textContent).toBe('Save Settings');
  });

  test('a successful save clears an earlier error', () => {
    field('settingsAutoOffMinutes').value = '0';
    save();
    field('settingsAutoOffMinutes').value = '20';
    save();
    fire('config', { ...config });
    expect(field('settingsError').textContent).toBe('');
    expect(field('saveSettingsButton').textContent).toBe('Saved ✓');
  });

  test('a stored pair that breaks the rule shows a notice with the rule', () => {
    expect(field('autoOffPairNotice').style.display).toBe('none');
    fire('config', { ...config, autoOffSilenceThresholdDb: -50, autoOffNoiseFloorDb: -49 });
    expect(field('autoOffPairNotice').style.display).toBe('');
    expect(field('autoOffPairNotice').textContent).toContain('Silence auto-off will not fire until the noise floor is at least 3 dB below the threshold');
    fire('config', { ...config, autoOffSilenceThresholdDb: -50, autoOffNoiseFloorDb: -53 });
    expect(field('autoOffPairNotice').style.display).toBe('none');
  });

  test('the floor and threshold are sent only when one of them changed', () => {
    save();
    expect(setConfigEvents()).toHaveLength(1);
    expect(setConfigEvents()[0].data).not.toHaveProperty('autoOffSilenceThresholdDb');
    expect(setConfigEvents()[0].data).not.toHaveProperty('autoOffNoiseFloorDb');
    fire('config', { ...config });
    field('settingsAutoOffNoiseFloorDb').value = '-70';
    save();
    expect(setConfigEvents()[1].data).toMatchObject({ autoOffSilenceThresholdDb: -43, autoOffNoiseFloorDb: -70 });
  });

  test('an untouched out-of-rule stored pair does not block other saves or get sent', () => {
    fire('config', { ...config, autoOffSilenceThresholdDb: -50, autoOffNoiseFloorDb: -49 });
    field('settingsDefaultVolume').value = '70';
    save();
    expect(setConfigEvents()).toHaveLength(1);
    expect(setConfigEvents()[0].data.defaultVolume).toBe(70);
    expect(setConfigEvents()[0].data).not.toHaveProperty('autoOffNoiseFloorDb');
    expect(field('settingsError').textContent).toBe('');
  });

  describe('untouched stored values', () => {
    const loadStored = (stored) => fire('config', { ...config, ...stored });

    test('a stored 300 silence minutes shows as is with a hint and a name change saves only the name', () => {
      loadStored({ autoOffSilenceMinutes: 300 });
      expect(field('settingsAutoOffMinutes').value).toBe('300');
      expect(field('settingsAutoOffMinutesHint').textContent)
        .toBe('Stored value 300 is outside 1\u2013240; it stays until you change it');
      field('settingsDisplayName').value = 'Kitchen Pi';
      save();
      expect(setConfigEvents()).toHaveLength(1);
      const sent = setConfigEvents()[0].data;
      expect(sent.displayName).toBe('Kitchen Pi');
      expect(sent).not.toHaveProperty('autoOffSilenceMinutes');
      expect(field('settingsError').textContent).toBe('');
    });

    test('a stored 0.5 minutes, unchanged, is not sent', () => {
      loadStored({ autoOffSilenceMinutes: 0.5 });
      save();
      expect(setConfigEvents()).toHaveLength(1);
      expect(setConfigEvents()[0].data).not.toHaveProperty('autoOffSilenceMinutes');
    });

    test('a stored long name, unchanged, does not block a save and is not sent', () => {
      loadStored({ displayName: 'n'.repeat(80) });
      expect(field('settingsDisplayNameHint').style.display).toBe('');
      field('settingsDefaultVolume').value = '65';
      save();
      expect(setConfigEvents()).toHaveLength(1);
      expect(setConfigEvents()[0].data).not.toHaveProperty('displayName');
      expect(setConfigEvents()[0].data.defaultVolume).toBe(65);
    });

    test('a stored volume of 150, unchanged, is not sent', () => {
      loadStored({ defaultVolume: 150 });
      expect(field('settingsDefaultVolumeHint').textContent).toContain('Stored value 150 is outside 0\u2013100');
      save();
      expect(setConfigEvents()[0].data).not.toHaveProperty('defaultVolume');
    });

    test('an unchanged stored autoconnect threshold is not replaced by the mode default', () => {
      loadStored({ autoconnectThreshold: 0.3 });
      save();
      expect(setConfigEvents()[0].data).not.toHaveProperty('autoconnectThreshold');
      fire('config', { ...config, autoconnectThreshold: 0.3 });
      field('settingsInputMode').value = 'line';
      save();
      expect(setConfigEvents()[1].data.autoconnectThreshold).toBe(0.0005);
    });
  });

  test('a failed save focuses the first invalid field', () => {
    field('settingsAutoOffMinutes').value = '0';
    field('settingsAutoOffNoiseFloorDb').value = '-10';
    save();
    expect(document.activeElement).toBe(field('settingsAutoOffMinutes'));
  });

  test('the pair notice shows only while auto-off is enabled', () => {
    fire('config', { ...config, autoOffSilenceThresholdDb: -50, autoOffNoiseFloorDb: -49 });
    expect(field('autoOffPairNotice').style.display).toBe('');
    field('settingsAutoOffEnabled').checked = false;
    field('settingsAutoOffEnabled').dispatchEvent(new window.Event('change'));
    expect(field('autoOffPairNotice').style.display).toBe('none');
    field('settingsAutoOffEnabled').checked = true;
    field('settingsAutoOffEnabled').dispatchEvent(new window.Event('change'));
    expect(field('autoOffPairNotice').style.display).toBe('');
  });

  test('"Failed to save settings" answers a pending save at once', () => {
    field('settingsDisplayName').value = 'New';
    save();
    expect(field('saveSettingsButton').disabled).toBe(true);
    fire('serverError', { message: 'Failed to save settings' });
    expect(field('settingsError').textContent).toBe('Failed to save settings');
    expect(field('saveSettingsButton').disabled).toBe(false);
    expect(field('saveSettingsButton').textContent).toBe('Save Settings');
  });

  test('only a "not saved" serverError answers a pending save', () => {
    field('settingsDisplayName').value = 'New';
    save();
    fire('serverError', { message: 'Input gain could not be saved.' });
    expect(field('saveSettingsButton').textContent).toBe('Saving...');
    expect(field('settingsError').textContent).toBe('');
    fire('serverError', { message: 'Not saved: Default volume must be from 0 to 100; Idle minutes must be a whole number from 15 to 240.' });
    expect(field('saveSettingsButton').textContent).toBe('Save Settings');
    expect(field('settingsError').textContent).toContain('Not saved:');
  });
});
