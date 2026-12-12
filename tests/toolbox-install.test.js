// The ESP32 install with fewer clicks: the Toolbox answers ESP Web Tools' own screens, and the
// patched "Installation complete" button continues (or closes) with one click.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TB = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const page = fs.readFileSync(path.join(TB, 'index.html'), 'utf8');
const dialogJs = fs.readFileSync(path.join(TB, 'js', 'install-dialog-im156JnI.js'), 'utf8');

/** The source of a top-level `function name(...) {...}` in the Toolbox page. */
function fn(name) {
  const m = new RegExp('\\nfunction ' + name + '\\(').exec(page);
  assert.ok(m, name);
  let i = page.indexOf('{', m.index), depth = 0;
  for (; i < page.length; i++) {
    if (page[i] === '{') depth++;
    else if (page[i] === '}' && --depth === 0) break;
  }
  return page.slice(m.index, i + 1);
}
function world(extra) {
  const ctx = Object.assign({}, extra);
  vm.createContext(ctx);
  vm.runInContext(['tbAutoStartInstall', 'tbInstallFinishLabel', 'tbAutoCloseInstall', 'tbRefreshInstallFlow'].map(fn).join('\n'), ctx);
  return ctx;
}
// Like the real dialog: _startInstall sets _state, and the update that follows (willUpdate) resets
// _installConfirmed, so a confirm in the same tick would be undone.
function dialog(over) {
  const calls = [];
  const d = Object.assign({
    calls, _state: 'DASHBOARD', _manifest: { name: 'OpenDisplay' }, _client: null, _installConfirmed: false, updateComplete: Promise.resolve(),
    _startInstall(erase) {
      calls.push(['start', erase]); this._state = 'INSTALL';
      this.updateComplete = Promise.resolve().then(() => { this._installConfirmed = false; });
    },
    _confirmInstall() { calls.push(['confirm']); this._installConfirmed = true; }
  }, over);
  return d;
}

test('install: the port choice starts the flash, without erasing, once', async () => {
  const ctx = world({ Promise });
  const d = dialog();
  assert.equal(ctx.tbAutoStartInstall(d), true);
  assert.deepEqual(d.calls, [['start', false]], 'confirmed only after the dialog rendered INSTALL');
  await d.updateComplete; await null;
  assert.deepEqual(d.calls, [['start', false], ['confirm']]);
  assert.equal(d._installConfirmed, true, 'the progress shows, not "Confirm Installation"');
  d._state = 'DASHBOARD';   // a failed install's Back: the user's own Install from here
  assert.equal(ctx.tbAutoStartInstall(d), false);
  assert.equal(d.calls.length, 2);
});

test('install: nothing is started before the manifest, while connecting, or with Improv', () => {
  const ctx = world();
  for (const over of [{ _manifest: undefined }, { _client: undefined }, { _client: { improv: true } }, { _state: 'ERROR' }, { _state: 'LOGS' }]) {
    const d = dialog(over);
    assert.equal(ctx.tbAutoStartInstall(d), false, JSON.stringify(over));
    assert.deepEqual(d.calls, []);
  }
});

test('install: the finished installer says what its one button does next', () => {
  assert.equal(world({ tbMode: 'setup' }).tbInstallFinishLabel(), 'Continue setup');
  const burned = world({ tbMode: 'setup' });
  assert.equal(burned.tbInstallFinishLabel.call({ __tbBurned: Uint8Array.of(1) }), 'Done', 'this install carried the settings');
  assert.equal(world({ tbMode: 'update', tbUpdateLosesConfig: () => true }).tbInstallFinishLabel(), 'Continue');
  assert.equal(world({ tbMode: 'update', tbUpdateLosesConfig: () => false }).tbInstallFinishLabel(), 'Done');
});

