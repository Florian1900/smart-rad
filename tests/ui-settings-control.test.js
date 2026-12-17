// 4.0: Seite „Regelung“ – reine Logik ohne DOM (src/public/js/settings-control-model.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import {clockTime} from '../src/public/js/core.js';
import {
  pageState,
  controlGate,
  modeView,
  levelsOf,
  signalsOf,
  thresholdList,
  meterView,
  chainView,
  lastCommandView,
  adaptText,
  paramLayout,
  rangeText,
  parseValue,
  fieldError,
  sameValue,
  inputValue,
  displayValue,
  applyEdit,
  pruneEdits,
  formStatus,
  planSave,
  saveMessage,
  carryEdits,
  carryMessage,
  savedValues,
  PENDING_MS,
  stepValue,
  atLimit,
  actionLabel,
  activityRows,
  ACTION_LABELS,
  ACTIVITY_LIMIT,
} from '../src/public/js/settings-control-model.js';

const LEVELS = ['Stufe I', 'Stufe II', 'Stufe III'];
const SETTINGS = {
  watt2: 180,
  watt3: 250,
  hr2: 140,
  hr3: 160,
  temp2: 22,
  temp3: 26,
  hysteresisWatt: 20,
  hysteresisHr: 5,
  hysteresisTemp: 1,
  hrWarmupMinutes: 10,
  tempRef: 20,
  tempShiftWatt: 4,
  tempShiftHr: 1,
  riseSeconds: 10,
  fallSeconds: 45,
  minSeconds: 15,
  gapSeconds: 120,
  resendSeconds: 0,
};
const control = (over = {}) => ({
  mode: 'Manuell',
  autoArmed: false,
  phase: 'Automatik aus',
  algorithm: 'klassisch',
  levels: LEVELS,
  signals: ['power', 'hr', 'temp'],
  powerButton: true,
  settings: {...SETTINGS},
  effectiveThresholds: null,
  canArm: {ok: true, reason: null},
  requestedLevel: 'Stufe II',
  hysteresisTarget: 'Stufe II',
  simulatedLevel: null,
  lastCommand: 'Stufe I',
  lastCommandTime: '2026-12-17T10:00:05.000Z',
  lastAttempt: {label: 'Stufe I', at: '2026-12-17T10:00:05.000Z', ok: true, error: null},
  ruleSource: 'Regelwatt = 15-s-Mittel · Puls · Raumtemperatur',
  reason: 'Regelwatt 200 W ≥ 180 W',
  dryRunStatus: 'aus',
  adaptation: null,
  ...over,
});
const snap = (c = control(), over = {}) => ({
  control: c,
  links: {fan: {connected: true}},
  hardware: {fan: {present: true, name: 'Lüfter'}},
  ...over,
});
const live = value => ({value, status: 'valid'});

// ---------- Kopf und Sperre ----------

test('pageState: warten, kein Lüfter, keine Steuerung, Seite', () => {
  assert.equal(pageState(null), 'wait');
  assert.equal(pageState(snap(control(), {hardware: {fan: {present: false}}})), 'nofan');
  assert.equal(pageState(snap(null)), 'none');
  assert.equal(pageState(snap()), 'page');
  // ältere Server ohne hardware: Lüfter vorhanden
  assert.equal(pageState({control: control()}), 'page');
});

test('controlGate wie gate() der alten Kühlung', () => {
  assert.match(controlGate(snap(), true).all, /Keine aktuellen Live-Daten/);
  assert.match(controlGate(null, false).all, /Keine aktuellen Live-Daten/);
  assert.equal(controlGate(snap(null), false).all, 'Lüftersteuerung nicht bereit.');
  assert.deepEqual(controlGate(snap(), false), {all: null, rf: null, auto: null});
  const g = controlGate(
    snap(control({canArm: {ok: false, reason: 'Keine Daten'}}), {
      links: {fan: {connected: false, error: 'Zeitüberschreitung'}},
    }),
    false,
  );
  assert.equal(g.rf, 'Funkstation nicht erreichbar (Zeitüberschreitung).');
  assert.equal(g.auto, 'Keine Daten');
});

