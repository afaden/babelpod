/*
  The pairing window (docs/auth-design.md § 3): while it is open, and authMode
  is 'required', POST /api/pair hands out one client token. Opening it again
  while open restarts the full duration; the first successful pairing closes it.
  The state is a closing time checked against the clock, so there is no timer
  to keep the process alive or to cancel.
*/

const PAIRING_WINDOW_DURATION_MS = 2 * 60 * 1000;

function createPairingWindow({ now = Date.now, durationMilliseconds = PAIRING_WINDOW_DURATION_MS } = {}) {
  let closesAt = null;

  function open() {
    closesAt = now() + durationMilliseconds;
  }

  function close() {
    closesAt = null;
  }

  function isOpen() {
    return closesAt !== null && now() < closesAt;
  }

  return { open, close, isOpen };
}

module.exports = { createPairingWindow, PAIRING_WINDOW_DURATION_MS };
