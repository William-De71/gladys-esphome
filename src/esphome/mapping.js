// -----------------------------------------------------------------------------
// ESPHome entity -> Gladys feature mapping.
//
// ESPHome has no fixed device catalog: a node exposes whatever entities its
// YAML declares. The mapping therefore keys on what the firmware actually
// reports — the entity TYPE (`sensor`, `switch`, `binary_sensor`…) and, for the
// two generic types, the `device_class` the user set in their YAML:
//
//   sensor        + device_class: temperature -> temperature-sensor / decimal
//   binary_sensor + device_class: motion      -> motion-sensor / binary
//
// A numeric sensor that declares NO device_class is read a second way, from the
// shape of its declaration — its unit, its accuracy, its state_class — because
// ESPHome publishes whole families of sensors that the Home Assistant class
// vocabulary has no word for (an mmWave target counter, a target angle):
//
//   sensor + unit '°'                     -> angle-sensor / integer
//   sensor + no unit + accuracy 0 decimals -> counter-sensor / integer
//
// What neither pass identifies still lands in Gladys, as a generic measurement
// (`unknown/unknown`) or a generic switch — it is never dropped, because a
// value shown under a plain name beats a value not shown at all.
//
// Pure module: no client, no SDK instance, no I/O. Everything here is a value
// transform, which is what makes the table testable line by line.
// -----------------------------------------------------------------------------

import {
  DEVICE_FEATURE_CATEGORIES,
  DEVICE_FEATURE_TYPES,
  DEVICE_FEATURE_UNITS,
} from '@gladysassistant/integration-sdk';
import { EntityCategory } from 'esphome-client';
import { describeClimateControls } from './climate.js';

const { SENSOR, SWITCH, LIGHT, SHUTTER, BUTTON, THERMOSTAT, TEXT } = DEVICE_FEATURE_TYPES;

// --- Units ------------------------------------------------------------------
// ESPHome reports `unit_of_measurement` as the free-text string from the YAML.
// Only the units Gladys knows are mapped; an unknown unit simply yields no unit
// (the value is still published, just without a suffix in the UI).
const UNITS = {
  '°C': DEVICE_FEATURE_UNITS.CELSIUS,
  '°F': DEVICE_FEATURE_UNITS.FAHRENHEIT,
  K: DEVICE_FEATURE_UNITS.KELVIN,
  '%': DEVICE_FEATURE_UNITS.PERCENT,
  Pa: DEVICE_FEATURE_UNITS.PASCAL,
  hPa: DEVICE_FEATURE_UNITS.HECTO_PASCAL,
  kPa: DEVICE_FEATURE_UNITS.KILO_PASCAL,
  bar: DEVICE_FEATURE_UNITS.BAR,
  mbar: DEVICE_FEATURE_UNITS.MILLIBAR,
  psi: DEVICE_FEATURE_UNITS.PSI,
  lx: DEVICE_FEATURE_UNITS.LUX,
  ppm: DEVICE_FEATURE_UNITS.PPM,
  ppb: DEVICE_FEATURE_UNITS.PPB,
  ppt: DEVICE_FEATURE_UNITS.PPT,
  W: DEVICE_FEATURE_UNITS.WATT,
  kW: DEVICE_FEATURE_UNITS.KILOWATT,
  Wh: DEVICE_FEATURE_UNITS.WATT_HOUR,
  kWh: DEVICE_FEATURE_UNITS.KILOWATT_HOUR,
  V: DEVICE_FEATURE_UNITS.VOLT,
  mV: DEVICE_FEATURE_UNITS.MILLI_VOLT,
  A: DEVICE_FEATURE_UNITS.AMPERE,
  mA: DEVICE_FEATURE_UNITS.MILLI_AMPERE,
  VA: DEVICE_FEATURE_UNITS.VOLT_AMPERE,
  kVA: DEVICE_FEATURE_UNITS.KILOVOLT_AMPERE,
  var: DEVICE_FEATURE_UNITS.VOLT_AMPERE_REACTIVE,
  MWh: DEVICE_FEATURE_UNITS.MEGAWATT_HOUR,
  dB: DEVICE_FEATURE_UNITS.DECIBEL,
  dBm: DEVICE_FEATURE_UNITS.DECIBEL,
  mm: DEVICE_FEATURE_UNITS.MM,
  cm: DEVICE_FEATURE_UNITS.CM,
  m: DEVICE_FEATURE_UNITS.M,
  km: DEVICE_FEATURE_UNITS.KM,
  '°': DEVICE_FEATURE_UNITS.DEGREE,
  L: DEVICE_FEATURE_UNITS.LITER,
  mL: DEVICE_FEATURE_UNITS.MILLILITER,
  'm³': DEVICE_FEATURE_UNITS.CUBIC_METER,
  'm³/h': DEVICE_FEATURE_UNITS.CUBIC_METER_PER_HOUR,
  'm²': DEVICE_FEATURE_UNITS.SQUARE_METER,
  in: DEVICE_FEATURE_UNITS.INCH,
  ft: DEVICE_FEATURE_UNITS.FEET,
  s: DEVICE_FEATURE_UNITS.SECONDS,
  ms: DEVICE_FEATURE_UNITS.MILLISECONDS,
  min: DEVICE_FEATURE_UNITS.MINUTES,
  h: DEVICE_FEATURE_UNITS.HOURS,
  d: DEVICE_FEATURE_UNITS.DAYS,
  'm/s': DEVICE_FEATURE_UNITS.METER_PER_SECOND,
  'km/h': DEVICE_FEATURE_UNITS.KILOMETER_PER_HOUR,
  mph: DEVICE_FEATURE_UNITS.MILE_PER_HOUR,
  'mm/h': DEVICE_FEATURE_UNITS.MILLIMETER_PER_HOUR,
  'µg/m³': DEVICE_FEATURE_UNITS.MICROGRAM_PER_CUBIC_METER,
  'mg/m³': DEVICE_FEATURE_UNITS.MILLIGRAM_PER_CUBIC_METER,
  'ng/m³': DEVICE_FEATURE_UNITS.NANOGRAM_PER_CUBIC_METER,
  B: DEVICE_FEATURE_UNITS.BYTE,
  kB: DEVICE_FEATURE_UNITS.KILOBYTE,
  MB: DEVICE_FEATURE_UNITS.MEGABYTE,
  GB: DEVICE_FEATURE_UNITS.GIGABYTE,
  'kB/s': DEVICE_FEATURE_UNITS.KILOBYTES_PER_SECOND,
  'MB/s': DEVICE_FEATURE_UNITS.MEGABYTES_PER_SECOND,
  'Mbit/s': DEVICE_FEATURE_UNITS.MEGABITS_PER_SECOND,
};