test('modeView: Automatik mit Phase, Simulation, Manuell, keine Steuerdaten', () => {
  assert.deepEqual(modeView(control({autoArmed: true, mode: 'Automatik', phase: 'Stabil'}), false), {
    tone: 'ok',
    text: 'Automatik läuft',
  });
  assert.equal(
    modeView(control({autoArmed: true, mode: 'Automatik', phase: 'Datenlücke'}), false).text,
    'Automatik läuft · Datenlücke',
  );
  assert.deepEqual(modeView(control({mode: 'Simulation'}), false), {tone: 'info', text: 'Simulation läuft'});
  assert.deepEqual(modeView(control(), false), {tone: 'idle', text: 'Manuell'});
  assert.equal(modeView(control(), true).text, 'Keine Steuerdaten');
  assert.equal(modeView(null, false).text, 'Keine Steuerdaten');
});

// ---------- Regelkette ----------

test('levelsOf/signalsOf: Standard ohne Angabe, nur bekannte Eingänge ohne doppelte', () => {
  assert.deepEqual(levelsOf(null), LEVELS);
  assert.deepEqual(levelsOf({levels: []}), LEVELS);
  assert.deepEqual(levelsOf({levels: ['Aus', 'Wind']}), ['Aus', 'Wind']);
  assert.deepEqual(signalsOf(null), ['power', 'hr', 'temp']);
  assert.deepEqual(signalsOf({signals: ['hr', 'x', 'hr', 'power']}), ['hr', 'power']);
  assert.deepEqual(signalsOf({signals: []}), []);
});

test('thresholdList: wirksame Schwellen vor eingestellten, Stufe bleibt bei fehlenden Werten', () => {
  const c = control({effectiveThresholds: {watt2: 172, watt3: 242}});
  assert.deepEqual(thresholdList(c, 'power', LEVELS), [
    {level: 2, label: 'Stufe II', value: 172},
    {level: 3, label: 'Stufe III', value: 242},
  ]);
  assert.deepEqual(
    thresholdList(control({settings: {hr3: 160}}), 'hr', LEVELS).map(t => [t.level, t.value]),
    [[3, 160]],
  );
});

test('meterView: Wert, „über/unter“, Zonen und Marken in Prozent', () => {
  const v = meterView('power', {rulePower: live(200)}, control(), LEVELS);
  // Skala 0 … 250·1,3 = 325 W
  assert.equal(v.valueText, '200 W');
  assert.equal(v.stage, 'über Stufe II');
  assert.equal(v.mark, 61.54);
  assert.deepEqual(
    v.zones.map(z => [z.level, z.x, z.w, z.last]),
    [
      [2, 55.38, 21.54, false],
      [3, 76.92, 23.08, true],
    ],
  );
  assert.deepEqual(
    v.ticks.map(t => [t.text, t.row]),
    [
      ['II 180', 0],
      ['III 250', 1],
    ],
  );
  assert.equal(v.aria, 'Regelwatt: 200 W, über Stufe II');
  assert.equal(meterView('power', {rulePower: live(100)}, control(), LEVELS).stage, 'unter Stufe II');
  assert.equal(meterView('power', {rulePower: live(260)}, control(), LEVELS).stage, 'über Stufe III');
  // Wert über der Skala: Skala wächst mit, Marke bleibt im Balken
  assert.equal(meterView('power', {rulePower: live(500)}, control(), LEVELS).mark, 100);
});

test('meterView: Temperatur mit Komma, Randmarken, ohne gültigen Wert „—“ ohne Marke', () => {
  const t = meterView('temp', {temperature: live(22.5)}, control({settings: {temp2: 12, temp3: 26}}), LEVELS);
  assert.equal(t.valueText, '22,5 °C');
  assert.equal(t.ticks[0].text, 'II 12,0');
  assert.equal(t.ticks[0].edge, '');
  // Wert weit über den Schwellen: Skala wächst, die Marken rücken an den Anfang
  const far = meterView('power', {rulePower: live(5000)}, control(), LEVELS);
  assert.deepEqual(
    far.ticks.map(x => x.edge),
    ['start', 'start'],
  );
  assert.equal(far.mark, 100);
  const stale = meterView('hr', {heartRate: {value: null, status: 'stream'}}, control(), LEVELS);
  assert.equal(stale.ok, false);
  assert.equal(stale.valueText, '—');
  assert.equal(stale.stage, '');
  assert.equal(stale.mark, null);
  assert.equal(stale.aria, 'Puls: kein gültiger Wert');
  assert.equal(stale.ticks.length, 2, 'Schwellen bleiben sichtbar');
  // gleicher Aufbau → gleicher Schlüssel (Spur wird nicht neu gebaut, nur die Marke wandert)
  const a = meterView('power', {rulePower: live(150)}, control(), LEVELS);
  const b = meterView('power', {rulePower: live(160)}, control(), LEVELS);
  assert.equal(a.key, b.key);
  assert.notEqual(a.mark, b.mark);
});

