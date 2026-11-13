// Uhrzeitsprünge (NTP-Korrektur, Server ohne Echtzeituhr): Frische, Regel-Wartezeiten und Aufzeichnung
// laufen über eine monotone Uhr. Die Wanduhr darf springen, ohne dass alte Werte als „Live“ gelten.
import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore} from '../src/store.js';
import {FanController, defaultSettings} from '../src/control.js';
import {WorkoutStore} from '../src/workouts.js';

const T0 = Date.parse('2026-11-03T18:00:00Z');

/** Wanduhr und monotone Uhr getrennt steuerbar. */
function clocks() {
  const t = {wall: T0, mono: 1_000};
  return {
    t,
    clock: () => t.wall,
    mono: () => t.mono,
    /** Normaler Zeitablauf: beide Uhren laufen gleich. */
    pass(seconds) {
      t.wall += seconds * 1000;
      t.mono += seconds * 1000;
    },
    /** Sprung nur der Wanduhr. */
    jump(seconds) {
      t.wall += seconds * 1000;
    },
  };
}

test('Uhr springt zurück: ein alter Wert wird trotzdem veraltet, KICKR gilt nicht mehr als live', () => {
  const c = clocks();
  const store = new TelemetryStore({clock: c.clock, mono: c.mono});
  store.setLink('sensor', {connected: true, since: new Date(c.t.wall).toISOString()});
  store.ingest('sensor', 'packets', {value: 1}, c.t.wall);
  c.pass(1);
  store.ingest('sensor', 'power', {value: 240}, c.t.wall);
  store.ingest('sensor', 'packets', {value: 9}, c.t.wall);
  store.ingest('sensor', 'temperature', {value: 21}, c.t.wall);
  assert.equal(store.measurement('power').status, 'valid');
  // 40 s vergehen, dabei springt die Wanduhr eine Stunde zurück.
  c.pass(40);
  c.jump(-3600);
  assert.equal(store.kickrFresh(), false, 'KICKR schweigt seit 40 s');
  assert.equal(store.measurement('power').status, 'stale');
  assert.equal(store.measurement('power').value, null);
  assert.equal(store.measurement('temperature').status, 'stale', 'Raumtemperatur ist 40 s alt (max. 30 s)');
  assert.equal(store.readiness().rule.ok, false);
});

test('Uhr springt vor: frische Werte bleiben frisch', () => {
  const c = clocks();
  const store = new TelemetryStore({clock: c.clock, mono: c.mono});
  store.setLink('sensor', {connected: true, since: new Date(c.t.wall).toISOString()});
  store.ingest('sensor', 'temperature', {value: 21}, c.t.wall);
  c.pass(2);
  c.jump(+3600);
  assert.equal(store.measurement('temperature').status, 'valid');
  assert.equal(store.measurement('temperature').ageSeconds, 2);
});

test('Lüfterregel: Wartezeit zum Hochregeln läuft auch bei einem Rücksprung der Uhr normal ab', async () => {
  const c = clocks();
  const store = new TelemetryStore({clock: c.clock, mono: c.mono});
  const presses = [];
  const fan = {
    async press(name) {
      presses.push(name);
      return true;
    },
  };
  const controller = new FanController({store, fan, clock: c.clock, mono: c.mono});
  controller.settings = {...defaultSettings(), riseSeconds: 10, minSeconds: 0, hrWarmupMinutes: 0};
  store.setLink('sensor', {connected: true, since: new Date(c.t.wall).toISOString()});
  store.setLink('fan', {connected: true, since: new Date(c.t.wall).toISOString()});
  const second = hr => {
    store.ingest('sensor', 'heartRate', {value: hr}, c.t.wall);
    store.tick(c.t.wall);
    controller.step(c.t.wall);
    c.pass(1);
  };
  second(100);
  assert.equal((await controller.execute('auto_start', 'FAN_ON')).code, 202);
  assert.deepEqual(presses, ['Stufe I']);
  second(150); // Stufe II verlangt, 10 s Wartezeit beginnt
  c.jump(-600); // NTP stellt die Uhr 10 min zurück
  for (let i = 0; i < 11; i++) second(150);
  await controller.idle();
  assert.deepEqual(
    presses,
    ['Stufe I', 'Stufe II'],
    'nach 10 s Laufzeit hochgeregelt, nicht erst nach 10 min',
  );
});

test('Aufzeichnung: Rücksprung der Uhr verliert keine Messpunkte, Zeitachse bleibt gleichmäßig', () => {
  const c = clocks();
  const w = new WorkoutStore(':memory:', {clock: c.clock, mono: c.mono});
  const snap = {measurements: {power: {status: 'valid', value: 200}}, control: null};
  w.start('Sprungtest', snap);
  for (let i = 0; i < 10; i++) {
    c.pass(1);
    if (i === 4) c.jump(-120);
    w.sample(snap);
  }
  const points = w.points(/** @type {number} */ (w.activeId)) ?? [];
  assert.equal(points.length, 11, 'Startpunkt + 10 Sekunden');
  const steps = points.slice(1).map((p, i) => p.at - points[i].at);
  assert.deepEqual([...new Set(steps)], [1000]);
  w.stop(snap);
  w.close();
});

test('Aufzeichnung: Vorsprung der Uhr beendet ein Training nicht als „inaktiv“', () => {
  const c = clocks();
  const w = new WorkoutStore(':memory:', {clock: c.clock, mono: c.mono, inactivityMs: 30 * 60_000});
  const snap = {measurements: {power: {status: 'valid', value: 200}}, control: null};
  w.start('Sprungtest', snap);
  c.pass(1);
  c.jump(+2 * 3600);
  w.sample(snap);
  assert.notEqual(w.activeId, null, 'Training läuft weiter');
  w.close();
});
