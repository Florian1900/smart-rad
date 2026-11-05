// 1.3.0 features kept in 2.0: heart-rate zones, distance, TCX export, max heart rate.
import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore} from '../src/store.js';
import {analyzeSamples, hrZone} from '../src/analytics.js';
import {WorkoutStore} from '../src/workouts.js';
import {workoutTcx} from '../src/export.js';

test('heart-rate zones and virtual distance are integrated over time', () => {
  assert.deepEqual(
    [
      hrZone(110, 190),
      hrZone(114, 190),
      hrZone(140, 190),
      hrZone(160, 190),
      hrZone(175, 190),
      hrZone(150, null),
    ],
    [1, 2, 3, 4, 5, null],
  );
  const pts = [0, 1000, 2000, 3000].map((at, i) => ({
    at,
    power: 200,
    heartRate: [150, 150, 175, 175][i],
    cadence: 90,
    speed: 36,
  }));
  const a = analyzeSamples(pts, {ftp: 250, hrMax: 190, startAt: 0, endAt: 3000, maxGapSeconds: 3});
  assert.equal(a.distanceKm, 0.03); // 36 km/h for 3 s = 30 m
  assert.deepEqual(a.hrZoneSeconds, [0, 0, 1, 1, 1]); // 150 bpm = 79 % HFmax -> Z3
  assert.equal(analyzeSamples(pts, {startAt: 0, endAt: 3000}).hrZoneSeconds, null);
});

test('max heart rate is stored, validated and snapshotted per workout', () => {
  const now = 1000;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    assert.equal(w.athlete().hrMax, null);
    assert.equal(w.setAthlete({ftp: 270, weightKg: 83, hrMax: 300}).ok, false);
    assert.equal(w.setAthlete({ftp: 270, weightKg: 83, hrMax: 192}).ok, true);
    assert.equal(w.setAthlete({ftp: 275, weightKg: 83}).athlete.hrMax, 192, 'omitted hrMax keeps the value');
    const id = w.start('HF', null).workout.id;
    assert.equal(w.get(id).hr_max_at_start, 192);
  } finally {
    w.close();
  }
});

test('TCX export contains laps, watts, heart rate and cumulative distance', () => {
  const workout = {
    id: 7,
    title: 'Zwift <Rennen>',
    notes: '',
    started_at: 0,
    ended_at: 4000,
    sample_interval_ms: 1000,
    laps: [
      {number: 1, started_at: 0, ended_at: 2000},
      {number: 2, started_at: 2000, ended_at: 4000},
    ],
  };
  const points = [0, 1000, 2000, 3000, 4000].map(at => ({
    at,
    power: 250,
    heartRate: 150,
    cadence: 92,
    speed: 36,
  }));
  const analysis = {
    laps: [
      {number: 1, metrics: {avgPower: 250, avgHeartRate: 150, workKj: 0.5, avgCadence: 92}},
      {number: 2, metrics: {avgPower: 250}},
    ],
  };
  const xml = [...workoutTcx(workout, points, analysis)].join('');
  assert.match(xml, /^<\?xml version="1.0"/);
  assert.equal((xml.match(/<Lap /g) ?? []).length, 2);
  assert.equal((xml.match(/<Trackpoint>/g) ?? []).length, 5);
  assert.match(xml, /<ns3:Watts>250<\/ns3:Watts>/);
  assert.match(xml, /<HeartRateBpm><Value>150<\/Value><\/HeartRateBpm>/);
  assert.match(xml, /<DistanceMeters>40\.0<\/DistanceMeters><HeartRateBpm>/, '4 s at 10 m/s');
  assert.match(xml, /Zwift &lt;Rennen&gt;/);
  assert.match(xml, /<\/TrainingCenterDatabase>\n$/);
});

test('TCX download and cockpit font are served behind the PIN', async () => {
  const {createAppServer} = await import('../src/http.js');
  let now = 1000;
  const w = new WorkoutStore(':memory:', {clock: () => now}),
    store = new TelemetryStore({clock: () => now});
  const snap = p => ({
    measurements: {
      power: {status: 'valid', value: p},
      heartRate: {status: 'valid', value: 140},
      cadence: {status: 'valid', value: 90},
      speed: {status: 'valid', value: 30},
    },
    control: {},
  });
  const id = w.start('TCX-Test', snap(200)).workout.id;
  now = 2000;
  w.sample(snap(210));
  now = 3000;
  w.stop(snap(220));
  let authed = true;
  const auth = {check: () => authed, login: () => ({ok: false}), prune() {}};
  const server = createAppServer(store, {auth, workouts: w, clock: () => now});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let r = await fetch(`${base}/api/workouts/${id}/export.tcx`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /tcx\+xml/);
    assert.match(r.headers.get('content-disposition'), /smart-rad-1970-01-01-1\.tcx/);
    const xml = await r.text();
    assert.equal((xml.match(/<Trackpoint>/g) ?? []).length, 3);
    r = await fetch(`${base}/api/workouts/999/export.tcx`);
    assert.equal(r.status, 404);
    r = await fetch(`${base}/fonts/barlow-semi-condensed-600.woff2`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'font/woff2');
    assert.ok((await r.arrayBuffer()).byteLength > 10000);
    r = await fetch(`${base}/fonts/../server.js`);
    assert.equal(r.status, 404);
    authed = false;
    r = await fetch(`${base}/api/workouts/${id}/export.tcx`);
    assert.equal(r.status, 401);
  } finally {
    await new Promise(r => server.close(r));
    w.close();
  }
});

test('TCX nennt die laufende SMART-RAD-Version als Ersteller', async () => {
  const {workoutTcx} = await import('../src/export.js');
  const {VERSION} = await import('../src/version.js');
  const [major, minor] = VERSION.split('.');
  const xml = [
    ...workoutTcx({started_at: 0, ended_at: 1000, title: 'T', notes: '', laps: []}, [], null),
  ].join('');
  assert.match(xml, new RegExp(`<VersionMajor>${major}</VersionMajor><VersionMinor>${minor}</VersionMinor>`));
});
