// 3.3: Smart Auto – Szenarien aus dem Plan als reine Rechnung (ohne Funk).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSmartAuto,
  warmupMinutes,
  effort,
  roomShift,
  stillAirCapacity,
  HEAT,
  WARM_FLOOR_TEMP,
} from '../src/demand.js';
import {seriesMetrics, rollingPower} from '../src/replay.js';

const FTP = 250;
/**
 * Fahrt sekundenweise: watt(s) liefert die Leistung, Puls folgt träge (τ 40 s). Ergebnis je Sekunde.
 * @param {(s: number) => number} watt
 * Raumtemperatur fest oder als Verlauf temp(s) (Heizung an).
 * @param {{seconds: number, temp: number | ((s: number) => number), humidity?: number, trust?: number,
 *   missing?: (s: number) => boolean, settings?: object}} o
 */
function simulate(watt, {seconds, temp, humidity = 50, trust = 1, missing = () => false, settings = {}}) {
  const smart = createSmartAuto({ftp: FTP, settings});
  const trace = [];
  let hr = 85;
  for (let s = 0; s < seconds; s++) {
    const w = watt(s);
    hr += (85 + w * 0.22 - hr) / 40;
    trace.push({
      at: s * 1000,
      power: missing(s) ? null : w,
      heartRate: missing(s) ? null : Math.round(hr),
      temperature: typeof temp === 'function' ? temp(s) : temp,
    });
  }
  const p15 = rollingPower(trace, 15),
    p3m = rollingPower(trace, 180);
  const out = trace.map((p, i) => {
    const st = smart.step(p.at, {
      power: p15[i],
      power3m: p3m[i],
      hr: p.heartRate,
      temp: p.temperature,
      humidity,
      trust,
    });
    return {at: p.at, ...st};
  });
  return {trace, out};
}
const firstOn = out => out.find(o => o.level > 0)?.at ?? null;

test('Aufwärmdauer stufenlos nach Raumtemperatur (Stützstellen aus dem Plan)', () => {
  assert.ok(warmupMinutes(8) >= 10 && warmupMinutes(8) <= 15);
  assert.ok(warmupMinutes(14) >= 7 && warmupMinutes(14) <= 10);
  assert.ok(warmupMinutes(17.5) >= 4 && warmupMinutes(17.5) <= 7);
  assert.ok(warmupMinutes(20.5) >= 2 && warmupMinutes(20.5) <= 4);
  assert.equal(warmupMinutes(22), 0);
  assert.equal(warmupMinutes(null), 5);
  assert.ok(warmupMinutes(15) < warmupMinutes(13), 'kälter → länger');
});

test('Belastung zählt einmal: das Stärkere aus Leistung und Puls, kurze Spitzen fallen weg', () => {
  const both = effort({power: 260, power3m: 260, hr: 165}, {ftp: FTP});
  const powerOnly = effort({power: 260, power3m: 260, hr: null}, {ftp: FTP});
  const hrOnly = effort({power: null, hr: 165}, {ftp: FTP});
  assert.equal(both, Math.max(/** @type {number} */ (powerOnly), /** @type {number} */ (hrOnly)));
  assert.equal(effort({power: null, hr: null}), null);
  // 15-s-Spitze auf 400 W bei 3-min-Mittel 150 W zählt gedämpft, nicht voll.
  assert.ok(/** @type {number} */ (effort({power: 400, power3m: 150}, {ftp: FTP})) <= 0.8 * 1.2 + 1e-9);
  assert.equal(roomShift(30, 80, 0), 0, 'ohne Vertrauen kein Raumeinfluss');
  assert.ok(roomShift(26, 70, 1) > roomShift(26, 50, 1), 'Feuchte ab 60 % zählt');
});

test('10 °C, locker (55 % FTP): Lüfter bleibt aus – keine Funkbefehle', () => {
  const {out} = simulate(() => 0.55 * FTP, {seconds: 45 * 60, temp: 10});
  assert.equal(firstOn(out), null, `Kühlbedarf am Ende ${out.at(-1).demand} %`);
  assert.equal(out[60].phase, 'Aufwärmen ohne Wind');
});

test('10 °C, hart (105 % FTP): Kühlung kommt – früher als die volle Aufwärmzeit', () => {
  const {out} = simulate(s => (s < 120 ? 150 : 1.05 * FTP), {seconds: 40 * 60, temp: 10});
  const on = firstOn(out);
  assert.ok(on !== null, 'Kühlung wird angefordert');
  assert.ok(/** @type {number} */ (on) < warmupMinutes(10) * 60_000, `erst nach ${on / 60000} min`);
});

