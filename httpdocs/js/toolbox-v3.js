/*
 * Toolbox glue for firmware 3.x (config-driven panels). Loaded after the Toolbox's own
 * inline script, whose globals it uses (instances, schema, bleLib, simpleConfigPresets, ...).
 * The decisions live in /js/od-v3.js (pure, unit-tested); this file only wires them to
 * the page: version gate, panel availability, size limits, migration on connect,
 * config backup / restore, and the 2.x -> 3.x guided update.
 *
 * Nothing here has been run in a browser by its author; see tests/od-v3.test.js for what
 * is covered by unit tests.
 */
/* global OpenDisplayV3, instances:writable, schema, bleLib, simpleConfigPresets, simpleConfigSelections,
   tbFirmwareVersion, tbMode, addLog, tbFlash, collectPacketBytes, parseRawBytes, renderEditor,
   editorMarkClean, toolboxDeviceName, connectToBleDevice, ensureAuthenticatedOnDemand, isAuthError,
   tbStorageConfigError, tbAssertStorageConfig, setMode, renderDeviceHome, tbScreen */
'use strict';

const V3 = OpenDisplayV3;
let tbDriveDb = null;              // Map panel_ic_type -> drive entry (od-v3.js buildDriveDb)
let tbDriveDbSource = 'none';      // 'drive-presets.json' | 'presets' | 'none'
let tbPresetDriveDb = null;        // the same, built from simple_config_presets.json only (preset choices)
let tbInstallGeneration = null;    // generation of the firmware the install screen will flash
let tbInstallGenerationChosen = false; // true when the user picked that version explicitly
let tbLastBackup = null;           // { bytes, meta, savedAt } read before an update
let tbMigrationInFlight = false;
let tbDeviceIdent = null;          // parsed READ_IDENT of the connected 3.x device (od-v3.js parseReadIdent)

// ---- the version gate, as the page sees it ----------------------------------
/** Generation of the CONNECTED device, from its 0x0043 reply. */
function tbDeviceGeneration() {
  return bleLib && bleLib.isConnected ? V3.firmwareGeneration(tbFirmwareVersion) : 'unknown';
}
/**
 * Generation the config being built is FOR (od-v3.js pickerGeneration): the connected device;
 * with nothing connected, an explicitly picked install version, else 3.x.
 */
function tbTargetGeneration() {
  const connected = !!(bleLib && bleLib.isConnected);
  return V3.pickerGeneration({ connected, deviceGen: tbDeviceGeneration(),
    chosenInstallGen: tbInstallGenerationChosen ? tbInstallGeneration : null });
}
/**
 * Firmware-side "needs migration" flag (READ_IDENT / MSD), when the firmware provides it.
 * Interface: bleLib.deviceNeedsMigration (boolean) set by whoever parses READ_IDENT or the
 * advertisement. Absent today, so the config check (no 0xB1 / 0xAE) is what triggers.
 */
function tbDeviceSaysNeedsMigration() {
  return !!(bleLib && bleLib.deviceNeedsMigration);
}

/**
 * Read READ_IDENT. Cleared on every call. Asked for 3.x and for an unknown version (a vendor
 * firmware's 0x0043 means nothing, OpenDisplay § 11.7); only a device known to run 2.x is skipped.
 * FF 46 or 2 s of silence = no IDENT (old firmware).
 */
async function tbRefreshIdent() {
  tbDeviceIdent = null;
  // Never the previous device's verdict: unknown until this device's READ_IDENT says so.
  if (bleLib) bleLib.deviceNeedsMigration = false;
  if (tbDeviceGeneration() === 'v2') { tbApplyStandardUi(); return null; }
  try { tbDeviceIdent = V3.parseReadIdent(await bleLib.readIdent()); } catch (e) { tbDeviceIdent = null; }
  if (tbDeviceIdent) bleLib.deviceNeedsMigration = tbDeviceIdent.needsMigration;
  tbApplyStandardUi();
  return tbDeviceIdent;
}

// ---- OpenDisplay standard: third-party firmware and locked configs (§ 11.7) ----------
let tbReadFirmwareFlags = null;    // 0x02 firmware_flags as read from the connected device (null = not read)
let tbClearStaleThirdParty = false; // the user chose to clear a copied THIRD_PARTY bit on OpenDisplay firmware
let tbThirdPartyWriteConfirmed = false;
let tbReadOnlyLogged = '';
function tbConnected() { return !!(bleLib && bleLib.isConnected); }
/** firmware_flags of the 0x02 packet in the editor model (0 when absent). */
function tbModelFirmwareFlags() {
  const p = instances && instances.packets ? instances.packets.find(x => String(x.pid) === '2') : null;
  return p && p.fields ? (V3.num(p.fields.firmware_flags) || 0) : 0;
}
/** Called after a config was read from the device into the editor model. */
function tbNoteDeviceConfigRead() {
  tbReadFirmwareFlags = tbModelFirmwareFlags();
  tbClearStaleThirdParty = false;
  tbThirdPartyWriteConfirmed = false;
  tbApplyStandardUi();
}
function tbStandardKind() {
  if (!tbConnected() || tbReadFirmwareFlags == null && !tbDeviceIdent) return null;
  return V3.firmwareKind({ ident: tbDeviceIdent, firmwareFlags: tbReadFirmwareFlags || 0 });
}
/** § 11.7 matrix for the connected device; everything allowed when no device is connected. */
function tbStandardPermissions() {
  const k = tbStandardKind();
  return k ? V3.standardPermissions(k) : V3.standardPermissions({});
}
function tbManufacturer() {
  const p = instances && instances.packets ? instances.packets.find(x => String(x.pid) === '2') : null;
  return V3.manufacturerInfo(schema, p && p.fields ? p.fields.manufacturer_id : null);
}
/**
 * Before the editor model is serialised for a write: byte 16 of 0x02 stays as the device
 * reported it (§ 11.1 MUST 13), unless the user cleared a copied THIRD_PARTY bit on OpenDisplay
 * firmware. Presets and imports cannot change it.
 */
function tbPreserveFirmwareFlags() {
  if (!tbConnected() || tbReadFirmwareFlags == null || !instances || !instances.packets) return;
  const p = instances.packets.find(x => String(x.pid) === '2');
  if (!p) return;
  let v = tbReadFirmwareFlags;
  if (tbClearStaleThirdParty) v &= ~V3.FW_FLAG.THIRD_PARTY;
  p.fields = p.fields || {};
  p.fields.firmware_flags = String(v);
}
/** Throw (tbFriendly) when the § 11.7 matrix forbids a config write; ask once for a third-party write. */
function tbAssertStandardWrite() {
  const k = tbStandardKind();
  if (!k) return;
  const perm = V3.standardPermissions(k);
  if (!perm.configWrite) {
    const err = new Error(k.thirdParty
      ? 'This display runs firmware from ' + tbManufacturer().label + '. Its configuration is read-only.'
      : 'This display\u2019s configuration is locked (read-only). A factory reset or a firmware install clears the lock.');
    err.tbFriendly = true;
    throw err;
  }
  if (perm.warnConfigWrite && !tbThirdPartyWriteConfirmed) {
    const m = tbManufacturer();
    const ok = typeof window === 'undefined' || typeof window.confirm !== 'function' || window.confirm(
      'This display runs firmware from ' + m.label + ', not OpenDisplay firmware. Only plain settings are written; '
      + 'presets and panel drive data do not apply to it. Write anyway?');
    if (!ok) { const err = new Error('Write cancelled.'); err.tbFriendly = true; throw err; }
    tbThirdPartyWriteConfirmed = true;
  }
  // OpenDisplay firmware: warn before a write that locks the configuration (§ 11.7).
  if (k.openDisplayFirmware && !k.configReadOnly && (tbModelFirmwareFlags() & V3.FW_FLAG.CONFIG_READ_ONLY)
      && typeof window !== 'undefined' && typeof window.confirm === 'function'
      && !window.confirm('This configuration sets CONFIG_READ_ONLY: after writing it the display refuses every '
        + 'further config write until a factory reset or a firmware install. Write it?')) {
    const err = new Error('Write cancelled.'); err.tbFriendly = true; throw err;
  }
}
function tbStandardBanner() {
  let el = document.getElementById('tbStandardBanner');
  if (el) return el;
  const anchor = document.getElementById('tbBrowserNotice');
  if (!anchor || !anchor.parentNode) return null;
  el = document.createElement('div');
  el.id = 'tbStandardBanner';
  el.className = 'bt-notice';
  el.setAttribute('role', 'status');
  el.hidden = true;
  anchor.parentNode.insertBefore(el, anchor);
  return el;
}
function tbSetHidden(id, hidden) { const e = document.getElementById(id); if (e) e.hidden = !!hidden; }
/**
 * Banner, read-only editor and the actions the § 11.7 matrix allows. Safe to call any time;
 * restores everything when the device is OpenDisplay firmware with an open config.
 */
