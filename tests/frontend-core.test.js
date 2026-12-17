import test from 'node:test';
import assert from 'node:assert/strict';
import {
  num,
  duration,
  zoneOf,
  zoneRanges,
  fieldValue,
  effectiveMeasurements,
  dataIssues,
  worstLevel,
  fanStage,
  bestEfforts,
  orderSettingWrites,
  volumeBuckets,
  sanitizeFields,
  niceScale,
  zoneSegments,
  fanSegments,
  lapRows,
  weekStart,
  PRESETS,
} from '../src/public/js/core.js';
import {powerZone} from '../src/analytics.js';
import {bestEfforts as serverEfforts} from '../src/insights.js';

const valid = v => ({value: v, status: 'valid'});
const snap = (over = {}) => ({
  links: {sensor: {connected: true}, fan: {connected: true}},
  devices: {
    kickr: {connected: true, available: true, fresh: true},
    sensorstation: {online: true},
    funkstation: {online: true},
    pulsePresent: true,
  },
  measurements: {power: valid(0), heartRate: valid(140), cadence: valid(90), temperature: valid(21.5)},
  ...over,
});

test('formatting never turns missing values into numbers', () => {
  assert.equal(num(0), '0');
  assert.equal(num(-0), '0');
  assert.equal(num(1250), '1250');
  assert.equal(num(3.456, 2), '3,46');
  assert.equal(num(null), '—');
  assert.equal(num(NaN), '—');
  assert.equal(num(undefined), '—');
  assert.equal(duration(0), '0:00');
  assert.equal(duration(65000), '1:05');
  assert.equal(duration(3725000), '1:02:05');
  assert.equal(duration(65000, {hours: true}), '0:01:05');
  assert.equal(duration(NaN), '—');
});

test('zones match the server model and ranges are contiguous', () => {
  for (let w = 0; w <= 700; w += 0.5) assert.equal(zoneOf(w, 270), powerZone(w, 270), `${w} W`);
  assert.equal(zoneOf(null, 270), null);
  assert.equal(zoneOf(200, null), null);
  const r = zoneRanges(270);
  assert.equal(r[0].min, 0);
  assert.equal(r[6].max, null);
  for (let i = 1; i < 7; i++) assert.equal(r[i].min, r[i - 1].max + 1);
});

test('live fields: valid 0 W, stale values and idle recording are honest', () => {
  const ctx = {m: snap().measurements, ftp: 270, weightKg: 80, now: 10_000, workout: null, analysis: null};
  assert.deepEqual([fieldValue('power', ctx).text, fieldValue('power', ctx).ok], ['0', true]);
  assert.equal(fieldValue('zone', ctx).text, 'Z1');
  assert.equal(fieldValue('pctFtp', ctx).text, '0');
  assert.equal(fieldValue('recordTime', ctx).note, '');
  assert.equal(fieldValue('recordTime', ctx).text, '—');
  const stale = {...ctx, m: {power: {value: null, status: 'stale'}}};
  assert.deepEqual(
    [fieldValue('power', stale).text, fieldValue('power', stale).ok, fieldValue('power', stale).note],
    ['—', false, 'Veraltet'],
  );
  assert.equal(fieldValue('wkg', stale).text, '—');
  const rec = {
    ...ctx,
    workout: {started_at: 4_000, stats: {avgPower: 180}},
    analysis: {
      stats: {avgPower: 181.4, workKj: 12.3},
      laps: [{number: 2, started_at: 7_000, metrics: {avgPower: 240}}],
    },
  };
  assert.equal(fieldValue('recordTime', rec).text, '0:00:06');
  assert.equal(fieldValue('lapTime', rec).text, '0:03');
  assert.equal(fieldValue('lapPower', rec).text, '240');
  assert.equal(fieldValue('avgPower', rec).text, '181');
  assert.equal(fieldValue('lapNumber', rec).text, '2');
});

test('a stalled stream hides every value instead of showing an old frame', () => {
  const m = effectiveMeasurements(snap(), true);
  for (const v of Object.values(m)) {
    assert.equal(v.value, null);
    assert.equal(v.status, 'stream');
  }
  assert.equal(effectiveMeasurements(snap(), false).power.value, 0);
  assert.equal(worstLevel(dataIssues(snap(), {streamStale: true})), 'crit');
});

