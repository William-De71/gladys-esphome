// -----------------------------------------------------------------------------
// Connection manager: one live ESPHome connection per node.
//
// ESPHome has no hub — every node is an independent TCP peer that PUSHES its
// state changes over the native API. That shapes the whole design:
//
//   - one `EspHomeClient` per node, kept OPEN (not a request/response client);
//   - states arrive unsolicited, so we forward them to a callback instead of
//     answering a Gladys poll (see devices.js);
//   - auto-reconnect is delegated to the client library, which already filters
//     permanent errors (bad key…) from transient ones (node rebooting).
//
// This module owns connections and nothing else: no Gladys SDK, no feature
// mapping. It speaks ESPHome and reports what happens through callbacks.
// -----------------------------------------------------------------------------

import { openEspHomeClient, entityId } from 'esphome-client';
import { createLogger } from '@gladysassistant/integration-sdk';
import { encodeActionArguments } from './actions.js';
import {
  DEFAULT_PORT,
  RECONNECT_INITIAL_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  CONSTRUCTION_RETRIES,
} from './constants.js';

const logger = createLogger({ name: 'esphome-manager' });

/**
 * Manages the live connections to the ESPHome nodes.
 * @example
 * const manager = new EsphomeManager();
 * manager.onState((nodeName, entity, event) => { ... });
 */
export class EsphomeManager {
  constructor() {
    /**
     * Live connections, indexed by lower-cased node name.
     * @type {Map<string, object>}
     */
    this.clients = new Map();
    /**
     * Last known address of each node, so a reconnection does not depend on a
     * fresh mDNS scan.
     * @type {Map<string, { host: string, port: number }>}
     */
    this.addresses = new Map();
    /**
     * Per-node index of entities by their firmware key, rebuilt on every
     * connection: a state event only carries that numeric key.
     * @type {Map<string, Map<number, object>>}
     */
    this.entityKeys = new Map();
    /**
     * Current name of each connection. The event callbacks read it here rather
     * than capturing it, so a node renamed after its handshake (see rename())
     * keeps reporting under the right name.
     * @type {Map<object, string>}
     */
    this.nodeNames = new Map();
    /**
     * Connections being opened, indexed by lower-cased node name. The watchdog,
     * a scan and a poll can all ask for the same node within the same second;
     * they share the attempt in flight instead of opening one socket each.
     * @type {Map<string, Promise<object>>}
     */
    this.pending = new Map();
    /**
     * Last state event of each entity, per node: `Map<node, Map<entityKey,
     * { entity, event }>>`. ESPHome only pushes a state when it CHANGES, so a
     * device the user creates after the node reported its relay ON would show
     * nothing until the relay moves again. Replaying this cache when the
     * device is created is what fills it right away.
     * @type {Map<string, Map<number, { entity: object, event: object }>>}
     */
    this.lastStates = new Map();
    /**
     * Last mode each climate ran in while on, per node: `Map<node,
     * Map<entityId, mode>>`. ESPHome turns a climate on by sending a mode, so
     * powering it on from Gladys resumes this one. Indexed by the branded
     * entity id (stable across reboots, unlike the key), and kept when a
     * session closes: a configuration change reconnects every node, and the
     * unit is often off at that moment.
     * @type {Map<string, Map<string, number>>}
     */
    this.resumeModes = new Map();
    /** @type {Function|null} */
    this.stateCallback = null;
    /** @type {Function|null} */
    this.connectionCallback = null;
    /** @type {Function|null} */
    this.homeAssistantCallback = null;
    /**
     * Nodes that announced `deep_sleep:` in their YAML, by lower-cased name.
     * Kept when the session closes: the client forgets its device info on
     * disconnect, which is precisely when we need to know the node sleeps.
     * @type {Set<string>}
     */
    this.deepSleepNodes = new Set();
  }

  /**
   * Whether a node sleeps between its sessions (`deep_sleep:` in its YAML), as
   * it announced in its last session.
   * @param {string} nodeName - The ESPHome node name.
   * @returns {boolean} True for a deep-sleep node.
   * @example
   * manager.isDeepSleep('jardin');
   */
  isDeepSleep(nodeName) {
    return this.deepSleepNodes.has(String(nodeName).toLowerCase());
  }

  /**
   * Register the callback invoked on every state change pushed by a node.
   * @param {Function} callback - `(nodeName, entity, event) => void`.
   * @returns {void}
   * @example
   * manager.onState((node, entity, event) => logger.info(node, event.state));
   */
  onState(callback) {
    this.stateCallback = callback;
  }