/**
 * Map an ESPHome `unit_of_measurement` string to a Gladys unit.
 * @param {string|undefined} unit - The raw unit reported by the firmware.
 * @returns {string|undefined} The Gladys unit, or undefined if unknown.
 * @example
 * mapUnit('°C'); // 'celsius'
 */
export function mapUnit(unit) {
  if (typeof unit !== 'string') {
    return undefined;
  }
  return UNITS[unit.trim()];
}

// --- Numeric sensors --------------------------------------------------------
const VOLUME = {
  category: DEVICE_FEATURE_CATEGORIES.VOLUME_SENSOR,
  // A meter total only grows: keep the gauge wide.
  min: 0,
  max: 1000000000,
};
const VOLUME_UNITS = [
  DEVICE_FEATURE_UNITS.LITER,
  DEVICE_FEATURE_UNITS.MILLILITER,
  DEVICE_FEATURE_UNITS.CUBIC_METER,
];
const GAS_CONCENTRATION = {
  min: 0,
  max: 100000,
  units: [
    DEVICE_FEATURE_UNITS.MICROGRAM_PER_CUBIC_METER,
    DEVICE_FEATURE_UNITS.MILLIGRAM_PER_CUBIC_METER,
    DEVICE_FEATURE_UNITS.NANOGRAM_PER_CUBIC_METER,
  ],
};

