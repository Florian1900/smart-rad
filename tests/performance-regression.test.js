import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeSamples} from '../src/analytics.js';
import {WorkoutStore} from '../src/workouts.js';
import {TelemetryStore} from '../src/store.js';
import {PinAuth, hashPin} from '../src/auth.js';
import {createAppServer} from '../src/http.js';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const point = (at, power, heartRate = 120) => ({
  at,
  power,
  heartRate,
  cadence: 90,
  speed: 25,
  temperature: 20,
});
const snap = (power, extra = {}, override = {}) => ({
  measurements: {
    ...Object.fromEntries(
      Object.entries({power, heartRate: 140, cadence: 90, speed: 25, temperature: 20, humidity: 50}).map(
        ([k, v]) => [k, {status: v === null ? 'stale' : 'valid', value: v}],
      ),
    ),
    ...override,
  },
  control: {mode: 'Manuell', lastCommand: 'Stufe II', ...extra},
});
const near = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} != ${b}`);

test('irregular timestamps weight power, pulse, cadence and speed by duration', () => {
  const pts = [point(0, 0, 100), point(1000, 100, 120), point(11000, 300, 160)];
  const a = analyzeSamples(pts, {ftp: 200, startAt: 0, endAt: 11000});
  assert.equal(a.avgPower, 186.4);
  assert.equal(a.avgHeartRate, 137.3);
  assert.equal(a.workKj, 2.1);
  near(
    a.zoneSeconds.reduce((x, y) => x + y, 0),
    11,
    0.001,
  );
  assert.equal(a.normalizedPower, null);
});
test('lap boundaries clip and interpolate neighboring samples without losing seconds', () => {
  const points = [point(0, 100), point(6000, 100), point(12000, 100)];
  const lap = analyzeSamples(points, {ftp: 200, startAt: 2000, endAt: 10000});
  assert.equal(lap.elapsedSeconds, 8);
  assert.equal(lap.validPowerSeconds, 8);
  assert.equal(lap.workKj, 0.8);
  assert.equal(lap.coveragePercent, 100);
});
test('ordered, duplicate and invalid timestamps do not double-count work', () => {
  const a = analyzeSamples([
    point(1000, 200),
    point(0, 100),
    point(1000, 300),
    point(NaN, 999),
    point(2000, 100),
  ]);
  assert.equal(a.workKj, 0.4);
  assert.equal(a.avgPower, 200);
  assert.equal(a.maxPower, 300);
});
test('missing power never removes valid pulse time or invents a multi-point average', () => {
  const a = analyzeSamples([point(0, 100), point(1000, null), point(20000, 300)]);
  assert.equal(a.avgPower, null);
  assert.equal(a.avgHeartRate, 120);
  assert.equal(a.validPowerSeconds, 0);
});
test('one hour at FTP gives NP=FTP, IF=1 and TSS=100, including valid zeros', () => {
  const a = analyzeSamples(
    Array.from({length: 3601}, (_, i) => point(i * 1000, 200)),
    {ftp: 200},
  );
  assert.equal(a.normalizedPower, 200);
  assert.equal(a.intensityFactor, 1);
  assert.equal(a.tss, 100);
  assert.equal(a.normalizedPowerWindows, 3571);
  assert.equal(a.normalizedPowerReliable, true);
  const zero = analyzeSamples(
    Array.from({length: 61}, (_, i) => point(i * 1000, 0)),
    {ftp: 200},
  );
  assert.equal(zero.normalizedPower, 0);
  assert.equal(zero.tss, 0);
});
test('NP independently matches a brute-force 30-second rolling-energy reference', () => {
  const points = Array.from({length: 181}, (_, i) => point(i * 1000, 100 + (i % 40) * 8));
  const bins = points.slice(1).map((p, i) => (p.power + points[i].power) / 2);
  const rolling = [];
  for (let i = 29; i < bins.length; i++)
    rolling.push((bins.slice(i - 29, i + 1).reduce((a, b) => a + b, 0) / 30) ** 4);
  const expected = (rolling.reduce((a, b) => a + b, 0) / rolling.length) ** 0.25;
  const a = analyzeSamples(points, {ftp: 270});
  near(a.normalizedPower, expected, 0.051);
  assert.equal(a.normalizedPowerReliable, false);
  assert.equal(a.trainingMetricsStatus, 'short-duration');
});
test('exactly 30 seconds gives one full NP window, 29 seconds gives none', () => {
  const points = Array.from({length: 31}, (_, i) => point(i * 1000, 250));
  assert.equal(analyzeSamples(points).normalizedPowerWindows, 1);
  assert.equal(analyzeSamples(points.slice(1)).normalizedPower, null);
});
test('NP windows reset across outages and never bridge short valid fragments', () => {
  const pts = Array.from({length: 121}, (_, i) => point(i * 1000, i % 25 === 0 ? null : 200));
  const a = analyzeSamples(pts, {ftp: 200});
  assert.ok(a.coveragePercent >= 80);
  assert.equal(a.normalizedPower, null);
  assert.equal(a.normalizedPowerWindows, 0);
});
test('legacy sparse data and below-80-percent coverage suppress NP/TSS', () => {
  const sparse = Array.from({length: 121}, (_, i) => point(i * 6000, 200));
  assert.equal(
    analyzeSamples(sparse, {ftp: 200, denseSampling: false}).trainingMetricsStatus,
    'sparse-sampling',
  );
  assert.equal(analyzeSamples(sparse, {ftp: 200}).normalizedPower, null);
  const dense = Array.from({length: 81}, (_, i) => point(i * 1000, 200));
  const a = analyzeSamples(dense, {ftp: 200, startAt: 0, endAt: 100100});
  assert.ok(a.coveragePercent < 80);
  assert.equal(a.tss, null);
});
test('workout transitions force exact samples, retain laps and conserve work', () => {
  let now = 0;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    const id = w.start('Intervals', snap(200)).workout.id;
    assert.equal(w.points(id).length, 1);
    assert.equal(w.current().laps.length, 1);
    now = 1000;
    w.sample(snap(200));
    now = 1500;
    assert.equal(w.lap(snap(200)).ok, true);
    now = 2000;
    w.sample(snap(200));
    now = 2500;
    w.stop(snap(200));
    assert.deepEqual(
      w.points(id).map(p => p.at),
      [0, 1000, 1500, 2500],
    );
    const a = w.analysis(id);
    assert.equal(a.stats.validPowerSeconds, 2.5);
    assert.equal(a.stats.workKj, 0.5);
    assert.equal(a.laps[0].metrics.validPowerSeconds, 1.5);
    assert.equal(a.laps[1].metrics.validPowerSeconds, 1);
    assert.equal(w.get(id).stats.avgPower, a.stats.avgPower);
    assert.equal(w.list()[0].stats.avgPower, 200);
  } finally {
    w.close();
  }
});
test('no duplicate forced samples and no sample throttle at epoch zero', () => {
  let now = 0;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    const id = w.start('Test', snap(100)).workout.id;
    w.sample(snap(100), {force: true});
    assert.equal(w.points(id).length, 1);
    now = 1000;
    w.sample(snap(100));
    assert.equal(w.points(id).length, 2);
  } finally {
    w.close();
  }
});
test('manual Power-Toggle is never persisted as a fan stage; simulation is distinct', () => {
  let now = 1000;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    const id = w.start('Fan', snap(100, {lastCommand: 'Power-Toggle'})).workout.id;
    now += 1000;
    w.sample(snap(100, {mode: 'Simulation', simulatedLevel: 'Stufe III'}));
    assert.deepEqual(
      w.points(id).map(p => p.fanLevel),
      [null, 'Stufe III'],
    );
  } finally {
    w.close();
  }
});
/** Stillstand: keine Leistung, Kadenz 0 und kein gültiger Puls (Gurt abgelegt). */
const idle = power =>
  snap(power, {}, {heartRate: {status: 'stale', value: null}, cadence: {status: 'valid', value: 0}});
test('inactivity auto-stops once; zero and missing power do not count as activity', () => {
  for (const power of [0, null]) {
    let now = 1000;
    const w = new WorkoutStore(':memory:', {clock: () => now, inactivityMs: 5000});
    try {
      const id = w.start('Idle', snap(100)).workout.id;
      now += 4000;
      w.sample(idle(power));
      assert.notEqual(w.current(), null);
      now += 2000;
      w.sample(idle(power));
      assert.equal(w.current(), null);
      assert.equal(w.get(id).ended_at, 6000);
      assert.match(w.get(id).stop_reason, /Automatisch beendet: .* ohne Aktivität/);
      const count = w.points(id).length;
      now += 1e6;
      w.sample(idle(null));
      assert.equal(w.points(id).length, count);
    } finally {
      w.close();
    }
  }
});
test('positive activity resets inactivity deadline', () => {
  let now = 1000;
  const w = new WorkoutStore(':memory:', {clock: () => now, inactivityMs: 5000});
  try {
    w.start('Ride', snap(100));
    now = 5000;
    w.sample(idle(50));
    now = 7000;
    w.sample(idle(0));
    assert.notEqual(w.current(), null);
    now = 10000;
    w.sample(idle(0));
    assert.equal(w.current(), null);
  } finally {
    w.close();
  }
});
test('Fahren nur mit Puls oder Kadenz (Trainer an Zwift vergeben) beendet die Einheit nicht', () => {
  const none = {heartRate: {status: 'stale', value: null}, cadence: {status: 'stale', value: null}};
  /** Nur ein Kanal liefert gültige Werte, Leistung fehlt. */
  const only = values => snap(null, {}, {...none, ...values});
  for (const [what, active] of [
    ['Puls', only({heartRate: {status: 'valid', value: 128}})],
    ['Kadenz', only({cadence: {status: 'valid', value: 85}})],
  ]) {
    let now = 1000;
    const w = new WorkoutStore(':memory:', {clock: () => now, inactivityMs: 30 * 60_000});
    try {
      const id = w.start('Nur Puls', active).workout.id;
      for (let i = 0; i < 45 * 60; i++) {
        now += 1000;
        w.sample(active);
      }
      assert.equal(w.activeId, id, `${what}: nach 45 min ohne Leistung läuft die Aufzeichnung weiter`);
      // Puls/Kadenz weg (Gurt abgelegt, abgestiegen): nach 30 min endet sie am letzten Lebenszeichen.
      const lastActive = now;
      for (let i = 0; i < 31 * 60 && w.activeId !== null; i++) {
        now += 1000;
        w.sample(only({}));
      }
      assert.equal(w.activeId, null, what);
      assert.equal(w.get(id).ended_at, lastActive + 30 * 60_000, what);
      assert.match(w.get(id).stop_reason, /30 Minuten ohne Aktivität/);
    } finally {
      w.close();
    }
  }
});
test('delete is atomic, refuses an active workout and removes children on legacy schemas', () => {
  let now = 1000;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    const id = w.start('Remove', snap(100)).workout.id;
    assert.equal(w.delete(id).code, 409);
    now += 2000;
    w.stop(snap(100));
    assert.equal(w.delete(id).ok, true);
    assert.equal(w.get(id), null);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM samples WHERE workout_id=?').get(id).n, 0);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM laps WHERE workout_id=?').get(id).n, 0);
    assert.equal(w.delete(id).code, 404);
    assert.equal(w.delete(NaN).code, 400);
  } finally {
    w.close();
  }
});
test('long recordings return all 20,001+ points without silently truncating exports/analysis', () => {
  const w = new WorkoutStore();
  try {
    w.db.exec(
      "INSERT INTO workouts(id,started_at,ended_at,title,sample_interval_ms) VALUES(1,0,20001000,'Long',1000)",
    );
    const insert = w.db.prepare('INSERT INTO samples(workout_id,at,power) VALUES(1,?,200)');
    w.db.exec('BEGIN');
    for (let i = 0; i <= 20001; i++) insert.run(i * 1000);
    w.db.exec('COMMIT');
    const pts = w.points(1);
    assert.equal(pts.length, 20002);
    assert.equal(pts.at(-1).at, 20001000);
    const a = w.analysis(1, pts);
    assert.equal(a.stats.coveragePercent, 100);
    assert.equal([...w.pointIterator(1)].length, 20002);
  } finally {
    w.close();
  }
});
test('completed summary cache and live incremental stats match weighted analysis', () => {
  let now = 0;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    const id = w.start('Weighted', snap(0)).workout.id;
    for (const [at, p] of [
      [1000, 100],
      [3000, 300],
      [4000, null],
      [5000, 50],
      [6000, 150],
    ]) {
      now = at;
      w.sample(snap(p));
      assert.equal(w.current().stats.avgPower, w.analysis(id).stats.avgPower);
    }
    w.stop();
    assert.equal(w.list()[0].stats.avgPower, w.analysis(id).stats.avgPower);
    assert.equal(w.get(id).stats.avgPower, w.analysis(id).stats.avgPower);
  } finally {
    w.close();
  }
});
test('rollback restores boundary samples and in-memory summary after a database error', () => {
  let now = 1000;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    const id = w.start('Transaction', snap(100)).workout.id;
    w.db.exec("CREATE TRIGGER reject_lap BEFORE INSERT ON laps BEGIN SELECT RAISE(ABORT,'fixture'); END");
    now = 3000;
    assert.throws(() => w.lap(snap(200)), /fixture/);
    assert.equal(w.points(id).length, 1);
    assert.equal(w.current().stats.samples, 1);
    w.db.exec('DROP TRIGGER reject_lap');
    assert.equal(w.lap(snap(200)).ok, true);
    assert.equal(w.points(id).length, 2);
  } finally {
    w.close();
  }
});
test('PIN verification is asynchronous, bounded, and rejects malformed hashes at startup', async () => {
  assert.throws(() => new PinAuth({pinHash: 'scrypt$broken'}), /Hash/);
  const auth = new PinAuth({pinHash: hashPin('12345678')});
  const req = {headers: {}, socket: {remoteAddress: '127.0.0.1'}};
  const login = auth.login('12345678', req);
  assert.equal(typeof login.then, 'function');
  const excess = await Promise.all([
    auth.login('11111111', req),
    auth.login('22222222', req),
    auth.login('33333333', req),
  ]);
  assert.ok(excess.some(r => r.limited));
  assert.equal((await login).ok, true);
  assert.equal(auth.pending, 0);
});
test('crash recovery closes workout AND lap at the last saved point, preserving profile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smart-rad-recovery-')),
    file = join(dir, 'db');
  let now = 1000;
  try {
    let w = new WorkoutStore(file, {clock: () => now});
    const id = w.start('Crash', snap(200)).workout.id;
    now = 2000;
    w.sample(snap(200));
    now = 2500;
    w.lap(snap(200));
    w.close();
    now = 1e8;
    w = new WorkoutStore(file, {clock: () => now});
    assert.equal(w.get(id).ended_at, 2500);
    assert.equal(w.laps(id).at(-1).ended_at, 2500);
    assert.equal(w.analysis(id).stats.elapsedSeconds, 1.5);
    assert.equal(w.get(id).ftp_at_start, 200);
    w.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
test('HTTP deletion, boundary snapshots and single points query preserve existing API shapes', async () => {
  let now = 1000;
  const store = new TelemetryStore({clock: () => now}),
    w = new WorkoutStore(':memory:', {clock: () => now});
  const auth = {check: req => req.headers.cookie === 'session=ok', login: () => ({ok: false}), prune() {}};
  const server = createAppServer(store, {auth, workouts: w, clock: () => now});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {
    Cookie: 'session=ok',
    Origin: base,
    'Content-Type': 'application/json',
    'X-Smart-Rad-Command': '1',
  };
  const post = (path, data = {}) => fetch(base + path, {method: 'POST', headers, body: JSON.stringify(data)});
  try {
    let r = await post('/api/workouts/start', {title: 'API'});
    const id = (await r.json()).workout.id;
    assert.equal(w.points(id).length, 1);
    r = await fetch(`${base}/api/workouts/${id}`, {method: 'DELETE', headers});
    assert.equal(r.status, 409);
    now = 2500;
    r = await post('/api/workouts/lap');
    assert.equal(r.status, 200);
    now = 3000;
    r = await post('/api/workouts/stop');
    assert.equal(r.status, 200);
    assert.deepEqual(
      w.points(id).map(p => p.at),
      [1000, 2500, 3000],
    );
    let calls = 0;
    const points = w.points.bind(w);
    w.points = (...args) => {
      calls++;
      return points(...args);
    };
    r = await fetch(`${base}/api/workouts/${id}`, {headers});
    const body = await r.json();
    assert.equal(calls, 1);
    assert.equal(body.points.length, 3);
    assert.equal(body.workout.laps.length, 2);
    r = await fetch(`${base}/api/workouts/${id}`, {method: 'DELETE'});
    assert.equal(r.status, 401);
    r = await fetch(`${base}/api/workouts/${id}`, {
      method: 'DELETE',
      headers: {...headers, Origin: 'https://evil.example'},
    });
    assert.equal(r.status, 403);
    r = await fetch(`${base}/api/workouts/${id}`, {method: 'DELETE', headers});
    assert.equal(r.status, 200);
    r = await fetch(`${base}/api/workouts/${id}`, {headers});
    assert.equal(r.status, 404);
  } finally {
    await new Promise(r => server.close(r));
    w.close();
  }
});
test('HTTP 1Hz recording continues with no browser and shutdown closes live SSE clients', async () => {
  const w = new WorkoutStore(),
    store = new TelemetryStore();
  const auth = {check: () => true, login: () => ({ok: false}), prune() {}};
  const server = createAppServer(store, {auth, workouts: w});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  w.start('Background', snap(100));
  const id = w.activeId;
  let reader;
  try {
    await new Promise(r => setTimeout(r, 2250));
    assert.ok(w.points(id).length >= 3);
    const response = await fetch(base + '/api/events');
    reader = response.body.getReader();
    const event = await reader.read();
    assert.match(new TextDecoder().decode(event.value), /telemetry/);
    await new Promise(r => server.close(r));
  } finally {
    await reader?.cancel();
    await new Promise(r => server.close(r));
    w.close();
  }
});

test('persisted summaries survive restart without rescanning historic samples', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smart-rad-rollup-')),
    file = join(dir, 'db');
  let now = 1000;
  try {
    let w = new WorkoutStore(file, {clock: () => now});
    const id = w.start('Persist', snap(100)).workout.id;
    now = 2000;
    w.stop(snap(300));
    w.close();
    w = new WorkoutStore(file, {clock: () => now});
    w.stmtSummaries = {
      get() {
        throw new Error('full scan');
      },
      all() {
        throw new Error('full scan');
      },
    };
    assert.equal(w.list()[0].stats.avgPower, 200);
    assert.equal(w.get(id).stats.avgPower, 200);
    w.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
test('CSV iterator freezes the upper sample ID during a live recording', () => {
  let now = 1000;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    const id = w.start('CSV', snap(100)).workout.id;
    now = 2000;
    w.sample(snap(100));
    const iterator = w.pointIterator(id);
    assert.equal(iterator.next().value.at, 1000);
    now = 3000;
    w.sample(snap(200));
    assert.deepEqual(
      [...iterator].map(p => p.at),
      [2000],
    );
  } finally {
    w.close();
  }
});
test('analysis-only API avoids transferring the full points array and CSV exports all samples', async () => {
  let now = 1000;
  const w = new WorkoutStore(':memory:', {clock: () => now}),
    store = new TelemetryStore();
  const auth = {check: () => true, login: () => ({ok: false}), prune() {}};
  const server = createAppServer(store, {auth, workouts: w, clock: () => now});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const id = w.start('Export', snap(200)).workout.id;
    now = 2000;
    w.stop(snap(200));
    let r = await fetch(`${base}/api/workouts/${id}/analysis`);
    const data = await r.json();
    assert.equal(r.status, 200);
    assert.equal(Object.hasOwn(data, 'points'), false);
    assert.equal(data.analysis.stats.workKj, 0.2);
    r = await fetch(`${base}/api/workouts/${id}/export.csv`);
    assert.equal(r.status, 200);
    const csv = await r.text();
    assert.equal(csv.trim().split('\n').length, 3);
    assert.match(csv, /Stufe II/);
  } finally {
    await new Promise(r => server.close(r));
    w.close();
  }
});
