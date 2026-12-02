// -----------------------------------------------------------------------------
// Device orchestration: discovery, state publishing and commands.
//
// Bridges the EsphomeManager (raw protocol) and the Gladys SDK. It holds no
// connection state of its own — the manager owns that.
//
// The push model is what makes this integration different from a polling one:
// ESPHome nodes send their state changes as they happen, so states reach Gladys
// through `publishStates()` from the manager's callback, not through `onPoll`.
// -----------------------------------------------------------------------------

import { createLogger, DEVICE_TRANSPORTS } from '@gladysassistant/integration-sdk';
import { describeEntity, isHiddenByDefault } from './esphome/mapping.js';
import {
  readState,
  writeCommand,
  withWireDefaults,
  CLIMATE_CONTROL_KEYS,
} from './esphome/convert.js';
import { writeClimateControl } from './esphome/climate.js';
import {
  EXTERNAL_ID_TYPE,
  MDNS_SERVICE,
  DEFAULT_PORT,
  PARAM_ADDRESS,
  PARAM_VERSION,
  STATE_FLUSH_DELAY_MS,
  STATE_HEARTBEAT_MS,
  SCAN_RETRY_MARGIN_MS,
} from './esphome/constants.js';
import { resolveEncryptionKey } from './config.js';

const logger = createLogger({ name: 'esphome-devices' });

// A scan in flight, shared by concurrent callers. The core rate-limits network
// scans (1 per 10s per integration), and a user clicking "Scan" twice must not
// turn the second click into a 429 that empties the Discover screen.
let inFlightScan = null;

/**
 * List the nodes Gladys ALREADY knows, from the address stored on each device
 * at discovery time (`PARAM_ADDRESS`).
 *
 * This is what makes a device survive a failed scan. mDNS is best-effort
 * multicast: an ESP32 in Wi-Fi power save, an access point that filters
 * multicast, or a scan window that closes too early all produce an empty scan.
 * Without this source, that empty scan published ZERO device and a node the
 * user had been using for weeks silently vanished — even though its address
 * was sitting right there in its device params.
 * @param {object} gladys - The Gladys SDK instance.
 * @returns {Array<{ name: string, host: string, port: number }>} The known nodes.
 * @example
 * const nodes = knownNodes(gladys);
 */
export function knownNodes(gladys) {
  const nodes = [];

  (gladys.devices || []).forEach((device) => {
    let name;
    try {
      name = parseDeviceExternalId(gladys, device.external_id);
    } catch {
      // A device of another integration, or an id we did not write: not ours.
      return;
    }
    const param = (device.params || []).find((entry) => entry.name === PARAM_ADDRESS);
    if (!name || !param) {
      return;
    }
    const [host, port] = String(param.value).split(':');
    if (!host) {
      return;
    }
    nodes.push({ name, host, port: Number(port) || DEFAULT_PORT });
  });

  return nodes;
}

/**
 * Run the core's mDNS scan, retrying once when the core answers that a scan is
 * already running for this integration.
 *
 * That conflict is a restart artifact, not a user error: a scan holds the slot
 * for `scan_duration`, and a container restarted mid-scan (a config update, for
 * instance) starts a fresh process whose own scan lands inside the window the
 * DEAD process opened. The `inFlightScan` guard is per-process and cannot see
 * it. Waiting for the window to close and asking again is all it takes.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object} config - The normalized configuration.
 * @param {number} [retryMarginMs] - Margin added to the wait before retrying.
 * @returns {Promise<object[]>} The raw scan results.
 * @example
 * const results = await runScanWithRetry(gladys, config);
 */
async function runScanWithRetry(gladys, config, retryMarginMs = SCAN_RETRY_MARGIN_MS) {
  const scan = () =>
    gladys.scanNetwork('mdns', { timeoutSeconds: config.scan_duration }).catch(async (e) => {
      if (!/conflict|already running/i.test(e.message || '')) {
        throw e;
      }
      // The previous scan owns the slot until its own duration elapses; the
      // margin covers the core registering the release.
      const waitMs = config.scan_duration * 1000 + retryMarginMs;
      logger.info(`A scan is already running: retrying in ${Math.round(waitMs / 1000)}s`);
      await delay(waitMs);
      return gladys.scanNetwork('mdns', { timeoutSeconds: config.scan_duration });
    });

  if (!inFlightScan) {
    inFlightScan = scan().finally(() => {
      inFlightScan = null;
    });
  }
  return inFlightScan;
}

