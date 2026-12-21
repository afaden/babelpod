/*
  Turntable power helpers: silence detection for auto-off.
  Pure logic — no Matter or Socket.IO dependencies — so it can be unit tested.
*/

// Convert a linear RMS level (0.0-1.0) to dBFS. Silence (0) maps to -Infinity.
function dbfsFromRms(rms) {
  if (rms <= 0) return -Infinity;
  return 20 * Math.log10(rms);
}

/*
  Fires onTrigger once the input has stayed in the silence dead band for the
  configured duration. The dead band sits between two levels:

    level >= thresholdDb               music is playing        -> reset window
    noiseFloorDb <= level < threshold  turntable on, no music  -> accumulate
    level < noiseFloorDb               dead line               -> reset window

  The dead band is the "record left spinning in the runout groove" signature:
  surface noise from a powered turntable. A level below the noise floor means
  there is no source at all — the turntable is already off — and cutting the
  outlet would only be an annoyance (measured on PattyPi: turntable-off line
  noise is -62..-71 dBFS, runout surface noise smooths to -48..-50 dBFS, so
  the threshold must sit above that or the window resets forever).

  Levels are smoothed with a ~1s EMA before classification so momentary dips
  across either boundary don't reset an otherwise-accumulating window.

  After firing, the detector stays quiet until it is re-armed or reset() is
  called. onTrigger may be async: if it resolves to false or rejects (the power
  could not be cut), the detector starts a fresh window and tries again.
*/
class SilenceAutoOff {
  constructor({
    thresholdDb = -43,
    noiseFloorDb = -62,
    durationMs = 20 * 60 * 1000,
    smoothingAlpha = 0.15,
    maxGapMs = Infinity,
    onTrigger,
    now = Date.now
  } = {}) {
    this.thresholdDb = thresholdDb;
    this.maxGapMs = maxGapMs;
    this.lastReadingAt = null;
    this.noiseFloorDb = noiseFloorDb;
    this.durationMs = durationMs;
    this.smoothingAlpha = smoothingAlpha;
    this.onTrigger = onTrigger;
    this.now = now;
    this.armed = false;
    this.triggered = false;
    this.silentSince = null;
    this.smoothedRms = null;
  }

  configure({ thresholdDb, noiseFloorDb, durationMs }) {
    if (typeof thresholdDb === 'number' && Number.isFinite(thresholdDb)) this.thresholdDb = thresholdDb;
    if (typeof noiseFloorDb === 'number' && Number.isFinite(noiseFloorDb)) this.noiseFloorDb = noiseFloorDb;
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) this.durationMs = durationMs;
  }

  setArmed(armed) {
    if (this.armed === armed) return;
    this.armed = armed;
    this.silentSince = null;
    this.smoothedRms = null;
    if (armed) this.triggered = false;
  }

  // Clear a previous trigger and start a fresh silence window.
  reset() {
    this.triggered = false;
    this.silentSince = null;
    this.smoothedRms = null;
  }

  handleRms(rms) {
    if (!this.armed || this.triggered) return;

    // A gap between readings means the input stalled; that says nothing about
    // the turntable, so the window starts over instead of counting the gap.
    const now = this.now();
    if (this.lastReadingAt !== null && now - this.lastReadingAt > this.maxGapMs) {
      this.silentSince = null;
      this.smoothedRms = null;
    }
    this.lastReadingAt = now;

    this.smoothedRms = this.smoothedRms === null
      ? rms
      : this.smoothingAlpha * rms + (1 - this.smoothingAlpha) * this.smoothedRms;
    const db = dbfsFromRms(this.smoothedRms);

    // Music playing, or a dead line (turntable already off): either way this
    // is not a forgotten spinning record — reset the window.
    if (db >= this.thresholdDb || db < this.noiseFloorDb) {
      this.silentSince = null;
      return;
    }

    if (this.silentSince === null) {
      this.silentSince = now;
    } else if (now - this.silentSince >= this.durationMs) {
      this.triggered = true;
      this.silentSince = null;
      this.fire();
    }
  }

  async fire() {
    try {
      if (await this.onTrigger?.() === false) this.reset();
    } catch (_) {
      this.reset();
    }
  }
}

