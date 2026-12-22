// 4.5: Körpermodell (kalte Hütte, Puls-Drift, Komfort-Gedächtnis) und Rückmeldungen in Smart Auto – reine Rechnung.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  coldness,
  newDrift,
  stepDrift,
  driftPoints,
  DRIFT_MAX,
  personalShift,
  validSamples,
  learnedOverview,
  LEARNED_MAX,
  COMFORT_MEMORY,
} from '../src/body.js';
import {
  createSmartAuto,
  feelAt,
  FEEDBACK_HOLD_S,
  OFF_DELAY_COLD_S,
  OFF_DELAY_S,
  SHIFT_MAX,
} from '../src/demand.js';
import {smartPolicy, runPolicy, seriesMetrics} from '../src/replay.js';

const FTP = 260,
  HR_MAX = 200;
const at = '2026-12-21T19:00:00.000Z';

/**
 * Nachgebaute Hüttenfahrt: 6 min locker, 40 min zügig, 6 min aus. Puls folgt träge und steigt mit der Zeit.
 * @param {{t0?: number, t1?: number, work?: number, main?: number, drift?: number}} [o]
 */
function hut({t0 = 6, t1 = 11, work = 195, main = 40, drift = 0.4} = {}) {
  const out = [];
  let hr = 95;
  for (let s = 0; s < (6 + main + 6) * 60; s++) {
    const m = s / 60,
      riding = m >= 6 && m < 6 + main;
    const p = riding ? work : 115;
    hr += (60 + 0.38 * p + (riding ? Math.min(16, (m - 6) * drift) : 0) - hr) / 60;
    out.push({s, p, hr: Math.round(hr), temp: t0 + (t1 - t0) * Math.min(1, m / 30)});
  }
  return out;
}
/**
 * Fahrt durchrechnen. press: Sekunde → Richtung der Rückmeldung.
 * @param {ReturnType<typeof hut>} ride
 * @param {{press?: Record<number, -1 | 0 | 1>, samples?: any[], hr?: boolean}} [o]
 */
function drive(ride, {press = {}, samples = [], hr = true} = {}) {
  const auto = createSmartAuto({ftp: FTP, hrMax: HR_MAX, samples});
  const ring = [],
    out = [];
  for (const x of ride) {
    ring.push(x.p);
    if (ring.length > 180) ring.shift();
    const mean = (/** @type {number} */ n) =>
      ring.slice(-n).reduce((a, b) => a + b, 0) / Math.min(n, ring.length);
    if (x.s in press) auto.feedback(x.s * 1000, press[x.s], {at});
    out.push({
      s: x.s,
      ...auto.step(x.s * 1000, {
        power: mean(15),
        power3m: ring.length >= 108 ? mean(180) : null,
        hr: hr ? x.hr : null,
        temp: x.temp,
        humidity: 75,
        trust: 1,
      }),
    });
  }
  return {auto, out};
}
const firstOn = (/** @type {any[]} */ out) => {
  const i = out.findIndex(o => o.level > 0);
  return i < 0 ? null : i / 60;
};

test('Kälte: ab 20 °C zählt sie nicht, ab 10 °C voll, ohne Vertrauen in die Temperatur gar nicht', () => {
  assert.equal(coldness(24), 0);
  assert.equal(coldness(20), 0);
  assert.equal(coldness(15), 0.5);
  assert.equal(coldness(4), 1);
  assert.equal(coldness(4, 0.5), 0.5);
  assert.equal(coldness(null), 0);
  assert.equal(coldness(NaN), 0);
});