/**
 * Wait for a delay. The timer is NOT unref'd: this sleep sits between a refused
 * scan and its retry, and letting the process exit through it would silently
 * abandon the scan that is the whole point of the wait.
 * @param {number} ms - How long to wait.
 * @returns {Promise<void>} Resolves once elapsed.
 * @example
 * await delay(1000);
 */
function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Run the core's mDNS scan and keep the ESPHome nodes it found.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object} config - The normalized configuration.
 * @param {number} [retryMarginMs] - Margin before retrying a refused scan.
 * @returns {Promise<Array<{ name: string, host: string, port: number }>>} The
 *   nodes found. Rejects when the scan itself fails.
 * @example
 * const scanned = await scanNodes(gladys, config);
 */
export async function scanNodes(gladys, config, retryMarginMs = SCAN_RETRY_MARGIN_MS) {
  const results = await runScanWithRetry(gladys, config, retryMarginMs);
  const nodes = [];
  (results || []).forEach((result) => {
    const node = parseMdnsResult(result);
    if (node) {
      nodes.push(node);
      return;
    }
    // A PTR answered but carried no usable IPv4. Staying silent here made a
    // partial answer look exactly like no answer at all, with nothing in the
    // logs to tell the two apart.
    if (result && result.name) {
      logger.debug(
        `mDNS result "${result.name}" ignored: no routable IPv4 in ${JSON.stringify(result.addresses || [])}`,
      );
    }
  });
  logger.info(`mDNS scan (${MDNS_SERVICE}): ${nodes.length} ESPHome node(s) found`);
  return nodes;
}

/**
 * Discover the ESPHome nodes to connect to, from three sources merged by
 * priority — each one overriding the previous on the same node name:
 *
 *   1. the nodes Gladys already knows, by their stored address;
 *   2. what the core's mDNS scan reports, which is fresher (a DHCP lease moves);
 *   3. the nodes the user declared by hand, typed for a reason (a node the scan
 *      cannot see), so they win over everything.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object} config - The normalized configuration.
 * @param {number} [retryMarginMs] - Margin before retrying a refused scan; the
 *   tests shorten it, production never passes it.
 * @param {Array<object>} [scanned] - The nodes of a scan that just ran, so
 *   this one does not scan again.
 * @returns {Promise<Array<{ name: string, host: string, port: number }>>} The nodes.
 * @example
 * const nodes = await discoverNodes(gladys, config);
 */
export async function discoverNodes(
  gladys,
  config,
  retryMarginMs = SCAN_RETRY_MARGIN_MS,
  scanned = undefined,
) {
  /** @type {Map<string, { name: string, host: string, port: number }>} */
  const nodes = new Map();

  knownNodes(gladys).forEach((node) => {
    nodes.set(node.name.toLowerCase(), node);
  });
  const knownCount = nodes.size;

  // Integration containers run on a bridge network and never receive mDNS
  // traffic: the core captures it for us (manifest `network_discovery`).
  try {
    const found = scanned || (await scanNodes(gladys, config, retryMarginMs));
    found.forEach((node) => {
      nodes.set(node.name.toLowerCase(), node);
    });
  } catch (e) {
    // A Gladys without mediated discovery, or a scan rate-limited by the core:
    // the known and manually declared nodes must still work.
    logger.warn(`mDNS scan unavailable: ${e.message}`);
    logger.debug(e);
  }

  if (knownCount > 0) {
    logger.info(`${knownCount} node(s) already known by Gladys kept in the discovery`);
  }

  config.nodes.forEach((manual) => {
    // The node name is unknown until it answers; its address stands in, and the
    // real name replaces it once connected (see buildDiscoveredDevices).
    const name = manual.host;
    nodes.set(name.toLowerCase(), { name, host: manual.host, port: manual.port });
  });

  return [...nodes.values()];
}

