/*
  Smart plug control for the turntable outlet.

  MatterPlugController commissions a single Matter smart plug onto BabelPod's
  own fabric (multi-admin — the plug stays paired with Apple Home) and exposes
  a small interface so the mechanism stays swappable:

    await controller.init()           — lazy-load matter.js, start the controller
                                        (idempotent); returns whether a plug is
                                        already commissioned
    controller.isCommissioned()       — is a plug commissioned onto our fabric?
    await controller.commission(code) — commission a new plug from a manual
                                        pairing code (runtime, no restart)
    await controller.connect()        — connect to the commissioned plug and
                                        subscribe to its OnOff attribute
    await controller.setPower(bool)   — send OnOff On/Off command
    controller.isOn                   — last reported hardware state
    controller.isReachable            — node online + subscription healthy
    controller.on('change', {on, reachable} => ...) — fired on every hardware
      state or reachability change, including changes made from Apple Home or
      the plug's physical button (OnOff attribute subscription)
    await controller.stop()

  matter.js is loaded lazily inside init() so servers without a configured plug
  never pay its memory cost (important on the Pi Zero's 512MB).

  Commissioning is a one-time step: in Apple Home open the plug, "Turn On
  Pairing Mode" to get a fresh setup code, then commission with that code
  (from the app's settings, or a code in babelpod.config.json). Fabric
  credentials persist in the storage directory, so the code is only needed once.
*/

const { EventEmitter } = require('events');

const ONOFF_CLUSTER_ID = 6; // Matter OnOff cluster (0x0006)
const REFRESH_INTERVAL_MS = 5 * 60000;
const REFRESH_TIMEOUT_MS = 30000;

// matter.js logs at DEBUG by default; follow BabelPod's LOG_LEVEL (default info)
// so the journal isn't flooded with MessageExchange lines.
function matterLogLevel(level) {
  const normalized = String(level || 'info').toLowerCase();
  return ['debug', 'info', 'warn', 'error'].includes(normalized) ? normalized : 'info';
}

// matter.js's own debug output can include commissioning material that BabelPod's
// redaction never sees, so LOG_LEVEL=debug does not raise it: only the explicit
// MATTER_LOG_LEVEL does. LOG_LEVEL can still quiet it (warn, error).
function matterLogLevelFromEnvironment(environment) {
  if (environment.MATTER_LOG_LEVEL) return matterLogLevel(environment.MATTER_LOG_LEVEL);
  const level = matterLogLevel(environment.LOG_LEVEL);
  return level === 'warn' || level === 'error' ? level : 'info';
}

class MatterPlugController extends EventEmitter {
  constructor({ storagePath, log = console, logLevel } = {}) {
    super();
    this.logLevel = logLevel;
    this.storagePath = storagePath;
    this.log = log;
    this.isOn = false;
    this.isReachable = false;
    this.controller = null;
    this.node = null;
    this.onOffClient = null;
    this.OnOffCluster = null;
    this.matter = null; // cached lazy imports
    this.initializing = null;
    this.refreshing = null;
    this.refreshTimer = null;
  }

  // Apple Home shows codes with dashes (XXXX-XXX-XXXX); the codec wants digits.
  static normalizePairingCode(code) {
    return code ? String(code).replace(/\D/g, '') : '';
  }

  updateState({ on, reachable }) {
    let changed = false;
    if (typeof on === 'boolean' && on !== this.isOn) {
      this.isOn = on;
      changed = true;
    }
    if (typeof reachable === 'boolean' && reachable !== this.isReachable) {
      this.isReachable = reachable;
      changed = true;
    }
    if (changed) this.emit('change', { on: this.isOn, reachable: this.isReachable });
  }

  // Lazy-load matter.js and start the controller. Idempotent, and retryable
  // after a failure. Returns whether a plug is already commissioned onto our
  // fabric.
  async init() {
    if (!this.controller) {
      this.initializing ??= this.startController().finally(() => { this.initializing = null; });
      await this.initializing;
    }
    return this.controller.isCommissioned();
  }

  async startController() {
    const { Environment } = await import('@matter/main');
    const { GeneralCommissioning, OnOff } = await import('@matter/main/clusters');
    const { ManualPairingCodeCodec } = await import('@matter/main/types');
    const { CommissioningController } = await import('@project-chip/matter.js');
    const { NodeStates } = await import('@project-chip/matter.js/device');
    const { Logger } = await import('@matter/main');
    Logger.level = matterLogLevel(this.logLevel);
    this.matter = { GeneralCommissioning, ManualPairingCodeCodec, NodeStates };
    this.OnOffCluster = OnOff.Complete;

    const environment = Environment.default;
    if (this.storagePath) environment.vars.set('storage.path', this.storagePath);
    // matter.js would otherwise trap SIGUSR2 (a diagnostics dump to the log),
    // which opens the pairing window here, and SIGINT/SIGTERM, which index.js
    // already handles before matter's listeners would run.
    environment.vars.set('runtime.signals', false);

    const controller = new CommissioningController({
      environment: { environment, id: 'babelpod-turntable-plug' },
      autoConnect: false,
      adminFabricLabel: 'BabelPod'
    });
    try {
      await controller.start();
    } catch (error) {
      // Release the storage lock so a retry can start cleanly
      try { await controller.close(); } catch (_) { /* best effort */ }
      throw error;
    }
    this.controller = controller;
  }