test('data issues escalate trainer problems during a recording', () => {
  assert.deepEqual(dataIssues(snap()), []);
  const stale = snap({devices: {...snap().devices, kickr: {connected: true, available: true, fresh: false}}});
  assert.equal(dataIssues(stale)[0].level, 'warn');
  assert.equal(dataIssues(stale, {recording: true})[0].level, 'crit');
  const offline = snap({
    links: {sensor: {connected: false, error: 'Nicht erreichbar'}, fan: {connected: true}},
  });
  assert.deepEqual(
    dataIssues(offline).map(i => [i.area, i.level]),
    [['sensor', 'crit']],
  );
  assert.match(dataIssues(offline)[0].text, /Nicht erreichbar/);
  const noFan = snap({links: {sensor: {connected: true}, fan: {connected: false}}});
  assert.deepEqual(
    dataIssues(noFan).map(i => [i.area, i.level]),
    [['fan', 'info']],
  );
  assert.equal(
    dataIssues({...noFan, control: {autoArmed: true}})[0].level,
    'warn',
    'running automation without fan ESP is a warning',
  );
  assert.equal(dataIssues(snap(), {recordingError: 'Aufzeichnung fehlgeschlagen'})[0].level, 'crit');
  const noPulse = snap({
    measurements: {...snap().measurements, heartRate: {value: null, status: 'unavailable'}},
  });
  assert.equal(dataIssues(noPulse)[0].area, 'hr');
});

test('fan level text is parsed but never invented', () => {
  assert.equal(fanStage('Stufe I'), 1);
  assert.equal(fanStage('Stufe II'), 2);
  assert.equal(fanStage('stufe iii'), 3);
  assert.equal(fanStage('Power'), null);
  assert.equal(fanStage(null), null);
  // Seit 2.1 gibt es 1–N Stufen: „Stufe IV“ ist Stufe 4; eigene Beschriftungen kommen aus der Konfiguration.
  assert.equal(fanStage('Stufe IV'), 4);
  assert.equal(fanStage('Stufe XI'), null);
  assert.equal(fanStage('Laut', ['Leise', 'Laut']), 2);
  assert.equal(fanStage('Power umschalten', ['Leise', 'Laut']), null);
  const pts = [
    {at: 0, fanLevel: 'Stufe I'},
    {at: 1000, fanLevel: 'Stufe I'},
    {at: 2000, fanLevel: 'Stufe II'},
    {at: 3000, fanLevel: null},
    {at: 10000, fanLevel: 'Stufe II'},
    {at: 11000, fanLevel: 'Stufe II'},
  ];
  assert.deepEqual(fanSegments(pts, 3000), [
    {from: 0, to: 2000, value: 1},
    {from: 2000, to: 3000, value: 2},
    {from: 10000, to: 11000, value: 2},
  ]);
});

test('client and server best efforts are identical', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let run = 0; run < 5; run++) {
    const pts = [];
    let at = 0;
    for (let i = 0; i < 1600; i++) {
      at += rnd() < 0.02 ? 4000 : 1000;
      pts.push({at, power: rnd() < 0.01 ? null : Math.round(150 + rnd() * 250)});
    }
    assert.deepEqual(bestEfforts(pts), serverEfforts(pts));
    assert.deepEqual(bestEfforts(pts, {dense: false}), serverEfforts(pts, {dense: false}));
  }
});

test('threshold writes keep stage II strictly below stage III', () => {
  const cur = {watt2: 150, watt3: 250, hr2: 140, hr3: 160};
  assert.deepEqual(orderSettingWrites({watt2: 260, watt3: 320}, cur).order, ['watt3', 'watt2']);
  assert.deepEqual(orderSettingWrites({watt2: 100, watt3: 120}, cur).order, ['watt2', 'watt3']);
  assert.deepEqual(orderSettingWrites({watt2: 160, hysteresisWatt: 10}, cur).order, [
    'watt2',
    'hysteresisWatt',
  ]);
  assert.match(orderSettingWrites({watt2: 260}, cur).error, /kleiner/);
  assert.match(orderSettingWrites({hr2: 170, hr3: 170}, cur).error, /kleiner/);
});