/**
 * Turn one raw mDNS result into a node descriptor. ESPHome announces its node
 * name in the service instance name, and the reachable address in `addresses`.
 * @param {object} result - A raw mDNS result `{ name, host, addresses, port, txt }`.
 * @returns {{ name: string, host: string, port: number }|null} The node, or null.
 * @example
 * parseMdnsResult({ name: 'salon._esphomelib._tcp.local', addresses: ['192.168.1.42'], port: 6053 });
 */
export function parseMdnsResult(result) {
  if (!result) {
    return null;
  }
  // Strip the service suffix to keep the node name. The trailing dot and the
  // `.local` part are both optional depending on the responder, hence the
  // regex — and a plain `split('.')` would truncate a node named "salon.bas".
  const name = String(result.name || '')
    .replace(new RegExp(`\\.?${MDNS_SERVICE.replace(/\./g, '\\.')}(\\.local)?\\.?$`), '')
    .trim();

  // Prefer a routable IPv4: an mDNS `.local` hostname needs a resolver the
  // container may not have, while the address the scan reports always works.
  const candidates = [...(result.addresses || []), result.host].filter(Boolean);
  const host = candidates.find((address) => /^\d+\.\d+\.\d+\.\d+$/.test(String(address)));
  if (!host || !name) {
    return null;
  }
  return { name, host, port: result.port || DEFAULT_PORT };
}

/**
 * Connect to every discovered node and build the Gladys devices, one per node,
 * carrying the features of all its entities. A node that refuses the connection
 * (wrong key, offline) is skipped with a log rather than failing the whole scan:
 * one unreachable node must not hide the others.
 *
 * A node that DID answer is always published, even when it exposes no usable
 * feature: reaching it is the information the user needs to tell a working
 * setup from a wrong key or an unreachable node.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object} manager - The EsphomeManager instance.
 * @param {object} config - The normalized configuration.
 * @param {Array<object>} [scanned] - The nodes of a scan that just ran.
 * @returns {Promise<object[]>} The Gladys devices, ready to publish.
 * @example
 * const devices = await buildDiscoveredDevices(gladys, manager, config);
 */
export async function buildDiscoveredDevices(gladys, manager, config, scanned = undefined) {
  const nodes = await discoverNodes(gladys, config, SCAN_RETRY_MARGIN_MS, scanned);
  const devices = [];

  for (const node of nodes) {
    try {
      const key = resolveEncryptionKey(config, node.name);
      const client = await manager.connect(node, key, config.connection_timeout);

      // The node reports its REAL name during the handshake, and the manager
      // has already re-filed the connection under it: a node added by hand as
      // "192.168.1.42" is now "salon", so its external id stays stable even if
      // its IP changes later.
      const info = client.deviceInfo() || {};
      const name = info.name || node.name;

      const entities = manager.listEntities(name);
      const device = buildDevice(gladys, { ...node, name }, entities, info);

      // A node that answered is a node the user must SEE, even with no usable
      // feature. Hiding it turned the common "fresh YAML with no entity yet"
      // case into a silent "no device found", indistinguishable from a wrong
      // key or an unreachable node — the user had no way to tell that the
      // handshake had in fact succeeded.
      if (device.features.length === 0) {
        logger.info(
          `ESPHome node "${name}" (${node.host}:${node.port || DEFAULT_PORT}) is reachable but ` +
            `exposes no feature Gladys can use (${entities.length} entity(ies) seen): ` +
            `declare an entity (switch, sensor…) in its YAML`,
        );
      }
      devices.push(device);
    } catch (e) {
      logger.warn(`ESPHome node "${node.name}" (${node.host}) unreachable: ${e.message}`);
      logger.debug(e);
    }
  }

  logger.info(`ESPHome discovery: ${devices.length} device(s) built`);
  return devices;
}

