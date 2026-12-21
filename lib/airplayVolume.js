/*
  Volume for AirPlay sessions that are still connecting.

  node_airtunes2 silently drops `setVolume` unless the receiver's RTSP session is
  playing: nothing is queued and nothing is reported. A volume change that arrives
  while a session connects (issue #58) would otherwise never reach the receiver,
  which keeps the level the session was added with.

  So a volume is only sent to a receiver that has reported `ready`. When it does,
  the current level is sent. Even then the session can still be finishing its own
  volume and progress requests (RAOP reports `ready` before it is playing), so a
  send is repeated until node_airtunes2 acknowledges it through the callback it
  only runs for a request it accepted. The latest level wins.
*/

const RETRY_MILLISECONDS = 200;
const MAXIMUM_ATTEMPTS = 25;

// The fork starts a session at `options.volume || 50`, so a stored volume of 0
// would start it at 50 until the real level lands. Start at 1 (about -30 dB, the
// quietest the protocol's linear scale allows apart from mute) so a speaker never
// starts louder than its stored volume; the ready handler then sets the real 0.
const MINIMUM_STARTING_VOLUME = 1;
function startingAirplayVolume(storedVolume) {
  return Math.max(MINIMUM_STARTING_VOLUME, storedVolume);
}

// Stops a session and forgets it even when stopping throws, so no volume retry
// or "ready" state is left behind for a session that is gone.
function stopAirplayDevice({ stop, forget }, deviceKey) {
  try {
    stop(deviceKey);
  } finally {
    forget(deviceKey);
  }
}

// `sendVolume(deviceKey, value, acknowledge)` passes the level to node_airtunes2.
// `onGiveUp(deviceKey, value)` is called when it never acknowledges, so the level
// is not lost silently.
function createAirplayVolumeSender({
  sendVolume,
  schedule = setTimeout,
  cancel = clearTimeout,
  retryMilliseconds = RETRY_MILLISECONDS,
  maximumAttempts = MAXIMUM_ATTEMPTS,
  onGiveUp = () => {},
}) {
  const readyDeviceKeys = new Set();
  const latestValues = new Map();
  const retryTimers = new Map();

  function stopRetrying(deviceKey) {
    cancel(retryTimers.get(deviceKey));
    retryTimers.delete(deviceKey);
  }

  function attempt(deviceKey, attemptNumber) {
    stopRetrying(deviceKey);
    let acknowledged = false;
    try {
      sendVolume(deviceKey, latestValues.get(deviceKey), () => { acknowledged = true; });
    } catch (error) {
      forget(deviceKey);
      throw error;
    }
    retryTimers.set(deviceKey, schedule(() => {
      retryTimers.delete(deviceKey);
      if (acknowledged || !readyDeviceKeys.has(deviceKey)) return;
      if (attemptNumber < maximumAttempts) {
        attempt(deviceKey, attemptNumber + 1);
      } else {
        onGiveUp(deviceKey, latestValues.get(deviceKey));
      }
    }, retryMilliseconds));
  }

  function forget(deviceKey) {
    readyDeviceKeys.delete(deviceKey);
    latestValues.delete(deviceKey);
    stopRetrying(deviceKey);
  }

  return {
    // The level wanted now. Sent at once to a ready receiver; otherwise it waits
    // for markReady, which is given the level then wanted.
    apply(deviceKey, value) {
      latestValues.set(deviceKey, value);
      if (readyDeviceKeys.has(deviceKey)) attempt(deviceKey, 1);
    },
    // The receiver reported `ready`: send it the level wanted now (none if the
    // output is unknown, which only records that it is ready).
    markReady(deviceKey, value) {
      readyDeviceKeys.add(deviceKey);
      if (value === undefined) return;
      latestValues.set(deviceKey, value);
      attempt(deviceKey, 1);
    },
    // Whether the receiver has reported `ready` since its session started. The one
    // record of which sessions are streaming, also used to decide restarts.
    isReady: deviceKey => readyDeviceKeys.has(deviceKey),
    // The session ended or was dropped.
    forget,
  };
}

module.exports = { createAirplayVolumeSender, startingAirplayVolume, stopAirplayDevice, MINIMUM_STARTING_VOLUME, RETRY_MILLISECONDS, MAXIMUM_ATTEMPTS };
