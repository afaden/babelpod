const {
  applyAirplayAnnouncement,
  settleAirplayHosts,
  buildUnifiedOutputs,
  isLinkLocalIpv6Address,
  isUnscopedLinkLocalIpv6Address,
} = require('../lib/devices');
const {
  airplayDevicesToRestart,
  createAirplaySessionSupervisor,
  ADDRESS_WAIT_MILLISECONDS,
} = require('../lib/airplaySessionRestart');

const LINK_LOCAL = 'fe80::6245:bdff:feb1:835f';
const IPV4 = '10.0.0.5';

const announcement = (addresses, { name = 'Kitchen', pair } = {}) => ({
  fullname: `${name}._airplay._tcp.local`,
  addresses,
  port: 7000,
  txt: { deviceid: `id-${name}`, ...(pair ? { gpn: pair } : {}) },
});

// A fake world: discovery, sessions that become ready on any usable address, and
// a manual clock. It wires the supervisor the way index.js does.
function createWorld({ sessionsBecomeReady = true } = {}) {
  const world = {
    devices: [],
    selected: [],
    active: new Set(),
    ready: new Set(),
    started: [],
    stopped: [],
    messages: [],
    deselected: [],
    outputEvents: [], // the selection as clients are sent it
    now: 0,
    timers: [],
  };
  const unifiedOutputs = () => buildUnifiedOutputs([], world.devices);
  const supervisor = createAirplaySessionSupervisor({
    getUnifiedOutputs: unifiedOutputs,
    getSelectedOutputIds: () => world.selected,
    getReceivers: () => world.devices,
    isDeviceReady: deviceKey => world.ready.has(deviceKey),
    startDevice: (output, device) => {
      const deviceKey = `${device.host}:${device.port}`;
      world.started.push(deviceKey);
      world.active.add(deviceKey);
      if (sessionsBecomeReady) world.ready.add(deviceKey);
    },
    stopDevice: deviceKey => {
      world.stopped.push(deviceKey);
      world.active.delete(deviceKey);
      world.ready.delete(deviceKey);
    },
    settleHosts: () => {
      const before = world.devices;
      const settled = settleAirplayHosts(before, [...world.active]);
      if (settled === before) return;
      world.devices = settled;
      supervisor.addressesChanged(before, settled);
    },
    deselect: output => {
      world.deselected.push(output.uiId);
      world.selected = world.selected.filter(id => id !== output.uiId);
      supervisor.selectionChanged(output.uiId);
    },
    keepMember: (outputId, member) => {
      world.selected = world.selected.map(id => id === outputId ? `air:${member.name}` : id);
      world.outputEvents.push([...world.selected]);
    },
    announce: message => world.messages.push(message),
    warn: () => {},
    schedule: (callback, delay) => {
      world.timers.push({ at: world.now + delay, callback, cancelled: false });
      return world.timers.at(-1);
    },
    cancel: timer => { if (timer) timer.cancelled = true; },
  });
  world.supervisor = supervisor;
  world.discover = (addresses, options) => {
    const before = world.devices;
    world.devices = applyAirplayAnnouncement(before, announcement(addresses, options), [...world.active]).devices;
    supervisor.addressesChanged(before, world.devices);
  };
  // The receiver says goodbye but, unlike index.js, nothing deselects its output:
  // the supervisor must not leave it selected in silence.
  world.vanish = name => { world.devices = world.devices.filter(device => device.name !== name); };
  // No selected output may end with no session and no word: it streams (or is
  // connecting), or the user was told and it was deselected, or it was dropped
  // (index.js tells the user to reselect it).
  world.silentOutputs = () => world.selected.filter(outputId => {
    const output = buildUnifiedOutputs([], world.devices).find(({ uiId }) => uiId === outputId);
    const hasSession = output && output.devices.some(({ host, port }) => world.active.has(`${host}:${port}`));
    return !hasSession && world.messages.length === 0;
  });
  world.select = outputId => {
    world.selected.push(outputId);
    supervisor.selectionChanged(outputId);
    supervisor.startOutput(unifiedOutputs().find(({ uiId }) => uiId === outputId));
  };
  world.advance = milliseconds => {
    const until = world.now + milliseconds;
    for (;;) {
      const due = world.timers.filter(timer => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.cancelled = true;
      world.now = due.at;
      due.callback();
    }
    world.now = until;
  };
  return world;
}

describe('address helpers', () => {
  test('link-local IPv6 is fe80::/10, scoped or not', () => {
    expect(isLinkLocalIpv6Address(LINK_LOCAL)).toBe(true);
    expect(isLinkLocalIpv6Address('FEBF::1')).toBe(true);
    expect(isLinkLocalIpv6Address(IPV4)).toBe(false);
    expect(isLinkLocalIpv6Address('169.254.1.2')).toBe(false);
    expect(isLinkLocalIpv6Address('fec0::1')).toBe(false);
    expect(isLinkLocalIpv6Address(undefined)).toBe(false);
  });

  test('only an unscoped link-local address is unconnectable', () => {
    expect(isUnscopedLinkLocalIpv6Address(LINK_LOCAL)).toBe(true);
    expect(isUnscopedLinkLocalIpv6Address('fe80::1%wlan0')).toBe(false);
    expect(isUnscopedLinkLocalIpv6Address('fe80::1%4')).toBe(false);
    expect(isUnscopedLinkLocalIpv6Address(IPV4)).toBe(false);
  });
});

describe('airplayDevicesToRestart', () => {
  const restartsFor = ({ before, ready = [], selected = ['air:Kitchen'], addresses }) => {
    const devicesBefore = before;
    const devicesAfter = applyAirplayAnnouncement(before, announcement(addresses), []).devices;
    return airplayDevicesToRestart({
      devicesBefore,
      devicesAfter,
      unifiedOutputs: buildUnifiedOutputs([], devicesAfter),
      selectedOutputIds: selected,
      isDeviceReady: key => ready.includes(key),
    });
  };
  const knownOnLinkLocal = () => applyAirplayAnnouncement([], announcement([LINK_LOCAL]), []).devices;

  test('picks a selected receiver whose address moved and whose session is not ready', () => {
    expect(restartsFor({ before: knownOnLinkLocal(), addresses: [IPV4] }))
      .toEqual([{ outputId: 'air:Kitchen', name: 'Kitchen', port: 7000, previousKey: `${LINK_LOCAL}:7000`, nextKey: `${IPV4}:7000` }]);
  });

  test('leaves a ready session, an unselected output, and a repeat announcement alone', () => {
    expect(restartsFor({ before: knownOnLinkLocal(), addresses: [IPV4], ready: [`${LINK_LOCAL}:7000`] })).toEqual([]);
    expect(restartsFor({ before: knownOnLinkLocal(), addresses: [IPV4], selected: [] })).toEqual([]);
    const onIpv4 = applyAirplayAnnouncement([], announcement([IPV4]), []).devices;
    expect(restartsFor({ before: onIpv4, addresses: [IPV4] })).toEqual([]);
    expect(restartsFor({ before: onIpv4, addresses: [IPV4, LINK_LOCAL] })).toEqual([]);
    expect(restartsFor({ before: [], addresses: [IPV4] })).toEqual([]);
  });
});

describe('session supervisor with a fake discovery (#59)', () => {
  test('a link-local-only first announcement, then IPv4: the session ends up ready on IPv4', () => {
    const world = createWorld();
    world.discover([LINK_LOCAL]);
    world.select('air:Kitchen');
    expect(world.started).toEqual([]); // nothing started on an address that cannot connect
    expect(world.selected).toEqual(['air:Kitchen']);

    world.discover([LINK_LOCAL, IPV4]);
    expect(world.started).toEqual([`${IPV4}:7000`]);
    expect(world.ready.has(`${IPV4}:7000`)).toBe(true);
    expect(world.selected).toEqual(['air:Kitchen']);
    expect(world.messages).toEqual([]);
    world.advance(60000);
    expect(world.messages).toEqual([]); // the wait for an address was cancelled
  });

  test('also when the link-local address is replaced rather than joined by the IPv4 one', () => {
    const world = createWorld();
    world.discover([LINK_LOCAL]);
    world.select('air:Kitchen');
    world.discover([IPV4]);
    expect(world.started).toEqual([`${IPV4}:7000`]);
  });

  test('a session still connecting on the old address is restarted on the better one', () => {
    const world = createWorld({ sessionsBecomeReady: false });
    world.discover(['10.0.0.1']);
    world.select('air:Kitchen');
    world.discover(['10.0.0.2']); // the old address is gone: held back while the session is active
    expect(world.stopped).toEqual(['10.0.0.1:7000']);
    expect(world.started).toEqual(['10.0.0.1:7000', '10.0.0.2:7000']);
  });

  test('a session that is ready keeps streaming when the receiver is announced elsewhere', () => {
    const world = createWorld();
    world.discover(['10.0.0.1']);
    world.select('air:Kitchen');
    world.discover(['10.0.0.9']);
    expect(world.stopped).toEqual([]);
    expect(world.started).toEqual(['10.0.0.1:7000']);
  });

  test('a scoped link-local address is connectable, so a session starts on it', () => {
    const world = createWorld();
    world.discover(['fe80::1%wlan0']);
    world.select('air:Kitchen');
    expect(world.started).toEqual(['fe80::1%wlan0:7000']);
    world.advance(60000);
    expect(world.messages).toEqual([]);
  });

  test('a receiver that only ever has a link-local address is reported and deselected after the wait', () => {
    const world = createWorld();
    world.discover([LINK_LOCAL]);
    world.select('air:Kitchen');
    world.advance(ADDRESS_WAIT_MILLISECONDS - 1);
    expect(world.messages).toEqual([]);
    world.advance(1);
    expect(world.messages).toEqual(['Kitchen has no reachable address yet. Check that it is on the same network, then select it again.']);
    expect(world.deselected).toEqual(['air:Kitchen']);
    expect(world.selected).toEqual([]);
    world.advance(60000);
    expect(world.messages).toHaveLength(1); // once
  });

  test('deselecting during the wait cancels the report', () => {
    const world = createWorld();
    world.discover([LINK_LOCAL]);
    world.select('air:Kitchen');
    world.selected = [];
    world.supervisor.selectionChanged('air:Kitchen');
    world.advance(60000);
    expect(world.messages).toEqual([]);
  });

  describe('stereo pair', () => {
    const setUpPair = () => {
      const world = createWorld();
      world.discover(['10.0.0.1'], { name: 'Left', pair: 'Pair' });
      world.discover([LINK_LOCAL], { name: 'Right', pair: 'Pair' });
      world.select('airpair:Pair');
      return world;
    };

    test('a member with no usable address waits while the other streams', () => {
      const world = setUpPair();
      expect(world.started).toEqual(['10.0.0.1:7000']);
    });

    test("restarting one member does not cut the member that is already ready", () => {
      const world = setUpPair();
      world.discover(['10.0.0.2'], { name: 'Right', pair: 'Pair' });
      expect(world.started).toEqual(['10.0.0.1:7000', '10.0.0.2:7000']);
      expect(world.stopped).not.toContain('10.0.0.1:7000');
      expect(world.ready.has('10.0.0.1:7000')).toBe(true);
    });

    test('a member with no reachable address is reported without deselecting the pair that is playing', () => {
      const world = setUpPair();
      world.advance(ADDRESS_WAIT_MILLISECONDS);
      expect(world.messages).toEqual(['Pair has no reachable address yet. Check that it is on the same network, then select it again.']);
      expect(world.deselected).toEqual([]);
      expect(world.selected).toEqual(['airpair:Pair']);
      expect(world.ready.has('10.0.0.1:7000')).toBe(true);
      // and the member still joins when its address arrives
      world.discover(['10.0.0.2'], { name: 'Right', pair: 'Pair' });
      expect(world.started).toEqual(['10.0.0.1:7000', '10.0.0.2:7000']);
      expect(world.stopped).not.toContain('10.0.0.1:7000');
    });

    test('a member that vanishes during a restart back-off is reported without cutting the member that is playing', () => {
      const world = setUpPair();
      world.discover(['10.0.0.2'], { name: 'Right', pair: 'Pair' }); // Right starts on its new address
      world.ready.delete('10.0.0.2:7000'); // ... but is not ready
      world.discover(['10.0.0.3'], { name: 'Right', pair: 'Pair' }); // queues a restart with back-off
      world.vanish('Right');
      world.advance(10000);
      // clients are sent the remaining member's own output, which exists in the list
      expect(world.messages).toEqual(['Right dropped out; Left is still playing.']);
      expect(world.outputEvents).toEqual([['air:Left']]);
      expect(world.selected).toEqual(['air:Left']);
      expect(buildUnifiedOutputs([], world.devices).map(({ uiId }) => uiId)).toContain('air:Left');
      expect(world.deselected).toEqual([]);
      expect(world.ready.has('10.0.0.1:7000')).toBe(true);
      expect(world.stopped).not.toContain('10.0.0.1:7000');
    });

    test('a pair with no streaming member is deselected when a member vanishes during a back-off', () => {
      const world = createWorld({ sessionsBecomeReady: false });
      world.discover(['10.0.0.1'], { name: 'Left', pair: 'Pair' });
      world.discover(['10.0.0.2'], { name: 'Right', pair: 'Pair' });
      world.select('airpair:Pair');
      world.discover(['10.0.0.3'], { name: 'Right', pair: 'Pair' }); // 1st restart, immediate
      world.discover(['10.0.0.4'], { name: 'Right', pair: 'Pair' }); // 2nd restart, 2 s back-off
      world.vanish('Right');
      world.advance(10000);
      expect(world.deselected).toEqual(['airpair:Pair']);
    });

    test('a ready member that moves is left alone while its partner is restarted', () => {
      const world = createWorld({ sessionsBecomeReady: false });
      world.discover(['10.0.0.1'], { name: 'Left', pair: 'Pair' });
      world.discover(['10.0.0.2'], { name: 'Right', pair: 'Pair' });
      world.select('airpair:Pair');
      world.ready.add('10.0.0.1:7000'); // Left is streaming, Right still connecting
      world.discover(['10.0.0.3'], { name: 'Left', pair: 'Pair' });
      world.discover(['10.0.0.4'], { name: 'Right', pair: 'Pair' });
      expect(world.stopped).toEqual(['10.0.0.2:7000']);
      expect(world.started).toEqual(['10.0.0.1:7000', '10.0.0.2:7000', '10.0.0.4:7000']);
    });
  });

  describe('a delayed restart', () => {
    // Announcement A queues a restart behind the back-off; announcement B arrives during it.
    const queueSecondRestart = () => {
      const world = createWorld({ sessionsBecomeReady: false });
      world.discover(['10.0.0.1']);
      world.select('air:Kitchen');
      world.discover(['10.0.0.2']); // restart 1, at once
      world.discover(['10.0.0.3']); // restart 2: A, behind a 2 s back-off
      expect(world.started).toHaveLength(2);
      return world;
    };

    test('starts on the address the receiver has when the timer fires, not the one it had when queued', () => {
      const world = queueSecondRestart();
      world.advance(1000);
      world.discover(['10.0.0.4']); // B, during the wait: held back, the old session is still active
      world.advance(1000);
      expect(world.started).toEqual(['10.0.0.1:7000', '10.0.0.2:7000', '10.0.0.4:7000']);
      expect(world.stopped).toContain('10.0.0.2:7000');
      expect(world.messages).toEqual([]);
      expect(world.silentOutputs()).toEqual([]);
    });

    test('never stops a session that is ready on the receiver\'s current address', () => {
      const world = queueSecondRestart();
      // During the wait the receiver is on another address, where a session is already streaming
      world.devices = world.devices.map(device => ({ ...device, host: '10.0.0.9' }));
      world.active.add('10.0.0.9:7000');
      world.ready.add('10.0.0.9:7000');
      world.advance(2000);
      expect(world.stopped).not.toContain('10.0.0.9:7000');
      expect(world.ready.has('10.0.0.9:7000')).toBe(true);
    });

    test('reports and deselects when the receiver vanished during the wait', () => {
      const world = queueSecondRestart();
      world.advance(1000);
      world.vanish('Kitchen');
      world.advance(1000);
      expect(world.started).toHaveLength(2);
      expect(world.messages).toHaveLength(1);
      expect(world.deselected).toEqual(['air:Kitchen']);
      expect(world.selected).toEqual([]);
    });

    test('does nothing if the output was deselected during the wait', () => {
      const world = queueSecondRestart();
      world.selected = [];
      world.supervisor.selectionChanged('air:Kitchen');
      world.advance(60000);
      expect(world.started).toHaveLength(2);
      expect(world.messages).toEqual([]);
    });
  });

  describe('no selected output ends with no session and no message', () => {
    // A deterministic sequence of announcements and waits, run for both kinds of session.
    const run = (seed, sessionsBecomeReady) => {
      let state = seed;
      const next = limit => { state = (state * 1103515245 + 12345) % 2147483648; return state % limit; };
      const world = createWorld({ sessionsBecomeReady });
      const addressSets = [[LINK_LOCAL], ['10.0.0.1'], ['10.0.0.2'], [LINK_LOCAL, '10.0.0.3'], ['fe80::1%wlan0'], ['10.0.0.4', '10.0.0.5']];
      world.discover(addressSets[next(addressSets.length)]);
      world.select('air:Kitchen');
      for (let step = 0; step < 12; step += 1) {
        if (next(3) === 0) world.advance([500, 2000, 5000, 11000][next(4)]);
        else world.discover(addressSets[next(addressSets.length)]);
      }
      world.advance(120000);
      return world;
    };

    test.each([...Array(40).keys()])('sequence %i', (seed) => {
      [true, false].forEach(sessionsBecomeReady => {
        const world = run(seed + 1, sessionsBecomeReady);
        expect(world.silentOutputs()).toEqual([]);
      });
    });

    test('a speaker that only ever has a link-local address is reported', () => {
      const world = createWorld();
      world.discover([LINK_LOCAL]);
      world.select('air:Kitchen');
      expect(world.silentOutputs()).toEqual(['air:Kitchen']); // before the wait is over
      world.advance(ADDRESS_WAIT_MILLISECONDS);
      expect(world.silentOutputs()).toEqual([]);
    });
  });

  describe('bounded restarts', () => {
    test('restarts at most three times per selection, with back-off, then reports and deselects', () => {
      const world = createWorld({ sessionsBecomeReady: false });
      world.discover(['10.0.0.1']);
      world.select('air:Kitchen');
      expect(world.started).toHaveLength(1);

      world.discover(['10.0.0.2']); // restart 1: at once
      expect(world.started).toHaveLength(2);

      world.discover(['10.0.0.3']); // restart 2: after 2 s
      expect(world.started).toHaveLength(2);
      world.advance(1999);
      expect(world.started).toHaveLength(2);
      world.advance(1);
      expect(world.started).toHaveLength(3);

      world.discover(['10.0.0.4']); // restart 3: after 5 s
      world.advance(4999);
      expect(world.started).toHaveLength(3);
      world.advance(1);
      expect(world.started).toHaveLength(4);
      expect(world.messages).toEqual([]);

      world.discover(['10.0.0.5']); // a fourth is refused
      expect(world.started).toHaveLength(4);
      expect(world.messages).toEqual(['Kitchen keeps changing address and could not be connected. Select it again to retry.']);
      expect(world.deselected).toEqual(['air:Kitchen']);
    });

    test('a new selection starts the count again', () => {
      const world = createWorld({ sessionsBecomeReady: false });
      world.discover(['10.0.0.1']);
      world.select('air:Kitchen');
      world.discover(['10.0.0.2']);
      world.selected = [];
      world.supervisor.selectionChanged('air:Kitchen');
      world.select('air:Kitchen');
      world.discover(['10.0.0.3']);
      expect(world.messages).toEqual([]);
      expect(world.started.at(-1)).toBe('10.0.0.3:7000');
    });

    test('announcements while a delayed restart waits do not queue more', () => {
      const world = createWorld({ sessionsBecomeReady: false });
      world.discover(['10.0.0.1']);
      world.select('air:Kitchen');
      world.discover(['10.0.0.2']);
      world.discover(['10.0.0.3']); // delayed
      world.discover(['10.0.0.3']);
      world.discover(['10.0.0.3', '10.0.0.4']);
      world.advance(60000);
      expect(world.started).toHaveLength(3);
      expect(world.messages).toEqual([]);
    });
  });

  describe('a session that dropped', () => {
    test('is left alone: an address change does not quietly reconnect it', () => {
      const world = createWorld({ sessionsBecomeReady: false });
      world.discover(['10.0.0.1']);
      world.select('air:Kitchen');
      // index.js tells the user to deselect and reselect, and marks it dropped
      world.supervisor.sessionDropped('air:Kitchen');
      world.active.delete('10.0.0.1:7000');
      world.discover(['10.0.0.2']);
      expect(world.started).toEqual(['10.0.0.1:7000']);
      expect(world.messages).toEqual([]);
    });

    test('reselecting it starts a session on the current address', () => {
      const world = createWorld();
      world.discover(['10.0.0.1']);
      world.select('air:Kitchen');
      world.supervisor.sessionDropped('air:Kitchen');
      world.active.delete('10.0.0.1:7000');
      world.ready.delete('10.0.0.1:7000');
      world.discover(['10.0.0.2']);
      world.selected = [];
      world.select('air:Kitchen');
      expect(world.started).toEqual(['10.0.0.1:7000', '10.0.0.2:7000']);
    });
  });
});
