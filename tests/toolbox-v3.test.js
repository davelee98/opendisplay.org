// Drives the Toolbox glue (httpdocs/js/toolbox-v3.js) with a stub DOM and a fake device, so the
// migration and backup flows run end to end without a browser. The real Toolbox page (index.html)
// is NOT loaded here: collectPacketBytes / parseRawBytes are simple stand-ins.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const V3 = require('../httpdocs/js/od-v3.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const toolboxPage = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')),
  require('./helpers/toolbox-compose.js').schemaOf());
const drive = JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'drive-presets.json'), 'utf8'));
const SIZES = { 1: 22, 2: 22, 4: 32, 32: 46, 33: 12, 38: 160, 39: 64, 41: 16, 44: 100 };
const schema = { packet_types: Object.fromEntries(Object.entries(SIZES).map(([k, n]) => [k, { fields: [{ name: 'body', size: String(n) }] }])) };

function el() {
  const kids = new Map();
  const e = {
    hidden: false, textContent: '', innerHTML: '', value: '', disabled: false, title: '', dataset: {}, options: [], selectedOptions: [],
    className: '', id: '', onclick: null, onsubmit: null, oncancel: null, open: false,
    setAttribute() {}, appendChild(c) { return c; }, remove() {}, click() {},
    querySelector(sel) { if (!kids.has(sel)) kids.set(sel, el()); return kids.get(sel); },
    showModal() { this.open = true; e._onShow && e._onShow(e); },
    close() { this.open = false; }
  };
  return e;
}

// `answer`: 'ok' | 'cancel', or an array with one answer per dialog in order.
// `identTarget`: READ_IDENT fw_target byte (6 = not a fw_target value, so the chip decides).
function makeWorld({ packets, answer = 'ok', pick = null, firmware = '3.0.0', identFlags = null, identTarget = 6, driveDoc = drive, identTail = [], page = {} }) {
  const byId = new Map();
  const asked = [];
  const document = {
    readyState: 'complete',
    getElementById(id) { if (id === 'tbMigrateDialog') return null; if (!byId.has(id)) byId.set(id, el()); return byId.get(id); },
    createElement() {
      const d = el();
      d._onShow = (dlg) => {
        const n = asked.length;
        asked.push({ title: dlg.querySelector('#tbMigrateTitle').textContent, ok: dlg.querySelector('#tbMigrateOk').textContent, lines: [] });
        const a = Array.isArray(answer) ? answer[n] : answer;
        setImmediate(() => {
          if (a === 'ok') dlg.querySelector('#tbMigrateForm').onsubmit({ preventDefault() {} });
          else if (a === 'alt') dlg.querySelector('#tbMigrateAlt').onclick();
          else dlg.querySelector('#tbMigrateCancel').onclick();
        });
      };
      return d;
    },
    body: { appendChild() {} },
    addEventListener() {}
  };
  // The fake device stores whatever is written.
  let stored = null;
  const writes = [];
  const bleLib = {
    isConnected: true,
    async readIdent() { return identFlags == null && identTarget === 6 ? null : Uint8Array.from([0, 0x46, 4, identTarget, 0, ...(identFlags == null ? [] : [identFlags, ...identTail])]); },
    async writeConfig(b) { stored = Uint8Array.from(b); writes.push(stored); },
    readConfig(cb) { setImmediate(() => cb(stored, null)); },
    delay: () => Promise.resolve()
  };
  const logs = [], flashes = [];
  const ctx = {
    OpenDisplayV3: V3, document, console, setTimeout, setImmediate, clearTimeout, URL, Blob: class {},
    fetch: async () => ({ ok: true, json: async () => driveDoc }),
    bleLib, schema, tbFirmwareVersion: firmware, tbMode: 'setup', tbScreen: 'home',
    instances: { packets },
    simpleConfigPresets: presets, simpleConfigSelections: { driverBoard: null, display: null },
    addLog: (m, k) => logs.push([k, m]), tbFlash: m => flashes.push(m),
    toolboxDeviceName: () => 'OD123456', isAuthError: () => false, ensureAuthenticatedOnDemand: async () => {},
    connectToBleDevice: async () => {}, renderEditor() {}, editorMarkClean() {},
    parseRawBytes() {},
    collectPacketBytes() {
      const out = [0, 0, 1];
      let n = 0;
      const sorted = ctx.instances.packets.slice().sort((a, b) => Number(a.pid) - Number(b.pid));
      for (const p of sorted) {
        out.push(n++ & 0xff, Number(p.pid));
        if (p.raw != null) { const b = V3.hexToBytes(p.raw); out.push(b.length & 0xff, b.length >> 8, ...b); }
        else if (p.rawLegacy != null) out.push(...V3.hexToBytes(p.rawLegacy));
        else out.push(...new Array(SIZES[p.pid]).fill(0));
      }
      const total = out.length + 2;
      out[0] = total & 0xff; out[1] = total >> 8;
      const b = Uint8Array.from([...out, 0, 0]);
      const crc = V3.outerCrc(b);
      b[b.length - 2] = crc & 0xff; b[b.length - 1] = crc >> 8;
      return Array.from(b);
    }
  };
  Object.assign(ctx, typeof page === 'function' ? page(ctx) : page);
  vm.createContext(ctx);
  const { cut, storageSource } = require('./helpers/toolbox-compose.js');
  vm.runInContext(storageSource() + '\n' + cut('parseValueToNumber'), ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8') + '\n;this.__api = { tbConfirmUntested, tbMigrateIfNeeded, tbLoadDriveDb, tbCheckConfigSize, tbTargetGeneration, tbTargetClassInfo, tbAssertConfigFits, tbDropUnsupportedDriveModes, tbSyncDrivePackets, get db() { return tbDriveDb; } };', ctx);
  return { ctx, api: ctx.__api, asked, writes, logs, flashes, get stored() { return stored; } };
}

const carried = (panel = '0x1e', ic = '0x6') => [
  { uid: 'a', pid: '1', fields: { ic_type: ic } },
  { uid: 'b', pid: '2', fields: {} },
  { uid: 'c', pid: '32', fields: { panel_ic_type: panel, pixel_width: '0xa8', pixel_height: '0x180' } },
  { uid: 'd', pid: '38', fields: { ssid: 'home' } },
  { uid: 'e', pid: '39', fields: { encryption_key: 'ab'.repeat(16) } },
  { uid: 'f', pid: '46', rawLegacy: '00'.repeat(157), fields: {} }
];

test('3.x device with a 2.x config: confirmed migration writes, reads back and keeps the rest', async () => {
  const w = makeWorld({ packets: carried() });
  const r = await w.api.tbMigrateIfNeeded();
  assert.equal(r, 'done');
  assert.equal(w.writes.length, 1);
  const walked = V3.walkConfig(w.stored, id => SIZES[id] ?? null);
  const ids = walked.packets.map(p => p.id);
  for (const id of [1, 2, 32, 38, 39, 0xb1, 0xae, 0xaf, 0xb0]) assert.ok(ids.includes(id), 'has ' + id);
  assert.ok(!ids.includes(0x2e), 'burned packet removed');
  assert.equal(w.asked.length, 1);
});

test('untested panel: a second confirmation, declining it writes nothing', async () => {
  // 0x0002 (ep42) is "equivalent": host-proven, never seen on glass.
  const no = makeWorld({ packets: carried('0x2'), answer: ['ok', 'cancel'] });
  assert.equal(await no.api.tbMigrateIfNeeded(), 'declined');
  assert.equal(no.writes.length, 0);
  assert.equal(no.asked.length, 2);
  assert.equal(no.asked[1].title, 'Untested on glass');
  const yes = makeWorld({ packets: carried('0x2'), answer: ['ok', 'ok'] });
  assert.equal(await yes.api.tbMigrateIfNeeded(), 'done');
  assert.equal(yes.writes.length, 1);
  // Glass-verified data (0x001E) asks once.
  const glass = makeWorld({ packets: carried() });
  assert.equal(await glass.api.tbMigrateIfNeeded(), 'done');
  assert.equal(glass.asked.length, 1);
  assert.equal(await glass.api.tbConfirmUntested({ verified: 'glass' }), true);
});

test('declining writes nothing', async () => {
  const w = makeWorld({ packets: carried(), answer: 'cancel' });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'declined');
  assert.equal(w.writes.length, 0);
});

const driveOf = (bytes) => V3.walkConfig(bytes, id => SIZES[id] ?? null).packets
  .filter(p => p.id >= 0xae && p.id <= 0xb1).map(p => p.body).sort();
const bodies = (list) => list.map(p => p.body_hex).sort();

// No shipped panel is blocked on any class since schema_minor 2: a fixture blocks 0x0002 on BG22.
const p2 = drive.panels['0x0002'];
const bg22Blocked = Object.assign({}, drive, { panels: Object.assign({}, drive.panels, { '0x0002': Object.assign({}, p2, {
  targets: { default: p2.targets.default, bg22: { status: 'blocked', verified: 'untested', blocked_on: ['WINDOW'], packets: [] } }
}) }) });