  /**
   * Register the callback invoked when a node connects or disconnects.
   * @param {Function} callback - `(nodeName, connected) => void`.
   * @returns {void}
   * @example
   * manager.onConnectionChange((node, connected) => logger.info(node, connected));
   */
  onConnectionChange(callback) {
    this.connectionCallback = callback;
  }

  /**
   * Register the callback invoked when a node calls Home Assistant from its
   * YAML (`homeassistant.event`, `homeassistant.tag_scanned`,
   * `homeassistant.action`).
   * @param {Function} callback - `(nodeName, call) => void`, `call` being the
   *   `homeassistantService` event of esphome-client.
   * @returns {void}
   * @example
   * manager.onHomeAssistantCall((node, call) => logger.info(node, call.service));
   */
  onHomeAssistantCall(callback) {
    this.homeAssistantCallback = callback;
  }

  /**
   * Relay the Home Assistant calls of a node. The firmware only sends them to
   * an API client that subscribed; the library re-issues the subscription on
   * every reconnect, so once per client is enough.
   * @param {object} client - The ESPHome client.
   * @param {() => string} currentName - The node's current name.
   * @returns {void}
   * @example
   * manager.listenToHomeAssistant(client, () => 'salon');
   */
  listenToHomeAssistant(client, currentName) {
    client.on('homeassistantService', (call) => {
      if (this.homeAssistantCallback) {
        this.homeAssistantCallback(currentName(), call);
      }
    });
    try {
      client.homeAssistant.subscribeServices();
    } catch (e) {
      // Scene triggers only: never a reason to give up on the node's states.
      logger.warn(
        `Subscribing to the Home Assistant calls of "${currentName()}" failed: ${e.message}`,
      );
    }
  }

  /**
   * Open (or reuse) the connection to a node. Reusing matters: discovery and
   * the state loop both ask for the same nodes, and a second TCP session would
   * be refused by the firmware, which accepts a limited number of API clients.
   * @param {object} node - `{ name, host, port }` of the node.
   * @param {string|null} encryptionKey - The base64 Noise key, or null.
   * @param {number} timeoutSeconds - How long to wait for the node to answer.
   * @returns {Promise<object>} The connected ESPHome client.
   * @example
   * const client = await manager.connect({ name: 'salon', host: '192.168.1.42' }, key, 10);
   */
  async connect(node, encryptionKey, timeoutSeconds) {
    const key = String(node.name).toLowerCase();
    const existing = this.clients.get(key);
    if (existing) {
      return existing;
    }
    // A second socket to a node that is still answering the first one costs one
    // of its four API slots for nothing — and two of them racing is how a node
    // ends up answering "Max connections, rejecting".
    const inFlight = this.pending.get(key);
    if (inFlight) {
      return inFlight;
    }
    const attempt = this.open(node, encryptionKey, timeoutSeconds).finally(() => {
      this.pending.delete(key);
    });
    this.pending.set(key, attempt);
    return attempt;
  }

