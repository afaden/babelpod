const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeFileAtomically } = require('../lib/atomicWrite');
const { matterLogLevel } = require('../lib/plugController');

describe('writeFileAtomically', () => {
  let directory;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-atomic-')); });
  afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });

  test('writes content and leaves no temporary file behind', () => {
    const target = path.join(directory, 'config.json');
    writeFileAtomically(target, '{"a":1}');
    expect(fs.readFileSync(target, 'utf8')).toBe('{"a":1}');
    expect(fs.readdirSync(directory)).toEqual(['config.json']);
  });

  test('replaces existing content', () => {
    const target = path.join(directory, 'config.json');
    fs.writeFileSync(target, 'old');
    writeFileAtomically(target, 'new');
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
  });

  test('creates the file readable only by its owner', () => {
    const target = path.join(directory, 'config.json');
    writeFileAtomically(target, 'secret');
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  test('a directory sync failure after the rename counts as success and warns', () => {
    const target = path.join(directory, 'config.json');
    fs.writeFileSync(target, 'old');
    const warnings = [];
    const syncSpy = jest.spyOn(fs, 'fsyncSync')
      .mockImplementationOnce(() => {}) // the file itself
      .mockImplementationOnce(() => { throw new Error('EIO'); }); // the directory
    try {
      expect(() => writeFileAtomically(target, 'new', { warn: (message) => warnings.push(message) })).not.toThrow();
    } finally {
      syncSpy.mockRestore();
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('EIO');
  });

  test('a failure before rename keeps the old file and removes the temporary file', () => {
    const target = path.join(directory, 'config.json');
    fs.writeFileSync(target, 'old');
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('power cut'); });
    try {
      expect(() => writeFileAtomically(target, 'new')).toThrow('power cut');
    } finally {
      renameSpy.mockRestore();
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('old');
    expect(fs.readdirSync(directory)).toEqual(['config.json']);
  });
});

describe('matterLogLevel', () => {
  test('defaults to info and follows valid LOG_LEVEL values', () => {
    expect(matterLogLevel(undefined)).toBe('info');
    expect(matterLogLevel('nonsense')).toBe('info');
    expect(matterLogLevel('DEBUG')).toBe('debug');
    expect(matterLogLevel('warn')).toBe('warn');
  });
});