/*
  Idle limit: fires onTrigger once no signal at or above thresholdDb has been
  seen for the configured duration while active. Unlike SilenceAutoOff it does
  not care how quiet the input is, so it also catches a turntable that is
  powered but stopped — its line reads the same as an unpowered one, which the
  dead-band rule deliberately ignores.

  The timer starts when the detector becomes active (setActive(true): the plug
  is known to be on and reachable) and restarts whenever the smoothed level
  reaches the threshold. Going inactive (plug off or unreachable, feature
  disabled) discards the timer. onTrigger follows the same contract as
  SilenceAutoOff: resolving to false or rejecting starts a fresh window.
*/
class IdleAutoOff {
  constructor({
    thresholdDb = -43,
    durationMs = 30 * 60 * 1000,
    smoothingAlpha = 0.15,
    maxGapMs = Infinity,
    onTrigger,
    now = Date.now
  } = {}) {
    this.thresholdDb = thresholdDb;
    this.maxGapMs = maxGapMs;
    this.lastReadingAt = null;
    this.durationMs = durationMs;
    this.smoothingAlpha = smoothingAlpha;
    this.onTrigger = onTrigger;
    this.now = now;
    this.active = false;
    this.triggered = false;
    this.lastSignalAt = null;
    this.smoothedRms = null;
  }

  configure({ thresholdDb, durationMs }) {
    if (typeof thresholdDb === 'number' && Number.isFinite(thresholdDb)) this.thresholdDb = thresholdDb;
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) this.durationMs = durationMs;
  }

  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    this.smoothedRms = null;
    this.triggered = false;
    this.lastReadingAt = null;
    this.lastSignalAt = active ? this.now() : null;
  }

  reset() {
    this.triggered = false;
    this.lastSignalAt = this.now();
    this.smoothedRms = null;
  }

  handleRms(rms) {
    if (!this.active || this.triggered) return;

    // Time only counts while audio is arriving: after a gap between readings
    // (input stalled) the window starts over rather than counting the gap.
    const now = this.now();
    if (this.lastReadingAt !== null && now - this.lastReadingAt > this.maxGapMs) {
      this.lastSignalAt = now;
      this.smoothedRms = null;
    }
    this.lastReadingAt = now;

    this.smoothedRms = this.smoothedRms === null
      ? rms
      : this.smoothingAlpha * rms + (1 - this.smoothingAlpha) * this.smoothedRms;

    if (dbfsFromRms(this.smoothedRms) >= this.thresholdDb) {
      this.lastSignalAt = now;
    } else if (now - this.lastSignalAt >= this.durationMs) {
      this.triggered = true;
      this.fire();
    }
  }

  async fire() {
    try {
      if (await this.onTrigger?.() === false) this.reset();
    } catch (_) {
      this.reset();
    }
  }
}

const IDLE_MINUTES_RANGE = { min: 15, max: 240 };
const SILENCE_MINUTES_RANGE = { min: 1, max: 240 };
const SILENCE_THRESHOLD_DB_RANGE = { min: -90, max: -20 };
const NOISE_FLOOR_DB_RANGE = { min: -90, max: -30 };
// The dead band between the noise floor and the threshold must be at least
// this wide, or surface noise could not reliably land inside it.
const MINIMUM_DEAD_BAND_DB = 3;

function isFiniteNumberInRange(value, range) {
  return typeof value === 'number' && Number.isFinite(value) && value >= range.min && value <= range.max;
}

