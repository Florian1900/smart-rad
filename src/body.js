// @ts-check
// 4.5: Körpermodell für Smart Auto. Reine Rechnung ohne Uhr, Store oder Funk. Drei Bausteine, die demand.js nutzt:
//
// 1. Wärmebilanz in der Kälte: Wind kühlt einen kalten Raum viel stärker als einen warmen. Was der Lüfter gerade
//    wirklich bläst, zählt deshalb mit – zu viel Wind kühlt aus, zu wenig staut Wärme.
// 2. Puls-Drift: Steigt der Puls bei gleicher Leistung, pumpt das Herz zusätzliches Blut zum Kühlen in die Haut.
//    Das ist das deutlichste Hitzezeichen ohne Körperfühler. Verglichen wird nur mit derselben Leistung in
//    derselben Fahrt.
// 3. Komfort-Gedächtnis: Jede Rückmeldung („zu kalt“, „passt“, „zu warm“) ist eine Messung, wie viel Wind DIR bei
//    dieser Temperatur und Belastung recht ist. Ähnliche Lagen zählen viel, fremde kaum, neue mehr als alte.

const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) =>
  Math.min(hi, Math.max(lo, v));
const finite = (/** @type {unknown} */ v) => typeof v === 'number' && Number.isFinite(v);

/** Ab dieser Raumtemperatur (°C) gilt der Raum nicht mehr als kalt; COLD_SPAN darunter voll kalt. */
export const COLD_FROM = 20;
export const COLD_SPAN = 10;
/**
 * Wie viel Anstrengung (0…1) der Wind je Stufe in einem kalten Raum zusätzlich abführt. Index = Stufe (0 = Aus).
 */
export const WIND = Object.freeze([0, 0.35, 0.55, 0.7]);

/**
 * Wie kalt ist der Raum für den Körper? 0 = ab 20 °C, 1 = 10 °C und darunter. Ohne vertrauenswürdige Temperatur 0.
 * @param {number | null | undefined} temp
 * @param {number} [trust] 0…1
 */
export function coldness(temp, trust = 1) {
  if (!finite(temp)) return 0;
  return clamp((COLD_FROM - /** @type {number} */ (temp)) / COLD_SPAN, 0, 1) * clamp(trust, 0, 1);
}

// ---------- Puls-Drift ----------
/** So lange muss die Leistung gleich bleiben, bis der Puls zu ihr passt (s). */
export const DRIFT_SETTLE_S = 240;
/** Breite eines Leistungsbands (W) und erlaubte Abweichung, bevor ein neues beginnt. */
const BAND_W = 25;
const BAND_SLACK_W = 20;
/** Unter dieser Leistung wird nicht verglichen (W). */
const DRIFT_MIN_W = 80;
/** Fällt der Puls beim Treten aus, verblasst die Drift nur so langsam (s). */
const DRIFT_HOLD_TAU_S = 90 * 60;
/** So viel Anstieg gilt noch als normal (bpm), danach Prozentpunkte Kühlbedarf je bpm, höchstens DRIFT_MAX. */
const DRIFT_FREE_BPM = 5;
const DRIFT_PER_BPM = 1.2;
export const DRIFT_MAX = 15;

/**
 * @typedef {{power: number | null, hr: number | null, band: number | null, bandSeconds: number,
 *   low: Record<string, number>, bpm: number}} Drift low: niedrigster Puls je Leistungsband in dieser Fahrt
 */
/** @returns {Drift} */
export const newDrift = () => ({power: null, hr: null, band: null, bandSeconds: 0, low: {}, bpm: 0});

/**
 * Einen Schritt weiterrechnen (verändert d). Ohne Treten klingt die Drift ab; fällt nur der Puls aus, bleibt sie
 * lange stehen – die Hitze ist ja noch da.
 * @param {Drift} d
 * @param {number} dt Sekunden
 * @param {number | null | undefined} power
 * @param {number | null | undefined} hr
 * @returns {number} Puls-Anstieg bei gleicher Leistung (bpm)
 */
export function stepDrift(d, dt, power, hr) {
  const riding = finite(power) && /** @type {number} */ (power) >= DRIFT_MIN_W;
  if (!riding || !finite(hr)) {
    d.bandSeconds = 0;
    d.hr = null; // nach der Lücke frisch mitteln
    d.bpm *= Math.exp(-dt / (riding ? DRIFT_HOLD_TAU_S : 300));
    return d.bpm;
  }
  const k = 1 - Math.exp(-dt / 60);
  const p = /** @type {number} */ (power),
    h = /** @type {number} */ (hr);
  d.power = d.power === null ? p : d.power + (p - d.power) * k;
  d.hr = d.hr === null ? h : d.hr + (h - d.hr) * k;
  if (d.band === null || Math.abs(d.power - d.band) > BAND_SLACK_W) {
    d.band = Math.round(d.power / BAND_W) * BAND_W;
    d.bandSeconds = 0;
  }
  d.bandSeconds += dt;
  // Nach einem Leistungswechsel hinkt der Puls hinterher: so lange gilt der alte Wert (langsam abklingend).
  if (d.bandSeconds < DRIFT_SETTLE_S) {
    d.bpm *= Math.exp(-dt / 600);
    return d.bpm;
  }
  const key = String(d.band);
  const low = Math.min(d.low[key] ?? Infinity, d.hr);
  d.low[key] = low;
  d.bpm += (d.hr - low - d.bpm) * k;
  return d.bpm;
}