test('Hütte 6 → 11 °C, zügig: Wind kommt nach dem Warmwerden von selbst und bleibt bis zum Ausrollen', () => {
  const {out} = drive(hut());
  const on = firstOn(out);
  assert.ok(on !== null && on > 10 && on < 25, `Stufe I nach ${on} min`);
  assert.equal(Math.max(...out.map(o => o.level)), 1, 'in der Kälte reicht leichter Wind');
  const off = out.findIndex((o, i) => i > 46 * 60 && o.level === 0);
  assert.ok(
    off > 0 && off - 46 * 60 < 5 * 60,
    `nach dem Ausrollen aus nach ${((off - 46 * 60) / 60).toFixed(1)} min`,
  );
  // Vorher (4.4) blieb der Lüfter bei konstant 8 °C die ganze Fahrt aus.
  assert.ok(firstOn(drive(hut({t0: 8, t1: 8})).out) !== null, 'auch bei konstant 8 °C');
  assert.equal(firstOn(drive(hut({t0: 6, t1: 6, work: 150})).out), null, 'locker bei 6 °C: kein Wind');
});

/**
 * Gleichmäßig zügig in der kalten Hütte, nach 14 min locker – so kommt der Wind.
 * @param {{watt?: number, temp?: number, hrUntil?: number, hr?: number | null, minutes?: number}} [o]
 */
function steady({watt = 0.69 * FTP, temp = 9.5, hrUntil = Infinity, hr = 142, minutes = 60} = {}) {
  const a = createSmartAuto({ftp: FTP, hrMax: null});
  const out = [];
  let level = 0,
    beat = 105;
  for (let s = 0; s < minutes * 60; s++) {
    const easy = s < 14 * 60;
    const p = easy ? 0.52 * FTP : watt;
    if (hr !== null) beat += ((easy ? 125 : hr) - beat) / 60;
    const st = a.step(s * 1000, {
      power: p,
      power3m: s < 108 ? null : p,
      hr: hr === null || s >= hrUntil ? null : Math.round(beat),
      temp,
      humidity: 80,
      trust: 1,
      fan: level,
    });
    level = st.level;
    out.push(st);
  }
  return out;
}

test('Zügig bei 9,5 °C: Wind einige Minuten nach dem Tempowechsel – mit Puls, ohne Puls; locker nie', () => {
  for (const hr of [142, null]) {
    const on = firstOn(steady({hr}));
    assert.ok(on !== null && on >= 16 && on <= 24, `Puls ${hr}: Stufe I nach ${on} min`);
  }
  assert.equal(firstOn(steady({watt: 0.58 * FTP, hr: 126})), null, 'Grundlage: kein Wind');
});

test('Der Pulsgurt verstummt mitten in der Fahrt: Der Wind bleibt, solange weiter so getreten wird', () => {
  const cut = 36 * 60;
  const all = steady({hr: 152}),
    lost = steady({hr: 152, hrUntil: cut});
  assert.equal(lost[cut - 1].level, 1);
  assert.ok(lost[cut + 600].load > all[cut + 600].load - 3, 'Belastung fällt nicht ab');
  assert.ok(
    lost.slice(cut, cut + 20 * 60).every(o => o.level === 1),
    'kein Ausschalten, nur weil der Gurt schweigt',
  );
  // Lockerlassen wirkt weiter, auch ohne Puls.
  const a = createSmartAuto({ftp: FTP});
  for (let s = 0; s < 1800; s++) a.step(s * 1000, {power: 190, power3m: 190, hr: 155, temp: 9, trust: 1});
  const high = a.state.load;
  for (let s = 1800; s < 2700; s++) a.step(s * 1000, {power: 100, power3m: 100, hr: null, temp: 9, trust: 1});
  assert.ok(a.state.load < high - 25, `${high} → ${a.state.load}`);
});

test('In der Kälte sanft: von Aus immer erst Stufe I, Stufe II später als im warmen Raum', () => {
  const first = (/** @type {number} */ temp) => {
    const a = createSmartAuto({ftp: FTP});
    const seen = [];
    for (let s = 0; s < 1200; s++) {
      const l = a.step(s * 1000, {power: 285, power3m: 285, hr: null, temp, trust: 1}).level;
      if (l !== seen.at(-1)?.l) seen.push({l, s});
    }
    return seen.filter(x => x.l > 0);
  };
  const cold = first(9),
    warm = first(24);
  assert.equal(cold[0].l, 1);
  assert.ok(cold.length === 1 || cold[1].s - cold[0].s >= 80, 'erst wirken lassen');
  assert.ok(
    warm.some(x => x.l >= 2 && x.s < 300),
    'im warmen Raum schnell mehr',
  );
});

