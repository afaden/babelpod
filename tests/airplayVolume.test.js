const { createAirplayVolumeSender, startingAirplayVolume, stopAirplayDevice } = require('../lib/airplayVolume');

// A manual clock, so the retries run when the test says.
function createHarness({ acknowledges = () => true, maximumAttempts = 5 } = {}) {
  const sent = [];
  const timers = [];
  const sender = createAirplayVolumeSender({
    sendVolume: (deviceKey, value, acknowledge) => {
      sent.push([deviceKey, value]);
      if (acknowledges(sent.length)) acknowledge();
    },
    schedule: (callback) => { timers.push({ callback, cancelled: false }); return timers.length - 1; },
    cancel: (index) => { if (timers[index]) timers[index].cancelled = true; },
    maximumAttempts,
  });
  const runTimers = () => timers.splice(0).forEach(timer => { if (!timer.cancelled) timer.callback(); });
  return { sender, sent, runTimers };
}

describe('createAirplayVolumeSender (#58)', () => {
  test('sends nothing to a receiver that is not ready yet', () => {
    const { sender, sent } = createHarness();
    sender.apply('10.0.0.5:7000', 100);
    expect(sent).toEqual([]);
  });

  test('sends the level wanted at the moment the receiver becomes ready', () => {
    const { sender, sent } = createHarness();
    sender.apply('10.0.0.5:7000', 100); // set while connecting
    sender.markReady('10.0.0.5:7000', 100);
    expect(sent).toEqual([['10.0.0.5:7000', 100]]);
  });

  test('sends the level given at ready, whatever was applied earlier', () => {
    const { sender, sent } = createHarness();
    sender.apply('10.0.0.5:7000', 20);
    sender.markReady('10.0.0.5:7000', 80);
    expect(sent).toEqual([['10.0.0.5:7000', 80]]);
  });

  test('sends immediately once ready', () => {
    const { sender, sent } = createHarness();
    sender.markReady('10.0.0.5:7000', 50);
    sender.apply('10.0.0.5:7000', 70);
    expect(sent).toEqual([['10.0.0.5:7000', 50], ['10.0.0.5:7000', 70]]);
  });

  test('keeps devices apart', () => {
    const { sender, sent } = createHarness();
    sender.markReady('a:7000', 10);
    sender.apply('b:7000', 90);
    expect(sent).toEqual([['a:7000', 10]]);
  });

  test('repeats an unacknowledged send until node_airtunes2 accepts it', () => {
    const { sender, sent, runTimers } = createHarness({ acknowledges: attempt => attempt >= 3 });
    sender.markReady('a:7000', 60); // dropped: the session is not playing yet
    runTimers();
    runTimers();
    expect(sent).toHaveLength(3);
    runTimers(); // acknowledged, so nothing more
    expect(sent).toHaveLength(3);
  });

  test('retries with the latest level, not the one that started the retries', () => {
    const { sender, sent, runTimers } = createHarness({ acknowledges: attempt => attempt >= 2 });
    sender.markReady('a:7000', 60);
    sender.apply('a:7000', 90); // supersedes the pending retry
    runTimers();
    expect(sent).toEqual([['a:7000', 60], ['a:7000', 90]]);
  });

  test('gives up after the maximum attempts', () => {
    const { sender, sent, runTimers } = createHarness({ acknowledges: () => false, maximumAttempts: 3 });
    sender.markReady('a:7000', 60);
    for (let round = 0; round < 10; round += 1) runTimers();
    expect(sent).toHaveLength(3);
  });

  test('forgetting a device stops its retries and waits for ready again', () => {
    const { sender, sent, runTimers } = createHarness({ acknowledges: () => false });
    sender.markReady('a:7000', 60);
    sender.forget('a:7000');
    runTimers();
    sender.apply('a:7000', 70);
    expect(sent).toEqual([['a:7000', 60]]);
    sender.markReady('a:7000', 70);
    expect(sent).toEqual([['a:7000', 60], ['a:7000', 70]]);
  });

  test('reports a level that was never accepted, once, after the last attempt', () => {
    const givenUp = [];
    const timers = [];
    const sender = createAirplayVolumeSender({
      sendVolume: () => {},
      schedule: (callback) => { timers.push(callback); return timers.length; },
      cancel: () => {},
      maximumAttempts: 3,
      onGiveUp: (deviceKey, value) => givenUp.push([deviceKey, value]),
    });
    sender.markReady('a:7000', 40);
    while (timers.length) timers.shift()();
    expect(givenUp).toEqual([['a:7000', 40]]);
  });

  test('does not report a level that was accepted, or a device that was forgotten', () => {
    const givenUp = [];
    const timers = [];
    const sender = createAirplayVolumeSender({
      sendVolume: (deviceKey, value, acknowledge) => { if (deviceKey === 'ok:7000') acknowledge(); },
      schedule: (callback) => { timers.push(callback); return timers.length; },
      cancel: () => {},
      maximumAttempts: 2,
      onGiveUp: (deviceKey) => givenUp.push(deviceKey),
    });
    sender.markReady('ok:7000', 40);
    sender.markReady('gone:7000', 40);
    sender.forget('gone:7000');
    while (timers.length) timers.shift()();
    expect(givenUp).toEqual([]);
  });

  test('forgets the device and rethrows when sending throws', () => {
    const sender = createAirplayVolumeSender({
      sendVolume: () => { throw new Error('boom'); },
      schedule: () => 0,
      cancel: () => {},
    });
    expect(() => sender.markReady('a:7000', 60)).toThrow('boom');
    expect(() => sender.apply('a:7000', 70)).not.toThrow(); // no longer ready: just remembered
  });
});

describe('startingAirplayVolume', () => {
  test('never starts a session louder than its stored volume', () => {
    // The fork starts at `options.volume || 50`, so 0 would start at 50.
    expect(startingAirplayVolume(0)).toBe(1);
    expect(startingAirplayVolume(1)).toBe(1);
    expect(startingAirplayVolume(35)).toBe(35);
    expect(startingAirplayVolume(100)).toBe(100);
  });

});

describe('stopAirplayDevice', () => {
  test('stops, then forgets', () => {
    const calls = [];
    stopAirplayDevice({ stop: key => calls.push(['stop', key]), forget: key => calls.push(['forget', key]) }, 'a:7000');
    expect(calls).toEqual([['stop', 'a:7000'], ['forget', 'a:7000']]);
  });

  test('forgets even when stopping throws, and lets the error reach the caller', () => {
    const forgotten = [];
    expect(() => stopAirplayDevice({
      stop: () => { throw new Error('socket closed'); },
      forget: key => forgotten.push(key),
    }, 'a:7000')).toThrow('socket closed');
    expect(forgotten).toEqual(['a:7000']);
  });
});

describe('createAirplayVolumeSender ready state', () => {
  test('is the one record of which receivers are ready', () => {
    const sender = createAirplayVolumeSender({ sendVolume: () => {}, schedule: () => 0, cancel: () => {} });
    expect(sender.isReady('a:7000')).toBe(false);
    sender.markReady('a:7000', 10);
    expect(sender.isReady('a:7000')).toBe(true);
    sender.forget('a:7000');
    expect(sender.isReady('a:7000')).toBe(false);
  });

  test('records ready without sending when no level is known', () => {
    const sent = [];
    const sender = createAirplayVolumeSender({ sendVolume: (...args) => sent.push(args), schedule: () => 0, cancel: () => {} });
    sender.markReady('a:7000', undefined);
    expect(sender.isReady('a:7000')).toBe(true);
    expect(sent).toEqual([]);
  });
});