test('chainView: Kette, Regelquelle, Fakten; veraltet überall „—“', () => {
  const v = chainView(
    control({
      simulatedLevel: 'Stufe II',
      adaptation: {
        roomDelta: -2,
        wattShift: 8,
        hrShift: 2,
        hrCounts: true,
        activeSeconds: 900,
        warmupLeftSeconds: 0,
      },
    }),
    false,
  );
  assert.deepEqual(
    v.steps.map(s => [s.label, s.value]),
    [
      ['Empfehlung der Regel', 'Stufe II'],
      ['Nach Hysterese', 'Stufe II'],
      ['Stabilisierte Sollstufe', 'Stufe II'],
      ['Letzter Funkbefehl', 'Stufe I'],
    ],
  );
  assert.equal(v.source, 'Regelquelle: Regelwatt = 15-s-Mittel · Puls · Raumtemperatur');
  assert.equal(
    v.sent,
    `${clockTime(Date.parse('2026-12-17T10:00:05.000Z'), {seconds: true})} · gesendet, unbestätigt`,
  );
  assert.equal(v.failed, '');
  assert.equal(v.smart, '');
  assert.deepEqual(v.facts[0], ['Regelgrund', 'Regelwatt 200 W ≥ 180 W']);
  assert.equal(
    v.facts[1][1],
    'Puls zählt (15 min gefahren) · Raum 2,0 °C kälter als 20,0 °C: Schwellen +8 W / +2 bpm',
  );
  const old = chainView(control(), true);
  assert.ok(old.steps.every(s => s.value === '—'));
  assert.ok(old.facts.every(([, x]) => x === '—'));
  assert.equal(old.sent, '');
  assert.equal(old.source, '');
  assert.ok(chainView(null, false).steps.every(s => s.value === '—'));
  // Leere Stufe (Automatik aus) ebenfalls „—“
  assert.equal(v.steps[2].value, 'Stufe II');
  assert.equal(chainView(control(), false).steps[2].value, '—');
});

test('chainView: Smart Auto regelt – kurzer Zustand mit Klassisch im Schatten', () => {
  const v = chainView(control({algorithm: 'smart', mode: 'Automatik', shadowLevel: 'Stufe I'}), false);
  assert.equal(v.smart, 'Smart Auto regelt · Klassisch im Schatten: Stufe I');
  assert.equal(chainView(control({algorithm: 'smart'}), false).smart, '', 'manuell: kein Hinweis');
});

test('lastCommandView: gesendet und gescheiterter Versuch getrennt', () => {
  assert.deepEqual(lastCommandView(control({lastCommandTime: null, lastAttempt: null})), {
    sent: 'Noch nichts gesendet',
    failed: '',
  });
  const at = '2026-12-17T10:01:00.000Z';
  const v = lastCommandView(
    control({lastAttempt: {label: 'Stufe III', at, ok: false, error: 'Zeitüberschreitung'}}),
  );
  assert.equal(
    v.failed,
    `Stufe III um ${clockTime(Date.parse(at), {seconds: true})} fehlgeschlagen: Zeitüberschreitung`,
  );
});

