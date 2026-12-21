// 4.0: reine Anzeige-Funktionen für Fahren, Vollbild und das Kühlung-Blatt (src/public/js/model.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MOVE_HOLD_MS,
  moving,
  isRiding,
  valueView,
  powerView,
  hrView,
  sessionView,
  deviceChips,
  fanLine,
  lastRide,
  coolSheetView,
  fanAsk,
  serverAction,
  rideFields,
  RIDE_FIELDS,
  RIDE_BIG,
  presetRideFields,
  ridePreset,
  migrateRideFields,
  radioBlocked,
} from '../src/public/js/model.js';
import {PRESETS, coolbarView} from '../src/public/js/core.js';

const v = (value, status = 'valid') => ({value, status});
const control = (over = {}) => ({
  mode: 'Manuell',
  algorithm: 'smart',
  levels: ['Stufe I', 'Stufe II', 'Stufe III'],
  lastCommand: 'Stufe II',
  powerButton: true,
  canArm: {ok: true, reason: null},
  reason: 'klassisch',
  smart: {
    available: true,
    released: true,
    autoArm: true,
    fanPower: 'unbekannt',
    shadowMinutes: 0,
    shadowRequired: 20,
    demand: 42,
    reason: 'Kühlbedarf 42 % → I',
    boostLeftSeconds: 0,
    recommendation: null,
  },
  ...over,
});
const snap = (over = {}) => ({
  links: {sensor: {connected: true}, fan: {connected: true}},
  devices: {kickr: {connected: true, fresh: true, source: 'ble'}},
  hardware: {
    trainer: {present: true, name: 'KICKR CORE 2'},
    heartRate: {present: true, name: 'COROS'},
    room: {present: true, name: 'SHT31'},
    fan: {present: true, name: 'Vacmaster'},
  },
  control: control(),
  ...over,
});

test('Fahren: Unterwegs bei Aufzeichnung, laufender Automatik oder bis 60 s nach dem letzten Tritt', () => {
  const now = 1_000_000;
  assert.equal(isRiding({active: null, control: control(), lastMoveAt: null, now}), false);
  assert.equal(isRiding({active: {id: 1}, control: null, lastMoveAt: null, now}), true);
  assert.equal(isRiding({active: null, control: control({mode: 'Automatik'}), lastMoveAt: null, now}), true);
  assert.equal(isRiding({active: null, control: control({mode: 'Simulation'}), lastMoveAt: null, now}), true);
  assert.equal(isRiding({active: null, control: null, lastMoveAt: now - MOVE_HOLD_MS + 1, now}), true);
  assert.equal(isRiding({active: null, control: null, lastMoveAt: now - MOVE_HOLD_MS, now}), false);
  assert.equal(moving({power: v(0), cadence: v(0)}), false);
  assert.equal(moving({power: v(0), cadence: v(60)}), true);
  assert.equal(moving({power: v(180, 'stale')}), false, 'alte Werte zählen nicht als Treten');
});

test('Messwerte: Zahl, Status-Hinweis, Leistungszone und Lineal', () => {
  assert.deepEqual(valueView({cadence: v(91.6)}, 'cadence'), {text: '92', ok: true, note: ''});
  assert.deepEqual(valueView({cadence: v(91, 'stale')}, 'cadence'), {text: '—', ok: false, note: 'Veraltet'});
  assert.equal(valueView({}, 'speed', 1).text, '—');
  const p = powerView({power: v(250)}, 250);
  assert.equal(p.text, '250');
  assert.equal(p.zone, 4);
  assert.equal(p.zoneText, 'Z4 Schwelle');
  assert.equal(p.pct, '100 % FTP');
  assert.equal(p.ruler, 1 / 1.6);
  const over = powerView({power: v(900)}, 250);
  assert.equal(over.zone, 7);
  assert.equal(over.ruler, 1, 'Lineal endet bei 160 % FTP');
  const noFtp = powerView({power: v(200)}, null);
  assert.equal(noFtp.zone, null);
  assert.equal(noFtp.pct, '');
  assert.equal(noFtp.ruler, null);
});