/**
 * Reconnect the known nodes that have no live session.
 *
 * The client library auto-reconnects a session it ONCE established, with its
 * own backoff — that covers a node rebooting or dropping off the Wi-Fi. What it
 * cannot cover is a session that never existed: a node powered off when the
 * container started got its `connect()` rejected, and nothing retries it. This
 * is that missing retry, and it is also what brings a node back after a scan
 * found nothing and the address came from the device params.
 *
 * A node already connected is left alone — `manager.connect()` would return the
 * existing client anyway, but not opening a second socket at all is what keeps
 * the node's handful of API slots free.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object} manager - The EsphomeManager instance.
 * @param {object} config - The normalized configuration.
 * @returns {Promise<number>} How many nodes were reconnected.
 * @example
 * await reconnectKnownNodes(gladys, manager, config);
 */
export async function reconnectKnownNodes(gladys, manager, config) {
  let reconnected = 0;

  for (const node of knownNodes(gladys)) {
    if (manager.getClient(node.name)) {
      continue;
    }
    try {
      await manager.connect(
        node,
        resolveEncryptionKey(config, node.name),
        config.connection_timeout,
      );
      logger.info(`ESPHome node "${node.name}" (${node.host}) reconnected`);
      reconnected += 1;
    } catch (e) {
      // Still unreachable: the next tick tries again. Debug, not warn — a node
      // the user unplugged for good must not spam a warning every minute.
      logger.debug(`Reconnection of "${node.name}" (${node.host}) failed: ${e.message}`);
    }
  }

  return reconnected;
}

/**
 * Build the Gladys device of one node: one device carrying one feature per
 * usable entity dimension.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object} node - The node `{ name, host, port }`.
 * @param {object[]} entities - The entities the node exposes.
 * @param {object} info - The node's `deviceInfo` (version, model…).
 * @returns {object} The Gladys device.
 * @example
 * const device = buildDevice(gladys, node, entities, info);
 */
export function buildDevice(gladys, node, entities, info = {}) {
  const ids = gladys.externalIds(EXTERNAL_ID_TYPE, node.name);
  const features = [];

  // The features the user already created on this node: an entity hidden by
  // default keeps them, since a feature missing from the discovered device is
  // deleted by the core on "Update" (with the scenes using it).
  const created = (gladys.devices || []).find((device) => device.external_id === ids.device);
  const createdIds = new Set(((created && created.features) || []).map((f) => f.external_id));

  entities.forEach((entity) => {
    const descriptors = describeEntity(entity);
    if (
      isHiddenByDefault(entity) &&
      !descriptors.some((d) => createdIds.has(ids.feature(`${entity.id}:${d.key}`)))
    ) {
      return;
    }
    descriptors.forEach((descriptor) => {
      features.push({
        // The entity name is the one the user wrote in their YAML — the most
        // meaningful label available. Several features of one entity are
        // disambiguated by their key (brightness, color…).
        name: featureName(entity, descriptor),
        // `entity.id` is the branded `${type}-${objectId}`; appending the
        // descriptor key makes the feature id, which setValue parses back.
        external_id: ids.feature(`${entity.id}:${descriptor.key}`),
        category: descriptor.category,
        type: descriptor.type,
        read_only: descriptor.readOnly,
        keep_history: descriptor.keepHistory,
        has_feedback: true,
        min: descriptor.min,
        max: descriptor.max,
        ...(descriptor.unit ? { unit: descriptor.unit } : {}),
        // The values an enum-like feature (an AC mode, a fan speed) accepts on
        // this unit, out of the whole Gladys enum its min/max cover.
        ...(descriptor.supportedOptions ? { supported_options: descriptor.supportedOptions } : {}),
      });
    });
  });

  return {
    name: info.friendlyName || node.name,
    external_id: ids.device,
    // Keep the address to reconnect without waiting for a new scan, and the
    // firmware version for display.
    params: [
      { name: PARAM_ADDRESS, value: `${node.host}:${node.port || DEFAULT_PORT}` },
      { name: PARAM_VERSION, value: String(info.esphomeVersion || '') },
    ],
    features,
  };
}

/**
 * Build the display name of a feature. A single-feature entity keeps the plain
 * entity name; a multi-feature one gets its dimension appended.
 * @param {object} entity - The ESPHome entity.
 * @param {object} descriptor - The feature descriptor.
 * @returns {string} The feature name.
 * @example
 * featureName({ name: 'Lamp' }, { key: 'brightness' }); // 'Lamp - brightness'
 */
