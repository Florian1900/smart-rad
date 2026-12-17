// 3.3: Smart Auto – Szenarien aus dem Plan als reine Rechnung (ohne Funk).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSmartAuto, warmupMinutes, effort, roomShift} from '../src/demand.js';
import {seriesMetrics, rollingPower} from '../src/replay.js';

const FTP = 250;
/**
 * Fahrt sekundenweise: watt(s) liefert die Leistung, Puls folgt träge (τ 40 s). Ergebnis je Sekunde.
 * @param {(s: number) => number} watt
 * @param {{seconds: number, temp: number, humidity?: number, trust?: number, missing?: (s: number) => boolean}} o
 */
function simulate(watt, {seconds, temp, humidity = 50, trust = 1, missing = () => false}) {
  const smart = createSmartAuto({ftp: FTP});
  const trace = [];
  let hr = 85;
  for (let s = 0; s < seconds; s++) {
    const w = watt(s);
    hr += (85 + w * 0.22 - hr) / 40;
    trace.push({
      at: s * 1000,
      power: missing(s) ? null : w,
      heartRate: missing(s) ? null : Math.round(hr),
      temperature: temp,
    });
  }
  const p15 = rollingPower(trace, 15),
    p3m = rollingPower(trace, 180);
  const out = trace.map((p, i) => {
    const st = smart.step(p.at, {power: p15[i], power3m: p3m[i], hr: p.heartRate, temp, humidity, trust});
    return {at: p.at, level: st.level, demand: st.demand, phase: st.phase};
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