test('volume buckets, field presets and scales', () => {
  const now = new Date(2026, 9, 22, 12).getTime(),
    day = 86400000;
  const items = [
    {started_at: now - day, ended_at: now - day + 3600000, analysis: {workKj: 700, tss: 60}},
    {started_at: now - 8 * day, ended_at: now - 8 * day + 1800000, analysis: {workKj: 300, tss: null}},
  ];
  const b = volumeBuckets(items, {unit: 'week', count: 4, now});
  assert.equal(b.length, 4);
  assert.equal(b.at(-1).start, weekStart(now));
  assert.equal(b.at(-1).durationMs + b.at(-2).durationMs, 5400000);
  assert.equal(
    b.reduce((a, x) => a + x.tssMissing, 0),
    1,
  );
  assert.deepEqual(sanitizeFields(['pctFtp', 'wkg', 'zone', 'recordKj']).slice(0, 4), [
    'pctFtp',
    'wkg',
    'zone',
    'recordKj',
  ]);
  assert.equal(sanitizeFields(['bogus', 'power']).length, 6);
  assert.equal(sanitizeFields(['bogus'])[0], PRESETS.endurance.fields[0]);
  const s = niceScale(0, 287, 4);
  assert.equal(s.min, 0);
  assert.ok(s.max >= 287);
  assert.equal(s.ticks.at(-1), s.max);
});

test('zone timeline and lap comparison skip gaps and missing data', () => {
  const pts = [
    {at: 0, power: 100},
    {at: 1000, power: 100},
    {at: 2000, power: 300},
    {at: 3000, power: null},
    {at: 9000, power: 300},
    {at: 10000, power: 300},
  ];
  const seg = zoneSegments(pts, 270, 3000);
  assert.deepEqual(
    seg.map(s => s.value),
    [1, 2, 5],
  );
  assert.equal(seg.at(-1).from, 9000); // 200 W = 74 % → Z2, 300 W = 111 % → Z5
  const rows = lapRows([
    {metrics: {avgPower: 200, elapsedSeconds: 60}},
    {metrics: {avgPower: 300, elapsedSeconds: 60}},
    {metrics: {avgPower: null, elapsedSeconds: 5}},
  ]);
  assert.deepEqual(
    rows.map(r => r.delta),
    [-50, 50, null],
  );
});

test('3.1: climateView zeigt Werte, Zustände mit Ton und kommt ohne Firmware 3.0 aus', async () => {
  const {climateView} = await import('../src/public/js/core.js');
  const m = (value, status = 'valid') => ({value, status});
  const v = climateView({
    firmware: '3.0.0',
    corrected: true,
    room: m(22.71),
    raw: m(25.7),
    selfHeat: m(2.99),
    humidity: m(48.4),
    operation: 'Restwärme unbekannt',
    quality: 'eingeschränkt',
    calibration: 'vorläufig',
    trust: 0.25,
  });
  assert.equal(v.room, '22,7');
  assert.equal(v.selfHeat, '2,99');
  assert.deepEqual(
    v.states.map(s => [s.label, s.tone]),
    [
      ['Betrieb', 'warn'],
      ['Messqualität', 'warn'],
      ['Kalibrierung', 'warn'],
    ],
  );
  const old = climateView(null);
  assert.equal(old.firmware, null);
  assert.equal(old.room, '—');
  assert.deepEqual(old.states, []);
  assert.equal(climateView({firmware: '3.0.0', room: m(null, 'stale')}).room, '—');
});

