// 3.1: Kalibrierungsassistent – Fit, Qualitätsbewertung, Übernahme mit Rücklesen, Rückgängig.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fitSelfHeat, rawAt, snap, LIMITS, Calibration, RECORD_EVERY_MS} from '../src/calibration.js';
import {openWorkoutDatabase} from '../src/workouts/db.js';
import {TelemetryStore} from '../src/store.js';

const T0 = Date.parse('2026-12-18T08:00:00Z');
const MIN = 60_000;

/** Messreihe einer kalten Box: roh = Raum + Δ∞(1−e^(−t/τ)) + Offset (+ kleines Rauschen). */
function series({end = 2.8, tau = 45, offset = 0.1, hours = 3, room = () => 22.7, noise = 0.02} = {}) {
  const points = [];
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2 * noise;
  for (let t = 0; t <= hours * 60; t += 1 / 6) {
    const at = T0 + Math.round(t * MIN);
    points.push({at, raw: room(t) + end * (1 - Math.exp(-t / tau)) + offset + rnd(), uptime: t * 60});
  }
  return points;
}
const refsAt = (/** @type {number[]} */ mins, room = (/** @type {number} */ _t) => 22.7) =>
  mins.map(m => ({at: T0 + m * MIN, value: Math.round(room(m) * 10) / 10}));

test('Fit findet Δ∞, τ und Offset einer kalten Box wieder', () => {
  const fit = fitSelfHeat({startAt: T0, points: series(), refs: refsAt([1, 30, 60, 120, 180])});
  assert.equal(fit.ok, true);
  assert.ok(Math.abs(/** @type {number} */ (fit.end) - 2.8) <= 0.15, `Δ∞ ${fit.end}`);
  assert.ok(Math.abs(/** @type {number} */ (fit.tau) - 45) <= 8, `τ ${fit.tau}`);
  assert.ok(Math.abs(/** @type {number} */ (fit.offset) - 0.1) <= 0.1, `Offset ${fit.offset}`);
  assert.equal(fit.offsetFitted, true);
  assert.equal(fit.quality?.grade, 'gut', JSON.stringify(fit.quality));
});

test('Raum, der sich zwischen den Referenzen ändert, verfälscht den Fit nicht', () => {
  const room = (/** @type {number} */ t) => 21.5 + t / 180; // +1 K in 3 h
  const fit = fitSelfHeat({
    startAt: T0,
    points: series({room, offset: 0}),
    refs: refsAt([0, 30, 60, 90, 120, 150, 180], room),
  });
  assert.ok(Math.abs(/** @type {number} */ (fit.end) - 2.8) <= 0.2, `Δ∞ ${fit.end}`);
});

test('Qualität: zu kurz, zu wenige Referenzen, warme Box', () => {
  const short = fitSelfHeat({startAt: T0, points: series({hours: 0.75}), refs: refsAt([0, 40])});
  assert.equal(short.ok, true);
  assert.notEqual(short.quality?.grade, 'gut');
  assert.ok(short.quality?.items.some(i => /Endwert/.test(i.text) && i.level !== 'gut'));
  assert.ok(short.quality?.items.some(i => /Nur 2 Thermometerwerte/.test(i.text)));
  // Box war schon warm: Δ startet bei 2 K und läuft auf 2,8 K zu.
  const warm = series().map(p => {
    const t = (p.at - T0) / MIN;
    return {...p, raw: 22.7 + 0.1 + 2.8 + (2 - 2.8) * Math.exp(-t / 45)};
  });
  const w = fitSelfHeat({startAt: T0, points: warm, refs: refsAt([1, 60, 120, 180])});
  assert.ok(
    w.quality?.items.some(i => /schon warm|Start kalt/.test(i.text)),
    JSON.stringify(w.quality),
  );
});

test('ohne zwei Referenzen keine Auswertung', () => {
  const fit = fitSelfHeat({startAt: T0, points: series(), refs: refsAt([60])});
  assert.equal(fit.ok, false);
  assert.match(String(fit.error), /zwei Thermometerwerte/);
});

test('Vergleich mit der bisherigen Kalibrierung', () => {
  const fit = fitSelfHeat({
    startAt: T0,
    points: series(),
    refs: refsAt([1, 60, 120, 180]),
    previous: {end: 4.3},
  });
  assert.ok(fit.quality?.items.some(i => /Weicht von der bisherigen/.test(i.text)));
});