test('adaptText: Aufwärmen, Raum wie Bezug, aus', () => {
  assert.equal(adaptText(control()), '—');
  assert.equal(
    adaptText(
      control({
        adaptation: {
          roomDelta: 0,
          wattShift: 0,
          hrShift: 0,
          hrCounts: false,
          activeSeconds: 60,
          warmupLeftSeconds: 290,
        },
      }),
    ),
    'Puls zählt ab Minute 10 – noch 5 min · Raum wie Bezug (20,0 °C)',
  );
  assert.equal(
    adaptText(
      control({
        settings: {hrWarmupMinutes: 0},
        adaptation: {
          roomDelta: null,
          wattShift: 0,
          hrShift: 0,
          hrCounts: true,
          activeSeconds: 0,
          warmupLeftSeconds: 0,
        },
      }),
    ),
    'aus',
  );
});

// ---------- Regelparameter ----------

test('paramLayout: drei Stufen, alle Eingänge – Tabelle, Anpassung, Zeiten', () => {
  const l = paramLayout(control());
  assert.deepEqual(l.columns, ['Stufe II ab', 'Stufe III ab', 'Hysterese']);
  assert.deepEqual(
    l.rows.map(r => [r.label, r.unit, r.fields.map(f => f.key)]),
    [
      ['Regelwatt', 'W', ['watt2', 'watt3', 'hysteresisWatt']],
      ['Puls', 'bpm', ['hr2', 'hr3', 'hysteresisHr']],
      ['Raumtemperatur', '°C', ['temp2', 'temp3', 'hysteresisTemp']],
    ],
  );
  assert.equal(l.rows[0].fields[0].label, 'Stufe II ab');
  assert.equal(l.rows[0].fields[0].aria, 'Regelwatt: Stufe II ab');
  assert.deepEqual(
    l.adapt.map(f => f.key),
    ['hrWarmupMinutes', 'tempRef', 'tempShiftWatt', 'tempShiftHr'],
  );
  assert.deepEqual(
    l.timing.map(f => f.key),
    ['riseSeconds', 'fallSeconds', 'minSeconds', 'gapSeconds', 'resendSeconds'],
  );
  assert.equal(l.keys.length, 9 + 4 + 5);
  assert.deepEqual(l.specs.watt2, {
    min: 30,
    max: 450,
    step: 5,
    def: 180,
    label: 'Regelwatt Stufe II',
    unit: 'W',
  });
  assert.deepEqual(l.chains, [
    ['watt2', 'watt3'],
    ['hr2', 'hr3'],
    ['temp2', 'temp3'],
  ]);
});

test('paramLayout: eine Stufe ohne Schwellen, nur Watt ohne Raum-Anpassung, Power-Taste egal', () => {
  const one = paramLayout(control({levels: ['An']}));
  assert.deepEqual(one.rows, []);
  assert.deepEqual(one.columns, []);
  assert.deepEqual(one.adapt, []);
  assert.equal(one.timing.length, 5);
  const watt = paramLayout(control({signals: ['power']}));
  assert.deepEqual(
    watt.rows.map(r => r.key),
    ['power'],
  );
  assert.deepEqual(watt.adapt, []);
  const four = paramLayout(control({levels: ['Aus', 'Leise', 'Mittel', 'Stark']}));
  assert.deepEqual(four.columns, ['Leise ab', 'Mittel ab', 'Stark ab', 'Hysterese']);
  assert.equal(paramLayout(control({powerButton: false})).key, paramLayout(control()).key);
  assert.notEqual(four.key, paramLayout(control()).key);
});

test('Feldprüfung: Zahl, Bereich, Schritt; Komma; Anzeige', () => {
  const l = paramLayout(control());
  assert.equal(rangeText(l.specs.watt2), '30–450 W, Schritt 5');
  assert.equal(rangeText(l.specs.tempRef), '10,0–30,0 °C, Schritt 0,5');
  assert.equal(fieldError('', l.specs.watt2), 'Zahl eingeben');
  assert.equal(fieldError('abc', l.specs.watt2), 'Zahl eingeben');
  assert.equal(fieldError('20', l.specs.watt2), '30–450 W');
  assert.equal(fieldError('183', l.specs.watt2), 'Schritt 5');
  assert.equal(fieldError('185', l.specs.watt2), null);
  assert.equal(fieldError('22,5', l.specs.temp2), null);
  assert.equal(fieldError('22.3', l.specs.temp2), 'Schritt 0,5');
  assert.equal(parseValue(' 22,5 '), 22.5);
  assert.ok(Number.isNaN(parseValue('')));
  assert.equal(sameValue('180', 180), true);
  assert.equal(sameValue('180', undefined), false);
  assert.equal(inputValue(22.5), '22.5');
  assert.equal(inputValue(undefined), '');
  assert.equal(displayValue('22.5', l.specs.temp2), '22,5');
  assert.equal(displayValue('', l.specs.temp2), '—');
});

