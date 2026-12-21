const net = require('net');

const DEFAULT_PORTS = { 'http:': '80', 'https:': '443' };

// Splits a Host header value or URL host into lowercase hostname and port.
// IPv6 literals arrive in brackets ("[::1]:3000") and leave without them.
function splitHostAndPort(hostValue) {
  const value = String(hostValue).trim().toLowerCase();
  const bracketed = value.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    return { hostname: bracketed[1], port: bracketed[2] || '' };
  }
  const separatorIndex = value.lastIndexOf(':');
  if (separatorIndex !== -1 && value.indexOf(':') === separatorIndex) {
    return { hostname: value.slice(0, separatorIndex), port: value.slice(separatorIndex + 1) };
  }
  return { hostname: value, port: '' };
}

function withoutLocalSuffix(name) {
  return name.toLowerCase().replace(/\.local\.?$/, '');
}

// A DNS-rebinding attacker's Host is a domain they control, which is never
// under the mDNS-only ".local" suffix, so any ".local" name is safe to accept.
function isAllowedHostname(requestHostname, boxHostname, allowedHostsValue) {
  // A malformed value must never make every request throw.
  const allowedHosts = Array.isArray(allowedHostsValue) ? allowedHostsValue : [];
  if (net.isIP(requestHostname)) return true;
  if (requestHostname === 'localhost') return true;
  if (/\.local\.?$/.test(requestHostname)) return true;
  if (boxHostname && withoutLocalSuffix(requestHostname) === withoutLocalSuffix(boxHostname)) return true;
  return allowedHosts.some((allowedHost) => String(allowedHost).toLowerCase() === requestHostname);
}

// Decides whether a request may reach the server.
//  - Host must be an IP literal, localhost, any ".local" name, this box's own
//    bare name, or listed in allowedHosts. Defeats DNS rebinding.
//  - Origin, when present, must be http(s) on the same host and port as Host.
//    Defeats cross-site WebSocket hijacking. A missing Origin is allowed
//    because native apps don't send one.
//  - While setupModeActive() returns true the Host check is skipped. The
//    provisioning captive portal answers every name (captive.apple.com and
//    so on), so no Host can be vetted. Not implemented yet; see
//    docs/firmware-image.md. The Origin check still applies.
// Returns { allowed: true } or { allowed: false, reason }.
function checkRequestOrigin({ hostHeader, originHeader, hostname, allowedHosts = [], setupModeActive = () => false }) {
  if (!hostHeader) {
    return { allowed: false, category: 'host-missing', reason: 'missing Host header' };
  }
  const requestHost = splitHostAndPort(hostHeader);
  if (!setupModeActive() && !isAllowedHostname(requestHost.hostname, hostname, allowedHosts)) {
    return { allowed: false, category: 'host-not-allowed', reason: `Host "${hostHeader}" is not allowed` };
  }

  if (originHeader === undefined) {
    return { allowed: true };
  }

  if (originHeader === 'null') {
    return { allowed: false, category: 'origin-null', reason: 'Origin "null" is not allowed' };
  }
  let originUrl;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return { allowed: false, category: 'origin-malformed', reason: `Origin "${originHeader}" is not a valid origin` };
  }
  const defaultPort = DEFAULT_PORTS[originUrl.protocol];
  if (!defaultPort) {
    return { allowed: false, category: 'origin-not-http', reason: `Origin "${originHeader}" is not http or https` };
  }
  const originHost = splitHostAndPort(originUrl.host);
  const originPort = originHost.port || defaultPort;
  const requestPort = requestHost.port || defaultPort;
  if (originHost.hostname !== requestHost.hostname || originPort !== requestPort) {
    return { allowed: false, category: 'origin-mismatch', reason: `Origin "${originHeader}" does not match Host "${hostHeader}"` };
  }
  return { allowed: true };
}

// Wraps a logging function so each category is logged at most once per
// interval, keeping a hostile page from flooding the journal. The limiter is
// keyed on the category, never on attacker-supplied text, and remembers at
// most maxCategories keys (oldest dropped first) so its memory stays bounded.
// The detail of the first denial in each interval is what gets written.
function createRateLimitedLogger(writeLine, intervalMilliseconds = 60000, now = Date.now, maxCategories = 50) {
  const lastLoggedAt = new Map();
  return (category, detail = category) => {
    const currentTime = now();
    const previous = lastLoggedAt.get(category);
    if (previous !== undefined && currentTime - previous < intervalMilliseconds) return;
    lastLoggedAt.delete(category);
    lastLoggedAt.set(category, currentTime);
    if (lastLoggedAt.size > maxCategories) lastLoggedAt.delete(lastLoggedAt.keys().next().value);
    writeLine(detail);
  };
}

const MAXIMUM_ALLOWED_HOSTS = 32;
const MAXIMUM_HOST_LENGTH = 253;
const HOST_CHARACTERS = /^[a-z0-9._:[\]-]+$/;

// Validates an allowedHosts value (from the config file or setConfig). It must
// be an array of at most 32 strings, otherwise the whole value is rejected
// (null). Entries are trimmed and lowercased; a port is stripped, since the
// Host check compares names only ("music.home:3000" becomes "music.home");
// blanks are dropped. An entry over 253 characters, or with anything but letters,
// digits, "-", "_", ".", ":" and "[]" (IPv6 literals), rejects the whole value.
function normalizeAllowedHosts(value) {
  if (!Array.isArray(value) || value.length > MAXIMUM_ALLOWED_HOSTS ||
      !value.every((entry) => typeof entry === 'string')) return null;
  const entries = value.map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const allValid = entries.every((entry) => entry.length <= MAXIMUM_HOST_LENGTH && HOST_CHARACTERS.test(entry));
  if (!allValid) return null;
  return entries
    .map((entry) => splitHostAndPort(entry).hostname)
    .filter(Boolean);
}

// Reads allowedHosts from the config file, leniently: an older version kept
// whatever was stored, so a list is never thrown away for one bad entry. Each
// entry that is not a valid host (non-string, too long, odd characters) is
// dropped with its own warning and the rest are kept. Only a value that is not
// an array falls back to [], with one warning. The 32-entry cap is not applied
// on load.
function allowedHostsFromConfigFile(value, warn) {
  if (!Array.isArray(value)) {
    warn('Ignoring invalid allowedHosts in config file (must be an array of host names), using []');
    return [];
  }
  return value.flatMap((entry) => {
    const hostnames = normalizeAllowedHosts([entry]);
    if (hostnames === null) warn(`Ignoring invalid allowedHosts entry in config file (${JSON.stringify(entry)}); keeping the other entries`);
    return hostnames ?? [];
  });
}

const DENIED_HOST_MESSAGE = 'Forbidden: this AirSpin answers on its IP address, localhost, *.local names, or names in allowedHosts';

module.exports = { DENIED_HOST_MESSAGE, checkRequestOrigin, allowedHostsFromConfigFile, createRateLimitedLogger, normalizeAllowedHosts, splitHostAndPort };