test('blocked panel: informs, writes nothing', async () => {
  const w = makeWorld({ packets: carried('0x2'), driveDoc: bg22Blocked });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'blocked');
  assert.equal(w.writes.length, 0);
  assert.equal(w.asked.length, 1);
  assert.match(w.asked[0].title, /can.t be driven/);
  // The same data on an ESP32 migrates.
  const esp = makeWorld({ packets: carried('0x2', '0x2'), driveDoc: bg22Blocked });
  assert.equal(await esp.api.tbMigrateIfNeeded(), 'done');
  assert.deepEqual(driveOf(esp.stored), bodies(p2.targets.default.packets));
});

test('BG22 + a formerly BG22-blocked panel (ep154): migrates with the bg22-class packets', async () => {
  const w = makeWorld({ packets: carried('14') });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'done');
  assert.equal(w.writes.length, 1);
  assert.deepEqual(driveOf(w.stored), bodies(drive.panels['0x000E'].targets.bg22.packets));
});

test('BG22 + available panel: bg22-class packets; ESP32: default packets; READ_IDENT target wins over an unknown chip', async () => {
  const bg = makeWorld({ packets: carried('0x2') });
  assert.equal(bg.api.tbTargetClassInfo().cls, 'bg22');
  assert.equal(await bg.api.tbMigrateIfNeeded(), 'done');
  assert.deepEqual(driveOf(bg.stored), bodies(drive.panels['0x0002'].targets.bg22.packets));
  const esp = makeWorld({ packets: carried('0x2', '0x2') });
  assert.equal(await esp.api.tbMigrateIfNeeded(), 'done');
  assert.equal(esp.api.tbTargetClassInfo().cls, 'default');
  assert.deepEqual(driveOf(esp.stored), bodies(drive.panels['0x0002'].targets.default.packets));
  // Chip unknown (ic_type 0): unknown -> restrictive; READ_IDENT 0x03 / 0x01 decide when present.
  const unk = makeWorld({ packets: carried('0x2', '0x0') });
  assert.equal(await unk.api.tbMigrateIfNeeded(), 'done');
  assert.deepEqual(unk.api.tbTargetClassInfo(), { cls: 'bg22', how: 'unknown', restrictive: true });
  assert.deepEqual(driveOf(unk.stored), bodies(drive.panels['0x0002'].targets.bg22.packets));
  const id1 = makeWorld({ packets: carried('0x2', '0x0'), identTarget: 0x01 });
  assert.equal(await id1.api.tbMigrateIfNeeded(), 'done');
  assert.deepEqual(driveOf(id1.stored), bodies(drive.panels['0x0002'].targets.default.packets));
});

test('pre-write gate: a BG22 on 3.2.0 (READ_IDENT: no WINDOW) gets every mode but the windowed partial', async () => {
  // Firmware_Unified #127: BG22 draws a window, so the bg22 drive data now carries 0x0002's
  // windowed partial. A device whose READ_IDENT escapes byte has no WINDOW/FILL leaves it out.
  const pk = carried('0x2').filter(p => p.pid !== '46')
    .concat(drive.panels['0x0002'].targets.bg22.packets.map((p, i) => ({ uid: 'x' + i, pid: String(p.id), raw: p.body_hex, fields: {} })));
  const old = makeWorld({ packets: pk, identTarget: 3, identFlags: 0x01, identTail: [0x00, 0x10, 128, 0, 0x00] });
  await old.api.tbMigrateIfNeeded();
  const dropped = old.api.tbDropUnsupportedDriveModes();
  assert.deepEqual(Array.from(dropped, m => m.name), ['partial']);
  assert.ok(old.logs.some(([k, m]) => k === 'warning' && /Left out mode 2 "partial".*cannot draw a window/.test(m)));
  assert.doesNotThrow(() => old.api.tbAssertConfigFits(new Uint8Array(100)));
  const left = old.ctx.instances.packets.filter(p => p.pid === '174').map(p => V3.decodeDrivePacket(p.pid, p.raw).modeName);
  assert.deepEqual(left, ['full', 'fast', 'gray4']);
  // A BG22 that reports WINDOW (firmware after #127) keeps it; so does one without a tail.
  const cur = makeWorld({ packets: pk.map(p => Object.assign({}, p)), identTarget: 3, identFlags: 0x01, identTail: [0x00, 0x10, 128, 0, 0x03] });
  await cur.api.tbMigrateIfNeeded();
  assert.equal(cur.api.tbDropUnsupportedDriveModes().length, 0);
  const plain = makeWorld({ packets: pk.map(p => Object.assign({}, p)) });
  assert.equal(plain.api.tbDropUnsupportedDriveModes().length, 0);
  assert.doesNotThrow(() => plain.api.tbAssertConfigFits(new Uint8Array(100)));
});

test('2.x device: no dialog, no write', async () => {
  const w = makeWorld({ packets: carried(), firmware: '2.27.1' });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'none');
  assert.equal(w.asked.length, 0);
});

test('3.x device that already has drive data: nothing to do unless READ_IDENT says so', async () => {
  const w = makeWorld({ packets: carried() });
  await w.api.tbMigrateIfNeeded();
  const migrated = w.ctx.instances.packets;
  const w2 = makeWorld({ packets: migrated });
  assert.equal(await w2.api.tbMigrateIfNeeded(), 'none');
  const w3 = makeWorld({ packets: migrated, identFlags: 0x03 });
  assert.equal(await w3.api.tbMigrateIfNeeded(), 'done');
});

test('size gate follows the connected device', async () => {
  const w = makeWorld({ packets: carried() });
  assert.equal(w.api.tbTargetGeneration(), 'v3');
  w.ctx.bleLib.isConnected = false;
  assert.equal(w.api.tbTargetGeneration(), 'v3');  // nothing connected: 3.x
  w.ctx.bleLib.isConnected = true;
  assert.equal(w.api.tbCheckConfigSize(3121).ok, false);
  assert.equal(w.api.tbCheckConfigSize(3120).ok, true);
  const w2 = makeWorld({ packets: carried(), firmware: '2.3.0' });
  assert.equal(w2.api.tbCheckConfigSize(2049).ok, false);
});

test('M4: a read-back that fails after an acknowledged write is "unverified", not a failure that reverts the editor', async () => {
  // The link drops after the write: no read-back, the migrated packets stay in the editor.
  const gone = makeWorld({ packets: carried() });
  const origWrite = gone.ctx.bleLib.writeConfig;
  gone.ctx.bleLib.writeConfig = async b => { await origWrite(b); gone.ctx.bleLib.isConnected = false; };
  assert.equal(await gone.api.tbMigrateIfNeeded(), 'unverified');
  assert.equal(gone.writes.length, 1);
  assert.ok(gone.ctx.instances.packets.some(p => p.pid === '177'), 'migrated packets kept (0xB1 present)');
  assert.ok(!gone.flashes.some(m => /failed/i.test(m)));
  // The first read fails (busy loop), the second succeeds: verified as usual.
  const busy = makeWorld({ packets: carried() });
  const origRead = busy.ctx.bleLib.readConfig;
  let reads = 0;
  busy.ctx.bleLib.readConfig = cb => (++reads === 1 ? setImmediate(() => cb(null, new Error('timeout'))) : origRead(cb));
  assert.equal(await busy.api.tbMigrateIfNeeded(), 'done');
  assert.equal(reads, 2);
  // A read-back that differs is still a failure and reverts.
  const wrong = makeWorld({ packets: carried() });
  const before = wrong.ctx.instances.packets;
  wrong.ctx.bleLib.readConfig = cb => setImmediate(() => cb(Uint8Array.from([5, 0, 1, 0, 0]), null));
  assert.equal(await wrong.api.tbMigrateIfNeeded(), 'failed');
  assert.equal(wrong.ctx.instances.packets, before);
});

test('M7: the editor\'s Write (toolbox index.html writeConfig) refuses secrets on an nRF52811 before writing', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  const src = html.slice(html.indexOf('async function writeConfig() {'), html.indexOf('async function reboot() {'));
  assert.ok(src.length > 100, 'writeConfig found in the page');
  const run = async (target, packets) => {
    const w = makeWorld({ packets, identTarget: target });
    await w.api.tbLoadDriveDb();
    vm.runInContext(src + '\n;this.__write = writeConfig;', w.ctx);
    w.ctx.tbConfigTarget = () => target === 4 ? 'nrf52811' : 'esp32';
    return { ok: await w.ctx.__write(), w };
  };
  const withWifi = [{ uid: 'a', pid: '1', fields: {} }, { uid: 'd', pid: '38', fields: { ssid: 'home', password: 'pw' } }];
  const bad = await run(4, withWifi);
  assert.equal(bad.ok, false);
  assert.equal(bad.w.writes.length, 0, 'nothing written');
  assert.ok(bad.w.flashes.some(m => /does not support encryption/.test(m)));
});