  isCommissioned() {
    return !!this.controller && this.controller.isCommissioned();
  }

  // Commission a new plug from a manual pairing code (XXXX-XXX-XXXX or digits).
  // The code encodes a discriminator the controller uses to find the plug on
  // the LAN, so no separate discovery step is needed.
  async commission(pairingCode) {
    await this.init();
    if (this.controller.isCommissioned()) {
      throw new Error('A turntable plug is already configured');
    }
    const code = MatterPlugController.normalizePairingCode(pairingCode);
    if (!code) throw new Error('A pairing code is required');

    this.log.info('Commissioning Matter plug...');
    const { shortDiscriminator, passcode } = this.matter.ManualPairingCodeCodec.decode(code);
    const nodeId = await this.controller.commissionNode({
      commissioning: {
        regulatoryLocation: this.matter.GeneralCommissioning.RegulatoryLocationType.IndoorOutdoor,
        regulatoryCountryCode: 'XX'
      },
      discovery: {
        identifierData: { shortDiscriminator },
        discoveryCapabilities: { ble: false }
      },
      passcode
    });
    this.log.info(`Matter plug commissioned with nodeId ${nodeId}`);
    await this.connect();
  }

  // Connect to the commissioned plug and wire the OnOff attribute subscription.
  async connect() {
    if (!this.controller) await this.init();
    const [nodeId] = this.controller.getCommissionedNodes();
    if (nodeId === undefined) throw new Error('No commissioned Matter node found');
    const node = await this.controller.getNode(nodeId);
    if (node !== this.node) this.watchNode(node);

    if (!node.isConnected) node.connect();
    if (!node.initialized) await node.events.initialized;

    // `initialized` can fire from the local cache before the remote device
    // structure has been read (fresh commissioning, cold cache), leaving the
    // device list empty — wait for the structure if the client isn't there yet.
    this.onOffClient = this.findOnOffClient() || await this.waitForOnOffClient();

    // Local value: may be stale until refreshState() has read the plug itself
    const initialOn = await this.onOffClient.getOnOffAttribute();
    this.updateState({ on: !!initialOn, reachable: node.isConnected });
    await this.refreshState();

    clearInterval(this.refreshTimer);
    this.refreshTimer = setInterval(() => this.refreshState(), REFRESH_INTERVAL_MS);
    this.refreshTimer.unref?.();
  }

  // Hardware sync: every OnOff attribute report — including changes made
  // from Apple Home or the physical button — flows through here.
  watchNode(node) {
    this.node = node;
    node.events.attributeChanged.on(({ path: { clusterId, attributeName }, value }) => {
      if (clusterId === ONOFF_CLUSTER_ID && attributeName === 'onOff') {
        this.updateState({ on: !!value });
      }
    });
    node.events.stateChanged.on(state => {
      const reachable = state === this.matter.NodeStates.Connected;
      this.updateState({ reachable });
      if (reachable) this.refreshState();
    });
  }

  // Read the on/off state from the plug itself. Events alone are not enough:
  // matter.js starts from its stored copy (out of date after a power cut) and
  // does not emit attributeChanged for values received during the initial sync.
  // Never rejects; concurrent calls share one read.
  refreshState() {
    this.refreshing ??= this.readRemoteState().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async readRemoteState() {
    if (!this.onOffClient || !this.node?.isConnected) return;
    const onBeforeRead = this.isOn;
    let timer;
    try {
      const on = await Promise.race([
        this.onOffClient.getOnOffAttribute(true),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), REFRESH_TIMEOUT_MS);
        })
      ]);
      // A report that arrived during the read is newer than the read's answer
      if (typeof on === 'boolean' && this.isOn === onBeforeRead) this.updateState({ on });
    } catch (error) {
      this.log.warn(`[plug] could not read power state: ${error.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  waitForOnOffClient(timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const client = this.findOnOffClient();
        if (!client) return;
        cleanup();
        resolve(client);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Commissioned Matter node has no OnOff cluster (timed out waiting for device structure)'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.node.events.structureChanged.off(check);
      };
      this.node.events.structureChanged.on(check);
      check();
    });
  }

  findOnOffClient() {
    for (const device of this.node.getDevices()) {
      try {
        const client = device.getClusterClient(this.OnOffCluster);
        if (client !== undefined) return client;
      } catch (e) {
        // device without OnOff support — keep looking
      }
    }
    return null;
  }

  async setPower(on) {
    if (!this.onOffClient) throw new Error('Plug is not connected');
    if (on) {
      await this.onOffClient.on();
    } else {
      await this.onOffClient.off();
    }
    // Never assume the command worked: read back the real hardware state, with
    // a read that started after the command
    await this.refreshing;
    await this.refreshState();
  }

  async stop() {
    clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    if (this.controller) await this.controller.close();
    this.controller = null;
    this.node = null;
    this.onOffClient = null;
  }
}

module.exports = { MatterPlugController, matterLogLevel, matterLogLevelFromEnvironment };