test('Puls: Zone aus HFmax, sonst ein Hinweis', () => {
  const h = hrView({heartRate: v(171)}, 200, true);
  assert.equal(h.zone, 4, '85 % HFmax');
  assert.equal(h.zoneText, 'Z4 Schwelle');
  assert.equal(h.pct, '86 % HFmax');
  assert.ok(Math.abs(h.ruler - 0.71) < 1e-9);
  assert.equal(hrView({heartRate: v(180)}, 200, true).zone, 5, '90 % HFmax ist schon Zone 5');
  assert.equal(hrView({heartRate: v(150)}, null, true).zoneText, '');
  assert.equal(hrView({}, 190, false).zoneText, 'kein Pulsgurt');
});

test('Aufzeichnung: Zeit, Runde und Vergleich mit der vorigen Runde', () => {
  assert.equal(sessionView({active: null, analysis: null, now: 0}).recording, false);
  const active = {started_at: 0, laps: []};
  const laps = [
    {number: 1, started_at: 0, metrics: {avgPower: 200}},
    {number: 2, started_at: 600_000, metrics: {avgPower: 215.4}},
  ];
  const s = sessionView({active, analysis: {laps}, now: 725_000});
  assert.equal(s.time, '0:12:05');
  assert.equal(s.lap, 2);
  assert.equal(s.lapTime, '2:05');
  assert.equal(s.lapPower, '215');
  assert.equal(s.compare, '+15 W zu Runde 1');
  laps[1].metrics.avgPower = 190;
  assert.equal(sessionView({active, analysis: {laps}, now: 725_000}).compare, '−10 W zu Runde 1');
  const first = sessionView({active: {started_at: 0}, analysis: null, now: 65_000});
  assert.equal(first.lap, 1);
  assert.equal(first.lapTime, '1:05');
  assert.equal(first.compare, '');
});

test('Geräte-Ampel: nur eingerichtete Geräte, Ton nach Zustand', () => {
  const m = {heartRate: v(130), temperature: v(21)};
  const chips = deviceChips(snap(), false, m);
  assert.deepEqual(
    chips.map(c => [c.key, c.tone]),
    [
      ['trainer', 'ok'],
      ['hr', 'ok'],
      ['room', 'ok'],
      ['fan', 'ok'],
    ],
  );
  assert.equal(chips[0].label, 'KICKR CORE 2');
  const sleepy = snap({devices: {kickr: {connected: true, fresh: false}}, links: {fan: {connected: false}}});
  sleepy.hardware.heartRate.present = false;
  const c2 = deviceChips(sleepy, false, {});
  assert.deepEqual(
    c2.map(c => [c.key, c.tone, c.state]),
    [
      ['trainer', 'warn', 'schläft'],
      ['room', 'warn', 'kein Wert'],
      ['fan', 'warn', 'Funkstation fehlt'],
    ],
  );
  assert.ok(
    deviceChips(snap(), true, m).every(c => c.tone === 'crit'),
    'veralteter Strom: alles rot',
  );
});

test('Bereit: ein Satz zur Kühlung', () => {
  assert.deepEqual(fanLine(snap()), {tone: 'ok', text: 'Smart Auto startet beim Losfahren'});
  const auto = snap({control: control({mode: 'Automatik', smart: {...control().smart, level: 'Stufe II'}})});
  assert.deepEqual(fanLine(auto), {tone: 'ok', text: 'Smart Auto regelt · Stufe II'});
  const off = snap({control: control({smart: {...control().smart, autoArm: false}})});
  assert.equal(fanLine(off)?.tone, 'idle');
  assert.equal(fanLine(snap({links: {fan: {connected: false}}}))?.tone, 'warn');
  const noFan = snap();
  noFan.hardware.fan.present = false;
  assert.equal(fanLine(noFan), null);
  assert.equal(fanLine(snap({control: control({algorithm: 'klassisch', mode: 'Simulation'})}))?.tone, 'info');
});

test('Letzte Einheit: nur abgeschlossene, mit Dauer und Ø Leistung', () => {
  const now = Date.parse('2026-12-17T18:00:00');
  const items = [
    {id: 9, title: 'läuft', started_at: now - 1000, ended_at: null},
    {
      id: 8,
      title: 'Sweet Spot',
      started_at: now - 3_600_000,
      ended_at: now - 900_000,
      stats: {avgPower: 201.6},
    },
  ];
  const l = lastRide(items, now);
  assert.equal(l?.id, 8);
  assert.match(l?.text ?? '', /^Heute, \d\d:\d\d · 45 min · Ø 202 W$/);
  assert.equal(lastRide([], now), null);
});

