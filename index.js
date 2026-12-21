/*
  Babelpod index.js 
  This script handles audio input (arecord) and pipes it to multiple outputs,
  including AirPlay devices (via node_airtunes2) and local aplay processes.
*/

// =======================
// 1) Required modules
// =======================
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const stream = require('stream');
const util = require('util');
const { spawn } = require('child_process');
const fs = require('fs');
const mdns = require('mdns-js');
const dnssd = require('dnssd2');
const AirTunes = require('airtunes2');
const { hostname } = require('os');
const path = require('path');
const { DiscoveryWatchdog } = require('./lib/discoveryWatchdog');
const { babelpodTxtRecord, updateAdvertisedTxtRecord, renameAdvertisement, isAdvertisingDisabled } = require('./lib/babelpodAdvertisement');
const { createDebouncedSave } = require('./lib/debouncedSave');
const { createLogger, logRedacted, redactText } = require('./lib/logger');
const { InputGainTransform, normalizeInputGainDb, DEFAULT_INPUT_GAIN_DB } = require('./lib/inputGain');
const { createAirplaySessionSupervisor } = require('./lib/airplaySessionRestart');
const { createAirplayVolumeSender, startingAirplayVolume, stopAirplayDevice } = require('./lib/airplayVolume');
const { ALL_DEFAULT_OUTPUTS_REFUSED_MESSAGE, createFailedOutputs, selectDefaultOutputs, createAirplayFailureHandler, sanitizeSpeakerName, memberDroppedOutMessage } = require('./lib/airplayFailures');
const { resolveDefaultInputId, readPcmDevices, applyAirplayAnnouncement, applyAirplayGoodbye, settleAirplayHosts, outputForDevice, airplaySupportsTransientPairing, buildUnifiedOutputs, outputNameForDevice, clampVolume, outputSupportsVolume, averageVolume, applyGroupVolume, sanitizeDefaultOutputVolumes } = require('./lib/devices');
const {
  SilenceAutoOff, IdleAutoOff, idleLimitShouldBeActive, createIdleAutoOffTrigger
} = require('./lib/turntable');
const { validConfigSettings, rejectedSettingsMessage, VALIDATED_CONFIG_KEYS, configFromFile, AUTH_MODES } = require('./lib/configSettings');
const { writeFileAtomically } = require('./lib/atomicWrite');
const { prepareDataDirectory, migrateLegacyData, removeStaleTemporaryFiles } = require('./lib/dataDirectory');
const { MatterPlugController, matterLogLevelFromEnvironment } = require('./lib/plugController');
const { commissionPlugAndSave } = require('./lib/plugSetup');
const { retryWithBackoff } = require('./lib/retry');
const { resolveUnitId, defaultDisplayName } = require('./lib/unitIdentity');
const { DENIED_HOST_MESSAGE, checkRequestOrigin, allowedHostsFromConfigFile, createRateLimitedLogger, normalizeAllowedHosts } = require('./lib/requestOrigin');
const { createClientTokenStore } = require('./lib/clientTokens');
const { checkHandshake, isPairedClient } = require('./lib/clientAuthentication');
const { createPairingWindow } = require('./lib/pairingWindow');
const { createPairingRouter } = require('./lib/pairingRoute');

// =======================
// 1a) Log level
// =======================
// LOG_LEVEL env var: debug | info | warn | error (default: info)
const log = createLogger(process.env.LOG_LEVEL);
log.info(`Log level: ${process.env.LOG_LEVEL || 'info'}`);

// =======================
// 1b) Instance configuration
// =======================
// BABELPOD_DATA_DIR holds the config file and Matter credentials (default: the app directory)
// Unset: the app directory, exactly as before.
let DATA_DIR = __dirname;
if (process.env.BABELPOD_DATA_DIR) {
  try {
    DATA_DIR = prepareDataDirectory(process.env.BABELPOD_DATA_DIR);
    log.info(`Data directory: ${DATA_DIR}`);
    migrateLegacyData(__dirname, DATA_DIR, log);
    removeStaleTemporaryFiles(DATA_DIR, log);
  } catch (error) {
    console.error(`Fatal: ${error.message}`);
    process.exit(1);
  }
} else {
  // Safe in the app directory (a git checkout): only the exact atomic-write
  // temporary names of the config and clients.json are matched.
  try {
    removeStaleTemporaryFiles(DATA_DIR, log);
  } catch (error) {
    log.warn(`Could not remove stale temporary files in ${DATA_DIR}: ${error.message}`);
  }
}
const CONFIG_PATH = path.join(DATA_DIR, 'babelpod.config.json');

const DEFAULT_CONFIG = {
  displayName: hostname().replace('.local', ''),
  // Fallback unit id for machines without a Pi serial; generated once, then kept
  unitId: null,
  defaultInputId: null,
  defaultOutputIds: [],
  defaultVolume: 50,
  // Software gain on the capture stream, 0 to +42 dB (line-level sources
  // measure ~-55 dB and need ~42 dB). Applied after silence/autoconnect detection.
  inputGainDb: DEFAULT_INPUT_GAIN_DB,
  // Per-default-speaker volumes ({ outputId: 0-100 }). When autoconnect brings
  // up the default speakers, each comes up at its own level here (falling back
  // to defaultVolume), so the default setup keeps its balance. AirPlay only.
  defaultOutputVolumes: {},
  // Stream to receivers that advertise AirPlay 2 transient pairing over the
  // AirPlay 2 path instead of legacy RAOP. Required for HomePods / Apple TVs
  // on OS 27+, which silently drop RAOP audio. Set false to force RAOP.
  airplay2Enabled: true,
  // Extra Host names the server answers to, e.g. a custom DNS name. IP
  // addresses, localhost and this box's own name are always allowed.
  allowedHosts: [],
  // 'off': anyone on the LAN may connect (subject to the Origin and Host
  // checks). 'required': every Socket.IO connection needs a paired-client
  // token. File-only for now; see docs/auth-design.md.
  authMode: 'off',
  autoconnectEnabled: false,
  autoconnectThreshold: 0.01,
  // Turntable smart plug (Matter). Commission once by putting the plug in
  // pairing mode from Apple Home and setting the code here; credentials then
  // persist in .matter-storage and the code is no longer needed.
  turntablePlugEnabled: false,
  turntablePlugPairingCode: null,
  // Silence auto-off: cut the plug after sustained silence (record left
  // spinning in the runout groove). Only levels between the noise floor and
  // the threshold count as that kind of silence — a line below the noise
  // floor means the turntable itself is already off, and the plug is left on.
  autoOffEnabled: false,
  autoOffSilenceThresholdDb: -43,
  autoOffNoiseFloorDb: -62,
  autoOffSilenceMinutes: 20,
  // Idle limit: cut the plug when nothing above the threshold has played for
  // this long, even if the line is dead quiet (a powered-but-stopped turntable
  // reads like an unpowered one, so the dead-band rule above never sees it).
  autoOffIdleEnabled: false,
  autoOffIdleMinutes: 30
};

let config = { ...DEFAULT_CONFIG };
let configHadDisplayName = false;
// Set when the config file was not a JSON object and was set aside, or is missing
// while an earlier one set aside is still there (saving "required" then failed)
let configWasSetAside = false;
// The file as the user wrote it. Startup saves add keys to this, never the in-memory fallbacks.
let configFileContents = {};

// Never run on defaults over a config file we could not read or set aside:
// the next save would replace it.
function exitBecauseConfigIsUnusable(message) {
  console.error(`Fatal: ${message}`);
  process.exit(1);
}

function quarantineCorruptConfig() {
  const corruptPath = `${CONFIG_PATH}.corrupt`;
  try {
    fs.renameSync(CONFIG_PATH, corruptPath);
    console.error(`Corrupt config file moved to ${corruptPath}`);
  } catch (error) {
    exitBecauseConfigIsUnusable(`corrupt config file ${CONFIG_PATH} could not be moved to ${corruptPath}: ${error.message}`);
  }
}

function loadConfig() {
  try {
    const data = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(data);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('config file is not a JSON object');
    }
    // Only keep known fields; drop legacy keys
    const clean = {};
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (key in parsed) clean[key] = parsed[key];
    }
    // Normalise what older versions accepted; unusable values fall back to defaults
    const loadedSettings = configFromFile(clean, DEFAULT_CONFIG, console.warn);
    for (const key of VALIDATED_CONFIG_KEYS) delete clean[key];
    Object.assign(clean, loadedSettings);
    config = { ...DEFAULT_CONFIG, ...clean };
    // Even a rejected name counts: the file keeps what the user wrote until their next save
    configHadDisplayName = 'displayName' in parsed;
    configFileContents = parsed;
    config.allowedHosts = allowedHostsFromConfigFile(config.allowedHosts, console.warn);
    logRedacted(log, "Loaded config:", config);
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.log("No config file found, using defaults");
      configWasSetAside = fs.existsSync(`${CONFIG_PATH}.corrupt`);
    } else if (error instanceof SyntaxError) {
      console.error("Error parsing config file, using defaults:", error.message);
      // Keep the unreadable file (one copy) so the next save can't destroy it
      quarantineCorruptConfig();
      configWasSetAside = true;
    } else {
      exitBecauseConfigIsUnusable(`cannot read config file ${CONFIG_PATH}: ${error.message}`);
    }
    config = { ...DEFAULT_CONFIG };
  }
}

function saveConfig(partial) {
  // Only merge known fields to avoid polluting config with legacy keys
  const clean = {};
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (key in partial) clean[key] = partial[key];
  }
  const updatedConfig = { ...config, ...clean };
  let saved = false;
  try {
    writeFileAtomically(CONFIG_PATH, JSON.stringify(updatedConfig, null, 2), console);
    // Only adopt the new values once they are on disk
    config = updatedConfig;
    configFileContents = updatedConfig;
    saved = true;
    logRedacted(log, "Config saved:", config);
  } catch (error) {
    console.error("Error saving config:", error.message);
  }
  io.emit('config', publicConfig());
  return saved;
}

// Config as broadcast to clients — omits the Matter pairing code, which is a
// setup secret and never needs to leave the server.
function publicConfig() {
  const { turntablePlugPairingCode, ...rest } = config;
  return rest;
}

loadConfig();