test('Warmer Raum (26 °C), moderat (70 % FTP): früh leichte Kühlung', () => {
  const {out} = simulate(() => 0.7 * FTP, {seconds: 20 * 60, temp: 26});
  const on = firstOn(out);
  assert.ok(on !== null && on <= 4 * 60_000, `erst nach ${on === null ? '–' : on / 60000} min`);
  assert.equal(out.find(o => o.level > 0).level, 1, 'zuerst Stufe I');
});

test('Ende im kalten Raum: kein langer Nachlauf', () => {
  const stopAt = 30 * 60;
  const {out} = simulate(s => (s < stopAt ? 1.0 * FTP : 0), {seconds: stopAt + 15 * 60, temp: 14});
  assert.ok(out[stopAt - 1].level >= 1, 'während der Fahrt gekühlt');
  const off = out.findIndex((o, i) => i >= stopAt && o.level === 0);
  assert.ok(off !== -1 && off - stopAt <= 10 * 60, `aus nach ${(off - stopAt) / 60} min`);
});

test('Intervalle (5 × 4 min hart / 3 min locker, 20 °C): keine Hektik, Pausen werden gehalten', () => {
  const watt = s => {
    const k = s - 600;
    if (k < 0) return 150;
    if (k < 5 * 420) return k % 420 < 240 ? 1.1 * FTP : 0.5 * FTP;
    return 0.5 * FTP;
  };
  const {trace, out} = simulate(watt, {seconds: 600 + 5 * 420 + 600, temp: 20});
  const m = seriesMetrics(out, trace, {labels: ['Stufe I', 'Stufe II', 'Stufe III'], ftp: FTP});
  assert.equal(m.quickReversals, 0);
  assert.ok(m.changes <= 12, `${m.changes} Wechsel`);
  const midPause = 600 + 420 + 240 + 90; // 1,5 min in die erste Pause
  assert.ok(out[midPause].level >= out[600 + 420 + 200].level - 1, 'Pause: höchstens eine Stufe runter');
});

test('Datenverlust: Zustand wird gehalten, nichts wird gelernt', () => {
  const {out} = simulate(() => 1.0 * FTP, {seconds: 30 * 60, temp: 21, missing: s => s >= 1200 && s < 1290});
  const before = out[1199].level;
  for (let s = 1200; s < 1290; s++) assert.equal(out[s].level, before);
  assert.equal(out[1250].phase, 'Datenlücke');
});

test('Komfort-Bias und persönlicher Regler verschieben den Bedarf begrenzt', () => {
  const a = createSmartAuto({ftp: FTP}),
    b = createSmartAuto({ftp: FTP, settings: {personalBias: 15}});
  let sa, sb;
  for (let s = 0; s < 600; s++) {
    sa = a.step(s * 1000, {power: 200, power3m: 200, hr: null, temp: 21, bias: -10});
    sb = b.step(s * 1000, {power: 200, power3m: 200, hr: null, temp: 21});
  }
  assert.ok(sb.demand - sa.demand >= 24 && sb.demand - sa.demand <= 26);
});

// ---------------------------------------------------------------------------------------------------------------
// 4.1: kalte Hütte, Heizung, lange Fahrten, warmer Raum

const minute = (/** @type {number} */ m) => m * 60;
const firstLevel = (out, level) => {
  const i = out.findIndex(o => o.level >= level);
  return i === -1 ? null : i / 60;
};

test('4.1: Raum wirkt unter 16 °C halb so stark weiter bis 0 °C – darüber wie bisher', () => {
  assert.equal(roomShift(16, 50, 1), -16, '16 °C unverändert');
  assert.equal(roomShift(10, 50, 1), -28);
  assert.equal(roomShift(4, 50, 1), -40);
  assert.equal(roomShift(0, 50, 1), -48);
  assert.equal(roomShift(-8, 50, 1), -48, 'unter 0 °C nicht weiter');
  assert.equal(roomShift(24, 50, 1), 16, 'warm unverändert');
  assert.equal(roomShift(35, 50, 1), 24, 'warm gedeckelt');
  for (let t = -2; t < 30; t += 0.5)
    assert.ok(roomShift(t + 0.5, 50, 1) >= roomShift(t, 50, 1), `monoton bei ${t} °C`);
  assert.equal(roomShift(4, 50, 0.5), -20, 'halbes Vertrauen, halber Einfluss');
});

