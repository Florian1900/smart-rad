// 4.5: Körpermodell in der Oberfläche – Fakten, Kühlleiste, Wärme-Feld im Vollbild, „Gelernt“, Runden-Schalter.
import test from 'node:test';
import assert from 'node:assert/strict';
import {smartPanelView, coolbarView, warmthView} from '../src/public/js/core.js';
import {
  LAPS_PREF,
  lapsOn,
  isLapField,
  rideFields,
  presetRideFields,
  ridePreset,
} from '../src/public/js/model.js';
import {learnedRows, shortcutRows} from '../src/public/js/settings-model.js';

const smart = (over = {}) => ({
  available: true,
  released: true,
  autoArm: true,
  fanPower: 'an',
  level: 'Aus',
  demand: 24,
  reason: 'Kühlbedarf 24 % – noch kein Wind nötig',
  next: null,
  outlook: null,
  feel: 'angenehm',
  comfort: null,
  warmupLeftSeconds: 0,
  recommendation: null,
  boostLeftSeconds: 0,
  ...over,
});
const auto = (over = {}, c = {}) => ({mode: 'Automatik', algorithm: 'smart', smart: smart(over), ...c});
const factsOf = c => Object.fromEntries(smartPanelView(c).facts);

test('Fakten: Auskühlung, Puls-Drift, Gelernt und Ausblick nur, wenn sie etwas sagen', () => {
  const f = factsOf(auto({heat: -6.4, drift: 5.2, learned: -12, feel: 'kühl', outlook: null}));
  assert.equal(f['Auskühlung'], '-6 %');
  assert.equal(f['Puls-Drift'], '+5 %');
  assert.equal(f['Gelernt'], '-12 %');
  assert.equal(f['Dir ist vermutlich'], 'eher kühl');
  assert.equal(f['Wärmestau'], undefined, 'ausgekühlt ist kein Wärmestau');
  const quiet = factsOf(auto({heat: -0.4, drift: 0.3, learned: 0}));
  for (const k of ['Auskühlung', 'Puls-Drift', 'Gelernt', 'Wenn du so weiterfährst', 'Gemeldet'])
    assert.equal(quiet[k], undefined, k);
  const ahead = factsOf(auto({outlook: {level: 'Stufe I', inMinutes: 4}}));
  assert.equal(ahead['Wenn du so weiterfährst'], 'Stufe I in etwa 4 min');
  const said = factsOf(auto({comfort: {label: 'zu warm', bias: 18, fresh: true}}));
  assert.equal(said['Gemeldet'], 'zu warm (+18 %)');
});

test('Kühlleiste: Ausblick in der Zeile, Rückmeldung nicht doppelt, Frage bei fehlendem Wind', () => {
  assert.match(coolbarView(auto({outlook: {level: 'Stufe I', inMinutes: 4}})).meta, /so weiter: I in ~4 min/);
  assert.doesNotMatch(
    coolbarView(auto({next: {level: 'Stufe I', inSeconds: 9}, outlook: {level: 'Stufe II', inMinutes: 4}}))
      .meta,
    /so weiter/,
    'der nächste Wechsel steht schon da',
  );
  const comfort = {label: 'zu kalt', bias: -18, fresh: true};
  assert.match(coolbarView(auto({comfort})).meta, /Komfort: zu kalt/);
  assert.doesNotMatch(
    coolbarView(auto({comfort, reason: '„Zu kalt“ gemeldet → eine Stufe weniger'})).meta,
    /Komfort/,
    'steht schon im Grund',
  );
  const ask = coolbarView(auto({askFan: true}, {powerButton: true}));
  assert.match(ask.meta, /Kein Wind\? „Lüfter ist aus“ antippen/);
  assert.ok(ask.show.includes('fan_state_off'));
  assert.ok(!coolbarView(auto({askFan: true}, {powerButton: false})).show.includes('fan_state_off'));
});