function featureName(entity, descriptor) {
  const base = entity.name || entity.objectId;
  return descriptor.key === 'state' || descriptor.key === 'press'
    ? base
    : `${base} - ${descriptor.key.replace(/_/g, ' ')}`;
}

/**
 * Publish the states an ESPHome event carries, for the Gladys device that owns
 * the entity. Called on every state change pushed by a node.
 *
 * Only the devices the USER created are considered: an entity discovered but
 * never added to Gladys has no feature to publish to, and the core would reject
 * the unknown external id.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {string} nodeName - The ESPHome node name.
 * @param {object} entity - The entity the event belongs to.
 * @param {object} event - The ESPHome state event.
 * @returns {Promise<void>} Resolves once published (no-op if nothing to send).
 * @example
 * await publishEntityState(gladys, 'salon', entity, event);
 */
export async function publishEntityState(gladys, nodeName, entity, event) {
  const ids = gladys.externalIds(EXTERNAL_ID_TYPE, nodeName);
  const deviceExternalId = ids.device;

  const device = (gladys.devices || []).find((d) => d.external_id === deviceExternalId);
  if (!device) {
    return;
  }

  // A feature id ends with `<entityId>:<descriptorKey>`; the descriptors carry
  // the read logic, so rebuild them for this entity and match by external id.
  const descriptors = describeEntity(entity);
  const states = [];

  descriptors.forEach((descriptor) => {
    const externalId = ids.feature(`${entity.id}:${descriptor.key}`);
    const feature = (device.features || []).find((f) => f.external_id === externalId);
    if (!feature) {
      return;
    }
    const value = readState(
      // The read needs the category (a cover state is not a boolean), the
      // entity type (a valve reads its position) and, for a fan, the number of
      // speed levels the firmware declares.
      { ...descriptor, entityType: entity.type, speedCount: entity.supportedSpeedCount },
      event,
    );
    if (value === undefined || value === null) {
      return;
    }
    // A `binary_sensor` reports an event as much as a level: its 0 -> 1 -> 0
    // transitions must survive the batching window (see enqueueStates), while a
    // measurement is free to collapse to its latest reading.
    const keepTransitions = entity.type === 'binary_sensor' && descriptor.key === 'state';
    if (descriptor.key === 'ring') {
      // A ring is a moment, not a level: a 1 -> 0 pulse, as the Gladys front
      // expects from a doorbell, so each ring is a change scenes can see.
      states.push(
        { device_feature_external_id: externalId, state: value, keepTransitions: true },
        { device_feature_external_id: externalId, state: 0, keepTransitions: true },
      );
      return;
    }
    states.push(
      typeof value === 'object'
        ? { device_feature_external_id: externalId, ...value }
        : { device_feature_external_id: externalId, state: value, keepTransitions },
    );
  });

  if (states.length > 0) {
    await enqueueStates(gladys, states);
  }
}

// --- State batching ----------------------------------------------------------
// ESPHome pushes one event PER ENTITY, and publishing each one on arrival meant
// one HTTP request per entity. A node reporting a dozen entities several times a
// second (an mmWave sensor tracking targets) exhausted the core's states rate
// limit, which answered "Too Many Requests" and dropped the states.
//
// States are therefore collected over a short window and sent together. The
// buffer is keyed by feature external id, so a feature that changes twice in the
// same window is sent ONCE, with its latest value — the intermediate value is
// already stale by the time the window closes, and history keeps the reading
// that actually held.
//
// That collapsing is right for a MEASUREMENT and wrong for a BINARY state. A
// temperature only ever has a latest value, but an mmWave `has_moving_target`
// that goes 0 -> 1 -> 0 inside one window is reporting a movement that HAPPENED:
// keeping only the last value publishes 0 after 0, the feature never appears to
// change, and no scene can trigger on it. So a binary feature whose pending
// value differs from the incoming one is not overwritten — both are sent, in
// order, and the transition survives the batching.