function tbApplyStandardUi() {
  if (typeof document === 'undefined') return;
  const k = tbStandardKind();
  const perm = tbStandardPermissions();
  const banner = tbStandardBanner();
  if (banner) {
    banner.hidden = true;
    banner.textContent = '';
    if (k && k.thirdParty) {
      const m = tbManufacturer();
      const p = document.createElement('p');
      p.appendChild(document.createTextNode('This display runs firmware from '));
      const b = document.createElement('strong');
      b.textContent = m.label;
      p.appendChild(b);
      p.appendChild(document.createTextNode(' (version ' + (tbFirmwareVersion || 'unknown') + '), not OpenDisplay firmware. '
        + 'It accepts images from OpenDisplay apps, but its settings are managed by ' + m.label + '.'));
      if (m.url) {
        p.appendChild(document.createTextNode(' '));
        const a = document.createElement('a');
        a.href = m.url; a.target = '_blank'; a.rel = 'noopener';
        a.textContent = 'Open ' + m.url.replace(/^https?:\/\//, '');
        p.appendChild(a);
      }
      banner.appendChild(p);
      banner.hidden = false;
    } else if (k && k.configReadOnly) {
      const p = document.createElement('p');
      p.textContent = 'This display\u2019s configuration is locked (read-only).';
      banner.appendChild(p);
      banner.hidden = false;
    }
    if (k && k.staleThirdPartyFlag) {
      const p = document.createElement('p');
      p.textContent = 'This configuration marks the display as third-party, but it runs OpenDisplay firmware (probably a copied configuration). ';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tb-link';
      btn.textContent = tbClearStaleThirdParty ? 'The mark is cleared on the next write' : 'Clear it on the next write';
      btn.disabled = tbClearStaleThirdParty;
      btn.onclick = () => { tbClearStaleThirdParty = true; tbApplyStandardUi(); };
      p.appendChild(btn);
      banner.appendChild(p);
      banner.hidden = false;
    }
  }
  // Logged once the config (and so the manufacturer) has been read.
  const line = tbReadFirmwareFlags == null ? '' : k && k.thirdParty ? 'Firmware: ' + tbManufacturer().label + ' ' + (tbFirmwareVersion || 'version unknown') + ' (third-party)'
    : k && k.configReadOnly ? 'Configuration locked (read-only)' : '';
  if (line && line !== tbReadOnlyLogged) addLog(line, 'info');
  if (line || !tbConnected()) tbReadOnlyLogged = line;
  // Presets / setup again, migration and firmware install.
  tbSetHidden('tbHomeResetupBtn', !perm.presets);
  tbSetHidden('tbHomeRestoreBtn', !perm.configWrite);
  tbSetHidden('editorRestoreBtn', !perm.configWrite);
  const presetLabel = document.getElementById('editorPresetSelect');
  if (presetLabel) {
    presetLabel.disabled = !perm.presets;
    // The label is display:flex in the stylesheet, which wins over [hidden].
    if (presetLabel.parentNode && presetLabel.parentNode.style) presetLabel.parentNode.style.display = perm.presets ? '' : 'none';
  }
  tbSetHidden('tbHomeUpdateBtn', !perm.firmwareUpdate);
  const fwText = document.getElementById('tbHomeFwText');
  if (fwText && !perm.firmwareUpdate) fwText.textContent = 'Firmware updates come from ' + tbManufacturer().label + '.';
  const edit = document.getElementById('tbHomeEditBtn');
  if (edit) edit.textContent = perm.configWrite ? 'Change settings' : 'View settings (read-only)';
  const write = document.getElementById('editorWriteBtn');
  if (write && !perm.configWrite) { write.disabled = true; write.title = 'The configuration is read-only'; }
  tbLockEditor(!perm.configWrite);
}
/** Every field disabled and labelled read-only (the config stays readable and exportable). */
function tbLockEditor(locked) {
  const c = document.getElementById('builderUI');
  if (!c || !c.classList) return;
  const was = c.classList.contains('is-read-only');
  c.classList.toggle('is-read-only', !!locked);
  if (!locked) {
    // Unlocked again (disconnected, or another device): rebuild the enabled controls.
    if (was && typeof renderEditor === 'function') renderEditor();
    return;
  }
  c.querySelectorAll('input, select, textarea, button').forEach(el => { el.disabled = true; });
  c.querySelectorAll('.tb-packet__name').forEach(h => {
    if (h.querySelector('.tb-read-only')) return;
    const tag = document.createElement('span');
    tag.className = 'tb-read-only';
    tag.textContent = ' (read-only)';
    h.appendChild(tag);
  });
}
/**
 * Drive class of the device the config is for (od-v3.js deviceTargetClass): READ_IDENT fw_target
 * when connected, else the chip / board family; unknown -> the restrictive (BG22) class.
 */
function tbTargetClassInfo() {
  const connected = !!(bleLib && bleLib.isConnected);
  return V3.deviceTargetClass({ identTarget: connected && tbDeviceIdent ? tbDeviceIdent.target : null, target: tbConfigTarget() });
}
function tbTargetClass() { return tbTargetClassInfo().cls; }
/**
 * Inputs planMigration() needs beyond the class: the chip family (READ_IDENT fw_target when
 * connected, else the config's chip) and the BUILTIN_DRIVER bit (0xB3 panels, ESP32 only).
 */
function tbMigrationFacts() {
  const connected = !!(bleLib && bleLib.isConnected);
  const id = connected ? tbDeviceIdent : null;
  return { chip: (id && V3.targetFromIdent(id.target)) || tbConfigTarget() || null,
    builtinDriver: id && id.flags != null ? id.builtinDriver : null };
}
/** Drive limits: what the connected device reports in READ_IDENT, else the class table. */
function tbDriveLimits() {
  const connected = !!(bleLib && bleLib.isConnected);
  return V3.limitsFromIdent(connected ? tbDeviceIdent : null, tbTargetClass()).limits;
}

// ---- drive database -----------------------------------------------------------
async function tbFetchJson(name) {
  try {
    const r = await fetch(name, { cache: 'no-cache' });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}
async function tbLoadDriveDb() {
  // drive-presets.json: Firmware_Unified (ESP32, nRF52840, nRF54, BG22).
  // drive-presets-nrf52811.json: Firmware_NRF 3.0, panel ids 0xE000-0xE1FF, nRF52811 only.
  const [generated, nrf52811] = await Promise.all([tbFetchJson('drive-presets.json'), tbFetchJson('drive-presets-nrf52811.json')]);
  const classFiles = nrf52811 ? { nrf52811 } : {};
  // The setup tool's choices take their drive data from the presets file itself
  // (simple_config_presets.json, per drive class). drive-presets(-nrf52811).json serve the
  // migration of configs already on a device, with the presets' data for panels they lack.
  const presets = simpleConfigPresets && simpleConfigPresets.displays ? simpleConfigPresets : null;
  tbPresetDriveDb = presets ? V3.buildDriveDb({ presets }) : null;
  try {
    tbDriveDb = V3.buildDriveDb({ generated, classFiles, presets });
    tbDriveDbSource = generated ? 'drive-presets.json' : 'presets';
  } catch (e) {
    addLog('Panel drive data could not be loaded: ' + e.message + '. Using the presets\' drive data only.', 'error');
    tbDriveDb = V3.buildDriveDb({ presets });
    tbDriveDbSource = 'presets';
  }
  tbAnnotateDisplayOptions();
  return tbDriveDb;
}
/** The drive lookup for a preset choice: the presets file's own data, else the drive files. */
function tbChoiceDriveDb() { return tbPresetDriveDb || tbDriveDb; }
function tbDriveEntryFor(display) {
  const db = tbChoiceDriveDb();
  if (!display || !db) return null;
  const cls = tbTargetClass();
  return V3.driveEntryFor(db, V3.displayPanelIcType(display, tbTargetGeneration(), cls), cls);
}
/**
 * A built-in controller display (E1003, EE03, Inkplate, M5Paper): its 0xB3 set, from the drive
 * file (which has the measured 0xB0 palettes) before the presets file. ESP32 only.
 */
function tbNativeEntryFor(display) {
  if (!display) return null;
  const t = V3.displayPanelIcType(display, tbTargetGeneration(), tbTargetClass());
  const chip = tbConfigTarget();
  return V3.nativeDriveEntry(tbDriveDb, t, chip) || V3.nativeDriveEntry(tbChoiceDriveDb(), t, chip);
}
function tbDisplayAvailability(display, gen, board) {
  gen = gen || tbTargetGeneration();
  const a = V3.driveAvailability(display, tbChoiceDriveDb(), gen, tbTargetClass());
  board = board || (simpleConfigSelections && simpleConfigSelections.driverBoard);
  if (!V3.isConfigDriven(gen)) {
    return Object.assign({}, a, { selectable: false, reason: V3.configWriteBlock(gen), needsUpdate: true });
  }
  if (!a.selectable || !board || typeof OpenDisplaySimplePresets === 'undefined') return a;
  // The board decides what it offers on 3.x (displays_3x); nothing is set up on 2.x.
  const o = OpenDisplaySimplePresets.offeredOn(simpleConfigPresets, board, display, V3.isConfigDriven(gen) ? 'v3' : 'v2');
  return o.offered ? a : Object.assign({}, a, { selectable: false, reason: V3.configWriteBlock(gen) || o.reason,
    notOnBoard: o.code === 'board', needsUpdate: o.code === 'firmware' });
}
/**
 * Mark display options for the generation the config is for: 3.x panels without drive data
 * are disabled with the reason; unverified ones get "untested on glass". On 2.x every option
 * is disabled: the display is updated to 3.x first.
 */
function tbAnnotateDisplayOptions() {
  const sel = document.getElementById('displaySelect');
  if (!sel || !simpleConfigPresets) return;
  const gen = tbTargetGeneration();
  for (const o of Array.from(sel.options)) {
    if (!o.value) continue;
    const d = simpleConfigPresets.displays.find(x => x.id === o.value);
    if (!d) continue;
    if (!o.dataset.baseLabel) o.dataset.baseLabel = o.textContent;
    const a = tbDisplayAvailability(d, gen);
    const badge = V3.badgeText(a);
    o.textContent = o.dataset.baseLabel + (badge ? ' (' + badge + ')' : '');
    o.disabled = !a.selectable;
    o.title = a.selectable ? (a.paletteWarning || '') : a.reason;
  }
  const chosen = sel.selectedOptions[0];
  if (chosen && chosen.disabled) {
    tbFlash(chosen.title || 'That display is not available on firmware 3.x yet.');
    sel.value = '';
    if (typeof handleDisplayChange === 'function') handleDisplayChange();
  }
}
/** Hook for mergeSimpleConfigToFull: make the drive packets match the selected display. */
function tbSyncDrivePackets() {
  const d = simpleConfigSelections && simpleConfigSelections.display;
  if (!d) return;
  const gen = tbTargetGeneration();
  const entry = tbDriveEntryFor(d) || tbNativeEntryFor(d);
  instances.packets = V3.syncDrivePackets(instances.packets, entry, gen,
    () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6), tbTargetClass());
  // Firmware 3.2: the 0x20 the preset writes carries the panel's frame layout, and colour scheme
  // 4 + frame split "halves" in place of the retired scheme 8. 2.x keeps the preset as it is.
  const disp = instances.packets.find(p => String(p.pid) === '32' && p.fields);
  const change = disp && V3.v3DisplayFields(disp.fields, entry, gen);
  if (change) disp.fields = Object.assign({}, disp.fields, change.fields);
}

// ---- config size ---------------------------------------------------------------
function tbConfigTarget() {
  const sys = instances && instances.packets && instances.packets.find(p => String(p.pid) === '1' && p.fields);
  const t = sys ? V3.targetFromIcType(sys.fields.ic_type) : 'unknown';
  if (t !== 'unknown') return t;
  const b = simpleConfigSelections && simpleConfigSelections.driverBoard;
  return b && b.installConfig ? V3.targetFromInstallType(b.installConfig.type) : 'unknown';
}
function tbCheckConfigSize(length) {
  const connected = !!(bleLib && bleLib.isConnected);
  const ident = connected ? tbDeviceIdent : null;
  // A claimed SEC2 device inserts its own 0x27 when the config has none (od-v3.js sec27InsertBytes).
  const st = connected && tbSec2Status();
  return V3.checkConfigSize(length, tbConfigTarget(), tbTargetGeneration(), {
    deviceMax: ident && ident.maxConfig ? ident.maxConfig : null,
    extra: V3.sec27InsertBytes(instances && instances.packets, !!(st && st.claimed)) });
}
/** The connected device's last SEC_STATUS (toolbox-sec2.js), or null on 2.x / v1. */
function tbSec2Status() {
  const t = typeof TbSec2 !== 'undefined' ? TbSec2 : null;
  const l = t && t._state ? t._state().link : null;
  return l && l.mode === 'sec2' && l.session ? l.session.status : null;
}
/**
 * Second line of defence before every write to a 3.x device: each drive sequence in the editor
 * model must run on the device (its READ_IDENT limits, else its class table).
 */
/**
 * Before a write is serialised: a device without WINDOW/FILL (a BG22 on firmware 3.2.0) runs
 * every mode of the current drive data but the windowed partials, so those are left out of the
 * editor model and the others are written. Returns the modes left out.
 */
function tbDropUnsupportedDriveModes() {
  if (!V3.isConfigDriven(tbTargetGeneration()) || !instances || !Array.isArray(instances.packets)) return [];
  if (tbDriveLimits().window) return [];
  const d = V3.dropModesNeedingWindow(instances.packets);
  if (d.dropped.length) {
    instances.packets = d.packets;
    const names = d.dropped.map(m => 'mode ' + m.modeIndex + ' "' + m.name + '"').join(', ');
    if (typeof addLog === 'function') addLog('Left out ' + names + ': the firmware on this device cannot draw a window. Update the firmware to use '
      + (d.dropped.length > 1 ? 'them' : 'it') + '.', 'warning');
  }
  return d.dropped;
}
function tbCheckDriveFit() {
  if (!V3.isConfigDriven(tbTargetGeneration())) return { ok: true, message: '' };
  const cls = tbTargetClass();
  const limits = tbDriveLimits();
  const r = V3.checkDrivePacketsFit(V3.drivePacketsOf(instances && instances.packets), cls, limits);
  return { ok: r.ok, message: r.ok ? '' : 'Not written: the panel drive data does not run on this device ('
    + ((V3.TARGET_CLASS_LABEL && V3.TARGET_CLASS_LABEL[cls]) || cls) + '): ' + r.problems.join('; ') + '.' };
}
/** Throws a friendly error when the built config would not fit the device. */
/**
 * A target without a security module (nRF52811) refuses the whole config when it carries a
 * secret (od-v3.js checkSecretsSupported), so say so before writing.
 */
function tbCheckSecrets() {
  const target = tbConfigTarget();
  const r = V3.checkSecretsSupported(instances && instances.packets, target);
  const chip = target === 'nrf52811' ? 'nRF52811' : target;
  return { ok: r.ok, message: r.ok ? '' : 'Not written: this device (' + chip
    + ') does not support encryption, so it refuses a configuration with '
    + r.problems.join(', ') + '. Remove ' + (r.problems.length > 1 ? 'them' : 'it') + ' and write again.' };
}
/**
 * Settings are written to firmware 3.x only (there are no 2.x presets): a connected display on
 * 2.x, or one whose version could not be read, is refused with what to do instead.
 */
function tbAssertConfigurable() {
  if (!(bleLib && bleLib.isConnected)) return;
  tbAssertStandardWrite();
  const why = V3.configWriteBlock(tbDeviceGeneration());
  if (!why) return;
  const err = new Error(why);
  err.tbFriendly = true;
  throw err;
}
function tbAssertConfigFits(bytes) {
  tbAssertConfigurable();
  const c = tbCheckConfigSize(bytes.length);
  const d = c.ok ? tbCheckDriveFit() : { ok: true };
  const sx = c.ok && d.ok ? tbCheckSecrets() : { ok: true };
  if (!c.ok || !d.ok || !sx.ok) {
    const err = new Error(!c.ok ? c.message : !d.ok ? d.message : sx.message);
    err.tbFriendly = true;
    throw err;
  }
  return c;
}

// ---- schema-derived legacy sizes for the byte-level walker ----------------------
function tbLegacySize(id) {
  const def = schema && schema.packet_types && schema.packet_types[String(id)];
  if (!def) return null;
  let n = 0;
  for (const f of def.fields) {
    const s = parseInt(f.size, 10);
    if (!Number.isFinite(s) || String(s) !== String(f.size).trim()) return null;
    n += s;
  }
  return n;
}

// ---- raw BLE read/write ---------------------------------------------------------
function tbReadRawConfigOnce() {
  return new Promise((resolve, reject) => {
    bleLib.readConfig((bytes, err) => err ? reject(err) : resolve(Uint8Array.from(bytes || [])));
  });
}
async function tbReadRawConfig() {
  try { return await tbReadRawConfigOnce(); } catch (e) {
    if (!isAuthError(e)) throw e;
    await ensureAuthenticatedOnDemand();
    return tbReadRawConfigOnce();
  }
}
async function tbWriteRawConfig(bytes) {
  tbAssertConfigurable();
  try { await bleLib.writeConfig(bytes); } catch (e) {
    if (!isAuthError(e)) throw e;
    await ensureAuthenticatedOnDemand();
    await bleLib.writeConfig(bytes);
  }
}
/**
 * Read the config back after an acknowledged write. Firmware_Unified (5d4a4db) does not restart
 * after a config write: it reloads the stored config in its main loop (efr32bg22-slc
 * opendisplay_ble.c:2218-2220, esp32-idf main.cpp:390-394 only raises the reboot flag). A busy
 * loop or a dropped link can still make the first read fail, so try twice and give up without
 * calling the write failed. Returns null when no read-back was possible.
 */
async function tbReadBackAfterWrite() {
  for (const wait of [800, 3000]) {
    await bleLib.delay(wait);
    if (!bleLib.isConnected) return null;
    try { return await tbReadRawConfig(); } catch (e) { /* try again, then report unverified */ }
  }
  return null;
}
/** Write the editor model, read it back, and check the device kept exactly that. */
async function tbWriteAndVerify({ expectDrive }) {
  tbDropUnsupportedDriveModes();
  const bytes = collectPacketBytes();
  if (!bytes) throw new Error('No packet built');
  return tbWriteBytesAndVerify(Uint8Array.from(bytes), expectDrive);
}
async function tbWriteBytesAndVerify(bytes, expectDrive) {
  tbAssertConfigFits(bytes);
  bleLib.lastWrittenConfig = null;
  await tbWriteRawConfig(bytes);
  // The security layer may adjust the 0x27 packet before it is sent; compare with what was sent.
  const written = bleLib.lastWrittenConfig || bytes;
  const back = await tbReadBackAfterWrite();
  if (!back) {
    // The write was acknowledged, so the device holds the new config; it just could not be read yet.
    const err = new Error('The configuration was written, but it could not be read back to check it. Reconnect and read the configuration to check it.');
    err.tbUnverified = true;
    throw err;
  }
  const same = V3.compareConfigs(written, back, tbLegacySize);
  if (!same.equal) throw new Error('The device did not keep the configuration as written (' + same.reason + ').');
  if (expectDrive) {
    const v = V3.verifyDriveReadback(back, tbLegacySize);
    if (!v.ok) throw new Error('Read-back check failed: ' + v.reason + '.');
  }
  return back;
}

// ---- migration dialog --------------------------------------------------------------
function tbMigrateDialog() {
  let d = document.getElementById('tbMigrateDialog');
  if (d) return d;
  d = document.createElement('dialog');
  d.className = 'tb-dialog';
  d.id = 'tbMigrateDialog';
  d.setAttribute('aria-labelledby', 'tbMigrateTitle');
  d.innerHTML = '<form method="dialog" id="tbMigrateForm">'
    + '<div class="bt-card__head"><h2 id="tbMigrateTitle"></h2><p id="tbMigrateText"></p></div>'
    + '<ul class="tb-migrate__list" id="tbMigrateList"></ul>'
    + '<label class="tb-dialog__field" id="tbMigratePickWrap" hidden>Which display is it?'
    + '<select id="tbMigratePick"></select></label>'
    + '<p class="tb-field__error" id="tbMigrateError" role="alert"></p>'
    // One column, the recommended choice first: the labels are too long for buttons side by side.
    + '<div class="tb-actions tb-actions--stack"><button type="submit" class="bt-btn bt-btn--primary" id="tbMigrateOk">Add and write</button>'
    + '<button type="button" class="bt-btn bt-btn--outline" id="tbMigrateAlt" hidden></button>'
    + '<button type="button" class="bt-btn bt-btn--outline" id="tbMigrateCancel">Not now</button></div></form>';
  document.body.appendChild(d);
  return d;
}
/**
 * Ask the user. opts: { title, text, lines, pick: [{value,label,disabled,title}], okLabel, altLabel, infoOnly }
 * Resolves { ok, pick }, or { ok: false, alt: true } for the altLabel button.
 */
function tbAskMigration(opts) {
  const d = tbMigrateDialog();
  d.querySelector('#tbMigrateTitle').textContent = opts.title;
  d.querySelector('#tbMigrateText').textContent = opts.text || '';
  const list = d.querySelector('#tbMigrateList');
  list.innerHTML = '';
  for (const l of opts.lines || []) { const li = document.createElement('li'); li.textContent = l; list.appendChild(li); }
  const wrap = d.querySelector('#tbMigratePickWrap'), pick = d.querySelector('#tbMigratePick');
  wrap.hidden = !opts.pick;
  pick.innerHTML = '';
  for (const p of opts.pick || []) {
    const o = document.createElement('option');
    o.value = p.value; o.textContent = p.label; o.disabled = !!p.disabled; o.title = p.title || '';
    pick.appendChild(o);
  }
  d.querySelector('#tbMigrateError').textContent = '';
  const ok = d.querySelector('#tbMigrateOk'), cancel = d.querySelector('#tbMigrateCancel');
  const alt = d.querySelector('#tbMigrateAlt');
  ok.textContent = opts.okLabel || 'Add and write';
  ok.hidden = !!opts.infoOnly;
  cancel.textContent = opts.infoOnly ? 'OK' : 'Not now';
  if (alt) { alt.hidden = !opts.altLabel || !!opts.infoOnly; alt.textContent = opts.altLabel || ''; }
  return new Promise(resolve => {
    const finish = (res) => {
      d.querySelector('#tbMigrateForm').onsubmit = null; cancel.onclick = null; d.oncancel = null;
      if (alt) alt.onclick = null;
      if (d.open) d.close();
      resolve(res);
    };
    d.querySelector('#tbMigrateForm').onsubmit = (e) => { e.preventDefault(); finish({ ok: true, pick: opts.pick ? pick.value : null }); };
    cancel.onclick = () => finish({ ok: false });
    if (alt) alt.onclick = () => finish({ ok: false, alt: true });
    d.oncancel = (e) => { e.preventDefault(); finish({ ok: false }); };
    d.showModal();
  });
}
/**
 * Maintainer decision: one extra confirmation before 3.x drive data that has not been seen on
 * glass is written. Resolves true when the user accepts. Glass-verified data needs no step.
 */
async function tbConfirmUntested(entry, panelLabel) {
  if (!entry || entry.verified === 'glass') return true;
  const ans = await tbAskMigration({
    title: 'Untested on glass',
    text: 'The firmware 3.x drive data for ' + (panelLabel || 'this panel') + ' was converted from the 2.x driver '
      + 'and has not been seen working on a real panel yet.',
    lines: ['If the display does not draw correctly, you can go back to firmware 2.x.',
      'Save the settings first (Back up) so they can be restored.'],
    okLabel: 'Continue anyway'
  });
  return !!ans.ok;
}
function tbPickableDisplays(gen, board) {
  const list = board ? OpenDisplaySimplePresets.boardDisplays(simpleConfigPresets, board) : (simpleConfigPresets.displays || []);
  return list
    .map(d => {
      const a = tbDisplayAvailability(d, gen, board);
      const badge = V3.badgeText(a);
      return { value: d.id, label: d.name + (badge ? ' (' + badge + ')' : ''), disabled: !a.selectable, title: a.reason, display: d };
    });
}

/**
 * The auto-migration on connect. A 3.x device whose config has no drive packets (a config
 * carried over from 2.x, e.g. a BG22 after the OTA) gets the drive data for its stored
 * panel_ic_type, after the user confirms; the rest of the config is kept as it is.
 * @returns {Promise<'none'|'declined'|'blocked'|'done'|'failed'>}
 */
// ---- refresh from the current presets ----------------------------------------------------------
// The packets a board / display / power preset owns (the editor's "Start from a known board" set).
const TB_PRESET_OWNED = ['1', '2', '4', '32', '33', '35', '36', '37', '40', '41', '42', '43', '44'];
// 0x2C fields the user writes (name, place, ids); the preset owns manufacturer_name and model_name.
const TB_USER_EXTENDED_FIELDS = ['friendly_name', 'device_location', 'device_id', 'serial_number',
  'custom_string_1', 'custom_string_2', 'custom_string_3'];
/**
 * Can the stored config be rebuilt from today's presets? Needs the board and display it was made
 * from (V3.identifyPreset), a display firmware 3 drives on this board, and the page's preset builder.
 */
function tbRefreshablePreset(ident) {
  if (!ident || !ident.driverBoard || !ident.display) return null;
  if (typeof applySimpleSelection !== 'function' || typeof mergeSimpleConfigToFull !== 'function') return null;
  // The board the stored indexes name must be this chip: indexes from another preset file (or a
  // config moved between boards) would rebuild the wrong board.
  const sys = instances && instances.packets && instances.packets.find(p => String(p.pid) === '1' && p.fields);
  const want = ident.driverBoard.systemConfig && ident.driverBoard.systemConfig.ic_type;
  if (sys && want != null && sys.fields.ic_type != null && tbFieldNum(sys.fields.ic_type) !== tbFieldNum(want)) return null;
  const a = tbDisplayAvailability(ident.display, tbDeviceGeneration(), ident.driverBoard);
  return a && a.selectable ? ident : null;
}
/**
 * Rebuild the editor packets from the current presets: board, display and power packets and the
 * panel drive data come from the presets; Wi-Fi, security, Find My, actions, unknown packets, the
 * user's 0x2C strings and the Wi-Fi bit of communication_modes are carried over. Without an
 * identified power preset the stored power packet stays.
 */
function tbFieldNum(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = typeof parseValueToNumber === 'function' ? parseValueToNumber(v) : Number(v);
  return Number.isFinite(n) ? n : null;
}
/** Set `bit` of field `k` in `to` as it is in `from` (both packets' fields; hex string out). */
function tbCarryFlagBit(to, from, k, bit) {
  if (!to || !from || !bit) return;
  const a = tbFieldNum(to[k]) || 0, b = tbFieldNum(from[k]) || 0;
  to[k] = '0x' + (((a & ~bit) | (b & bit)) >>> 0).toString(16);
}
function tbApplyCurrentPreset(ident) {
  const old = instances.packets;
  const oldExt = old.find(p => String(p.pid) === '44');
  const oldSys = old.find(p => String(p.pid) === '1');
  const first = (list, pid) => list.find(p => String(p.pid) === pid && p.fields
    && (p.fields.instance_number == null || tbFieldNum(p.fields.instance_number) === 0));
  const oldPower = first(old, '4'), oldDisp = first(old, '32'), oldLed = first(old, '33'), oldBuzzer = first(old, '41');
  const oldPowerFields = oldPower ? Object.assign({}, oldPower.fields) : null;
  const owned = new Set(TB_PRESET_OWNED.filter(pid => pid !== '4' || ident.power));
  applySimpleSelection({ driverBoardId: ident.driverBoard.id, displayId: ident.display.id, powerId: ident.power ? ident.power.id : null });
  instances.packets = old.filter(p => !owned.has(String(p.pid)));
  mergeSimpleConfigToFull({ hardwareOnly: true });
  const ext = instances.packets.find(p => String(p.pid) === '44');
  if (ext && oldExt && oldExt.fields) {
    for (const k of TB_USER_EXTENDED_FIELDS) {
      const v = oldExt.fields[k];
      if (v != null && String(v).trim() !== '') ext.fields[k] = v;
    }
  }
  const sys = instances.packets.find(p => String(p.pid) === '1');
  const wifiBit = typeof OD_COMM_MODE_WIFI === 'number' ? OD_COMM_MODE_WIFI : 0;
  const toNum = v => (typeof parseValueToNumber === 'function' ? parseValueToNumber(v) : Number(v)) || 0;
  if (wifiBit && sys && oldSys && (toNum(oldSys.fields.communication_modes) & wifiBit)) {
    sys.fields.communication_modes = '0x' + ((toNum(sys.fields.communication_modes) | wifiBit) >>> 0).toString(16);
  }
  // What the user chose, not the board: deep sleep, the mounting rotation, the button-press LED
  // and buzzer options. Without an identified power preset the stored power packet stays whole
  // (the merge fills the kept packet from the board's defaults).
  const pk = instances.packets;
  const power = first(pk, '4');
  if (power && oldPowerFields) {
    if (!ident.power) power.fields = oldPowerFields;
    else if (oldPowerFields.deep_sleep_time_seconds != null) power.fields.deep_sleep_time_seconds = oldPowerFields.deep_sleep_time_seconds;
  }
  const disp = first(pk, '32');
  if (disp && oldDisp && oldDisp.fields.rotation != null) disp.fields.rotation = oldDisp.fields.rotation;
  const led = first(pk, '33');
  if (led && oldLed && typeof OD_LED_FLAG_BUTTON_PRESS === 'number') tbCarryFlagBit(led.fields, oldLed.fields, 'led_flags', OD_LED_FLAG_BUTTON_PRESS);
  const buzzer = first(pk, '41');
  if (buzzer && oldBuzzer && typeof OD_BUZZER_FLAG_BUTTON_PRESS === 'number') tbCarryFlagBit(buzzer.fields, oldBuzzer.fields, 'flags', OD_BUZZER_FLAG_BUTTON_PRESS);
}
/**
 * Offer the current presets first, and recommend them: a config made for 2.x misses what the
 * firmware 3 presets add (sensors, power values, pins). Resolves 'done' | 'unverified' | 'failed'
 * when it wrote, 'keep' to go on with the drive-data-only migration, 'declined' for Not now.
 */
async function tbOfferCurrentPreset(ident, opts) {
  const name = toolboxDeviceName() || 'This display';
  const label = [ident.driverBoard.name, ident.display.name].filter(Boolean).join(' with ');
  const ans = await tbAskMigration({
    title: opts.restoring ? 'Restore with the current preset' : 'Update the settings to firmware 3',
    text: name + ' runs firmware ' + tbFirmwareVersion + ' with settings made for firmware 2.x. '
      + 'We strongly recommend rebuilding them from the current preset for ' + label + ': '
      + 'it has the panel drive data and everything firmware 3 adds for this board.',
    lines: [
      'Replaced from the current preset: board, display' + (ident.power ? ', power' : '') + ', buttons, LED, sensors and the panel drive data.',
      'Kept: the name and location, rotation, deep sleep time, LED and buzzer button-press options, Wi-Fi, encryption, Find My and actions'
        + (ident.power ? '.' : ', and the power settings.'),
      'Keep my settings only adds the drive data; anything else that is new for firmware 3 is missed.'
    ].concat(opts.restoring ? ['After an erase the display starts unclaimed: the encryption key, Wi-Fi password and Find My keys are written only once it is claimed again. The Toolbox asks for that.'] : []),
    okLabel: 'Use the current preset (recommended)',
    altLabel: 'Keep my settings'
  });
  if (ans.alt) return 'keep';
  if (!ans.ok) return 'declined';
  const avail = tbDisplayAvailability(ident.display, tbDeviceGeneration(), ident.driverBoard);
  if (avail.needsDrive && !(await tbConfirmUntested(avail.entry, ident.display.name))) return 'declined';
  const before = instances.packets;
  tbMigrationInFlight = true;
  try {
    tbApplyCurrentPreset(ident);
    addLog('Writing the configuration rebuilt from the current preset (' + label + ')…', 'info');
    const back = await tbWriteAndVerify({ expectDrive: true });
    parseRawBytes(back);
    editorMarkClean();
    renderEditor();
    addLog('Current preset written and verified by read-back.', 'success');
    const restarts = typeof tbLeaveSetupModeWithoutKey === 'function' && await tbLeaveSetupModeWithoutKey();
    tbFlash('Settings rebuilt from the current preset and verified. '
      + (restarts ? 'The display restarts now; then send it an image.' : 'Restart the display, then send it an image to check the panel.'), 'info');
    return 'done';
  } catch (err) {
    if (err && err.tbUnverified) { renderEditor(); tbFlash(err.message, 'info'); return 'unverified'; }
    instances.packets = before;
    renderEditor();
    addLog('Writing the current preset failed: ' + (err && err.message ? err.message : err), 'error');
    tbFlash('Writing the current preset failed: ' + (err && err.message ? err.message : err));
    return 'failed';
  } finally {
    tbMigrationInFlight = false;
  }
}

async function tbMigrateIfNeeded(opts = {}) {
  if (tbMigrationInFlight) return 'none';
  // § 11.7: no presets / drive data for third-party firmware or a locked config.
  if (!tbStandardPermissions().presets) return 'none';
  const gen = tbDeviceGeneration();
  if (!V3.isConfigDriven(gen) || !instances || !instances.packets) return 'none';
  const storageError = tbStorageConfigError();
  if (storageError) { tbFlash(storageError); return 'blocked'; }
  if (!tbDriveDb) await tbLoadDriveDb();
  // The firmware's own verdict and target, when it has them (READ_IDENT; 3.x only, so 2.x devices
  // never wait on a silent opcode). Without it the config check and the chip family decide.
  await tbRefreshIdent();
  const targetClass = tbTargetClass();
  let plan = V3.planMigration({ packets: instances.packets, gen, db: tbDriveDb, deviceSaysNeedsMigration: tbDeviceSaysNeedsMigration(), targetClass, ...tbMigrationFacts() });
  if (!plan.needed) return 'none';
  const ident = V3.identifyPreset(instances.packets, simpleConfigPresets);
  const name = toolboxDeviceName() || 'This display';
  // Stored panel not in the database at all (or no panel_ic_type): ask which display it is.
  if (plan.blocked && !plan.entry && simpleConfigPresets) {
    const pick = tbPickableDisplays(gen, ident.driverBoard);
    const ans = await tbAskMigration({
      title: 'Which display is connected?',
      text: name + ' runs firmware ' + tbFirmwareVersion + ', which drives the panel from its configuration. '
        + 'The stored configuration does not say which panel this is (panel id ' + plan.panelIcType + '). Pick it to add its drive data.',
      pick, okLabel: 'Continue'
    });
    if (!ans.ok) return 'declined';
    const d = simpleConfigPresets.displays.find(x => x.id === ans.pick);
    plan = V3.planMigration({ packets: instances.packets, gen, db: tbDriveDb, panelIcType: d && V3.displayPanelIcType(d, gen, targetClass), targetClass, ...tbMigrationFacts() });
  }
  if (plan.blocked) {
    await tbAskMigration({ title: 'This display can’t be driven by firmware 3.x yet', text: plan.reason, infoOnly: true });
    return 'blocked';
  }
  // A config made for 2.x (it needs drive data): offer the current presets first, recommended.
  const fresh = plan.add.length ? tbRefreshablePreset(ident) : null;
  if (fresh) {
    const r = await tbOfferCurrentPreset(fresh, opts);
    if (r !== 'keep') return r;
  }
  const e = plan.entry;
  const lines = V3.describePlan(plan);
  // Only 0x20 changes (firmware 3.2: the retired scheme 8, or the panel's frame layout).
  const displayOnly = !plan.add.length && !plan.remove.length && !!plan.display;
  if (e && plan.add.length && e.verified !== 'glass') lines.push('This panel’s 3.x drive data is converted from the 2.x driver and untested on glass.');
  if (e && e.paletteVerified === false) lines.push('Its 16-colour palette was not measured on this panel.');
  lines.push('Everything else in the configuration (name, power, buttons, Wi-Fi, encryption) stays as it is.');
  const ans = await tbAskMigration({
    title: opts.restoring ? 'Restore and update the settings' : (displayOnly ? 'Update the display settings' : 'Add the panel drive data'),
    text: name + ' runs firmware ' + tbFirmwareVersion + '. '
      + (plan.add.length ? 'It needs the drive data for its panel'
        + (ident.display ? ' (' + ident.display.name + ')' : ' (panel id ' + plan.panelIcType + ')') + ' to show anything. ' : '')
      + 'This will change:',
    lines
  });
  if (!ans.ok) return 'declined';
  if (plan.add.length && !(await tbConfirmUntested(e, ident.display ? ident.display.name : 'panel id ' + plan.panelIcType))) return 'declined';
  const before = instances.packets;
  tbMigrationInFlight = true;
  try {
    instances.packets = V3.applyMigration(before, plan, () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    addLog('Writing migrated configuration (' + plan.add.length + ' drive packets added, ' + plan.remove.length + ' removed)…', 'info');
    const back = await tbWriteAndVerify({ expectDrive: plan.add.length > 0 });
    parseRawBytes(back);
    editorMarkClean();
    renderEditor();
    addLog('Migration written and verified by read-back.', 'success');
    if (typeof tbLeaveSetupModeWithoutKey === 'function' && await tbLeaveSetupModeWithoutKey()) {
      tbFlash('Drive data added and verified. The display restarts now; then send it an image to check the panel.', 'info');
      return 'done';
    }
    tbFlash(displayOnly ? 'Display settings updated and verified. Restart the display, then send it an image to check the panel.'
      : 'Drive data added and verified. Restart the display, then send it an image to check the panel.', 'info');
    return 'done';
  } catch (err) {
    if (err && err.tbUnverified) {
      // M4: written and acknowledged; keep the migrated packets in the editor, never revert to the 2.x ones.
      renderEditor();
      addLog('Migration written; not verified: ' + err.message, 'warning');
      tbFlash(err.message, 'info');
      return 'unverified';
    }
    instances.packets = before;
    renderEditor();
    addLog('Migration failed: ' + (err && err.message ? err.message : err), 'error');
    tbFlash('Adding the drive data failed: ' + (err && err.message ? err.message : err));
    return 'failed';
  } finally {
    tbMigrationInFlight = false;
  }
}

// ---- backup / restore ------------------------------------------------------------
function tbDownload(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
/** Read the device's config and save it to a file (and keep it for the update flow). */
async function tbBackupConfig() {
  if (!bleLib || !bleLib.isConnected) await connectToBleDevice();
  const bytes = await tbReadRawConfig();
  // An update needs a recovery copy of the original bytes, even if the editor can't write them.
  if (tbMode !== 'update') {
    const flash = V3.walkConfig(bytes, tbLegacySize).packets.filter(p => p.id === 0x2B).map(p => {
      const body = V3.hexToBytes(p.body);
      return { pid: '43', fields: { flash_ic_type: body[1], flags: body[3] } };
    });
    const storageError = tbStorageConfigError(flash);
    if (storageError) {
      parseRawBytes(bytes);
      editorMarkClean();
      setMode('edit', { push: true });
      tbFlash(storageError);
      return null;
    }
  }
  const meta = { name: toolboxDeviceName() || '', firmware: tbFirmwareVersion || '', target: tbConfigTarget() };
  const text = V3.makeBackup(bytes, meta);
  tbLastBackup = { bytes, meta, savedAt: Date.now() };
  tbDownload(V3.backupFileName(meta.name), text);
  addLog('Configuration saved to a file (' + bytes.length + ' bytes). It contains the encryption key: keep it private.', 'success');
  return tbLastBackup;
}
function tbPickFile() {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.bin,application/json,application/octet-stream';
    input.onchange = () => resolve(input.files && input.files[0] ? input.files[0] : null);
    input.click();
  });
}
/**
 * Write a saved config back to a device running firmware 3.x. A 2.x config gets panel drive
 * data after confirmation, except when replaying the original backup for update recovery.
 * @param {{bytes:Uint8Array}|null} backup tbLastBackup, or null to ask for a file
 */
async function tbRestoreConfig(backup) {
  let parsed = backup && backup.bytes ? { ok: true, bytes: backup.bytes } : null;
  if (!parsed) {
    const file = await tbPickFile();
    if (!file) return 'cancelled';
    parsed = V3.parseBackup(new Uint8Array(await file.arrayBuffer()));
    if (!parsed.ok) { tbFlash('That file can’t be restored: ' + parsed.error + '.'); return 'failed'; }
  }
  if (!bleLib || !bleLib.isConnected) await connectToBleDevice();
  // The backup kept from an update belongs to the display it was read from (M2).
  const from = backup && backup.meta && backup.meta.name;
  const to = toolboxDeviceName();
  if (from && to && from !== to) {
    tbFlash('The saved settings are from ' + from + ', not ' + to + '. Connect ' + from + ', or restore a file.');
    return 'failed';
  }
  parseRawBytes(parsed.bytes);
  const storageError = tbStorageConfigError();
  // Only the in-memory backup read before this display's update can bypass editor validation.
  // Replay the saved bytes so recovery can leave the display with its own settings after an erase.
  const recoverOriginal = storageError && tbMode === 'update' && backup === tbLastBackup && from && from === to;
  if (storageError && !recoverOriginal) {
    editorBaseline = null;
    setMode('edit', { push: true });
    tbFlash(storageError);
    return 'blocked';
  }
  const gen = tbDeviceGeneration();
  if (!recoverOriginal && V3.isConfigDriven(gen)) {
    const plan = V3.planMigration({ packets: instances.packets, gen, db: tbDriveDb, targetClass: tbTargetClass(), ...tbMigrationFacts() });
    if (plan.needed) return tbMigrateIfNeeded({ restoring: true });
  }
  const ans = await tbAskMigration({
    title: 'Restore the saved settings?',
    text: 'This replaces the configuration on ' + (toolboxDeviceName() || 'the display') + ' with the saved one.',
    lines: recoverOriginal ? [storageError, 'After restoring, fix the storage settings in the editor.'] : [],
    okLabel: 'Restore'
  });
  if (!ans.ok) return 'declined';
  try {
    const back = recoverOriginal ? await tbWriteBytesAndVerify(parsed.bytes, false) : await tbWriteAndVerify({ expectDrive: false });
    parseRawBytes(back);
    editorMarkClean();
    renderEditor();
    tbFlash(typeof tbLeaveSetupModeWithoutKey === 'function' && await tbLeaveSetupModeWithoutKey() ? 'Settings restored and verified. The display restarts now.'
      : 'Settings restored and verified. Restart the display to apply them.', 'info');
    return 'done';
  } catch (err) {
    if (err && err.tbUnverified) { tbFlash(err.message, 'info'); return 'unverified'; }
    tbFlash('Restoring failed: ' + (err && err.message ? err.message : err));
    return 'failed';
  }
}

// ---- 2.x -> 3.x guided update ----------------------------------------------------------
/**
 * ESP32 and nRF52840 lose their stored config when 2.x is replaced by 3.x (LittleFS/InternalFS -> NVS).
 * nRF54 loses it on every install from this page: the only flow offered is the merged .hex over web
 * DAP, which mass-erases the chip (tbV3Installable), 3.x -> 3.x included.
 */
function tbUpdateLosesConfig() {
  const from = V3.firmwareGeneration(tbFirmwareVersion);
  const to = tbInstallGeneration;
  const t = tbConfigTarget();
  if (t === 'nrf54' && to === 'v3') return true;
  return from !== to && (from === 'v3' || to === 'v3') && (t === 'esp32' || t === 'nrf52840');
}
function tbRenderUpdateBackupStep() {
  const box = document.getElementById('tbUpdateBackup');
  if (!box) return;
  const show = tbMode === 'update';
  box.hidden = !show;
  if (!show) { tbGateInstallOnBackup(); return; }
  const loses = tbUpdateLosesConfig();
  const down = V3.downgradeWarning(V3.firmwareGeneration(tbFirmwareVersion), tbInstallGeneration);
  // Saving is required before every update (H1/M1): the settings-keeping ESP32 update has not run on
  // a device yet, and the other paths erase. "Install without saving" is the explicit way past it.
  document.getElementById('tbUpdateBackupText').textContent = (down ? down + ' ' : '') + (loses
    ? (tbConfigTarget() === 'nrf54'
      ? 'Installing firmware on an nRF54 from this page erases the whole chip, settings and encryption key included, also from 3.x to 3.x. Save them first; after the install, restore them on the last screen.'
      : 'Installing firmware 3.x on this board erases its settings. Save them first; after the install, restore them on the last screen (the Toolbox adds the panel drive data 3.x needs).')
    : 'The update should keep the settings, but this has not been tried on a device yet. Save them first; if they are lost, restore them on the last screen.');
  const st = document.getElementById('tbUpdateBackupStatus');
  const saved = tbBackupForConnected();
  st.textContent = saved ? 'Saved ' + saved.bytes.length + ' bytes from ' + (saved.meta.name || 'the display') + '.' : '';
  tbGateInstallOnBackup();
}
/** tbLastBackup when it was read from the display connected now (or none is connected). */
function tbBackupForConnected() {
  if (!tbLastBackup) return null;
  const name = toolboxDeviceName();
  return !name || !tbLastBackup.meta.name || tbLastBackup.meta.name === name ? tbLastBackup : null;
}
/** In the update flow the install buttons wait for a saved backup, or for "Install without saving". */
function tbGateInstallOnBackup() {
  const skip = document.getElementById('tbUpdateSkipBackup');
  const blocked = tbMode === 'update' && !tbBackupForConnected() && !(skip && skip.checked);
  ['installFirmwareBtn', 'installNrfBtn', 'installNrf54Btn'].forEach(id => {
    const b = document.getElementById(id);
    if (!b) return;
    b.disabled = blocked;
    b.title = blocked ? 'Save the settings first, or tick "Install without saving".' : '';
  });
}
/** After an update finished: the done screen offers to restore when settings were (or may be) lost. */
function tbRenderUpdateRestoreStep() {
  const btn = document.getElementById('tbDoneRestoreBtn');
  if (!btn) return;
  btn.hidden = !(tbMode === 'update' && tbLastBackup);
  const text = document.getElementById('tbDoneText');
  if (tbReconfigAfterUpdate === 'restore') {
    text.textContent = 'Firmware ' + tbInstalledLabel() + ' is installed; it started without settings. Press Continue in the installer and choose the display: the saved settings are restored.';
  } else if (tbReconfigAfterUpdate === 'setup') {
    text.textContent = 'Firmware ' + tbInstalledLabel() + ' is installed; it started without settings. Press Continue in the installer and choose the display to set it up again.';
  } else if (tbMode === 'update' && tbUpdateLosesConfig() && tbInstallGeneration === 'v3') {
    text.textContent = tbLastBackup
      ? 'Firmware 3.x is installed; it started without settings. Connect to restore the saved ones.'
      : 'Firmware 3.x is installed; it started without settings. Set it up again, or restore a saved settings file.';
  }
}
function tbInstalledLabel() { return tbInstallGeneration === 'v3' ? '3.x' : '2.x'; }

// An update that erased the settings sets the display up again at once, as a first install does,
// instead of leaving it unconfigured behind a choice of buttons. 'restore' (a backup of this display
// was saved: connect and restore it) or 'setup' (none: the setup flow with this hardware), or null.
// Decided when the install finishes, while the version read before it is still known.
let tbReconfigAfterUpdate = null;
// The display just updated: filters the Bluetooth list for the reconnect and names it in the BLE
// Tester link. Cleared when the next device starts (resetSetupFlow).
let tbUpdatedName = null;
function tbPlanReconfigAfterUpdate() {
  const backup = tbBackupForConnected();
  tbReconfigAfterUpdate = tbMode === 'update' && tbUpdateLosesConfig() ? (backup ? 'restore' : 'setup') : null;
  const installed = typeof tbInstalledName !== 'undefined' ? tbInstalledName : null;
  tbUpdatedName = (backup && backup.meta && backup.meta.name) || toolboxDeviceName() || installed || null;
  return tbReconfigAfterUpdate;
}
/**
 * Run from the installer's Continue (or close) click: a user gesture, so Web Bluetooth may open its device list.
 * Returns false when there was nothing to do. Cancelling the device list leaves the done screen
 * with its Restore button (or the setup screen), so nothing is lost.
 */
async function tbReconfigureAfterUpdate() {
  const plan = tbReconfigAfterUpdate;
  tbReconfigAfterUpdate = null;
  if (!plan) return false;
  if (plan === 'setup') {
    setMode('setup');
    showScreen('settings');
    await startSimpleAutoInstall();
    return true;
  }
  // While it runs the done screen says what is happening, without its buttons.
  const title = document.getElementById('tbDoneTitle');
  const text = document.getElementById('tbDoneText');
  const buttons = ['tbDoneTesterLink', 'tbDoneRestoreBtn', 'tbDoneAgainBtn'].map(id => document.getElementById(id)).filter(Boolean);
  const wasHidden = buttons.map(b => b.hidden);
  title.textContent = 'Restoring the settings';
  text.textContent = 'Choose ' + (tbUpdatedName || 'the display') + ' in the Bluetooth list. If the list is empty, wait a moment: it is restarting.';
  buttons.forEach(b => { b.hidden = true; });
  let r;
  try { r = await tbRestoreConfig(tbLastBackup); } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (!/no device selected|cancel/i.test(msg)) tbFlash('Restoring failed: ' + msg);
    r = 'failed';
  }
  title.textContent = 'Firmware updated';
  buttons.forEach((b, i) => { b.hidden = wasHidden[i]; });
  if (r === 'done') {
    document.getElementById('tbDoneRestoreBtn').hidden = true;
    text.textContent = 'Firmware ' + tbInstalledLabel() + ' is installed and the saved settings are restored.';
  } else {
    text.textContent = 'Firmware ' + tbInstalledLabel() + ' is installed; it started without settings. Connect to restore the saved ones.';
  }
  return true;
}