// Keyed on the ESPHome `device_class` (the same vocabulary Home Assistant uses,
// which is what ESPHome documents). `max` bounds the Gladys UI gauge; it is only
// set where a natural bound exists, so a power sensor is not clamped to 100.
const SENSOR_CLASSES = {
  temperature: { category: DEVICE_FEATURE_CATEGORIES.TEMPERATURE_SENSOR, min: -100, max: 250 },
  humidity: { category: DEVICE_FEATURE_CATEGORIES.HUMIDITY_SENSOR, min: 0, max: 100 },
  pressure: { category: DEVICE_FEATURE_CATEGORIES.PRESSURE_SENSOR, min: 0, max: 2000 },
  atmospheric_pressure: { category: DEVICE_FEATURE_CATEGORIES.PRESSURE_SENSOR, min: 0, max: 2000 },
  illuminance: { category: DEVICE_FEATURE_CATEGORIES.LIGHT_SENSOR, min: 0, max: 100000 },
  // These categories declare a type of their own, which the SENSOR.DECIMAL
  // default would not satisfy.
  battery: {
    category: DEVICE_FEATURE_CATEGORIES.BATTERY,
    type: DEVICE_FEATURE_TYPES.BATTERY.INTEGER,
    min: 0,
    max: 100,
  },
  signal_strength: {
    category: DEVICE_FEATURE_CATEGORIES.SIGNAL,
    type: DEVICE_FEATURE_TYPES.SIGNAL.QUALITY,
    min: -120,
    max: 0,
  },
  carbon_dioxide: { category: DEVICE_FEATURE_CATEGORIES.CO2_SENSOR, min: 0, max: 10000 },
  // `co-sensor` only declares a BINARY type in Gladys, so a numeric CO reading
  // has no home there: it stays a generic measurement (see mapSensor).
  carbon_monoxide: null,
  pm25: { category: DEVICE_FEATURE_CATEGORIES.PM25_SENSOR, min: 0, max: 1000 },
  pm10: { category: DEVICE_FEATURE_CATEGORIES.PM10_SENSOR, min: 0, max: 1000 },
  volatile_organic_compounds: {
    category: DEVICE_FEATURE_CATEGORIES.VOC_SENSOR,
    min: 0,
    max: 10000,
  },
  volatile_organic_compounds_parts: {
    category: DEVICE_FEATURE_CATEGORIES.VOC_SENSOR,
    min: 0,
    max: 10000,
  },
  aqi: {
    category: DEVICE_FEATURE_CATEGORIES.AIRQUALITY_SENSOR,
    type: DEVICE_FEATURE_TYPES.AIRQUALITY_SENSOR.AQI,
    min: 0,
    max: 500,
  },
  distance: { category: DEVICE_FEATURE_CATEGORIES.DISTANCE_SENSOR, min: 0, max: 100000 },
  moisture: { category: DEVICE_FEATURE_CATEGORIES.SOIL_MOISTURE_SENSOR, min: 0, max: 100 },
  ph: { category: DEVICE_FEATURE_CATEGORIES.PH_SENSOR, min: 0, max: 14 },
  precipitation: { category: DEVICE_FEATURE_CATEGORIES.PRECIPITATION_SENSOR, min: 0, max: 1000 },
  // `rain-sensor` is binary-only in Gladys; a rain RATE is a measurement, so it
  // maps to the precipitation category, which does carry a decimal type.
  precipitation_intensity: {
    category: DEVICE_FEATURE_CATEGORIES.PRECIPITATION_SENSOR,
    min: 0,
    max: 1000,
  },
  sound_pressure: {
    category: DEVICE_FEATURE_CATEGORIES.NOISE_SENSOR,
    // This category declares an INTEGER type, not a decimal one.
    type: SENSOR.INTEGER,
    min: 0,
    max: 200,
  },
  speed: { category: DEVICE_FEATURE_CATEGORIES.SPEED_SENSOR, min: 0, max: 1000 },
  wind_speed: { category: DEVICE_FEATURE_CATEGORIES.SPEED_SENSOR, min: 0, max: 1000 },
  duration: { category: DEVICE_FEATURE_CATEGORIES.DURATION, min: 0, max: 1000000 },
  data_size: {
    category: DEVICE_FEATURE_CATEGORIES.DATA,
    type: DEVICE_FEATURE_TYPES.DATA.SIZE,
    min: 0,
    max: 1000000000,
  },
  data_rate: {
    category: DEVICE_FEATURE_CATEGORIES.DATARATE,
    type: DEVICE_FEATURE_TYPES.DATARATE.RATE,
    min: 0,
    max: 1000000,
  },
  // The categories below only accept some units in the core: a reading in
  // another one (gallons, ppb…) stays a generic measurement (see `units`).
  //
  // `water` and `gas` are the meter totals of a `pulse_meter`; Gladys has no
  // water or gas category, and volume-sensor is what they measure.
  volume: { ...VOLUME, units: VOLUME_UNITS },
  water: { ...VOLUME, units: VOLUME_UNITS },
  gas: { ...VOLUME, units: VOLUME_UNITS },
  nitrogen_dioxide: { category: DEVICE_FEATURE_CATEGORIES.NO2_SENSOR, ...GAS_CONCENTRATION },
  ozone: { category: DEVICE_FEATURE_CATEGORIES.O3_SENSOR, ...GAS_CONCENTRATION },
  sulphur_dioxide: { category: DEVICE_FEATURE_CATEGORIES.SO2_SENSOR, ...GAS_CONCENTRATION },
  // Electrical measurements all live under the energy-sensor category, which
  // carries a dedicated type per physical quantity.
  power: {
    category: DEVICE_FEATURE_CATEGORIES.ENERGY_SENSOR,
    type: DEVICE_FEATURE_TYPES.ENERGY_SENSOR.POWER,
    min: -100000,
    max: 100000,
  },
  energy: {
    category: DEVICE_FEATURE_CATEGORIES.ENERGY_SENSOR,
    type: DEVICE_FEATURE_TYPES.ENERGY_SENSOR.ENERGY,
    min: 0,
    max: 1000000,
  },
  voltage: {
    category: DEVICE_FEATURE_CATEGORIES.ENERGY_SENSOR,
    type: DEVICE_FEATURE_TYPES.ENERGY_SENSOR.VOLTAGE,
    min: -1000,
    max: 1000,
  },
  current: {
    category: DEVICE_FEATURE_CATEGORIES.ENERGY_SENSOR,
    type: DEVICE_FEATURE_TYPES.ENERGY_SENSOR.CURRENT,
    min: -1000,
    max: 1000,
  },
};

// --- Binary sensors ---------------------------------------------------------
// Keyed on the ESPHome `device_class` as well. Every entry is read-only and
// bounded to 0/1 — that part is applied by the builder, not repeated here.
const BINARY_SENSOR_CLASSES = {
  motion: DEVICE_FEATURE_CATEGORIES.MOTION_SENSOR,
  occupancy: DEVICE_FEATURE_CATEGORIES.PRESENCE_SENSOR,
  presence: DEVICE_FEATURE_CATEGORIES.PRESENCE_SENSOR,
  door: DEVICE_FEATURE_CATEGORIES.OPENING_SENSOR,
  garage_door: DEVICE_FEATURE_CATEGORIES.OPENING_SENSOR,
  window: DEVICE_FEATURE_CATEGORIES.OPENING_SENSOR,
  opening: DEVICE_FEATURE_CATEGORIES.OPENING_SENSOR,
  smoke: DEVICE_FEATURE_CATEGORIES.SMOKE_SENSOR,
  // `gas` is a COMBUSTIBLE gas detector (methane, propane, LPG — an MQ-2 on a
  // gas line), which Home Assistant defines as its own class, separate from
  // `smoke`. Gladys has no gas category: the neighbouring ones are `co-sensor`
  // (a different gas, already mapped from `carbon_monoxide`) and `co2-sensor` /
  // `voc-sensor` (numeric only). So this is a deliberate approximation, kept
  // because the alternatives are worse: dropping the entry would fall back to
  // `switch/binary`, downgrading a leak alarm to a plain on/off with no danger
  // semantics at all. The cost is a leak reading "Smoke (on/off)" on the
  // dashboard, and scenes that cannot tell the two apart — a `gas-sensor`
  // category in the core is what would actually fix it.
  gas: DEVICE_FEATURE_CATEGORIES.SMOKE_SENSOR,
  carbon_monoxide: DEVICE_FEATURE_CATEGORIES.CO_SENSOR,
  moisture: DEVICE_FEATURE_CATEGORIES.LEAK_SENSOR,
  vibration: DEVICE_FEATURE_CATEGORIES.VIBRATION_SENSOR,
  tamper: DEVICE_FEATURE_CATEGORIES.TAMPER,
  battery: DEVICE_FEATURE_CATEGORIES.BATTERY_LOW,
  lock: DEVICE_FEATURE_CATEGORIES.LOCK,
  // `light` and `sound` have no entry here on purpose: their Gladys categories
  // (light-sensor, noise-sensor) only declare NUMERIC types, so a binary
  // "is it bright / is it noisy" state has no valid pair there and falls back
  // to the generic on/off rendering (see mapBinarySensor).
};