test('Kühlung-Blatt: Stufen, Start nur mit Freigabe, Start bei ausgeschaltetem Lüfter mit Smart Auto oder Selbst-Schalten', () => {
  const s = coolSheetView(snap());
  assert.deepEqual(
    s?.levels.map(l => [l.action, l.short, l.sent]),
    [
      ['manual_1', 'I', false],
      ['manual_2', 'II', true],
      ['manual_3', 'III', false],
    ],
  );
  assert.equal(s?.canStart, true);
  assert.equal(s?.canStartOff, true);
  assert.equal(s?.power?.state, 'unbekannt');
  assert.equal(s?.autoArm, true);
  assert.equal(s?.algorithm?.smart, true);
  const classic = coolSheetView(
    snap({control: control({algorithm: 'klassisch', smart: {...control().smart, autoPower: false}})}),
  );
  assert.equal(classic?.canStartOff, false, 'Klassisch ohne Selbst-Schalten braucht den Lüfter an');
  assert.equal(coolSheetView(snap({control: control({algorithm: 'klassisch'})}))?.canStartOff, true);
  const blocked = coolSheetView(snap({control: control({canArm: {ok: false, reason: 'Kein Pulssignal'}})}));
  assert.equal(blocked?.canStart, false);
  assert.equal(blocked?.startBlocked, 'Kein Pulssignal');
  const running = coolSheetView(snap({control: control({mode: 'Automatik', phase: 'Kühlen'})}));
  assert.equal(running?.running, true);
  assert.equal(running?.status, 'Smart Auto regelt · Kühlen');
  assert.equal(running?.startBlocked, null);
  assert.equal(coolSheetView(snap({control: null})), null);
  assert.equal(coolSheetView(snap({control: control({powerButton: false})}))?.power, null);
});

test('Kühlung-Blatt: Stufentaste schaltet ein (4.5) – „Aus“, ein Startknopf, keine Rückfragen', () => {
  const withLevel = (/** @type {any} */ smart = {}, /** @type {any} */ over = {}) =>
    control({...over, smart: {...control().smart, levelStarts: true, ...smart}});
  const s = coolSheetView(snap({control: withLevel()}));
  assert.equal(s?.levelStarts, true);
  assert.deepEqual(s?.starts, [{action: 'auto_start_any', label: 'Automatik starten', primary: true}]);
  assert.deepEqual(fanAsk('auto_start_any', withLevel()), {confirm: 'FAN_ANY', dialog: null});
  assert.equal(serverAction('auto_start_any'), 'auto_start');
  assert.deepEqual(fanAsk('boost_start', withLevel()), {confirm: '', dialog: null}, 'Zustand ist egal');
  assert.deepEqual(fanAsk('fan_off', withLevel()), {confirm: '', dialog: null});
  assert.equal(s?.handStops, true, 'Automatik läuft nicht');
  assert.equal(coolSheetView(snap({control: withLevel({}, {mode: 'Automatik'})}))?.handStops, false);
  assert.equal(
    coolSheetView(snap({control: withLevel({}, {mode: 'Automatik', algorithm: 'klassisch'})}))?.handStops,
    true,
  );
  const off = coolSheetView(snap({control: withLevel({fanPower: 'aus'})}));
  assert.ok(!off?.levels.some(l => l.sent), 'Lüfter aus: keine Stufe hervorgehoben');
  const bar = coolbarView(withLevel({}, {mode: 'Automatik'}));
  assert.ok(!bar?.show.includes('fan_state_on'), 'keine Frage nach „an/aus“');
  assert.ok(coolbarView(control({mode: 'Automatik'}))?.show.includes('fan_state_on'), 'ohne schon');
  assert.equal(coolSheetView(snap())?.levelStarts, false);
  assert.equal(coolSheetView(snap({control: control({powerButton: false})}))?.levelStarts, null);
});

