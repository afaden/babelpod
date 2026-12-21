/*
  AirPlay sessions on a receiver's wrong address (issue #59).

  An early mDNS announcement can carry only a link-local IPv6 address (fe80::),
  which cannot be connected to without the interface it belongs to. A session
  started on it fails, and the IPv4 address that arrives a moment later used to be
  ignored because the output was already selected. So:

  - No session is started on an unscoped link-local address. The output waits for
    a usable one, and if none arrives within ADDRESS_WAIT_MILLISECONDS the user is
    told and the output is deselected, as the failed connection did before. A
    scoped one (`fe80::1%wlan0`) names its interface and is connectable.
  - When a receiver's address moves, or a better one is waiting, a selected
    receiver whose session is not ready is started again on the new address. One
    that is ready keeps streaming; the new address applies when it stops. Members
    of a stereo pair are judged one by one, so a member that is already ready is
    never cut because its partner moved.
  - Restarts are bounded: at most MAXIMUM_RESTARTS per output per selection, with
    back-off between them, and then the user is told and the output is deselected.
  - A session that dropped, which the user is told to deselect and reselect, is
    left alone: an address change does not quietly reconnect it.
*/

const { outputForDevice, isUnscopedLinkLocalIpv6Address } = require('./devices');
const { unreachableSpeakerMessage, addressChurnMessage } = require('./airplayFailures');

const ADDRESS_WAIT_MILLISECONDS = 10000;
const MAXIMUM_RESTARTS = 3;
const RESTART_BACKOFF_MILLISECONDS = [0, 2000, 5000];

// The receivers to start again, given the list of receivers before and after an
// address change: `{ outputId, name, port, previousKey, nextKey }` per receiver
// (keys are `host:port`).
// A receiver counts when its address moved, or a better one is pending, and its
// session on the old address is not ready (never started, still connecting, or
// ended). Receivers are judged one by one, not per output: restarting a whole
// stereo pair would stop its ready member, cutting audio and losing the pair's
// sync, so only the member that needs it is started again.
function airplayDevicesToRestart({ devicesBefore, devicesAfter, unifiedOutputs, selectedOutputIds, isDeviceReady }) {
  const restarts = [];
  devicesAfter.forEach(device => {
    const before = devicesBefore.find(({ name, port }) => name === device.name && port === device.port);
    if (!before) return;
    const nextHost = before.host !== device.host ? device.host : device.pendingHost;
    if (!nextHost) return;
    const previousKey = `${before.host}:${before.port}`;
    const nextKey = `${nextHost}:${device.port}`;
    if (isDeviceReady(previousKey)) return;
    const output = outputForDevice(unifiedOutputs, nextKey) || outputForDevice(unifiedOutputs, previousKey);
    if (output && selectedOutputIds.includes(output.uiId)) {
      restarts.push({ outputId: output.uiId, name: device.name, port: device.port, previousKey, nextKey });
    }
  });
  return restarts;
}