// ---- the config burned in by the USB install (ESP32) ----------------------------------------
// A release whose usb-install flow has a factory-config region (V3.factoryConfigRegion) lets the
// setup put the config into the install itself: the display boots configured, not in claim mode,
// and the Bluetooth step is skipped. Only for what an unclaimed display may store: no key, no
// Wi-Fi (it needs the key), no Find My, and drive data that was seen working on glass. Anything
// else, or a release without the region, keeps the Bluetooth setup after the install.
let tbFwFactory = null;      // the install loaded now: { kind: 'esp32', region, json, url, plain } | { kind: 'nrf52840', region } | { kind: 'nrf54', region, hexText, plain }
let tbNrfBurned = null;      // the config the nRF install clicked last carries, or null
let tbFactoryBurned = null;  // the config put into the install clicked last, or null (copied onto its dialog)
let tbFactoryBlobs = [];
/** The config to burn in now, or null (then the Bluetooth setup follows the install). */
function tbFactoryConfigBytes() {
  if (!tbFwFactory || tbMode !== 'setup' || tbSharedConfig || tbWantsKey()) return null;
  const b = simpleConfigSelections;
  if (!b.driverBoard || !b.display || !b.power) return null;
  const findMy = document.getElementById('findMyProvisionInput');
  if (findMy && findMy.value.trim()) return null;
  const avail = tbDisplayAvailability(b.display);
  if (!avail.selectable || (avail.needsDrive && !(avail.entry && avail.entry.verified === 'glass'))) return null;
  tbAssertStorageConfig();
  newSetupKey();
  mergeSimpleConfigToFull();
  // The UI switches are off, but a packet left in the editor model could still carry a secret; the
  // unclaimed display would refuse the whole record and start without settings.
  const secrets = V3.secretProblems(instances.packets);
  if (secrets.length) { addLog('Not installed with the firmware: the settings contain ' + secrets.join(', ') + '.', 'info'); return null; }
  const bytes = collectPacketBytes();
  if (!bytes || !tbCheckConfigSize(bytes.length).ok) return null;
  return Uint8Array.from(bytes);
}
/**
 * Run on the install click, before ESP Web Tools reads the manifest: points the button at a copy
 * that also writes the factory-config region, or back at the plain manifest.
 */
