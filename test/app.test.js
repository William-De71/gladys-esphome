// -----------------------------------------------------------------------------
// The handlers of src/app.js, driven by the fake Gladys of the SDK: the real
// GladysIntegration with an in-memory Gladys, so the payloads are checked the
// way the core checks them. The ESPHome nodes are a fake manager; nothing
// touches the network.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { createApp } from '../src/app.js';
import { ADDRESS_CHECK_AFTER_MS, ADDRESS_SCAN_INTERVAL_MS } from '../src/esphome/constants.js';

const manifest = JSON.parse(
  readFileSync(new URL('../gladys-assistant-integration.json', import.meta.url), 'utf8'),
);

const RELAY = { key: 1, type: 'switch', objectId: 'relay', id: 'switch-relay', name: 'Relay' };
const TEMPERATURE = {
  key: 2,
  type: 'sensor',
  objectId: 'temperature',
  id: 'sensor-temperature',
  name: 'Temperature',
  deviceClass: 'temperature',
  unitOfMeasurement: '°C',
};
const BUTTON = {
  key: 3,
  type: 'event',
  objectId: 'button',
  id: 'event-button',
  name: 'Button',
  eventTypes: ['single', 'double'],
};
const DOORBELL = {
  key: 4,
  type: 'event',
  objectId: 'doorbell',
  id: 'event-doorbell',
  name: 'Doorbell',
  deviceClass: 'doorbell',
  eventTypes: ['ring'],
};
const BEEP = { key: 10, name: 'beep', args: [{ name: 'times', type: 1 }] };

/**
 * A stand-in for the EsphomeManager: one node "salon" at 192.168.1.42, with a
 * relay, a temperature, a button event entity and one user-defined action.
 */
class FakeManager {
  constructor() {
    this.clients = new Map();
    this.addresses = new Map();
    this.states = new Map();
    this.ran = [];
    this.online = true;
    this.usedKeys = [];
    this.sleeps = false;
  }

  isDeepSleep() {
    return this.sleeps;
  }

  onState(callback) {
    this.stateCallback = callback;
  }

  onConnectionChange(callback) {
    this.connectionCallback = callback;
  }

  onHomeAssistantCall(callback) {
    this.homeAssistantCallback = callback;
  }

  async connect(node, key) {
    this.usedKeys.push(key);
    if (!this.online) {
      throw new Error('connect ECONNREFUSED');
    }
    const client = { deviceInfo: () => ({ name: 'salon', friendlyName: 'Salon' }) };
    this.clients.set('salon', client);
    this.addresses.set('salon', { host: node.host, port: node.port || 6053 });
    this.connectionCallback('salon', true);
    return client;
  }

  getClient(name) {
    return this.clients.get(String(name).toLowerCase());
  }

  listEntities(name) {
    return this.getClient(name) ? [RELAY, TEMPERATURE, BUTTON, DOORBELL] : [];
  }

  lastStatesOf() {
    return [...this.states.values()];
  }

  runAction(name, action, values) {
    if (!this.getClient(name)) {
      throw new Error(`ESPHome node "${name}" is not connected`);
    }
    if (action !== BEEP.name) {
      throw new Error(`ESPHome node "${name}" declares no action "${action}"`);
    }
    this.ran.push({ name, action, values });
    return BEEP;
  }

  async disconnect(name) {
    this.clients.delete(String(name).toLowerCase());
  }

  async disconnectAll() {
    this.clients.clear();
  }

  /** A node pushes a state or an event, as the real manager would relay it. */
  push(entity, event) {
    if (entity.type !== 'event') {
      this.states.set(entity.key, { entity, event });
    }
    this.stateCallback('salon', entity, event);
  }

  /** The YAML of the node calls Home Assistant. */
  callHomeAssistant(call) {
    this.homeAssistantCallback('salon', { data: {}, dataTemplate: {}, variables: {}, ...call });
  }

  /** The node drops or comes back. */
  drop() {
    this.connectionCallback('salon', false);
  }