/**
 * Pending states, keyed by feature external id. The value is an ARRAY: a
 * measurement keeps a single entry (latest wins), a binary feature keeps the
 * transitions it went through during the window.
 */
const pendingStates = new Map();
/** @type {NodeJS.Timeout|null} Timer of the flush in flight. */
let flushTimer = null;
/** @type {Promise<void>|null} Flush currently running, to serialize the sends. */
let flushInFlight = null;

/**
 * Queue states for the next flush, replacing any pending value of the same
 * feature. Resolves as soon as the states are queued — the send itself happens
 * on the flush, whose failures are logged there.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object[]} states - The states to publish.
 * @returns {Promise<void>} Resolves once queued.
 * @example
 * await enqueueStates(gladys, [{ device_feature_external_id: id, state: 21.5 }]);
 */
async function enqueueStates(gladys, states) {
  states.forEach((state) => {
    const pending = pendingStates.get(state.device_feature_external_id);
    if (!pending) {
      pendingStates.set(state.device_feature_external_id, [state]);
      return;
    }
    const previous = pending[pending.length - 1];
    // Only a binary feature keeps its intermediate values, and only when the
    // value actually changes: a node republishing the same 1 every second is
    // still collapsed, which is what keeps the rate limit at bay.
    if (state.keepTransitions && previous.state !== state.state) {
      pending.push(state);
      return;
    }
    pending[pending.length - 1] = state;
  });

  if (flushTimer) {
    return;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    // Chain onto the flush in flight: two overlapping `publishStates` calls
    // would race, and the rate limit is exactly what we are trying to respect.
    flushInFlight = Promise.resolve(flushInFlight)
      .then(() => flushPendingStates(gladys))
      .catch(() => {});
  }, STATE_FLUSH_DELAY_MS);
  // The timer must not keep the process alive on its own: a pending flush is
  // never a reason to delay a shutdown.
  if (typeof flushTimer.unref === 'function') {
    flushTimer.unref();
  }
}

/**
 * Send every pending state that changed since the last one published.
 *
 * Most ESPHome sensors report on a fixed `update_interval`, changed or not: a
 * temperature that holds at 21.5 still arrives every minute, and each copy
 * counts against the core's states rate limit. `publishChangedStates` drops
 * the repeats (a binary transition inside the batch is kept: it compares each
 * entry with the one before it), re-sends an unchanged value once an hour so
 * a dashboard never looks stale, and splits the batches the core accepts. It
 * forgets what it sent when the user creates or deletes a device, so a new
 * device always receives its first values.
 * @param {object} gladys - The Gladys SDK instance.
 * @returns {Promise<void>} Resolves once every batch is sent.
 * @example
 * await flushPendingStates(gladys);
 */
async function flushPendingStates(gladys) {
  if (pendingStates.size === 0) {
    return;
  }
  // `keepTransitions` is our own bookkeeping, not part of the state the core
  // accepts; strip it on the way out.
  const states = [...pendingStates.values()]
    .flat()
    .map(({ keepTransitions: _drop, ...state }) => state);
  pendingStates.clear();

  try {
    await gladys.publishChangedStates(states, { heartbeat: STATE_HEARTBEAT_MS });
  } catch (e) {
    // A failed batch is dropped rather than retried: ESPHome pushes states
    // continuously, so the next event carries a fresher value than the one we
    // would be replaying — and retrying into a rate limit makes it worse. The
    // SDK forgets what Gladys refused, so the next reading goes through.
    logger.warn(`Publishing ${states.length} state(s) failed: ${e.message}`);
    logger.debug(e);
  }
}

/**
 * Flush the pending states immediately (used on shutdown, so the last readings
 * are not lost with the process).
 * @param {object} gladys - The Gladys SDK instance.
 * @returns {Promise<void>} Resolves once flushed.
 * @example
 * await flushStates(gladys);
 */
export async function flushStates(gladys) {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  await Promise.resolve(flushInFlight).catch(() => {});
  await flushPendingStates(gladys);
}

