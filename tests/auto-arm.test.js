// 3.0: Automatik ohne Freigabe (startet beim Losfahren, stoppt nach Stillstand) und Fixes aus dem Review.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TelemetryStore} from '../src/store.js';
import {FanController, loadSmart, AUTO_ARM_SECONDS, AUTO_DISARM_SECONDS} from '../src/control.js';
import {createSmartAuto, SPIKE_CAP} from '../src/demand.js';
import {suggest, MIN_RIDES} from '../src/learn.js';
import {compareRide} from '../src/replay.js';
import {WorkoutStore} from '../src/workouts.js';

const dir = mkdtempSync(join(tmpdir(), 'autoarm-'));
test.after(() => rmSync(dir, {recursive: true, force: true}));
let n = 0;
const ON = {released: true, algorithm: /** @type {'smart'} */ ('smart'), autoArm: true};

function rig({smartDefaults = ON, file = join(dir, `a${n++}.json`)} = {}) {
  let now = Date.parse('2026-12-17T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  const presses = [];
  const fan = {
    async press(name) {
      presses.push(name);
      return true;
    },
  };
  const c = new FanController({
    store,
    fan,
    clock: () => now,
    settingsFile: file,
    athlete: () => ({ftp: 250}),
    smartDefaults,
  });
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.setLink('fan', {connected: true, since: new Date(now).toISOString()});
  let packets = 0;
  const ride = async (seconds, {power = 0, temp = 24} = {}) => {
    for (let i = 0; i < seconds; i++) {
      store.ingest('sensor', 'power', {value: power}, now);
      store.ingest('sensor', 'packets', {value: packets++}, now);
      store.ingest('sensor', 'temperature', {value: temp}, now);
      store.tick(now);
      c.step(now);
      if (i % 20 === 0) await new Promise(r => setImmediate(r));
      now += 1000;
    }
    await new Promise(r => setImmediate(r));
  };
  return {c, presses, ride, file};
}
const starts = c => c.log.filter(e => e.action === 'auto_start').length;
const last = c => c.log.at(-1)?.status ?? '';

test('Losfahren startet die Automatik von selbst, Stillstand stoppt sie – Power wird nie gedrückt', async () => {
  const r = rig();
  assert.equal(r.c.view().algorithm, 'smart', 'Smart Auto ohne Schattenbetrieb frei');
  await r.ride(AUTO_ARM_SECONDS - 5, {power: 180});
  assert.equal(r.c.mode, 'Manuell', 'kurzes Treten reicht nicht');
  await r.ride(10, {power: 180});
  assert.equal(r.c.mode, 'Automatik');
  assert.equal(r.c.view().smart.autoStarted, true);
  assert.match(last(r.c), /von selbst beim Losfahren/);
  await r.ride(20 * 60, {power: 260});
  assert.ok(r.presses.length > 0, 'Stufen werden gesendet');
  assert.ok(!r.presses.includes('power'), 'nie Power');
  await r.ride(AUTO_DISARM_SECONDS - 10, {power: 0});
  assert.equal(r.c.mode, 'Automatik', 'kurze Pause hält die Automatik');
  await r.ride(20, {power: 0});
  assert.equal(r.c.mode, 'Manuell', 'nach 5 min Stillstand aus');
  assert.ok(r.c.log.some(e => e.action === 'auto_stop' && /von selbst nach 5 min Stillstand/.test(e.status)));
  assert.ok(!r.presses.includes('power'));
});

test('Anlauf mit langen Lücken zählt nicht; Nutzer-Stopp und manuelle Stufe gelten bis zum Fahrtende', async () => {
  const r = rig();
  for (let i = 0; i < 4; i++) {
    await r.ride(10, {power: 150});
    await r.ride(20, {power: 0});
  }
  assert.equal(r.c.mode, 'Manuell', 'Treten mit 20-s-Pausen ist kein Losfahren');
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 150});
  assert.equal(r.c.mode, 'Automatik');
  assert.equal((await r.c.execute('auto_stop')).code, 202);
  await r.ride(5 * 60, {power: 200});
  assert.equal(r.c.mode, 'Manuell', 'bewusst gestoppt → nicht wieder von selbst');
  await r.ride(AUTO_DISARM_SECONDS + 5, {power: 0});
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 150});
  assert.equal(r.c.mode, 'Automatik', 'neue Fahrt → wieder von selbst');
  assert.equal((await r.c.execute('manual_2')).code, 202);
  await r.ride(3 * 60, {power: 200});
  assert.equal(r.c.mode, 'Manuell', 'manuelle Stufe hat Vorrang');
  assert.equal(starts(r.c), 2);
  // Selbst gestartet, dann vom Nutzer übernommen: kein Selbst-Stopp mehr.
  await r.ride(AUTO_DISARM_SECONDS + 5, {power: 0});
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 150});
  assert.equal(r.c.view().smart.autoStarted, true);
  assert.equal((await r.c.execute('auto_start', 'FAN_ON')).code, 202);
  assert.equal(r.c.view().smart.autoStarted, false);
  await r.ride(AUTO_DISARM_SECONDS + 5, {power: 0});
  assert.equal(r.c.mode, 'Automatik', 'Freigabe des Nutzers bleibt');
});