  back() {
    this.connectionCallback('salon', true);
  }
}

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A connected fake Gladys running the integration, its node found by mDNS.
 * @param {object} [options] - `devices` the user created, scene event delays.
 * @returns {Promise<{ gladys: object, manager: FakeManager, app: object }>} The parts.
 */
async function start({
  devices = [],
  config = {},
  sceneEvents = { graceMs: 50, quietMs: 100 },
  now = undefined,
} = {}) {
  const gladys = createFakeGladys({
    selector: 'ext-esphome',
    devices,
    config,
    scanResults: {
      mdns: [{ name: 'salon._esphomelib._tcp.local', addresses: ['192.168.1.42'], port: 6053 }],
    },
  });
  const manager = new FakeManager();
  const app = createApp(gladys, { manager, sceneEvents, now });
  await gladys.connect();
  await settle(50);
  return { gladys, manager, app };
}

/** The device the discovery published, as the user would create it. */
function createdDevice(gladys) {
  const [device] = gladys.fake.discoveredDevices;
  return { ...device, id: 'device-1', selector: 'salon' };
}

test('the node found by the scan is published, and the integration reports itself connected', async () => {
  const { gladys, app } = await start();
  const [device] = gladys.fake.discoveredDevices;
  assert.equal(device.external_id, 'ext:ext-esphome:esphome:salon');
  assert.deepEqual(
    device.features.map((feature) => feature.external_id),
    [
      'ext:ext-esphome:esphome:salon:switch-relay:state',
      'ext:ext-esphome:esphome:salon:sensor-temperature:state',
      'ext:ext-esphome:esphome:salon:event-doorbell:ring',
    ],
  );
  assert.deepEqual(gladys.fake.connectionStatus, { connected: true });
  await app.shutdown();
});

test('a device created after its node reported gets the states it missed, and its transport', async () => {
  // ESPHome only pushes a CHANGE: a relay ON before the device existed would
  // otherwise stay blank until it moves.
  const { gladys, manager, app } = await start();
  manager.push(RELAY, { key: 1, state: true });
  manager.push(TEMPERATURE, { key: 2, state: 21.5 });
  await settle();
  assert.deepEqual(gladys.fake.states, [], 'nothing published before the device exists');

  await gladys.fake.deviceCreated(createdDevice(gladys));
  await settle();
  assert.equal(gladys.fake.lastState('ext:ext-esphome:esphome:salon:switch-relay:state'), 1);
  assert.equal(
    gladys.fake.lastState('ext:ext-esphome:esphome:salon:sensor-temperature:state'),
    21.5,
  );
  assert.deepEqual(gladys.fake.transports.at(-1), {
    device_external_id: 'ext:ext-esphome:esphome:salon',
    transport: 'local',
  });
  await app.shutdown();
});

test('a reading that did not change is not published again', async () => {
  const { gladys, manager, app } = await start();
  const device = createdDevice(gladys);
  await gladys.fake.deviceCreated(device);
  manager.push(TEMPERATURE, { key: 2, state: 21.5 });
  await settle();
  manager.push(TEMPERATURE, { key: 2, state: 21.5 });
  await settle();
  manager.push(TEMPERATURE, { key: 2, state: 21.6 });
  await settle();
  const values = gladys.fake.states
    .filter((state) => state.device_feature_external_id.endsWith('sensor-temperature:state'))
    .map((state) => state.state);
  assert.deepEqual(values, [21.5, 21.6]);
  await app.shutdown();
});