  /**
   * Open a new connection to a node and wire its callbacks. Only connect()
   * calls this, once it made sure no other attempt is running for that node.
   * @param {object} node - `{ name, host, port }` of the node.
   * @param {string|null} encryptionKey - The base64 Noise key, or null.
   * @param {number} timeoutSeconds - How long to wait for the node to answer.
   * @returns {Promise<object>} The connected ESPHome client.
   */
  async open(node, encryptionKey, timeoutSeconds) {
    const key = String(node.name).toLowerCase();
    const host = node.host;
    const port = node.port || DEFAULT_PORT;
    logger.info(`Connecting to ESPHome node "${node.name}" (${host}:${port})`);

    const client = await openEspHomeClient({
      host,
      port,
      // The library treats an absent key as "plaintext connection", which is
      // what an ESPHome node without `api: encryption:` expects.
      psk: encryptionKey || null,
      connectTimeoutMs: timeoutSeconds * 1000,
      // An ESPHome node accepts a HANDFUL of simultaneous API clients (4 on the
      // default firmware). The library's default construction retry is 1 try + 3
      // retries, which on its own burns that entire budget on a single failing
      // scan: the node then answers "Max connections (4), rejecting" and stays
      // unreachable until it frees the sockets. One retry is enough to absorb a
      // node that is merely rebooting, without ever monopolising it.
      maxConstructionRetries: CONSTRUCTION_RETRIES,
      reconnect: {
        initialDelayMs: RECONNECT_INITIAL_DELAY_MS,
        maxDelayMs: RECONNECT_MAX_DELAY_MS,
      },
    });

    this.clients.set(key, client);
    this.addresses.set(key, { host, port });
    this.nodeNames.set(client, node.name);

    // The callbacks below must report the node's CURRENT name, which rename()
    // may change once the handshake reveals it — hence the lookup rather than
    // the captured `node.name`.
    const currentName = () => this.nodeNames.get(client) || node.name;

    // Forward every state change. `telemetry` is the union rail: one callback
    // for all entity types, which is what we want since the mapping downstream
    // keys on the entity type anyway.
    //
    // A state event carries the entity's numeric `key`, not its object id — and
    // the client exposes no public key->entity lookup. We keep our own index,
    // rebuilt on every connect (keys are assigned by the firmware at boot and
    // change when the user reflashes a modified YAML).
    client.on('telemetry', (event) => {
      if (!this.stateCallback) {
        return;
      }
      const name = currentName();
      const entity = this.entityByKey(name, event.key);
      if (!entity) {
        logger.debug(`Ignored state from "${name}": unknown entity key ${event.key}`);
        return;
      }
      this.remember(name, entity, event);
      this.stateCallback(name, entity, event);
    });

    this.listenToHomeAssistant(client, currentName);

    // Surface the connection lifecycle so Gladys can show a node as reachable
    // or not (publishTransports in devices.js).
    client.on('lifecycle', (event) => {
      const connected = event.kind === 'connect';
      const name = currentName();
      if (connected) {
        // Entity keys are re-issued by the firmware on each session: rebuild
        // the index before any state event of the new session lands.
        this.indexEntities(name);
      }
      if (this.connectionCallback) {
        this.connectionCallback(name, connected);
      }
    });

    // The node reports its real name during the handshake, which openEspHomeClient
    // has already completed here: file the connection under it right away, before
    // any state event or command has to find it.
    const info = client.deviceInfo() || {};
    if (info.name) {
      const survivor = this.rename(node.name, info.name);
      if (survivor !== client) {
        // The same node was already connected under its real name: this new
        // connection was the duplicate and is closed. Hand back the live one.
        return survivor;
      }
    }

    const name = currentName();
    this.indexEntities(name);

    if (this.connectionCallback) {
      this.connectionCallback(name, true);
    }

    return client;
  }

  /**
   * Re-key a connection under the node's real ESPHome name.
   *
   * A node the user declared by hand is reached by address ("192.168.1.42"),
   * but it announces its real name during the handshake — and that name is what
   * the external ids are built from. Without this, its pushed states would be
   * published under the wrong device id, and its commands would look for a
   * client that is filed under the address.
   * @param {string} currentName - The name the connection is filed under.
   * @param {string} realName - The name the node reports.
   * @returns {object|undefined} The connection that now serves the node: the
   *   renamed one, or the one already filed under the real name when the
   *   renamed one turned out to be its duplicate.
   * @example
   * manager.rename('192.168.1.42', 'salon');
   */
  rename(currentName, realName) {
    const from = String(currentName).toLowerCase();
    const to = String(realName).toLowerCase();
    const client = this.clients.get(from);
    if (from === to || !client) {
      return client;
    }
    // A node already connected under its real name (found by the scan AND
    // declared by hand) would otherwise be replaced by its own duplicate.
    const existing = this.clients.get(to);
    if (existing && existing !== client) {
      logger.debug(`Node "${realName}" is already connected: dropping the duplicate "${from}"`);
      this.clients.delete(from);
      this.addresses.delete(from);
      this.entityKeys.delete(from);
      this.lastStates.delete(from);
      this.nodeNames.delete(client);
      client.disconnect();
      return existing;
    }

    this.clients.set(to, client);
    this.clients.delete(from);
    const address = this.addresses.get(from);
    if (address) {
      this.addresses.set(to, address);
      this.addresses.delete(from);
    }
    const index = this.entityKeys.get(from);
    if (index) {
      this.entityKeys.set(to, index);
      this.entityKeys.delete(from);
    }
    const states = this.lastStates.get(from);
    if (states) {
      this.lastStates.set(to, states);
      this.lastStates.delete(from);
    }
    if (this.deepSleepNodes.delete(from)) {
      this.deepSleepNodes.add(to);
    }
    const modes = this.resumeModes.get(from);
    if (modes) {
      this.resumeModes.set(to, modes);
      this.resumeModes.delete(from);
    }
    // The callbacks captured the old name in their closure; point them at the
    // real one so later states and lifecycle events carry it.
    this.nodeNames.set(client, realName);
    logger.info(`ESPHome node "${currentName}" reports its real name: "${realName}"`);
    return client;
  }

