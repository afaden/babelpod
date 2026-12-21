// Starts the real server (index.js) as a child process for a test, on a free
// port and with the data directory the test gives, so concurrent test runs on
// one machine never share a port or a config file.
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

const SERVER_SCRIPT = path.join(__dirname, '..', '..', 'index.js');
const DEFAULT_OUTPUT_TIMEOUT_MILLISECONDS = 10000;
const STOP_TIMEOUT_MILLISECONDS = 5000;
const START_ATTEMPTS = 3;
const OUTPUT_TAIL_CHARACTERS = 2000;

// Asks the OS for a free port. Another process can take it before the server
// binds it; startServer retries on EADDRINUSE for that reason.
function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function describeOutput(output) {
  const tail = (text) => (text.length > OUTPUT_TAIL_CHARACTERS ? `…${text.slice(-OUTPUT_TAIL_CHARACTERS)}` : text);
  return `--- stdout (tail) ---\n${tail(output.stdout)}\n--- stderr (tail) ---\n${tail(output.stderr)}`;
}

// Resolves once `text` appears in the server's stdout after the first
// `startingAt` characters. Rejects if the server exits first or after
// `timeoutMilliseconds`, with the exit status and the tail of its output.
function waitForOutput(server, text, { startingAt = 0, timeoutMilliseconds = DEFAULT_OUTPUT_TIMEOUT_MILLISECONDS } = {}) {
  const { child, output } = server;
  const found = () => output.stdout.slice(startingAt).includes(text);
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanUp = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('close', onClose);
    };
    const succeed = () => { cleanUp(); resolve(); };
    const fail = (reason) => {
      cleanUp();
      reject(new Error(`${reason} before "${text}" appeared in its output\n${describeOutput(output)}`));
    };
    const failOnExit = () => fail(`Server exited (code ${output.exit.code}, signal ${output.exit.signal})`);
    // Runs after the listeners spawnServer added, so `output` is already up to date
    function onData() { if (found()) succeed(); }
    function onClose() { if (found()) succeed(); else failOnExit(); }

    if (found()) return resolve();
    if (output.exit) return failOnExit();
    child.stdout.on('data', onData);
    child.on('close', onClose);
    timer = setTimeout(() => fail(`Timed out after ${timeoutMilliseconds} ms`), timeoutMilliseconds);
  });
}

// Spawns the server on `port`. By default it does not advertise _babelpod._tcp
// on the LAN and logs at info level. `environment` is merged over process.env
// and those defaults; a value of undefined removes that variable.
// `dataDirectory` undefined leaves BABELPOD_DATA_DIR unset.
function spawnServer({ port, dataDirectory, environment = {}, workingDirectory, script = SERVER_SCRIPT }) {
  const childEnvironment = {
    ...process.env,
    BABEL_PORT: String(port),
    DISABLE_PCM: '1',
    BABELPOD_DATA_DIR: dataDirectory,
    BABELPOD_DISABLE_MDNS_ADVERTISE: '1',
    LOG_LEVEL: 'info',
    ...environment
  };
  Object.keys(childEnvironment).forEach((key) => childEnvironment[key] === undefined && delete childEnvironment[key]);
  const child = spawn(process.execPath, [script], { env: childEnvironment, cwd: workingDirectory, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '', exit: null };
  child.stdout.on('data', (data) => { output.stdout += data; });
  child.stderr.on('data', (data) => { output.stderr += data; });
  child.on('error', (error) => { output.stderr += `\n[spawn error] ${error.message}`; });
  // 'close' comes after the output pipes are drained, so all output is captured by then
  const exited = new Promise((resolve) => child.on('close', (code, signal) => {
    output.exit = { code, signal };
    resolve(code);
  }));
  const server = { child, port, output, exited };
  server.stop = (signal = 'SIGTERM') => {
    if (output.exit) return exited;
    child.kill(signal);
    const killTimer = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MILLISECONDS);
    return exited.finally(() => clearTimeout(killTimer));
  };
  server.waitForOutput = (text, options) => waitForOutput(server, text, options);
  return server;
}

// Starts a server on a free port. By default resolves once it is listening;
// with `waitUntilListening: false` it resolves at once (for servers expected
// to exit), and `server.exited` resolves with the exit code.
async function startServer({ waitUntilListening = true, timeoutMilliseconds, ...options } = {}) {
  for (let attempt = 1; ; attempt++) {
    const server = spawnServer({ ...options, port: await findFreePort() });
    if (!waitUntilListening) return server;
    try {
      await waitForOutput(server, 'Babelpod listening', { timeoutMilliseconds });
      return server;
    } catch (error) {
      await server.stop('SIGKILL');
      const portTaken = server.output.stderr.includes('EADDRINUSE');
      if (!portTaken || attempt >= START_ATTEMPTS) throw error;
    }
  }
}

module.exports = { findFreePort, waitForOutput, startServer, DEFAULT_OUTPUT_TIMEOUT_MILLISECONDS };