test('Kalter Wind kühlt aus: die Wärmebilanz wird negativ und nimmt den Wind früher zurück', () => {
  const run = (/** @type {number} */ fan, /** @type {number} */ temp) => {
    const a = createSmartAuto({ftp: FTP});
    let st;
    for (let s = 0; s < 1800; s++)
      st = a.step(s * 1000, {power: 160, power3m: 160, hr: null, temp, trust: 1, fan});
    return /** @type {import('../src/demand.js').SmartState} */ (st);
  };
  assert.ok(run(2, 8).heat < -5, 'Stufe II bei 8 °C kühlt aus');
  assert.ok(run(2, 8).demand <= run(0, 8).demand, 'echter Wind senkt den Kühlbedarf');
  assert.equal(run(2, 22).heat, run(0, 22).heat, 'im warmen Raum wie bisher');
  assert.ok(run(0, 8).heat >= 0, 'ohne Wind nie negativ');
});

test('Ausschalten in der Kälte schneller, sonst wie bisher', () => {
  const state = (/** @type {number} */ temp) => {
    const a = createSmartAuto({ftp: FTP});
    let st;
    for (let s = 0; s < 1500; s++)
      st = a.step(s * 1000, {power: 230, power3m: 230, hr: null, temp, trust: 1});
    return /** @type {import('../src/demand.js').SmartState} */ (st);
  };
  assert.equal(state(8).offDelaySeconds, OFF_DELAY_COLD_S);
  assert.equal(state(21).offDelaySeconds, OFF_DELAY_S);
});

test('Puls-Drift: gleiche Leistung, höherer Puls → mehr Kühlbedarf; Leistungswechsel täuschen nicht', () => {
  const d = newDrift();
  let bpm = 0;
  for (let s = 0; s < 1500; s++) bpm = stepDrift(d, 1, 200, 135);
  assert.ok(bpm < 0.5, 'gleich bleibender Puls: keine Drift');
  for (let s = 0; s < 1800; s++) bpm = stepDrift(d, 1, 200, 135 + s / 120);
  assert.ok(bpm > 11 && bpm < 16, `Drift ${bpm.toFixed(1)} bpm`);
  assert.ok(driftPoints(bpm) > 6);
  // Andere Leistung, anderer Puls: neues Band, kein Vergleich mit dem alten.
  const e = newDrift();
  for (let s = 0; s < 900; s++) stepDrift(e, 1, 160, 120);
  let max = 0;
  for (let s = 0; s < 900; s++) max = Math.max(max, stepDrift(e, 1, 240, 120 + 35 * (1 - Math.exp(-s / 50))));
  assert.ok(driftPoints(max) === 0, `Sprung auf 240 W: ${max.toFixed(1)} bpm`);
  // Nur der Puls fällt aus, es wird weiter getreten: Die Hitze ist noch da, die Drift verblasst langsam.
  const before = bpm;
  for (let s = 0; s < 600; s++) bpm = stepDrift(d, 1, 200, null);
  assert.ok(bpm > before * 0.75 && bpm < before, `${before.toFixed(1)} → ${bpm.toFixed(1)} bpm`);
  // Pause: klingt ab statt stehen zu bleiben.
  for (let s = 0; s < 1200; s++) bpm = stepDrift(d, 1, 0, null);
  assert.equal(driftPoints(bpm), 0);
  assert.equal(driftPoints(80), DRIFT_MAX, 'begrenzt');
  assert.equal(driftPoints(-5), 0);
});

test('Puls-Drift bringt in der Hütte früher Wind als ein ruhiger Puls', () => {
  const calm = drive(hut({t0: 5, t1: 5, work: 180, drift: 0})).out,
    hot = drive(hut({t0: 5, t1: 5, work: 180, drift: 0.9})).out;
  assert.ok(Math.max(...hot.map(o => o.drift)) > 5);
  assert.ok((firstOn(hot) ?? 99) < (firstOn(calm) ?? 99));
});