  /**
   * (Re)build the key -> entity index of a node from what the client discovered
   * during its handshake.
   * @param {string} nodeName - The ESPHome node name.
   * @returns {void}
   * @example
   * manager.indexEntities('salon');
   */
  indexEntities(nodeName) {
    const key = String(nodeName).toLowerCase();
    const client = this.clients.get(key);
    if (!client) {
      return;
    }
    const info = typeof client.deviceInfo === 'function' ? client.deviceInfo() : null;
    if (info) {
      if (info.hasDeepSleep) {
        this.deepSleepNodes.add(key);
      } else {
        this.deepSleepNodes.delete(key);
      }
    }
    const index = new Map();
    // `getEntitiesWithIds()` stamps the branded `${type}-${objectId}` id into
    // each record, which is exactly the suffix our feature external ids use.
    (client.getEntitiesWithIds() || []).forEach((entity) => {
      index.set(entity.key, entity);
    });
    this.entityKeys.set(key, index);
    logger.debug(`Indexed ${index.size} entities for node "${nodeName}"`);
  }

  /**
   * Resolve the entity a state event refers to, by its firmware key.
   * @param {string} nodeName - The ESPHome node name.
   * @param {number} entityKey - The numeric key carried by the state event.
   * @returns {object|undefined} The entity, or undefined if unknown.
   * @example
   * const entity = manager.entityByKey('salon', 560583272);
   */
  entityByKey(nodeName, entityKey) {
    const key = String(nodeName).toLowerCase();
    const found = this.entityKeys.get(key)?.get(entityKey);
    if (found) {
      return found;
    }
    // A key we never indexed: the client may have learnt the entity after our
    // last snapshot (a reconnection that re-listed a reflashed node). Rebuilding
    // is cheap and only happens on a miss.
    this.indexEntities(nodeName);
    return this.entityKeys.get(key)?.get(entityKey);
  }

  /**
   * Return the live client of a node, if any.
   * @param {string} nodeName - The ESPHome node name.
   * @returns {object|undefined} The client, or undefined when not connected.
   * @example
   * const client = manager.getClient('salon');
   */
  getClient(nodeName) {
    return this.clients.get(String(nodeName).toLowerCase());
  }

  /**
   * List the entities a connected node exposes, each carrying its branded
   * `${type}-${objectId}` id — the suffix our feature external ids are built
   * from, so discovery and commands agree on one identifier.
   * @param {string} nodeName - The ESPHome node name.
   * @returns {object[]} The entities, or an empty array when not connected.
   * @example
   * const entities = manager.listEntities('salon');
   */
  listEntities(nodeName) {
    const client = this.getClient(nodeName);
    if (!client) {
      return [];
    }
    return client.getEntitiesWithIds() || [];
  }

  /**
   * Send a command to an entity of a node.
   * @param {string} nodeName - The ESPHome node name.
   * @param {string} entityType - The ESPHome entity type (e.g. 'light').
   * @param {string} objectId - The ESPHome object id.
   * @param {object} command - The command payload, in the client's format.
   * @returns {void}
   * @example
   * manager.command('salon', 'light', 'lamp', { state: true, brightness: 0.5 });
   */
  command(nodeName, entityType, objectId, command) {
    const client = this.getClient(nodeName);
    if (!client) {
      throw new Error(`ESPHome node "${nodeName}" is not connected`);
    }
    client.command(entityId(entityType, objectId), command);
  }

  /**
   * Keep the last state an entity reported (see `lastStates`).
   * @param {string} nodeName - The ESPHome node name.
   * @param {object} entity - The entity.
   * @param {object} event - The state event.
   * @returns {void}
   * @example
   * manager.remember('salon', entity, { key: 1, state: true });
   */
  remember(nodeName, entity, event) {
    // An `event` entity reports something that happened, not a state: never
    // replay it later as if it just happened again.
    if (entity.type === 'event') {
      return;
    }
    const key = String(nodeName).toLowerCase();
    if (!this.lastStates.has(key)) {
      this.lastStates.set(key, new Map());
    }
    this.lastStates.get(key).set(entity.key, { entity, event });
    // A climate state without `mode` is OFF (protobuf omits a zero enum).
    if (entity.type === 'climate' && Number(event.mode) > 0) {
      this.setResumeMode(key, entity.id, Number(event.mode));
    }
  }