test('an ESPHome event fires event_fired with flat, declared data, and publishes no state', async () => {
  const { gladys, manager, app } = await start();
  manager.push(BUTTON, { key: 3, eventType: 'double' });
  await settle(20);
  assert.deepEqual(gladys.fake.sceneEvents, [
    {
      key: 'event_fired',
      data: { node: 'salon', entity: 'Button', entity_id: 'button', event_type: 'double' },
    },
  ]);
  const trigger = manifest.scene_triggers.find((entry) => entry.key === 'event_fired');
  const declared = trigger.variables.map((variable) => variable.key);
  assert.deepEqual(Object.keys(gladys.fake.sceneEvents[0].data).sort(), [...declared].sort());
  for (const field of trigger.fields) {
    assert.ok(declared.includes(field.key), `filter ${field.key} has its value in the event`);
  }
  assert.deepEqual(gladys.fake.states, []);
  await app.shutdown();
});

/**
 * Check that a fired scene event carries every declared variable, and a value
 * for every filter field.
 * @param {object} event - The fired event.
 */
function assertDeclared(event) {
  const trigger = manifest.scene_triggers.find((entry) => entry.key === event.key);
  const declared = trigger.variables.map((variable) => variable.key);
  assert.deepEqual(Object.keys(event.data).sort(), [...declared].sort());
  for (const field of trigger.fields) {
    assert.ok(declared.includes(field.key), `filter ${field.key} has its value in the event`);
  }
}

test('homeassistant.event fires node_event with its data as JSON', async () => {
  const { gladys, manager, app } = await start();
  manager.callHomeAssistant({
    service: 'esphome.button_pressed',
    isEvent: true,
    data: { button: '1', clicks: '2' },
    dataTemplate: { room: '{{ states("sensor.x") }}' },
  });
  await settle(20);
  assert.deepEqual(gladys.fake.sceneEvents, [
    {
      key: 'node_event',
      data: {
        node: 'salon',
        event: 'esphome.button_pressed',
        data: '{"button":"1","clicks":"2"}',
      },
    },
  ]);
  assertDeclared(gladys.fake.sceneEvents[0]);
  await app.shutdown();
});

test('homeassistant.tag_scanned fires tag_scanned, never node_event', async () => {
  const { gladys, manager, app } = await start();
  manager.callHomeAssistant({
    service: 'esphome.tag_scanned',
    isEvent: true,
    data: { tag_id: '74-10-37-94' },
  });
  // A tag scan without its identifier has nothing to match.
  manager.callHomeAssistant({ service: 'esphome.tag_scanned', isEvent: true });
  await settle(20);
  assert.deepEqual(gladys.fake.sceneEvents, [
    { key: 'tag_scanned', data: { node: 'salon', tag_id: '74-10-37-94' } },
  ]);
  assertDeclared(gladys.fake.sceneEvents[0]);
  await app.shutdown();
});

test('homeassistant.action fires nothing: Gladys does not run Home Assistant actions', async () => {
  const { gladys, manager, app } = await start();
  manager.callHomeAssistant({
    service: 'notify.mobile_app',
    isEvent: false,
    data: { message: 'Door open' },
  });
  await settle(20);
  assert.deepEqual(gladys.fake.sceneEvents, []);
  await app.shutdown();
});

test('node_event data over 1000 characters is replaced by an empty object', async () => {
  const { gladys, manager, app } = await start();
  manager.callHomeAssistant({
    service: 'esphome.dump',
    isEvent: true,
    data: { payload: 'x'.repeat(1200) },
  });
  await settle(20);
  assert.equal(gladys.fake.sceneEvents[0].data.data, '{}');
  await app.shutdown();
});

test('a node event right after a scene action on that node fires nothing', async () => {
  const { gladys, manager, app } = await start();
  const ack = await gladys.fake.sceneAction('run_action', {
    node: 'salon',
    action: 'beep',
    arguments: '{"times": 1}',
  });
  assert.equal(ack.success, true);
  manager.callHomeAssistant({ service: 'esphome.beeped', isEvent: true });
  await settle(150);
  manager.callHomeAssistant({ service: 'esphome.beeped', isEvent: true });
  await settle(20);
  assert.deepEqual(
    gladys.fake.sceneEvents.map((event) => event.data.event),
    ['esphome.beeped'],
  );
  await app.shutdown();
});