test('a display on firmware 2.x (or an unread version) is not written: update to 3.x first', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  const src = html.slice(html.indexOf('async function writeConfig() {'), html.indexOf('async function reboot() {'));
  for (const [firmware, re] of [['2.27.1', /runs firmware 2\.x.*update the firmware to 3\.x first/], [null, /could not be read, so nothing was written/]]) {
    const w = makeWorld({ packets: [{ uid: 'a', pid: '1', fields: {} }], firmware });
    vm.runInContext(src + '\n;this.__write = writeConfig;', w.ctx);
    w.ctx.tbConfigTarget = () => 'esp32';
    assert.equal(await w.ctx.__write(), false, String(firmware));
    assert.equal(w.writes.length, 0, 'nothing written');
    assert.ok(w.flashes.some(m => re.test(m)), w.flashes.join(' | '));
    assert.throws(() => w.api.tbAssertConfigFits(new Uint8Array(100)), re);
  }
  const ok = makeWorld({ packets: [{ uid: 'a', pid: '1', fields: {} }] });
  assert.doesNotThrow(() => ok.api.tbAssertConfigFits(new Uint8Array(100)));
});

test('install screen: firmware 3 only; a board without a firmware 3 web install gets no installer', async () => {
  const H = require('./helpers/toolbox-compose.js');
  const fns = ['tbV3BoardKeys', 'tbV3Firmware', 'tbFirmwareOptions', 'tbV3Installable', 'tbV3Source', 'tbFirmwareSource'];
  const flows = (extra) => Object.assign({ 'usb-install': { hosted: true, webManifest: 'esp-install.json', files: ['app.hex'], types: ['merged-hex'], erasesConfig: true } }, extra);
  const index = { version: '3.3.0', boards: {
    'ee04': { flows: flows() }, nrf54l15: { flows: flows() }, nrf52840: { flows: flows() } } };
  const ctx = {
    OpenDisplayV3: V3, bleLib: null, TOOLBOX_USB_INSTALL_TYPES: ['esp32', 'nrf52840', 'nrf54l15', 'nrf54lm20'],
    tbV3Index: async () => index, tbKeepsSettings: () => false, tbDeviceGeneration: () => 'unknown', toolboxDeviceName: () => null
  };
  vm.createContext(ctx);
  vm.runInContext(fns.map(H.cut).join('\n') + '\nthis.__f = { tbFirmwareOptions, tbFirmwareSource };', ctx);
  const board = cfg => ({ id: 'b', installConfig: cfg });
  const esp = await ctx.__f.tbFirmwareOptions(board({ type: 'esp32', manifest: 'bin/ee04_full.json' }));
  assert.deepEqual(Array.from(esp.versions, v => v.generation), ['v3']);
  assert.equal(esp.latest, '3.3.0');
  const src = ctx.__f.tbFirmwareSource(esp, null);
  assert.equal(src.generation, 'v3');
  assert.match(src.url, /^v3\//);
  // nRF52840: its two-package flow is not built here, so nothing (no 2.x fallback).
  const nrf = await ctx.__f.tbFirmwareOptions(board({ type: 'nrf52840' }));
  assert.equal(nrf.versions.length, 0);
  assert.equal(ctx.__f.tbFirmwareSource(nrf, null), null);
  assert.equal(ctx.__f.tbFirmwareSource(nrf, '2.27.1'), null, 'a 2.x tag never resolves');
  // A board missing from the firmware 3 release: nothing either.
  const none = await ctx.__f.tbFirmwareOptions(board({ type: 'esp32', manifest: 'bin/other_full.json' }));
  assert.equal(none.versions.length, 0);
  // Firmware_Unified PR #130 presets: install.board is the release board tag, no manifest.
  index.boards['s3-n16r8'] = { flows: flows() };
  const tagged = await ctx.__f.tbFirmwareOptions(board({ type: 'esp32', board: 's3-n16r8' }));
  assert.equal(tagged.versions.length, 1);
  assert.equal(ctx.__f.tbFirmwareSource(tagged, null).generation, 'v3');
  assert.equal((await ctx.__f.tbFirmwareOptions(board({ type: 'esp32', board: 'c6-n4' }))).versions.length, 0, 'no such board in the release');
  const html = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  for (const gone of ['fwproxy.php', 'api.github.com/repos/OpenDisplay/', "'firmware/NRF52840.zip'", "'firmware/nrf54l15.hex'"]) {
    assert.ok(!html.includes(gone), 'the Toolbox no longer installs 2.x: ' + gone);
  }
});

test('encryption switch: off by default; WiFi forces it on and gives the user\'s choice back', () => {
  const H = require('./helpers/toolbox-compose.js');
  const page = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox', 'index.html'), 'utf8');
  assert.match(page, /<input type="checkbox" role="switch" id="initRandomEncryptionSlider" \/>/, 'no `checked`: no key is the default');
  const slider = { checked: false, disabled: false, dataset: {} };
  const group = { classList: { toggle() {} } };
  const ctx = { document: { getElementById: id => (id === 'initRandomEncryptionSlider' ? slider : id === 'encryptionOptionGroup' ? group : null) }, syncEncryptionOptionUi() {} };
  require('node:vm').runInNewContext(H.cut('forceEncryptionForWifi') + ';this.f = forceEncryptionForWifi;', ctx);
  ctx.f(true);
  assert.deepEqual([slider.checked, slider.disabled], [true, true]);
  ctx.f(false);
  assert.deepEqual([slider.checked, slider.disabled], [false, false], 'back to off');
  slider.checked = true; ctx.f(true); ctx.f(false);
  assert.equal(slider.checked, true, 'a user who chose a key keeps it');
});

test('firmware card: a 2.x display is told firmware 3 is available, and whether its settings survive', () => {
  const H = require('./helpers/toolbox-compose.js');
  const run = ({ current, latest, target }) => {
    const els = {};
    const el = id => (els[id] = els[id] || { textContent: '', classList: { toggle() {} } });
    const ctx = { OpenDisplayV3: V3, tbFirmwareVersion: current, tbConfigTarget: () => target, configKeyHex: () => '',
      document: { getElementById: el } };
    vm.runInNewContext(H.cut('tbCompareVersions') + H.cut('renderFirmwareCard') + ';renderFirmwareCard({ id: "b" }, latest);', Object.assign(ctx, { latest }));
    return { text: els.tbHomeFwText.textContent, meta: els.tbHomeMeta.textContent, btn: els.tbHomeUpdateBtn.textContent };
  };
  const esp = run({ current: '2.7.0', latest: '3.2.0', target: 'esp32' });
  assert.match(esp.text, /Firmware 3\.2\.0 is available\. Installing it erases the settings/);
  assert.equal(esp.meta, 'Update available'); assert.equal(esp.btn, 'Update to 3.2.0');
  const nrf = run({ current: '2.7.0', latest: null, target: 'nrf52840' });
  assert.match(nrf.text, /not installed from this page/); assert.equal(nrf.meta, 'Update available');
  const m3 = run({ current: '2.1.0', latest: null, target: 'nrf52811' });
  assert.equal(m3.meta, '', 'nRF52811 has no firmware 3');
  const cur = run({ current: '3.2.0', latest: '3.2.0', target: 'esp32' });
  assert.match(cur.text, /the latest/); assert.equal(cur.meta, '');
});

// A 2.x config whose board and display the presets know: the current preset is offered first.
test('migration: the current preset is offered first and recommended; name and Wi-Fi are carried over', async () => {
  const board = presets.driverBoards.find(b => b.id === 'ee04');
  const display = presets.displays.find(d => d.id === 'ep29yr-168x384');
  const old = () => [
    { uid: 'a', pid: '1', fields: { ic_type: '0x2', communication_modes: '0x5' } },
    { uid: 'b', pid: '2', fields: { simple_config_driver_index: String(board.index), simple_config_display_index: String(display.index) } },
    { uid: 'c', pid: '32', fields: { panel_ic_type: '0x1e', pixel_width: '0xa8', pixel_height: '0x180' } },
    { uid: 'd', pid: '38', fields: { ssid: 'home' } },
    { uid: 'e', pid: '39', fields: { encryption_key: 'ab'.repeat(16) } },
    { uid: 'g', pid: '44', fields: { friendly_name: 'Kitchen', model_name: 'old' } }
  ];
  // The page's preset builder: board, display and 0x2C from the preset, drive data for 3.x.
  const page = ctx => ({
    OD_COMM_MODE_WIFI: 0x4,
    parseValueToNumber: v => Number(v),
    applySimpleSelection(t) { ctx.selected = t; },
    mergeSimpleConfigToFull(o) {
      assert.equal(o.hardwareOnly, true);
      ctx.instances.packets.push(
        { uid: 'n1', pid: '1', fields: { ic_type: '0x2', communication_modes: '0x1' } },
        { uid: 'n2', pid: '2', fields: { simple_config_driver_index: String(board.index) } },
        { uid: 'n3', pid: '32', fields: { panel_ic_type: '0x1e', pixel_width: '0xa8', pixel_height: '0x180' } },
        { uid: 'n4', pid: '44', fields: { friendly_name: '', model_name: 'EE04' } });
      const plan = V3.planMigration({ packets: ctx.instances.packets, gen: 'v3', db: ctx.__api.db, targetClass: 'default' });
      ctx.instances.packets = V3.applyMigration(ctx.instances.packets, plan, () => 'u' + Math.random());
    }
  });
  const w = makeWorld({ packets: old(), page });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'done');
  assert.equal(w.asked.length, 1);
  assert.equal(w.asked[0].ok, 'Use the current preset (recommended)');
  assert.deepEqual({ ...w.ctx.selected }, { driverBoardId: 'ee04', displayId: 'ep29yr-168x384', powerId: null });
  assert.equal(w.writes.length, 1);
  const pk = w.ctx.instances.packets;
  const ext = pk.find(p => p.pid === '44');
  assert.equal(ext.fields.friendly_name, 'Kitchen', 'the name is kept');
  assert.equal(ext.fields.model_name, 'EE04', 'the model comes from the preset');
  assert.equal(pk.find(p => p.pid === '1').fields.communication_modes, '0x5', 'the Wi-Fi bit is kept');
  for (const pid of ['38', '39']) assert.ok(pk.some(p => p.pid === pid), 'kept ' + pid);
  assert.equal(pk.filter(p => p.pid === '1').length, 1, 'preset packets replaced, not doubled');
  assert.ok(pk.some(p => p.pid === '174'), 'drive data');

  const keep = makeWorld({ packets: old(), page, answer: ['alt', 'ok'] });
  assert.equal(await keep.api.tbMigrateIfNeeded(), 'done');
  assert.equal(keep.asked.length, 2, 'Keep my settings goes on to the drive-data-only dialog');
  assert.equal(keep.ctx.selected, undefined);
  assert.equal(keep.ctx.instances.packets.find(p => p.pid === '44').fields.model_name, 'old');

  const later = makeWorld({ packets: old(), page, answer: 'cancel' });
  assert.equal(await later.api.tbMigrateIfNeeded(), 'declined');
  assert.equal(later.writes.length, 0);

  const original = old();
  const invalid = makeWorld({ packets: original, page: {
    applySimpleSelection() {},
    mergeSimpleConfigToFull() { throw new Error('Invalid preset'); }
  } });
  assert.equal(await invalid.api.tbMigrateIfNeeded(), 'failed');
  assert.equal(invalid.ctx.instances.packets, original);
  assert.deepEqual(invalid.writes, []);
});