test('install: ESP Web Tools is patched to close with the Toolbox label when it is given', () => {
  assert.match(dialogJs, /@click=\$\{\(\)=>\{this\.finishLabel\?this\._closeDialog\(\):this\._state=i&&this\._installErase\?"PROVISION":"DASHBOARD"\}\}/);
  assert.match(dialogJs, /\$\{this\.finishLabel\?this\.finishLabel\(\):"Next"\}/);
  assert.match(page, /node\.finishLabel = tbInstallFinishLabel;/);
  assert.match(page, /tbAutoStartInstall\(node\);\n\s+tbKeepSettingsOnInstall\(node\);/);
  // The close it triggers is the click the Bluetooth list after it needs.
  assert.match(page, /node\.addEventListener\('closed', function\(\) \{[\s\S]{0,260}tbContinueSetup\(\);/);
});

test('update: the image is picked again when the display connects or disconnects', () => {
  const applied = [];
  const esp = { installConfig: { type: 'esp32' } };
  const ctx = world({ tbMode: 'update', simpleConfigSelections: { driverBoard: esp }, tbApplyFirmwareChoice: b => applied.push(b) });
  ctx.tbRefreshInstallFlow();
  assert.deepEqual(applied, [esp]);
  ctx.tbMode = 'setup';
  ctx.tbRefreshInstallFlow();
  ctx.tbMode = 'update';
  ctx.simpleConfigSelections.driverBoard = { installConfig: { type: 'nrf54' } };
  ctx.tbRefreshInstallFlow();
  assert.equal(applied.length, 1);
  assert.match(page, /tbAnnotateDisplayOptions\(\);\n\s+if \(!document\.querySelector\('ewt-install-dialog'\)\) tbRefreshInstallFlow\(\);/);
  assert.match(page, /tbContinueSetup\(\);\n[^\n]*\n\s+tbRefreshInstallFlow\(\);/, 'and after the installer closes');
  assert.match(page, /setStatus\("Disconnected"\);\n\s+if \(!document\.querySelector\('ewt-install-dialog'\)\) tbRefreshInstallFlow\(\);/);
});

// ---- the config burned in by the USB install ----
const V3 = require('../httpdocs/js/od-v3.js');
const tbV3 = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'toolbox-v3.js'), 'utf8');
function outer(body) {
  const b = [0, 0, 1, ...body, 0, 0];
  b[0] = b.length & 0xff; b[1] = b.length >> 8;
  return Uint8Array.from(b);
}

test('factory config: magic, length, the outer packet, the rest erased', () => {
  const cfg = outer([0, 1, 4, 0]);
  const rec = V3.factoryConfigRecord(cfg, 64);
  assert.equal(rec.length, 64);
  assert.deepEqual(Array.from(rec.slice(0, 8)), [0x5a, 0x0a, 0xc7, 0xfa, cfg.length, 0, 0, 0]);
  assert.deepEqual(Array.from(rec.slice(8, 8 + cfg.length)), Array.from(cfg));
  assert.ok(rec.slice(8 + cfg.length).every(b => b === 0xff));
  assert.throws(() => V3.factoryConfigRecord(cfg, 8 + cfg.length - 1), /do not fit/);
  assert.throws(() => V3.factoryConfigRecord(Uint8Array.from([9, 0, 1]), 64), /not an outer config packet/);
  const big = new Uint8Array(4097); big[0] = 4097 & 0xff; big[1] = 4097 >> 8;
  assert.throws(() => V3.factoryConfigRecord(big, 8192), /at most 4096/);
});

test('factory config: only a release that names the region offers it', () => {
  assert.deepEqual(V3.factoryConfigRegion({ factoryConfig: { offset: 16703488, size: 8192 } }), { offset: 0xfee000, size: 8192 });
  for (const flow of [{}, null, { factoryConfig: {} }, { factoryConfig: { offset: 0, size: 4096 } }, { factoryConfig: { offset: 4096, size: 4 } }]) {
    assert.equal(V3.factoryConfigRegion(flow), null, JSON.stringify(flow));
  }
  assert.match(page, /factory: key === 'usb-install' \? OpenDisplayV3\.factoryConfigRegion\(flow\) : null/);
});

test('factory config: the install manifest writes the record last, all paths absolute', () => {
  const json = { name: 'OpenDisplay', builds: [{ chipFamily: 'ESP32-S3', parts: [{ path: 'opendisplay-s3-merged.bin', offset: 0 }] }] };
  const m = V3.factoryInstallManifest(json, 'https://opendisplay.org/firmware/toolbox/v3/x-install-manifest.json', 'blob:rec', { offset: 0x3ff000, size: 4096 });
  assert.deepEqual(m.builds[0].parts, [
    { path: 'https://opendisplay.org/firmware/toolbox/v3/opendisplay-s3-merged.bin', offset: 0 },
    { path: 'blob:rec', offset: 0x3ff000 }]);
  assert.equal(json.builds[0].parts.length, 1, 'the loaded manifest is not changed');
});