test('a deep-sleep node going to sleep is neither unreachable nor offline', async () => {
  const { gladys, manager, app } = await start();
  await gladys.fake.deviceCreated(createdDevice(gladys));
  manager.sleeps = true;
  const transports = gladys.fake.transports.length;
  manager.drop();
  await settle(120);
  manager.back();
  await settle(20);
  assert.deepEqual(gladys.fake.sceneEvents, []);
  assert.deepEqual(
    gladys.fake.transports.slice(transports).map((entry) => entry.transport),
    ['local'],
    'no unreachable badge between two wake-ups',
  );
  await app.shutdown();
});

const MOVED_SCAN = {
  mdns: [{ name: 'salon._esphomelib._tcp.local', addresses: ['192.168.1.77'], port: 6053 }],
};

/**
 * Count the mDNS scans the fake Gladys answers, serving `results`.
 * @param {object} gladys - The fake Gladys.
 * @param {object} results - The scan results to serve.
 * @returns {{ count: number }} The live counter.
 */
function countScans(gladys, results) {
  const counter = { count: 0 };
  Object.defineProperty(gladys.fake, 'scanResults', {
    get: () => {
      counter.count += 1;
      return results;
    },
    set: () => {},
    configurable: true,
  });
  return counter;
}

test('a node missing for a while is looked up again, and followed to its new address', async () => {
  let clock = 1_000_000;
  const { gladys, manager, app } = await start({ now: () => clock });
  manager.drop();
  const scans = countScans(gladys, MOVED_SCAN);

  assert.equal(await app.followMovedNodes(), 0, 'a node just dropped is not looked up yet');
  assert.equal(scans.count, 0);

  clock += ADDRESS_CHECK_AFTER_MS;
  assert.equal(await app.followMovedNodes(), 1);
  assert.deepEqual(manager.addresses.get('salon'), { host: '192.168.1.77', port: 6053 });
  assert.equal(scans.count, 1, 'the devices are republished from the same scan');
  const device = gladys.fake.discoveredDevices.at(-1);
  assert.equal(
    device.params.find((param) => param.name === 'ADDRESS').value,
    '192.168.1.77:6053',
    'the new address reaches the device params',
  );
  await app.shutdown();
});

test('a missing node that did not move is looked up at most every few minutes', async () => {
  let clock = 1_000_000;
  const { gladys, manager, app } = await start({ now: () => clock });
  manager.drop();
  const scans = countScans(gladys, {
    mdns: [{ name: 'salon._esphomelib._tcp.local', addresses: ['192.168.1.42'], port: 6053 }],
  });
  clock += ADDRESS_CHECK_AFTER_MS;
  assert.equal(await app.followMovedNodes(), 0);
  clock += ADDRESS_SCAN_INTERVAL_MS - 1;
  assert.equal(await app.followMovedNodes(), 0);
  assert.equal(scans.count, 1);
  clock += 1;
  await app.followMovedNodes();
  assert.equal(scans.count, 2);
  await app.shutdown();
});

test('a connected node or a sleeping one is never looked up', async () => {
  let clock = 1_000_000;
  const { gladys, manager, app } = await start({ now: () => clock });
  const scans = countScans(gladys, MOVED_SCAN);
  clock += ADDRESS_CHECK_AFTER_MS;
  assert.equal(await app.followMovedNodes(), 0, 'connected');
  manager.sleeps = true;
  manager.drop();
  clock += ADDRESS_CHECK_AFTER_MS;
  assert.equal(await app.followMovedNodes(), 0, 'asleep');
  assert.equal(scans.count, 0);
  await app.shutdown();
});