test('4.1: ruhende Luft führt im Kalten viel ab, ab 20 °C nichts', () => {
  assert.equal(stillAirCapacity(20, 1), 0);
  assert.equal(stillAirCapacity(26, 1), 0);
  assert.ok(Math.abs(stillAirCapacity(4, 1) - 0.32) < 1e-9);
  assert.equal(stillAirCapacity(-10, 1), 0.4, 'gedeckelt');
  assert.equal(stillAirCapacity(4, 0), 0, 'ohne Vertrauen: wie neutral (eher mehr Wind)');
  assert.equal(stillAirCapacity(null, 1), 0);
});

test('4.1: Hütte bei 4 °C, Grundlage (70 % FTP, 1 h): kein Wind', () => {
  const {out} = simulate(() => 0.7 * FTP, {seconds: minute(60), temp: 4});
  assert.equal(firstOn(out), null, `Kühlbedarf am Ende ${out.at(-1).demand} %`);
});

test('4.1: Hütte bei 4 °C, Schwelle (100 % FTP): erst leichter Wind, stark erst nach längerer Zeit', () => {
  const {out} = simulate(s => (s < 120 ? 150 : FTP), {seconds: minute(60), temp: 4});
  const one = firstLevel(out, 1),
    two = firstLevel(out, 2);
  assert.ok(one !== null && one < 15, `Stufe I nach ${one} min`);
  assert.equal(out.find(o => o.level > 0).level, 1, 'zuerst Stufe I');
  assert.ok(two === null || two >= 20, `Stufe II schon nach ${two} min`);
  assert.ok(!out.some(o => o.level === 3), 'nie Stufe III bei 4 °C');
});

test('4.1: Heizung an (4 → 18 °C): aus in der Kälte, Wind kommt mit der Wärme', () => {
  const heizung = (/** @type {number} */ s) => 20 - 16 * Math.exp(-s / 1200);
  const {out} = simulate(() => 0.75 * FTP, {seconds: minute(90), temp: heizung});
  const on = firstLevel(out, 1);
  assert.ok(
    out.every((o, i) => heizung(i) >= 10 || o.level === 0),
    'aus, solange die Hütte unter 10 °C ist',
  );
  assert.ok(on !== null, 'mit der Wärme kommt Wind');
  assert.ok(heizung(on * 60) > 10, `schon bei ${heizung(on * 60).toFixed(1)} °C`);
  assert.ok(out[minute(60)].room > out[minute(10)].room + 15, 'Raumeinfluss steigt mit der Temperatur');
  assert.ok(
    out.slice(minute(60)).every(o => o.level >= 1),
    'warm geworden: Wind bleibt',
  );
});

test('4.1: Wärmestau – lange Fahrt im warmen Raum bekommt mit der Zeit mehr Wind', () => {
  const {out} = simulate(() => 0.7 * FTP, {seconds: minute(60), temp: 23.9});
  const two = firstLevel(out, 2);
  assert.ok(two !== null && two >= 10 && two <= 35, `Stufe II nach ${two} min`);
  assert.ok(out[minute(5)].heat < out[minute(30)].heat, 'Wärmestau wächst');
  const steady =
    HEAT.gain * /** @type {number} */ (effort({power: 0.7 * FTP, power3m: 0.7 * FTP}, {ftp: FTP}));
  assert.ok(out.at(-1).heat <= steady + 0.1, 'höchstens der eingeschwungene Wert');
});

test('4.1: Wärmestau baut sich in Pausen ab und zählt in der Kälte erst bei harter Arbeit', () => {
  const stop = minute(40);
  const {out} = simulate(s => (s < stop ? 0.9 * FTP : 0), {seconds: stop + minute(15), temp: 20});
  const peak = out[stop - 1].heat;
  assert.ok(peak > 15, `Wärmestau ${peak}`);
  assert.ok(out.at(-1).heat < peak * 0.45, `nach 15 min Pause noch ${out.at(-1).heat}`);
  const cold = simulate(() => 0.6 * FTP, {seconds: minute(40), temp: 4}).out;
  assert.ok(cold.at(-1).heat < 12, 'locker bei 4 °C: wenig Wärmestau');
  assert.ok(cold.every(o => o.level === 0));
});