test('applyEdit/pruneEdits: gleich dem gespeicherten Wert ist keine Änderung', () => {
  let e = applyEdit({}, 'watt2', '185', 180);
  assert.deepEqual(e, {watt2: '185'});
  e = applyEdit(e, 'watt2', '180', 180);
  assert.deepEqual(e, {});
  // anderer Browser hat denselben Wert gespeichert → Änderung erledigt
  assert.deepEqual(pruneEdits({watt2: '185', hr2: '150'}, {watt2: 185, hr2: 140}), {hr2: '150'});
});

test('formStatus: Änderungen, Fehler, Kettenfehler mit Eingang, Sperre und Arbeit', () => {
  const l = paramLayout(control());
  const clean = formStatus({}, SETTINGS, l);
  assert.equal(clean.canSave, false);
  assert.equal(clean.canDiscard, false);
  assert.equal(clean.reason, 'Keine Änderungen');
  assert.equal(clean.summary, '');

  const ok = formStatus({watt2: '185', riseSeconds: '15'}, SETTINGS, l);
  assert.deepEqual(ok.dirty, ['watt2', 'riseSeconds']);
  assert.equal(ok.canSave, true);
  assert.equal(ok.summary, '2 Änderungen nicht übernommen');

  const bad = formStatus({watt2: '183'}, SETTINGS, l);
  assert.deepEqual(bad.errors, {watt2: 'Schritt 5'});
  assert.equal(bad.canSave, false);
  assert.equal(bad.canDiscard, true);
  assert.equal(bad.reason, 'Markierte Felder prüfen');

  const chain = formStatus({watt2: '260'}, SETTINGS, l);
  assert.deepEqual(chain.chain, {
    error: 'Regelwatt: Die Schwelle für Stufe II muss kleiner als Stufe III sein.',
    keys: ['watt2', 'watt3'],
  });
  assert.equal(chain.canSave, false);
  // beide geändert und wieder aufsteigend: gültig
  assert.equal(formStatus({watt2: '260', watt3: '300'}, SETTINGS, l).canSave, true);

  const locked = formStatus({watt2: '185'}, SETTINGS, l, {
    lock: 'Keine aktuellen Live-Daten – Steuerung gesperrt.',
  });
  assert.equal(locked.canSave, false);
  assert.match(locked.reason, /Keine aktuellen Live-Daten/);
  const busy = formStatus({watt2: '185'}, SETTINGS, l, {busy: true});
  assert.equal(busy.canSave, false);
  assert.equal(busy.canDiscard, false);
  // Felder, die es nicht (mehr) gibt, zählen nicht
  assert.deepEqual(formStatus({watt4: '300'}, SETTINGS, l).dirty, []);
});

test('planSave: Reihenfolge aus orderSettingWrites (erst Absenkungen, dann Anhebungen von oben)', () => {
  const l = paramLayout(control());
  const p = planSave({watt2: '260', watt3: '300', hysteresisWatt: '25'}, SETTINGS, l);
  assert.ok(p.ok);
  assert.deepEqual(p.order, ['watt3', 'watt2', 'hysteresisWatt']);
  assert.deepEqual(p.changes, {watt2: 260, watt3: 300, hysteresisWatt: 25});
  assert.equal(p.names.watt2, 'Regelwatt Stufe II');
  assert.equal(p.labels.watt2, 'Regelwatt Stufe II 260 W');
  const down = planSave({watt2: '100', watt3: '150'}, SETTINGS, l);
  assert.deepEqual(down.order, ['watt2', 'watt3']);
  const t = planSave({tempRef: '21,5'}, SETTINGS, l);
  assert.equal(t.labels.tempRef, 'Bezugstemperatur 21,5 °C');
  assert.deepEqual(planSave({watt2: '183'}, SETTINGS, l), {
    ok: false,
    error: 'Regelwatt Stufe II: Schritt 5',
    keys: ['watt2'],
  });
  assert.equal(planSave({watt2: '260'}, SETTINGS, l).ok, false);
  assert.equal(planSave({}, SETTINGS, l).error, 'Keine Änderungen');
});