test('3.2: fanEvalView baut die Vergleichstabelle aus aufgezeichnet und Wiedergabe', async () => {
  const {fanEvalView} = await import('../src/public/js/core.js');
  const m = (changes, sec) => ({
    changes,
    quickReversals: 0,
    intervals: 2,
    reactionSeconds: 40,
    intervalsWithoutReaction: 1,
    secondsPerLevel: sec,
  });
  const v = fanEvalView({
    algorithm: 'klassisch',
    version: '3.0.0',
    note: 'Einstellungen dieser Einheit verwendet',
    recorded: m(4, {'Stufe I': 600, 'Stufe II': 1200}),
    replay: {klassisch: m(5, {'Stufe I': 900, Aus: 60})},
  });
  assert.equal(v.meta, 'Klassisch · SMART RAD 3.0.0');
  assert.deepEqual(v.columns, ['aufgezeichnet', 'Klassisch (Wiedergabe)']);
  assert.deepEqual(v.rows[0], ['Stufenwechsel', '4', '5']);
  assert.deepEqual(v.rows[2], ['Reaktion auf Intervalle', 'Ø 40 s · 1/2', 'Ø 40 s · 1/2']);
  assert.equal(v.rows[3][0], 'Zeit Aus', 'Aus steht vorn');
  assert.deepEqual(v.rows.at(-1), ['Zeit Stufe II', '20 min', '—']);
  assert.match(fanEvalView({recorded: m(0, {}), replay: {}, note: 'x'}).meta, /vor 3.2/);
});

test('3.3: smartPanelView – Schatten, Freigabe, Empfehlung, Fakten', async () => {
  const {smartPanelView} = await import('../src/public/js/core.js');
  const smart = {
    available: true,
    released: false,
    shadowMinutes: 5,
    shadowRequired: 20,
    personalBias: 0,
    fanPower: 'aus',
    recommendation: null,
    boostLeftSeconds: 0,
    comfort: null,
    demand: 41.6,
    load: 40,
    phase: 'Kühlen',
    level: 'Stufe I',
    warmupLeftSeconds: 0,
    next: null,
    reason: 'Kühlbedarf 42 % → Stufe I',
  };
  const shadow = smartPanelView({mode: 'Simulation', algorithm: 'klassisch', shadowLevel: 'Stufe I', smart});
  assert.equal(shadow.badge.text, 'rechnet im Schatten mit');
  assert.equal(shadow.demand, '42 %');
  assert.match(shadow.hint, /Noch 15 min Schattenbetrieb/);
  assert.equal(shadow.canChoose, false, 'während der Simulation nicht umschalten');
  assert.deepEqual(
    smartPanelView({mode: 'Simulation', algorithm: 'klassisch', simLevel: 'Stufe II', smart}).facts[2],
    ['Klassisch sendet', 'Stufe II'],
  );
  const live = smartPanelView({
    mode: 'Automatik',
    algorithm: 'smart',
    shadowLevel: 'Stufe II',
    smart: {
      ...smart,
      released: true,
      recommendation: {kind: 'power_on', text: 'Du bist aufgewärmt'},
      warmupLeftSeconds: 61,
    },
  });
  assert.deepEqual(live.recommendation, {
    text: 'Du bist aufgewärmt',
    action: 'fan_power_on',
    label: 'Lüfter einschalten',
  });
  assert.deepEqual(
    live.facts.find(f => f[0] === 'Klassisch würde'),
    ['Klassisch würde', 'Stufe II'],
  );
  assert.deepEqual(
    live.facts.find(f => f[0] === 'Aufwärmen'),
    ['Aufwärmen', 'noch 2 min'],
  );
  assert.equal(
    smartPanelView({mode: 'Manuell', smart: {...smart, available: false}}).badge.text,
    'nur mit drei Stufen',
  );
  assert.equal(smartPanelView({mode: 'Manuell'}), null);
  // 4.1: Raum, Wärmestau und Mindestwind als Fakten – nur, wenn sie etwas beitragen.
  const parts = smartPanelView({
    mode: 'Automatik',
    algorithm: 'smart',
    smart: {...smart, room: -40, heat: 12.6, warmFloor: false},
  }).facts;
  assert.deepEqual(
    parts.find(f => f[0] === 'Raum'),
    ['Raum', '-40 %'],
  );
  assert.deepEqual(
    parts.find(f => f[0] === 'Wärmestau'),
    ['Wärmestau', '+13 %'],
  );
  assert.equal(
    parts.find(f => f[0] === 'Mindestwind'),
    undefined,
  );
  const warm = smartPanelView({
    mode: 'Automatik',
    algorithm: 'smart',
    smart: {...smart, room: 15.6, heat: 0.3, warmFloor: true},
  }).facts;
  assert.deepEqual(
    warm.find(f => f[0] === 'Raum'),
    ['Raum', '+16 %'],
  );
  assert.equal(
    warm.find(f => f[0] === 'Wärmestau'),
    undefined,
    'unter 1 % nicht erwähnt',
  );
  assert.deepEqual(
    warm.find(f => f[0] === 'Mindestwind'),
    ['Mindestwind', 'warmer Raum: mindestens I'],
  );
  const neutral = smartPanelView({mode: 'Automatik', algorithm: 'smart', smart: {...smart, room: 0.2}}).facts;
  assert.equal(
    neutral.find(f => f[0] === 'Raum'),
    undefined,
    'neutraler Raum ohne Eintrag',
  );
});