  /**
   * The last state an entity reported, found by its branded id.
   * @param {string} nodeName - The ESPHome node name.
   * @param {string} id - The entity id (`${type}-${objectId}`).
   * @returns {object|undefined} The state event, if one was received.
   * @example
   * manager.lastStateOf('salon', 'climate-clim');
   */
  lastStateOf(nodeName, id) {
    return this.lastStatesOf(nodeName).find(({ entity }) => entity.id === id)?.event;
  }

  /**
   * The mode a climate turns on in (see `resumeModes`).
   * @param {string} nodeName - The ESPHome node name.
   * @param {string} id - The climate entity id.
   * @returns {number|undefined} The ESPHome mode.
   * @example
   * manager.resumeModeOf('salon', 'climate-clim'); // 2
   */
  resumeModeOf(nodeName, id) {
    return this.resumeModes.get(String(nodeName).toLowerCase())?.get(id);
  }

  /**
   * Set the mode a climate turns on in.
   * @param {string} nodeName - The ESPHome node name.
   * @param {string} id - The climate entity id.
   * @param {number} mode - The ESPHome mode.
   * @returns {void}
   * @example
   * manager.setResumeMode('salon', 'climate-clim', 3);
   */
  setResumeMode(nodeName, id, mode) {
    const key = String(nodeName).toLowerCase();
    if (!this.resumeModes.has(key)) {
      this.resumeModes.set(key, new Map());
    }
    this.resumeModes.get(key).set(id, mode);
  }

  /**
   * The last state each entity of a node reported, to publish again what
   * Gladys could not take before the device existed.
   * @param {string} nodeName - The ESPHome node name.
   * @returns {Array<{ entity: object, event: object }>} The last states.
   * @example
   * manager.lastStatesOf('salon').forEach(({ entity, event }) => publish(entity, event));
   */
  lastStatesOf(nodeName) {
    return [...(this.lastStates.get(String(nodeName).toLowerCase())?.values() || [])];
  }

  /**
   * List the user-defined actions a connected node declares (`api: actions:`).
   * @param {string} nodeName - The ESPHome node name.
   * @returns {Array<{ key: number, name: string, args: object[] }>} The actions.
   * @example
   * manager.listActions('salon'); // [{ key: 1, name: 'beep', args: [] }]
   */
  listActions(nodeName) {
    const client = this.getClient(nodeName);
    if (!client || !client.services) {
      return [];
    }
    return client.services.list() || [];
  }

  /**
   * Run a user-defined action of a node. The native API acknowledges nothing
   * on most firmwares: a resolved call means "sent to a connected node".
   * @param {string} nodeName - The ESPHome node name.
   * @param {string} actionName - The action name, as declared in the YAML.
   * @param {Record<string, unknown>} values - The arguments by name.
   * @returns {{ key: number, name: string, args: object[] }} The action run.
   * @example
   * manager.runAction('salon', 'play_rtttl', { song: 'two short:d=4,o=5,b=100:16e6,16e6' });
   */
  runAction(nodeName, actionName, values) {
    const client = this.getClient(nodeName);
    if (!client) {
      throw new Error(`ESPHome node "${nodeName}" is not connected`);
    }
    const actions = this.listActions(nodeName);
    const action = actions.find((candidate) => candidate.name === actionName);
    if (!action) {
      const names = actions.map((candidate) => candidate.name).join(', ');
      throw new Error(
        `ESPHome node "${nodeName}" declares no action "${actionName}" (available: ${names || 'none'})`,
      );
    }
    client.services.execute(action.key, encodeActionArguments(action, values));
    return action;
  }

  /**
   * Disconnect one node and forget its client.
   * @param {string} nodeName - The ESPHome node name.
   * @returns {Promise<void>} Resolves once disconnected.
   * @example
   * await manager.disconnect('salon');
   */
  async disconnect(nodeName) {
    const key = String(nodeName).toLowerCase();
    const client = this.clients.get(key);
    if (!client) {
      return;
    }
    this.clients.delete(key);
    this.entityKeys.delete(key);
    this.lastStates.delete(key);
    this.addresses.delete(key);
    this.nodeNames.delete(client);
    try {
      // Graceful path: sends DISCONNECT_REQUEST so the node frees the API slot
      // immediately instead of waiting for its own timeout.
      await client.disconnectAsync();
    } catch (e) {
      logger.debug(`Disconnection of "${nodeName}" failed: ${e.message}`);
    }
  }

  /**
   * Disconnect every node (used on shutdown and before a full reconnection).
   * @returns {Promise<void>} Resolves once every node is disconnected.
   * @example
   * await manager.disconnectAll();
   */
  async disconnectAll() {
    const names = [...this.clients.keys()];
    await Promise.all(names.map((name) => this.disconnect(name)));
  }
}