test('rawAt interpoliert und lehnt weit entfernte Punkte ab; snap hält die Firmware-Grenzen', () => {
  const pts = [
    {at: 0, raw: 20},
    {at: 10_000, raw: 21},
  ];
  assert.equal(rawAt(pts, 5000), 20.5);
  assert.equal(rawAt(pts, 10_000 + 60_000), 21);
  assert.equal(rawAt(pts, 10_000 + 200_000), null);
  assert.equal(snap(2.83, LIMITS.end), 2.85);
  assert.equal(snap(12, LIMITS.end), 10);
  assert.equal(snap(-0.012, LIMITS.offset), 0);
});

/** Konsole mit In-Memory-Datenbank und einer Sensorstation, die geschriebene Werte zurückmeldet. */
function rig({echo = true} = {}) {
  let now = T0;
  const store = new TelemetryStore({clock: () => now});
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString(), error: null, host: 'x'});
  const put = (key, value, state) => store.ingest('sensor', key, {value, state: state ?? String(value)}, now);
  put('firmware', null, '3.0.0');
  put('heatEnd', 4.3);
  put('heatTau', 60);
  put('tempOffset', 0);
  const byName = Object.fromEntries(Object.entries(store.entityMaps.sensor).map(([k, v]) => [v.name, k]));
  const writes = [];
  const sensor = {
    async setNumber(name, value) {
      writes.push([name, value]);
      if (echo) put(byName[name], value);
      return true;
    },
    async setSwitch(name, on) {
      writes.push([name, on]);
      if (echo) put(byName[name], on, on ? 'ON' : 'OFF');
      return true;
    },
  };
  const db = openWorkoutDatabase(':memory:');
  const cal = new Calibration({db, store, sensor, clock: () => now, sleep: async () => {}});
  return {store, put, cal, writes, advance: ms => (now += ms), at: () => now};
}

test('Sitzung: alle 10 s ein Punkt, Referenzen, Auswertung, Übernahme mit Rücklesen, Rückgängig', async () => {
  const {put, cal, writes, advance} = rig();
  assert.equal(cal.start().ok, true);
  assert.equal(cal.start().ok, false, 'nur eine Sitzung gleichzeitig');
  for (let t = 0; t <= 180 * 60_000; t += 1000) {
    const m = t / MIN;
    put('temperatureRaw', 22.7 + 2.8 * (1 - Math.exp(-m / 45)));
    if ([1, 30, 60, 120, 180].some(x => Math.abs(m - x) < 1e-9))
      assert.equal(cal.addReference(22.7).ok, true);
    cal.tick(T0 + t);
    advance(1000);
  }
  const s = /** @type {any} */ (cal.active());
  assert.ok(cal.points(s.id).length >= (180 * 60_000) / RECORD_EVERY_MS - 5);
  const view = cal.view();
  assert.equal(view.running, true);
  assert.equal(view.preview?.ok, true, 'Vorschau schon während der Messung');
  const stopped = /** @type {any} */ (cal.stop());
  assert.equal(stopped.session.status, 'evaluated');
  // Vorher schon als kalibriert bestätigt: Rückgängig muss das wiederherstellen.
  put('calibrationConfirmed', true, 'ON');
  const r = await cal.apply(stopped.session.id);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.previous, {end: 4.3, tau: 60, offset: 0, confirmed: true});
  assert.ok(writes.some(([n]) => n === 'Eigenwärme Endwert'));
  assert.deepEqual(writes.at(-1), ['Kalibrierung bestätigt', true]);
  assert.ok(Math.abs(/** @type {number} */ (cal.current().end) - 2.8) <= 0.15);
  const u = await cal.undo();
  assert.equal(u.ok, true);
  assert.deepEqual(cal.current(), {end: 4.3, tau: 60, offset: 0, confirmed: true});
  assert.deepEqual(writes.at(-1), ['Kalibrierung bestätigt', true], 'Bestätigung wie vorher');
  assert.equal((await cal.undo()).ok, false, 'nur einmal');
});

test('Takt und Höchstdauer laufen monoton – Uhrzeitsprünge stören die Sitzung nicht', () => {
  const {store, put} = rig();
  let wall = T0,
    mono = 0;
  const cal = new Calibration({
    db: openWorkoutDatabase(':memory:'),
    store,
    clock: () => wall,
    mono: () => mono,
  });
  put('temperatureRaw', 23);
  assert.equal(cal.start().ok, true);
  const id = /** @type {any} */ (cal.active()).id;
  const step = (/** @type {number} */ s) => {
    for (let i = 0; i < s; i++) {
      mono += 1000;
      wall += 1000;
      cal.tick(wall);
    }
  };
  step(30);
  const n = cal.points(id).length;
  wall -= 3600_000; // Uhr springt eine Stunde zurück
  step(30);
  assert.equal(cal.points(id).length, n + 3, 'alle 10 s weiter ein Punkt');
  wall += 11 * 3600_000; // und elf Stunden vor
  step(5);
  assert.ok(cal.active(), 'kein vorzeitiges Ende');
  mono += 10 * 3600_000;
  step(1);
  assert.equal(cal.active(), null, 'nach 10 h echter Laufzeit beendet');
});