test('3.4: coolbarView – angefordert vs. gesendet, Aufwärmen, Empfehlung, Tasten', async () => {
  const {coolbarView} = await import('../src/public/js/core.js');
  const smart = {
    fanPower: 'aus',
    level: 'Stufe I',
    demand: 47.4,
    reason: 'Aufwärmen ohne Wind: noch 3 min',
    warmupLeftSeconds: 170,
    next: {level: 'Stufe II', inSeconds: 12},
    recommendation: {kind: 'power_on', text: 'Du bist aufgewärmt – leichte Kühlung empfohlen'},
    boostLeftSeconds: 0,
    comfort: null,
  };
  const v = coolbarView({mode: 'Automatik', algorithm: 'smart', smart});
  assert.equal(v.stage, 'I');
  assert.equal(v.note, 'angefordert · Lüfter aus');
  assert.equal(v.bar, 47);
  assert.match(v.meta, /Smart Auto · Kühlbedarf 47 % · → II in 12 s/);
  assert.deepEqual(v.show, ['cooling_now', 'comfort_cold', 'comfort_ok', 'comfort_warm', 'boost_start']);
  assert.equal(v.recommendation.action, 'fan_power_on');
  assert.equal(v.tone, 'info');
  const classic = coolbarView({
    mode: 'Automatik',
    algorithm: 'klassisch',
    sentLevel: 'Stufe III',
    reason: 'Puls hoch',
    smart: {...smart, boostLeftSeconds: 90},
  });
  assert.deepEqual(
    [classic.stage, classic.note, classic.bar, classic.reason],
    ['III', 'gesendet', null, 'Puls hoch'],
  );
  assert.ok(classic.show.includes('boost_stop'));
  assert.equal(classic.recommendation, null, 'Empfehlungen nur von Smart Auto');
  const manual = coolbarView({mode: 'Manuell', sentLevel: null, smart});
  assert.deepEqual([manual.stage, manual.show, manual.tone], ['—', [], 'idle']);
  assert.equal(coolbarView(null), null);
  assert.equal(coolbarView({mode: 'Manuell'}, false), null, 'ohne Lüfter keine Leiste');
  // Grund nennt Kühlbedarf und nächste Stufe schon: Meta wiederholt sie nicht
  const said = coolbarView({
    mode: 'Automatik',
    algorithm: 'smart',
    smart: {...smart, reason: 'Kühlbedarf 47 % → Stufe II in 12 s'},
  });
  assert.equal(said.meta, 'Smart Auto');
});

