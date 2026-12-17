// 1–N Lüfterstufen: Regelparameter, Regel und Beschriftungen. Bei 3 Stufen alles exakt wie in 2.0.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSettings,
  defaultLevelLabels,
  roman,
  SETTINGS,
  chainError,
} from '../src/public/shared/settings.js';

const LEGACY_2_0 = {
  watt2: {min: 30, max: 450, step: 5, def: 180, label: 'Regelwatt Stufe II', unit: 'W'},
  watt3: {min: 50, max: 600, step: 5, def: 250, label: 'Regelwatt Stufe III', unit: 'W'},
  hr2: {min: 80, max: 200, step: 1, def: 140, label: 'Puls Stufe II', unit: 'bpm'},
  hr3: {min: 90, max: 220, step: 1, def: 160, label: 'Puls Stufe III', unit: 'bpm'},
  temp2: {min: 10, max: 40, step: 0.5, def: 22, label: 'Temperatur Stufe II', unit: '°C'},
  temp3: {min: 10, max: 45, step: 0.5, def: 26, label: 'Temperatur Stufe III', unit: '°C'},
  hysteresisWatt: {min: 0, max: 70, step: 5, def: 20, label: 'Watt-Hysterese', unit: 'W'},
  hysteresisHr: {min: 0, max: 20, step: 1, def: 5, label: 'Puls-Hysterese', unit: 'bpm'},
  hysteresisTemp: {min: 0, max: 5, step: 0.5, def: 1, label: 'Temperatur-Hysterese', unit: '°C'},
  riseSeconds: {min: 5, max: 60, step: 5, def: 10, label: 'Hochregeln nach', unit: 's'},
  fallSeconds: {min: 10, max: 180, step: 5, def: 45, label: 'Runterregeln nach', unit: 's'},
  minSeconds: {min: 0, max: 120, step: 5, def: 15, label: 'Mindestabstand zwischen Funkbefehlen', unit: 's'},
  gapSeconds: {min: 30, max: 600, step: 30, def: 120, label: 'Ohne Daten Stufe halten für', unit: 's'},
  resendSeconds: {min: 0, max: 600, step: 30, def: 0, label: 'Stufe wiederholen alle (0 = nie)', unit: 's'},
};

test('3 Stufen: alle Regelparameter aus SMART RAD 2.0 unverändert (control.json bleibt gültig)', () => {
  const legacy = Object.fromEntries(Object.keys(LEGACY_2_0).map(k => [k, SETTINGS[k]]));
  assert.deepEqual(legacy, LEGACY_2_0);
  // 2.2: Anpassung an Aufwärmen und Raumtemperatur kommt dazu, sonst nichts.
  assert.deepEqual(
    Object.keys(SETTINGS).filter(k => !Object.hasOwn(LEGACY_2_0, k)),
    ['hrWarmupMinutes', 'tempRef', 'tempShiftWatt', 'tempShiftHr'],
  );
  assert.deepEqual(defaultLevelLabels(3), ['Stufe I', 'Stufe II', 'Stufe III']);
  assert.deepEqual([1, 4, 5, 9, 10].map(roman), ['I', 'IV', 'V', 'IX', 'X']);
});

test('N Stufen: Schwellen je Stufe, sinnvolle Standardwerte, aufsteigende Ketten', () => {
  const four = buildSettings(defaultLevelLabels(4));
  assert.deepEqual(
    ['watt2', 'watt3', 'watt4'].map(k => four.specs[k].def),
    [180, 215, 250],
  );
  assert.equal(four.specs.watt4.label, 'Regelwatt Stufe IV');
  assert.deepEqual(four.chains[0], ['watt2', 'watt3', 'watt4']);
  const two = buildSettings(['Aus', 'Volle Kraft'], ['power', 'temp']);
  assert.deepEqual(
    Object.keys(two.specs).filter(k => /\d$/.test(k)),
    ['watt2', 'temp2'],
  );
  assert.equal(two.specs.watt2.label, 'Regelwatt Volle Kraft');
  assert.equal(two.specs.hr2, undefined, 'ohne Pulsgurt keine Puls-Schwellen');
  assert.deepEqual(two.chains, []);
  const one = buildSettings(['An']);
  assert.deepEqual(Object.keys(one.specs), [
    'riseSeconds',
    'fallSeconds',
    'minSeconds',
    'gapSeconds',
    'resendSeconds',
  ]);
  const defaults = Object.fromEntries(Object.entries(four.specs).map(([k, s]) => [k, s.def]));
  assert.equal(chainError(defaults, four.chains), null);
  assert.equal(
    chainError({...defaults, watt3: 260}, four.chains, defaultLevelLabels(4)),
    'Schwelle für Stufe III muss kleiner als Stufe IV sein',
  );
});