test('Kühlung-Blatt: Lüfter an/aus mit Herkunft, ein Startknopf bei bekanntem Zustand', () => {
  const unknown = coolSheetView(snap());
  assert.equal(unknown?.autoPower, true, 'Standard: Smart Auto schaltet selbst');
  assert.deepEqual(
    unknown?.starts.map(s => s.action),
    ['auto_start_on', 'auto_start_off'],
    'unbekannt: zwei Knöpfe, der Nutzer sagt den Zustand',
  );
  assert.equal(unknown?.power?.known, false);
  const on = coolSheetView(
    snap({
      control: control({
        smart: {
          ...control().smart,
          fanPower: 'an',
          fanPowerSource: 'Automatik',
          fanPowerAt: '2026-12-17T17:05:00Z',
        },
      }),
    }),
  );
  assert.deepEqual(on?.starts, [{action: 'auto_start_on', label: 'Automatik starten', primary: true}]);
  assert.match(on?.power?.text ?? '', /^an · von Smart Auto, \d\d:\d\d$/);
  const off = coolSheetView(
    snap({control: control({smart: {...control().smart, fanPower: 'aus', fanPowerSource: 'Nutzer'}})}),
  );
  assert.deepEqual(
    off?.starts.map(s => s.action),
    ['auto_start_off'],
  );
  assert.equal(off?.power?.text, 'aus · von dir');
  const manualOnly = coolSheetView(
    snap({control: control({smart: {...control().smart, fanPower: 'aus', autoPower: false}})}),
  );
  assert.equal(manualOnly?.autoPower, false);
  assert.equal(manualOnly?.starts.length, 2, 'ohne Selbst-Schalten wieder zwei Knöpfe');
  const busy = coolSheetView(
    snap({control: control({smart: {...control().smart, fanPower: 'an', powerBusy: true}})}),
  );
  assert.equal(busy?.power?.busy, true);
  assert.equal(
    coolSheetView(snap({control: control({smart: {...control().smart, autoSuppressed: true}})}))?.suppressed,
    true,
  );
  assert.equal(coolSheetView(snap({control: control({powerButton: false})}))?.autoPower, null);
});

test('Lüfter-Rückfragen: eine Stelle für alle Ansichten', () => {
  assert.deepEqual(fanAsk('manual_2', control()), {confirm: '', dialog: null});
  assert.deepEqual(fanAsk('fan_power_on', control()), {confirm: 'POWER_TOGGLE', dialog: null});
  const toggle = fanAsk('toggle_power', control());
  assert.equal(toggle.confirm, 'POWER_TOGGLE');
  assert.match(String(toggle.dialog?.body[0]), /meldet seinen Zustand nicht/);
  assert.match(
    String(fanAsk('toggle_power', control({smart: {...control().smart, fanPower: 'an'}})).dialog?.body[0]),
    /schaltet ihn aus/,
  );
  assert.equal(fanAsk('boost_start', control()).confirm, 'BOOST');
  assert.deepEqual(fanAsk('boost_start', control({smart: {...control().smart, fanPower: 'an'}})), {
    confirm: '',
    dialog: null,
  });
  assert.equal(
    fanAsk('boost_start', control({smart: {...control().smart, fanPower: 'aus'}})).confirm,
    '',
    'bekannt aus: Smart Auto schaltet für den Boost selbst ein',
  );
  assert.equal(
    fanAsk('boost_start', control({smart: {...control().smart, fanPower: 'aus', autoPower: false}})).confirm,
    'BOOST',
  );
  assert.deepEqual(fanAsk('fan_state_on', control()), {confirm: '', dialog: null});
  assert.deepEqual(fanAsk('fan_state_off', control()), {confirm: '', dialog: null});
  assert.equal(fanAsk('algorithm_smart', control()).dialog, null, 'schon freigegeben');
  assert.equal(
    fanAsk('algorithm_smart', control({smart: {...control().smart, released: false}})).confirm,
    'SMART_AUTO',
  );
  assert.deepEqual(fanAsk('auto_start_on', control()), {confirm: 'FAN_ON', dialog: null});
  assert.deepEqual(fanAsk('auto_start_off', control()), {confirm: 'FAN_OFF', dialog: null});
  assert.equal(serverAction('auto_start_on'), 'auto_start');
  assert.equal(serverAction('auto_start_off'), 'auto_start');
  assert.equal(serverAction('manual_1'), 'manual_1');
});