// Runs the rules above. Everything it touches comes in as a dependency:
//   getReceivers()                the known AirPlay receivers ({ name, host, port, pendingHost })
//   startDevice(output, device)   begin a session to one receiver
//   stopDevice(deviceKey)         end its session (and take it off the active list)
//   settleHosts()                 apply pending addresses to receivers no longer active
//   deselect(output)              take the output out of the selection and tell clients
function createAirplaySessionSupervisor({
  getUnifiedOutputs,
  getSelectedOutputIds,
  getReceivers,
  isDeviceReady,
  startDevice,
  stopDevice,
  settleHosts,
  deselect,
  announce,
  warn,
  schedule = setTimeout,
  cancel = clearTimeout,
  addressWaitMilliseconds = ADDRESS_WAIT_MILLISECONDS,
  maximumRestarts = MAXIMUM_RESTARTS,
  restartBackoffMilliseconds = RESTART_BACKOFF_MILLISECONDS,
}) {
  const restartCounts = new Map();
  const droppedOutputIds = new Set();
  const addressTimers = new Map();
  const restartTimers = new Map();
  let restarting = false; // settling an address re-enters addressesChanged

  const findOutput = outputId => getUnifiedOutputs().find(({ uiId }) => uiId === outputId);
  const isSelected = outputId => getSelectedOutputIds().includes(outputId);
  const stillWaitingForAddress = output =>
    output.devices.some(({ host }) => isUnscopedLinkLocalIpv6Address(host));

  function clearTimer(timers, outputId) {
    cancel(timers.get(outputId));
    timers.delete(outputId);
  }

  function waitForAddress(outputId) {
    if (addressTimers.has(outputId)) return;
    addressTimers.set(outputId, schedule(() => {
      addressTimers.delete(outputId);
      const output = findOutput(outputId);
      if (!output || !isSelected(outputId) || !stillWaitingForAddress(output)) return;
      warn(`No reachable address for ${output.name} after ${addressWaitMilliseconds} ms`);
      announce(unreachableSpeakerMessage(output.name));
      // A stereo pair whose other member is streaming keeps playing: the user is
      // told, and the member starts when its address arrives (addressesChanged)
      const memberIsStreaming = output.devices.some(({ host, port }) =>
        !isUnscopedLinkLocalIpv6Address(host) && isDeviceReady(`${host}:${port}`));
      if (!memberIsStreaming) deselect(output);
    }, addressWaitMilliseconds));
  }

  // Starts one receiver, unless it only has an address that cannot be connected to.
  function startReachableDevice(output, device) {
    if (isUnscopedLinkLocalIpv6Address(device.host)) {
      warn(`Waiting for a usable address for ${output.name} (only ${device.host} known)`);
      waitForAddress(output.uiId);
      return;
    }
    startDevice(output, device);
  }

  // Stops the old sessions and starts each receiver on its address as it is now,
  // not as it was when the restart was queued: a delayed restart can find the
  // receiver on a newer address, or gone.
  function restartDevices(outputId, restarts) {
    restarting = true;
    try {
      restarts.forEach(({ previousKey, name, port }) => {
        stopDevice(previousKey);
        const receiver = getReceivers().find(candidate => candidate.name === name && candidate.port === port);
        const currentKey = receiver && `${receiver.host}:${port}`;
        if (receiver && currentKey !== previousKey && !isDeviceReady(currentKey)) stopDevice(currentKey);
      });
      settleHosts(); // stopping the old sessions lets a pending address apply
      const output = findOutput(outputId);
      if (!output) {
        if (isSelected(outputId)) reportGone(outputId);
        return;
      }
      let receiverGone = false;
      restarts.forEach(({ name, port }) => {
        const receiver = getReceivers().find(candidate => candidate.name === name && candidate.port === port);
        if (!receiver) {
          receiverGone = true;
          return;
        }
        const nextKey = `${receiver.host}:${port}`;
        const device = output.devices.find(({ host, port: devicePort }) => `${host}:${devicePort}` === nextKey);
        if (device && !isDeviceReady(nextKey)) startReachableDevice(output, device);
      });
      if (receiverGone) {
        reportGone(outputId);
        return;
      }
      if (!stillWaitingForAddress(output)) clearTimer(addressTimers, outputId);
    } finally {
      restarting = false;
    }
  }

  // The receiver disappeared while its restart waited: never leave the output
  // selected with no session and no word.
  function reportGone(outputId) {
    const output = findOutput(outputId) || { uiId: outputId, name: outputId.replace(/^air(pair)?:/, ''), devices: [] };
    warn(`${output.name} is no longer announced; deselecting it`);
    announce(unreachableSpeakerMessage(output.name));
    deselect(output);
  }

  function giveUp(outputId) {
    const output = findOutput(outputId);
    if (!output) return;
    warn(`Giving up on ${output.name} after ${maximumRestarts} restarts on new addresses`);
    announce(addressChurnMessage(output.name));
    deselect(output);
  }

  function requestRestart(outputId, restarts) {
    if (restartTimers.has(outputId)) return; // one is already waiting its turn
    const restartsSoFar = restartCounts.get(outputId) || 0;
    if (restartsSoFar >= maximumRestarts) {
      giveUp(outputId);
      return;
    }
    restartCounts.set(outputId, restartsSoFar + 1);
    const delay = restartBackoffMilliseconds[restartsSoFar] ?? restartBackoffMilliseconds.at(-1);
    if (delay === 0) {
      restartDevices(outputId, restarts);
      return;
    }
    restartTimers.set(outputId, schedule(() => {
      restartTimers.delete(outputId);
      if (!isSelected(outputId) || droppedOutputIds.has(outputId)) return;
      // Receivers that became ready in the meantime keep their session
      restartDevices(outputId, restarts.filter(({ previousKey }) => !isDeviceReady(previousKey)));
    }, delay));
  }

  return {
    // Start every receiver of a newly selected output.
    startOutput(output) {
      output.devices.forEach(device => {
        if (device.host && device.port) startReachableDevice(output, device);
      });
    },
    // Receivers were announced: `devicesBefore` and `devicesAfter` are the known
    // AirPlay receivers either side of it (or of a pending address settling).
    addressesChanged(devicesBefore, devicesAfter) {
      if (restarting) return;
      const restarts = airplayDevicesToRestart({
        devicesBefore,
        devicesAfter,
        unifiedOutputs: getUnifiedOutputs(),
        selectedOutputIds: getSelectedOutputIds().filter(outputId => !droppedOutputIds.has(outputId)),
        isDeviceReady,
      });
      [...new Set(restarts.map(({ outputId }) => outputId))].forEach(outputId =>
        requestRestart(outputId, restarts.filter(restart => restart.outputId === outputId)));
    },
    // The user was told this output disconnected and must be reselected: address
    // changes no longer restart it.
    sessionDropped(outputId) {
      droppedOutputIds.add(outputId);
      clearTimer(restartTimers, outputId);
    },
    // The output was selected or deselected: a new selection starts afresh.
    selectionChanged(outputId) {
      restartCounts.delete(outputId);
      droppedOutputIds.delete(outputId);
      clearTimer(addressTimers, outputId);
      clearTimer(restartTimers, outputId);
    },
  };
}

module.exports = {
  airplayDevicesToRestart,
  createAirplaySessionSupervisor,
  ADDRESS_WAIT_MILLISECONDS,
  MAXIMUM_RESTARTS,
  RESTART_BACKOFF_MILLISECONDS,
};
