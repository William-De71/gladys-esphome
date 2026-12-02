// -----------------------------------------------------------------------------
// Every handler of the integration, wired on a Gladys SDK instance.
//
// index.js only builds the real SDK instance and connects; the tests build the
// SDK's fake Gladys (`@gladysassistant/integration-sdk/testing`) and a fake
// node manager, and drive the very same handlers (test/app.test.js).
//
// Push model: unlike a polling integration, ESPHome nodes send their state
// changes as they happen over a connection kept open. States therefore reach
// Gladys from the manager's callback (`onState`), never from a poll. Keeping
// that flow alive is the watchdog's job: the client library reconnects a
// session it once had, and the watchdog covers the one it never got.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { EsphomeManager } from './esphome/EsphomeManager.js';
import { parseActionArguments } from './esphome/actions.js';
import {
  normalizeConfig,
  normalizeNodeName,
  resolveEncryptionKey,
  isValidEncryptionKey,
} from './config.js';
import { createNodeKeys, NodeKeyError, maskKey } from './nodeKeys.js';
import {
  buildDiscoveredDevices,
  publishEntityState,
  flushStates,
  publishNodeTransport,
  setDeviceValue,
  parseDeviceExternalId,
  reconnectKnownNodes,
  knownNodes,
  scanNodes,
  findMovedNodes,
} from './devices.js';
import { createSceneEvents } from './events.js';
import {
  PARAM_ADDRESS,
  RECONNECT_WATCHDOG_INTERVAL_MS,
  ADDRESS_CHECK_AFTER_MS,
  ADDRESS_SCAN_INTERVAL_MS,
} from './esphome/constants.js';
import {
  MESSAGES,
  testOk,
  testFailed,
  reconnectOk,
  reconnectFailed,
  nodeKeySet,
  nodeKeyRemoved,
  nodeKeyRefused,
  nodeKeySaveFailed,
  nodeKeysList,
} from './messages.js';

const logger = createLogger({ name: 'esphome' });

/**
 * Register every handler on the SDK instance. Call it BEFORE `connect()`.
 * @param {object} gladys - The Gladys SDK instance (real or fake).
 * @param {object} [options] - Dependencies the tests replace.
 * @param {object} [options.manager] - The node manager (an EsphomeManager by default).
 * @param {object} [options.sceneEvents] - Options of createSceneEvents (delays, clock).
 * @param {() => number} [options.now] - Clock of the address follow-up.
 * @returns {object} `{ manager, publishDevices, startReconnectWatchdog,
 *   followMovedNodes, shutdown }`.
 * @example
 * const app = createApp(new GladysIntegration());
 */