test('„Zu warm“ wirkt sofort: beendet das Aufwärmen, eine Stufe mehr, bleibt', () => {
  const {out, auto} = drive(hut(), {press: {600: 1}});
  assert.equal(out[599].phase, 'Aufwärmen ohne Wind');
  assert.equal(out[599].level, 0);
  assert.equal(out[600].level, 1, 'im selben Schritt');
  assert.match(out[600].reason, /^„Zu warm“ gemeldet → I/);
  for (let s = 600; s < 45 * 60; s++) assert.ok(out[s].level >= 1, `Sekunde ${s}: wieder aus`);
  assert.equal(auto.samples.length, 1);
  assert.equal(auto.samples[0].label, 'zu warm');
  assert.ok(auto.samples[0].shift > 0);
});

test('„Zu kalt“ wirkt sofort und nimmt die Stufe nicht gleich wieder zurück', () => {
  const ride = hut({t0: 12, t1: 14, work: 210});
  const plain = drive(ride).out;
  assert.ok(plain[1500].level >= 1, 'ohne Rückmeldung läuft er');
  const {out} = drive(ride, {press: {1500: -1}});
  assert.equal(out[1500].level, plain[1499].level - 1, 'sofort eine Stufe weniger');
  for (let s = 1500; s < 1500 + FEEDBACK_HOLD_S; s++) assert.ok(out[s].level <= out[1500].level);
});

test('Jede Rückmeldung ist eine Stufe – bezogen auf den Wind, der wirklich weht', () => {
  const a = createSmartAuto({ftp: FTP});
  const step = (/** @type {number} */ s) =>
    a.step(s * 1000, {power: 230, power3m: 230, hr: null, temp: 16, trust: 1});
  for (let s = 0; s < 1200; s++) step(s);
  const l = a.state.level;
  assert.ok(l >= 1);
  // Gewünscht ist l, aber der Lüfter steht noch: „zu warm“ meint zuerst l, nicht l + 1.
  assert.deepEqual((({from, to}) => ({from, to}))(a.feedback(1200_000, 1, {fan: 0, at})), {from: 0, to: l});
  // Grenzen: höher als III und tiefer als Aus geht nicht.
  for (let i = 0; i < 4; i++) a.feedback(1201_000 + i * 1000, 1, {at});
  assert.equal(a.step(1206_000, {power: 230, power3m: 230, hr: null, temp: 16}).level, 3);
  assert.equal(a.feedback(1207_000, 1, {at}).limit, true);
  for (let i = 0; i < 3; i++) a.feedback(1210_000 + i * 1000, -1, {at});
  assert.equal(a.feedback(1215_000, -1, {at}).limit, true);
  assert.equal(a.step(1216_000, {power: 230, power3m: 230, hr: null, temp: 16}).level, 0);
  assert.ok(a.samples.every(x => Math.abs(x.shift) <= SHIFT_MAX));
});

test('Gemerkt für die nächste Fahrt: gleiche Lage früher Wind, Sommer fast unverändert', () => {
  // Zügig, aber so kalt, dass Smart Auto ohne Gelerntes lange wartet.
  const ride = hut({t0: 4, t1: 6, work: 185});
  const first = drive(ride, {press: {720: 1}});
  const plain = drive(ride).out,
    next = drive(ride, {samples: [...first.auto.samples]}).out;
  assert.ok(
    /** @type {number} */ (firstOn(next)) < (firstOn(plain) ?? 52) - 4,
    `gelernt ${firstOn(next)} min, sonst ${firstOn(plain)} min`,
  );
  const cold = drive(hut({t0: 11, t1: 13}), {press: {1500: -1}}).auto.samples;
  assert.ok(cold[0].shift < -10);
  assert.ok(Math.abs(personalShift(cold, {temp: 26, load: 50})) < 2, '26 °C ist eine andere Lage');
  assert.ok(personalShift(cold, {temp: 12, load: 50}) < -6);
});