test('tbUpdateLosesConfig: nRF54 installs from this page always erase (merged hex), 3.x to 3.x included', () => {
  const sys = ic => [{ uid: 's', pid: '1', fields: { ic_type: ic } }];
  const nrf54 = makeWorld({ packets: sys('0x7'), firmware: '3.2.0' });
  vm.runInContext("tbInstallGeneration = 'v3'", nrf54.ctx);
  assert.equal(nrf54.ctx.tbUpdateLosesConfig(), true);
  const esp = makeWorld({ packets: sys('0x2'), firmware: '3.2.0' });
  vm.runInContext("tbInstallGeneration = 'v3'", esp.ctx);
  assert.equal(esp.ctx.tbUpdateLosesConfig(), false, 'ESP32 3.x to 3.x keeps the settings');
  const esp2 = makeWorld({ packets: sys('0x2'), firmware: '2.7.0' });
  vm.runInContext("tbInstallGeneration = 'v3'", esp2.ctx);
  assert.equal(esp2.ctx.tbUpdateLosesConfig(), true);
});

test('H1: an ESP32 update is served with new_install_prompt_erase true, so the installer asks instead of erasing', () => {
  const upd = JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'v3', 'opendisplay-s3-n16r8-manifest.json'), 'utf8'));
  const base = 'https://opendisplay.org/firmware/toolbox/v3/opendisplay-s3-n16r8-manifest.json';
  const m = V3.keepSettingsManifest(upd, base);
  assert.equal(m.new_install_prompt_erase, true);
  assert.equal(upd.new_install_prompt_erase === true, false, 'the original is not changed (the release publishes false)');
  for (const p of m.builds[0].parts) assert.match(p.path, /^https:\/\/opendisplay\.org\/firmware\/toolbox\/v3\/opendisplay-s3-n16r8-/);
  assert.deepEqual(m.builds[0].parts.map(p => p.offset), upd.builds[0].parts.map(p => p.offset));
  // The vendored installer: false -> _startInstall(true) = erase; true -> ASK_ERASE, answered by the page.
  const dlg = fs.readdirSync(path.join(ROOT, 'firmware', 'toolbox', 'js')).find(f => /^install-dialog-.*\.js$/.test(f));
  const src = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'js', dlg), 'utf8');
  assert.match(src, /new_install_prompt_erase\?this\._state="ASK_ERASE":this\._startInstall\(!0\)/);
  const page = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  assert.match(page, /if \(src\.keepsFor\) \{\s*try \{ url = await tbKeepSettingsManifestUrl\(src\.url\)/);
  assert.match(page, /tbFwKeepSettingsManifest && tbKeepsSettings\(\) && dialog\._state === 'ASK_ERASE'/);
});

test('M1/M2: the update waits for a backup of the connected display, or for "Install without saving"', () => {
  const ids = {};
  const el = id => (ids[id] = ids[id] || { checked: false, disabled: false, title: '', hidden: false, textContent: '' });
  const w = makeWorld({ packets: [{ uid: 's', pid: '1', fields: { ic_type: '0x2' } }], firmware: '3.2.0' });
  w.ctx.document.getElementById = el;
  vm.runInContext("tbMode = 'update'; tbInstallGeneration = 'v3';", w.ctx);
  w.ctx.tbRenderUpdateBackupStep();
  assert.equal(ids.installFirmwareBtn.disabled, true, 'no backup yet');
  assert.match(ids.tbUpdateBackupText.textContent, /not been tried on a device yet\. Save them first/);
  ids.tbUpdateSkipBackup.checked = true; w.ctx.tbGateInstallOnBackup();
  assert.equal(ids.installFirmwareBtn.disabled, false, 'explicitly skipped');
  ids.tbUpdateSkipBackup.checked = false;
  vm.runInContext("tbLastBackup = { bytes: new Uint8Array(4), meta: { name: 'OD999999' } }", w.ctx);
  w.ctx.tbGateInstallOnBackup();
  assert.equal(ids.installFirmwareBtn.disabled, true, 'a backup of another display does not count');
  vm.runInContext("tbLastBackup = { bytes: new Uint8Array(4), meta: { name: 'OD123456' } }", w.ctx);
  w.ctx.tbGateInstallOnBackup();
  assert.equal(ids.installFirmwareBtn.disabled, false);
});

// H3: IT8951 / parallel panels (E1003, EE03, Inkplate, M5Paper) are driven from one 0xB3.
test('H3: the setup wizard writes a built-in controller panel\'s 0xB3 set, and removes it for another panel', async () => {
  const sys = { uid: 'a', pid: '1', fields: { ic_type: '0x2' } };
  const w = makeWorld({ packets: [sys] });
  await w.api.tbLoadDriveDb();
  const m5 = presets.displays.find(d => d.id === 'm5-paper-960x540');
  w.ctx.simpleConfigSelections.display = m5;
  w.ctx.instances.packets = [sys, { uid: 'c', pid: '32', fields: { panel_ic_type: '3005' } }];
  w.api.tbSyncDrivePackets();
  const want = drive.native_controllers['0x0BBD'].packets;
  const pk = () => w.ctx.instances.packets;
  assert.equal(pk().filter(p => p.pid === '179').length, 1, 'one 0xB3');
  assert.deepEqual(pk().filter(p => p.raw != null).map(p => [Number(p.pid), p.raw]), want.map(p => [p.id, p.body_hex]),
    'the drive file\'s set, with the 0xB0 palettes');
  w.api.tbSyncDrivePackets();
  assert.equal(pk().filter(p => p.pid === '179').length, 1, 'chosen again: replaced, not doubled');
  // Another display: the 0xB3 and the native modes of the M5Paper go.
  w.ctx.simpleConfigSelections.display = presets.displays.find(d => d.id === 'ep29yr-168x384');
  w.api.tbSyncDrivePackets();
  assert.ok(!pk().some(p => p.pid === '179'));
  assert.ok(pk().some(p => p.pid === '177'), 'the new panel\'s 0xB1');
  // Not an ESP32: no 0xB3 is written.
  const nrf = { uid: 'a', pid: '1', fields: { ic_type: '0x1' } };
  w.ctx.instances.packets = [nrf, { uid: 'c', pid: '32', fields: { panel_ic_type: '3005' } }];
  w.ctx.simpleConfigSelections.display = m5;
  w.api.tbSyncDrivePackets();
  assert.ok(!pk().some(p => p.pid === '179'));
});

test('H3: migrating a built-in controller panel passes the read-back check (0xB3, no 0xB1)', async () => {
  const w = makeWorld({ packets: [
    { uid: 'a', pid: '1', fields: { ic_type: '0x2' } },
    { uid: 'b', pid: '2', fields: {} },
    { uid: 'c', pid: '32', fields: { panel_ic_type: '3000' } }
  ] });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'done');
  const ids = V3.walkConfig(w.stored, id => SIZES[id] ?? null).packets.map(p => p.id);
  assert.ok(ids.includes(0xB3)); assert.ok(!ids.includes(0xB1));
  assert.ok(!w.logs.some(([k]) => k === 'error'), JSON.stringify(w.logs));
});