// --- Sensors without a device_class -----------------------------------------
// A large family of ESPHome sensors declares no `device_class` at all, because
// the Home Assistant vocabulary has no entry for what they measure. The mmWave
// components are the everyday case: `ld2450` publishes its target counters and
// its target angles with an icon, a unit and an accuracy — and nothing else.
//
// Gladys DOES have a category for both, so landing them in `unknown` would be a
// loss of meaning we can avoid. The shape of the declaration is enough to tell
// them apart:
//
//   unit '°'            -> an angle    (ld2450: accuracy_decimals=1, no class)
//   no unit, 0 decimals -> a counter   (ld2450: accuracy_decimals=0, no class)
//
// Both Gladys categories declare INTEGER as their only type (the front resolves
// a label through `deviceFeatureCategory.<category>.<type>`, and `decimal` has
// no entry under either), so that is the type used for both. Gladys stores the
// value as reported, so an angle of -11.8 is kept intact, not truncated.
const ANGLE_SENSOR = {
  category: DEVICE_FEATURE_CATEGORIES.ANGLE_SENSOR,
  type: SENSOR.INTEGER,
  // ESPHome angles are signed and expressed in degrees; a full turn either way
  // covers every convention a firmware might use (-180..180, 0..360).
  min: -360,
  max: 360,
};

const COUNTER_SENSOR = {
  category: DEVICE_FEATURE_CATEGORIES.COUNTER_SENSOR,
  type: SENSOR.INTEGER,
  // A counter is unbounded by nature (a target count, a pulse total, an uptime
  // tick). Keep the range wide rather than clamping a total that only grows.
  min: 0,
  max: 1000000000,
};

// ESPHome SensorStateClass (api.proto). MEASUREMENT_ANGLE is the explicit
// declaration a firmware CAN make for an angle; TOTAL / TOTAL_INCREASING are
// the ones a counter makes. Neither is set by `ld2450`, which is why the unit
// and accuracy below carry most of the work — but honouring them first means a
// firmware that IS explicit gets classified on its own word.
const STATE_CLASS = { MEASUREMENT_ANGLE: 4, TOTAL_INCREASING: 2, TOTAL: 3 };

/**
 * Classify a numeric sensor that declares no `device_class`, from the shape of
 * its declaration. Returns undefined when nothing identifies it, leaving it to
 * the generic `unknown` measurement.
 * @param {object} entity - The ESPHome entity (`stateClass`, `unitOfMeasurement`, `accuracyDecimals`).
 * @returns {object|undefined} The category descriptor, or undefined.
 * @example
 * classifyUntypedSensor({ unitOfMeasurement: '°' }); // the angle descriptor
 */
function classifyUntypedSensor(entity) {
  if (entity.stateClass === STATE_CLASS.MEASUREMENT_ANGLE) {
    return ANGLE_SENSOR;
  }

  const unit = typeof entity.unitOfMeasurement === 'string' ? entity.unitOfMeasurement.trim() : '';

  if (unit === '°') {
    return ANGLE_SENSOR;
  }

  if (
    entity.stateClass === STATE_CLASS.TOTAL_INCREASING ||
    entity.stateClass === STATE_CLASS.TOTAL
  ) {
    return COUNTER_SENSOR;
  }

  // No unit and no decimals: a plain count. The two conditions matter together
  // — a unitless value WITH decimals is a ratio or an index, not a counter, and
  // a value with a unit is a measurement its unit already describes.
  if (unit === '' && entity.accuracyDecimals === 0) {
    return COUNTER_SENSOR;
  }

  return undefined;
}

/**
 * Build the Gladys feature descriptor of a numeric ESPHome `sensor` entity.
 * When the YAML declares no `device_class`, the shape of the declaration is
 * read instead (see classifyUntypedSensor), and what is still unidentified
 * falls back to a generic measurement, so it reaches the dashboard regardless.
 * @param {object} entity - The ESPHome entity (`deviceClass`, `unitOfMeasurement`…).
 * @returns {object} `{ category, type, unit?, min, max }`.
 * @example
 * mapSensor({ deviceClass: 'temperature', unitOfMeasurement: '°C' });
 */