function tbPrepareFactoryInstall(kind) {
  tbFactoryBurned = null;
  if (kind !== 'esp32') tbNrfBurned = null;
  const f = tbFwFactory && tbFwFactory.kind === kind ? tbFwFactory : null;
  const btn = document.getElementById('firmwareInstallButton');
  // Back to the plain install first; the record is added below only when it can be.
  if (kind === 'esp32' && f) btn.setAttribute('manifest', f.plain);
  if (kind === 'nrf52840' && nrfInstaller) nrfInstaller.transformFirmware = null;
  if (kind === 'nrf54' && nrf54Installer && f) nrf54Installer.setHex(f.plain);
  if (!f) return;
  let bytes = null, record = null;
  try {
    bytes = tbFactoryConfigBytes();
    record = bytes && V3.factoryConfigRecord(bytes, f.region.size);
    if (record && kind === 'nrf54') nrf54Installer.setHex(V3.hexWithRecord(f.hexText, f.region.offset, record));
  } catch (e) {
    if (e && e.tbFriendly) tbFlash(e.message);
    else addLog('Factory config: ' + (e && e.message ? e.message : e) + '. The settings are written over Bluetooth instead.', 'warning');
    if (kind === 'nrf54' && nrf54Installer) nrf54Installer.setHex(f.plain);
    return;
  }
  if (!record) return;
  if (kind === 'esp32') {
    tbFactoryBlobs.forEach(u => URL.revokeObjectURL(u));
    const recordUrl = URL.createObjectURL(new Blob([record], { type: 'application/octet-stream' }));
    const manifest = V3.factoryInstallManifest(f.json, f.url, recordUrl, f.region);
    const manifestUrl = URL.createObjectURL(new Blob([JSON.stringify(manifest)], { type: 'application/json' }));
    tbFactoryBlobs = [recordUrl, manifestUrl];
    btn.setAttribute('manifest', manifestUrl);
    tbFactoryBurned = bytes;
  } else if (kind === 'nrf52840') {
    // The last package is the install image; the ones before it (SoftDevice erase) stay as they are.
    // tbNrfBurned only once the record is really in the image; a failure installs the plain image
    // and the settings go over Bluetooth.
    nrfInstaller.transformFirmware = (fw, i, n) => {
      if (i !== n - 1) return null;
      tbNrfBurned = null;
      if (fw.type !== 'application') return null;
      try {
        const out = V3.nrfDfuWithRecord(fw.bin, fw.dat, f.region, record);
        tbNrfBurned = bytes;
        return out;
      } catch (e) {
        addLog('Factory config: ' + (e && e.message ? e.message : e) + '. The settings are written over Bluetooth instead.', 'warning');
        return null;
      }
    };
  } else {
    tbNrfBurned = bytes;
  }
  addLog('The settings (' + bytes.length + ' bytes) are installed with the firmware.', 'info');
}