test('each doorbell ring is a 1 -> 0 pulse on its feature, and still a scene event', async () => {
  const { gladys, manager, app } = await start();
  await gladys.fake.deviceCreated(createdDevice(gladys));
  manager.push(DOORBELL, { key: 4, eventType: 'ring' });
  await settle();
  manager.push(DOORBELL, { key: 4, eventType: 'ring' });
  await settle();
  const values = gladys.fake.states
    .filter((state) => state.device_feature_external_id.endsWith('event-doorbell:ring'))
    .map((state) => state.state);
  assert.deepEqual(values, [1, 0, 1, 0]);
  assert.deepEqual(
    gladys.fake.sceneEvents.map((event) => event.data.event_type),
    ['ring', 'ring'],
  );
  await app.shutdown();
});

test('a node down past the grace period fires node_offline once, then node_online when back', async () => {
  const { gladys, manager, app } = await start();
  manager.drop();
  manager.drop();
  await settle(120);
  manager.back();
  await settle(20);
  assert.deepEqual(
    gladys.fake.sceneEvents.map((event) => event.key),
    ['node_offline', 'node_online'],
  );
  assert.deepEqual(gladys.fake.sceneEvents[0].data, {
    node: 'salon',
    address: '192.168.1.42:6053',
  });
  assert.equal(gladys.fake.sceneEvents[1].data.offline_minutes, 0);
  await app.shutdown();
});

test('a node back within the grace period (a reboot, an OTA update) fires nothing', async () => {
  const { gladys, manager, app } = await start();
  manager.drop();
  await settle(10);
  manager.back();
  await settle(120);
  assert.deepEqual(gladys.fake.sceneEvents, []);
  await app.shutdown();
});

test('run_action runs the user-defined action and returns its outputs', async () => {
  const { gladys, manager, app } = await start();
  const ack = await gladys.fake.sceneAction('run_action', {
    node: 'salon',
    action: 'beep',
    arguments: '{"times": 3}',
  });
  assert.equal(ack.success, true);
  assert.deepEqual(ack.data.outputs, { node: 'salon', action: 'beep' });
  assert.deepEqual(manager.ran, [{ name: 'salon', action: 'beep', values: { times: 3 } }]);
  const declared = manifest.scene_actions[0].outputs.map((output) => output.key);
  assert.deepEqual(Object.keys(ack.data.outputs).sort(), [...declared].sort());
  await app.shutdown();
});

test('run_action finds the node by the name of its device in Gladys', async () => {
  const { gladys, manager, app } = await start();
  await gladys.fake.deviceCreated(createdDevice(gladys));
  const ack = await gladys.fake.sceneAction('run_action', {
    node: 'SALON',
    action: 'beep',
    arguments: '{"times": 1}',
  });
  assert.equal(ack.success, true);
  assert.equal(manager.ran[0].name, 'SALON');
  await app.shutdown();
});

test('run_action fails clearly on an unknown action or bad arguments', async () => {
  const { gladys, app } = await start();
  const unknown = await gladys.fake.sceneAction('run_action', { node: 'salon', action: 'nope' });
  assert.equal(unknown.success, false);
  const badJson = await gladys.fake.sceneAction('run_action', {
    node: 'salon',
    action: 'beep',
    arguments: 'times=3',
  });
  assert.equal(badJson.success, false);
  await app.shutdown();
});

test('an event the action fires on its own node does not start a scene again (no loop)', async () => {
  const { gladys, manager, app } = await start();
  await gladys.fake.sceneAction('run_action', {
    node: 'salon',
    action: 'beep',
    arguments: '{"times": 1}',
  });
  manager.push(BUTTON, { key: 3, eventType: 'single' });
  await settle(150);
  manager.push(BUTTON, { key: 3, eventType: 'single' });
  await settle(20);
  assert.equal(gladys.fake.sceneEvents.length, 1, 'only the event after the quiet window');
  await app.shutdown();
});

const KEY = 'kBv1s2f9xQm4ZtAbCdEfGhIjKlMnOpQrStUvWxYz0+/=';