/**
 * Apply a Gladys command on an ESPHome entity.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object} manager - The EsphomeManager instance.
 * @param {object} device - The Gladys device.
 * @param {object} feature - The Gladys feature being actioned.
 * @param {number|string} value - The requested value (a string for a text feature).
 * @returns {Promise<void>} Resolves once the command is sent.
 * @example
 * await setDeviceValue(gladys, manager, device, feature, 1);
 */
export async function setDeviceValue(gladys, manager, device, feature, value) {
  const { nodeName, entityType, objectId, featureKey } = parseFeatureExternalId(
    gladys,
    feature.external_id,
  );

  const entity = findEntity(manager, nodeName, entityType, objectId);
  if (entityType === 'climate' && CLIMATE_CONTROL_KEYS.includes(featureKey)) {
    await setClimateControl(gladys, manager, { nodeName, entity, feature, featureKey, value });
    return;
  }
  const command = writeCommand(
    {
      key: featureKey,
      category: feature.category,
      type: feature.type,
      entityType,
      speedCount: entity && entity.supportedSpeedCount,
    },
    value,
  );

  if (command === null) {
    throw new Error(`ESPHome: feature "${feature.external_id}" is not commandable`);
  }

  logger.debug(`ESPHome command ${nodeName}/${entityType}-${objectId}: ${JSON.stringify(command)}`);
  manager.command(nodeName, entityType, objectId, command);
}

/**
 * Apply a Gladys value to an air-conditioning feature of a climate. The write
 * depends on the whole climate state (see climate.js): a unit that is off only
 * records the mode it will turn on in, and that mode is published right away
 * since the node will report nothing.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {object} manager - The EsphomeManager instance.
 * @param {object} target - `{ nodeName, entity, feature, featureKey, value }`.
 * @returns {Promise<void>} Resolves once the command is sent.
 */
async function setClimateControl(
  gladys,
  manager,
  { nodeName, entity, feature, featureKey, value },
) {
  if (!entity) {
    throw new Error(`ESPHome node "${nodeName}" is not connected`);
  }
  const state = manager.lastStateOf?.(nodeName, entity.id);
  const write = writeClimateControl(featureKey, Number(value), {
    entity,
    state: state && withWireDefaults(state),
    resumeMode: manager.resumeModeOf?.(nodeName, entity.id),
  });
  if (write === null) {
    throw new Error(`ESPHome: value ${value} is not supported by "${feature.external_id}"`);
  }
  if (write.resumeMode !== undefined) {
    logger.debug(
      `ESPHome ${nodeName}/${entity.id} is off: it will turn on in mode ${write.resumeMode}`,
    );
    manager.setResumeMode(nodeName, entity.id, write.resumeMode);
    await enqueueStates(gladys, [
      { device_feature_external_id: feature.external_id, state: Number(value) },
    ]);
    return;
  }
  logger.debug(`ESPHome command ${nodeName}/${entity.id}: ${JSON.stringify(write.command)}`);
  manager.command(nodeName, 'climate', entity.objectId, write.command);
}

/**
 * Parse a feature external id back into its ESPHome coordinates.
 *
 * Shape: `ext:<selector>:esphome:<nodeName>:<entityType>-<objectId>:<featureKey>`.
 * The node name and the object id can both contain dashes, so the split is done
 * from the RIGHT (the feature key is last, the entity id before it) — splitting
 * from the left would break on a node named "salon-bas".
 * @param {object} gladys - The Gladys SDK instance.
 * @param {string} externalId - The feature external id.
 * @returns {{ nodeName: string, entityType: string, objectId: string, featureKey: string }} The coordinates.
 * @example
 * parseFeatureExternalId(gladys, 'ext:sel:esphome:salon:light-lamp:brightness');
 */