test('saveMessage: alles, Teilerfolg, nichts', () => {
  const l = paramLayout(control());
  const p = planSave({watt2: '185', hr2: '145'}, SETTINGS, l);
  assert.ok(p.ok);
  assert.deepEqual(saveMessage(['watt2', 'hr2'], null, '', p), {
    text: 'Gespeichert: Regelwatt Stufe II 185 W, Puls Stufe II 145 bpm',
    tone: 'ok',
    list: 'Regelwatt Stufe II 185 W, Puls Stufe II 145 bpm',
  });
  assert.equal(
    saveMessage(['watt2'], 'hr2', 'Einstellung nicht gespeichert: voll', p).text,
    'Gespeichert: Regelwatt Stufe II 185 W. Fehler bei Puls Stufe II: Einstellung nicht gespeichert: voll',
  );
  assert.deepEqual(saveMessage([], 'watt2', 'Server nicht erreichbar', p), {
    text: 'Fehler bei Regelwatt Stufe II: Server nicht erreichbar',
    tone: 'crit',
    list: '',
  });
});

test('ALTFEHLER C8: geänderte Stufen verwerfen Eingaben nicht still – gültige bleiben, der Rest wird gemeldet', () => {
  const before = paramLayout(control());
  const after = paramLayout(control({levels: ['Stufe I', 'Stufe II']}));
  const edits = {watt2: '200', watt3: '300', hr2: 'x', riseSeconds: '20', fallSeconds: '45'};
  const r = carryEdits(edits, before, after, SETTINGS);
  assert.deepEqual(r.edits, {watt2: '200', riseSeconds: '20'});
  assert.deepEqual(r.kept, ['watt2', 'riseSeconds']);
  assert.deepEqual(r.dropped, [
    {key: 'watt3', label: 'Regelwatt Stufe III', why: 'entfällt'},
    {key: 'hr2', label: 'Puls Stufe II', why: 'ungültig'},
  ]);
  assert.deepEqual(carryMessage(r), {
    text: 'Stufen oder Eingänge geändert – 2 Änderungen behalten, verworfen: Regelwatt Stufe III (entfällt), Puls Stufe II (ungültig)',
    tone: 'warn',
  });
  // Wert passt nicht mehr in den neuen Bereich (vier → drei Stufen: oberste Schwelle ab 50 W)
  const big = carryEdits(
    {watt3: '30'},
    paramLayout(control({levels: ['A', 'B', 'C', 'D']})),
    before,
    SETTINGS,
  );
  assert.deepEqual(big.kept, []);
  assert.equal(big.dropped[0].why, 'ungültig');
  // nur behalten → ruhige Meldung; nichts offen → keine Meldung
  assert.deepEqual(carryMessage(carryEdits({watt2: '200'}, before, after, SETTINGS)), {
    text: 'Stufen oder Eingänge geändert – 1 Änderung behalten',
    tone: '',
  });
  assert.equal(carryMessage(carryEdits({}, before, after, SETTINGS)), null);
  assert.equal(
    carryMessage(carryEdits({watt2: '180'}, before, after, SETTINGS)),
    null,
    'gleich gespeichert: still',
  );
  // Rückkehr auf die Seite mit Entwurf
  assert.equal(
    carryMessage(carryEdits({hr2: '150'}, before, before, SETTINGS), 'Eingaben von vorhin').text,
    'Eingaben von vorhin – 1 Änderung behalten',
  );
});

test('savedValues: gerade gespeicherte Werte gelten, bis der Stand sie bringt (höchstens 15 s)', () => {
  const pending = {watt2: {value: 185, at: 1000}};
  let r = savedValues(SETTINGS, pending, 2000);
  assert.equal(r.values.watt2, 185);
  assert.deepEqual(r.pending, pending);
  r = savedValues({...SETTINGS, watt2: 185}, pending, 2500);
  assert.equal(r.values.watt2, 185);
  assert.deepEqual(r.pending, {});
  r = savedValues(SETTINGS, pending, 1000 + PENDING_MS + 1);
  assert.equal(r.values.watt2, 180);
  assert.deepEqual(r.pending, {});
  assert.deepEqual(savedValues(null, {}, 0).values, {});
});

