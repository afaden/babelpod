/**
 * Tests for turntable power support: silence auto-off detection and
 * plug controller state/change-event behavior.
 */

const { dbfsFromRms, SilenceAutoOff, IdleAutoOff } = require('../lib/turntable');
const { MatterPlugController } = require('../lib/plugController');

describe('dbfsFromRms', () => {
  test('full scale RMS is 0 dBFS', () => {
    expect(dbfsFromRms(1.0)).toBeCloseTo(0);
  });

  test('silence is -Infinity', () => {
    expect(dbfsFromRms(0)).toBe(-Infinity);
  });

  test('RMS 0.00316 is about -50 dBFS', () => {
    expect(dbfsFromRms(0.00316)).toBeCloseTo(-50, 0);
  });

  test('RMS 0.1 is -20 dBFS', () => {
    expect(dbfsFromRms(0.1)).toBeCloseTo(-20);
  });
});

describe('SilenceAutoOff', () => {
  const MINUTE = 60 * 1000;
  const LOUD = 0.05;       // ~-26 dBFS: music playing
  const SILENT = 0.0015;   // ~-56 dBFS: turntable on, runout-groove surface noise (dead band)
  const DEAD_LINE = 0.0001; // -80 dBFS: no source at all — turntable already off

  function createDetector({ durationMs = 20 * MINUTE, thresholdDb = -50, noiseFloorDb = -62 } = {}) {
    let currentTime = 0;
    const onTrigger = jest.fn();
    const detector = new SilenceAutoOff({
      thresholdDb,
      noiseFloorDb,
      durationMs,
      smoothingAlpha: 1, // disable smoothing for deterministic single-sample tests
      onTrigger,
      now: () => currentTime
    });
    return {
      detector,
      onTrigger,
      advance(ms) { currentTime += ms; }
    };
  }

  test('does nothing when not armed', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.handleRms(SILENT);
    advance(30 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  test('fires after sustained silence reaches the configured duration', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setArmed(true);
    detector.handleRms(SILENT); // starts the silence window
    advance(20 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('does not fire before the duration elapses', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setArmed(true);
    detector.handleRms(SILENT);
    advance(19 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  test('audio above the threshold resets the silence window (inter-track gaps never trigger)', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setArmed(true);
    detector.handleRms(SILENT);
    advance(15 * MINUTE);
    detector.handleRms(LOUD); // next track starts
    advance(10 * MINUTE);
    detector.handleRms(SILENT); // new window starts here
    advance(19 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).not.toHaveBeenCalled();
    advance(1 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('fires only once, then stays disarmed until reset', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setArmed(true);
    detector.handleRms(SILENT);
    advance(20 * MINUTE);
    detector.handleRms(SILENT);
    advance(40 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).toHaveBeenCalledTimes(1);

    detector.reset(); // power came back
    detector.handleRms(SILENT);
    advance(20 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).toHaveBeenCalledTimes(2);
  });

  test('re-arming clears any accumulated silence', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setArmed(true);
    detector.handleRms(SILENT);
    advance(19 * MINUTE);
    detector.setArmed(false);
    detector.setArmed(true);
    advance(2 * MINUTE);
    detector.handleRms(SILENT); // fresh window — only now starts counting
    expect(onTrigger).not.toHaveBeenCalled();
  });

  test('configure updates threshold and duration', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.configure({ thresholdDb: -30, durationMs: 5 * MINUTE });
    detector.setArmed(true);
    detector.handleRms(0.01); // -40 dBFS: silent under the new -30 threshold
    advance(5 * MINUTE);
    detector.handleRms(0.01);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('configure ignores invalid values', () => {
    const { detector } = createDetector();
    detector.configure({ thresholdDb: NaN, noiseFloorDb: 'low', durationMs: -5 });
    expect(detector.thresholdDb).toBe(-50);
    expect(detector.noiseFloorDb).toBe(-62);
    expect(detector.durationMs).toBe(20 * 60 * 1000);
  });

  test('a dead line never triggers (turntable already off)', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setArmed(true);
    detector.handleRms(DEAD_LINE);
    advance(40 * MINUTE);
    detector.handleRms(DEAD_LINE);
    advance(40 * MINUTE);
    detector.handleRms(DEAD_LINE);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  test('digital silence (RMS 0) never triggers', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setArmed(true);
    detector.handleRms(0);
    advance(40 * MINUTE);
    detector.handleRms(0);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  test('dropping below the noise floor resets an accumulating window', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setArmed(true);
    detector.handleRms(SILENT); // runout groove — window starts
    advance(19 * MINUTE);
    detector.handleRms(DEAD_LINE); // turntable switched off — window resets
    advance(5 * MINUTE);
    detector.handleRms(SILENT); // back in the dead band — fresh window
    advance(19 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).not.toHaveBeenCalled();
    advance(1 * MINUTE);
    detector.handleRms(SILENT);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('smoothing rides out a momentary dip below the noise floor', () => {
    let currentTime = 0;
    const onTrigger = jest.fn();
    const detector = new SilenceAutoOff({
      thresholdDb: -50,
      noiseFloorDb: -62,
      durationMs: 20 * MINUTE,
      onTrigger,
      now: () => currentTime
    }); // default smoothingAlpha 0.15
    detector.setArmed(true);

    // Sustained surface noise seeds the smoothed level in the dead band
    for (let i = 0; i < 20; i++) detector.handleRms(SILENT);
    expect(detector.silentSince).not.toBeNull();
    const windowStart = detector.silentSince;

    // One raw sample at the dead-line level: smoothed stays in the dead band
    detector.handleRms(DEAD_LINE);
    expect(detector.silentSince).toBe(windowStart);

    // ...and the window still fires on schedule
    currentTime += 20 * MINUTE;
    detector.handleRms(SILENT);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });
});

describe('MatterPlugController state tracking', () => {
  test('starts off and unreachable', () => {
    const controller = new MatterPlugController({ storagePath: '/tmp/unused' });
    expect(controller.isOn).toBe(false);
    expect(controller.isReachable).toBe(false);
  });

  test('emits change with the full {on, reachable} payload when power state changes', () => {
    const controller = new MatterPlugController({ storagePath: '/tmp/unused' });
    const changes = [];
    controller.on('change', payload => changes.push(payload));

    controller.updateState({ reachable: true });
    controller.updateState({ on: true });
    expect(changes).toEqual([
      { on: false, reachable: true },
      { on: true, reachable: true }
    ]);
  });

  test('does not emit change when nothing changed', () => {
    const controller = new MatterPlugController({ storagePath: '/tmp/unused' });
    const changes = [];
    controller.on('change', payload => changes.push(payload));

    controller.updateState({ on: false, reachable: false });
    expect(changes).toEqual([]);
  });

  test('reports unreachable transitions (node offline)', () => {
    const controller = new MatterPlugController({ storagePath: '/tmp/unused' });
    controller.updateState({ on: true, reachable: true });

    const changes = [];
    controller.on('change', payload => changes.push(payload));
    controller.updateState({ reachable: false });

    // Last known power state is preserved while unreachable
    expect(changes).toEqual([{ on: true, reachable: false }]);
  });

  test('setPower rejects when not connected', async () => {
    const controller = new MatterPlugController({ storagePath: '/tmp/unused' });
    await expect(controller.setPower(true)).rejects.toThrow('not connected');
  });

  test('normalizes Apple Home pairing codes to digits', () => {
    expect(MatterPlugController.normalizePairingCode('1406-013-3112')).toBe('14060133112');
    expect(MatterPlugController.normalizePairingCode('14060133112')).toBe('14060133112');
    expect(MatterPlugController.normalizePairingCode(null)).toBe('');
    expect(MatterPlugController.normalizePairingCode('')).toBe('');
  });

  test('isCommissioned is false before init', () => {
    const controller = new MatterPlugController({ storagePath: '/tmp/unused' });
    expect(controller.isCommissioned()).toBe(false);
  });
});

describe('MatterPlugController OnOff cluster discovery', () => {
  // Fake matter.js PairedNode: mutable device list, structureChanged observable
  function createFakeNode(devices = []) {
    const listeners = new Set();
    return {
      getDevices: () => devices,
      devices,
      events: {
        structureChanged: {
          on: fn => listeners.add(fn),
          off: fn => listeners.delete(fn)
        }
      },
      fireStructureChanged() { listeners.forEach(fn => fn()); },
      listenerCount: () => listeners.size
    };
  }

  function createController(node) {
    const controller = new MatterPlugController({ storagePath: '/tmp/unused' });
    controller.node = node;
    controller.OnOffCluster = { id: 6 };
    return controller;
  }

  const fakeOnOffClient = { on: async () => {}, off: async () => {}, getOnOffAttribute: async () => true };
  const onOffDevice = { getClusterClient: () => fakeOnOffClient };
  const otherDevice = { getClusterClient: () => undefined };

  test('resolves when the OnOff cluster appears after a structure change', async () => {
    const node = createFakeNode([otherDevice]);
    const controller = createController(node);

    const pending = controller.waitForOnOffClient(1000);
    node.devices.push(onOffDevice);
    node.fireStructureChanged();

    await expect(pending).resolves.toBe(fakeOnOffClient);
    expect(node.listenerCount()).toBe(0); // listener cleaned up
  });

  test('resolves immediately when the cluster already exists', async () => {
    const node = createFakeNode([onOffDevice]);
    const controller = createController(node);
    await expect(controller.waitForOnOffClient(1000)).resolves.toBe(fakeOnOffClient);
  });

  test('rejects after the timeout when no OnOff cluster appears', async () => {
    const node = createFakeNode([otherDevice]);
    const controller = createController(node);
    await expect(controller.waitForOnOffClient(50)).rejects.toThrow('timed out waiting for device structure');
    expect(node.listenerCount()).toBe(0);
  });

  test('skips devices whose getClusterClient throws', () => {
    const throwing = { getClusterClient: () => { throw new Error('unsupported'); } };
    const node = createFakeNode([throwing, onOffDevice]);
    const controller = createController(node);
    expect(controller.findOnOffClient()).toBe(fakeOnOffClient);
  });

  test('setPower drives the cluster client commands', async () => {
    const calls = [];
    const client = { on: async () => calls.push('on'), off: async () => calls.push('off') };
    const controller = createController(createFakeNode());
    controller.onOffClient = client;
    await controller.setPower(true);
    await controller.setPower(false);
    expect(calls).toEqual(['on', 'off']);
  });
});

describe('MatterPlugController hardware state sync', () => {
  function createObservable() {
    const listeners = new Set();
    return { on: fn => listeners.add(fn), off: fn => listeners.delete(fn), emit: value => listeners.forEach(fn => fn(value)), count: () => listeners.size };
  }

  // matter.js keeps a stored copy (`stored`) that can disagree with the plug
  // (`actual`), and does not emit attributeChanged for the initial sync.
  function createPlug({ stored, actual, connected = true }) {
    const plug = { stored, actual, reads: [], readError: null, sent: [] };
    const client = {
      getOnOffAttribute: async requestFromRemote => {
        plug.reads.push(requestFromRemote === true ? 'remote' : 'local');
        if (requestFromRemote !== true) return plug.stored;
        if (plug.readError) throw plug.readError;
        return plug.actual;
      },
      on: async () => { plug.sent.push('on'); plug.actual = true; },
      off: async () => { plug.sent.push('off'); plug.actual = false; }
    };
    plug.client = client;
    plug.node = {
      isConnected: connected,
      initialized: true,
      connect() {},
      getDevices: () => [{ getClusterClient: () => client }],
      events: { attributeChanged: createObservable(), stateChanged: createObservable(), structureChanged: createObservable() }
    };
    const controller = new MatterPlugController({ storagePath: '/tmp/unused', log: { info() {}, warn: jest.fn() } });
    controller.OnOffCluster = { id: 6 };
    controller.matter = { NodeStates: { Connected: 0, Disconnected: 1 } };
    controller.controller = { getCommissionedNodes: () => [1], getNode: async () => plug.node, close: async () => {} };
    plug.controller = controller;
    return plug;
  }

  const settle = () => new Promise(resolve => setImmediate(resolve));

  test('stored state says off but the plug is on: corrected on connect (hard reset)', async () => {
    const plug = createPlug({ stored: false, actual: true });
    await plug.controller.connect();
    expect(plug.controller.isOn).toBe(true);
    expect(plug.reads).toContain('remote');
    await plug.controller.stop();
  });

  test('plug connects after startup: corrected when it becomes reachable', async () => {
    const plug = createPlug({ stored: false, actual: true, connected: false });
    await plug.controller.connect();
    expect(plug.controller.isOn).toBe(false);
    plug.node.isConnected = true;
    plug.node.events.stateChanged.emit(0);
    await settle();
    expect(plug.controller.isOn).toBe(true);
    expect(plug.controller.isReachable).toBe(true);
    await plug.controller.stop();
  });

  test('a missed change is picked up by the periodic read', async () => {
    jest.useFakeTimers();
    try {
      const plug = createPlug({ stored: false, actual: false });
      await plug.controller.connect();
      plug.actual = true;
      await jest.advanceTimersByTimeAsync(5 * 60000);
      expect(plug.controller.isOn).toBe(true);
      await plug.controller.stop();
      const readCount = plug.reads.length;
      await jest.advanceTimersByTimeAsync(30 * 60000);
      expect(plug.reads.length).toBe(readCount);
    } finally {
      jest.useRealTimers();
    }
  });

  test('setPower reads back the result even when no event arrives', async () => {
    const plug = createPlug({ stored: true, actual: true });
    await plug.controller.connect();
    await plug.controller.setPower(false);
    expect(plug.sent).toEqual(['off']);
    expect(plug.controller.isOn).toBe(false);
    await plug.controller.stop();
  });

  test('a report arriving during a read wins over the read', async () => {
    const plug = createPlug({ stored: true, actual: true });
    await plug.controller.connect();
    let finishRead;
    plug.client.getOnOffAttribute = () => new Promise(resolve => { finishRead = resolve; });
    const refresh = plug.controller.refreshState();
    plug.node.events.attributeChanged.emit({ path: { clusterId: 6, attributeName: 'onOff' }, value: false });
    finishRead(true);
    await refresh;
    expect(plug.controller.isOn).toBe(false);
    await plug.controller.stop();
  });

  test('a failed or hung read keeps the last state and does not block later reads', async () => {
    const plug = createPlug({ stored: true, actual: true });
    await plug.controller.connect();
    plug.readError = new Error('offline');
    await plug.controller.refreshState();
    expect(plug.controller.isOn).toBe(true);

    jest.useFakeTimers();
    try {
      const working = plug.client.getOnOffAttribute;
      plug.client.getOnOffAttribute = () => new Promise(() => {});
      const hung = plug.controller.refreshState();
      await jest.advanceTimersByTimeAsync(30000);
      await hung;
      plug.client.getOnOffAttribute = working;
    } finally {
      jest.useRealTimers();
    }
    plug.readError = null;
    plug.actual = false;
    await plug.controller.refreshState();
    expect(plug.controller.isOn).toBe(false);
    await plug.controller.stop();
  });

  test('reconnecting the same node does not register its listeners twice', async () => {
    const plug = createPlug({ stored: true, actual: true });
    await plug.controller.connect();
    await plug.controller.connect();
    expect(plug.node.events.attributeChanged.count()).toBe(1);
    await plug.controller.stop();
  });
});

describe('SilenceAutoOff retries a failed power-off', () => {
  const runoutRms = 0.0028; // about -51 dBFS

  async function countTriggers(onTrigger) {
    let time = 0;
    let triggers = 0;
    const detector = new SilenceAutoOff({ durationMs: 1000, now: () => time, onTrigger: () => { triggers++; return onTrigger(); } });
    detector.setArmed(true);
    for (time = 0; time <= 3500; time += 100) {
      detector.handleRms(runoutRms);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    return triggers;
  }

  test('tries again after another window when the trigger reports failure', async () => {
    expect(await countTriggers(async () => false)).toBeGreaterThan(1);
  });

  test('tries again when the trigger throws', async () => {
    expect(await countTriggers(async () => { throw new Error('unreachable'); })).toBeGreaterThan(1);
  });

  test('fires once when the power-off succeeds', async () => {
    expect(await countTriggers(async () => true)).toBe(1);
  });
});

describe('IdleAutoOff', () => {
  const MINUTE = 60 * 1000;
  const LOUD = 0.05;      // ~-26 dBFS: music playing
  const DEAD_LINE = 0.0002; // ~-74 dBFS: powered-but-stopped turntable, same as unpowered

  function createDetector(overrides = {}) {
    let currentTime = 0;
    const onTrigger = jest.fn();
    const detector = new IdleAutoOff({
      thresholdDb: -43,
      durationMs: 30 * MINUTE,
      smoothingAlpha: 1,
      onTrigger,
      now: () => currentTime,
      ...overrides
    });
    detector.setActive(true);
    const advance = (minutes, rms) => {
      for (let minute = 0; minute < minutes; minute++) {
        currentTime += MINUTE;
        detector.handleRms(rms);
      }
    };
    return { detector, onTrigger, advance, setTime: time => { currentTime = time; } };
  }

  test('fires after the limit of low level on a dead line', () => {
    const { onTrigger, advance } = createDetector();
    advance(29, DEAD_LINE);
    expect(onTrigger).not.toHaveBeenCalled();
    advance(1, DEAD_LINE);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('fires for dead-band surface noise too, and only once', () => {
    const { onTrigger, advance } = createDetector();
    advance(60, 0.0015);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('signal above the threshold resets the timer', () => {
    const { onTrigger, advance } = createDetector();
    advance(29, DEAD_LINE);
    advance(1, LOUD);
    advance(29, DEAD_LINE);
    expect(onTrigger).not.toHaveBeenCalled();
    advance(1, DEAD_LINE);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('never fires while audio above threshold keeps playing', () => {
    const { onTrigger, advance } = createDetector();
    advance(240, LOUD);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  test('timer starts when activated, not at construction', () => {
    const { detector, onTrigger, advance, setTime } = createDetector();
    detector.setActive(false);
    setTime(500 * MINUTE);
    detector.setActive(true);
    advance(29, DEAD_LINE);
    expect(onTrigger).not.toHaveBeenCalled();
    advance(1, DEAD_LINE);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('does nothing while inactive (plug off, unreachable, or disabled)', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.setActive(false);
    advance(120, DEAD_LINE);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  test('going inactive discards the timer', () => {
    const { detector, onTrigger, advance } = createDetector();
    advance(29, DEAD_LINE);
    detector.setActive(false);
    detector.setActive(true);
    advance(29, DEAD_LINE);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  test('retries after another full window when the power could not be cut', async () => {
    const { detector, onTrigger, advance } = createDetector();
    onTrigger.mockResolvedValueOnce(false);
    advance(30, DEAD_LINE);
    await Promise.resolve();
    await Promise.resolve();
    advance(29, DEAD_LINE);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    advance(1, DEAD_LINE);
    expect(onTrigger).toHaveBeenCalledTimes(2);
    expect(detector.triggered).toBe(true);
  });

  test('configure changes the limit and threshold', () => {
    const { detector, onTrigger, advance } = createDetector();
    detector.configure({ durationMs: 5 * MINUTE, thresholdDb: -20 });
    advance(5, LOUD); // -26 dBFS is now below the -20 dBFS threshold
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });
});

describe('IdleAutoOff alongside the dead-band rule', () => {
  test('dead-band rule still fires on its own window while the idle limit is longer', () => {
    const MINUTE = 60 * 1000;
    let currentTime = 0;
    const silenceTrigger = jest.fn();
    const idleTrigger = jest.fn();
    const silenceDetector = new SilenceAutoOff({
      thresholdDb: -43, noiseFloorDb: -62, durationMs: 20 * MINUTE, smoothingAlpha: 1,
      onTrigger: silenceTrigger, now: () => currentTime
    });
    const idleDetector = new IdleAutoOff({
      thresholdDb: -43, durationMs: 30 * MINUTE, smoothingAlpha: 1,
      onTrigger: idleTrigger, now: () => currentTime
    });
    silenceDetector.setArmed(true);
    idleDetector.setActive(true);
    for (let minute = 0; minute <= 20; minute++) {
      silenceDetector.handleRms(0.0015);
      idleDetector.handleRms(0.0015);
      currentTime += MINUTE;
    }
    expect(silenceTrigger).toHaveBeenCalledTimes(1);
    expect(idleTrigger).not.toHaveBeenCalled();
  });
});

describe('IdleAutoOff and the dead-band rule on the same plug', () => {
  const MINUTE = 60 * 1000;
  const RUNOUT_NOISE = 0.0015; // ~-56 dBFS: inside the dead band
  const DEAD_LINE = 0.0002;    // ~-74 dBFS: below the noise floor

  function createPair() {
    let currentTime = 0;
    const silenceTrigger = jest.fn();
    const idleTrigger = jest.fn();
    const silenceDetector = new SilenceAutoOff({
      thresholdDb: -43, noiseFloorDb: -62, durationMs: 20 * MINUTE, smoothingAlpha: 1,
      onTrigger: silenceTrigger, now: () => currentTime
    });
    const idleDetector = new IdleAutoOff({
      thresholdDb: -43, durationMs: 30 * MINUTE, smoothingAlpha: 1,
      onTrigger: idleTrigger, now: () => currentTime
    });
    // Mirrors updateAutoOffArming: both follow the plug being on
    const setPlugOn = plugOn => {
      silenceDetector.setArmed(plugOn);
      idleDetector.setActive(plugOn);
    };
    const advance = (minutes, rms) => {
      for (let minute = 0; minute < minutes; minute++) {
        currentTime += MINUTE;
        silenceDetector.handleRms(rms);
        idleDetector.handleRms(rms);
      }
    };
    return { silenceTrigger, idleTrigger, setPlugOn, advance };
  }

  test('dead band fires first, then the idle rule does not fire or retry against the off plug', () => {
    const { silenceTrigger, idleTrigger, setPlugOn, advance } = createPair();
    setPlugOn(true);
    advance(21, RUNOUT_NOISE);
    expect(silenceTrigger).toHaveBeenCalledTimes(1);

    setPlugOn(false); // the plug reports off after the cut
    advance(120, DEAD_LINE);
    expect(idleTrigger).not.toHaveBeenCalled();
    expect(silenceTrigger).toHaveBeenCalledTimes(1);
  });

  test('turning the plug back on restarts the idle window from that moment', () => {
    const { idleTrigger, setPlugOn, advance } = createPair();
    setPlugOn(true);
    advance(25, DEAD_LINE);
    setPlugOn(false);
    advance(60, DEAD_LINE);
    setPlugOn(true);
    advance(29, DEAD_LINE);
    expect(idleTrigger).not.toHaveBeenCalled();
    advance(2, DEAD_LINE);
    expect(idleTrigger).toHaveBeenCalledTimes(1);
  });
});

describe('input stall (no readings arrive)', () => {
  const MINUTE = 60 * 1000;
  const STALL_GAP_MS = 5000;
  const RUNOUT_NOISE = 0.0015;
  const DEAD_LINE = 0.0002;

  test('idle limit does not count a stall as idle time', () => {
    let currentTime = 0;
    const onTrigger = jest.fn();
    const detector = new IdleAutoOff({
      thresholdDb: -43, durationMs: 30 * MINUTE, smoothingAlpha: 1, maxGapMs: STALL_GAP_MS,
      onTrigger, now: () => currentTime
    });
    detector.setActive(true);
    // Playing music, then arecord stops delivering for an hour
    currentTime += 10 * MINUTE;
    detector.handleRms(0.05);
    currentTime += 60 * MINUTE;
    // First reading after the stall is quiet; it must not fire from the gap
    detector.handleRms(DEAD_LINE);
    expect(onTrigger).not.toHaveBeenCalled();
    // A fresh full window of readings is still required
    for (let second = 0; second < 29 * 60; second++) {
      currentTime += 1000;
      detector.handleRms(DEAD_LINE);
    }
    expect(onTrigger).not.toHaveBeenCalled();
    for (let second = 0; second < 61; second++) {
      currentTime += 1000;
      detector.handleRms(DEAD_LINE);
    }
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  test('dead-band rule restarts its window after a stall', () => {
    let currentTime = 0;
    const onTrigger = jest.fn();
    const detector = new SilenceAutoOff({
      thresholdDb: -43, noiseFloorDb: -62, durationMs: 20 * MINUTE, smoothingAlpha: 1,
      maxGapMs: STALL_GAP_MS, onTrigger, now: () => currentTime
    });
    detector.setArmed(true);
    for (let second = 0; second < 15 * 60; second++) {
      currentTime += 1000;
      detector.handleRms(RUNOUT_NOISE);
    }
    currentTime += 30 * MINUTE; // stall
    detector.handleRms(RUNOUT_NOISE);
    expect(onTrigger).not.toHaveBeenCalled();
    for (let second = 0; second < 19 * 60; second++) {
      currentTime += 1000;
      detector.handleRms(RUNOUT_NOISE);
    }
    expect(onTrigger).not.toHaveBeenCalled();
  });
});

describe('validAutoOffSettings', () => {
  const { validAutoOffSettings } = require('../lib/turntable');

  test('keeps valid values', () => {
    expect(validAutoOffSettings({
      autoOffIdleEnabled: true, autoOffIdleMinutes: 15, autoOffSilenceThresholdDb: -20
    })).toEqual({ autoOffIdleEnabled: true, autoOffIdleMinutes: 15, autoOffSilenceThresholdDb: -20 });
    expect(validAutoOffSettings({ autoOffIdleMinutes: 240, autoOffSilenceThresholdDb: -90 }))
      .toEqual({ autoOffIdleMinutes: 240, autoOffSilenceThresholdDb: -90 });
  });

  test('drops non-boolean enabled flags, bad minutes and bad thresholds', () => {
    expect(validAutoOffSettings({ autoOffIdleEnabled: 'false' })).toEqual({});
    expect(validAutoOffSettings({ autoOffIdleEnabled: 1 })).toEqual({});
    for (const minutes of [0, -30, 14, 241, 30.5, '30', null, NaN]) {
      expect(validAutoOffSettings({ autoOffIdleMinutes: minutes })).toEqual({});
    }
    for (const threshold of [-19, 0, -91, -Infinity, NaN, '-40', null]) {
      expect(validAutoOffSettings({ autoOffSilenceThresholdDb: threshold })).toEqual({});
    }
  });
});

describe('validAutoOffSettings noise floor, silence minutes and pair rule', () => {
  const { validAutoOffSettings } = require('../lib/turntable');
  const current = { autoOffSilenceThresholdDb: -43, autoOffNoiseFloorDb: -62 };

  test('keeps a noise floor in -90..-30 that sits 3 dB or more below the threshold', () => {
    expect(validAutoOffSettings({ autoOffNoiseFloorDb: -90 }, current)).toEqual({ autoOffNoiseFloorDb: -90 });
    expect(validAutoOffSettings({ autoOffNoiseFloorDb: -46 }, current)).toEqual({ autoOffNoiseFloorDb: -46 });
  });

  test('drops a noise floor that is not a finite number in range', () => {
    for (const floor of [-91, -29, 0, '-62', null, NaN, Infinity, -Infinity, {}, [-62]]) {
      expect(validAutoOffSettings({ autoOffNoiseFloorDb: floor }, current)).toEqual({});
    }
  });

  test('drops a noise floor that leaves less than 3 dB of dead band', () => {
    for (const floor of [-43, -44, -45, -40]) {
      expect(validAutoOffSettings({ autoOffNoiseFloorDb: floor }, current)).toEqual({});
    }
  });

  test('drops a threshold that would sit within 3 dB of the current noise floor', () => {
    expect(validAutoOffSettings({ autoOffSilenceThresholdDb: -60 }, current)).toEqual({});
    expect(validAutoOffSettings({ autoOffSilenceThresholdDb: -59 }, current))
      .toEqual({ autoOffSilenceThresholdDb: -59 });
  });

  test('a payload changing both is checked as a pair', () => {
    expect(validAutoOffSettings({ autoOffSilenceThresholdDb: -70, autoOffNoiseFloorDb: -80 }, current))
      .toEqual({ autoOffSilenceThresholdDb: -70, autoOffNoiseFloorDb: -80 });
    expect(validAutoOffSettings({ autoOffSilenceThresholdDb: -70, autoOffNoiseFloorDb: -68 }, current)).toEqual({});
  });

  test('keeps unrelated valid fields when the pair is rejected', () => {
    expect(validAutoOffSettings({ autoOffNoiseFloorDb: -40, autoOffSilenceMinutes: 10 }, current))
      .toEqual({ autoOffSilenceMinutes: 10 });
  });

  test('validates autoOffEnabled and autoOffSilenceMinutes', () => {
    expect(validAutoOffSettings({ autoOffEnabled: true, autoOffSilenceMinutes: 1 }))
      .toEqual({ autoOffEnabled: true, autoOffSilenceMinutes: 1 });
    expect(validAutoOffSettings({ autoOffSilenceMinutes: 240 })).toEqual({ autoOffSilenceMinutes: 240 });
    expect(validAutoOffSettings({ autoOffEnabled: 'true' })).toEqual({});
    for (const minutes of [0, 241, 1.5, '20', null, NaN]) {
      expect(validAutoOffSettings({ autoOffSilenceMinutes: minutes })).toEqual({});
    }
  });
});

describe('idleLimitShouldBeActive', () => {
  const { idleLimitShouldBeActive } = require('../lib/turntable');

  test('needs armed, enabled and a reachable plug', () => {
    expect(idleLimitShouldBeActive({ armed: true, idleEnabled: true, plugReachable: true })).toBe(true);
    expect(idleLimitShouldBeActive({ armed: false, idleEnabled: true, plugReachable: true })).toBe(false);
    expect(idleLimitShouldBeActive({ armed: true, idleEnabled: false, plugReachable: true })).toBe(false);
    expect(idleLimitShouldBeActive({ armed: true, idleEnabled: true, plugReachable: false })).toBe(false);
  });
});

describe('createIdleAutoOffTrigger', () => {
  const { createIdleAutoOffTrigger } = require('../lib/turntable');

  function build({ commandSucceeded = true, stillOn = false } = {}) {
    const announce = jest.fn();
    const applyPower = jest.fn().mockResolvedValue(commandSucceeded);
    const log = { info: jest.fn(), warn: jest.fn() };
    const trigger = createIdleAutoOffTrigger({
      getMinutes: () => 45, applyPower, isPlugOn: () => stillOn, announce, log
    });
    return { trigger, announce, applyPower, log };
  }

  test('powers off, announces, and resolves true', async () => {
    const { trigger, announce, applyPower } = build();
    expect(await trigger()).toBe(true);
    expect(applyPower).toHaveBeenCalledWith(false);
    expect(announce).toHaveBeenCalledWith('Turntable powered off after 45 min idle');
  });

  test('resolves false (retry) when the command fails or the plug stays on', async () => {
    for (const options of [{ commandSucceeded: false }, { stillOn: true }]) {
      const { trigger, announce, log } = build(options);
      expect(await trigger()).toBe(false);
      expect(announce).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalled();
    }
  });
});