test('Selbststart abschaltbar und gespeichert; ohne Vorgabe (Tests, alte Installationen) aus', async () => {
  const r = rig();
  assert.equal(r.c.setAutoArm('ja').code, 400);
  assert.equal(r.c.setAutoArm(false).code, 202);
  assert.equal(loadSmart(r.file, ON).autoArm, false, 'Datei schlägt die Vorgabe');
  await r.ride(2 * 60, {power: 200});
  assert.equal(r.c.mode, 'Manuell');
  const plain = rig({smartDefaults: {}});
  assert.equal(plain.c.view().smart.autoArm, false);
  await plain.ride(2 * 60, {power: 200});
  assert.equal(plain.c.mode, 'Manuell');
});

test('Regler mitten in der Fahrt ändern behält Stufe und Aufwärmen (kein Neustart des Automaten)', async () => {
  const r = rig();
  await r.ride(15 * 60, {power: 280});
  const before = r.c.view().smart;
  assert.match(before.level, /Stufe I/, JSON.stringify(before));
  assert.equal(r.c.setPersonalBias(5).code, 202);
  assert.equal(r.c.view().smart.level, before.level, 'Stufe bleibt');
  assert.notEqual(r.c.view().smart.phase, 'Aufwärmen ohne Wind');
});

test('Smart Auto: update() behält Zustand; Spitze ohne 3-min-Mittel fordert nie Stufe III', () => {
  const s = createSmartAuto({ftp: 250});
  for (let t = 0; t < 20 * 60; t++) s.step(t * 1000, {power: 300, power3m: 290, hr: null, temp: 24});
  const lv = s.state.level;
  assert.ok(lv >= 2);
  s.update({settings: {personalBias: -5}});
  assert.equal(s.state.level, lv);
  assert.equal(
    s.step(20 * 60_000 + 1000, {power: 300, power3m: 290, hr: null, temp: 24}).level >= lv - 1,
    true,
  );
  // Fahrtbeginn: 45 s Antritt, danach locker – noch kein 3-min-Mittel vorhanden.
  const fresh = createSmartAuto({ftp: 250});
  let max = 0;
  for (let t = 0; t < 4 * 60; t++)
    max = Math.max(max, fresh.step(t * 1000, {power: t < 45 ? 600 : 150, hr: null, temp: 22}).level);
  assert.ok(max < 3, `Antritt ohne 3-min-Mittel → höchstens II (war ${max}, Deckel ${SPIKE_CAP})`);
});

test('Lernen: nach einer Änderung zählen nur neue Fahrten', () => {
  const warm = 'Komfort: zu warm: 200 W (80 % FTP) · Raum 22,0 °C · Kühlbedarf 55 % · Kühlen · Stufe I';
  const at = i => Date.parse('2026-12-01T18:00:00Z') + i * 86_400_000;
  const rides = Array.from({length: MIN_RIDES + 1}, (_, i) => ({
    id: 10 - i,
    startedAt: at(10 - i),
    algorithm: 'smart',
    events: [{at: 0, detail: warm}],
  }));
  assert.equal(suggest(rides, {personalBias: 0}).length, 1, 'ohne Verlauf: Vorschlag');
  const history = [{at: new Date(at(10) + 3_600_000).toISOString(), key: 'personalBias'}];
  assert.deepEqual(suggest(rides, {personalBias: 4, history}), [], 'alte Fahrten schon verarbeitet');
});

test('Aufzeichnung: Algorithmus wird nachgetragen, wenn die Automatik nach dem Start dazukommt', () => {
  let now = Date.parse('2026-12-17T18:00:00Z');
  const w = new WorkoutStore(':memory:', {clock: () => now, mono: () => now});
  const snap = control => ({measurements: {power: {status: 'valid', value: 200}}, control});
  const id = w.start('Test', snap({mode: 'Manuell'})).workout.id;
  now += 1000;
  w.sample(snap({mode: 'Automatik', algorithm: 'smart'}));
  assert.equal(w.settingsOf(id).algorithm, 'smart');
  now += 1000;
  w.sample(snap({mode: 'Manuell'}));
  assert.equal(w.settingsOf(id).algorithm, 'smart', 'Manuell überschreibt nicht');
  w.close?.();
});

test('Wiedergabe: Smart Auto nur bei drei Stufen', () => {
  const trace = Array.from({length: 120}, (_, i) => ({
    at: i * 1000,
    power: 200,
    heartRate: 140,
    fanSent: null,
  }));
  const cmp = compareRide({
    trace,
    stored: null,
    current: {levels: ['Stufe I', 'Stufe II'], signals: ['power'], settings: {}},
    ftp: 250,
  });
  assert.deepEqual(Object.keys(cmp.replay), ['klassisch']);
});