test('4.1: Wärmestau zählt die Leistung, nicht den Puls (der steigt selbst mit der Wärme)', () => {
  const a = createSmartAuto({ftp: FTP}),
    b = createSmartAuto({ftp: FTP});
  let sa, sb;
  for (let t = 0; t < minute(30); t++) {
    sa = a.step(t * 1000, {power: 150, power3m: 150, hr: 120, temp: 22});
    sb = b.step(t * 1000, {power: 150, power3m: 150, hr: 170, temp: 22});
  }
  assert.equal(sa.heat, sb.heat);
  assert.ok(sb.load > sa.load, 'der Puls zählt weiter in der Belastung');
  const hrOnly = createSmartAuto({ftp: FTP});
  let sh;
  for (let t = 0; t < minute(30); t++) sh = hrOnly.step(t * 1000, {power: null, hr: 165, temp: 22});
  assert.ok(sh.heat > 0, 'ohne Leistung zählt der Puls');
});

test('4.1: Mindestwind ab 23 °C beim Treten – auch ganz locker', () => {
  const {out} = simulate(() => 0.45 * FTP, {seconds: minute(10), temp: 23.9});
  const on = firstLevel(out, 1);
  assert.ok(on !== null && on <= 1, `Stufe I nach ${on} min`);
  assert.ok(!out.some(o => o.level > 1), 'nicht mehr als I');
  assert.equal(out.at(-1).warmFloor, true);
  assert.match(out.at(-1).reason, /Warmer Raum \(23,9 °C\)/);
  assert.equal(WARM_FLOOR_TEMP, 23);
});

test('4.1: Mindestwind – nicht im Stillstand, nicht bei kühlerem Raum, Abstand beim Abschalten', () => {
  const idle = simulate(() => 0, {seconds: minute(5), temp: 25}).out;
  assert.equal(firstOn(idle), null, 'ohne Treten kein Wind');
  const cool = simulate(() => 0.45 * FTP, {seconds: minute(10), temp: 22.5}).out;
  assert.equal(firstOn(cool), null, '22,5 °C: kein Mindestwind');
  // 23,2 °C → 22,4 °C: bleibt (Abstand 1 °C); 21,8 °C: aus.
  const temp = (/** @type {number} */ s) => (s < minute(3) ? 23.2 : s < minute(6) ? 22.4 : 21.8);
  const hyst = simulate(() => 0.45 * FTP, {seconds: minute(12), temp}).out;
  assert.equal(hyst[minute(5)].warmFloor, true, '22,4 °C: noch an');
  assert.equal(hyst[minute(7)].warmFloor, false, '21,8 °C: aus');
  assert.equal(hyst.at(-1).level, 0, 'danach wieder aus (nach der Haltezeit)');
});

test('4.1: Mindestwind folgt dem persönlichen Regler, Komfort und dem Vertrauen', () => {
  const soft = simulate(() => 0.45 * FTP, {seconds: minute(5), temp: 24, settings: {personalBias: -8}}).out;
  assert.equal(firstOn(soft), null, '„Sanft“ (−8 = 2 °C): erst ab 25 °C');
  const more = simulate(() => 0.45 * FTP, {seconds: minute(5), temp: 21.5, settings: {personalBias: 8}}).out;
  assert.ok(firstOn(more) !== null, '„Intensiv“ (+8): schon ab 21 °C');
  const unsure = simulate(() => 0.45 * FTP, {seconds: minute(5), temp: 25, trust: 0.3}).out;
  assert.equal(firstOn(unsure), null, 'unsichere Temperatur: kein Mindestwind');
  const a = createSmartAuto({ftp: FTP});
  let st;
  for (let t = 0; t < minute(3); t++) st = a.step(t * 1000, {power: 110, hr: null, temp: 24, bias: -10});
  assert.equal(st.warmFloor, false, '„zu kalt“ hebt die Grenze an');
});

test('4.1: Datenlücke hält den Wärmestau, neue Fahrt nach langer Pause beginnt kühler', () => {
  const a = createSmartAuto({ftp: FTP});
  let st;
  for (let t = 0; t < minute(30); t++) st = a.step(t * 1000, {power: 225, power3m: 225, hr: null, temp: 22});
  const before = st.heat;
  for (let t = minute(30); t < minute(31); t++) st = a.step(t * 1000, {power: null, hr: null, temp: 22});
  assert.equal(st.heat, before, 'Lücke: gehalten');
  st = a.step(minute(61) * 1000, {power: 225, power3m: 225, hr: null, temp: 22});
  assert.ok(st.heat < before * 0.2, `nach 30 min Pause noch ${st.heat}`);
});