test('stepValue/atLimit: −/+ auf dem Raster, in den Grenzen, Start beim gespeicherten Wert', () => {
  const l = paramLayout(control());
  assert.equal(stepValue('180', 1, l.specs.watt2), '185');
  assert.equal(stepValue('180', -1, l.specs.watt2), '175');
  assert.equal(stepValue('183', 1, l.specs.watt2), '185');
  assert.equal(stepValue('183', -1, l.specs.watt2), '180');
  assert.equal(stepValue('450', 1, l.specs.watt2), '450');
  assert.equal(stepValue('30', -1, l.specs.watt2), '30');
  assert.equal(stepValue('9999', -1, l.specs.watt2), '450');
  assert.equal(stepValue('22.5', 1, l.specs.temp2), '23');
  assert.equal(stepValue('', 1, l.specs.temp2, 22), '22.5');
  assert.equal(stepValue('', -1, l.specs.temp2), String(l.specs.temp2.def - 0.5));
  assert.equal(stepValue('0', 1, l.specs.tempShiftHr), '0.5');
  assert.equal(atLimit('30', -1, l.specs.watt2), true);
  assert.equal(atLimit('30', 1, l.specs.watt2), false);
  assert.equal(atLimit('450', 1, l.specs.watt2), true);
  assert.equal(atLimit('', 1, l.specs.watt2), false);
});

// ---------- Steuerprotokoll ----------

test('actionLabel: Stufen, Parameter, neue Aktionen, unbekannte unverändert', () => {
  const l = paramLayout(control());
  assert.equal(actionLabel('manual_2', LEVELS), 'Stufe II gesendet');
  assert.equal(actionLabel('manual_3', ['Aus', 'Leise', 'Stark']), 'Stark gesendet');
  assert.equal(actionLabel('manual_4', null), 'Stufe IV gesendet');
  assert.equal(actionLabel('Einstellung watt2', LEVELS, l.specs), 'Parameter Regelwatt Stufe II');
  assert.equal(actionLabel('Einstellung watt5', LEVELS, l.specs), 'Parameter watt5');
  assert.equal(actionLabel('Einstellung riseSeconds'), 'Parameter Hochregeln nach');
  assert.equal(actionLabel('Einstellungen importiert'), 'Einstellungen importiert');
  assert.equal(actionLabel('auto_start'), 'Automatik freigegeben');
  assert.equal(actionLabel('fan_state_on'), 'Angabe: Lüfter ist an');
  assert.equal(actionLabel('fan_state_off'), 'Angabe: Lüfter ist aus');
  assert.equal(actionLabel('fan_power_on'), 'Lüfter eingeschaltet (Klick)');
  assert.equal(actionLabel('auto_power_off'), 'Automatik: Lüfter aus');
  assert.equal(actionLabel('Komfort: zu warm'), 'Komfort: zu warm');
  assert.equal(actionLabel('toString'), 'toString', 'nur eigene Einträge');
  for (const v of Object.values(ACTION_LABELS)) assert.doesNotMatch(v, /_/);
});

test('activityRows: höchstens 30, Zeit, rot bei „Fehler…“', () => {
  const at = '2026-12-17T10:00:00.000Z';
  const items = Array.from({length: 40}, (_, i) => ({
    at,
    action: `manual_${(i % 3) + 1}`,
    status: i === 0 ? 'Fehler: Zeitüberschreitung' : 'Funkstation hat gesendet',
  }));
  const rows = activityRows(items, {levels: LEVELS});
  assert.equal(rows.length, ACTIVITY_LIMIT);
  assert.deepEqual(rows[0], {
    time: clockTime(Date.parse(at), {seconds: true}),
    label: 'Stufe I gesendet',
    status: 'Fehler: Zeitüberschreitung',
    tone: 'crit',
  });
  assert.equal(rows[1].tone, '');
  assert.deepEqual(activityRows(null), []);
  assert.equal(activityRows([{at: 'kaputt', action: 'auto_stop'}])[0].time, '—');
});