export function createApp(gladys, options = {}) {
  const manager = options.manager || new EsphomeManager();
  const sceneEvents = createSceneEvents(gladys, options.sceneEvents);
  const nodeKeys = createNodeKeys(gladys);
  const now = options.now || Date.now;

  /**
   * Nodes without a live session, by lower-cased name: since when, for the
   * address follow-up (`followMovedNodes`).
   * @type {Map<string, { name: string, since: number }>}
   */
  const missing = new Map();

  /**
   * Note a node as missing, keeping the moment it went missing first.
   * @param {string} nodeName - The node name.
   * @returns {void}
   */
  function markMissing(nodeName) {
    const key = String(nodeName).toLowerCase();
    if (!missing.has(key)) {
      missing.set(key, { name: nodeName, since: now() });
    }
  }

  let config = normalizeConfig();

  /**
   * Publish one state event, naming the ENTITY on failure: a node exposes
   * dozens of them, and a failure that only says "salon" leaves no way to tell
   * which reading caused it.
   * @param {string} nodeName - The node name.
   * @param {object} entity - The entity.
   * @param {object} event - The ESPHome state event.
   * @returns {Promise<void>} Resolves once queued or logged.
   */
  function publishState(nodeName, entity, event) {
    return publishEntityState(gladys, nodeName, entity, event).catch((e) => {
      const label = entity ? entity.name || entity.objectId || entity.id : 'unknown entity';
      logger.warn(`Publishing the state of "${nodeName}"/"${label}" failed: ${e.message}`);
      logger.debug(e);
    });
  }

  /**
   * The `host:port` a node is reached at, for the scene events.
   * @param {string} nodeName - The node name.
   * @returns {string} The address, or an empty string.
   */
  function addressOf(nodeName) {
    const address = manager.addresses?.get(String(nodeName).toLowerCase());
    return address ? `${address.host}:${address.port}` : '';
  }

  // --- State push: a node reports a change -----------------------------------
  manager.onState((nodeName, entity, event) => {
    if (entity && entity.type === 'event') {
      // An event entity has no state to show: it only exists for scenes —
      // except a doorbell, whose ring is also a feature (see mapping.js).
      sceneEvents.entityEvent(nodeName, entity, event);
      if (entity.deviceClass === 'doorbell') {
        publishState(nodeName, entity, event);
      }
      return;
    }
    publishState(nodeName, entity, event);
  });

  // --- Home Assistant calls of the YAML: events and tag scans -----------------
  manager.onHomeAssistantCall((nodeName, call) => {
    sceneEvents.homeAssistantCall(nodeName, call);
  });

  // --- Reachability: a node connects or drops --------------------------------
  // A deep-sleep node drops its session on every sleep cycle, by design: its
  // disconnection is neither an outage to show nor a scene trigger, as in Home
  // Assistant, which keeps its entities available while it sleeps.
  manager.onConnectionChange((nodeName, connected) => {
    const sleeper = manager.isDeepSleep(nodeName);
    const message = `ESPHome node "${nodeName}" is ${connected ? 'connected' : 'disconnected'}`;
    if (connected) {
      missing.delete(String(nodeName).toLowerCase());
    }
    if (sleeper) {
      logger.debug(`${message} (deep sleep)`);
      if (!connected) {
        return;
      }
    } else {
      logger.info(message);
      if (!connected) {
        markMissing(nodeName);
      }
    }
    publishNodeTransport(gladys, nodeName, connected).catch(() => {});
    sceneEvents.connectionChange(nodeName, connected, addressOf(nodeName));
  });

  /**
   * Refresh the configuration, connect to the nodes and publish what they expose.
   * @param {Array<object>} [scanned] - The nodes of a scan that just ran.
   * @returns {Promise<object[]>} The published devices.
   */
  async function publishDevices(scanned = undefined) {
    config = normalizeConfig(await gladys.getConfig());
    const devices = await buildDiscoveredDevices(gladys, manager, config, scanned);
    await gladys.publishDiscoveredDevices(devices);

    if (devices.length > 0) {
      await gladys.setConnectionStatus(true).catch(() => {});
    } else {
      await gladys.setConnectionStatus(false, MESSAGES.noNodeFound).catch(() => {});
    }
    return devices;
  }

  // --- Address follow-up: a node that moved ------------------------------------
  // The client library retries a dropped session at the address it knows, and
  // the watchdog skips a node that has a client: a node whose DHCP lease
  // changed would wait for the next manual scan. Home Assistant follows the
  // mDNS announcements; we look the missing nodes up with a scan instead.
  let lastAddressScan = -Infinity;

  /**
   * Look up the nodes missing for a while, and reconnect those found at
   * another address. Republishing the devices updates their ADDRESS param.
   * @returns {Promise<number>} How many nodes moved.
   */
  async function followMovedNodes() {
    const known = new Map(knownNodes(gladys).map((node) => [node.name.toLowerCase(), node]));
    // A known node that never connected in this process is missing too.
    known.forEach((node, key) => {
      if (!manager.getClient(key)) {
        markMissing(node.name);
      }
    });
    // Forget what can no longer be looked up: a device the user deleted, or
    // the address-named entry of a node that turned out to have a real name.
    missing.forEach((entry, key) => {
      if (!known.has(key) && !manager.getClient(key)) {
        missing.delete(key);
      }
    });
    const tried = [...missing.entries()]
      .filter(
        ([key, entry]) =>
          now() - entry.since >= ADDRESS_CHECK_AFTER_MS && !manager.isDeepSleep(key),
      )
      .map(([key, entry]) => {
        const address = manager.addresses?.get(key) || known.get(key);
        return address ? { name: entry.name, host: address.host, port: address.port } : null;
      })
      .filter(Boolean);
    if (tried.length === 0 || now() - lastAddressScan < ADDRESS_SCAN_INTERVAL_MS) {
      return 0;
    }
    lastAddressScan = now();

    let scanned;
    try {
      scanned = await scanNodes(gladys, config);
    } catch (e) {
      logger.debug(`Address follow-up: mDNS scan unavailable: ${e.message}`);
      return 0;
    }
    const moved = findMovedNodes(tried, scanned);
    if (moved.length === 0) {
      return 0;
    }
    for (const node of moved) {
      logger.info(
        `ESPHome node "${node.name}" moved from ${node.from} to ${node.to.host}:${node.to.port}`,
      );
      // Drop the session stuck on the old address: connect() would hand it
      // back otherwise.
      await manager.disconnect(node.name);
    }
    await publishDevices(scanned);
    return moved.length;
  }

  // --- Reconnection watchdog -------------------------------------------------
  // The client library reconnects a session it once established, but never
  // retries a connection that failed outright — a node powered off when the
  // container started stays dead forever. This tick is that retry, and it is
  // also what brings back a node whose mDNS scan came up empty.
  /** @type {NodeJS.Timeout|null} */
  let watchdogTimer = null;

  /**
   * Start the periodic reconnection of the known nodes. Idempotent: calling it
   * twice keeps a single timer.
   * @returns {void}
   */
  function startReconnectWatchdog() {
    if (watchdogTimer) {
      return;
    }
    watchdogTimer = setInterval(() => {
      reconnectKnownNodes(gladys, manager, config)
        .then(async (count) => {
          // A node that came back exposes entities Gladys has no feature for
          // yet if its YAML changed while it was away; re-publishing costs one
          // call and keeps the device in sync.
          if (count > 0) {
            await publishDevices().catch(() => {});
          }
          await followMovedNodes();
        })
        .catch((e) => logger.debug(`Reconnection watchdog failed: ${e.message}`));
    }, RECONNECT_WATCHDOG_INTERVAL_MS);
    // Never a reason to hold the process open.
    if (typeof watchdogTimer.unref === 'function') {
      watchdogTimer.unref();
    }
  }

  /**
   * The node behind a device of this integration, or null for any other device.
   * @param {object} device - A Gladys device.
   * @returns {string|null} The node name.
   */
  function nodeOfDevice(device) {
    try {
      return parseDeviceExternalId(gladys, device.external_id);
    } catch {
      return null;
    }
  }

  /**
   * Publish again what a node already reported, for a device the user just
   * created or updated. ESPHome only pushes a state when it CHANGES, and Gladys
   * drops every state sent before the device existed: without this, a relay
   * that was ON when the device was added would show nothing until it moves.
   * @param {object} device - The created or updated device.
   * @returns {Promise<void>} Resolves once queued.
   */
  async function republishDevice(device) {
    const nodeName = nodeOfDevice(device);
    if (!nodeName) {
      return;
    }
    const states = manager.lastStatesOf(nodeName);
    logger.info(`Device "${device.name}" saved: publishing its ${states.length} known state(s)`);
    await Promise.all(states.map(({ entity, event }) => publishState(nodeName, entity, event)));
    await publishNodeTransport(
      gladys,
      nodeName,
      Boolean(manager.getClient(nodeName)) || manager.isDeepSleep(nodeName),
    );
  }

  /**
   * Resolve the node a scene names: its ESPHome name (`esphome: name:`), or the
   * name of its device in Gladys — whichever the scene author typed.
   * @param {string} text - What the scene wrote.
   * @returns {string} The node name.
   */
  function resolveNodeName(text) {
    if (manager.getClient(text)) {
      return text;
    }
    const wanted = text.toLowerCase();
    const device = (gladys.devices || []).find(
      (candidate) =>
        String(candidate.name || '').toLowerCase() === wanted && nodeOfDevice(candidate),
    );
    return device ? nodeOfDevice(device) : text;
  }

  // --- Discovery: the user asks for the list of devices ----------------------
  gladys.onScanRequest(async () => {
    logger.info('onScanRequest -> discovering the ESPHome nodes');
    await publishDevices();
  });

  // --- Command: the user acts on a controllable feature ----------------------
  gladys.onSetValue(async (device, feature, value) => {
    logger.info(`onSetValue <- ${feature.external_id} = ${value}`);
    await setDeviceValue(gladys, manager, device, feature, value);
  });

  // --- A device is saved: give it the states it missed -----------------------
  gladys.onDeviceCreated(republishDevice);
  gladys.onDeviceUpdated(republishDevice);

  // --- Polling: Gladys asks to refresh a device ------------------------------
  // ESPHome pushes its states, so there is nothing to fetch here. What a poll
  // CAN fix is a node whose connection dropped while Gladys kept its device:
  // retry the connection so the state flow resumes on its own.
  //
  // No feature declares a `poll_frequency`, so Gladys never calls this on its
  // own — the watchdog above is what actually reconnects a dropped node. This
  // stays wired for an explicit refresh, and costs nothing when never called.
  gladys.onPoll(async (device) => {
    const nodeName = parseDeviceExternalId(gladys, device.external_id);
    if (manager.getClient(nodeName)) {
      return;
    }
    const address = (device.params || []).find((param) => param.name === PARAM_ADDRESS);
    if (!address) {
      return;
    }
    const [host, port] = String(address.value).split(':');
    logger.info(`onPoll -> reconnecting the ESPHome node "${nodeName}"`);
    await manager
      .connect(
        { name: nodeName, host, port: Number(port) || undefined },
        resolveEncryptionKey(config, nodeName),
        config.connection_timeout,
      )
      .catch((e) => {
        logger.debug(`Reconnection of "${nodeName}" failed: ${e.message}`);
      });
  });

  // --- Scene action: run a user-defined ESPHome action -----------------------
  gladys.onSceneAction('run_action', async (fields) => {
    const node = String(fields.node || '').trim();
    const action = String(fields.action || '').trim();
    if (!node || !action) {
      throw new Error('ESPHome: the node and the action are both required');
    }
    const nodeName = resolveNodeName(node);
    const values = parseActionArguments(fields.arguments);
    // Opened BEFORE the action leaves: the event it may fire on the node must
    // not start the scene that is running it.
    sceneEvents.quiet(nodeName);
    const run = manager.runAction(nodeName, action, values);
    logger.info(`Scene action run_action -> "${nodeName}" ran "${run.name}"`);
    return { node: nodeName, action: run.name };
  });

  // --- Manifest action: test the connection ----------------------------------
  gladys.onAction('test_connection', async () => {
    try {
      const devices = await publishDevices();
      if (devices.length === 0) {
        return MESSAGES.testNoAnswer;
      }
      const featureCount = devices.reduce((total, device) => total + device.features.length, 0);
      return testOk(devices.length, featureCount);
    } catch (e) {
      logger.error('ESPHome connection test failed', e);
      return testFailed(e.message);
    }
  });

  // --- Manifest action: reconnect every node ---------------------------------
  gladys.onAction('reconnect', async () => {
    logger.info('Action reconnect -> closing every connection and reconnecting');
    try {
      await manager.disconnectAll();
      const devices = await publishDevices();
      return reconnectOk(devices.length);
    } catch (e) {
      logger.error('ESPHome reconnection failed', e);
      return reconnectFailed(e.message);
    }
  });

  /**
   * The live session name of a node a key is filed under: its ESPHome name, or
   * — for a node added by hand, whose key is filed under the address the user
   * typed — the node now connected from that address.
   * @param {string} name - The normalized name or address.
   * @returns {string|null} The connected node name, or null.
   */
  function connectedNodeOf(name) {
    if (manager.getClient(name)) {
      return name;
    }
    const host = name.replace(/:\d{1,5}$/, '');
    for (const [nodeName, address] of manager.addresses || []) {
      if (String(address.host).toLowerCase() === host && manager.getClient(nodeName)) {
        return nodeName;
      }
    }
    return null;
  }

  /**
   * Run a node key change, then reconnect the node with its new key. Only that
   * node's session is closed: the others keep their key and their API slot.
   * @param {string} node - What the user typed.
   * @param {(reconnect: () => Promise<void>) => Promise<object>} change - Saves
   * the change, calls `reconnect` if needed, returns the message.
   * @returns {Promise<object>} The message shown under the button.
   */
  async function changeNodeKey(node, change) {
    try {
      const name = normalizeNodeName(node);
      const live = name && connectedNodeOf(name);
      const message = await change(async () => {
        if (live) {
          await manager.disconnect(live);
        }
        await publishDevices().catch((e) =>
          logger.warn(`Re-publish after a key change failed: ${e.message}`),
        );
      });
      return message;
    } catch (e) {
      if (e instanceof NodeKeyError) {
        return nodeKeyRefused(e.code);
      }
      logger.error('Saving an ESPHome node key failed', e);
      return nodeKeySaveFailed(e.message);
    }
  }

  // --- Manifest actions: per-node keys, one node at a time -------------------
  gladys.onAction('set_node_key', async (fields = {}) =>
    changeNodeKey(fields.node, async (reconnect) => {
      const name = await nodeKeys.set(fields.node, fields.key);
      logger.info(`Action set_node_key -> key saved for "${name}"`);
      await reconnect();
      return nodeKeySet(name, Boolean(connectedNodeOf(name)));
    }),
  );

  gladys.onAction('remove_node_key', async (fields = {}) =>
    changeNodeKey(fields.node, async (reconnect) => {
      const { name, removed } = await nodeKeys.remove(fields.node);
      logger.info(`Action remove_node_key -> "${name}" ${removed ? 'removed' : 'had no key'}`);
      if (removed) {
        await reconnect();
      }
      return nodeKeyRemoved(name, removed);
    }),
  );

  gladys.onAction('list_node_keys', async () => {
    config = normalizeConfig(await gladys.getConfig());
    const entries = Object.keys(config.encryption_keys)
      .sort()
      .map((node) => ({
        node,
        key: maskKey(config.encryption_keys[node]),
        valid: isValidEncryptionKey(config.encryption_keys[node]),
        connected: Boolean(connectedNodeOf(node)),
      }));
    return nodeKeysList(entries, Boolean(config.encryption_key));
  });

  /**
   * Move the keys typed in the "Keys per node" field into the registry, so the
   * next save of that field adds to them (see nodeKeys.fold). A failure only
   * leaves them in the field, where they still work.
   * @returns {Promise<void>} Resolves once done.
   */
  async function foldNodeKeys() {
    try {
      if (await nodeKeys.fold()) {
        logger.info('Keys per node: the keys typed in the field joined the saved ones');
      }
    } catch (e) {
      logger.warn(`Saving the keys typed in the field failed: ${e.message}`);
    }
  }

  // --- Configuration updated by the user -------------------------------------
  gladys.onConfigUpdated(async () => {
    logger.info('onConfigUpdated -> reconnecting with the new configuration');
    await foldNodeKeys();
    // An encryption key that changed invalidates every open session: drop them
    // all rather than guess which ones are still valid.
    await manager.disconnectAll();
    await publishDevices().catch((e) => logger.error('Re-publish after config update failed', e));
  });

  // --- Connection lifecycle --------------------------------------------------
  gladys.on('connected', async () => {
    try {
      // Load the devices the user created, so a pushed state finds its feature
      // — and so discovery can reuse their stored addresses when a scan comes
      // up empty (see knownNodes).
      await gladys.getDevices();
      // Keys a 1.3.1 form save left in the field join the registry too.
      await foldNodeKeys();
      await publishDevices();
      startReconnectWatchdog();
    } catch (err) {
      logger.error('Post-connection initialization failed', err);
      await gladys.setConnectionStatus(false, MESSAGES.initFailed).catch(() => {});
    }
  });

  /**
   * Stop the timers, send the pending states and close every session.
   * @returns {Promise<void>} Resolves once done.
   */
  async function shutdown() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    sceneEvents.stop();
    // States are batched over a short window: send what is still pending
    // before the process goes away, otherwise the last readings die with it.
    await flushStates(gladys).catch(() => {});
    // Closing cleanly frees the API slot on each node right away: ESPHome
    // accepts a limited number of simultaneous API clients.
    await manager.disconnectAll();
  }

  return { manager, publishDevices, startReconnectWatchdog, followMovedNodes, shutdown };
}