test('Wärme-Feld: Schätzung, frische Meldung, Ausblick', () => {
  const v = warmthView(auto({outlook: {level: 'Stufe I', inMinutes: 4}}));
  assert.deepEqual(
    [v.label, v.title, v.sub, v.tone, v.buttons, v.pressed],
    ['Dir ist vermutlich', 'angenehm', 'so weiter: I in ~4 min', 'angenehm', true, null],
  );
  const cold = warmthView(auto({feel: 'warm', comfort: {label: 'zu kalt', bias: -18, fresh: true}}));
  assert.deepEqual(
    [cold.label, cold.title, cold.tone, cold.pressed],
    ['Gemeldet', 'zu kalt', 'kühl', 'comfort_cold'],
    'das eigene Wort zählt mehr als die Schätzung',
  );
  const old = warmthView(auto({feel: 'warm', comfort: {label: 'zu kalt', bias: -6, fresh: false}}));
  assert.equal(old.label, 'Dir ist vermutlich', 'nach 5 min wieder die Schätzung');
  assert.equal(warmthView(auto({next: {level: 'Aus', inSeconds: 8}})).sub, 'Aus in 8 s');
  assert.equal(warmthView(auto({warmupLeftSeconds: 90})).sub, 'wärmt noch ohne Wind auf');
  assert.equal(warmthView(auto()).sub, 'Lüfter bleibt vorerst aus');
  assert.equal(warmthView(auto({level: 'Stufe II'})).sub, 'bleibt vorerst bei II');
});

test('Wärme-Feld: ohne laufende Automatik keine Knöpfe, ohne Lüfter kein Feld', () => {
  const idle = warmthView({...auto(), mode: 'Manuell'});
  assert.deepEqual([idle.title, idle.buttons, idle.sub], ['—', false, 'Automatik startet beim Losfahren']);
  assert.equal(warmthView({...auto({autoSuppressed: true}), mode: 'Manuell'}).sub, 'Automatik aus');
  assert.equal(warmthView(auto(), false), null);
  assert.equal(warmthView(null), null);
});

test('„Gelernt“: Zeilen je Temperaturbereich', () => {
  assert.deepEqual(
    learnedRows({
      ranges: [
        {label: 'unter 12 °C', shift: 12.4, count: 2},
        {label: '12–18 °C', shift: -7.6, count: 1},
        {label: 'über 18 °C', shift: 0.2, count: 3},
      ],
    }),
    [
      ['unter 12 °C', 'früher Wind (+12 %) · 2 Rückmeldungen'],
      ['12–18 °C', 'später Wind (−8 %) · 1 Rückmeldung'],
      ['über 18 °C', 'passt so · 3 Rückmeldungen'],
    ],
  );
  assert.deepEqual(learnedRows(null), []);
});

test('Runden: aus, bis sie eingeschaltet werden; Felder und Tasten folgen dem Schalter', () => {
  const prefs = v => ({get: (k, fallback) => (k === LAPS_PREF && v !== undefined ? v : fallback)});
  assert.equal(lapsOn(prefs(undefined)), false, 'Standard: aus');
  assert.equal(lapsOn(prefs(true)), true);
  assert.equal(lapsOn(prefs('true')), false, 'nur ein echtes true zählt');
  assert.deepEqual(['lapTime', 'lapNumber', 'tss'].map(isLapField), [true, true, false]);
  const saved = ['tss', 'lapPower', 'wkg', 'lapTime'];
  assert.deepEqual(rideFields(saved), saved, 'mit Runden unverändert');
  const without = rideFields(saved, {laps: false});
  assert.equal(without.length, 4, 'aufgefüllt');
  assert.deepEqual(without.slice(0, 2), ['tss', 'wkg']);
  assert.ok(!without.some(isLapField));
  const intervals = presetRideFields('intervals', {laps: false});
  assert.ok(intervals.length === 4 && !intervals.some(isLapField));
  assert.equal(ridePreset(presetRideFields('race', {laps: false}), {laps: false}), 'race');
  for (const device of ['tv', 'desktop'])
    assert.ok(
      shortcutRows(device).some(([, what]) => what.startsWith('Runde')) &&
        !shortcutRows(device, {laps: false}).some(([, what]) => what.startsWith('Runde')),
      device,
    );
});