test('M3: the current preset keeps deep sleep, rotation, the button-press flags and an unidentified power packet; another chip is not rebuilt', async () => {
  const board = presets.driverBoards.find(b => b.id === 'ee04');
  const display = presets.displays.find(d => d.id === 'ep29yr-168x384');
  const old = (ic = '0x2') => [
    { uid: 'a', pid: '1', fields: { ic_type: ic, communication_modes: '0x1' } },
    { uid: 'b', pid: '2', fields: { simple_config_driver_index: String(board.index), simple_config_display_index: String(display.index) } },
    { uid: 'p', pid: '4', fields: { battery_capacity_mah: '0x7d0', deep_sleep_time_seconds: '0x708' } },
    { uid: 'c', pid: '32', fields: { instance_number: '0x0', panel_ic_type: '0x1e', rotation: '0x2' } },
    { uid: 'l', pid: '33', fields: { instance_number: '0x0', led_flags: '0x10' } },
    { uid: 'z', pid: '41', fields: { instance_number: '0x0', flags: '0x0' } }
  ];
  const page = ctx => ({
    OD_COMM_MODE_WIFI: 0x4, OD_LED_FLAG_BUTTON_PRESS: 0x10, OD_BUZZER_FLAG_BUTTON_PRESS: 0x2,
    parseValueToNumber: v => Number(v),
    applySimpleSelection(t) { ctx.selected = t; },
    mergeSimpleConfigToFull() {
      // As the page does: the kept 0x04 is overwritten from the board's defaults and the slider (0).
      const kept = ctx.instances.packets.find(p => p.pid === '4');
      const pw = { battery_capacity_mah: '0x3e8', deep_sleep_time_seconds: '0' };
      if (kept) kept.fields = pw; else ctx.instances.packets.push({ uid: 'n0', pid: '4', fields: pw });
      ctx.instances.packets.push(
        { uid: 'n1', pid: '1', fields: { ic_type: '0x2', communication_modes: '0x1' } },
        { uid: 'n2', pid: '2', fields: { simple_config_driver_index: String(board.index) } },
        { uid: 'n3', pid: '32', fields: { instance_number: '0x0', panel_ic_type: '0x1e', rotation: '0x0' } },
        { uid: 'n4', pid: '33', fields: { instance_number: '0x0', led_flags: '0x1' } },
        { uid: 'n5', pid: '41', fields: { instance_number: '0x0', flags: '0x3' } });
      const plan = V3.planMigration({ packets: ctx.instances.packets, gen: 'v3', db: ctx.__api.db, targetClass: 'default' });
      ctx.instances.packets = V3.applyMigration(ctx.instances.packets, plan, () => 'u' + Math.random());
    }
  });
  const w = makeWorld({ packets: old(), page });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'done');
  assert.equal(w.asked[0].ok, 'Use the current preset (recommended)');
  const pk = w.ctx.instances.packets;
  const f = pid => pk.find(p => p.pid === pid).fields;
  assert.deepEqual({ ...f('4') }, { battery_capacity_mah: '0x7d0', deep_sleep_time_seconds: '0x708' }, 'no power preset identified: the stored power packet stays');
  assert.equal(f('32').rotation, '0x2', 'rotation kept');
  assert.equal(Number(f('33').led_flags), 0x11, 'LED button-press bit kept, the rest from the preset');
  assert.equal(Number(f('41').flags), 0x1, 'buzzer button-press bit kept off');
  // Stored indexes that name a board with another chip: no rebuild offered.
  const other = makeWorld({ packets: old('0x1'), page });
  await other.api.tbMigrateIfNeeded();
  assert.notEqual(other.asked[0] && other.asked[0].ok, 'Use the current preset (recommended)');
  assert.equal(other.ctx.selected, undefined);
});

test('Low: a previous device\'s NEEDS_MIGRATION does not carry over to a device without READ_IDENT', async () => {
  const w = makeWorld({ packets: carried() });
  w.ctx.bleLib.deviceNeedsMigration = true;
  await vm.runInContext('tbRefreshIdent()', w.ctx);
  assert.equal(w.ctx.bleLib.deviceNeedsMigration, false);
});

test('an update that erased the settings sets the display up again on the installer\'s close click', async () => {
  const sys = [{ uid: 's', pid: '1', fields: { ic_type: '0x2' } }];
  const world = (firmware, backupName) => {
    const ids = {};
    const calls = [];
    const w = makeWorld({ packets: sys, firmware, page: {
      setMode: m => calls.push('mode:' + m), showScreen: s => calls.push('screen:' + s),
      startSimpleAutoInstall: async () => { calls.push('setup'); }
    } });
    w.ctx.document.getElementById = id => (ids[id] = ids[id] || { hidden: false, textContent: '' });
    vm.runInContext("tbMode = 'update'; tbInstallGeneration = 'v3';", w.ctx);
    if (backupName) vm.runInContext(`tbLastBackup = { bytes: new Uint8Array(4), meta: { name: '${backupName}' } }`, w.ctx);
    vm.runInContext("tbRestoreConfig = async b => { __restored.push(b.meta.name, ids.tbDoneTitle.textContent, ids.tbDoneAgainBtn.hidden); return __restoreResult; }", Object.assign(w.ctx, { __restored: calls, __restoreResult: 'done', ids }));
    return { w, ids, calls, plan: () => vm.runInContext('tbPlanReconfigAfterUpdate()', w.ctx), run: () => vm.runInContext('tbReconfigureAfterUpdate()', w.ctx) };
  };

  // 2.x to 3.x on an ESP32 with no backup: the setup flow, as after a first install.
  const fresh = world('2.27.0');
  assert.equal(fresh.plan(), 'setup');
  vm.runInContext('tbRenderUpdateRestoreStep()', fresh.w.ctx);
  assert.match(fresh.ids.tbDoneText.textContent, /Press Continue in the installer and choose the display to set it up again/);
  assert.equal(await fresh.run(), true);
  assert.deepEqual(fresh.calls, ['mode:setup', 'screen:settings', 'setup']);
  assert.equal(await fresh.run(), false, 'once');

  // With this display's backup: connect and restore it.
  const saved = world('2.27.0', 'OD123456');
  assert.equal(saved.plan(), 'restore');
  vm.runInContext('tbRenderUpdateRestoreStep()', saved.w.ctx);
  assert.match(saved.ids.tbDoneText.textContent, /the saved settings are restored/);
  assert.equal(await saved.run(), true);
  assert.equal(vm.runInContext('tbUpdatedName', saved.w.ctx), 'OD123456', 'the reconnect is filtered to the updated display');
  assert.deepEqual(saved.calls, ['OD123456', 'Restoring the settings', true], 'while restoring: its own title, no buttons');
  assert.equal(saved.ids.tbDoneTitle.textContent, 'Firmware updated');
  assert.equal(saved.ids.tbDoneAgainBtn.hidden, false);
  assert.equal(saved.ids.tbDoneRestoreBtn.hidden, true);
  assert.match(saved.ids.tbDoneText.textContent, /installed and the saved settings are restored/);

  // The device list cancelled: the done screen keeps its Restore button.
  const cancelled = world('2.27.0', 'OD123456');
  cancelled.w.ctx.__restoreResult = 'cancelled';
  cancelled.plan();
  vm.runInContext('tbRenderUpdateRestoreStep()', cancelled.w.ctx);
  await cancelled.run();
  assert.equal(cancelled.ids.tbDoneRestoreBtn.hidden, false);
  assert.match(cancelled.ids.tbDoneText.textContent, /Connect to restore the saved ones/);

  // Another display's backup does not count; 3.x to 3.x on an ESP32 keeps the settings: nothing to do.
  assert.equal(world('2.27.0', 'OD999999').plan(), 'setup');
  const keep = world('3.2.0');
  assert.equal(keep.plan(), null);
  assert.equal(await keep.run(), false);
  assert.deepEqual(keep.calls, []);
});