// ---- wiring ----------------------------------------------------------------------------
function tbInitV3() {
  // Capture phase: before ESP Web Tools' own click handler reads the manifest attribute.
  // Only for the ESP32 install button: the box also holds the nRF installers and the version choice.
  const installBox = document.getElementById('installButtonContainer');
  if (installBox && installBox.addEventListener) installBox.addEventListener('click', e => {
    const path = e.composedPath ? e.composedPath() : [];
    const hit = id => { const el = document.getElementById(id); return !!el && path.includes(el); };
    if (hit('firmwareInstallButton')) tbPrepareFactoryInstall('esp32');
    else if (hit('installNrfBtn')) tbPrepareFactoryInstall('nrf52840');
    else if (hit('installNrf54Btn')) tbPrepareFactoryInstall('nrf54');
  }, true);
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
  const guard = fn => async () => {
    try { await fn(); } catch (e) {
      if (/no device selected|cancel/i.test(e && e.message || '')) return;
      tbFlash((e && e.tbFriendly ? '' : 'That didn’t work: ') + (e && e.message ? e.message : e));
    }
  };
  on('tbHomeBackupBtn', guard(tbBackupConfig));
  on('tbHomeRestoreBtn', guard(() => tbRestoreConfig(null)));
  on('editorBackupBtn', guard(tbBackupConfig));
  on('editorRestoreBtn', guard(() => tbRestoreConfig(null)));
  on('tbUpdateBackupBtn', guard(async () => { await tbBackupConfig(); tbRenderUpdateBackupStep(); }));
  const skip = document.getElementById('tbUpdateSkipBackup');
  if (skip) skip.onchange = tbGateInstallOnBackup;
  on('tbDoneRestoreBtn', guard(async () => {
    const r = await tbRestoreConfig(tbLastBackup);
    if (r === 'done') document.getElementById('tbDoneRestoreBtn').hidden = true;
  }));
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tbInitV3);
else tbInitV3();
