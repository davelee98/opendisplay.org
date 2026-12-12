// Runs the setup tool's own preset composition (toolbox/index.html mergeSimpleConfigToFull,
// createDisplayConfig, collectPacketBytes) in node, with the UI stubbed: no Wi-Fi, no key, no
// Find My, no LED button-press option, a fixed ESP32 deep-sleep and a fixed clock. The functions
// are cut out of the page by name, so the test exercises the code the page ships.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..', 'httpdocs');
const PAGE = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');

const FUNCTIONS = [
  'mergeSimpleConfigToFull', 'createDisplayConfig', 'applySimpleConfigManufacturerFields',
  'simpleConfigPresetIndex', 'buildSimpleConfigDataExtendedFields', 'schemaFieldDef', 'schemaPacketDef',
  'parseSchemaFieldInt', 'schemaEnumEntry', 'schemaConditionalEnumEntry', 'enumEntryLabel', 'withFlagBit',
  'isEsp32DriverBoard', 'collectPacketBytes', 'parseSizeToken', 'comparePacketInstancesById',
  'parseValueToNumber', 'parseValueToBytes', 'numToBytesLE', 'crc16ccitt', 'parseConfigFlagByte'
];
const CONSTANTS = ['OD_COMM_MODE_WIFI', 'OD_LED_FLAG_BUTTON_PRESS', 'OD_BUZZER_FLAG_BUTTON_PRESS'];

function storageSource() {
  return [constant('TB_ONE_SD_CARD'), ...[
    'editorFlashByte', 'editorIsSdCard', 'tbStorageConfigError', 'tbAssertStorageConfig',
    'tbPresetFlashPackets'
  ].map(cut)].join('\n');
}

/** The source of `function name(...) {...}` in the page (brace-matched, strings skipped). */
function cut(name) {
  const re = new RegExp('^(?:async )?function ' + name + '\\s*\\(', 'm');
  const m = re.exec(PAGE);
  if (!m) throw new Error('index.html has no function ' + name);
  let i = PAGE.indexOf('{', m.index + m[0].length - 1);
  // The parameter list may hold a default object; find the body brace after the closing paren.
  let depth = 0, p = m.index + m[0].length - 1;
  for (; p < PAGE.length; p++) {
    if (PAGE[p] === '(') depth++;
    else if (PAGE[p] === ')') { depth--; if (depth === 0) break; }
  }
  i = PAGE.indexOf('{', p);
  depth = 0;
  let q = null;
  for (let k = i; k < PAGE.length; k++) {
    const c = PAGE[k];
    if (q) {
      if (c === '\\') { k++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { q = c; continue; }
    if (c === '/' && PAGE[k + 1] === '/') { k = PAGE.indexOf('\n', k); continue; }
    if (c === '/' && PAGE[k + 1] === '*') { k = PAGE.indexOf('*/', k) + 1; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return PAGE.slice(m.index, k + 1); }
  }
  throw new Error('unbalanced function ' + name);
}
function constant(name) {
  const m = new RegExp('^(?:const|let|var) ' + name + '\\s*=[^;]*;', 'm').exec(PAGE);
  if (!m) throw new Error('index.html has no constant ' + name);
  return m[0];
}

let yamlCache = null;
function schemaOf() {
  if (yamlCache) return yamlCache;
  const ctx = { module: { exports: {} } };
  ctx.exports = ctx.module.exports;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'js-yaml.min.js'), 'utf8'), ctx);
  const jsyaml = ctx.module.exports && ctx.module.exports.load ? ctx.module.exports : ctx.jsyaml;
  yamlCache = jsyaml.load(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'config.yaml'), 'utf8')).ble_proto;
  return yamlCache;
}

/**
 * A toolbox with `presets` loaded ({driverBoards, displays, powerOptions}). `gen` 'v2' / 'v3',
 * `cls` the drive class, `driveDb` the lookup tbSyncDrivePackets uses (null: none).
 */
function makeToolbox({ presets, gen = 'v3', cls = 'default', driveDb = null }) {
  const V3 = require(path.join(ROOT, 'js', 'od-v3.js'));
  const ctx = {
    console, Date: class extends Date { static now() { return 1764000000000; } },
    Math, TextEncoder, Uint8Array, Number, String, Object, Array, parseInt, JSON,
    OpenDisplayV3: V3, bleLib: null,
    schema: schemaOf(),
    simpleConfigPresets: presets,
    simpleConfigSelections: { driverBoard: null, display: null, power: null },
    instances: { packets: [] },
    document: { getElementById: () => ({}) },
    tbFlash() {}, isWifiEnabledInUi: () => false, isLedButtonPressEnabledInUi: () => false, isBuzzerButtonPressEnabledInUi: () => false,
    getEspDeepSleepSeconds: () => 300,
    tbTargetGeneration: () => gen, tbTargetClass: () => cls,
    tbSyncDrivePackets() {
      const d = ctx.simpleConfigSelections.display;
      if (!d) return;
      const t = V3.displayPanelIcType(d, gen, cls);
      const entry = driveDb ? V3.driveEntryFor(driveDb, t, cls) : null;
      ctx.instances.packets = V3.syncDrivePackets(ctx.instances.packets, entry, gen, () => 'u', cls);
      const disp = ctx.instances.packets.find(p => String(p.pid) === '32' && p.fields);
      const change = disp && V3.v3DisplayFields(disp.fields, entry, gen);
      if (change) disp.fields = Object.assign({}, disp.fields, change.fields);
    }
  };
  vm.createContext(ctx);
  const src = storageSource() + '\n' + CONSTANTS.map(constant).join('\n') + '\n' + FUNCTIONS.map(cut).join('\n')
    + '\nthis.__api = { mergeSimpleConfigToFull, collectPacketBytes };';
  vm.runInContext(src, ctx);
  // collectPacketBytes reads the version from the builder container.
  ctx.document.getElementById = () => ({});
  return {
    /** The packets and bytes for one choice (hardware only: no Wi-Fi, key or Find My). */
    compose(board, display, power, existing = []) {
      ctx.instances = { packets: existing };
      ctx.simpleConfigSelections = { driverBoard: board, display, power };
      ctx.__api.mergeSimpleConfigToFull({ hardwareOnly: true });
      const packets = ctx.instances.packets;
      return { packets, bytes: Uint8Array.from(ctx.__api.collectPacketBytes()) };
    },
    /** The body the page's encoder writes for one fixed-size packet (`fields` as the presets hold them). */
    encode(pid, fields) {
      ctx.instances = { packets: [{ pid: String(pid), fields }] };
      const b = Uint8Array.from(ctx.__api.collectPacketBytes());
      // [len:2][version] [seq][id] body [crc:2]
      return b.subarray(5, b.length - 2);
    }
  };
}

module.exports = { makeToolbox, schemaOf, cut, storageSource };