test('the Toolbox page hands the installer\'s close click to the reconfigure after an erasing update', () => {
  const page = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  assert.match(page, /if \(!installSkipped && typeof tbPlanReconfigAfterUpdate === 'function'\) tbPlanReconfigAfterUpdate\(\);\s*showDone\('update'\);/);
  assert.match(page, /if \(tbMode === 'setup'\) return tbInstalledName \|\| updated \|\| null;\s*return tbMode === 'update' \? updated \|\| null : null;/, 'the reconnect after an update is filtered');
  assert.match(page, /tester\.textContent = 'Test it in the BLE Tester';[\s\S]{0,120}tester\.href = displayTesterUrlForDevice\(\);/, 'the BLE Tester link names the display');
  assert.match(page, /toolboxDeviceName\(\)\.trim\(\) \|\| \(typeof tbUpdatedName !== 'undefined' && tbUpdatedName\)/);
  assert.match(page, /function tbContinueSetup\(\) \{\s*if \(typeof tbReconfigAfterUpdate !== 'undefined' && tbReconfigAfterUpdate && toolboxCanUseBluetooth\(\)\) \{\s*tbReconfigureAfterUpdate\(\);/);
});

const ONE_SD = 'Only one SD card is supported. Remove one of them first.';
const SD_NOR_ENABLED = 'Open More settings on the SD card and turn off "NOR enabled".';
const NOR_BYTES = '270001002b010000011200000000000000340000abcdef0000000000000000000000000000555b';
const flashPacket = (type, fields = {}) => ({ id: '43', fields: { flash_ic_type: type, ...fields } });

function makeStorageWorld() {
  const { cut, schemaOf } = require('./helpers/toolbox-compose.js');
  const w = makeWorld({ packets: [], page: { schema: schemaOf() } });
  const { ctx } = w;
  const downloads = [];
  const classes = { add() {}, toggle() {}, contains: () => false };
  const toolbar = el();
  ctx.document.querySelector = selector => selector === '.tb-editor-toolbar__main' ? toolbar : null;
  ctx.document.querySelectorAll = () => [];
  const createElement = ctx.document.createElement;
  ctx.document.createElement = tag => tag === 'dialog' ? createElement(tag) : ({
    tagName: tag.toUpperCase(), classList: classes, children: [], options: [], dataset: {},
    set innerHTML(_) { this.children.length = 0; },
    appendChild(child) { this.children.push(child); }, addEventListener() {}, setAttribute() {},
    querySelectorAll(tag) {
      return this.children.flatMap(c => c.tagName === tag.toUpperCase() ? [c] : c.querySelectorAll?.(tag) || []);
    },
    click() { downloads.push(this.download); }, remove() {}
  });
  for (const id of ['editorWriteBtn', 'editorChanges', 'bleConnectionPanel', 'statusText']) {
    ctx.document.getElementById(id).classList = classes;
  }
  const builder = ctx.document.getElementById('builderUI');
  Object.defineProperties(builder, Object.getOwnPropertyDescriptors(ctx.document.createElement('div')));
  const notice = ctx.document.getElementById('editorStorageNotice');
  notice.hidden = true;
  notice.parentNode = /<section [^>]*id="bleConnectionPanel"[\s\S]*?<\/section>/.exec(toolboxPage)[0]
    .includes('id="editorStorageNotice"') ? toolbar : null;
  Object.assign(ctx, {
    console: { log() {}, warn() {} },
    TextEncoder, TextDecoder, Uint8Array, editorOpenCards: new Set(), editorBaseline: null,
    simpleConfigMode: false, tbBluetoothOff: false, toolboxCanUseBluetooth: () => true, atob,
    EDITOR_GROUPS: [{ title: 'Hardware', pids: ['43'] }],
    renderPacketCard: () => ctx.document.createElement('section'), renderOpaquePacketsCard() {},
    editorFieldIsWide: () => false, editorFieldLabel: name => name, editorFieldKey: () => ({}),
    editorFieldHelp: () => '', editorFieldChanged: () => false, editorEnumOptionText: (_, entry) => entry.name,
    scheduleEditorBytesRefresh() {}, updateTotalBytesDisplay() {},
    editorChangeSummary: () => ({ count: ctx.instances.packets.length, groups: ['Hardware'] }),
    setMode: mode => { ctx.tbMode = mode; },
    Blob: class { constructor(parts) { this.text = parts.join(''); } },
    URL: { createObjectURL: blob => { w.exported = JSON.parse(blob.text); return 'blob:config'; }, revokeObjectURL() {} },
    setTimeout() {}
  });
  vm.runInContext([
    'parseSizeToken', 'comparePacketInstancesById', 'parseValueToBytes', 'numToBytesLE',
    'crc16ccitt', 'crc16ccittOpenDisplayOuter', 'bytesToHex', 'hexPad',
    'collectPacketBytes', 'writeConfig', 'writeConfigToDevice', 'exportJsonConfig', 'shareEditorConfig',
    'editorAddPacket', 'editorRemovePacket', 'renderEditorField', 'editorValidate', 'updateEditorChanges',
    'importJsonConfig', 'parseRawBytes', 'renderBuilderFromInstances', 'readDeviceConfig', 'refreshEditorBytes',
    'populateEditorPresetSelect', 'startSimpleAutoInstall', 'shareSimpleConfig', 'renderEditor',
    'editorPacketLabel', 'schemaPacketDef', 'schemaFieldDef', 'updateEditorDeviceBar',
    'loadConfigFromUrl', 'isToolboxEncodedConfigParam', 'base64urlDecode'
  ].map(cut).join('\n'), ctx);
  w.importPackets = (...packets) => ctx.importJsonConfig({ packets });
  return Object.assign(w, { downloads, toolbar, notice, builder });
}

test('Add hardware refuses a second SD and allows additional NOR records', () => {
  const { ctx, flashes, builder, importPackets } = makeStorageWorld();
  importPackets({ id: '1', fields: {} });
  const pickSd = () => {
    const menu = builder.querySelectorAll('select').find(el => el.className === 'tb-add');
    const option = menu.querySelectorAll('option').find(o => o.textContent === 'SD card');
    assert.ok(option, 'SD card is available in Add hardware');
    menu.value = option.value;
    menu.onchange();
    assert.equal(menu.value, '');
  };
  pickSd();
  assert.equal(ctx.instances.packets[1].fields.flash_ic_type, '1');
  pickSd();
  ctx.editorAddPacket('43', { flash_ic_type: '0x01' });
  assert.equal(ctx.instances.packets.length, 2);
  assert.equal(flashes.at(-1), ONE_SD);
  ctx.editorAddPacket('43');
  assert.doesNotThrow(() => ctx.collectPacketBytes(), 'one SD and one NOR');
  ctx.editorAddPacket('43');
  assert.equal(ctx.instances.packets.filter(p => p.pid === '43').length, 3, 'no limit on total flash records');
  assert.doesNotThrow(() => ctx.collectPacketBytes());
});

test('changing a NOR record to SD keeps its type when an SD card already exists', () => {
  const { ctx, flashes, importPackets } = makeStorageWorld();
  importPackets(flashPacket(1), flashPacket('0', { flags: '1' }));
  const nor = ctx.instances.packets[1];
  const def = ctx.schema.packet_types[43];
  const type = def.fields.find(f => f.name === 'flash_ic_type');
  const row = ctx.renderEditorField(nor, def, type, null, () => {});
  const select = row.children.find(el => el.tagName === 'SELECT');
  assert.ok(select.children.some(o => o.value === '1' && o.textContent === 'SD card'));
  select.value = '1';
  select.onchange();
  assert.equal(select.value, '0');
  assert.equal(nor.fields.flash_ic_type, '0');
  assert.equal(nor.fields.flags, '1');
  assert.equal(flashes.at(-1), ONE_SD);
  ctx.editorRemovePacket(ctx.instances.packets[0].uid);
  select.value = '1';
  select.onchange();
  assert.equal(nor.fields.flash_ic_type, '1', 'the first SD is allowed');
});

test('import opens both SD records, blocks output, then writes and exports after removal', async () => {
  const w = makeStorageWorld();
  const { ctx, flashes, writes, downloads, importPackets, notice, toolbar } = w;
  ctx.tbMode = 'edit';
  const el = id => ctx.document.getElementById(id);
  importPackets(flashPacket('1'));
  ctx.refreshEditorBytes();
  assert.match(el('bytesView').textContent, /^[0-9a-f ]+$/i);
  ctx.bleLib.isConnected = false;
  ctx.updateEditorDeviceBar();
  importPackets(flashPacket('0x01'), flashPacket(257, { instance_number: '1' }));
  assert.equal(ctx.instances.packets.length, 2);
  assert.equal(toolbar.hidden, true);
  assert.equal(notice.hidden, false);
  assert.equal(notice.parentNode?.hidden ?? false, false);
  assert.equal(notice.textContent, ONE_SD);
  ctx.bleLib.isConnected = true;
  ctx.updateEditorDeviceBar();
  assert.equal(toolbar.hidden, false);
  assert.equal(el('editorWriteBtn').disabled, true);
  ctx.refreshEditorBytes();
  assert.equal(el('bytesView').textContent, ONE_SD);
  assert.equal(await ctx.writeConfig(), false);
  assert.equal(flashes.at(-1), ONE_SD);
  await assert.rejects(ctx.writeConfigToDevice(), { message: ONE_SD });
  await assert.rejects(ctx.tbWriteAndVerify({ expectDrive: false }), { message: ONE_SD });
  ctx.exportJsonConfig();
  assert.equal(flashes.at(-1), ONE_SD);
  const secret = { pid: '39', fields: { encryption_key: 'test placeholder' } };
  ctx.instances.packets.push(secret);
  flashes.length = 0;
  ctx.shareEditorConfig();
  assert.deepEqual(flashes, [ONE_SD]);
  assert.equal(secret.fields.encryption_key, 'test placeholder');
  ctx.instances.packets.pop();
  assert.deepEqual(writes, []);
  assert.deepEqual(downloads, []);
  ctx.editorRemovePacket(ctx.instances.packets[1].uid);
  assert.equal(notice.hidden, true);
  assert.equal(el('editorWriteBtn').disabled, false);
  assert.equal(await ctx.writeConfig(), true);
  ctx.exportJsonConfig();
  assert.equal(writes.length, 1);
  assert.deepEqual(downloads, ['oep_config.json']);
  assert.equal(w.exported.packets[0].fields.power_pin, '0');
  assert.equal(writes[0][12], 0, 'the exported power pin matches the wire default');
});

test('a NOR config writes the same bytes and an enabled SD card is refused', async () => {
  const { ctx, writes, flashes, importPackets, notice, toolbar } = makeStorageWorld();
  const fields = { instance_number: '1', flags: '0x01', mosi_pin: '0x12', miso_pin: '0x34', reserved: 'abcdef' };
  importPackets(flashPacket('0', fields));
  assert.equal(await ctx.writeConfig(), true);
  assert.equal(Buffer.from(writes[0]).toString('hex'), NOR_BYTES);
  ctx.bleLib.isConnected = false;
  ctx.updateEditorDeviceBar();
  importPackets(flashPacket('1', { ...fields, flags: '0x0D' }));
  assert.equal(toolbar.hidden, true);
  assert.equal(notice.hidden, false);
  assert.equal(notice.textContent, SD_NOR_ENABLED);
  ctx.bleLib.isConnected = true;
  assert.equal(await ctx.writeConfig(), false);
  assert.equal(writes.length, 1);
  assert.equal(flashes.at(-1), SD_NOR_ENABLED);
  const record = ctx.instances.packets[0];
  const def = ctx.schema.packet_types[43];
  const flags = def.fields.find(f => f.name === 'flags');
  const row = ctx.renderEditorField(record, def, flags, null, ctx.updateEditorChanges);
  const boxes = row.querySelectorAll('input');
  assert.deepEqual(boxes.map(box => box.dataset.bit), [0]);
  boxes[0].checked = false;
  boxes[0].onchange();
  assert.equal(record.fields.flags, '12');
  assert.equal(notice.hidden, true);
});

function twoSdBytes() {
  const out = Buffer.concat([Buffer.from([73, 0, 1]), Buffer.from(NOR_BYTES, 'hex').subarray(3, 37),
    Buffer.from(NOR_BYTES, 'hex').subarray(3, 37), Buffer.alloc(2)]);
  out[6] = out[40] = 1; // flash_ic_type
  out[8] = out[42] = 0; // flags
  out[37] = out[39] = 1; // packet and instance numbers
  out.writeUInt16LE(V3.outerCrc(out), out.length - 2);
  return Uint8Array.from(out);
}

test('an editor config link shows a lasting storage notice while disconnected', async () => {
  const { ctx, notice, toolbar } = makeStorageWorld();
  assert.match(toolboxPage, /<div class="bt-notice" id="editorStorageNotice" role="status" hidden>/);
  ctx.tbMode = 'edit';
  ctx.bleLib.isConnected = false;
  ctx.updateEditorDeviceBar();
  ctx.getUrlParameter = () => Buffer.from(twoSdBytes()).toString('base64url');
  await ctx.loadConfigFromUrl();
  assert.equal(toolbar.hidden, true);
  assert.equal(notice.hidden, false);
  assert.equal(notice.parentNode?.hidden ?? false, false);
  assert.equal(notice.textContent, ONE_SD);
  assert.equal(ctx.instances.packets.length, 2);
  ctx.editorRemovePacket(ctx.instances.packets[1].uid);
  assert.equal(notice.hidden, true);
});

test('device read keeps both SD records and blocks migration before prompting', async () => {
  const { ctx, api, asked, writes, notice } = makeStorageWorld();
  ctx.bleLib.readConfig = cb => cb(twoSdBytes(), null);
  assert.equal(await ctx.readDeviceConfig(), 'ok');
  assert.equal(ctx.instances.packets.length, 2);
  assert.equal(notice.hidden, false);
  assert.equal(notice.textContent, ONE_SD);
  assert.equal(await api.tbMigrateIfNeeded(), 'blocked');
  assert.deepEqual(asked, []);
  assert.deepEqual(writes, []);
});

test('a preset with two SD records at the same instance is refused before merging or sharing', () => {
  const { makeToolbox } = require('./helpers/toolbox-compose.js');
  const fields = { instance_number: '0x0', flash_ic_type: '1' };
  const board = {
    id: 'board', flashConfig: fields,
    extraPackets: [{ pid: '43', fields: { ...fields, miso_pin: '11' } }]
  };
  const existing = [{ pid: '43', fields: { instance_number: '0x1', flash_ic_type: '1' } }];
  assert.throws(() => makeToolbox({}).compose(board, null, null, existing), { message: ONE_SD });
  assert.equal(existing[0].fields.instance_number, '0x1');
  const { ctx, flashes } = makeStorageWorld();
  ctx.simpleConfigSelections.driverBoard = board;
  ctx.shareSimpleConfig();
  assert.deepEqual(flashes, [ONE_SD]);
});

test('a preset replaces an existing SD by type and NOR by instance value', () => {
  const { makeToolbox } = require('./helpers/toolbox-compose.js');
  const sd = { instance_number: '0x1', flash_ic_type: '0x01', miso_pin: '11' };
  const nor = { instance_number: '0x0', flags: '1', miso_pin: '12' };
  const preserved = { instance_number: '1', flags: '1', miso_pin: '13' };
  for (const [first, second] of [[sd, nor], [nor, sd]]) {
    const board = { flashConfig: first, extraPackets: [{ pid: 43, fields: second }] };
    const existing = [
      { uid: 'nor', pid: '43', fields: { instance_number: '0', flags: '1' } },
      { uid: 'sd', pid: 43, fields: { instance_number: '7', flash_ic_type: '1', miso_pin: '10' } },
      { uid: 'other', pid: '43', fields: preserved }
    ];
    const { packets } = makeToolbox({}).compose(board, null, null, existing);
    assert.deepEqual(packets.filter(p => String(p.pid) === '43').map(p => [p.uid, { ...p.fields }]), [
      ['nor', nor], ['sd', sd], ['other', preserved]
    ]);
  }

  const { ctx, importPackets } = makeStorageWorld();
  importPackets(flashPacket('1', { instance_number: '7' }), flashPacket('0', preserved));
  const [oldSd] = ctx.instances.packets;
  const board = { flashConfig: sd };
  ctx.applySimpleSelection = () => {};
  ctx.mergeSimpleConfigToFull = () => {
    ctx.instances.packets = makeToolbox({}).compose(board, null, null, ctx.instances.packets).packets;
  };
  ctx.tbApplyCurrentPreset({ driverBoard: board, display: {} });
  assert.deepEqual(Array.from(ctx.instances.packets.filter(p => p.pid === '43'), p => ({ ...p.fields })), [sd]);
  assert.equal(oldSd.fields.instance_number, '7', 'the saved packets stay intact if the new preset write fails');
});

test('switching to an SD preset in setup replaces the NOR at the same instance', () => {
  const { makeToolbox } = require('./helpers/toolbox-compose.js');
  const toolbox = makeToolbox({});
  const nor = { instance_number: '0', flags: '1', cs_pin: '35' };
  const other = { instance_number: '2', flags: '1', cs_pin: '34' };
  const sd = { instance_number: '0x0', flash_ic_type: '1' };
  const original = toolbox.compose({ flashConfig: nor, extraPackets: [{ pid: '43', fields: other }] }, null, null);
  const result = toolbox.compose({ flashConfig: sd }, null, null, original.packets);
  assert.deepEqual(Array.from(result.packets.filter(p => p.pid === '43'), p => ({ ...p.fields })), [sd, other]);
});

test('switching between reTerminal E1001 and m3-pro-silabs in setup keeps only the selected board flash', () => {
  const { makeToolbox, schemaOf } = require('./helpers/toolbox-compose.js');
  const { decodeBody } = require('../httpdocs/js/od-simple-presets.js');
  const e1001 = {
    id: 'reterminal-e1001',
    flashConfig: decodeBody(schemaOf(), 43, '0001000809070e10010000000800000f00000000000000000000000000000000')
  };
  const m3 = presets.driverBoards.find(b => b.id === 'm3-pro-silabs');
  const toolbox = makeToolbox({});
  for (const [from, to] of [[e1001, m3], [m3, e1001]]) {
    const { packets } = toolbox.compose(from, null, null);
    const switched = toolbox.compose(to, null, null, packets);
    const flash = Array.from(switched.packets.filter(p => p.pid === '43'), p => ({ ...p.fields }));
    assert.deepEqual(flash, [to.flashConfig], to.id);
  }
});

test('a NOR-only preset prefers a same-instance NOR when SD shares that instance', () => {
  const { makeToolbox } = require('./helpers/toolbox-compose.js');
  const toolbox = makeToolbox({});
  const sd = { instance_number: '0x0', flash_ic_type: '1' };
  const nor = { instance_number: '0x0', flags: '1' };
  const { packets } = toolbox.compose({ flashConfig: sd, extraPackets: [{ pid: '43', fields: nor }] }, null, null);
  const replacement = { ...nor, cs_pin: '35' };
  const result = toolbox.compose({ flashConfig: replacement }, null, null, packets);
  const flash = Array.from(result.packets.filter(p => p.pid === '43'), p => ({ ...p.fields }));
  assert.deepEqual(flash, [sd, replacement]);
});

test('a preset carrying NOR and SD at the same instance keeps both in either order', () => {
  const { makeToolbox } = require('./helpers/toolbox-compose.js');
  const toolbox = makeToolbox({});
  const nor = { instance_number: '0', flags: '1', cs_pin: '35' };
  const sd = { instance_number: '0x0', flash_ic_type: '1' };
  for (const [first, second] of [[nor, sd], [sd, nor]]) {
    const board = { flashConfig: first, extraPackets: [{ pid: '43', fields: second }] };
    const fresh = toolbox.compose(board, null, null).packets.filter(p => p.pid === '43');
    assert.deepEqual(Array.from(fresh, p => ({ ...p.fields })), [first, second]);
    const existing = toolbox.compose({ flashConfig: nor }, null, null).packets;
    const oldNor = existing.find(p => p.pid === '43');
    const { packets } = toolbox.compose(board, null, null, existing);
    const flash = packets.filter(p => p.pid === '43');
    assert.equal(flash.length, 2);
    assert.deepEqual({ ...oldNor.fields }, sd, 'the same-instance fallback is used for SD');
    assert.deepEqual({ ...flash.find(p => p !== oldNor).fields }, nor);
  }
});

test('a mixed preset leaves a pre-existing second SD visible for repair', () => {
  const { makeToolbox } = require('./helpers/toolbox-compose.js');
  const sd = { instance_number: '0x0', flash_ic_type: '1' };
  const nor = { instance_number: '0x1', flags: '1' };
  const existing = [0, 1].map(instance => ({ pid: '43', fields: { ...sd, instance_number: String(instance) } }));
  const board = { flashConfig: sd, extraPackets: [{ pid: '43', fields: nor }] };
  assert.throws(() => makeToolbox({}).compose(board, null, null, existing), { message: ONE_SD });
});

test('setup refuses an invalid link or preset before connecting, and factory config is blocked', async () => {
  const { ctx, flashes, importPackets } = makeStorageWorld();
  const statuses = [];
  let connects = 0, merges = 0;
  Object.assign(ctx, {
    tbWantsKey: () => false, tbSharedConfig: null, configureRunning: false,
    validateWifiUi: () => true, validateFindMyUi: () => true, configKeyHex: () => '', newSetupKey() {},
    simpleConfigSelections: { driverBoard: {}, display: {}, power: {} },
    tbDisplayAvailability: () => ({ selectable: true }),
    updateBackButton() {}, tbClearBusy() {}, updateStepStates() {}, updateProgressBar() {},
    setSimpleConfigStatus: text => statuses.push(text), TOOLBOX_CONFIGURE_BTN_LABEL: '',
    connectToBleDevice: async () => { connects++; throw new Error('Stopped at Bluetooth'); },
    mergeSimpleConfigToFull: () => { merges++; importPackets(flashPacket(1)); }
  });
  vm.runInContext('tbFwFactory = {};', ctx);
  importPackets(flashPacket(1), flashPacket(1));
  assert.throws(() => ctx.tbFactoryConfigBytes(), { message: ONE_SD });
  await ctx.startSimpleAutoInstall();
  assert.equal(statuses.at(-1), ONE_SD);
  assert.equal(merges, 0);

  ctx.tbSharedConfig = twoSdBytes();
  await ctx.startSimpleAutoInstall();
  assert.equal(statuses.at(-1), ONE_SD);
  assert.equal(connects, 0);

  ctx.tbSharedConfig = null;
  importPackets(flashPacket(0));
  ctx.mergeSimpleConfigToFull = () => importPackets(flashPacket(1), flashPacket(1));
  assert.throws(() => ctx.tbFactoryConfigBytes(), { message: ONE_SD });

  importPackets(flashPacket(0));
  const before = ctx.instances.packets;
  Object.assign(ctx, {
    TOOLBOX_PRESET_CARDS: [{ stem: 'board' }], getPremadeSimplePresets() {},
    presetTriple: () => ({}), applySimpleSelection() {}
  });
  const select = ctx.document.getElementById('editorPresetSelect');
  ctx.populateEditorPresetSelect();
  select.value = 'board';
  select.onchange();
  assert.equal(ctx.instances.packets, before);
  assert.equal(flashes.at(-1), ONE_SD);

  const board = { flashConfig: { instance_number: '0x7', flash_ic_type: '1' } };
  ctx.simpleConfigSelections.driverBoard = board;
  ctx.mergeSimpleConfigToFull = () => { throw new Error('Preset could not be composed'); };
  select.value = 'board';
  select.onchange();
  assert.equal(ctx.instances.packets, before);
  assert.equal(flashes.at(-1), 'Preset could not be composed');
});

test('Start from a known board replaces the previous board flash records', () => {
  const { makeToolbox } = require('./helpers/toolbox-compose.js');
  const { ctx, importPackets } = makeStorageWorld();
  const sd = { instance_number: '0x7', flash_ic_type: '1' };
  const boards = { 'with-sd': { flashConfig: sd }, 'without-flash': {} };
  Object.assign(ctx, {
    TOOLBOX_PRESET_CARDS: Object.keys(boards).map(stem => ({ stem })),
    getPremadeSimplePresets() {}, presetTriple: stem => stem,
    applySimpleSelection: stem => { ctx.simpleConfigSelections.driverBoard = boards[stem]; }
  });
  ctx.mergeSimpleConfigToFull = () => {
    const board = ctx.simpleConfigSelections.driverBoard;
    ctx.instances.packets = makeToolbox({}).compose(board, null, null, ctx.instances.packets).packets;
  };
  const select = ctx.document.getElementById('editorPresetSelect');
  ctx.populateEditorPresetSelect();
  for (const [stem, expected] of [['with-sd', [sd]], ['without-flash', []]]) {
    importPackets(flashPacket('0', { instance_number: '0', flags: '1', cs_pin: '35' }));
    select.value = stem;
    select.onchange();
    assert.deepEqual(Array.from(ctx.instances.packets.filter(p => p.pid === '43'), p => ({ ...p.fields })), expected);
  }
});

test('only firmware-update recovery replays an invalid backup on its original display', async () => {
  const { makeToolbox } = require('./helpers/toolbox-compose.js');
  const { ctx, api, writes, flashes } = makeStorageWorld();
  const display = makeToolbox({}).encode(32, { panel_ic_type: '0x1e' });
  const blob = Buffer.concat([twoSdBytes().subarray(0, -2), Buffer.from([2, 32]), display, Buffer.alloc(2)]);
  blob.writeUInt16LE(blob.length, 0);
  blob.writeUInt16LE(V3.outerCrc(blob), blob.length - 2);
  const bytes = Uint8Array.from(blob);
  const saved = [];
  ctx.tbReadRawConfig = async () => bytes;
  ctx.tbDownload = (_, text) => saved.push(text);
  assert.equal(await ctx.tbBackupConfig(), null);
  assert.equal(ctx.tbMode, 'edit');
  assert.equal(ctx.instances.packets.filter(p => p.pid === '43').length, 2);
  assert.equal(flashes.at(-1), ONE_SD);
  assert.deepEqual(saved, []);

  ctx.tbMode = 'update';
  ctx.tbFirmwareVersion = '2.27.0';
  const backup = await ctx.tbBackupConfig();
  assert.equal(saved.length, 1);
  ctx.tbFirmwareVersion = '3.0.0';
  await api.tbLoadDriveDb();
  const plan = V3.planMigration({ packets: ctx.instances.packets, gen: 'v3', db: api.db, targetClass: ctx.tbTargetClass() });
  assert.ok(plan.needed && plan.add.length, 'the saved 2.x config needs panel drive data');
  ctx.tbPickFile = async () => ({ arrayBuffer: async () => new TextEncoder().encode(saved[0]) });
  assert.equal(await ctx.tbRestoreConfig(null), 'blocked');
  assert.equal(ctx.tbMode, 'edit');
  assert.deepEqual(writes, []);

  ctx.tbMode = 'update';
  ctx.toolboxDeviceName = () => 'ODanother';
  assert.equal(await ctx.tbRestoreConfig(backup), 'failed');
  assert.deepEqual(writes, []);

  ctx.toolboxDeviceName = () => backup.meta.name;
  assert.equal(await ctx.tbRestoreConfig({ ...backup }), 'blocked');
  assert.equal(await ctx.tbRestoreConfig(backup), 'blocked', 'the original backup is restricted to update mode');
  ctx.tbMode = 'update';
  ctx.toolboxDeviceName = () => '';
  assert.equal(await ctx.tbRestoreConfig(backup), 'blocked', 'the connected device must have the saved name');
  assert.deepEqual(writes, []);

  ctx.tbMode = 'update';
  ctx.toolboxDeviceName = () => backup.meta.name;
  ctx.tbReadRawConfig = async () => writes.at(-1);
  assert.equal(await ctx.tbRestoreConfig(backup), 'done');
  assert.deepEqual(writes, [bytes]);
  assert.equal(ctx.instances.packets.filter(p => p.pid === '43').length, 2);
});
