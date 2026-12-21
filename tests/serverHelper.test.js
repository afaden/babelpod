// The test helper that starts the real server (tests/helpers/server.js):
// waiting for output must fail fast, with the server's output, rather than hang.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer, waitForOutput } = require('./helpers/server');

jest.setTimeout(30000); // starts a real server

const temporaryDirectories = [];
afterAll(() => temporaryDirectories.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })));

function makeDataDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'babelpod-helper-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

test('startServer rejects with the exit code and stderr when the server exits before listening', async () => {
  const blocker = path.join(makeDataDirectory(), 'a-file');
  fs.writeFileSync(blocker, '');
  const started = startServer({ dataDirectory: path.join(blocker, 'data') });
  await expect(started).rejects.toThrow(/Server exited \(code 1, signal null\) before "Babelpod listening"/);
  await expect(started).rejects.toThrow(/Fatal: BABELPOD_DATA_DIR/);
});

test('waitForOutput times out with the output so far, and leaves no listeners behind', async () => {
  const server = await startServer({ dataDirectory: makeDataDirectory() });
  try {
    const dataListeners = server.child.stdout.listenerCount('data');
    const closeListeners = server.child.listenerCount('close');
    await expect(waitForOutput(server, 'never printed', { timeoutMilliseconds: 200 }))
      .rejects.toThrow(/Timed out after 200 ms before "never printed"[\s\S]*Babelpod listening/);
    expect(server.child.stdout.listenerCount('data')).toBe(dataListeners);
    expect(server.child.listenerCount('close')).toBe(closeListeners);
  } finally {
    await server.stop();
  }
});

test('waitForOutput rejects when the server exits while it waits', async () => {
  const server = await startServer({ dataDirectory: makeDataDirectory() });
  const waiting = waitForOutput(server, 'never printed');
  server.child.kill('SIGKILL');
  await expect(waiting).rejects.toThrow(/Server exited \(code null, signal SIGKILL\) before "never printed"/);
});

test('waitForOutput only looks past startingAt', async () => {
  const server = await startServer({ dataDirectory: makeDataDirectory() });
  try {
    await waitForOutput(server, 'Babelpod listening');
    const startingAt = server.output.stdout.length;
    await expect(waitForOutput(server, 'Babelpod listening', { startingAt, timeoutMilliseconds: 200 })).rejects.toThrow('Timed out');
  } finally {
    await server.stop();
  }
});