test('factory config: burned in only for what an unclaimed display may store', () => {
  const m = /\nfunction tbFactoryConfigBytes\(\) \{[\s\S]*?\n\}\n/.exec(tbV3);
  assert.ok(m);
  const base = () => ({
    tbFwFactory: { region: { offset: 1, size: 4096 } }, tbMode: 'setup', tbSharedConfig: null, tbWantsKey: () => false,
    simpleConfigSelections: { driverBoard: {}, display: {}, power: {} },
    document: { getElementById: () => ({ value: '' }) },
    tbDisplayAvailability: () => ({ selectable: true, needsDrive: true, entry: { verified: 'glass' } }),
    tbAssertStorageConfig() {}, newSetupKey() {}, mergeSimpleConfigToFull() {}, collectPacketBytes: () => [5, 0, 1, 0, 0],
    tbCheckConfigSize: () => ({ ok: true }), Uint8Array,
    instances: { packets: [] }, V3, addLog() {}
  });
  const run = over => { const ctx = Object.assign(base(), over); vm.createContext(ctx); vm.runInContext(m[0], ctx); return ctx.tbFactoryConfigBytes(); };
  assert.deepEqual(Array.from(run({})), [5, 0, 1, 0, 0]);
  assert.equal(run({ tbWantsKey: () => true }), null, 'a key (or Wi-Fi) needs the claim');
  assert.equal(run({ document: { getElementById: () => ({ value: 'token' }) } }), null, 'Find My keys need the claim');
  assert.equal(run({ tbDisplayAvailability: () => ({ selectable: true, needsDrive: true, entry: { verified: 'converted' } }) }), null, 'untested drive data asks first');
  assert.equal(run({ tbCheckConfigSize: () => ({ ok: false }) }), null);
  assert.equal(run({ instances: { packets: [{ pid: '38', fields: { password: 'x' } }] } }), null, 'a secret left in the editor model');
  assert.equal(run({ tbMode: 'update' }), null);
  assert.equal(run({ tbSharedConfig: Uint8Array.of(1) }), null);
  assert.equal(run({ tbFwFactory: null }), null, 'a release without the region');
  // Prepared on the install click, before ESP Web Tools reads the manifest; done screen without Bluetooth.
  assert.match(tbV3, /if \(hit\('firmwareInstallButton'\)\) tbPrepareFactoryInstall\('esp32'\);\n\s+else if \(hit\('installNrfBtn'\)\) tbPrepareFactoryInstall\('nrf52840'\);\n\s+else if \(hit\('installNrf54Btn'\)\) tbPrepareFactoryInstall\('nrf54'\);/);
  // The dialog keeps what it carries; the done screen follows that dialog, not the last click.
  assert.match(page, /node\.__tbBurned = typeof tbFactoryBurned !== 'undefined' \? tbFactoryBurned : null;/);
  assert.match(page, /markToolboxFirmwareInstalled\(\{ burned: node\.__tbBurned \}\)/);
  assert.match(page, /tbInstallBurned = !installSkipped && tbMode === 'setup' && !!\(opts && opts\.burned\);\n\s+if \(tbInstallBurned\) \{\n\s+tbAutoSetupPending = false;\n\s+toolboxDeviceConfigured = true;[\s\S]{0,200}showDone\('setup'\);/);
  assert.match(page, /tbInstallBurned && !tbClaimedKeyHex\n\s+\? 'The settings were installed with the firmware and apply when it starts\. It has no key/);
  // Another board's install screen starts without the region.
  assert.match(page, /const gen = \+\+tbFwGeneration;\n\s+if \(typeof tbFwFactory !== 'undefined' && tbFwFactory\) \{ tbFwFactory = null;/);
});

test('install: with nothing to follow, the installer closes itself after the flash', () => {
  const closing = (ctx, over) => {
    const d = Object.assign({ _installState: { state: 'finished' }, _client: null, closed: 0, _closeDialog() { this.closed++; } }, over);
    const r = [ctx.tbAutoCloseInstall(d), ctx.tbAutoCloseInstall(d)];
    return { r, closed: d.closed };
  };
  const setup = world({ tbMode: 'setup' });
  assert.deepEqual(closing(setup, { __tbBurned: Uint8Array.of(1) }), { r: [true, false], closed: 1 }, 'burned in: once');
  assert.deepEqual(closing(setup, {}), { r: [false, false], closed: 0 }, 'Bluetooth follows: its button is the click it needs');
  assert.equal(closing(setup, { __tbBurned: Uint8Array.of(1), _client: undefined }).closed, 0, 'not while it reopens the port');
  assert.equal(closing(setup, { __tbBurned: Uint8Array.of(1), _installState: { state: 'writing' } }).closed, 0);
  assert.equal(closing(world({ tbMode: 'update', tbUpdateLosesConfig: () => false }), {}).closed, 1, 'an update that kept the settings');
  assert.equal(closing(world({ tbMode: 'update', tbUpdateLosesConfig: () => true }), {}).closed, 0, 'restore follows');
  assert.match(page, /tbAutoCloseInstall\(node\);/);
});

test('factory config (nRF52840): the install image is padded to the record, init packet CRC follows', () => {
  const region = V3.factoryConfigRegion({ factoryConfig: { offset: 0x7b000, size: 8192, imageBase: 0x1000 } });
  assert.deepEqual(region, { offset: 0x7b000, size: 8192, imageBase: 0x1000 });
  assert.equal(V3.factoryConfigRegion({ factoryConfig: { offset: 0x7b000, size: 8192, imageBase: 0x7b000 } }), null, 'base below the record');
  const cfg = Uint8Array.from([7, 0, 1, 0, 1, 0, 0]);
  const record = V3.factoryConfigRecord(cfg, 8192);
  const bin = new Uint8Array(1000).map((_, i) => i & 0xff);
  const dat = Uint8Array.from([0x52, 0, 255, 255, 255, 255, 255, 255, 1, 0, 0xfe, 0xff, 0x12, 0x34]);
  const out = V3.nrfDfuWithRecord(bin, dat, region, record);
  const at = 0x7b000 - 0x1000;
  assert.equal(out.bin.length, at + 16, 'header + 7 bytes, rounded to a word');
  assert.deepEqual(Array.from(out.bin.slice(0, 1000)), Array.from(bin));
  assert.ok(out.bin.slice(1000, at).every(b => b === 0xff), 'erased up to the record');
  assert.deepEqual(Array.from(out.bin.slice(at, at + 8)), [0x5a, 0x0a, 0xc7, 0xfa, 7, 0, 0, 0]);
  const crc = V3.crc16ccitt(out.bin);
  assert.deepEqual(Array.from(out.dat), [0x52, 0, 255, 255, 255, 255, 255, 255, 1, 0, 0xfe, 0xff, crc & 0xff, crc >> 8]);
  assert.deepEqual(Array.from(dat.slice(12)), [0x12, 0x34], 'the loaded init packet is not changed');
  assert.throws(() => V3.nrfDfuWithRecord(new Uint8Array(at + 1), dat, region, record), /reaches past/);
  assert.throws(() => V3.nrfDfuWithRecord(bin, dat, { offset: 0x7b000, size: 8192 }, record), /image base/);
});

test('factory config (nRF54): the record goes into the hex before its end', () => {
  const record = V3.factoryConfigRecord(Uint8Array.from([7, 0, 1, 0, 1, 0, 0]), 8192);
  const hex = V3.hexWithRecord(':020000040000FA\n:00000001FF\n', 0xb8000, record);
  assert.equal(hex, ':020000040000FA\n:02000004000BEF\n:108000005A0AC7FA0700000007000100010000FF3C\n:00000001FF\n');
  assert.throws(() => V3.hexWithRecord(':020000040000FA\n', 0xb8000, record), /end-of-file/);
});

test('nRF installers: Nordic installs offer the burn-in, nRF52840 3.x over USB', () => {
  assert.match(page, /if \(cfg\.type === 'nrf52840'\) return inst\.files\.length >= 1 && inst\.types\.length === inst\.files\.length && inst\.types\.every\(t => t === 'nrfutil-dfu-zip'\);/);
  assert.match(page, /factory: factory && factory\.imageBase !== undefined \? factory : null/);
  assert.match(page, /markToolboxFirmwareInstalled\(\{ burned \}\);/);
  const nrf = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'nrf_web_tools.js'), 'utf8');
  assert.match(nrf, /await this\.loadPackages\(this\.zipPath\);/);
  assert.match(nrf, /const nextPackage = hasMoreFirmware && this\.firmwareQueue\[i \+ 1\]\.pkg !== fw\.pkg;/);
});

test('nRF52840 install: step 1 (SoftDevice erase) only for a board on 2.x', async () => {
  const NrfWebTools = require(path.join(__dirname, '..', 'httpdocs', 'js', 'nrf_web_tools.js'));
  const t = Object.create(NrfWebTools.prototype);
  t.firmwareQueue = [{ pkg: 0, type: 'application' }, { pkg: 1, type: 'application' }];
  const port = (v, p) => ({ getInfo: () => ({ usbVendorId: v, usbProductId: p }) });
  const filters = [{ usbVendorId: 0x2886, usbProductId: 0x0064 }];
  assert.equal(t.portMatches(port(0x2886, 0x0064), filters), true);
  assert.equal(t.portMatches(port(0x2886, 0x8045), filters), false, 'the 2.x app shares the vendor id');
  t.dropFirstPackage();
  assert.deepEqual(t.firmwareQueue.map(f => f.pkg), [1]);
  t.bootloaderFilters = [];
  assert.equal(await t.findBootloaderPort(10, null), null, 'no filter: never opens a port by itself');
  assert.match(page, /const tbNrfBootloaders = \[\{ usbVendorId: 0x2886, usbProductId: 0x0064 \}, \{ usbVendorId: 0x2886, usbProductId: 0x0044 \}\];/);
  assert.match(page, /nrfInstaller\.bootloaderFilters = tbNrfBootloaders;/);
  assert.match(page, /newApp: \[\{ usbVendorId: 0x2fe3, usbProductId: 0x0004 \}\]/);
});

test('nRF52840 install: "burned" only when the record is really in the image', () => {
  const tbV3src = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'toolbox-v3.js'), 'utf8');
  assert.match(tbV3src, /tbNrfBurned = null;\n\s+if \(fw\.type !== 'application'\) return null;\n\s+try \{\n\s+const out = V3\.nrfDfuWithRecord\(fw\.bin, fw\.dat, f\.region, record\);\n\s+tbNrfBurned = bytes;/);
  const nrf = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'nrf_web_tools.js'), 'utf8');
  assert.equal((nrf.match(/\} catch \(e\) \{ await this\.handleFlashError\(e\); \}/g) || []).length, 2, 'the automatic paths keep the reconnect handling');
});

