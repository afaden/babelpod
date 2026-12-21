// Collapses a burst of values (e.g. a slider drag) into a single save of the
// latest one, `delayMs` after the last change. `flush` saves right away.
function createDebouncedSave(save, delayMs) {
  let pendingValue;
  let hasPendingValue = false;
  let timer = null;

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!hasPendingValue) return;
    const value = pendingValue;
    hasPendingValue = false;
    pendingValue = undefined;
    save(value);
  }

  function schedule(value) {
    pendingValue = value;
    hasPendingValue = true;
    clearTimeout(timer);
    timer = setTimeout(flush, delayMs);
  }

  return { schedule, flush };
}

module.exports = { createDebouncedSave };
