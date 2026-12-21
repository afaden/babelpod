const { allowedHostsFromConfigFile, checkRequestOrigin, createRateLimitedLogger, normalizeAllowedHosts } = require('../lib/requestOrigin');

const boxHostname = 'airspin-1a2b';
function check(hostHeader, originHeader, extra = {}) {
  return checkRequestOrigin({ hostHeader, originHeader, hostname: boxHostname, allowedHosts: [], ...extra });
}

describe('checkRequestOrigin Host', () => {
  test.each([
    ['192.168.1.20'], ['192.168.1.20:3000'], ['[::1]'], ['[::1]:3000'], ['[fe80::1]:3000'],
    ['localhost'], ['localhost:3000'], ['LOCALHOST:3000'],
    ['airspin-1a2b'], ['airspin-1a2b.local'], ['airspin-1a2b.local:3000'], ['AirSpin-1A2B.LOCAL:3000'],
    ['other-box.local'], ['living-room.local:3000'], ['Other-Box.LOCAL'], ['other-box.local.']
  ])('allows %s', (hostHeader) => {
    expect(check(hostHeader, undefined).allowed).toBe(true);
  });

  test('allows a box hostname that already includes .local', () => {
    expect(check('airspin-1a2b.local', undefined, { hostname: 'airspin-1a2b.local' }).allowed).toBe(true);
    expect(check('airspin-1a2b', undefined, { hostname: 'airspin-1a2b.local' }).allowed).toBe(true);
  });

  test('allows hosts listed in allowedHosts, case-insensitively', () => {
    expect(check('music.example.home:3000', undefined, { allowedHosts: ['Music.Example.Home'] }).allowed).toBe(true);
  });

  test.each([['evil.example'], ['evil.example:3000'], ['airspin-1a2b.evil.example'], ['local.evil.example'], ['evil.local.example'], ['notlocal']])(
    'denies rebinding host %s', (hostHeader) => {
      const decision = check(hostHeader, undefined);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toMatch(/Host/);
    });

  test('allows any Host while setup mode is active, but still checks Origin', () => {
    const setupModeActive = () => true;
    expect(check('captive.apple.com', undefined, { setupModeActive }).allowed).toBe(true);
    expect(check('evil.example:3000', 'http://evil.example:3000', { setupModeActive }).allowed).toBe(true);
    expect(check('captive.apple.com', 'http://evil.example', { setupModeActive }).allowed).toBe(false);
    expect(check('captive.apple.com', undefined, { setupModeActive: () => false }).allowed).toBe(false);
  });

  test('denies a missing Host header', () => {
    expect(check(undefined, undefined).allowed).toBe(false);
  });
});

describe('checkRequestOrigin Origin', () => {
  test('allows a missing Origin', () => {
    expect(check('airspin-1a2b.local:3000', undefined).allowed).toBe(true);
  });

  test('allows an Origin matching Host', () => {
    expect(check('airspin-1a2b.local:3000', 'http://airspin-1a2b.local:3000').allowed).toBe(true);
    expect(check('192.168.1.20:3000', 'http://192.168.1.20:3000').allowed).toBe(true);
    expect(check('[::1]:3000', 'http://[::1]:3000').allowed).toBe(true);
    expect(check('airspin-1a2b.local', 'https://airspin-1a2b.local').allowed).toBe(true);
    expect(check('airspin-1a2b.local', 'http://airspin-1a2b.local:80').allowed).toBe(true);
    expect(check('AirSpin-1A2B.local:3000', 'http://airspin-1a2b.LOCAL:3000').allowed).toBe(true);
  });

  test('denies an Origin on another site', () => {
    expect(check('airspin-1a2b.local:3000', 'http://evil.example').allowed).toBe(false);
    expect(check('airspin-1a2b.local:3000', 'http://evil.example:3000').allowed).toBe(false);
  });

  test('denies an Origin with a different port', () => {
    expect(check('airspin-1a2b.local:3000', 'http://airspin-1a2b.local:4000').allowed).toBe(false);
    expect(check('airspin-1a2b.local:3000', 'http://airspin-1a2b.local').allowed).toBe(false);
  });

  test('denies the null Origin', () => {
    expect(check('airspin-1a2b.local:3000', 'null').allowed).toBe(false);
  });

  test('denies empty, malformed and non-http Origins', () => {
    expect(check('airspin-1a2b.local:3000', '').allowed).toBe(false);
    expect(check('airspin-1a2b.local:3000', 'not a url').allowed).toBe(false);
    expect(check('airspin-1a2b.local:3000', 'file://airspin-1a2b.local:3000').allowed).toBe(false);
  });
});