test('Komfort-Gedächtnis: neu schlägt alt, „passt“ bestätigt, begrenzt; zweimal kurz nacheinander zählt einmal', () => {
  const s = (/** @type {number} */ shift, /** @type {any} */ label) => ({
    at,
    temp: 8,
    load: 50,
    shift,
    label,
  });
  const now = {temp: 8, load: 50};
  assert.equal(personalShift([], now), 0);
  const one = personalShift([s(20, 'zu warm')], now);
  assert.ok(one > 11 && one < 14, `eine Rückmeldung zählt gut zur Hälfte (${one})`);
  assert.ok(personalShift([s(20, 'zu warm'), s(20, 'passt')], now) > one, '„passt“ macht sicherer');
  assert.ok(personalShift([s(20, 'zu warm'), s(-20, 'zu kalt')], now) < 0, 'die neuere wiegt mehr');
  assert.equal(personalShift(Array(30).fill(s(70, 'zu warm')), now), LEARNED_MAX);
  const a = createSmartAuto({ftp: FTP});
  for (let i = 0; i < 900; i++) a.step(i * 1000, {power: 200, power3m: 200, hr: null, temp: 10, trust: 1});
  a.feedback(900_000, 1, {at});
  a.feedback(960_000, 1, {at});
  assert.equal(a.samples.length, 1, 'nur der letzte Stand zählt');
  a.feedback(1200_000, 1, {at});
  assert.equal(a.samples.length, 2);
  a.feedback(1260_000, 0, {at});
  assert.equal(a.samples.at(-1)?.label, 'passt');
  a.feedback(1300_000, 1, {learn: false});
  assert.equal(a.samples.length, 3, 'ohne Lernen wird nichts gemerkt');
});

test('Gespeicherte Rückmeldungen werden geprüft und begrenzt', () => {
  const good = {at, temp: 8.5, load: 50, shift: 12, label: 'zu warm'};
  assert.deepEqual(validSamples([good, {...good, temp: null}]).length, 2);
  for (const bad of [
    null,
    1,
    {},
    {...good, at: 'gestern'},
    {...good, temp: '8'},
    {...good, load: -1},
    {...good, shift: 500},
    {...good, shift: NaN},
    {...good, label: 'x'},
  ])
    assert.deepEqual(validSamples([bad]), [], JSON.stringify(bad));
  assert.deepEqual(validSamples('kaputt'), []);
  assert.equal(validSamples(Array(100).fill(good)).length, COMFORT_MEMORY);
  assert.deepEqual(Object.keys(validSamples([{...good, extra: 1}])[0]).sort(), [
    'at',
    'label',
    'load',
    'shift',
    'temp',
  ]);
  const view = learnedOverview([good, {...good, temp: 24, shift: -10, label: 'zu kalt'}]);
  assert.deepEqual(
    view.map(v => [v.label, v.count]),
    [
      ['8–14 °C', 1],
      ['ab 20 °C', 1],
    ],
  );
  assert.ok(view[0].shift > 0 && view[1].shift < 0);
});

test('Ausblick: sagt den nächsten Wechsel voraus und verändert nichts', () => {
  const a = createSmartAuto({ftp: FTP, hrMax: HR_MAX});
  const inputs = {power: 200, power3m: 200, hr: 135, temp: 10, humidity: 75, trust: 1};
  for (let s = 0; s < 400; s++) a.step(s * 1000, inputs);
  const before = JSON.stringify(a.state);
  const f = a.forecast(399_000, inputs);
  assert.equal(JSON.stringify(a.state), before);
  let s = 400;
  while (a.step(s * 1000, inputs).level === 0 && s < 2000) s++;
  assert.ok(f, 'Wechsel in den nächsten 10 min');
  assert.equal(f?.level, 1);
  assert.ok(
    Math.abs(/** @type {number} */ (f?.inSeconds) - (s - 399)) <= 10,
    `${f?.inSeconds} s statt ${s - 399} s`,
  );
  const calm = createSmartAuto({ftp: FTP});
  for (let i = 0; i < 1200; i++) calm.step(i * 1000, {power: 120, power3m: 120, hr: null, temp: 10});
  assert.equal(calm.forecast(1200_000, {power: 120, power3m: 120, hr: null, temp: 10}), null);
});

