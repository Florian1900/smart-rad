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
  const make = () =>
    new FanController({
      store,
      fan,
      clock: () => now,
      settingsFile: file,
      athlete: () => ({ftp: 250}),
      smartDefaults,
      powerSettleMs: 0,
    });
  let c = make();
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.setLink('fan', {connected: true, since: new Date(now).toISOString()});
  let packets = 0;
  /** power: null = kein Trainer (keine Leistungswerte); hr: Puls vom Gurt */
  const ride = async (seconds, {power = /** @type {number | null} */ (0), hr = null, temp = 24} = {}) => {
    for (let i = 0; i < seconds; i++) {
      if (power !== null) {
        store.ingest('sensor', 'power', {value: power}, now);
        store.ingest('sensor', 'packets', {value: packets++}, now);
      }
      if (hr !== null) store.ingest('sensor', 'heartRate', {value: hr}, now);
      store.ingest('sensor', 'temperature', {value: temp}, now);
      store.tick(now);
      c.step(now);
      if (i % 20 === 0) await new Promise(r => setImmediate(r));
      now += 1000;
    }
    await c.idle();
    await new Promise(r => setImmediate(r));
  };
  return {
    get c() {
      return c;
    },
    presses,
    ride,
    file,
    /** Neustart des Backends: neue Steuerung, gleiche Datei. */
    restart() {
      c = make();
      return c;
    },
  };
}
const POWER = 'Power umschalten';
const starts = c => c.log.filter(e => e.action === 'auto_start').length;
const last = c => c.log.at(-1)?.status ?? '';

test('Losfahren startet die Automatik von selbst, Stillstand stoppt sie – bei unbekanntem Lüfter nie Power', async () => {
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
  assert.ok(
    r.presses.every(p => p.startsWith('Stufe ')),
    'echte Tastennamen, nur Stufen',
  );
  assert.ok(!r.presses.includes(POWER), 'Lüfterzustand unbekannt → nie Power');
  await r.ride(AUTO_DISARM_SECONDS - 10, {power: 0});
  assert.equal(r.c.mode, 'Automatik', 'kurze Pause hält die Automatik');
  await r.ride(20, {power: 0});
  assert.equal(r.c.mode, 'Manuell', 'nach 5 min Stillstand aus');
  assert.ok(r.c.log.some(e => e.action === 'auto_stop' && /von selbst nach 5 min Stillstand/.test(e.status)));
  assert.ok(!r.presses.includes(POWER), 'auch am Fahrtende nicht');
});

test('Nutzer-Stopp übersteht einen Neustart: kein Selbststart in derselben Fahrt, die nächste startet wieder', async () => {
  const r = rig();
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 180});
  assert.equal(r.c.mode, 'Automatik');
  assert.equal((await r.c.execute('auto_stop')).code, 202);
  assert.ok(loadSmart(r.file).suppress, 'Sperre gespeichert');
  await r.ride(2 * 60, {power: 200});
  const c2 = r.restart(); // z. B. Update oder Absturz mitten in der Fahrt
  assert.equal(c2.view().smart.autoSuppressed, true, 'Sperre gilt nach dem Neustart');
  await r.ride(3 * 60, {power: 200});
  assert.equal(c2.mode, 'Manuell', 'dieselbe Fahrt: kein Selbststart');
  // Längere Fahrt nach dem Neustart: die Sperre wird fortgeschrieben, ein zweiter Neustart hält sie.
  const c3 = r.restart();
  assert.equal(c3.view().smart.autoSuppressed, true);
  await r.ride(AUTO_ARM_SECONDS + 5, {power: 200});
  assert.equal(c3.mode, 'Manuell');
  await r.ride(AUTO_DISARM_SECONDS + 5, {power: 0});
  assert.equal(c3.view().smart.autoSuppressed, false, 'Fahrt vorbei → Sperre weg');
  assert.equal(loadSmart(r.file).suppress, null);
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 180});
  assert.equal(c3.mode, 'Automatik', 'nächste Fahrt: wieder von selbst');
  // Neustart lange nach einem Stopp (Gerät war aus): die alte Sperre verfällt.
  await c3.execute('auto_stop');
  await r.ride(AUTO_DISARM_SECONDS + 5, {power: null});
  assert.equal(r.restart().view().smart.autoSuppressed, false);
});

test('Manuelle Taste nach dem Fahrtende sperrt die nächste Fahrt nicht (nur 5 min ohne Treten)', async () => {
  const r = rig();
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 180});
  await r.ride(AUTO_DISARM_SECONDS + 5, {power: 0});
  assert.equal(r.c.mode, 'Manuell', 'Selbst-Stopp');
  assert.equal((await r.c.execute('manual_1')).code, 202, 'nach der Fahrt noch kurz Wind');
  assert.equal(r.c.view().smart.autoSuppressed, true);
  await r.ride(AUTO_DISARM_SECONDS + 5, {power: 0});
  assert.equal(r.c.view().smart.autoSuppressed, false, 'Sperre läuft ohne Fahrt ab');
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 180});
  assert.equal(r.c.mode, 'Automatik', 'nächste Fahrt startet von selbst');
});

test('Ohne Trainer zählt ein gültiger Puls als Treten (Selbststart und Fahrtende)', async () => {
  const r = rig();
  await r.ride(AUTO_ARM_SECONDS + 2, {power: null, hr: 135});
  assert.equal(r.c.mode, 'Automatik', 'nur Pulsgurt → Selbststart');
  await r.ride(AUTO_DISARM_SECONDS + 15, {power: null, hr: null});
  assert.equal(r.c.mode, 'Manuell', 'kein Puls mehr → Fahrt vorbei');
  // Mit Trainer entscheidet die Leistung: stehen mit Puls ist kein Treten.
  await r.ride(AUTO_ARM_SECONDS + 5, {power: 0, hr: 120});
  assert.equal(r.c.mode, 'Manuell');
});

test('Anlauf mit langen Lücken zählt nicht; Nutzer-Stopp gilt bis zum Fahrtende, eine Stufe von Hand stoppt Smart Auto nicht', async () => {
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
  assert.equal(r.c.mode, 'Automatik', 'Stufe von Hand gilt 10 min, die Automatik läuft weiter (4.5)');
  assert.match(r.c.view().smart.level, /Stufe II$/);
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
