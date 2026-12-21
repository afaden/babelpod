/*
  AirPlay receivers that refuse us.

  node_airtunes2 reports a receiver that will not accept the session as a
  per-device status: `need_password`, `pair_failed`, `auth_required` (401, 403
  or 470) and `refused` (any other refusal, with the response code). A speaker
  like that can never stream, so it is deselected with a message that says what
  to change, and remembered as failed so autoconnect does not select it again
  (and fail again) on every record until the user picks it or its TXT record
  changes. `auth_required` and `refused` arrive only with a node_airtunes2
  release that has them.
*/

const { outputForDevice } = require('./devices');

const AIRPLAY_FAILURE_STATUSES = ['need_password', 'pair_failed', 'auth_required', 'refused'];
const MAXIMUM_SPEAKER_NAME_LENGTH = 64;

// A speaker's name comes off the network. Strip control characters (they could
// forge log lines) and cap the length before it is logged or shown.
function sanitizeSpeakerName(name) {
  return String(name ?? '')
    .replace(/[\p{Cc}\u2028\u2029]/gu, '')
    .trim()
    .slice(0, MAXIMUM_SPEAKER_NAME_LENGTH);
}

const HOME_APP_ACCESS_SETTING = "In the Home app, set Speakers & TV Access to 'Everyone' or 'Anyone on the Same Network'";

// What to tell the user when a receiver refuses us. `acl=1` in the TXT record
// means "Only People Sharing This Home", which the server can never join, so it
// is the one cause known for certain. Without it, only `need_password` and
// `auth_required` say a code or password is the issue; `pair_failed` does not.
function airplayFailureMessage(outputName, status, txt, detail) {
  const speakerName = sanitizeSpeakerName(String(outputName ?? '').replace(/ - AirPlay( Stereo)?$/, ''));
  if (status === 'refused') return `${speakerName} refused the connection (code ${detail}).`;
  if ((txt || []).includes('acl=1')) {
    return `${speakerName} is set to 'Only People Sharing This Home', which AirSpin can't join. ${HOME_APP_ACCESS_SETTING}.`;
  }
  if (status === 'pair_failed') {
    return `${speakerName} didn't accept AirSpin's pairing. Check Speakers & TV Access in the Home app.`;
  }
  return `${speakerName} needs a code or password to accept AirPlay from AirSpin. ${HOME_APP_ACCESS_SETTING}, or remove the password.`;
}

// The TXT records of every receiver in an output, as one comparable string.
function txtSignature(output) {
  return JSON.stringify(output.devices.map(({ txt }) => [...(txt || [])].sort()));
}

// Remembers outputs that refused us, until the user selects them again or their
// TXT record changes (a different setting on the speaker).
function createFailedOutputs() {
  const signatures = new Map();
  return {
    mark(output) {
      signatures.set(output.uiId, txtSignature(output));
    },
    clear(uiId) {
      signatures.delete(uiId);
    },
    isFailed(output) {
      if (!signatures.has(output.uiId)) return false;
      if (signatures.get(output.uiId) === txtSignature(output)) return true;
      signatures.delete(output.uiId);
      return false;
    },
  };
}

// Splits the configured default outputs for autoconnect: `available` exist now,
// `usable` are those that have not refused us since the user last chose them.
function selectDefaultOutputs(defaultOutputIds, unifiedOutputs, failedOutputs) {
  const available = defaultOutputIds.filter(outputId => unifiedOutputs.some(output => output.uiId === outputId));
  const usable = available.filter(outputId =>
    !failedOutputs.isFailed(unifiedOutputs.find(output => output.uiId === outputId)));
  return { available, usable };
}

// Builds the handler for the AirTunes `device` event. `deselect(output)` takes
// the output out of the selection (stopping its receivers) and tells clients;
// it must drop the receivers from the active list before returning, which is
// what makes a stereo pair's second report, and the later `stopped`, no-ops.
function createAirplayFailureHandler({ getUnifiedOutputs, isDeviceActive, deselect, announce, warn, failedOutputs }) {
  return function handleDeviceStatus(deviceKey, status, detail) {
    if (!AIRPLAY_FAILURE_STATUSES.includes(status)) return false;
    if (!isDeviceActive(deviceKey)) return true;
    const output = outputForDevice(getUnifiedOutputs(), deviceKey);
    const outputName = output ? output.name : deviceKey;
    const device = output?.devices.find(({ host, port }) => `${host}:${port}` === deviceKey);
    warn(`AirPlay receiver refused (${status}${detail ? ` ${detail}` : ''}): ${sanitizeSpeakerName(outputName)} (${deviceKey})`);
    announce(airplayFailureMessage(outputName, status, device?.txt, detail));
    if (output) {
      failedOutputs.mark(output);
      deselect(output);
    }
    return true;
  };
}

module.exports = {
  AIRPLAY_FAILURE_STATUSES,
  sanitizeSpeakerName,
  airplayFailureMessage,
  createFailedOutputs,
  selectDefaultOutputs,
  createAirplayFailureHandler,
};