test('Empfinden: Lage des Kühlbedarfs zum Wind, der weht', () => {
  assert.equal(feelAt(29, 0), 'warm');
  assert.equal(feelAt(5, 0), 'angenehm');
  assert.equal(feelAt(-30, 0), 'kühl');
  assert.equal(feelAt(18, 1), 'kühl');
  assert.equal(feelAt(40, 1), 'angenehm');
  assert.equal(feelAt(63, 1), 'warm');
  assert.equal(feelAt(110, 3), 'warm');
});

test('Neue Fahrt: Rückmeldung und Puls-Vergleich beginnen neu, Gelerntes bleibt', () => {
  const {auto} = drive(hut(), {press: {600: 1}});
  const t0 = 52 * 60_000;
  for (let s = 0; s < 400; s++) auto.step(t0 + s * 1000, {power: 0, hr: 90, temp: 8, trust: 1});
  const st = auto.step(t0 + 401_000, {power: 150, hr: 100, temp: 8, trust: 1});
  assert.deepEqual([st.level, st.moment, st.drift], [0, 0, 0]);
  assert.equal(auto.samples.length, 1);
  assert.equal(st.phase, 'Aufwärmen ohne Wind');
});

test('Intervalle in der Kälte: keine Hektik, der Lüfter geht zwischendurch nicht aus', () => {
  const trace = [];
  let hr = 95;
  for (let s = 0; s < 3000; s++) {
    const k = s - 600;
    const p = k < 0 ? 150 : k < 2100 && k % 420 < 240 ? 275 : 125;
    hr += (60 + 0.38 * p - hr) / 60;
    trace.push({at: s * 1000, power: p, heartRate: Math.round(hr), temperature: 8, humidity: 75});
  }
  const out = runPolicy(trace, smartPolicy({ftp: FTP, hrMax: HR_MAX}));
  const m = seriesMetrics(out, trace, {labels: ['Stufe I', 'Stufe II', 'Stufe III'], ftp: FTP});
  assert.equal(m.quickReversals, 0);
  assert.ok(m.changes <= 12, `${m.changes} Wechsel`);
  const on = out.findIndex(o => /** @type {number} */ (o.level) > 0);
  assert.ok(on > 0);
  assert.ok(
    out.slice(on, 2600).every(o => /** @type {number} */ (o.level) >= 1),
    'kein Aus zwischen den Intervallen',
  );
});

test('Wiedergabe rechnet Rückmeldungen und das damals Gelernte mit', () => {
  const trace = hut().map(x => ({
    at: x.s * 1000,
    power: x.p,
    heartRate: x.hr,
    temperature: x.temp,
    humidity: 75,
  }));
  const on = (/** @type {any} */ o) =>
    runPolicy(trace, smartPolicy({ftp: FTP, hrMax: HR_MAX, ...o})).findIndex(p => (p.level ?? 0) > 0) / 60;
  const plain = on({});
  assert.ok(Math.abs(on({feedback: [{at: 600_000, dir: 1}]}) - 10) < 0.1, 'Wind genau beim Druck');
  assert.ok(on({smart: {memory: [[7.5, 46, 25]]}}) < plain - 3, 'mit Gelerntem früher');
});

test('Kalte Hütte bleibt kalt: „zu warm“ löst dort keinen Mindestwind für warme Räume aus', () => {
  const {out} = drive(hut({t0: 8, t1: 8}), {press: {600: 1, 620: 1}});
  assert.equal(out[620].level, 2);
  assert.ok(out.every(o => !o.warmFloor));
});
