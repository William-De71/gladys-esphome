// -----------------------------------------------------------------------------
// ESPHome protocol constants and external-id scheme.
//
// External ids follow the SDK convention (`gladys.externalIds(type, platformId)`
// prefixes them with `ext:<selector>:`). The platform id we use is the ESPHome
// NODE NAME, which is stable across reboots and DHCP leases — an IP address is
// not, so it never appears in an external id, only in a device param.
//
//   device : ext:<selector>:esphome:<nodeName>
//   feature: ext:<selector>:esphome:<nodeName>:<entityType>-<objectId>
//
// The feature suffix IS the esphome-client branded entity id (`${type}-${objectId}`),
// so a feature received back from Gladys maps to an entity with a single split.
// -----------------------------------------------------------------------------

// mDNS service ESPHome nodes announce themselves on. Declared in the manifest
// `network_discovery` field, otherwise the core rejects the scan with a 403.
export const MDNS_SERVICE = '_esphomelib._tcp';

// Default port of the ESPHome native API.
export const DEFAULT_PORT = 6053;

// Namespace of our device external ids (see the scheme above).
export const EXTERNAL_ID_TYPE = 'esphome';

// Device param carrying the last known address of a node. Kept as a param and
// not in the external id: a DHCP lease changes, the node name does not.
export const PARAM_ADDRESS = 'ADDRESS';

// Device param carrying the ESPHome firmware version, for display only.
export const PARAM_VERSION = 'ESPHOME_VERSION';

// Gladys polls devices, but ESPHome pushes its states over the native API. We
// keep the connection open and publish on every state change, so no
// `poll_frequency` is declared on the features — which also means Gladys never
// calls `onPoll`, and a dropped node is brought back by the watchdog in
// index.js rather than by a poll.
export const RECONNECT_INITIAL_DELAY_MS = 5000;
export const RECONNECT_MAX_DELAY_MS = 300000;

// How long a pushed state waits before being sent, so the states arriving in
// the same burst leave in ONE request. ESPHome pushes one event per entity, and
// a node that reports many of them at once (an mmWave sensor tracking targets)
// would otherwise fire one HTTP call per entity and hit the core's rate limit
// ("Too Many Requests"). 200 ms is short enough to stay imperceptible on a
// dashboard, long enough to collapse a burst.
export const STATE_FLUSH_DELAY_MS = 200;

// An unchanged reading is published again once this old, so the dashboard and
// the history never look frozen while a sensor holds a steady value. Anything
// shorter only spends the core's states rate limit on repeats.
export const STATE_HEARTBEAT_MS = 60 * 60 * 1000;

// How long a node must stay disconnected before the `node_offline` scene
// trigger fires. ESPHome nodes drop their API session on every OTA update,
// reboot or Wi-Fi roam and are back within seconds; an alert for each of those
// would teach the user to ignore it.
export const NODE_OFFLINE_GRACE_MS = 60 * 1000;

// How long the `event_fired` trigger stays quiet on a node after a scene ran
// one of its actions. An action that fires an ESPHome event would otherwise
// start the very scene that called it, again and again.
export const SCENE_ACTION_QUIET_MS = 2000;

// Extra wait before retrying a scan the core refused because another one is
// already running. The previous scan holds the slot for its own duration; this
// margin covers the core registering the release.
export const SCAN_RETRY_MARGIN_MS = 2000;

// How often the watchdog re-checks the known nodes that have no live session.
// The client library auto-reconnects a session it once established, but a node
// that was OFF when the container started never got one — nothing would retry
// it without this.
export const RECONNECT_WATCHDOG_INTERVAL_MS = 60000;

// A node that changed address (a new DHCP lease) is retried by the client
// library at its OLD address forever. Once a known node has been missing this
// long, the watchdog looks it up again with an mDNS scan — at most once per
// ADDRESS_SCAN_INTERVAL_MS while nodes stay missing, the core allowing one scan
// every 10 s and a powered-off node never answering anyway.
export const ADDRESS_CHECK_AFTER_MS = 3 * 60 * 1000;
export const ADDRESS_SCAN_INTERVAL_MS = 5 * 60 * 1000;

// Number of retries `openEspHomeClient` may spend on ONE connection attempt.
// The library defaults to 3 (so 4 sockets), which is exactly the number of API
// clients the default ESPHome firmware accepts: a single failing scan would
// saturate the node and get every later attempt rejected. 1 retry (2 sockets)
// still absorbs a node that is rebooting, and leaves it room to answer.
export const CONSTRUCTION_RETRIES = 1;