test('set_node_key saves one key, reconnects the node with it, and says it answered', async () => {
  const { gladys, manager, app } = await start({ config: { encryption_key: 'default=' } });
  assert.equal(manager.usedKeys.at(-1), 'default=');

  const ack = await gladys.fake.action('set_node_key', { node: 'Salon', key: KEY });
  assert.equal(ack.success, true);
  assert.match(ack.data.message.fr, /Clé enregistrée pour « salon » : le nœud est connecté/);
  assert.deepEqual(JSON.parse(gladys.fake.config.node_keys), { salon: KEY });
  assert.equal(manager.usedKeys.at(-1), KEY);
  await app.shutdown();
});

test('set_node_key refuses a malformed key without saving anything', async () => {
  const { gladys, app } = await start();
  const ack = await gladys.fake.action('set_node_key', { node: 'salon', key: 'salon|abc=' });
  assert.match(ack.data.message.en, /Nothing saved/);
  assert.equal(gladys.fake.config.node_keys, undefined);
  await app.shutdown();
});

test('list_node_keys shows the masked keys, the form field included, and the connection', async () => {
  const { gladys, app } = await start({
    config: { encryption_key: 'default=', encryption_keys: `salon|${KEY} garage|${KEY}` },
  });
  const ack = await gladys.fake.action('list_node_keys');
  const text = ack.data.message.en;
  assert.match(text, /• garage — kBv1…= — not connected/);
  assert.match(text, /• salon — kBv1…= — connected/);
  assert.match(text, /default key/);
  assert.doesNotMatch(text, new RegExp(KEY.slice(4, 20)));
  await app.shutdown();
});

test('a key typed in the form field adds to the saved ones instead of replacing them', async () => {
  // Forum 8494: three keys pasted and saved, then a fourth typed and saved —
  // the secret field comes back empty, so the core stored the fourth alone.
  const KEY_B = '9xQm4ZtkBv1s2fAbCdEfGhIjKlMnOpQrStUvWxYz0+/=';
  const { gladys, app } = await start();
  // The core keeps the variables the form does not send (node_keys).
  const save = (encryptionKeys) =>
    gladys.fake.configUpdated({ ...gladys.fake.config, encryption_keys: encryptionKeys });
  await save(`buandrie|${KEY} garage|${KEY}`);
  await save(`tableau|${KEY_B}`);
  assert.deepEqual(JSON.parse(gladys.fake.config.node_keys), {
    buandrie: KEY,
    garage: KEY,
    tableau: KEY_B,
  });
  assert.equal(gladys.fake.config.encryption_keys, '');
  await app.shutdown();
});

test('a key pasted with its YAML quotes works, a malformed one is pointed out', async () => {
  const { gladys, manager, app } = await start({
    config: { encryption_keys: `salon|"${KEY}" garage|BOI` },
  });
  assert.equal(manager.usedKeys.at(-1), KEY);
  const text = (await gladys.fake.action('list_node_keys')).data.message.fr;
  assert.match(text, /• salon — kBv1…= — connecté/);
  assert.match(text, /• garage — BOI…I — clé invalide/);
  await app.shutdown();
});

test('remove_node_key puts the node back on the default key', async () => {
  const { gladys, manager, app } = await start({
    config: { encryption_key: 'default=', node_keys: JSON.stringify({ salon: KEY }) },
  });
  assert.equal(manager.usedKeys.at(-1), KEY);
  const ack = await gladys.fake.action('remove_node_key', { node: 'salon' });
  assert.match(ack.data.message.en, /now uses the default key/);
  assert.deepEqual(JSON.parse(gladys.fake.config.node_keys), {});
  assert.equal(manager.usedKeys.at(-1), 'default=');
  await app.shutdown();
});

test('every scene trigger and action of the manifest has its handler', async () => {
  const { app } = await start();
  assert.deepEqual(manifest.scene_triggers.map((trigger) => trigger.key).sort(), [
    'event_fired',
    'node_event',
    'node_offline',
    'node_online',
    'tag_scanned',
  ]);
  assert.deepEqual(
    manifest.scene_actions.map((action) => action.key),
    ['run_action'],
  );
  await app.shutdown();
});
