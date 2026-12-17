// 4.0: schlanker Live-Strom (state/live) und /api/app.
import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore} from '../src/store.js';
import {createAppServer} from '../src/http.js';
import {WorkoutStore} from '../src/workouts.js';
import {liveOf, fingerprint, createStreamer, LIVE_MS, STATE_MS, STATE_MIN_MS} from '../src/live-stream.js';

const T0 = Date.parse('2026-12-17T18:00:00Z');
const snap = (over = {}) => ({
  version: '4.0.0',
  timestamp: new Date(T0).toISOString(),
  links: {sensor: {connected: true, lastEventAgeSeconds: 1}, fan: {connected: true, lastEventAgeSeconds: 2}},
  devices: {kickr: {fresh: true, ageSeconds: 1}, sensorstation: {online: true, uptime: 100}},
  measurements: {
    power: {
      value: 200,
      unit: 'W',
      status: 'valid',
      source: 'ble',
      updatedAt: 'x',
      ageSeconds: 0,
      entityId: 'e',
    },
  },
  climate: {calibration: 'vorläufig', temperature: 24.4},
  control: {
    mode: 'Automatik',
    algorithm: 'smart',
    recordLevel: 'Stufe I',
    settings: {watt2: 185},
    levels: ['Stufe I', 'Stufe II', 'Stufe III'],
    smart: {level: 'Stufe I', demand: 40, released: true, autoArm: true, profile: 'smart', settings: {a: 1}},
  },
  ...over,
});

test('live: nur Wert, Status, Alter und laufende Lüfterfelder', () => {
  const l = liveOf(snap());
  assert.deepEqual(l.measurements.power, {value: 200, status: 'valid', ageSeconds: 0});
  assert.equal(l.control.recordLevel, 'Stufe I');
  assert.equal(l.control.settings, undefined, 'Einstellungen nur im vollen Bild');
  assert.deepEqual(l.control.smart, {level: 'Stufe I', demand: 40});
  assert.ok(JSON.stringify(l).length < JSON.stringify(snap()).length / 2);
});

test('Fingerabdruck: Alter und Laufzeiten zählen nicht, Verbindung und Modus schon', () => {
  const base = fingerprint(snap());
  const aged = snap();
  aged.links.sensor.lastEventAgeSeconds = 9;
  aged.devices.sensorstation.uptime = 999;
  aged.climate.temperature = 25;
  aged.measurements.power.value = 300;
  assert.equal(fingerprint(aged), base);
  const off = snap();
  off.links.sensor.connected = false;
  assert.notEqual(fingerprint(off), base);
  const manual = snap();
  manual.control.mode = 'Manuell';
  assert.notEqual(fingerprint(manual), base);
  const noArm = snap();
  noArm.control.smart.autoArm = false;
  assert.notEqual(fingerprint(noArm), base);
});

test('Streamer: zuerst state, dann höchstens 1×/s live, state bei Änderung (gedrosselt) und alle 15 s', () => {
  const s = createStreamer();
  assert.deepEqual(
    s.next(snap(), 0).map(([n]) => n),
    ['state'],
  );
  assert.deepEqual(s.next(snap(), 200), [], 'zu früh für live');
  assert.deepEqual(
    s.next(snap(), LIVE_MS).map(([n]) => n),
    ['live'],
  );
  const off = snap();
  off.links.sensor.connected = false;
  assert.deepEqual(
    s.next(off, LIVE_MS + 500).map(([n]) => n),
    [],
    'Änderung, aber noch gedrosselt',
  );
  assert.deepEqual(
    s.next(off, STATE_MIN_MS).map(([n]) => n),
    ['state'],
  );
  let names = [];
  for (let t = STATE_MIN_MS + 1000; t < STATE_MIN_MS + STATE_MS + 1; t += 1000)
    names = names.concat(s.next(off, t).map(([n]) => n));
  assert.equal(names.filter(n => n === 'state').length, 1, 'ohne Änderung alle 15 s');
  assert.ok(names.filter(n => n === 'live').length >= 13);
});

async function server(opts = {}) {
  const store = new TelemetryStore();
  const auth = {check: () => true, login: () => ({ok: false}), prune() {}};
  const srv = createAppServer(store, {auth, ...opts});
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return {base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(r => srv.close(r))};
}

test('/api/app bündelt Athlet, Einheiten und Version', async () => {
  const w = new WorkoutStore();
  const s = await server({workouts: w});
  try {
    const r = await fetch(s.base + '/api/app');
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.match(body.version, /^\d+\.\d+\.\d+/);
    assert.ok(body.athlete && 'ftp' in body.athlete);
    assert.deepEqual(Object.keys(body.workouts).sort(), ['active', 'items', 'recording']);
    assert.equal(body.smart, null, 'ohne Lüftersteuerung');
    assert.equal(body.fan, false);
  } finally {
    await s.close();
    w.close();
  }
});

test('/api/events?v=2 sendet state und danach live; ohne v=2 wie bisher telemetry', async () => {
  const s = await server();
  const ac = new AbortController();
  try {
    const res = await fetch(s.base + '/api/events?v=2', {signal: ac.signal});
    const reader = res.body.getReader();
    let text = '';
    const until = Date.now() + 4000;
    while (!/event: live/.test(text) && Date.now() < until)
      text += new TextDecoder().decode((await reader.read()).value);
    assert.match(text, /event: state/);
    assert.match(text, /event: live/);
    assert.doesNotMatch(text, /event: telemetry/);
    await reader.cancel();
    const old = await fetch(s.base + '/api/events', {signal: ac.signal});
    const r2 = old.body.getReader();
    assert.match(new TextDecoder().decode((await r2.read()).value), /retry|telemetry/);
    await r2.cancel();
  } finally {
    ac.abort();
    await s.close();
  }
});
