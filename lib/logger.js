// Leveled logging: debug | info | warn | error (default: info). `debug` is for
// whole objects and chatty per-event lines; it is only printed with LOG_LEVEL=debug.
const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };

function createLogger(levelName, sinks = console) {
  const currentLogLevel = LOG_LEVELS[(levelName || 'info').toLowerCase()] ?? LOG_LEVELS.info;
  const writeAt = (level, write) => (...args) => { if (currentLogLevel <= LOG_LEVELS[level]) write(...args); };
  return {
    debug: writeAt('debug', (...args) => sinks.log(...args)),
    info: writeAt('info', (...args) => sinks.log(...args)),
    warn: writeAt('warn', (...args) => sinks.warn(...args)),
    error: writeAt('error', (...args) => sinks.error(...args)),
  };
}

// Config and request objects are logged whole at debug level, so anything that
// could be a secret is replaced first: Matter pairing codes, passcodes,
// discriminators and QR payloads, plus passwords, tokens, secrets and API keys.
const SECRET_FIELD_PATTERN = /pairing|passcode|discriminator|qr|password|token|secret|api_?key/i;

function redactSecrets(value, ancestors = new Set()) {
  if (typeof value === 'function') return '[Function]';
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';
  const prototype = Object.getPrototypeOf(value);
  const isPlain = Array.isArray(value) || prototype === Object.prototype || prototype === null;
  if (!isPlain) return `[${value.constructor?.name ?? 'Object'}]`; // Error, Buffer, Date, ...
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(entry => redactSecrets(entry, ancestors));
    return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
      [key, SECRET_FIELD_PATTERN.test(key) && entry ? '[redacted]' : redactSecrets(entry, ancestors)]));
  } finally {
    ancestors.delete(value);
  }
}

// A code shorter than this could blank unrelated numbers in a message.
const MINIMUM_REDACTED_DIGITS = 6;

// An error message that quotes a code must not leak it, however it is grouped
// ("3497-011-2332", "3497 011 2332", "34970112332"): runs of digits, dashes and
// spaces are compared by their digits alone.
function redactText(message, secrets) {
  const secretDigits = secrets.filter(Boolean).map(secret => String(secret).replace(/\D/g, ''))
    .filter(digits => digits.length >= MINIMUM_REDACTED_DIGITS);
  return String(message).replace(/\d(?:[\d\s-]*\d)?/g, run => {
    const digits = run.replace(/\D/g, '');
    return secretDigits.some(secret => digits.includes(secret)) ? '[redacted]' : run;
  });
}

// What index.js calls to log a whole config or request object.
function logRedacted(log, label, value) {
  log.debug(label, redactSecrets(value));
}

module.exports = { createLogger, LOG_LEVELS, redactSecrets, redactText, logRedacted };
