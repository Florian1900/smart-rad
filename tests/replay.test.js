// 3.2: Aufzeichnung (Algorithmus, Einstellungen, gesendet/simuliert, Ereignisse) und Wiedergabe ohne Funk.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TelemetryStore} from '../src/store.js';
import {FanController, buildRule, defaultSettings} from '../src/control.js';
import {WorkoutStore} from '../src/workouts.js';
import {openWorkoutDatabase} from '../src/workouts/db.js';
import {classicPolicy, runPolicy, seriesMetrics, compareRide, rollingPower, levelOf} from '../src/replay.js';
import {createAppServer} from '../src/http.js';

const T0 = Date.parse('2026-12-18T17:00:00Z');
/** Intervallfahrt: 8 min warm, 5 × (4 min hart, 3 min locker), 5 min aus. Puls folgt träge. */
function ride({ftp = 250, gapAt = null} = {}) {
  const trace = [];
  let hr = 95;
  for (let s = 0; s < 3600; s++) {
    const k = s - 480;
    const watt = s < 480 ? 140 : k < 5 * 420 ? (k % 420 < 240 ? 1.05 * ftp : 0.55 * ftp) : 0.5 * ftp;
    hr += (90 + watt * 0.3 - hr) / 40;
    const missing = gapAt !== null && s >= gapAt && s < gapAt + 40;
    trace.push({
      at: T0 + s * 1000,
      power: missing ? null : Math.round(watt + ((s * 37) % 11) - 5),
      heartRate: missing ? null : Math.round(hr),
      temperature: 21 + s / 3600,
      humidity: 50,
    });
  }
  return trace;
}

test('Wiedergabe „Klassisch“ entscheidet wie der echte FanController im Modus Simulation', () => {
  let now = T0;
  const store = new TelemetryStore({clock: () => now});
  store.setLink('sensor', {connected: true, since: null, error: null, host: 'x'});
  store.setLink('fan', {connected: true, since: null, error: null, host: 'y'});
  const controller = new FanController({store, fan: {press: async () => true}, clock: () => now});
  controller.execute('simulation_start');
  const trace = ride();
  const live = [];
  let packets = 0;
  for (const p of trace) {
    now = p.at;
    store.ingest('sensor', 'packets', {value: packets++}, now);
    store.ingest('sensor', 'power', {value: p.power}, now);
    store.ingest('sensor', 'heartRate', {value: p.heartRate}, now);
    store.ingest('sensor', 'temperature', {value: p.temperature}, now);
    store.tick(now);
    controller.step(now);
    live.push(controller.sim);
  }
  const replayed = runPolicy(trace, classicPolicy({settings: controller.settings, rule: controller.rule}));
  let same = 0;
  for (let i = 0; i < trace.length; i++) if (replayed[i].level === live[i]) same++;
  assert.ok(same / trace.length >= 0.98, `Übereinstimmung ${((100 * same) / trace.length).toFixed(1)} %`);
});

test('Kennzahlen: Wechsel, Zeit je Stufe, sofortige Rückwechsel, Reaktion auf Intervalle', () => {
  const labels = ['Stufe I', 'Stufe II', 'Stufe III'];
  const trace = ride();
  const series = runPolicy(trace, classicPolicy());
  const m = seriesMetrics(series, trace, {labels, ftp: 250});
  assert.ok(m.changes >= 5, `Wechsel ${m.changes}`);
  assert.equal(m.intervals, 5, 'fünf Intervallstarts erkannt');
  assert.ok(m.reactionSeconds !== null && m.reactionSeconds <= 120, `Reaktion ${m.reactionSeconds} s`);
  const total = Object.values(m.secondsPerLevel).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 3600) <= 5);
  // Künstliche Hektik: I → II → I innerhalb von 30 s.
  const hectic = [1, 1, 2, 2, 1, 1].map((level, i) => ({at: T0 + i * 6000, level}));
  const h = seriesMetrics(
    hectic,
    hectic.map(p => ({...p, power: 100, heartRate: null, temperature: null})),
    {labels},
  );
  assert.equal(h.changes, 2);
  assert.equal(h.quickReversals, 1);
  assert.equal(levelOf('Aus', labels), 0);
  assert.equal(levelOf('Stufe III', labels), 3);
  assert.equal(levelOf(null, labels), null);
});

test('Datenlücke: Wiedergabe hält die Stufe, statt zu springen', () => {
  const trace = ride({gapAt: 900});
  const series = runPolicy(trace, classicPolicy());
  const before = series[899].level;
  for (let s = 900; s < 905; s++) assert.equal(series[s].level, before);
});

test('rollingPower: 15-s-Mittel erst ab 60 % Abdeckung', () => {
  const t = Array.from({length: 20}, (_, i) => ({
    at: i * 1000,
    power: i < 8 ? null : 200,
    heartRate: null,
    temperature: null,
  }));
  const r = rollingPower(t, 15);
  assert.equal(r[10], null);
  assert.equal(r[19], 200);
});