describe('createRateLimitedLogger', () => {
  test('logs each reason at most once per interval', () => {
    const lines = [];
    let currentTime = 0;
    const logReason = createRateLimitedLogger((line) => lines.push(line), 60000, () => currentTime);
    logReason('a'); logReason('a'); logReason('b');
    expect(lines).toEqual(['a', 'b']);
    currentTime = 61000;
    logReason('a');
    expect(lines).toEqual(['a', 'b', 'a']);
  });

  test('many distinct bad Hosts log once per category per interval', () => {
    const lines = [];
    let currentTime = 0;
    const logDenial = createRateLimitedLogger((line) => lines.push(line), 60000, () => currentTime);
    for (let index = 0; index < 1000; index++) {
      const decision = check(`sub${index}.evil.example`, undefined);
      logDenial(decision.category, decision.reason);
      const mismatch = check('box.local', `http://x${index}.evil.example`);
      logDenial(mismatch.category, mismatch.reason);
    }
    expect(lines).toHaveLength(2);
    currentTime = 61000;
    logDenial('host-not-allowed', 'again');
    expect(lines).toHaveLength(3);
  });

  test('remembers a bounded number of categories', () => {
    const lines = [];
    const logDenial = createRateLimitedLogger((line) => lines.push(line), 60000, () => 0, 3);
    for (let index = 0; index < 10; index++) logDenial(`category-${index}`);
    expect(lines).toHaveLength(10);
    logDenial('category-9');
    expect(lines).toHaveLength(10);
    logDenial('category-0'); // evicted, so logged again
    expect(lines).toHaveLength(11);
  });
});

describe('checkRequestOrigin categories', () => {
  test.each([
    [undefined, undefined, 'host-missing'],
    ['evil.example', undefined, 'host-not-allowed'],
    ['box.local', 'null', 'origin-null'],
    ['box.local', 'not a url', 'origin-malformed'],
    ['box.local', 'file://box.local', 'origin-not-http'],
    ['box.local', 'http://other.example', 'origin-mismatch']
  ])('Host %s Origin %s is %s', (hostHeader, originHeader, category) => {
    expect(check(hostHeader, originHeader).category).toBe(category);
  });

  test('a malformed allowedHosts value does not throw', () => {
    expect(check('evil.example', undefined, { allowedHosts: 'music.home' }).allowed).toBe(false);
    expect(check('evil.example', undefined, { allowedHosts: { a: 1 } }).allowed).toBe(false);
    expect(check('evil.example', undefined, { allowedHosts: [1, null] }).allowed).toBe(false);
  });
});

describe('normalizeAllowedHosts', () => {
  test('trims, lowercases, strips ports and drops blanks', () => {
    expect(normalizeAllowedHosts([' Music.Home ', 'box.example:3000', ''])).toEqual(['music.home', 'box.example']);
  });

  test.each([['music.home'], [{ a: 1 }], [42], [null], [undefined], [['ok', 5]]])('rejects %p', (value) => {
    expect(normalizeAllowedHosts(value)).toBeNull();
  });
});

describe('allowedHostsFromConfigFile', () => {
  test('keeps a valid list without warning', () => {
    const warn = jest.fn();
    expect(allowedHostsFromConfigFile(['Music.Home:3000'], warn)).toEqual(['music.home']);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([['music.home'], [{ a: 1 }], [42]])('falls back to [] with one warning for the non-array %p', (value) => {
    const warn = jest.fn();
    expect(allowedHostsFromConfigFile(value, warn)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('drops only invalid entries, one warning each, and keeps the rest', () => {
    const warn = jest.fn();
    expect(allowedHostsFromConfigFile(['my_pi.home', 'bad host', 1, 'a'.repeat(254), 'Music.home'], warn))
      .toEqual(['my_pi.home', 'music.home']);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  test('does not apply the 32-entry cap', () => {
    const warn = jest.fn();
    expect(allowedHostsFromConfigFile(Array.from({ length: 40 }, (_, index) => `h${index}.home`), warn)).toHaveLength(40);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('normalizeAllowedHosts limits and characters', () => {
  test('accepts at most 32 entries', () => {
    expect(normalizeAllowedHosts(Array.from({ length: 32 }, (_, index) => `host${index}.home`))).toHaveLength(32);
    expect(normalizeAllowedHosts(Array.from({ length: 33 }, (_, index) => `host${index}.home`))).toBeNull();
  });

  test('accepts names of at most 253 characters', () => {
    expect(normalizeAllowedHosts(['a'.repeat(253)])).toEqual(['a'.repeat(253)]);
    expect(normalizeAllowedHosts(['a'.repeat(254)])).toBeNull();
  });

  test('accepts hostnames, IPv4 and IPv6 literals; rejects other characters', () => {
    expect(normalizeAllowedHosts(['music-1.home', 'my_pi.home', '192.168.1.5:3000', '[fe80::1]:3000', '[::1]']))
      .toEqual(['music-1.home', 'my_pi.home', '192.168.1.5', 'fe80::1', '::1']);
    for (const bad of ['bad host', 'a/b', 'ex@mple.com', 'http://x.home', 'münchen.home', '*.home']) {
      expect(normalizeAllowedHosts([bad])).toBeNull();
    }
  });
});