export function mapSensor(entity) {
  const unit = mapUnit(entity.unitOfMeasurement);
  const known = classOf(entity, unit);
  if (!known) {
    // Before falling back to `unknown`, give the shape of the declaration a
    // chance to name the sensor: ESPHome publishes angles and counters with no
    // device_class at all, and Gladys has a category for each. A class that IS
    // declared but deliberately unmapped (carbon_monoxide) is not re-read here:
    // the firmware already said what it measures, and the answer was `unknown`.
    const inferred = entity.deviceClass ? undefined : classifyUntypedSensor(entity);
    if (inferred) {
      return { ...inferred, unit };
    }
    return {
      // No device_class: Gladys has a category for exactly this — an untyped
      // measurement, rendered under its own name and unit. The pair must be
      // `unknown/unknown`: the Gladys front resolves a feature label through
      // `deviceFeatureCategory.<category>.<type>`, and `unknown` declares that
      // single type (an `unknown/decimal` pair would render an empty label).
      category: DEVICE_FEATURE_CATEGORIES.UNKNOWN,
      type: DEVICE_FEATURE_TYPES.UNKNOWN.UNKNOWN,
      unit,
      // No device_class also means no known physical bound: keep the range wide
      // rather than clamping a value we cannot anticipate.
      min: -1000000,
      max: 1000000,
    };
  }
  if (isDeviceTemperature(entity, known, unit)) {
    // The temperature of the node itself (`internal_temperature`, the chip of
    // an mmWave sensor…), which ESPHome flags as a diagnostic. Under
    // `temperature-sensor` the 45-60 °C of an ESP32 entered the room
    // temperature, which the core averages over that category; Gladys keeps
    // `device-temperature-sensor` for exactly this. Same external id, so a
    // feature already created moves there on "Update", history included.
    return {
      category: DEVICE_FEATURE_CATEGORIES.DEVICE_TEMPERATURE_SENSOR,
      type: SENSOR.DECIMAL,
      unit,
      min: known.min,
      max: known.max,
    };
  }
  return {
    category: known.category,
    // Most sensor categories carry the decimal type; the electrical ones name
    // their quantity explicitly.
    type: known.type || SENSOR.DECIMAL,
    unit,
    min: known.min,
    max: known.max,
  };
}

/**
 * The SENSOR_CLASSES entry of a sensor, when its unit fits the category.
 * `wind_direction` is an angle like the untyped ones (see ANGLE_SENSOR): a
 * declared class used to skip that detection.
 * @param {object} entity - The ESPHome sensor entity.
 * @param {string|undefined} unit - Its Gladys unit.
 * @returns {object|undefined} The entry, or undefined for a generic measurement.
 */
function classOf(entity, unit) {
  if (entity.deviceClass === 'wind_direction') {
    return unit === DEVICE_FEATURE_UNITS.DEGREE ? ANGLE_SENSOR : undefined;
  }
  const known = SENSOR_CLASSES[entity.deviceClass];
  if (known && known.units && !known.units.includes(unit)) {
    return undefined;
  }
  return known;
}

/**
 * Whether a temperature sensor measures the node rather than the room.
 * @param {object} entity - The ESPHome sensor entity (`entityCategory`).
 * @param {object} known - Its SENSOR_CLASSES entry.
 * @param {string|undefined} unit - Its Gladys unit.
 * @returns {boolean} True for a diagnostic temperature Gladys can file apart.
 */
function isDeviceTemperature(entity, known, unit) {
  return (
    known.category === DEVICE_FEATURE_CATEGORIES.TEMPERATURE_SENSOR &&
    entity.entityCategory === EntityCategory.DIAGNOSTIC &&
    // device-temperature-sensor only accepts °C and °F in the core.
    unit !== DEVICE_FEATURE_UNITS.KELVIN
  );
}

/**
 * Whether discovery leaves an entity out of a NEW device, as Home Assistant
 * leaves it out of its dashboards:
 *   - `disabled_by_default: true` in the YAML: the author asked for it;
 *   - a button filed as configuration or diagnostic (`restart`, `safe_mode`,
 *     `factory_reset`, `shutdown`): Gladys cannot set a feature aside, and a
 *     factory reset one tap away next to the real buttons is a trap.
 * Diagnostic READINGS (Wi-Fi signal, uptime, version…) stay: they are harmless
 * and useful. A feature the user already created is kept regardless (see
 * buildDevice): dropping it would delete it, and the scenes using it, on the
 * next "Update".
 * @param {object} entity - The ESPHome entity.
 * @returns {boolean} True to leave it out of discovery.
 * @example
 * isHiddenByDefault({ type: 'button', entityCategory: 1 }); // true
 */
export function isHiddenByDefault(entity) {
  if (entity.disabledByDefault === true) {
    return true;
  }
  return (
    entity.type === 'button' &&
    (entity.entityCategory === EntityCategory.CONFIG ||
      entity.entityCategory === EntityCategory.DIAGNOSTIC)
  );
}

/**
 * Build the Gladys feature descriptor of an ESPHome `binary_sensor` entity.
 * @param {object} entity - The ESPHome entity (`deviceClass`).
 * @returns {object} `{ category, type, min, max }`.
 * @example
 * mapBinarySensor({ deviceClass: 'motion' });
 */