import {TelemetryStore} from '../src/store.js';
import {FanController, evaluate, buildRule, levelForThresholds} from '../src/control.js';

function controller(options) {
  let now = Date.parse('2026-11-03T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  const presses = [];
  const fan = {
    async press(name) {
      presses.push(name);
      return true;
    },
  };
  const c = new FanController({store, fan, clock: () => now, ...options});
  // Diese Tests prüfen Stufen und Tasten: Puls zählt sofort (Aufwärmzeit hat eigene Tests).
  if (Object.hasOwn(c.settings, 'hrWarmupMinutes')) c.settings.hrWarmupMinutes = 0;
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.setLink('fan', {connected: true, since: new Date(now).toISOString()});
  const tick = (hr, seconds = 1) => {
    for (let i = 0; i < seconds; i++) {
      store.ingest('sensor', 'heartRate', {value: hr}, now);
      store.tick(now);
      c.step(now);
      now += 1000;
    }
  };
  return {c, presses, tick};
}

test('2 Stufen mit eigenen Namen und Tasten, ohne Power-Taste', async () => {
  const {c, presses, tick} = controller({
    levels: [
      {label: 'Leise', button: 'Taste A'},
      {label: 'Sturm', button: 'Taste B'},
    ],
    powerButton: null,
    signals: ['hr'],
  });
  assert.deepEqual(c.view().levels, ['Leise', 'Sturm']);
  assert.deepEqual(c.view().signals, ['hr']);
  assert.equal(c.view().powerButton, false);
  assert.deepEqual(
    Object.keys(c.settings).filter(k => /\d$/.test(k)),
    ['hr2'],
  );
  assert.equal((await c.execute('toggle_power', 'POWER_TOGGLE')).code, 400);
  assert.equal((await c.execute('manual_3')).code, 400, 'es gibt nur 2 Stufen');
  assert.equal((await c.execute('manual_2')).code, 202);
  assert.deepEqual(presses, ['Taste B'], 'gedrückt wird die ESPHome-Taste');
  assert.equal(c.view().lastCommand, 'Sturm', 'angezeigt wird die Beschriftung');
  assert.equal(c.view().recordLevel, 'Sturm');
  tick(100, 3);
  assert.equal((await c.execute('auto_start', 'FAN_ON')).code, 202);
  await c.idle();
  assert.deepEqual(presses, ['Taste B', 'Taste A'], 'Startstufe nach Puls 100 < 140');
  tick(150, 17); // Hochregeln nach 10 s, aber frühestens 15 s nach dem letzten Befehl
  await c.idle();
  assert.equal(presses.at(-1), 'Taste B');
  assert.equal(c.view().recordLevel, 'Sturm');
  assert.equal((await c.setSetting('hr3', 160)).code, 400, 'keine dritte Schwelle');
  // Ohne Power-Taste schaltet auch autoPower nie: „Lüfter ist aus“ ändert nichts am Senden der Stufen.
  assert.equal((await c.execute('fan_state_off')).code, 202);
  tick(150, 20);
  await c.idle();
  assert.ok(
    presses.every(p => p.startsWith('Taste ')),
    'nur Stufentasten',
  );
  assert.equal(c.view().smart.recommendation, null);
});

test('4 Stufen: Regel nutzt alle Schwellen, Begründung mit Stufennamen', () => {
  const rule = buildRule(['Aus', 'Leicht', 'Mittel', 'Voll']);
  const s = {
    watt2: 150,
    watt3: 200,
    watt4: 260,
    hr2: 130,
    hr3: 150,
    hr4: 170,
    temp2: 22,
    temp3: 25,
    temp4: 28,
  };
  const settings = {...s, hysteresisWatt: 20, hysteresisHr: 5, hysteresisTemp: 1};
  assert.equal(evaluate({power: 265, hr: null, temp: null}, settings, 1, rule).target, 4);
  assert.match(evaluate({power: 265, hr: null, temp: null}, settings, 1, rule).reason, /→ Voll/);
  assert.equal(evaluate({power: 210, hr: 120, temp: 20}, settings, 1, rule).target, 3);
  assert.equal(
    evaluate({power: 100, hr: 100, temp: 20}, settings, 1, rule).reason,
    'Alle Werte unter Leicht',
  );
  assert.equal(levelForThresholds(245, [150, 200, 260], 20, 4), 4, 'Hysterese hält Stufe 4');
  assert.equal(levelForThresholds(235, [150, 200, 260], 20, 4), 3);
  assert.equal(levelForThresholds(5, [], 0, 1), 1, 'eine Stufe: immer 1');
});