/** Puls-Drift (bpm) in Prozentpunkte Kühlbedarf. @param {number} bpm */
export const driftPoints = bpm => clamp((bpm - DRIFT_FREE_BPM) * DRIFT_PER_BPM, 0, DRIFT_MAX);

// ---------- Komfort-Gedächtnis ----------
/** Höchstens so viele Rückmeldungen merken (die ältesten fallen weg). */
export const COMFORT_MEMORY = 40;
/** Gelernte Verschiebung höchstens so groß (Prozentpunkte Kühlbedarf). */
export const LEARNED_MAX = 30;
/** Wie ähnlich eine Lage sein muss: Streuung in °C und Prozentpunkten Belastung. */
const NEAR_TEMP = 5;
const NEAR_LOAD = 35;
/** Gewicht von „keine Verschiebung“ gegen eine einzelne Rückmeldung: die erste zählt damit gut zu 60 %. */
const PRIOR = 0.6;
/** Jede neuere Rückmeldung mindert das Gewicht der älteren. */
const RECENCY = 0.88;

/**
 * @typedef {{at: string, temp: number | null, load: number, shift: number, label: 'zu kalt' | 'passt' | 'zu warm'}} ComfortSample
 *   Bei temp °C und load % Belastung war dir eine Verschiebung um shift Prozentpunkte recht.
 */

/**
 * Gelernte Verschiebung für die aktuelle Lage: gewichteter Mittelwert ähnlicher Rückmeldungen, zur Null gezogen,
 * solange es wenige sind.
 * @param {readonly ComfortSample[]} samples älteste zuerst
 * @param {{temp: number | null | undefined, load: number}} now
 */
export function personalShift(samples, now) {
  let sum = 0,
    weight = PRIOR;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[samples.length - 1 - i];
    // Ohne Temperatur (jetzt oder damals) ist die Ähnlichkeit unsicher: halbes Gewicht.
    const known = finite(now.temp) && finite(s.temp);
    const dt = known ? (Number(now.temp) - Number(s.temp)) / NEAR_TEMP : 0;
    const dl = (now.load - s.load) / NEAR_LOAD;
    const w = RECENCY ** i * Math.exp(-0.5 * (dt * dt + dl * dl)) * (known ? 1 : 0.5);
    sum += w * s.shift;
    weight += w;
  }
  return clamp(sum / weight, -LEARNED_MAX, LEARNED_MAX);
}

/**
 * Gespeicherte Rückmeldungen prüfen (Datei kann alt oder von Hand geändert sein): Ungültiges fällt weg.
 * @param {unknown} list
 * @returns {ComfortSample[]}
 */
export function validSamples(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      s =>
        s &&
        typeof s === 'object' &&
        typeof s.at === 'string' &&
        Number.isFinite(Date.parse(s.at)) &&
        (s.temp === null || (finite(s.temp) && Math.abs(s.temp) <= 60)) &&
        finite(s.load) &&
        s.load >= 0 &&
        s.load <= 120 &&
        finite(s.shift) &&
        Math.abs(s.shift) <= 80 &&
        ['zu kalt', 'passt', 'zu warm'].includes(s.label),
    )
    .map(s => ({at: s.at, temp: s.temp, load: s.load, shift: s.shift, label: s.label}))
    .slice(-COMFORT_MEMORY);
}

/** Temperaturbereiche für die Übersicht „Gelernt“ (Obergrenzen in °C). */
const RANGES = /** @type {const} */ ([
  [8, 'unter 8 °C'],
  [14, '8–14 °C'],
  [20, '14–20 °C'],
  [Infinity, 'ab 20 °C'],
]);

/**
 * Was gelernt wurde, je Temperaturbereich mit Rückmeldungen – für die Einstellungen.
 * @param {readonly ComfortSample[]} samples
 * @returns {{label: string, count: number, shift: number}[]}
 */
export function learnedOverview(samples) {
  /** @type {Map<string, ComfortSample[]>} */
  const groups = new Map();
  for (const s of samples) {
    const label =
      s.temp === null
        ? 'ohne Temperatur'
        : RANGES[RANGES.findIndex(([max]) => /** @type {number} */ (s.temp) < max)][1];
    groups.set(label, [...(groups.get(label) ?? []), s]);
  }
  const order = ['unter 8 °C', '8–14 °C', '14–20 °C', 'ab 20 °C', 'ohne Temperatur'];
  return order
    .filter(l => groups.has(l))
    .map(label => {
      const g = /** @type {ComfortSample[]} */ (groups.get(label));
      const mean = (/** @type {(s: ComfortSample) => number} */ f) =>
        g.reduce((sum, s) => sum + f(s), 0) / g.length;
      const temp = g[0].temp === null ? null : mean(s => /** @type {number} */ (s.temp));
      return {
        label,
        count: g.length,
        shift: Math.round(personalShift(samples, {temp, load: mean(s => s.load)})),
      };
    });
}