test('Zusatzfelder: unbekannte fallen weg, keine doppelten, aufgefüllt auf vier', () => {
  assert.deepEqual(rideFields(null), RIDE_FIELDS);
  assert.deepEqual(rideFields(['tss', 'tss', 'gibtsnicht', 'wkg']), ['tss', 'wkg', 'avg3', 'avgPower']);
  assert.deepEqual(rideFields(['a', 'b', 'c', 'd', 'e']), RIDE_FIELDS);
  assert.equal(rideFields(['tss', 'wkg', 'avg3', 'avg15', 'avg30']).length, 4);
});

test('Zusatzfelder: Voreinstellungen setzen vier Felder, ohne die großen Werte', () => {
  for (const key of Object.keys(PRESETS)) {
    const f = presetRideFields(key);
    assert.equal(f.length, 4, key);
    assert.ok(!f.some(k => RIDE_BIG.includes(k)), `${key}: nichts doppelt`);
    assert.equal(ridePreset(f), key, `${key} wird wiedererkannt`);
  }
  assert.deepEqual(presetRideFields('race'), PRESETS.race.fields.slice(0, 4), 'die ersten vier');
  assert.deepEqual(presetRideFields('intervals'), ['lapNumber', 'lapTime', 'lapPower', 'lapHr']);
  assert.deepEqual(
    presetRideFields('recovery'),
    ['recordTime', 'avgHr', 'pctFtp', 'temperature'],
    'Kadenz steht schon groß',
  );
  assert.equal(ridePreset(RIDE_FIELDS), '', 'Standard ist keine Voreinstellung');
  assert.deepEqual(presetRideFields('gibtsnicht'), RIDE_FIELDS);
});

test('Zusatzfelder: alte Auswahl einmal übernehmen, „Standard“ (null) bleibt', () => {
  const fake = init => {
    const m = new Map(Object.entries(init));
    return {
      m,
      get: (k, fallback = null) => (m.has(k) ? m.get(k) : fallback),
      set: (k, v) => m.set(k, v),
    };
  };
  // 3.x: sechs Felder; große Werte fallen weg
  const p3 = fake({'srad.fields': ['power', 'avg3', 'wkg', 'heartRate', 'lapTime', 'lapPower', 'avg30']});
  assert.deepEqual(migrateRideFields(p3), ['avg3', 'wkg', 'lapTime', 'lapPower']);
  assert.deepEqual(p3.m.get('srad.fields4'), ['avg3', 'wkg', 'lapTime', 'lapPower']);
  assert.equal(migrateRideFields(p3), null, 'nur einmal');
  // 1.2: srad_widgets, aufgefüllt
  const p1 = fake({srad_widgets: ['tss', 'kaputt']});
  assert.deepEqual(migrateRideFields(p1), ['tss', 'avg3', 'avgPower', 'recordKj']);
  // 3.x hat Vorrang vor 1.2
  assert.deepEqual(migrateRideFields(fake({'srad.fields': ['tss'], srad_widgets: ['wkg']}))?.[0], 'tss');
  // Schon gewählt oder auf Standard zurückgesetzt (null): nichts übernehmen
  const chosen = fake({'srad.fields4': ['wkg'], 'srad.fields': ['tss']});
  assert.equal(migrateRideFields(chosen), null);
  assert.equal(migrateRideFields(fake({'srad.fields4': null, 'srad.fields': ['tss']})), null);
  // Nichts Altes: nichts schreiben
  const none = fake({});
  assert.equal(migrateRideFields(none), null);
  assert.equal(none.m.has('srad.fields4'), false);
});

test('Funkstation getrennt: Boost, Power und Stufen gesperrt, Komfort und Boost-Abbruch nicht', () => {
  const online = snap();
  const offline = snap({links: {sensor: {connected: true}, fan: {connected: false, error: 'Timeout'}}});
  for (const a of ['boost_start', 'toggle_power', 'fan_power_on', 'fan_power_off', 'manual_2']) {
    assert.equal(radioBlocked(a, online), false, a);
    assert.equal(radioBlocked(a, offline), true, a);
  }
  for (const a of ['boost_stop', 'comfort_warm', 'fan_state_on', 'cooling_now', undefined])
    assert.equal(radioBlocked(a, offline), false, String(a));
  assert.equal(radioBlocked('boost_start', null), true, 'ohne Bild: gesperrt');
  assert.equal(coolSheetView(offline)?.online, false);
});