export function mapBinarySensor(entity) {
  const category = BINARY_SENSOR_CLASSES[entity.deviceClass];
  if (!category) {
    // No device_class: an unqualified on/off state. The switch category renders
    // it as a plain binary state, which is exactly what it is.
    return { category: DEVICE_FEATURE_CATEGORIES.SWITCH, type: SWITCH.BINARY, min: 0, max: 1 };
  }
  // Gladys convention for binary sensors: the CATEGORY carries the meaning
  // (motion, opening, leak…) while the TYPE stays the generic SENSOR.BINARY.
  // One category names its type differently — the Gladys front resolves labels
  // through `deviceFeatureCategory.<category>.<type>`, so the pair has to exist
  // there.
  return { category, type: BINARY_TYPE_OVERRIDES[category] || SENSOR.BINARY, min: 0, max: 1 };
}

// Categories whose binary state is NOT declared under the `binary` type.
//
// `presence-sensor` used to be listed here under SENSOR.PUSH. That was wrong:
// the front declares BOTH types for it (`presence-sensor.push` = "Presence",
// `presence-sensor.binary` = "Presence (binary)"), and `push` is the EVENT
// type — a feature that only ever receives 1, with no state to come back from.
// An mmWave `occupancy` sensor is a state, not an event: it has to fall back to
// 0 when the room empties, or no scene can ever test "nobody is here".
const BINARY_TYPE_OVERRIDES = {
  [DEVICE_FEATURE_CATEGORIES.LOCK]: DEVICE_FEATURE_TYPES.LOCK.BINARY,
};

/**
 * Describe the Gladys features an ESPHome entity translates to. Most entities
 * yield exactly one feature; a light yields several (state, brightness, color,
 * temperature), which is why the return type is always an array.
 *
 * Each descriptor carries the `key` the runtime needs to translate a state or a
 * command back to the ESPHome side — `state`, `brightness`, `color`… — appended
 * to the entity id to build the feature external id.
 * @param {object} entity - The ESPHome entity, as discovered by the client.
 * @returns {object[]} The feature descriptors (possibly empty: unmapped type).
 * @example
 * describeEntity({ type: 'switch', name: 'Relay', objectId: 'relay' });
 */
export function describeEntity(entity) {
  switch (entity.type) {
    case 'sensor':
      return [{ key: 'state', readOnly: true, keepHistory: true, ...mapSensor(entity) }];

    case 'binary_sensor':
      return [{ key: 'state', readOnly: true, keepHistory: true, ...mapBinarySensor(entity) }];

    case 'text_sensor':
      return [
        {
          key: 'state',
          readOnly: true,
          keepHistory: true,
          category: DEVICE_FEATURE_CATEGORIES.TEXT,
          type: TEXT.TEXT,
          min: 0,
          max: 0,
        },
      ];

    case 'text':
      return [
        {
          key: 'state',
          // The writable counterpart of `text_sensor`: ESPHome accepts a free
          // string here (TextCommandRequest), which is what lets Gladys push a
          // line of text to a node — the message a `display:` lambda renders.
          readOnly: false,
          keepHistory: true,
          category: DEVICE_FEATURE_CATEGORIES.TEXT,
          type: TEXT.TEXT,
          min: 0,
          max: 0,
        },
      ];

    case 'switch':
      return [
        {
          key: 'state',
          readOnly: false,
          keepHistory: true,
          category: DEVICE_FEATURE_CATEGORIES.SWITCH,
          type: SWITCH.BINARY,
          min: 0,
          max: 1,
        },
      ];

    case 'siren':
      return [
        {
          key: 'state',
          readOnly: false,
          keepHistory: true,
          category: DEVICE_FEATURE_CATEGORIES.SIREN,
          type: DEVICE_FEATURE_TYPES.SIREN.BINARY,
          min: 0,
          max: 1,
        },
      ];

    case 'valve':
      return [
        {
          key: 'state',
          readOnly: false,
          keepHistory: true,
          // Gladys has no generic valve pair (`water-valve` only declares the
          // telemetry of one irrigation product), so a valve is the on/off it
          // is in practice: open lets water through, closed does not.
          category: DEVICE_FEATURE_CATEGORIES.SWITCH,
          type: SWITCH.BINARY,
          min: 0,
          max: 1,
        },
      ];

    case 'button':
      return [
        {
          key: 'press',
          readOnly: false,
          keepHistory: false,
          category: DEVICE_FEATURE_CATEGORIES.BUTTON,
          type: BUTTON.PUSH,
          min: 0,
          max: 1,
        },
      ];

    case 'light':
      return describeLight(entity);

    case 'cover':
      return describeCover(entity);

    case 'lock':
      return [
        {
          key: 'state',
          readOnly: false,
          keepHistory: true,
          category: DEVICE_FEATURE_CATEGORIES.LOCK,
          type: DEVICE_FEATURE_TYPES.LOCK.BINARY,
          min: 0,
          max: 1,
        },
      ];

    case 'fan':
      return describeFan(entity);

    case 'climate':
      return describeClimate(entity);

    case 'number':
      return [
        {
          key: 'state',
          readOnly: false,
          keepHistory: true,
          // A `number` is a WRITABLE bounded setting. Gladys renders
          // `duration/decimal` with a slider bound to its min/max, which is
          // exactly that control — and it is the only generic numeric pair the
          // front renders as writable rather than as a read-only measurement.
          category: DEVICE_FEATURE_CATEGORIES.DURATION,
          type: DEVICE_FEATURE_TYPES.DURATION.DECIMAL,
          unit: mapUnit(entity.unitOfMeasurement),
          // A number entity declares its own bounds in the YAML; honour them.
          min: typeof entity.minValue === 'number' ? entity.minValue : 0,
          max: typeof entity.maxValue === 'number' ? entity.maxValue : 100,
        },
      ];

    case 'select': {
      // An ESPHome `select` is a list that only exists on the node (an LD2410
      // setting, a Tuya MCU mode…): exactly what the Gladys `text/select` type
      // is for. The options are the strings of the YAML, sent back as is.
      const options = Array.isArray(entity.options) ? entity.options.map(String) : [];
      if (options.length === 0) {
        // Nothing to choose from: a select Gladys could never command.
        return [];
      }
      return [
        {
          key: 'state',
          readOnly: false,
          // The core keeps no history for a select (stored as a string).
          keepHistory: false,
          category: DEVICE_FEATURE_CATEGORIES.TEXT,
          type: TEXT.SELECT,
          min: 0,
          max: 0,
          supportedOptions: options.map((option) => ({ value: option, label: option })),
        },
      ];
    }

    case 'event':
      // An event has no state: it reaches scenes through the `event_fired`
      // trigger. A doorbell is the exception Gladys has a category for, whose
      // feature shows the last ring and triggers scenes on the device itself.
      if (entity.deviceClass !== 'doorbell') {
        return [];
      }
      return [
        {
          key: 'ring',
          readOnly: true,
          keepHistory: true,
          category: DEVICE_FEATURE_CATEGORIES.DOORBELL,
          type: DEVICE_FEATURE_TYPES.DOORBELL.RING,
          min: 0,
          max: 1,
        },
      ];

    default:
      // Entity types Gladys has no equivalent for (media_player, date,
      // camera…). Returning nothing keeps them out of the discovery
      // list rather than creating a feature that could never work.
      return [];
  }
}