export function parseFeatureExternalId(gladys, externalId) {
  const prefix = `${gladys.externalId(EXTERNAL_ID_TYPE)}:`;
  if (!String(externalId).startsWith(prefix)) {
    throw new Error(`ESPHome feature external_id is invalid: "${externalId}"`);
  }
  const rest = String(externalId).slice(prefix.length);

  // rest = "<nodeName>:<entityType>-<objectId>:<featureKey>"
  const parts = rest.split(':');
  if (parts.length < 3) {
    throw new Error(`ESPHome feature external_id is invalid: "${externalId}"`);
  }
  const featureKey = parts.pop();
  const entityId = parts.pop();
  // Whatever is left is the node name, which may itself contain colons only if
  // the user named it so — rejoining keeps it intact.
  const nodeName = parts.join(':');

  // The entity id is "<type>-<objectId>", and the FIRST dash separates them:
  // an entity type never contains one, an object id may.
  const dash = entityId.indexOf('-');
  if (dash <= 0) {
    throw new Error(`ESPHome entity id is invalid: "${entityId}"`);
  }

  return {
    nodeName,
    entityType: entityId.slice(0, dash),
    objectId: entityId.slice(dash + 1),
    featureKey,
  };
}

/**
 * Extract the node name from a DEVICE external id
 * (`ext:<selector>:esphome:<nodeName>`).
 * @param {object} gladys - The Gladys SDK instance.
 * @param {string} externalId - The device external id.
 * @returns {string} The ESPHome node name.
 * @example
 * parseDeviceExternalId(gladys, 'ext:sel:esphome:salon'); // 'salon'
 */
export function parseDeviceExternalId(gladys, externalId) {
  const prefix = `${gladys.externalId(EXTERNAL_ID_TYPE)}:`;
  if (!String(externalId).startsWith(prefix)) {
    throw new Error(`ESPHome device external_id is invalid: "${externalId}"`);
  }
  return String(externalId).slice(prefix.length);
}

/**
 * Find an entity on a connected node.
 * @param {object} manager - The EsphomeManager instance.
 * @param {string} nodeName - The ESPHome node name.
 * @param {string} entityType - The entity type.
 * @param {string} objectId - The entity object id.
 * @returns {object|undefined} The entity, or undefined when not found.
 */
function findEntity(manager, nodeName, entityType, objectId) {
  return manager
    .listEntities(nodeName)
    .find((entity) => entity.type === entityType && entity.objectId === objectId);
}

/**
 * Publish the reachability of the integration devices as a Gladys transport
 * badge. ESPHome is a local protocol, so a connected node is `local` and a
 * disconnected one is `unreachable`.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {string} nodeName - The ESPHome node name.
 * @param {boolean} connected - Whether the node is connected.
 * @returns {Promise<void>} Resolves once published.
 * @example
 * await publishNodeTransport(gladys, 'salon', true);
 */
export async function publishNodeTransport(gladys, nodeName, connected) {
  const ids = gladys.externalIds(EXTERNAL_ID_TYPE, nodeName);
  try {
    await gladys.publishTransports([
      {
        external_id: ids.device,
        transport: connected ? DEVICE_TRANSPORTS.LOCAL : DEVICE_TRANSPORTS.UNREACHABLE,
      },
    ]);
  } catch (e) {
    // Unknown external ids are ignored by Gladys, but a transient API error
    // must not take the connection callback down with it.
    logger.debug(`Publishing the transport of "${nodeName}" failed: ${e.message}`);
  }
}

/**
 * Compare the address of missing nodes with what a scan just found.
 * @param {Array<{ name: string, host: string, port: number }>} missing - The
 *   missing nodes, at the address they are tried at.
 * @param {Array<{ name: string, host: string, port: number }>} scanned - The
 *   nodes of the scan.
 * @returns {Array<{ name: string, from: string, to: object }>} The nodes found
 *   at another address, `to` being the node to connect to.
 * @example
 * findMovedNodes([{ name: 'salon', host: '192.168.1.42', port: 6053 }], scanned);
 */
export function findMovedNodes(missing, scanned) {
  const found = new Map(scanned.map((node) => [node.name.toLowerCase(), node]));
  const moved = [];
  missing.forEach((node) => {
    const now = found.get(String(node.name).toLowerCase());
    const port = node.port || DEFAULT_PORT;
    if (now && (now.host !== node.host || (now.port || DEFAULT_PORT) !== port)) {
      moved.push({ name: node.name, from: `${node.host}:${port}`, to: now });
    }
  });
  return moved;
}
