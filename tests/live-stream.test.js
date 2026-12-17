// 4.0: schlanker Live-Strom (state/live) und /api/app.
import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore} from '../src/store.js';
import {createAppServer} from '../src/http.js';
import {WorkoutStore} from '../src/workouts.js';
import {
  liveOf,
  fingerprint,
  discrete,
  createStreamer,
  LIVE_MS,
  STATE_MS,
  STATE_MIN_MS,
} from '../src/live-stream.js';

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

test('Streamer: ein Takt, der ein paar ms zu früh kommt, lässt kein live ausfallen', () => {
  const s = createStreamer();
  s.next(snap(), 0);
  // Schleife schwankt: 1000, 1950, 2990 … – jedes Mal ein live
  const names = [1000, 1950, 2990, 3960].flatMap(t => s.next(snap(), t).map(([n]) => n));
  assert.deepEqual(names, ['live', 'live', 'live', 'live']);
  assert.deepEqual(s.next(snap(), 4400), [], 'deutlich zu früh bleibt still');
});

/** Bild wie aus dem Simulator: Zeitstempel und Texte mit Zahlen ändern sich jede Sekunde. */
function realistic(sec) {
  const at = new Date(T0 + sec * 1000).toISOString();
  const m = (value, unit, source = 'esp') => ({
    value,
    unit,
    status: 'valid',
    source,
    updatedAt: at,
    ageSeconds: 0.2984904170000227 + (sec % 3) / 10,
    entityId: `sensor/${unit}`,
  });
  return snap({
    timestamp: at,
    links: {
      sensor: {
        label: 'Sensorstation',
        connected: true,
        since: new Date(T0).toISOString(),
        lastEventAt: at,
        lastStateAt: at,
        error: null,
      },
      fan: {
        label: 'Funkstation',
        connected: true,
        since: new Date(T0).toISOString(),
        lastEventAt: at,
        error: null,
      },
    },
    readiness: {
      heartRate: {ok: true, reason: `Puls ${120 + sec} bpm`},
      room: {ok: true, reason: `Raum ${(21 + sec / 100).toFixed(2)} °C`},
    },
    climate: {calibration: 'vorläufig', room: m(21 + sec / 100, '°C'), selfHeat: m(0.79, 'K')},
    measurements: {
      power: m(160 + sec, 'W', 'ble'),
      cadence: m(90, 'rpm', 'ble'),
      speed: m(26.8, 'km/h', 'ble'),
      heartRate: m(120 + sec, 'bpm'),
      temperature: m(21.42, '°C'),
      humidity: m(48, '%'),
      temperatureRaw: m(22.21, '°C'),
      humidityRaw: m(42, '%'),
      selfHeat: m(0.79, 'K'),
      sensorWifi: m(-63, 'dBm'),
      fanWifi: m(-60, 'dBm'),
      avg3: m(161, 'W', 'derived'),
      avg15: m(158, 'W', 'derived'),
      avg30: m(157, 'W', 'derived'),
      rulePower: m(158, 'W', 'derived'),
    },
  });
}

test('FEHLER: Zeitstempel und Zahlen in Texten lösen kein volles Bild aus', () => {
  assert.equal(discrete('Puls 146 bpm'), 'Puls # bpm');
  assert.equal(discrete('2026-12-17T16:17:20.002Z'), '#-#-#T#:#:#Z');
  assert.equal(fingerprint(realistic(1)), fingerprint(realistic(7)));
  const s = createStreamer();
  const names = [];
  for (let sec = 0; sec < 14; sec++) names.push(...s.next(realistic(sec), sec * 1000).map(([n]) => n));
  assert.deepEqual(
    names.filter(n => n === 'state'),
    ['state'],
    'nur das erste Bild ist voll',
  );
  assert.equal(names.filter(n => n === 'live').length, 13);
  // Bedeutung zählt weiter: anderer Text (nicht nur andere Zahl) → neues Bild
  const refused = realistic(20);
  refused.readiness.heartRate.reason = 'Pulsgurt getrennt';
  assert.notEqual(fingerprint(refused), fingerprint(realistic(20)));
});

test('live: unter 1 KB, nur laufende Messwerte, Alter auf 0,1 s gerundet', () => {
  const l = liveOf(realistic(3));
  const size = JSON.stringify(l).length;
  assert.ok(size < 1024, `live ist ${size} Byte`);
  assert.equal(l.measurements.sensorWifi, undefined, 'Funkstärke kommt mit dem vollen Bild');
  assert.equal(l.measurements.selfHeat, undefined);
  assert.equal(l.measurements.power.ageSeconds, 0.3);
  assert.equal(l.measurements.rulePower.value, 158);
});

test('Streamer: Lüfterfelder im live nur bei Änderung; die Oberfläche führt sie fort', async () => {
  const {mergeLive} = await import('../src/public/js/stream.js');
  const s = createStreamer();
  const a = realistic(0);
  a.control.reason = 'Kühlbedarf 40 % → I';
  const [[, state]] = s.next(a, 0);
  const b = realistic(1);
  b.control.reason = 'Kühlbedarf 40 % → I';
  const [[name, quiet]] = s.next(b, 1000);
  assert.equal(name, 'live');
  assert.equal(quiet.control, undefined, 'nichts geändert: keine Lüfterfelder');
  const c = realistic(2);
  c.control.reason = 'Kühlbedarf 55 % → II';
  c.control.smart.level = 'Stufe II';
  const [[, loud]] = s.next(c, 2000);
  assert.deepEqual(loud.control, {reason: 'Kühlbedarf 55 % → II', smart: {level: 'Stufe II'}});
  // Oberfläche: fortschreiben ergibt denselben Stand wie das volle Bild
  let base = state;
  for (const l of [quiet, loud]) base = mergeLive(base, l);
  assert.equal(base.control.reason, 'Kühlbedarf 55 % → II');
  assert.equal(base.control.smart.level, 'Stufe II');
  assert.equal(base.control.smart.demand, 40, 'unverändertes Feld bleibt');
  assert.equal(base.control.settings.watt2, 185, 'Einstellungen aus dem vollen Bild bleiben');
  assert.equal(base.measurements.power.value, 162);
  assert.equal(base.measurements.power.unit, 'W');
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
