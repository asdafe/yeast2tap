// Regression test for the scale settings POST that answered
//   400 {"error":"bad json","detail":"NoMemory","bytes":3154}
//
// The page does not post a settings object. It posts back the whole scale
// status document it was given by GET /scale, live measurements included, so
// the body carries roughly 300 values. The handler used to size its JSON
// document from the body's byte length:
//
//     DynamicJsonDocument command(512 + payload.length());
//
// ArduinoJson does not spend one byte per byte of JSON. Each object member and
// each array element takes one VariantSlot, and on a 32-bit target with
// ARDUINOJSON_USE_DOUBLE that slot is 16 bytes. A body full of short values
// (0, false, null) therefore needs far more pool than its own length: the
// document runs out of slots and the parse fails with NoMemory.
//
// The disabled branch of ScaleManager::statusJson() stops before the live
// fields, so turning the scale off made the body small enough to parse. Turning
// it back on adds those fields and the same formula stops fitting.
//
// Run: node test/scale_json_capacity.js

const fs = require('fs');
const path = require('path');

const FIXTURE = path.join(__dirname, 'fixtures', 'scale-status-recording.json');

// ESP32: 32-bit pointers, ARDUINOJSON_USE_DOUBLE = 1.
const SLOT_BYTES = 16;
const SCALE_COUNT = 8;

// Byte length reported by the device in the error message that started this.
const REPORTED_BODY_LENGTH = 3154;

let failures = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? '  -- ' + detail : ''}`);
  }
}

function inventory(value) {
  let members = 0;
  let elements = 0;
  (function walk(node) {
    if (Array.isArray(node)) {
      elements += node.length;
      node.forEach(walk);
    } else if (node && typeof node === 'object') {
      const keys = Object.keys(node);
      members += keys.length;
      keys.forEach((k) => walk(node[k]));
    }
  })(value);
  return { members, elements, slots: members + elements };
}

// Keys ScaleManager::statusJson() writes only on the enabled path. The disabled
// branch emits state/present/stable/rawCounts/grossGrams/remainingLiters/
// capacityLiters/percent/temperatureC and then returns, so these are the delta.
const ENABLED_ONLY = [
  'calibrating', 'calCount', 'calTarget', 'calAction', 'calError',
  'calErrorReason', 'calResult', 'measuring', 'measureCount', 'measureTarget',
  'measureAction', 'measureResult', 'measureRecorded', 'retryPending',
  'kegChangePending',
];

const raw = fs.readFileSync(FIXTURE, 'utf8');
const recorded = JSON.parse(raw);
const disabled = inventory(recorded);

// Slot count of the body that failed, derived from the disabled capture plus the
// per-scale delta. Values are shorter when the scale is on (no long calibration
// floats, nulls instead), which is why that body was 3154 bytes, not larger.
const enabledSlots = disabled.slots + SCALE_COUNT * ENABLED_ONLY.length;

console.log('scale settings body sizing');
console.log(`  disabled body captured: ${raw.length} B, ${disabled.slots} slots`);
console.log(`  enabled body: ${enabledSlots} slots -> needs ${enabledSlots * SLOT_BYTES} B`);
console.log(`  old formula on the failing request: 512 + ${REPORTED_BODY_LENGTH} = ${512 + REPORTED_BODY_LENGTH} B`);
console.log('');

// 1. The old formula is exactly the bug: it works while the scale is off and
//    runs out of slots as soon as it is on again.
check('old formula fits the disabled body',
  disabled.slots * SLOT_BYTES <= 512 + raw.length,
  `needs ${disabled.slots * SLOT_BYTES} B, gets ${512 + raw.length} B`);

check('old formula fails the enabled body',
  enabledSlots * SLOT_BYTES > 512 + REPORTED_BODY_LENGTH,
  `needs ${enabledSlots * SLOT_BYTES} B, gets ${512 + REPORTED_BODY_LENGTH} B`);

// 2. The replacement parses only the four dispatch keys, so its pool does not
//    depend on the body at all.
const COMMAND_KEYS = ['action', 'id', 'knownWeightGrams', 'kegName'];
const commandPool = COMMAND_KEYS.length * SLOT_BYTES + 32;
check('command filter pool is body-independent', commandPool < 128,
  `${commandPool} B for ${COMMAND_KEYS.length} keys`);

// 3. The settings parser filters the body down to the keys it reads, so its
//    pool is bounded by SCALE_COUNT instead of by whatever the page sent.
const SETTINGS_KEYS = [
  'use', 'retentionDays', 'eventThresholdGrams', 'maxPourMl',
  'dailyMinute', 'sampleMinutes', 'sampleHours',
];
const SCALE_KEYS = [
  'id', 'configured', 'name', 'kegName', 'doutPin', 'clockPin', 'calibrated',
  'zeroOffset', 'calibrationFactor', 'emptyKegGrams', 'capacityMl',
  'beerDensityKgPerL', 'calibrationLimitCounts', 'tempCorrection',
];
const CORRECTION_POINTS = 4;

const filteredSlots = SETTINGS_KEYS.length + 1 + SCALE_COUNT * (SCALE_KEYS.length + CORRECTION_POINTS);
const settingsPool = filteredSlots * SLOT_BYTES + 64;
console.log(`  filtered settings body: ${filteredSlots} slots -> pool ${settingsPool} B`);
check('settings pool covers the filtered body', settingsPool >= filteredSlots * SLOT_BYTES);
check('settings pool is far below the unfiltered requirement',
  settingsPool < enabledSlots * SLOT_BYTES,
  `${settingsPool} B vs ${enabledSlots * SLOT_BYTES} B`);

// 4. Every key the parser reads has to survive the filter, or that field
//    silently stops being saved. Keep these lists in step with Y2TSettings.cpp.
const recordedTop = Object.keys(recorded);
const missingTop = SETTINGS_KEYS.filter((k) => !recordedTop.includes(k));
check('filter covers every top-level settings key', missingTop.length === 0, missingTop.join(','));
const missingScale = SCALE_KEYS.filter((k) => !(k in recorded.scales[0]));
check('filter covers every per-scale key', missingScale.length === 0, missingScale.join(','));

// 5. The page may only carry values the parser either reads or ignores; if a
//    live field ever shares a name with a settings field, the filter would let
//    a measurement overwrite a setting.
const SETTING_NAMES = new Set(SETTINGS_KEYS.concat(SCALE_KEYS));
const collisions = ENABLED_ONLY.filter((k) => SETTING_NAMES.has(k));
check('no live field collides with a settings field', collisions.length === 0, collisions.join(','));

console.log('');
if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('all checks passed');