// Returns only the auto-off settings in `settings` that are valid (invalid ones
// are rejected, not clamped, so the previous value stays):
//   autoOffEnabled, autoOffIdleEnabled  real booleans
//   autoOffIdleMinutes                  whole minutes 15-240
//   autoOffSilenceMinutes               whole minutes 1-240
//   autoOffSilenceThresholdDb           -90..-20 dBFS (at or above music level
//                                       it would stop music counting as signal)
//   autoOffNoiseFloorDb                 -90..-30 dBFS
// and the pair rule: the noise floor must sit at least MINIMUM_DEAD_BAND_DB
// below the threshold, otherwise the dead band is too narrow to be reliable
// (and with the floor at or above the threshold there is none, so silence
// auto-off never fires). The pair is checked after both fields in `settings` apply, on
// top of `current` for whichever one `settings` leaves out. If the pair breaks
// the rule, both fields are dropped from the result.
function validAutoOffSettings(settings = {}, current = {}) {
  const valid = {};
  for (const key of ['autoOffEnabled', 'autoOffIdleEnabled']) {
    if (typeof settings[key] === 'boolean') valid[key] = settings[key];
  }
  const minutes = settings.autoOffIdleMinutes;
  if (Number.isInteger(minutes) && minutes >= IDLE_MINUTES_RANGE.min && minutes <= IDLE_MINUTES_RANGE.max) {
    valid.autoOffIdleMinutes = minutes;
  }
  const silenceMinutes = settings.autoOffSilenceMinutes;
  if (Number.isInteger(silenceMinutes) && silenceMinutes >= SILENCE_MINUTES_RANGE.min &&
      silenceMinutes <= SILENCE_MINUTES_RANGE.max) {
    valid.autoOffSilenceMinutes = silenceMinutes;
  }
  if (isFiniteNumberInRange(settings.autoOffSilenceThresholdDb, SILENCE_THRESHOLD_DB_RANGE)) {
    valid.autoOffSilenceThresholdDb = settings.autoOffSilenceThresholdDb;
  }
  if (isFiniteNumberInRange(settings.autoOffNoiseFloorDb, NOISE_FLOOR_DB_RANGE)) {
    valid.autoOffNoiseFloorDb = settings.autoOffNoiseFloorDb;
  }
  const thresholdDb = valid.autoOffSilenceThresholdDb ?? current.autoOffSilenceThresholdDb;
  const noiseFloorDb = valid.autoOffNoiseFloorDb ?? current.autoOffNoiseFloorDb;
  const pairChanged = 'autoOffSilenceThresholdDb' in valid || 'autoOffNoiseFloorDb' in valid;
  if (pairChanged && noiseFloorDb > thresholdDb - MINIMUM_DEAD_BAND_DB) {
    delete valid.autoOffSilenceThresholdDb;
    delete valid.autoOffNoiseFloorDb;
  }
  return valid;
}

// The idle limit runs only while the dead-band rule is armed (plug on, real
// input, auto-off enabled) and the plug is reachable.
function idleLimitShouldBeActive({ armed, idleEnabled, plugReachable }) {
  return Boolean(armed && idleEnabled && plugReachable);
}

// Builds the idle limit's onTrigger. Resolves to whether the plug really went
// off; false makes the detector try again after another full window.
function createIdleAutoOffTrigger({ getMinutes, applyPower, isPlugOn, announce, log }) {
  return async () => {
    const minutes = getMinutes();
    log.info(`[auto-off] no signal above threshold for ${minutes} min — powering turntable off`);
    const commandSucceeded = await applyPower(false);
    if (!commandSucceeded || isPlugOn()) {
      log.warn('[auto-off] turntable is still on — will try again');
      return false;
    }
    announce(`Turntable powered off after ${minutes} min idle`);
    return true;
  };
}

module.exports = {
  dbfsFromRms, SilenceAutoOff, IdleAutoOff, validAutoOffSettings,
  idleLimitShouldBeActive, createIdleAutoOffTrigger, MINIMUM_DEAD_BAND_DB
};