test('nRF52840 done screen: the name comes from the USB serial, also from the firmware 3 app', async () => {
  const fn = name => { const m = new RegExp('\\n(?:async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}\\n').exec(page); assert.ok(m, name); return m[0]; };
  const filters = /const TB_NRF52_USB_FILTERS = [^\n]+\n/.exec(page)[0];
  const usb = devices => ({ getDevices: async () => devices, requestDevice: async () => devices[0] });
  const run = (devices) => {
    const ctx = { navigator: { usb: usb(devices) }, simpleConfigSelections: { driverBoard: { installConfig: { type: 'nrf52840' } } },
      tbInstalledName: null, tbPickAnyDisplay: false, addLog() {} };
    vm.createContext(ctx);
    vm.runInContext(filters.replace('const ', 'var ') + fn('tbNameFromUsbSerial') + fn('tbCanFindNameOverUsb') + fn('tbFindNameOverUsb'), ctx);
    return ctx.tbFindNameOverUsb(false);
  };
  // The EN04 on firmware 3 (Zephyr CDC ACM): same serial number as under the Arduino core.
  assert.equal(await run([{ vendorId: 0x2fe3, productId: 0x0004, serialNumber: 'C53A7B5B9443616D' }]), 'OD3A7B5B');
  assert.equal(await run([{ vendorId: 0x2886, productId: 0x8045, serialNumber: 'EE2162053AAD4FCE' }]), 'OD216205');
  assert.equal(await run([{ vendorId: 0x2fe3, productId: 0x0001, serialNumber: 'C53A7B5B9443616D' }]), null, 'another Zephyr device');
  assert.match(page, /window\.OpenDisplayInstallHooks = \{[\s\S]*?tbWaitForNameOverUsb\(\);/);
  assert.match(page, /\n  renderDoneName\(\);\n  showScreen\('done'\);/);
});
