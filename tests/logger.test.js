const { createLogger } = require('../lib/logger');

const recordingSinks = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });

describe('createLogger', () => {
  test('with LOG_LEVEL unset, debug lines (whole objects, chatty events) are not printed', () => {
    const sinks = recordingSinks();
    const log = createLogger(undefined, sinks);
    log.debug('Loaded config:', { displayName: 'BabelPod' });
    log.info('Client connected');
    log.warn('careful');
    log.error('broken');
    expect(sinks.log.mock.calls).toEqual([['Client connected']]);
    expect(sinks.warn).toHaveBeenCalledWith('careful');
    expect(sinks.error).toHaveBeenCalledWith('broken');
  });

  test('LOG_LEVEL=debug prints debug lines, case-insensitively', () => {
    const sinks = recordingSinks();
    createLogger('DEBUG', sinks).debug('Loaded config:', { a: 1 });
    expect(sinks.log).toHaveBeenCalledWith('Loaded config:', { a: 1 });
  });

  test('warn level hides info, and an unknown level falls back to info', () => {
    const quiet = recordingSinks();
    createLogger('warn', quiet).info('hidden');
    expect(quiet.log).not.toHaveBeenCalled();
    const fallback = recordingSinks();
    createLogger('nonsense', fallback).debug('hidden');
    expect(fallback.log).not.toHaveBeenCalled();
  });
});

describe('redactSecrets', () => {
  const { redactSecrets, redactText } = require('../lib/logger');
  const configWithSecrets = {
    displayName: 'BabelPod',
    turntablePlugPairingCode: '3497-011-2332',
    nested: { passcode: 20202021, discriminator: 3840, qrPayload: 'MT:Y.K9042C00KA0648G00', apiKey: 'abc', token: 't' },
    outputs: [{ password: 'hunter2', name: 'Kitchen' }],
  };

  test('no secret value appears in what a debug logger prints', () => {
    const sinks = recordingSinks();
    createLogger('debug', sinks).debug('Loaded config:', redactSecrets(configWithSecrets));
    const printed = JSON.stringify(sinks.log.mock.calls);
    ['3497-011-2332', '20202021', '3840', 'MT:Y.K9042C00KA0648G00', 'abc', 'hunter2'].forEach(secret =>
      expect(printed).not.toContain(secret));
    expect(printed).toContain('BabelPod');
    expect(printed).toContain('Kitchen');
  });

  test('does not modify the object it redacts', () => {
    redactSecrets(configWithSecrets);
    expect(configWithSecrets.turntablePlugPairingCode).toBe('3497-011-2332');
  });

  test('removes a code, dashed or digits only, from an error message', () => {
    expect(redactText('bad code 3497-011-2332 / 34970112332', ['3497-011-2332'])).toBe('bad code [redacted] / [redacted]');
    expect(redactText('unrelated', [null])).toBe('unrelated');
  });
});

describe('redaction edge cases', () => {
  const { redactSecrets, redactText, logRedacted } = require('../lib/logger');

  test('redactText finds a code written with dashes or spaces in any grouping', () => {
    const code = '3497-011-2332';
    ['3497 011 2332', '34970112332', '3497-0112332', '3497 - 011 - 2332', '349 701 123 32'].forEach(written =>
      expect(redactText(`bad code ${written} rejected`, [code])).toBe('bad code [redacted] rejected'));
  });

  test('redactText leaves other numbers alone and ignores codes under 6 digits', () => {
    expect(redactText('retry 3 of 5 at 10:30', ['3497-011-2332'])).toBe('retry 3 of 5 at 10:30');
    expect(redactText('retry 3 of 5', ['35'])).toBe('retry 3 of 5');
    expect(redactText('retry 12345 of 5', ['12345'])).toBe('retry 12345 of 5');
  });

  test('redactSecrets survives a cycle', () => {
    const config = { displayName: 'BabelPod', turntablePlugPairingCode: '3497-011-2332' };
    config.self = config;
    const redacted = redactSecrets(config);
    expect(redacted.self).toBe('[Circular]');
    expect(redacted.turntablePlugPairingCode).toBe('[redacted]');
  });

  test('redactSecrets passes non-plain objects through as a type tag', () => {
    const redacted = redactSecrets({ error: new Error('code 3497-011-2332'), buffer: Buffer.from('secret'), at: new Date(0) });
    expect(redacted).toEqual({ error: '[Error]', buffer: '[Buffer]', at: '[Date]' });
  });

  test('the config-logging call used by index.js prints no secret at debug level', () => {
    const sinks = recordingSinks();
    const config = { displayName: 'BabelPod', turntablePlugPairingCode: '3497-011-2332', allowedHosts: ['a.local'] };
    logRedacted(createLogger('debug', sinks), 'Loaded config:', config);
    expect(sinks.log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sinks.log.mock.calls)).not.toContain('3497');
    expect(sinks.log.mock.calls[0][1]).toEqual({ displayName: 'BabelPod', turntablePlugPairingCode: '[redacted]', allowedHosts: ['a.local'] });
  });
});

describe('matterLogLevelFromEnvironment', () => {
  const { matterLogLevelFromEnvironment } = require('../lib/plugController');

  test('LOG_LEVEL=debug does not raise matter.js above info', () => {
    expect(matterLogLevelFromEnvironment({ LOG_LEVEL: 'debug' })).toBe('info');
    expect(matterLogLevelFromEnvironment({})).toBe('info');
  });

  test('LOG_LEVEL can quiet it, and MATTER_LOG_LEVEL alone can raise it', () => {
    expect(matterLogLevelFromEnvironment({ LOG_LEVEL: 'warn' })).toBe('warn');
    expect(matterLogLevelFromEnvironment({ LOG_LEVEL: 'debug', MATTER_LOG_LEVEL: 'debug' })).toBe('debug');
    expect(matterLogLevelFromEnvironment({ MATTER_LOG_LEVEL: 'nonsense' })).toBe('info');
  });
});