test('Übernahme ohne Rückmeldung der Sensorstation gilt nicht als erfolgreich', async () => {
  const {put, cal, advance} = rig({echo: false});
  cal.start();
  for (let t = 0; t <= 180 * 60_000; t += RECORD_EVERY_MS) {
    put('temperatureRaw', 22.7 + 2.8 * (1 - Math.exp(-t / MIN / 45)));
    if (t % (45 * MIN) === 0) cal.addReference(22.7);
    cal.tick(T0 + t);
    advance(RECORD_EVERY_MS);
  }
  const s = /** @type {any} */ (cal.stop()).session;
  const r = await cal.apply(s.id);
  assert.equal(r.ok, false);
  assert.match(String(r.error), /nicht zurück/);
  // Gesendet, aber nicht bestätigt: alter Stand ist gesichert, Rückgängig bleibt möglich.
  assert.equal(/** @type {any} */ (cal.get(s.id)).status, 'writing');
  assert.equal(/** @type {any} */ (cal.lastApplied())?.id, s.id);
  assert.deepEqual(/** @type {any} */ (cal.lastApplied())?.previous, {
    end: 4.3,
    tau: 60,
    offset: 0,
    confirmed: null,
  });
});

test('Start braucht Firmware 3.0 und eine erreichbare Sensorstation; Lücken statt falscher Werte', () => {
  const store = new TelemetryStore({clock: () => T0});
  const cal = new Calibration({db: openWorkoutDatabase(':memory:'), store, clock: () => T0});
  assert.match(String(/** @type {any} */ (cal.start()).error), /nicht erreichbar/);
  store.setLink('sensor', {connected: true, since: null, error: null, host: 'x'});
  assert.match(String(/** @type {any} */ (cal.start()).error), /Firmware 3.0/);
  const {cal: c2, put} = rig();
  c2.start();
  put('temperatureRaw', null, 'NA');
  c2.record(T0 + 20_000);
  assert.equal(c2.points(/** @type {any} */ (c2.active()).id).length, 0);
  assert.equal(c2.addReference(99).ok, false);
});

test(
  'Ende zu Ende: Klima, Schnellabgleich und Kalibrierung über HTTP gegen eine 3.0-Sensorstation',
  {timeout: 30000},
  async () => {
    const {startRig, until} = await import('./helpers/harness.mjs');
    const rig = await startRig({firmware3: true});
    try {
      await rig.start();
      await rig.login();
      const c = await until(
        () =>
          rig
            .get('/api/climate')
            .then(x => (x.climate?.firmware === '3.0.0' && x.climate.params.end === 4.3 ? x : null)),
        8000,
        'Klima mit Firmware 3.0',
      );
      assert.equal(c.climate.raw.value, 23.5);
      assert.equal(c.climate.selfHeat.value, 2.5);
      assert.equal(c.calibration.session, null);
      let r = await rig.post('/api/climate/reference', {value: 22.74});
      assert.equal(r.status, 202);
      assert.deepEqual(rig.sensor.writes.at(-1), ['Referenztemperatur', 22.7]);
      assert.equal((await rig.post('/api/climate/reference', {value: 'warm'})).status, 400);
      r = await rig.post('/api/calibration/start', {});
      assert.equal(r.status, 201);
      assert.equal((await rig.post('/api/calibration/start', {})).status, 409);
      assert.equal((await rig.post('/api/calibration/reference', {value: 22.7})).status, 201);
      const v = await rig.get('/api/climate');
      assert.equal(v.calibration.running, true);
      assert.equal(v.calibration.refs.length, 1);
      assert.equal((await rig.post('/api/calibration/apply', {id: v.calibration.session.id})).status, 409);
      assert.equal((await rig.post('/api/calibration/cancel', {})).status, 200);
      assert.equal((await rig.post('/api/calibration/undo', {})).status, 409);
    } catch (e) {
      console.error('SERVER LOG:\n' + rig.log);
      throw e;
    } finally {
      await rig.stop();
    }
  },
);