test('3.4: Manifest ist gültiges JSON mit Start auf der Fahrt und lokalem Symbol', async () => {
  const {readFileSync} = await import('node:fs');
  const m = JSON.parse(readFileSync(new URL('../src/public/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(m.start_url, '/#/ride');
  assert.equal(m.display, 'standalone');
  assert.ok(
    m.icons.every(i => i.src.startsWith('/')),
    'nur lokale Symbole',
  );
  const svg = readFileSync(new URL('../src/public/icon.svg', import.meta.url), 'utf8');
  assert.match(svg, /^<svg /);
  assert.doesNotMatch(svg, /https?:\/\/(?!www\.w3\.org)/, 'keine externen Verweise');
});

test('Smart-Auto-Panel: freigegeben → Wechsel auch während der Fahrt, Hinweis auf Selbststart', async () => {
  const {smartPanelView} = await import('../src/public/js/core.js');
  const smart = {available: true, released: true, autoArm: true, shadowMinutes: 0, shadowRequired: 20};
  const idle = smartPanelView({mode: 'Manuell', algorithm: 'smart', smart});
  assert.match(idle.hint, /Startet von selbst, sobald du 30 s fährst/);
  const running = smartPanelView({
    mode: 'Automatik',
    algorithm: 'smart',
    smart: {...smart, autoStarted: true},
  });
  assert.equal(running.canChoose, true);
  assert.match(running.hint, /Von selbst gestartet/);
});

test('Smart Auto schaltet selbst: Hinweise, Lüfterzustand mit Herkunft, Korrektur in der Kühlleiste', async () => {
  const {smartPanelView, coolbarView, fanStateText} = await import('../src/public/js/core.js');
  const base = {available: true, released: true, autoArm: false, shadowMinutes: 0, shadowRequired: 20};
  const c = (/** @type {any} */ smart, over = {}) => ({
    mode: 'Automatik',
    algorithm: 'smart',
    powerButton: true,
    smart: {...base, ...smart},
    ...over,
  });
  assert.match(smartPanelView(c({fanPower: 'an'})).hint, /schaltet den Lüfter selbst ein und aus/);
  assert.match(smartPanelView(c({fanPower: 'unbekannt'})).hint, /Lüfterzustand unbekannt/);
  assert.match(smartPanelView(c({fanPower: 'an', autoPower: false})).hint, /Empfehlung/);
  assert.match(smartPanelView(c({fanPower: 'an'}, {powerButton: false})).hint, /ohne Power-Taste/);
  assert.equal(smartPanelView(c({fanPower: 'unbekannt'})).fanUnknown, true);
  assert.equal(smartPanelView(c({fanPower: 'an'})).autoPower, true);
  assert.match(
    smartPanelView({
      mode: 'Manuell',
      algorithm: 'smart',
      powerButton: true,
      smart: {...base, autoArm: true, autoSuppressed: true},
    }).hint,
    /Selbststart pausiert/,
  );
  assert.equal(fanStateText({fanPower: 'aus', fanPowerSource: 'Nutzer'}), 'aus · von dir');
  assert.equal(fanStateText({fanPower: 'an', fanPowerSource: 'Annahme'}), 'an · angenommen');
  assert.equal(fanStateText({fanPower: 'unbekannt', fanPowerSource: 'Automatik'}), 'unbekannt');
  assert.equal(fanStateText(null), '—');
  const unknown = coolbarView(c({fanPower: 'unbekannt', level: 'Stufe I'}));
  assert.deepEqual(unknown.show.slice(-2), ['fan_state_on', 'fan_state_off']);
  assert.ok(!coolbarView(c({fanPower: 'an', level: 'Stufe I'})).show.includes('fan_state_on'));
  assert.ok(!coolbarView(c({fanPower: 'unbekannt'}, {powerButton: false})).show.includes('fan_state_on'));
  assert.equal(coolbarView(c({fanPower: 'aus', powerBusy: true})).note, 'Lüfter wird geschaltet');
  assert.equal(
    coolbarView({mode: 'Manuell', powerButton: true, smart: {...base, fanPower: 'unbekannt'}}).show.length,
    0,
  );
});

test('Vollbild: wichtigstes Problem zuerst kritisch, dann Warnung; Hinweise zählen nicht', async () => {
  const {topIssue} = await import('../src/public/js/core.js');
  assert.equal(topIssue([]), null);
  assert.equal(topIssue([{level: 'info', area: 'fan', text: 'Funkstation'}]), null);
  assert.deepEqual(
    topIssue([
      {level: 'warn', area: 'hr', text: 'Kein gültiges Pulssignal'},
      {level: 'info', area: 'fan', text: 'Funkstation'},
      {level: 'crit', area: 'recording', text: 'Speichern fehlgeschlagen'},
    ]),
    {tone: 'crit', text: 'Speichern fehlgeschlagen', more: 1},
  );
});

test('Uhrzeit: feste Formatierer liefern dasselbe wie toLocaleTimeString', async () => {
  const {clockTime} = await import('../src/public/js/core.js');
  const t = new Date(2026, 11, 17, 7, 5, 9).getTime();
  assert.equal(clockTime(t), '07:05');
  assert.equal(clockTime(t, {seconds: true}), '07:05:09');
  assert.equal(clockTime(Number.NaN), '—');
});