/**
 * Features of an ESPHome `light`: always a binary state, plus the dimensions
 * the firmware reports as supported. `supportedColorModes` is the authoritative
 * signal — a plain on/off relay light must not get a brightness slider.
 * @param {object} entity - The ESPHome light entity.
 * @returns {object[]} The feature descriptors.
 */
function describeLight(entity) {
  const features = [
    {
      key: 'state',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.LIGHT,
      type: LIGHT.BINARY,
      min: 0,
      max: 1,
    },
  ];

  const modes = Array.isArray(entity.supportedColorModes) ? entity.supportedColorModes : [];
  // ColorMode is a bitfield: BRIGHTNESS is bit 1, COLOR_TEMPERATURE bit 3,
  // COLD_WARM_WHITE bit 4, RGB bit 5. Any mode above the plain ON_OFF (1)
  // carries brightness.
  const supports = (bit) => modes.some((mode) => (mode & bit) === bit);

  if (supports(BRIGHTNESS_BIT)) {
    features.push({
      key: 'brightness',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.LIGHT,
      type: LIGHT.BRIGHTNESS,
      unit: DEVICE_FEATURE_UNITS.PERCENT,
      min: 0,
      max: 100,
    });
  }

  if (supports(RGB_BIT)) {
    features.push({
      key: 'color',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.LIGHT,
      type: LIGHT.COLOR,
      min: 0,
      // Gladys stores a color as a single integer (0xRRGGBB).
      max: 16777215,
    });
  }

  if (supports(COLOR_TEMPERATURE_BIT) || supportsColdWarmWhiteTemperature(entity, supports)) {
    features.push({
      key: 'temperature',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.LIGHT,
      type: LIGHT.TEMPERATURE,
      // ESPHome speaks mireds; the node reports its own usable range.
      min: Math.round(entity.minMireds || 153),
      max: Math.round(entity.maxMireds || 500),
    });
  }

  return features;
}

// ESPHome ColorMode capability bits (esphome/components/light/color_mode.h).
// Each ColorMode value is a bitfield combining the capabilities it implies, so
// RGB (0b100011) carries the RGB bit AND the brightness and on/off bits. Testing
// the bit — rather than comparing the whole value — is what makes a light
// declaring RGB_COLOR_TEMPERATURE (0b101111) match both color and temperature.
const BRIGHTNESS_BIT = 0b000010;
const COLOR_TEMPERATURE_BIT = 0b001000;
const COLD_WARM_WHITE_BIT = 0b010000;
const RGB_BIT = 0b100000;

/**
 * Whether a cold/warm white light (`cwww`, `rgbww`: COLD_WARM_WHITE (19) and
 * RGB_COLD_WARM_WHITE (51)) can be driven by a color temperature. Those modes
 * carry the COLD_WARM_WHITE bit, not COLOR_TEMPERATURE, yet the firmware mixes
 * the two channels itself from a `color_temperature` (LightCall, as Home
 * Assistant drives them) — provided the YAML declares
 * `cold_white_color_temperature` and `warm_white_color_temperature`. Without
 * them the node reports no mired range and ignores the temperature, so no
 * slider is offered.
 * @param {object} entity - The ESPHome light entity.
 * @param {(bit: number) => boolean} supports - Tests a capability bit.
 * @returns {boolean} True when a temperature feature makes sense.
 */
function supportsColdWarmWhiteTemperature(entity, supports) {
  return supports(COLD_WARM_WHITE_BIT) && entity.minMireds > 0 && entity.maxMireds > 0;
}

/**
 * Features of an ESPHome `cover`: a state (open/close/stop) and, when the
 * firmware supports positioning, a position slider.
 * @param {object} entity - The ESPHome cover entity.
 * @returns {object[]} The feature descriptors.
 */