// Paired-client tokens (clients.json), next to the config. Unreadable is fatal,
// as for the config: running on an empty list would drop every pairing at the next save.
let clientTokenStore;
try {
  clientTokenStore = createClientTokenStore({ directory: DATA_DIR, logger: log });
} catch (error) {
  exitBecauseConfigIsUnusable(error.message);
}

// The pairing window for POST /api/pair when authMode is 'required'. Until the
// box's button exists, SIGUSR2 opens it: `systemctl kill --kill-whom=main -s USR2 babelpod`
// (systemd before 252: `--kill-who=main`). Without it systemctl signals every process
// in the unit, and arecord and aplay, which keep the default action, exit.
// (Node's default for SIGUSR2 is to exit, so the handler is needed either way.)
const pairingWindow = createPairingWindow();
process.on('SIGUSR2', () => {
  pairingWindow.open();
  log.info('Pairing window open for 2 minutes');
});

// =======================
// 2) Basic server setup
// =======================
const app = express();
const server = http.createServer(app);

// Reject requests whose Host isn't ours (DNS rebinding) or whose Origin is a
// different site (cross-site WebSocket hijacking). See lib/requestOrigin.js.
const logOriginDenial = createRateLimitedLogger((reason) => log.warn(`Denied request: ${reason}`));
function isRequestAllowed(request) {
  const decision = checkRequestOrigin({
    hostHeader: request.headers.host,
    originHeader: request.headers.origin,
    hostname: hostname(),
    allowedHosts: config.allowedHosts
  });
  if (!decision.allowed) logOriginDenial(decision.category, decision.reason);
  return decision.allowed;
}
app.use((request, response, next) => {
  if (isRequestAllowed(request)) return next();
  response.status(403).type('text/plain').send(DENIED_HOST_MESSAGE);
});
const io = new Server(server);
// Every Engine.IO request is checked, not only the handshake: later long-polling
// requests and the websocket upgrade carry a session id and would otherwise skip it.
io.engine.use((request, response, next) => {
  if (isRequestAllowed(request)) return next();
  if (response instanceof http.ServerResponse) {
    response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(DENIED_HOST_MESSAGE);
    return;
  }
  // A websocket upgrade: Engine.IO's stand-in response cannot send a status line
  const { socket } = response;
  socket.on('error', () => {});
  // Close fully once the reply is flushed, and within a second regardless, so a
  // client that never closes its side cannot hold the connection open
  const destroySocket = () => { if (!socket.destroyed) socket.destroy(); };
  setTimeout(destroySocket, 1000).unref();
  socket.end(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(DENIED_HOST_MESSAGE)}\r\n\r\n${DENIED_HOST_MESSAGE}`, destroySocket);
});

// Runs after the Origin and Host checks above. In 'required' mode a connection
// needs a paired client's token (handshake auth.token or the babelpod_token
// cookie); otherwise the client gets connect_error 'unauthorized'. In 'off'
// mode every connection is let in, and a valid token identifies its client.
const logUnauthorizedConnection = createRateLimitedLogger((reason) => log.warn(`Refused connection: ${reason}`));
io.use((socket, next) => {
  const { client, refused } = checkHandshake(socket.handshake, clientTokenStore, config.authMode);
  if (refused) {
    logUnauthorizedConnection('unauthorized', 'missing or unknown client token');
    return next(new Error('unauthorized'));
  }
  if (!client) return next();
  socket.data.clientId = client.id;
  log.info(`Socket ${socket.id} authenticated as paired client "${client.label}" (${client.id})`);
  next();
});

// Writes only these keys into the config file as it was loaded, so values that
// were rejected or normalised on load, and unknown keys, stay as the user wrote
// them. Only a settings save (saveConfig) rewrites the whole file. Returns
// whether the keys are on disk.
function persistConfigKeys(additions) {
  let saved = false;
  try {
    const fileContents = { ...configFileContents, ...additions };
    writeFileAtomically(CONFIG_PATH, JSON.stringify(fileContents, null, 2), console);
    configFileContents = fileContents;
    config = { ...config, ...additions };
    saved = true;
  } catch (error) {
    console.error("Error saving config:", error.message);
  }
  io.emit('config', publicConfig());
  return saved;
}

// A config set aside as corrupt would otherwise come back as authMode 'off', and
// the saves below would make that stick. If clients were ever paired (some are,
// or clients.json was corrupt or had entries dropped), auth was probably on:
// fail closed and save it. The .corrupt file is never removed here, so if this
// save fails the next start, finding no config beside it, fails closed again.
if (configWasSetAside && (clientTokenStore.listClients().length > 0 || clientTokenStore.foundUnusableClients())) {
  config.authMode = 'required';
  log.warn(`authMode is "required": the config file was unusable (set aside as ${path.basename(CONFIG_PATH)}.corrupt) and this unit has had paired clients. To turn it off, see API.md, "Recovering from a lockout": stop the service, set "authMode": "off" in babelpod.config.json or delete clients.json, then start it.`);
  persistConfigKeys({ authMode: 'required' });
}

// Stable per-unit id: a hash of the Pi serial (or a random id), persisted in the config
let cpuInfoText = '';
try {
  cpuInfoText = fs.readFileSync('/proc/cpuinfo', 'utf8');
} catch (error) {
  // No /proc/cpuinfo (e.g. macOS): fall through to the persisted or random id
}
// The id is an identifier, not a secret: it is broadcast on the LAN, so nothing may authenticate with it.
// A cloned SD card keeps the old id; that is accepted.
const { unitId, source: unitIdSource, shouldPersist: shouldPersistUnitId, rejectedPersisted } = resolveUnitId({ persistedUnitId: config.unitId, cpuInfoText });
if (rejectedPersisted) console.warn(`Ignoring invalid stored unitId, using ${unitId}`);
if (unitIdSource === 'random') console.warn(`No usable CPU serial in /proc/cpuinfo; using a random unit id, ${unitId}, kept in the config from now on`);
if (shouldPersistUnitId) persistConfigKeys({ unitId });
// A display name the user set is never replaced; only the default is chosen here
if (!configHadDisplayName) {
  const defaultName = defaultDisplayName(hostname(), unitId);
  if (defaultName !== config.displayName) persistConfigKeys({ displayName: defaultName });
}

// =======================
// 3) Global AirTunes & local processes
// =======================
const airtunes = new AirTunes();
let activeLocalOutputs = [];
let activeAirPlayDevices = []; // Track active AirPlay devices for volume control
// Apply better addresses that were held back while a receiver was streaming
function settlePendingAirplayHosts() {
  const settled = settleAirplayHosts(availableAirplayOutputs, activeAirPlayDevices);
  if (settled === availableAirplayOutputs) return;
  const devicesBefore = availableAirplayOutputs;
  availableAirplayOutputs = settled;
  updateAllOutputs();
  airplaySessionSupervisor.addressesChanged(devicesBefore, availableAirplayOutputs);
}
const failedAirplayOutputs = createFailedOutputs();

// Take one output out of the selection and tell clients, as when the user
// deselects it. With no output left the stream goes to the fallback sink alone.
function deselectOutput(outputId) {
  if (!selectedOutputs.includes(outputId)) return;
  syncOutputs(selectedOutputs.filter(id => id !== outputId));
  io.emit('output', { ids: selectedOutputs });
  volume = computeGroupVolume();
  io.emit('volume', { value: volume });
}

// Take an output that refused us out of the selection (stopping its receivers,
// the whole pair for stereo) and tell clients.
function deselectRefusingOutput(output) {
  deselectOutput(output.uiId);
  const deviceKeys = output.devices.map(({ host, port }) => `${host}:${port}`);
  activeAirPlayDevices = activeAirPlayDevices.filter(key => !deviceKeys.includes(key));
}

// A stereo pair lost a member while the other plays on: the pair is no longer an
// output, so the selection moves to the remaining member's own output. Its
// session is left alone (the output list is not synced).
function keepRemainingMember(pairOutputId, member) {
  selectedOutputs = [...new Set(selectedOutputs.map(id => id === pairOutputId ? `air:${member.name}` : id))];
  io.emit('output', { ids: selectedOutputs });
  volume = computeGroupVolume();
  io.emit('volume', { value: volume });
}

const handleAirplayFailure = createAirplayFailureHandler({
  getUnifiedOutputs: () => unifiedOutputs,
  isDeviceActive: deviceKey => activeAirPlayDevices.includes(deviceKey),
  deselect: deselectRefusingOutput,
  announce: message => io.emit('serverError', { message }),
  warn: message => log.warn(message),
  failedOutputs: failedAirplayOutputs,
});

// A receiver ignores volume until its session is ready (#58), so levels set
// while it connects are sent when it reports ready.
const airplayVolumeSender = createAirplayVolumeSender({
  sendVolume: (deviceKey, value, acknowledge) => airtunes.setVolume(deviceKey, value, acknowledge),
  onGiveUp: (deviceKey, value) => {
    const name = sanitizeSpeakerName(outputNameForDevice(unifiedOutputs, deviceKey));
    log.warn(`AirPlay receiver never accepted volume ${value}: ${name} (${deviceKey})`);
  },
});
const stopAirplayDeviceAndForget = deviceKey =>
  stopAirplayDevice({ stop: key => airtunes.stop(key), forget: key => airplayVolumeSender.forget(key) }, deviceKey);

// Sessions on a receiver's wrong address (#59): none is started on an unscoped
// link-local address, and a selected receiver whose session is not ready is
// started again when its address moves. `airplayVolumeSender` is the one record
// of which sessions are ready.
const airplaySessionSupervisor = createAirplaySessionSupervisor({
  getUnifiedOutputs: () => unifiedOutputs,
  getSelectedOutputIds: () => selectedOutputs,
  getReceivers: () => availableAirplayOutputs,
  isDeviceReady: deviceKey => airplayVolumeSender.isReady(deviceKey),
  startDevice: (output, device) => startAirplayDevice(output, device),
  stopDevice: deviceKey => {
    if (activeAirPlayDevices.includes(deviceKey)) stopAirplayDeviceAndForget(deviceKey);
    activeAirPlayDevices = activeAirPlayDevices.filter(key => key !== deviceKey);
  },
  settleHosts: () => settlePendingAirplayHosts(),
  deselect: deselectRefusingOutput,
  keepMember: keepRemainingMember,
  announce: message => io.emit('serverError', { message }),
  warn: message => log.warn(message),
});

airtunes.on('device', (deviceKey, status, detail) => {
  if (status === 'ready') {
    const output = outputForDevice(unifiedOutputs, deviceKey);
    airplayVolumeSender.markReady(deviceKey, output && outputSupportsVolume(output.uiId) ? getOutputVolume(output.uiId) : undefined);
  } else if (status === 'stopped' || status === 'error') {
    airplayVolumeSender.forget(deviceKey);
  }
  if (handleAirplayFailure(deviceKey, status, detail)) return;
  if (status !== 'stopped') return;
  // Deselecting a speaker stops it too, and takes it off the active list in the
  // same turn. One still listed after that dropped on its own.
  setImmediate(() => {
    if (!activeAirPlayDevices.includes(deviceKey)) return;
    activeAirPlayDevices = activeAirPlayDevices.filter(key => key !== deviceKey);
    // The user is told to reselect it, so an address change must not quietly
    // reconnect it: mark it before a pending address settles
    const droppedOutput = outputForDevice(unifiedOutputs, deviceKey);
    if (droppedOutput) airplaySessionSupervisor.sessionDropped(droppedOutput.uiId);
    settlePendingAirplayHosts();
    const name = sanitizeSpeakerName(outputNameForDevice(unifiedOutputs, deviceKey));
    log.warn(`AirPlay receiver dropped: ${name} (${deviceKey})`);
    io.emit('serverError', { message: `${name} disconnected. Deselect and reselect it to reconnect.` });
  });
});

// =======================
// 4) Fallback sink setup
//    (stream to nowhere)
// =======================
util.inherits(DiscardSink, stream.Writable);
function DiscardSink() {
  if (!(this instanceof DiscardSink)) return new DiscardSink();
  stream.Writable.call(this);
}
DiscardSink.prototype._write = function (_chunk, _enc, cb) {
  cb();
};
const fallbackSink = new DiscardSink();

// =======================
// 4b) RMS audio level monitor
// =======================
class RmsMonitorTransform extends stream.Transform {
  constructor() {
    super();
    this.currentRms = 0;
    this.chunkCount = 0;
  }

  _transform(chunk, encoding, callback) {
    lastInputDataTime = Date.now();

    // Skip RMS calculation when nothing consumes it (save CPU): autoconnect
    // paused and silence auto-off not armed
    if (autoconnectState.state === 'paused' && !silenceAutoOff.armed) {
      callback(null, chunk);
      return;
    }

    this.chunkCount++;
    // Process every 4th chunk for efficiency (~5-10 readings/sec)
    if (this.chunkCount % 4 === 0) {
      const sampleCount = Math.floor(chunk.length / 2);
      let sumOfSquares = 0;
      for (let i = 0; i < sampleCount; i++) {
        const sample = chunk.readInt16LE(i * 2) / 32768;
        sumOfSquares += sample * sample;
      }
      this.currentRms = Math.sqrt(sumOfSquares / sampleCount);
      this.emit('rms', this.currentRms);

      // Throttled emission to clients (~4Hz)
      const now = Date.now();
      if (now - lastRmsEmitTime >= 250) {
        lastRmsEmitTime = now;
        io.emit('rmsLevel', { level: this.currentRms });
      }
    }
    callback(null, chunk);
  }
}

let rmsMonitor = new RmsMonitorTransform();
let lastRmsEmitTime = 0;

// =======================
// 4b-ii) Input stream watchdog
// =======================
// Detects stalled/dead input streams that don't produce data.
// arecord can die silently without triggering the 'exit' event,
// or the stream can break without the process exiting.
const INPUT_WATCHDOG_INTERVAL_MS = 15000; // check every 15s
const INPUT_WATCHDOG_TIMEOUT_MS = 30000;  // 30s without data = dead
let lastInputDataTime = Date.now();

setInterval(() => {
  if (currentInput === 'void') return;
  if (!arecordInstance) return;

  const silentDuration = Date.now() - lastInputDataTime;
  if (silentDuration > INPUT_WATCHDOG_TIMEOUT_MS) {
    log.error(`[watchdog] No input data for ${Math.round(silentDuration/1000)}s — exiting for systemd restart`);
    io.emit('serverError', { message: 'Input device stalled — service will restart' });
    process.exit(1);
  }
}, INPUT_WATCHDOG_INTERVAL_MS);

// =======================
// 4c) Autoconnect state machine
// =======================
const AUTOCONNECT_DETECT_SUSTAIN_MS = 250;
const AUTOCONNECT_SILENCE_TIMEOUT_MS = 300000; // 5 minutes

let autoconnectState = {
  state: config.autoconnectEnabled ? 'idle' : 'paused',
  detectingSince: null,
  silenceSince: null,
};

function emitAutoconnectState() {
  io.emit('autoconnect', { state: autoconnectState.state });
}

function activateDefaultOutputs() {
  if (config.defaultOutputIds.length === 0) {
    io.emit('status', { message: 'Autoconnect: no default outputs configured' });
    console.log("Autoconnect: no default outputs configured");
    return;
  }

  volume = config.defaultVolume || 50;
  // A speaker that refused us was reported once; leave it out until the user
  // selects it again or its settings change, rather than failing on every record
  const { available: availableOutputIds, usable: validOutputIds, allRefused } =
    selectDefaultOutputs(config.defaultOutputIds, unifiedOutputs, failedAirplayOutputs);
  if (allRefused) {
    console.log("Autoconnect: skipping default outputs that refused the connection:", availableOutputIds);
    io.emit('serverError', { message: ALL_DEFAULT_OUTPUTS_REFUSED_MESSAGE });
  } else if (validOutputIds.length > 0) {
    syncOutputs(validOutputIds);
    io.emit('output', { ids: validOutputIds });
    // Fresh autoconnect brings each speaker up at its configured default level
    // (per-speaker default, falling back to defaultVolume) so the default setup
    // keeps its balance rather than flattening everyone to one number.
    const defaultVolumes = config.defaultOutputVolumes || {};
    validOutputIds.forEach(uiId => {
      if (!outputSupportsVolume(uiId)) return;
      const level = defaultVolumes[uiId] ?? volume;
      outputVolumes[uiId] = level;
      applyOutputVolume(uiId);
      io.emit('outputVolume', { id: uiId, value: level });
    });
    // Master reflects the resulting group average (speakers may differ now)
    volume = computeGroupVolume();
    io.emit('volume', { value: volume });
    const missing = config.defaultOutputIds.length - validOutputIds.length;
    const message = missing > 0
      ? `Autoconnect activated (${missing} default output${missing > 1 ? 's' : ''} unavailable)`
      : 'Autoconnect activated';
    io.emit('status', { message });
    console.log("Autoconnect: activated default outputs:", validOutputIds);
  } else {
    io.emit('serverError', { message: 'Autoconnect: default outputs not available' });
    console.log("Autoconnect: all default outputs unavailable:", config.defaultOutputIds);
  }
}

function deactivateOutputs() {
  syncOutputs([]);
  io.emit('output', { ids: [] });
  io.emit('status', { message: 'Autoconnect: speakers released after silence' });
  console.log("Autoconnect: deactivated outputs after silence timeout");
}

// Periodic RMS logging — helps diagnose missed triggers
let lastRmsLogTime = 0;
let maxRmsSinceLastLog = 0;
const RMS_LOG_INTERVAL_MS = 10000; // every 10 seconds

setInterval(() => {
  const mem = process.memoryUsage();
  let systemMem = '';
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const available = meminfo.match(/MemAvailable:\s+(\d+)/);
    const swapFree = meminfo.match(/SwapFree:\s+(\d+)/);
    const swapTotal = meminfo.match(/SwapTotal:\s+(\d+)/);
    if (available) systemMem = ` sys_avail=${Math.round(parseInt(available[1]) / 1024)}MB`;
    if (swapTotal && swapFree) {
      const swapUsed = parseInt(swapTotal[1]) - parseInt(swapFree[1]);
      if (swapUsed > 0) systemMem += ` swap=${Math.round(swapUsed / 1024)}MB`;
    }
  } catch (_) {}
  log.debug(`[memory] rss=${Math.round(mem.rss / 1024 / 1024)}MB heap=${Math.round(mem.heapUsed / 1024 / 1024)}/${Math.round(mem.heapTotal / 1024 / 1024)}MB external=${Math.round(mem.external / 1024 / 1024)}MB${systemMem}`);
}, 300000);

// Smoothed RMS via exponential moving average — distinguishes sustained
// music from transient spikes like surface noise pops.
// alpha=0.15 with ~10 samples/sec ≈ 1s time constant.
let smoothedRms = 0;
const RMS_SMOOTHING_ALPHA = 0.15;

function logStateTransition(fromState, toState, rmsLevel, reason) {
  log.info(`[autoconnect] ${fromState} → ${toState} (rms=${rmsLevel.toFixed(4)}, reason=${reason})`);
}

function tickAutoconnect(rawRms) {
  const threshold = config.autoconnectThreshold || 0.002;
  const now = Date.now();

  // Smoothed RMS filters transient spikes (surface noise pops) while
  // preserving sustained signal detection (music). Used for steady-state
  // decisions; raw RMS is used for initial detection to catch transients fast.
  smoothedRms = RMS_SMOOTHING_ALPHA * rawRms + (1 - RMS_SMOOTHING_ALPHA) * smoothedRms;

  // Periodic RMS sample logging
  if (rawRms > maxRmsSinceLastLog) maxRmsSinceLastLog = rawRms;
  if (now - lastRmsLogTime >= RMS_LOG_INTERVAL_MS) {
    log.debug(`[autoconnect] state=${autoconnectState.state} threshold=${threshold} peak_raw=${maxRmsSinceLastLog.toFixed(4)} smoothed=${smoothedRms.toFixed(4)}`);
    lastRmsLogTime = now;
    maxRmsSinceLastLog = 0;
  }

  switch (autoconnectState.state) {
    case 'paused':
      return;

    case 'idle':
      // Use raw RMS — catch transient signal like needle drop immediately
      if (rawRms > threshold) {
        logStateTransition('idle', 'detecting', rawRms, `raw above threshold ${threshold}`);
        autoconnectState.state = 'detecting';
        autoconnectState.detectingSince = now;
        emitAutoconnectState();
      }
      break;

    case 'detecting':
      // Use raw RMS for sustain check — filters pops (they don't sustain 250ms)
      // but still catches sustained lead-in groove noise
      if (rawRms <= threshold) {
        const heldFor = now - autoconnectState.detectingSince;
        logStateTransition('detecting', 'idle', rawRms, `dropped after ${heldFor}ms (needed ${AUTOCONNECT_DETECT_SUSTAIN_MS}ms)`);
        autoconnectState.state = 'idle';
        autoconnectState.detectingSince = null;
        emitAutoconnectState();
      } else if (now - autoconnectState.detectingSince >= AUTOCONNECT_DETECT_SUSTAIN_MS) {
        logStateTransition('detecting', 'connected', rawRms, `sustained ${AUTOCONNECT_DETECT_SUSTAIN_MS}ms`);
        autoconnectState.state = 'connected';
        autoconnectState.detectingSince = null;
        emitAutoconnectState();
        activateDefaultOutputs();
      }
      break;

    case 'connected':
      // Use SMOOTHED RMS — don't flip to silence on brief quiet passages
      // or between-track gaps. Hysteresis: only leave when well below threshold.
      if (smoothedRms <= threshold / 4) {
        logStateTransition('connected', 'silence', smoothedRms, `smoothed below stop threshold ${(threshold/4).toFixed(4)}`);
        autoconnectState.state = 'silence';
        autoconnectState.silenceSince = now;
        emitAutoconnectState();
      }
      break;

    case 'silence':
      // Use SMOOTHED RMS — don't flip back to connected on surface noise pops.
      // Surface noise has brief spikes but low average; music is sustained.
      if (smoothedRms > threshold) {
        logStateTransition('silence', 'connected', smoothedRms, `smoothed signal returned`);
        autoconnectState.state = 'connected';
        autoconnectState.silenceSince = null;
        emitAutoconnectState();
        // If outputs were manually cleared while in silence, re-activate defaults
        if (selectedOutputs.length === 0) {
          log.info('[autoconnect] outputs were cleared during silence; re-activating defaults');
          activateDefaultOutputs();
        }
      } else if (now - autoconnectState.silenceSince >= AUTOCONNECT_SILENCE_TIMEOUT_MS) {
        const silentFor = now - autoconnectState.silenceSince;
        logStateTransition('silence', 'idle', smoothedRms, `silent for ${Math.round(silentFor/1000)}s`);
        autoconnectState.state = 'idle';
        autoconnectState.silenceSince = null;
        emitAutoconnectState();
        deactivateOutputs();
      }
      break;
  }
}

function setAutoconnectState(newState) {
  if (newState === 'paused') {
    autoconnectState.state = 'paused';
    autoconnectState.detectingSince = null;
    autoconnectState.silenceSince = null;
    // Master kill switch — stop all outputs
    syncOutputs([]);
    io.emit('output', { ids: [] });
    emitAutoconnectState();
    console.log("Autoconnect: paused (all outputs stopped)");
  } else if (newState === 'listening') {
    autoconnectState.state = 'idle'; // Enter idle, let RMS detection handle the rest
    autoconnectState.detectingSince = null;
    autoconnectState.silenceSince = null;
    emitAutoconnectState();
    console.log("Autoconnect: armed and listening");
  }
}

// Hook RMS readings into autoconnect state machine and silence auto-off
function wireRmsMonitor() {
  rmsMonitor.on('rms', tickAutoconnect);
  rmsMonitor.on('rms', rms => {
    silenceAutoOff.handleRms(rms);
    idleAutoOff.handleRms(rms);
  });
}
wireRmsMonitor();

// =======================
// 4d) Turntable smart plug & silence auto-off
// =======================
// The turntable is plugged into a Matter smart plug commissioned onto
// BabelPod's own fabric (it stays paired with Apple Home — multi-admin).
// The OnOff attribute subscription reports every hardware state change,
// including ones made from Apple Home or the plug's physical button, and
// each one is broadcast to all clients as `turntablePower`.
let plugController = null;

// A plug is usable only once it's commissioned onto our fabric. Capability
// signaling (state.turntablePower) and all control gate on this, so the power
// UI stays hidden until a plug is set up.
function plugIsConfigured() {
  return !!plugController && plugController.isCommissioned();
}

// Readings arrive ~5-10 times a second. A longer gap means arecord stalled
// (the input watchdog restarts the service after 30 s); a stall is not
// evidence the turntable is idle, so the auto-off windows restart after one.
const RMS_STALL_GAP_MS = 5000;

const silenceAutoOff = new SilenceAutoOff({
  thresholdDb: config.autoOffSilenceThresholdDb,
  noiseFloorDb: config.autoOffNoiseFloorDb,
  durationMs: (config.autoOffSilenceMinutes || 20) * 60 * 1000,
  maxGapMs: RMS_STALL_GAP_MS,
  onTrigger: handleAutoOffTrigger
});

const idleAutoOff = new IdleAutoOff({
  thresholdDb: config.autoOffSilenceThresholdDb,
  durationMs: config.autoOffIdleMinutes * 60 * 1000,
  maxGapMs: RMS_STALL_GAP_MS,
  onTrigger: () => handleIdleAutoOffTrigger()
});

function buildTurntablePowerPayload() {
  return { on: plugController.isOn, reachable: plugController.isReachable };
}

function broadcastTurntablePower() {
  if (!plugIsConfigured()) return;
  io.emit('turntablePower', buildTurntablePowerPayload());
}

// Monitor for silence only when it can lead to an auto-off: feature enabled,
// a real input selected, and the plug actually on.
function updateAutoOffArming() {
  silenceAutoOff.configure({
    thresholdDb: config.autoOffSilenceThresholdDb,
    noiseFloorDb: config.autoOffNoiseFloorDb,
    durationMs: (config.autoOffSilenceMinutes || 20) * 60 * 1000
  });
  const armed = plugIsConfigured() && config.autoOffEnabled &&
    currentInput !== 'void' && plugController.isOn;
  if (armed !== silenceAutoOff.armed) log.info(`[auto-off] ${armed ? 'armed' : 'disarmed'}`);
  silenceAutoOff.setArmed(armed);

  idleAutoOff.configure({
    thresholdDb: config.autoOffSilenceThresholdDb,
    durationMs: config.autoOffIdleMinutes * 60 * 1000
  });
  // The idle timer starts when the plug is first learned to be on (and
  // reachable), which at startup is when the plug connects.
  const idleActive = idleLimitShouldBeActive({
    armed, idleEnabled: config.autoOffIdleEnabled, plugReachable: plugController?.isReachable
  });
  if (idleActive !== idleAutoOff.active) log.info(`[auto-off] idle limit ${idleActive ? 'armed' : 'disarmed'}`);
  idleAutoOff.setActive(idleActive);
}

// Returns whether the plug really went off; false makes the detector try again
// after another full window of silence.
async function handleAutoOffTrigger() {
  const minutes = config.autoOffSilenceMinutes || 20;
  log.info(`[auto-off] ${minutes} min of silence — powering turntable off`);
  const commandSucceeded = await applyTurntablePower(false);
  if (!commandSucceeded || plugController?.isOn) {
    log.warn('[auto-off] turntable is still on — will try again');
    return false;
  }
  io.emit('status', { message: `Turntable powered off after ${minutes} min of silence` });
  return true;
}

const handleIdleAutoOffTrigger = createIdleAutoOffTrigger({
  getMinutes: () => config.autoOffIdleMinutes,
  applyPower: applyTurntablePower,
  isPlugOn: () => plugController?.isOn,
  announce: message => io.emit('status', { message }),
  log
});

// Shared control core for turntable power. Socket.IO handlers gate on session
// ownership before calling this; internal automation (silence auto-off) calls
// it directly — the privileged channel that bypasses the owner lock without
// touching session ownership. The resulting `turntablePower` broadcast comes
// from the OnOff subscription, never synthesized from the command, so clients
// always see the real hardware state (self-correcting on failed commands).
// Resolves to whether the command succeeded; never rejects.
async function applyTurntablePower(on) {
  if (!plugIsConfigured()) {
    io.emit('serverError', { message: 'No turntable plug configured' });
    return false;
  }
  if (!plugController.isReachable) {
    io.emit('serverError', { message: 'Turntable plug is unreachable' });
    broadcastTurntablePower();
    return false;
  }
  try {
    await plugController.setPower(on);
    return true;
  } catch (e) {
    console.error("Error setting turntable plug power:", e);
    io.emit('serverError', { message: `Turntable plug error: ${e.message}` });
    broadcastTurntablePower();
    return false;
  }
}

// Build (lazily) the plug controller and wire its hardware-state change events.
function createPlugController() {
  const controller = new MatterPlugController({
    storagePath: path.join(DATA_DIR, '.matter-storage'),
    logLevel: matterLogLevelFromEnvironment(process.env),
    log
  });
  controller.on('change', ({ on, reachable }) => {
    log.info(`[plug] state changed: on=${on} reachable=${reachable}`);
    updateAutoOffArming();
    broadcastTurntablePower();
  });
  return controller;
}

// Commission a new plug at runtime from a pairing code (in-app setup). Owner is
// gated by the caller. Persists only the "configured" flag, never the code.
const plugSetupState = { controller: null, pairedButNotSaved: false };

async function commissionTurntablePlug(pairingCode) {
  if (plugIsConfigured()) throw new Error('A turntable plug is already configured');
  plugSetupState.controller = plugController;
  try {
    await commissionPlugAndSave(plugSetupState, {
      createController: createPlugController,
      pairingCode,
      saveFlag: () => persistConfigKeys({ turntablePlugEnabled: true })
    });
  } finally {
    plugController = plugSetupState.controller;
  }
  log.info(`[plug] commissioned via app: on=${plugController.isOn} reachable=${plugController.isReachable}`);
  updateAutoOffArming();
  broadcastTurntablePower();
}

// On boot, connect to an already-commissioned plug (credentials persist in
// .matter-storage). Supports the legacy file-based setup too: if enabled with a
// pairing code but not yet commissioned, commission from the configured code.
async function startTurntablePlug() {
  if (!config.turntablePlugEnabled) return; // no plug → matter.js never loads

  try {
    const alreadyCommissioned = await retryWithBackoff(async () => {
      plugController ??= createPlugController();
      const commissioned = await plugController.init();
      if (commissioned) await plugController.connect();
      return commissioned;
    }, {
      onFailure: (error, delayMs) => {
        log.error(`[plug] connection failed, retrying in ${delayMs / 1000}s: ${error.message}`);
        io.emit('serverError', { message: `Turntable plug connection failed: ${error.message}` });
      }
    });
    if (!alreadyCommissioned) {
      if (!config.turntablePlugPairingCode) {
        log.warn('[plug] enabled but not commissioned and no pairing code — awaiting in-app setup');
        return;
      }
      await plugController.commission(config.turntablePlugPairingCode);
    }
    log.info(`[plug] connected: on=${plugController.isOn} reachable=${plugController.isReachable}`);
    updateAutoOffArming();
    broadcastTurntablePower();
  } catch (e) {
    const reason = redactText(e.message, [config.turntablePlugPairingCode]);
    console.error("Turntable plug setup failed:", reason);
    io.emit('serverError', { message: `Turntable plug setup failed: ${reason}` });
  }
}
startTurntablePlug();

// =======================
// 5) Main audio duplicator
// =======================
const duplicator = new stream.PassThrough({ highWaterMark: 65536 });

// Software input gain sits between the RMS monitor and the duplicator, so
// autoconnect and silence auto-off keep measuring the raw line (their dBFS
// thresholds are calibrated on it), while every output hears the boosted audio.
// The meter (`inputLevel`) reads the signal after gain and only runs while a
// client is connected.
const inputGainStage = new InputGainTransform({
  onLevel: (level) => io.emit('inputLevel', level),
  shouldMeasureLevel: () => io.engine.clientsCount > 0
});
// A hand-edited config may hold anything; fall back to unity gain
config.inputGainDb = Number.isFinite(config.inputGainDb) ? normalizeInputGainDb(config.inputGainDb) : DEFAULT_INPUT_GAIN_DB;
inputGainStage.setGainDb(config.inputGainDb, { immediate: true });
inputGainStage.pipe(duplicator);

// A slider drag sends many setInputGain events: apply and broadcast each one,
// but write the config file only once the value has settled.
const inputGainSave = createDebouncedSave((inputGainDb) => {
  if (!persistConfigKeys({ inputGainDb })) io.emit('serverError', { message: 'Input gain could not be saved.' });
}, 500);

duplicator.pipe(fallbackSink);
duplicator.pipe(airtunes, { end: false }).on('error', e => {
  console.error("AirTunes piping error:", e);
  // Don't crash on AirTunes errors
});

// Handle duplicator errors
duplicator.on('error', e => {
  console.error("Duplicator stream error:", e);
});

// =======================
// 6) Current audio input
// =======================
let currentInput = "void";
let arecordInstance = null;
let inputGeneration = 0;
const CLEANUP_DELAY = 500;

util.inherits(FromVoid, stream.Readable);
function FromVoid() {
  if (!(this instanceof FromVoid)) return new FromVoid();
  stream.Readable.call(this);
}
FromVoid.prototype._read = function () { };
let inputStream = new FromVoid();
rmsMonitor.pipe(inputGainStage);
inputStream.pipe(rmsMonitor);

// Clean up current input, stop processes
function cleanupCurrentInput() {
  try {
    if (inputStream) {
      inputStream.unpipe(rmsMonitor);
      inputStream = null;
    }
    if (rmsMonitor) {
      rmsMonitor.unpipe(inputGainStage);
      inputGainStage.resetStream();
      rmsMonitor.removeAllListeners('rms');
    }
    if (arecordInstance) {
      try {
        arecordInstance.kill('SIGTERM');
        const instance = arecordInstance;
        setTimeout(() => {
          if (instance && !instance.killed) {
            log.warn('arecord did not terminate gracefully, force killing...');
            instance.kill('SIGKILL');
          }
        }, 2000);
      } catch (e) {
        console.error("Error killing arecord instance:", e);
      }
      arecordInstance = null;
    }
  } catch (e) {
    console.error("Error cleaning up input:", e);
  }
}

// Start arecord for a specific device
function startArecordForDevice(devId, isRetry = false) {
  if (devId === "void") return;

  const generation = ++inputGeneration;

  try {
    log.debug(`Starting arecord for device: ${devId}${isRetry ? ' (retry)' : ''}`);

    arecordInstance = spawn("arecord", [
      "-D", devId, "-t", "raw", "-c", "2", "-f", "S16_LE", "-r", "44100", "--buffer-size=131072"
    ]);

    inputStream = arecordInstance.stdout;
    inputStream.on('error', (error) => {
      console.error(`Error with input stream for ${devId}:`, error);
    });
    rmsMonitor = new RmsMonitorTransform();
    wireRmsMonitor();
    rmsMonitor.pipe(inputGainStage);
    inputStream.pipe(rmsMonitor);

    setupArecordHandlers(devId, generation);

    io.emit('input', { id: currentInput });
    io.emit('status', { message: `Input ${isRetry ? 'reconnected' : 'switched'} to ${currentInput}` });
    log.debug(`Successfully started arecord for device: ${devId}`);
  } catch (e) {
    console.error(`Failed to start arecord for device ${devId}:`, e);
    io.emit('serverError', { message: `Failed to start input: ${e.message}` });
  }
}

function exitForRestart(devId, reason) {
  log.error(`arecord failed for ${devId} (${reason}) — exiting for systemd restart`);
  io.emit('serverError', { message: `Input device failed — service will restart` });
  process.exit(1);
}

// Setup arecord process event handlers — tagged with generation so stale handlers are no-ops
function setupArecordHandlers(devId, generation) {
  if (!arecordInstance) return;

  arecordInstance.on('error', (error) => {
    if (generation !== inputGeneration) return;
    console.error(`Error with arecord process for ${devId}:`, error);
    io.emit('serverError', { message: `Input device error: ${error.message}` });
  });

  arecordInstance.stderr.on('data', (data) => {
    if (generation !== inputGeneration) return;
    const msg = data.toString();
    console.error(`arecord stderr for ${devId}:`, msg);

    if (msg.includes('Device or resource busy') || msg.includes('audio open error')) {
      log.warn(`Device busy for ${devId}; the service will exit and systemd will restart it`);
      return;
    }

    if (msg.includes('error') || msg.includes('failed')) {
      io.emit('serverError', { message: `Input error: ${msg.substring(0, 100)}` });
    }
  });

  arecordInstance.on('exit', (code, signal) => {
    if (generation !== inputGeneration) {
      log.debug(`Ignoring stale exit handler for ${devId} (generation ${generation}, current ${inputGeneration})`);
      return;
    }
    console.log(`arecord exited for ${devId} - code: ${code}, signal: ${signal}`);

    if (currentInput !== devId) return;

    exitForRestart(devId, `code=${code} signal=${signal}`);
  });
}

// =======================
// 7) Volume & outputs
// =======================
let volume = config.defaultVolume || 50;
let selectedOutputs = [];

// Per-output (per-speaker) volume — absolute gain 0-100 per output, keyed by
// stable uiId. Only AirPlay outputs support independent gain (local ALSA
// outputs have no software volume control), so only they carry a `volume`
// field. Like the master `volume`, this is runtime state and resets on restart.
let outputVolumes = {};

// Resolved per-output volume (integer 0-100), defaulting to the master volume.
function getOutputVolume(uiId) {
  return Math.round(outputVolumes[uiId] ?? volume);
}

// The master/group volume is the average of the selected outputs that support
// per-output volume (Apple's group-volume model). With nothing selected it
// falls back to the remembered `volume` level (used as the seed for newly
// selected outputs and reported in state).
function computeGroupVolume() {
  const members = selectedOutputs.filter(outputSupportsVolume);
  if (!members.length) return Math.round(volume);
  return Math.round(averageVolume(members.map(getOutputVolume)));
}

// Push an output's stored volume to its underlying AirPlay device(s). Only
// touches devices currently added to airtunes; the stored value still applies
// when the output is (re)selected later via syncOutputs.
function applyOutputVolume(uiId) {
  const unified = unifiedOutputs.find(u => u.uiId === uiId);
  if (!unified) return;
  const value = getOutputVolume(uiId);
  unified.devices.forEach(device => {
    if (!device.host || !device.port) return;
    const deviceKey = `${device.host}:${device.port}`;
    if (!activeAirPlayDevices.includes(deviceKey)) return;
    try {
      airplayVolumeSender.apply(deviceKey, value);
    } catch (e) {
      console.error(`Error setting volume for ${uiId}:`, e);
    }
  });
}

let availablePcmOutputs = [];
let availablePcmInputs = [];
let availableAirplayOutputs = [];
let unifiedOutputs = [];

// Scan for PCM devices. Runs every 10 s, so a missing sound card is logged
// once per change rather than as a stack trace on every scan.
let soundCardsWereMissing = false;
function scanPcmDevices() {
  try {
    const { outputs, inputs, soundCardsPresent } = readPcmDevices(fs.readFileSync);
    availablePcmOutputs = outputs;
    availablePcmInputs = inputs;
    if (!soundCardsPresent && !soundCardsWereMissing) {
      console.warn('No sound cards: /proc/asound/pcm does not exist');
    }
    soundCardsWereMissing = !soundCardsPresent;
  } catch (e) {
    console.error("Error scanning /proc/asound/pcm:", e);
    // Don't crash - just log and continue with empty lists
  }
}

// Build clean payloads for clients (strip server internals)
function buildCleanInputs() {
  const defInputs = [{ name: 'None', id: 'void' }];
  return defInputs.concat(availablePcmInputs)
    .map(i => ({ id: i.id, name: i.name }));
}

function buildCleanOutputs() {
  return unifiedOutputs.map(o => {
    const output = { id: o.uiId, name: o.name };
    // Capability by presence: only outputs that support independent gain
    // carry a `volume` field, which the client uses to enable per-speaker mode
    if (outputSupportsVolume(o.uiId)) output.volume = getOutputVolume(o.uiId);
    return output;
  });
}

// The paired-client list as one socket sees it: never a token or a hash.
function clientListFor(socket) {
  return clientTokenStore.listClients().map(({ id, label, createdAt, lastUsedAt }) => (
    { id, label, createdAt, lastUsedAt, isYou: id === socket.data.clientId }
  ));
}

// isYou differs per socket, so each gets its own copy of the list.
function emitClientsToAll() {
  for (const connectedSocket of io.sockets.sockets.values()) {
    connectedSocket.emit('clients', { clients: clientListFor(connectedSocket) });
  }
}

function buildStatePayload(socket) {
  const state = {
    version: 1,
    unitId,
    sessionOwner,
    inputs: buildCleanInputs(),
    outputs: buildCleanOutputs(),
    selectedInput: currentInput,
    selectedOutputs,
    volume: computeGroupVolume(),
    config: publicConfig(),
    autoconnectState: autoconnectState.state,
    inputGainDb: config.inputGainDb,
    clients: clientListFor(socket)
  };
  // Capability signaling: present only when a plug is commissioned — clients
  // show the turntable power control based on this field's presence
  if (plugIsConfigured()) {
    state.turntablePower = buildTurntablePowerPayload();
  }
  // Present only when this host can be rebooted from a client
  if (rebootCommand) state.canRebootHost = true;
  return state;
}

// Emit updates to clients
function updateAllOutputs() {
  unifiedOutputs = buildUnifiedOutputs(availablePcmOutputs, availableAirplayOutputs);
  io.emit('outputs', { outputs: buildCleanOutputs() });
}
function updateAllInputs() {
  io.emit('inputs', { inputs: buildCleanInputs() });
}

// Initial device scan - PCM enabled by default
// Set DISABLE_PCM=1 to disable PCM input/output device scanning for better performance
if (!process.env.DISABLE_PCM) {
  console.log("PCM device scanning enabled");
  scanPcmDevices();
  unifiedOutputs = buildUnifiedOutputs(availablePcmOutputs, availableAirplayOutputs);
  // Auto-select input on startup: prefer config default, then first available
  if (currentInput === "void" && availablePcmInputs.length > 0) {
    const { inputId: configuredInput, configuredInputUnavailable } =
      resolveDefaultInputId(config.defaultInputId, availablePcmInputs);
    if (configuredInputUnavailable) {
      console.warn(`Default input ${config.defaultInputId} is not available (Bluetooth input has been removed); using ${configuredInput}`);
    }
    console.log("Auto-selecting input:", configuredInput);
    cleanupCurrentInput();
    currentInput = configuredInput;
    startArecordForDevice(configuredInput, false);
  }
  // Rescan periodically and notify clients when devices appear or disappear
  setInterval(() => {
    const before = JSON.stringify([availablePcmInputs, availablePcmOutputs]);
    scanPcmDevices();
    if (JSON.stringify([availablePcmInputs, availablePcmOutputs]) !== before) {
      updateAllInputs();
      updateAllOutputs();
    }
  }, 10000);
} else {
  console.log("PCM device scanning disabled via DISABLE_PCM environment variable");
}

// =======================
// 8) AirPlay + BabelPod Discovery
// =======================
// Use dnssd2 for better service change/down event handling
let browser = dnssd.Browser(dnssd.tcp('airplay'));
let airplayChurnCount = 0;
setInterval(() => {
  if (airplayChurnCount > 10) {
    log.warn(`[mdns] High AirPlay device churn: ${airplayChurnCount} events in the last 5 minutes`);
  }
  airplayChurnCount = 0;
}, 300000);

// serviceUp and serviceChanged share the same upsert logic; only notify
// clients when the device list actually changed.
function upsertAirplayDevice(data, eventName) {
  airplayChurnCount++;
  try {
    const devicesBefore = availableAirplayOutputs;
    const { devices, change, service, previousHost, gainedStereo } =
      applyAirplayAnnouncement(availableAirplayOutputs, data, activeAirPlayDevices);
    availableAirplayOutputs = devices;
    if (change === 'added') {
      console.log(`AirPlay device discovered: ${service.name} at ${service.host}:${service.port}`);
    } else if (change === 'moved') {
      console.log(`AirPlay device ${service.name} moved from ${previousHost} to ${service.host}`);
    } else if (change === 'updated') {
      if (gainedStereo) log.info(`AirPlay device ${service.name} gained stereo pair name: ${service.stereo}`);
      console.log(`AirPlay device updated: ${service.name} at ${service.host}:${service.port}`);
    }
    if (change === 'added' || change === 'moved' || change === 'updated') updateAllOutputs();
    airplaySessionSupervisor.addressesChanged(devicesBefore, availableAirplayOutputs);
  } catch (e) {
    console.error(`Error processing mDNS ${eventName}:`, e);
  }
}

browser.on('serviceUp', data => upsertAirplayDevice(data, 'serviceUp'));
browser.on('serviceChanged', data => upsertAirplayDevice(data, 'serviceChanged'));

browser.on('serviceDown', data => {
  airplayChurnCount++;
  try {
    if (browserRestarting) return;
    const { devices, removed } = applyAirplayGoodbye(availableAirplayOutputs, data);
    availableAirplayOutputs = devices;
    if (removed) {
      const { name, host, port } = removed;
      console.log(`AirPlay device removed: ${name} at ${host}:${port}`);

      // Stop streaming to the removed device
      const deviceKey = `${host}:${port}`;
      if (activeAirPlayDevices.includes(deviceKey)) {
        try {
          stopAirplayDeviceAndForget(deviceKey);
        } catch (e) {
          console.error(`Error stopping removed AirPlay device ${deviceKey}:`, e);
        }
        activeAirPlayDevices = activeAirPlayDevices.filter(k => k !== deviceKey);
      }

      updateAllOutputs();

      // A stereo pair that lost a member while the other plays on becomes that member
      selectedOutputs.filter(id => id.startsWith('airpair:') && !unifiedOutputs.some(o => o.uiId === id)).forEach(pairId => {
        const remaining = availableAirplayOutputs.find(({ stereo, host, port }) =>
          stereo === pairId.slice('airpair:'.length) && activeAirPlayDevices.includes(`${host}:${port}`));
        if (!remaining) return;
        keepRemainingMember(pairId, remaining);
        io.emit('serverError', { message: memberDroppedOutMessage(name, remaining.name) });
      });

      // Remove offline devices from selectedOutputs
      const validIds = new Set(unifiedOutputs.map(o => o.uiId));
      const cleanedOutputs = selectedOutputs.filter(id => validIds.has(id));
      if (cleanedOutputs.length !== selectedOutputs.length) {
        selectedOutputs = cleanedOutputs;
        io.emit('output', { ids: selectedOutputs });
      }
    }
  } catch (e) {
    console.error("Error processing mDNS serviceDown:", e);
  }
});

browser.on('error', (error) => {
  console.error("mDNS browser error:", error);
  // Continue operating even if mDNS has issues
});

// Start the browser
browser.start();

let browserRestarting = false;
function restartAirplayDiscovery(reason) {
  log.info(`[mdns] Restarting discovery (${reason})`);
  browserRestarting = true;
  try {
    browser.stop();
  } catch (e) {
    console.error("Error stopping mDNS browser:", e);
  }
  setTimeout(() => {
    try {
      browser.start();
    } catch (e) {
      console.error("Error starting mDNS browser:", e);
    }
    browserRestarting = false;
  }, 1000);
}

// Cold-boot mDNS race: TXT records (including gpn for stereo pairs) may not
// be resolved on initial serviceUp when the network is still warming up.
// One-time restart after initial discovery settles to re-resolve with warm network.
setTimeout(() => {
  const hasMissingPairData = availableAirplayOutputs.some(d => d.stereo === null);
  if (hasMissingPairData) restartAirplayDiscovery('refresh TXT records, stereo pair data missing');
}, 10000);

// Discovery that finds nothing at all (browser started before the network was
// usable, or died later) is restarted by the watchdog until devices appear.
const discoveryWatchdog = new DiscoveryWatchdog({
  getDeviceCount: () => availableAirplayOutputs.length,
  restartDiscovery: restartAirplayDiscovery,
  log
});
discoveryWatchdog.start();

// ============ Advertise BabelPod service
let advertise = null;
const advertisedName = () => config.displayName || hostname().replace('.local', '');
// BABELPOD_DISABLE_MDNS_ADVERTISE=1 (tests and development) skips only this
// advertisement, so a test server is not announced on the LAN; AirPlay
// discovery still runs. Any other value, or none, advertises as usual.
const advertisingDisabled = isAdvertisingDisabled(process.env.BABELPOD_DISABLE_MDNS_ADVERTISE);
function advertiseService() {
  if (advertisingDisabled) return;
  try {
    const p = Number(process.env.BABEL_PORT || 3000);
    advertise = mdns.createAdvertisement(mdns.tcp('babelpod'), p, {
      name: advertisedName(),
      txt: babelpodTxtRecord({ unitId, authMode: config.authMode })
    });
    log.debug("Advertising BabelPod service:", advertise);
    advertise.start();
  } catch (err) {
    console.log("Error advertising BabelPod service:", err);
  }
}
// Renames the running advertisement rather than stopping it and starting another
// (see lib/babelpodAdvertisement.js); starts one if none is running.
function renameAdvertisedService() {
  try {
    if (!renameAdvertisement(advertise, advertisedName())) advertiseService();
  } catch (err) {
    log.error("Error renaming the advertisement:", err);
  }
}
// Changes only the TXT record of the running advertisement (see lib/babelpodAdvertisement.js).
function updateAdvertisementTxtRecord() {
  try {
    if (updateAdvertisedTxtRecord(advertise, babelpodTxtRecord({ unitId, authMode: config.authMode }))) {
      log.info(`[mdns] Advertising auth=${advertise.options.txt.auth}`);
    }
  } catch (err) {
    log.error("Error updating the advertisement's TXT record:", err);
  }
}
if (advertisingDisabled) log.info('[mdns] Not advertising _babelpod._tcp (BABELPOD_DISABLE_MDNS_ADVERTISE=1)');
else advertiseService();

// =======================
// 9) Sync outputs
//    (add/remove from duplicator)
// =======================
// Start the session to one receiver of an output.
function startAirplayDevice(ud, device) {
  try {
    const deviceKey = `${device.host}:${device.port}`;
    const airplay2 = config.airplay2Enabled !== false && airplaySupportsTransientPairing(device.txt);
    airtunes.add(device.host, {
      port: device.port,
      volume: startingAirplayVolume(getOutputVolume(ud.uiId)), // never above the stored level; see lib/airplayVolume.js
      stereo: !!device.isStereo,
      name: config.displayName, // shown in AirPlay receiver prompts (e.g. macOS)
      airplay2,
      txt: device.txt
    });
    console.log(`AirPlay ${airplay2 ? 'AirPlay 2' : 'RAOP'} session to ${ud.name} (${deviceKey})`);
    // Track active AirPlay devices
    if (!activeAirPlayDevices.includes(deviceKey)) {
      activeAirPlayDevices.push(deviceKey);
    }
  } catch (e) {
    console.error(`Error adding AirPlay device ${device.host}:${device.port}:`, e);
    io.emit('serverError', { message: `AirPlay error: ${e.message}` });
  }
}

function syncOutputs(newSelected) {
  try {
    const old = selectedOutputs.slice();
    selectedOutputs = newSelected.slice();

    const removed = old.filter(r => !selectedOutputs.includes(r));
    const added = selectedOutputs.filter(a => !old.includes(a));

    // Remove old outputs
    removed.forEach(rid => {
      try {
        if (rid.startsWith("plughw:")) {
          for (let i = activeLocalOutputs.length - 1; i >= 0; i--) {
            if (activeLocalOutputs[i].id === rid) {
              const p = activeLocalOutputs[i];
              try {
                duplicator.unpipe(p.process.stdin);
                p.process.kill();
              } catch (e) {
                console.error(`Error stopping local output ${rid}:`, e);
              }
              activeLocalOutputs.splice(i, 1);
            }
          }
        } else if (rid.startsWith("air:") || rid.startsWith("airpair:")) {
          airplaySessionSupervisor.selectionChanged(rid);
          const ud = unifiedOutputs.find(u => u.uiId === rid);
          if (ud) {
            ud.devices.forEach(d => {
              if (d.host && d.port) {
                try {
                  const deviceKey = `${d.host}:${d.port}`;
                  stopAirplayDeviceAndForget(deviceKey);
                  // Remove from active AirPlay devices
                  activeAirPlayDevices = activeAirPlayDevices.filter(k => k !== deviceKey);
                  settlePendingAirplayHosts();
                } catch (e) {
                  console.error(`Error stopping AirPlay device ${d.host}:${d.port}:`, e);
                }
              }
            });
          }
        }
      } catch (e) {
        console.error(`Error removing output ${rid}:`, e);
      }
    });

    // Add new outputs
    added.forEach(aid => {
      try {
        if (aid === "void") return;
        if (aid.startsWith("plughw:")) {
          const child = spawn("aplay", [
            "-D", aid,
            "-c", "2",
            "-f", "S16_LE",
            "-r", "44100"
          ]);
          
          // Deselecting takes an output off activeLocalOutputs before killing
          // it (and shutdown exits first), so one still listed stopped by itself.
          // The first call takes it off, so the output is turned off only once.
          const turnOffIfUnexpected = (reason, whatHappened) => {
            try { duplicator.unpipe(child.stdin); } catch (e) { /* already gone */ }
            const unexpected = activeLocalOutputs.some(o => o.process === child);
            activeLocalOutputs = activeLocalOutputs.filter(o => o.process !== child);
            if (!unexpected) return;
            log.warn(`aplay for ${aid} ${whatHappened} (${reason})`);
            // Not restarted: the output is turned off and the user selects it again
            const output = unifiedOutputs.find(o => o.uiId === aid);
            const name = sanitizeSpeakerName(output ? output.name.replace(/ - Output$/, '') : aid);
            io.emit('serverError', { message: `${name} ${whatHappened} and was turned off` });
            deselectOutput(aid);
          };

          // A failed spawn (no aplay binary) emits 'error' and 'close', never 'exit'
          child.on('error', (error) => {
            console.error(`Error with aplay process for ${aid}:`, error);
            if (child.pid === undefined) {
              turnOffIfUnexpected(error.message, 'could not be started');
            } else {
              io.emit('serverError', { message: `Local output error: ${error.message}` });
            }
          });
          
          child.stderr.on('data', (data) => {
            console.error(`aplay stderr for ${aid}:`, data.toString());
          });
          
          child.on('exit', (code, signal) => {
            turnOffIfUnexpected(`code=${code} signal=${signal}`, 'stopped unexpectedly');
          });
          
          duplicator.pipe(child.stdin).on('error', (e) => {
            console.error(`Error piping to local output ${aid}:`, e);
          });
          activeLocalOutputs.push({ id: aid, process: child });
        } else if (aid.startsWith("air:") || aid.startsWith("airpair:")) {
          const ud = unifiedOutputs.find(u => u.uiId === aid);
          if (!ud) return;
          // Seed a starting volume (master is a sensible default) so the
          // output keeps a stable per-output level once selected
          if (outputVolumes[aid] === undefined) outputVolumes[aid] = volume;
          airplaySessionSupervisor.selectionChanged(aid);
          airplaySessionSupervisor.startOutput(ud);
        }
      } catch (e) {
        console.error(`Error adding output ${aid}:`, e);
        io.emit('serverError', { message: `Error adding output: ${e.message}` });
      }
    });
    
    // Apply each selected output's own per-output volume to its device(s)
    try {
      selectedOutputs.forEach(uiId => {
        if (outputSupportsVolume(uiId)) applyOutputVolume(uiId);
      });
    } catch (e) {
      console.error("Error setting AirTunes volume:", e);
    }
  } catch (e) {
    console.error("Error in syncOutputs:", e);
    io.emit('serverError', { message: `Output sync error: ${e.message}` });
  }
}

// =======================
// 10) Express routes
// =======================
app.get('/', (req, res) => {
  res.sendFile(__dirname + '/index.html');
});

app.use(createPairingRouter({
  clientTokenStore, pairingWindow, authMode: () => config.authMode, log, onClientCreated: emitClientsToAll
}));

// =======================
// 11) Socket.IO events
// =======================
// Host reboot, requested from a client's settings (owner only). Enabled on
// Linux, where the Pi's service user has passwordless sudo, or wherever
// BABEL_REBOOT_COMMAND is set (tests point it at a harmless command). Setting it
// to an empty string turns reboot off (the firmware image, which has no sudo).
const rebootCommand = process.env.BABEL_REBOOT_COMMAND !== undefined
  ? (process.env.BABEL_REBOOT_COMMAND || null)
  : (process.platform === 'linux' ? 'sudo -n systemctl reboot' : null);
let rebootInProgress = false;

function rebootHost() {
  if (!rebootCommand || rebootInProgress) return;
  rebootInProgress = true;
  console.log("Rebooting host on client request");
  io.emit('status', { message: `Restarting ${config.displayName}…` });
  // Release AirPlay receivers first so they aren't left holding a dead session
  syncOutputs([]);
  io.emit('output', { ids: [] });
  setTimeout(() => {
    const child = spawn('/bin/sh', ['-c', rebootCommand], { stdio: 'ignore' });
    const fail = reason => {
      rebootInProgress = false;
      console.error(`Reboot failed: ${reason}`);
      io.emit('serverError', { message: `Restart failed: ${reason}` });
    };
    child.on('error', error => fail(error.message));
    child.on('exit', code => { if (code !== 0) fail(`reboot command exited with code ${code}`); });
  }, 1000);
}

let sessionOwner = null;

// After auth is turned on, every connection that is not a paired client is
// dropped; reconnecting then gets connect_error 'unauthorized'.
function disconnectUnpairedSockets() {
  const unpairedSockets = [...io.sockets.sockets.values()]
    .filter((connectedSocket) => !isPairedClient(connectedSocket.data.clientId, clientTokenStore));
  unpairedSockets.forEach((connectedSocket) => connectedSocket.disconnect(true));
  log.info(`Authentication turned on; disconnected ${unpairedSockets.length} unpaired connection(s)`);
}

io.on('connection', socket => {
  log.info(`Client connected: ${socket.id} (${io.sockets.sockets.size} total)`);

  if (!sessionOwner) {
    sessionOwner = socket.id;
    io.emit('session', { owner: sessionOwner });
  }

  socket.on('takeover', () => {
    console.log("User takeover:", socket.id);

    if (sessionOwner !== socket.id) {
      sessionOwner = socket.id;
      io.emit('session', { owner: sessionOwner });
    }
  });

  socket.emit('state', buildStatePayload(socket));

  socket.on('setInput', (data) => {
    const devId = data?.id;
    if (!devId) return;
    console.log("Switching input to:", devId);

    if (socket.id !== sessionOwner) return;

    try {
      cleanupCurrentInput();
      currentInput = devId;
      updateAutoOffArming();

      if (devId === "void") {
        inputGeneration++;
        inputStream = new FromVoid();
        rmsMonitor = new RmsMonitorTransform();
        wireRmsMonitor();
        rmsMonitor.pipe(inputGainStage);
        inputStream.pipe(rmsMonitor);
        io.emit('input', { id: currentInput });
        io.emit('status', { message: `Input switched to ${currentInput}` });
      } else {
        setTimeout(() => {
          startArecordForDevice(devId, false);
        }, CLEANUP_DELAY);
      }

    } catch (e) {
      console.error("Error switching input:", e);
      io.emit('serverError', { message: `Failed to switch input: ${e.message}` });
    }
  });

  socket.on('setOutput', (data) => {
    const outs = data?.ids;
    if (!Array.isArray(outs)) return;
    console.log("Switching output to:", outs);

    if (socket.id !== sessionOwner) return;
    try {
      // Choosing a speaker again is a fresh attempt
      outs.forEach(id => failedAirplayOutputs.clear(id));
      syncOutputs(outs);
      io.emit('output', { ids: outs });
      // Selection changed the group membership — refresh the master (group average)
      volume = computeGroupVolume();
      io.emit('volume', { value: volume });
      io.emit('status', { message: `Outputs updated` });
    } catch (e) {
      console.error("Error switching output:", e);
      io.emit('serverError', { message: `Failed to switch output: ${e.message}` });
    }
  });

  socket.on('setVolume', (data) => {
    const vol = data?.value;
    if (typeof vol !== 'number' || !Number.isFinite(vol)) return;
    log.debug("Changing output volume to:", vol);

    if (socket.id !== sessionOwner) return;
    try {
      const target = Math.round(clampVolume(vol));
      // Apple-style group volume: shift every selected per-output speaker by the
      // delta needed to move the group average to `target`, preserving the
      // relative balance between speakers (rather than flattening them all to
      // the same number). Each shifted speaker broadcasts its new outputVolume.
      const members = selectedOutputs.filter(outputSupportsVolume);
      if (members.length) {
        const shifted = applyGroupVolume(members.map(getOutputVolume), target);
        members.forEach((uiId, i) => {
          outputVolumes[uiId] = shifted[i];
          applyOutputVolume(uiId);
          io.emit('outputVolume', { id: uiId, value: shifted[i] });
        });
        volume = computeGroupVolume(); // true group average after any rail clamping
      } else {
        volume = target; // no per-output speakers — just remember the level
      }
      io.emit('volume', { value: volume });
    } catch (e) {
      console.error("Error changing volume:", e);
      io.emit('serverError', { message: `Failed to change volume: ${e.message}` });
    }
  });

  socket.on('setOutputVolume', (data) => {
    const id = data?.id;
    const rawValue = data?.value;
    if (typeof id !== 'string' || typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return;

    if (socket.id !== sessionOwner) return;
    // Ignore unknown outputs or ones that don't support independent volume
    if (!outputSupportsVolume(id) || !unifiedOutputs.some(u => u.uiId === id)) return;

    try {
      const value = Math.round(clampVolume(rawValue));
      outputVolumes[id] = value;
      applyOutputVolume(id);
      io.emit('outputVolume', { id, value });
      // Changing one speaker moves the group average — keep master in sync
      if (selectedOutputs.includes(id)) {
        volume = computeGroupVolume();
        io.emit('volume', { value: volume });
      }
    } catch (e) {
      console.error("Error changing output volume:", e);
      io.emit('serverError', { message: `Failed to change output volume: ${e.message}` });
    }
  });

  socket.on('setInputGain', (data) => {
    const db = data?.db;
    if (typeof db !== 'number' || !Number.isFinite(db)) return;
    if (socket.id !== sessionOwner) return;
    const inputGainDb = normalizeInputGainDb(db);
    inputGainStage.setGainDb(inputGainDb);
    config.inputGainDb = inputGainDb; // state reflects it before the file is written
    inputGainSave.schedule(inputGainDb);
    io.emit('inputGain', { db: inputGainDb });
  });

  socket.on('setConfig', (data) => {
    if (socket.id !== sessionOwner) return;
    if (!data || typeof data !== 'object') return;

    logRedacted(log, "Updating config:", data);
    const oldDisplayName = config.displayName;
    const oldAuthMode = config.authMode;

    // Only allow known fields
    const allowedFields = [
      'displayName', 'defaultInputId', 'defaultOutputIds', 'defaultVolume', 'defaultOutputVolumes',
      'autoconnectEnabled', 'autoconnectThreshold', 'allowedHosts',
      'autoOffEnabled', 'autoOffSilenceThresholdDb', 'autoOffNoiseFloorDb', 'autoOffSilenceMinutes',
      'autoOffIdleEnabled', 'autoOffIdleMinutes'
    ];
    const filtered = {};
    for (const key of allowedFields) {
      if (key in data) filtered[key] = data[key];
    }
    // Sanitize the per-default-speaker volume map (clamp/round, drop malformed)
    if ('defaultOutputVolumes' in filtered) {
      filtered.defaultOutputVolumes = sanitizeDefaultOutputVolumes(filtered.defaultOutputVolumes);
    }

    // Drop anything invalid (see validConfigSettings), keeping the previous value
    const validSettings = validConfigSettings(filtered, config);
    const rejectedKeys = [];
    for (const key of VALIDATED_CONFIG_KEYS) {
      if (key in filtered && !(key in validSettings)) {
        delete filtered[key];
        rejectedKeys.push(key);
      }
    }

    // allowedHosts must be an array of strings; ignore anything else
    if ('allowedHosts' in filtered) {
      const allowedHosts = normalizeAllowedHosts(filtered.allowedHosts);
      if (allowedHosts === null) {
        delete filtered.allowedHosts;
        rejectedKeys.push('allowedHosts');
      } else {
        filtered.allowedHosts = allowedHosts;
      }
    }

    // Only a paired client, still paired now (not just at its handshake), may
    // change authMode: a tokenless connection must never lock the owner out.
    if ('authMode' in data) {
      if (!isPairedClient(socket.data.clientId, clientTokenStore)) {
        rejectedKeys.push('authModeNeedsPairing');
      } else if (!AUTH_MODES.includes(data.authMode)) {
        rejectedKeys.push('authMode');
      } else {
        filtered.authMode = data.authMode;
      }
    }

    const rejectionMessage = rejectedSettingsMessage(rejectedKeys);
    if (rejectionMessage) socket.emit('serverError', { message: rejectionMessage });
    if (rejectionMessage && Object.keys(filtered).length === 0) {
      // Nothing to save: only the sender's controls need to snap back
      socket.emit('config', publicConfig());
      return;
    }

    if (!saveConfig(filtered)) {
      io.emit('serverError', { message: 'Failed to save settings' });
      return;
    }
    updateAutoOffArming();

    if (config.displayName !== oldDisplayName) renameAdvertisedService();
    if (config.authMode !== oldAuthMode) updateAdvertisementTxtRecord();

    io.emit('status', { message: 'Settings saved' });

    if (config.authMode === 'required' && oldAuthMode !== 'required') {
      disconnectUnpairedSockets();
    }
  });

  // Removes a paired client. In 'required' mode only a paired owner may (checked
  // now, not at its handshake), and the client's connections are dropped, which
  // releases session ownership through the disconnect handler below. In 'off'
  // mode any owner may, so an unpaired owner can clear a full list; the client's
  // connections stay up but are no longer paired.
  socket.on('revokeClient', (data) => {
    if (socket.id !== sessionOwner) return;
    if (config.authMode === 'required' && !isPairedClient(socket.data.clientId, clientTokenStore)) {
      socket.emit('serverError', { message: 'Pair this device before removing paired clients.' });
      return;
    }
    const id = data?.id;
    if (typeof id !== 'string' || id.length === 0) {
      socket.emit('serverError', { message: 'Choose a paired client to remove.' });
      return;
    }
    let revoked;
    try {
      revoked = clientTokenStore.revokeClient(id); // logs the label and id
    } catch (error) {
      log.error(`Could not revoke paired client ${id}: ${error.message}`);
      socket.emit('serverError', { message: 'The client could not be removed.' });
      return;
    }
    if (!revoked) {
      socket.emit('serverError', { message: 'That client is no longer paired.' });
      return;
    }
    const revokedSockets = [...io.sockets.sockets.values()].filter((connectedSocket) => connectedSocket.data.clientId === id);
    for (const revokedSocket of revokedSockets) {
      if (config.authMode === 'required') revokedSocket.disconnect(true);
      else delete revokedSocket.data.clientId;
    }
    emitClientsToAll();
  });

  socket.on('rebootHost', () => {
    if (socket.id !== sessionOwner) return;
    rebootHost();
  });

  socket.on('setTurntablePower', (data) => {
    const on = data?.on;
    if (typeof on !== 'boolean') return;
    if (socket.id !== sessionOwner) return;

    console.log("Setting turntable power:", on);
    applyTurntablePower(on);
  });

  // In-app plug setup: commission a Matter plug from a pairing code at runtime
  // (no restart). Owner-gated. On success the `turntablePower` broadcast makes
  // the power control appear (capability by presence); on failure a serverError
  // is sent and the plug stays unconfigured.
  socket.on('setupTurntablePlug', (data) => {
    if (socket.id !== sessionOwner) return;
    const pairingCode = typeof data?.pairingCode === 'string' ? data.pairingCode.trim() : '';
    if (!pairingCode) {
      io.emit('serverError', { message: 'A pairing code is required' });
      return;
    }
    if (plugIsConfigured()) {
      io.emit('serverError', { message: 'A turntable plug is already configured' });
      return;
    }
    io.emit('status', { message: 'Commissioning turntable plug… this can take up to a minute' });
    commissionTurntablePlug(pairingCode)
      .then(() => io.emit('status', { message: 'Turntable plug commissioned' }))
      .catch(e => {
        const reason = redactText(e.message, [pairingCode]);
        console.error("Plug commissioning failed:", reason);
        io.emit('serverError', { message: `Plug setup failed: ${reason}` });
      });
  });

  socket.on('setAutoconnect', (data) => {
    if (socket.id !== sessionOwner) return;
    const newState = data?.state;
    if (newState !== 'listening' && newState !== 'paused') return;

    console.log("Setting autoconnect state:", newState);
    setAutoconnectState(newState);
  });

  socket.on('disconnect', () => {
    log.info(`Client disconnected: ${socket.id} (${io.sockets.sockets.size} remaining)`);

    if (socket.id === sessionOwner) {
      sessionOwner = null;
      // If exactly one client remains, auto-assign ownership
      const remaining = io.sockets.sockets;
      if (remaining.size === 1) {
        const [onlyClient] = remaining.values();
        sessionOwner = onlyClient.id;
        console.log("Auto-assigned ownership to sole remaining client:", sessionOwner);
      }
      io.emit('session', { owner: sessionOwner });
    }
  });
});

// =======================
// 12) Start server
// =======================
let PORT = process.env.BABEL_PORT || 3000;
server.listen(PORT, () => {
  console.log("Babelpod listening on port:", PORT);
  log.info(`[startup] node=${process.version} pid=${process.pid} platform=${process.platform} arch=${process.arch}`);
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const total = meminfo.match(/MemTotal:\s+(\d+)/);
    const available = meminfo.match(/MemAvailable:\s+(\d+)/);
    const cma = meminfo.match(/CmaTotal:\s+(\d+)/);
    log.info(`[startup] mem_total=${total ? Math.round(parseInt(total[1]) / 1024) : '?'}MB mem_avail=${available ? Math.round(parseInt(available[1]) / 1024) : '?'}MB cma=${cma ? Math.round(parseInt(cma[1]) / 1024) : '?'}MB`);
  } catch (_) {}
});

// =======================
// 13) Global error handlers
// =======================
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  try {
    io.emit('serverError', { message: 'Server encountered an unexpected error — restarting' });
  } catch (e) { /* socket may be dead */ }
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  io.emit('serverError', { message: 'Server encountered an unexpected error' });
});

// Graceful shutdown
function shutdownGracefully() {
  console.log("\nShutting down gracefully...");
  inputGainSave.flush();
  try {
    clientTokenStore.flush();
  } catch (error) {
    console.error("Error saving paired clients:", error.message);
  }
  cleanupCurrentInput();
  activeLocalOutputs.forEach(o => {
    try {
      o.process.kill();
    } catch (e) {
      console.error("Error killing local output:", e);
    }
  });
  process.exit(0);
}

process.on('SIGINT', shutdownGracefully);
process.on('SIGTERM', shutdownGracefully);