test('Aufzeichnung 3.2: Algorithmus, Version, Einstellungen, gesendet/simuliert getrennt, Ereignisse', () => {
  let now = T0;
  const w = new WorkoutStore(':memory:', {clock: () => now, mono: () => now});
  const control = {
    mode: 'Simulation',
    levels: ['Stufe I', 'Stufe II', 'Stufe III'],
    signals: ['power', 'hr', 'temp'],
    settings: {riseSeconds: 20},
    recordLevel: 'Stufe II',
    sentLevel: 'Stufe I',
    simLevel: 'Stufe II',
  };
  const snap = (power = 200) => ({
    measurements: {power: {status: 'valid', value: power}, temperatureRaw: {status: 'valid', value: 25.1}},
    control,
    climate: {firmware: '3.0.0', calibration: 'vorläufig', params: {end: 1.9}},
  });
  assert.equal(w.event('luefter', 'ohne Einheit'), false, 'ohne Aufzeichnung kein Ereignis');
  const id = w.start('Test', snap()).workout.id;
  for (let i = 0; i < 5; i++) {
    now += 1000;
    w.sample(snap());
  }
  assert.equal(w.event('luefter', 'auto_start: freigegeben'), true);
  const stored = w.settingsOf(id);
  assert.equal(stored.algorithm, 'simulation', 'Simulation zählt nicht als echte Regelung');
  assert.match(stored.version, /^\d+\.\d+\.\d+/);
  assert.deepEqual(stored.settings, {riseSeconds: 20});
  assert.equal(stored.climate.params.end, 1.9);
  const trace = w.fanTrace(id);
  assert.equal(trace.at(-1).fanSent, 'Stufe I');
  assert.equal(trace.at(-1).fanSimulated, 'Stufe II');
  assert.equal(trace.at(-1).fanLevel, 'Stufe II', 'alte Spalte wie bisher');
  assert.equal(trace.at(-1).tempRaw, 25.1);
  assert.deepEqual(
    w.events(id).map(e => e.kind),
    ['luefter'],
  );
  w.stop(snap());
  assert.equal(w.delete(id).ok, true);
  assert.deepEqual(w.events(id), []);
});

test('Migration: eine Datenbank aus 2.x bekommt die neuen Spalten, alte Einheiten bleiben lesbar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'srad-mig-'));
  const file = join(dir, 'w.sqlite');
  try {
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE workouts (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, ended_at INTEGER,
      title TEXT NOT NULL DEFAULT 'Indoor Cycling', notes TEXT NOT NULL DEFAULT '', stop_reason TEXT);
      CREATE TABLE samples (id INTEGER PRIMARY KEY AUTOINCREMENT, workout_id INTEGER NOT NULL, at INTEGER NOT NULL,
      power REAL, cadence REAL, speed REAL, heart_rate REAL, temperature REAL, humidity REAL, fan_level TEXT);
      INSERT INTO workouts(started_at,ended_at,title) VALUES(${T0},${T0 + 3000},'Alt');
      INSERT INTO samples(workout_id,at,power,fan_level) VALUES(1,${T0},200,'Stufe II'),(1,${T0 + 1000},210,'Stufe II');`);
    old.close();
    const db = openWorkoutDatabase(file);
    const cols = db
      .prepare('PRAGMA table_info(samples)')
      .all()
      .map(c => c.name);
    for (const c of ['fan_sent', 'fan_simulated', 'fan_shadow', 'temp_raw', 'demand'])
      assert.ok(cols.includes(c), c);
    db.close();
    const w = new WorkoutStore(file);
    assert.equal(w.settingsOf(1), null, 'alte Einheit ohne Schnappschuss');
    assert.equal(w.fanTrace(1)[0].fanLevel, 'Stufe II');
    const cmp = compareRide({
      trace: w.fanTrace(1),
      stored: null,
      current: {
        levels: ['Stufe I', 'Stufe II', 'Stufe III'],
        signals: ['power', 'hr', 'temp'],
        settings: defaultSettings(buildRule()),
      },
      ftp: 250,
    });
    assert.equal(cmp.comparable, false);
    assert.match(cmp.note, /Eingeschränkt vergleichbar/);
    w.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Route /api/workouts/:id/fan: Ereignisse, Vergleich und Wiedergabe ohne Funk', async () => {
  let now = T0;
  const w = new WorkoutStore(':memory:', {clock: () => now, mono: () => now});
  const store = new TelemetryStore({clock: () => now});
  const presses = [];
  const controller = new FanController({store, fan: {press: async n => presses.push(n)}, clock: () => now});
  const id = w.start('Fahrt', store.snapshot(now)).workout.id;
  for (const p of ride().slice(0, 900)) {
    now = p.at;
    w.sample({
      measurements: {
        power: {status: 'valid', value: p.power},
        heartRate: {status: 'valid', value: p.heartRate},
      },
      control: null,
    });
  }
  w.event('geraet', 'Funkstation getrennt');
  const server = createAppServer(store, {
    auth: {check: () => true, login: () => ({ok: false}), prune: () => {}},
    workouts: w,
    controller,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await fetch(`${base}/api/workouts/${id}/fan`).then(x => x.json());
    assert.equal(r.workoutId, id);
    assert.equal(r.events[0].detail, 'Funkstation getrennt');
    assert.ok(r.replay.klassisch.series.length > 0);
    assert.equal(r.algorithm, 'manuell');
    assert.equal(r.comparable, true);
    assert.equal((await fetch(`${base}/api/workouts/999/fan`)).status, 404);
    assert.deepEqual(presses, [], 'Wiedergabe sendet nie');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