function describeCover(entity) {
  // A curtain and a shutter are the same protocol here; the device_class only
  // changes which Gladys category (and therefore which icon) fits best.
  const category =
    entity.deviceClass === 'curtain'
      ? DEVICE_FEATURE_CATEGORIES.CURTAIN
      : DEVICE_FEATURE_CATEGORIES.SHUTTER;
  const types =
    category === DEVICE_FEATURE_CATEGORIES.CURTAIN ? DEVICE_FEATURE_TYPES.CURTAIN : SHUTTER;

  const features = [
    {
      key: 'state',
      readOnly: false,
      keepHistory: true,
      category,
      type: types.STATE,
      // Gladys shutter states: -1 close, 0 stop, 1 open (COVER_STATE in
      // convert.js). The bounds stay at -1..3 because they are a forever field
      // since 1.0: versions before 1.5 also published 2 and 3, which Gladys
      // never knew, and -1..1 fits inside.
      min: -1,
      max: 3,
    },
  ];

  if (entity.supportsPosition) {
    features.push({
      key: 'position',
      readOnly: false,
      keepHistory: true,
      category,
      type: types.POSITION,
      unit: DEVICE_FEATURE_UNITS.PERCENT,
      min: 0,
      max: 100,
    });
  }

  return features;
}

/**
 * Features of an ESPHome `fan`: on/off, plus what the firmware supports among
 * speed, oscillation, direction and preset modes.
 *
 * Oscillation and direction use the Gladys fan types Matter fans use
 * (`rock-setting`, `airflow-direction`, Gladys 5.3.0+). ESPHome oscillation is
 * on/off, so its rock setting is bounded to OFF (0) / LEFT_RIGHT (1), which is
 * also what the front offers; the direction enum is the Gladys one (FORWARD 0,
 * REVERSE 1). Preset modes are free strings declared in the YAML: a list of
 * choices, as for a `select`.
 * @param {object} entity - The ESPHome fan entity.
 * @returns {object[]} The feature descriptors.
 */
function describeFan(entity) {
  const features = [
    {
      key: 'state',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.SWITCH,
      type: SWITCH.BINARY,
      min: 0,
      max: 1,
    },
  ];

  if (entity.supportsSpeed) {
    features.push({
      key: 'speed',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.FAN,
      type: DEVICE_FEATURE_TYPES.FAN.SPEED,
      unit: DEVICE_FEATURE_UNITS.PERCENT,
      min: 0,
      max: 100,
    });
  }

  if (entity.supportsOscillation) {
    features.push({
      key: 'oscillating',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.FAN,
      type: DEVICE_FEATURE_TYPES.FAN.ROCK_SETTING,
      min: 0,
      max: 1,
    });
  }

  if (entity.supportsDirection) {
    features.push({
      key: 'direction',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.FAN,
      type: DEVICE_FEATURE_TYPES.FAN.AIRFLOW_DIRECTION,
      min: 0,
      max: 1,
    });
  }

  const presets = (entity.supportedPresetModes || []).map(String).filter(Boolean);
  if (presets.length > 0) {
    features.push({
      key: 'preset_mode',
      readOnly: false,
      keepHistory: false,
      category: DEVICE_FEATURE_CATEGORIES.TEXT,
      type: DEVICE_FEATURE_TYPES.TEXT.SELECT,
      min: 0,
      max: 0,
      supportedOptions: presets.map((preset) => ({ value: preset, label: preset })),
    });
  }

  return features;
}

/**
 * Features of an ESPHome `climate`: the target temperature it accepts (single
 * setpoint only), the current temperature when the firmware measures one, and
 * the air-conditioning controls it supports (power, mode, fan, swing — see
 * climate.js). The first two keep their 1.1.0 thermostat and sensor pairs, so
 * the devices created before the controls existed keep their features.
 * @param {object} entity - The ESPHome climate entity.
 * @returns {object[]} The feature descriptors.
 */
function describeClimate(entity) {
  const features = [];

  // A two-point climate (heat_cool) holds a LOW and a HIGH setpoint and ignores
  // the single `target_temperature`: a Gladys thermostat slider bound to it
  // would read 0 and move nothing. Gladys has one setpoint per thermostat, so
  // such a climate only gets its measured temperature.
  if (!entity.supportsTwoPointTargetTemperature) {
    features.push({
      key: 'target_temperature',
      readOnly: false,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.THERMOSTAT,
      type: THERMOSTAT.TARGET_TEMPERATURE,
      unit: DEVICE_FEATURE_UNITS.CELSIUS,
      min:
        typeof entity.visualMinTemperature === 'number'
          ? Math.round(entity.visualMinTemperature)
          : 0,
      max:
        typeof entity.visualMaxTemperature === 'number'
          ? Math.round(entity.visualMaxTemperature)
          : 40,
    });
  }

  if (entity.supportsCurrentTemperature) {
    features.push({
      key: 'current_temperature',
      readOnly: true,
      keepHistory: true,
      category: DEVICE_FEATURE_CATEGORIES.TEMPERATURE_SENSOR,
      type: SENSOR.DECIMAL,
      unit: DEVICE_FEATURE_UNITS.CELSIUS,
      min: -100,
      max: 250,
    });
  }

  features.push(
    ...describeClimateControls(
      entity,
      DEVICE_FEATURE_CATEGORIES.AIR_CONDITIONING,
      DEVICE_FEATURE_TYPES.AIR_CONDITIONING,
    ),
  );

  return features;
}
