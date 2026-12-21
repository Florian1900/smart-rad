// @ts-check
// 3.3: Smart Auto – adaptive Kühlung für einen Lüfter mit „Aus“ und drei echten Stufen (I leicht, II stark,
// III sehr stark). Reine Rechnung ohne Uhr, Store oder Funk: Eingänge pro Sekunde rein, gewünschter Zustand raus.
//
// 1. Belastungsspeicher (0–100 %): geschätzter Kühlbedarf, KEINE Körpertemperatur. Schneller Aufbau, langsamer
//    Abbau. Quelle: Leistung relativ zur FTP (15 s und 3 min, kurze Spitzen zählen nicht) und Puls (relativ zur
//    HFmax, sonst feste Werte). Beide messen dieselbe Belastung → es zählt das Stärkere, nie die Summe.
// 2. Raum wirkt stufenlos: wärmer → früher Wind, kälter → später; Feuchte ab 60 % etwas mehr. 4.1: unter 16 °C
//    halb so stark weiter bis 0 °C (kalte Hütte ≠ 16 °C). Bei geringem Vertrauen in die Temperatur (Restwärme
//    unbekannt, Sensorfehler) entsprechend weniger Einfluss.
// 2a. 4.1 Wärmestau: Was die ruhende Luft nicht abführt, staut sich über die Fahrt langsam auf (~25 min) und baut
//    sich in Pausen ab (~15 min). Quelle ist die Leistung (Wärme entsteht aus Arbeit), nicht der Puls – der steigt
//    selbst mit der Wärme und zählt schon im Belastungsspeicher. Kalte Luft führt viel ab: dort staut sich nur
//    harte Arbeit, im warmen Raum schon Grundlage.
// 2b. 4.1 Mindestwind: ab 23 °C beim Treten mindestens Stufe I (abschalten erst unter 22 °C). Persönlicher Regler
//    und Komfort verschieben die Grenze (4 Punkte = 1 °C).
// 3. Aufwärmen ohne Wind: Dauer nach Raumtemperatur, hohe Belastung verkürzt. Danach entscheidet die Belastung.
// 4. Stufen mit eigenen Schwellen und Haltezeiten, nie Takten; runter immer nur eine Stufe auf einmal.
// 5. 4.5 Körpermodell (body.js): In der Kälte zählt mit, wie viel Wind gerade wirklich weht (auskühlen/stauen), das
//    Ausrollen wird schneller, und steigender Puls bei gleicher Leistung bringt früher Wind. Ab 20 °C wie 4.1.
// 6. 4.5 Rückmeldung: „zu warm“/„zu kalt“ wirkt sofort um eine Stufe, hält mindestens FEEDBACK_HOLD_S und wird für
//    ähnliche Lagen gemerkt. Der Kühlbedarf verschiebt sich genau so weit, dass die neue Stufe bestehen bleibt.

import {
  coldness,
  WIND,
  newDrift,
  stepDrift,
  driftPoints,
  personalShift,
  validSamples,
  COMFORT_MEMORY,
} from './body.js';

/**
 * @typedef {{personalBias: number, riseTau: number, fallTau: number, neutralTemp: number, perDegree: number,
 *   warmupScale: number}} SmartSettings
 */
/** Einstellbare Werte von Smart Auto (Standard). @type {Readonly<SmartSettings>} */
export const SMART_DEFAULTS = Object.freeze({
  /** persönlicher Regler „weniger ↔ mehr Wind“ in Prozentpunkten Kühlbedarf */
  personalBias: 0,
  /** Aufbau-Zeitkonstante des Belastungsspeichers (s) */
  riseTau: 45,
  /** Abbau-Zeitkonstante (s) – Intervallpausen halten, Ausrollen langsam runter */
  fallTau: 240,
  /** Raumtemperatur, bei der der Raum neutral wirkt (°C) */
  neutralTemp: 20,
  /** Prozentpunkte Kühlbedarf je °C über/unter neutral */
  perDegree: 4,
  /** 3.5: Faktor auf die Aufwärmdauer (gelernt, 0,5–1,5) */
  warmupScale: 1,
});
/** Anstrengung aus dem 15-s-Mittel allein (ohne 3-min-Mittel) höchstens so hoch. */
export const SPIKE_CAP = 0.8;
/** Grenzen für den persönlichen Regler. */
export const PERSONAL_BIAS_LIMIT = 20;
/** 4.1: Raum. Höchster Zuschlag im Warmen; unter COLD_KNEE (°C unter neutral) wirkt jedes Grad halb so stark,
 * bis COLD_FLOOR °C. Mit den Standardwerten: 16 °C −16, 4 °C −40, 0 °C −48, 26 °C +24 Prozentpunkte. */
export const ROOM = Object.freeze({warmMax: 24, coldKnee: 4, coldFactor: 0.5, coldFloor: 0});
/** 4.1: Wärmestau. gain: Prozentpunkte je Anstrengung über dem, was ruhende Luft abführt (eingeschwungen);
 * stillAir: so viel Anstrengung führt ruhende Luft je °C unter neutral zusätzlich ab (höchstens stillAirMax). */
export const HEAT = Object.freeze({
  gain: 30,
  riseTau: 25 * 60,
  fallTau: 15 * 60,
  stillAir: 0.02,
  stillAirMax: 0.4,
});
/**
 * 4.5: So wirkt die Wärmebilanz in einem voll kalten Raum (10 °C und darunter; dazwischen stufenlos): mehr
 * Prozentpunkte je Anstrengung, schneller auf und ab, und mit Wind auch negativ (Auskühlen).
 */
export const COLD = Object.freeze({
  gain: 140,
  riseTau: 6 * 60,
  fallTau: 8 * 60,
  /** Grenzen der Wärmebilanz: Stau (nähert sich an, statt mit harter Arbeit immer weiter zu wachsen), Auskühlung */
  maxHeat: 27,
  minHeat: -15,
  /** Dicke Kleidung und Schweiß: ruhende kalte Luft führt nur diesen Anteil von stillAirCapacity ab */
  stillAir: 0.5,
  /** Belastungsspeicher klingt um diesen Anteil schneller ab */
  fallFaster: 0.4,
  /** Anteil, zu dem beim Lockerlassen das 15-s-Mittel statt des trägen 3-min-Mittels zählt */
  easeQuick: 0.7,
  /**
   * Schwellen verschieben (Prozentpunkte, Index = Stufe): I früher – nicht erst durchschwitzen, sonst friert man im
   * Wind; II und III später – starker Wind kühlt in der Kälte viel mehr als im warmen Raum.
   */
  shiftAt: [0, -4, 12, 6],
  /** Haltezeit I → II länger (s): erst wirken lassen */
  secondHoldMore: 60,
  /** Haltezeit I → Aus kürzer (s) */
  offHoldLess: 80,
});
/** 4.5: Puls gegen Leistung: Mittelung (s), und so langsam verblasst der Anteil, wenn der Puls fehlt (s). */
const HR_EXTRA_TAU_S = 180;
const HR_HOLD_TAU_S = 90 * 60;
/** 4.5: Aus-Wunsch bis zum Ausschalten (s): normal und in der Kälte während der Fahrt. */
export const OFF_DELAY_S = 120;
export const OFF_DELAY_COLD_S = 45;
/** 4.5: Rückmeldung – so lange bleibt die gewünschte Stufe mindestens (s), Abklingen des Rests, Abstand zur Schwelle. */
export const FEEDBACK_HOLD_S = 300;
export const FEEDBACK_TAU_S = 20 * 60;
/** 4.5: „Stufe von Hand“ bei laufendem Smart Auto: so lange gilt genau diese Stufe (s), danach regelt es weiter. */
export const CHOICE_HOLD_S = 600;
const FEEDBACK_MARGIN = 4;
const FEEDBACK_MIN = 6;
/** Persönliche Verschiebung (gelernt + gerade gemeldet) höchstens so groß. */
export const SHIFT_MAX = 70;
/** Zwei gleiche Rückmeldungen innerhalb dieser Zeit sind eine: es zählt die letzte (s). */
const FEEDBACK_MERGE_S = 180;
/** 4.5: Ausblick „wenn du so weiterfährst“ höchstens so weit voraus (s), Rechenschritt (s). */
export const FORECAST_S = 600;
const FORECAST_STEP_S = 5;

/** 4.1: Mindestwind ab dieser Raumtemperatur (°C) beim Treten; aus erst WARM_FLOOR_HYST darunter. */
export const WARM_FLOOR_TEMP = 23;
export const WARM_FLOOR_HYST = 1;
/** Mindestwind nur, wenn der Temperatur so weit vertraut wird. */
const WARM_FLOOR_TRUST = 0.5;

/** Schwellen (Kühlbedarf %) und Haltezeiten (s) je Übergang. Index = Stufe (0 = Aus). */
export const UP = Object.freeze([null, {at: 30, hold: 30}, {at: 65, hold: 30}, {at: 88, hold: 15}]);
export const DOWN = Object.freeze([null, {at: 15, hold: 180}, {at: 48, hold: 60}, {at: 72, hold: 45}]);

/**
 * Aufwärmdauer ohne Wind nach Raumtemperatur (Minuten), stufenlos zwischen den Stützstellen:
 * < 12 °C 10–15 min, 12–16 °C 7–10, 16–19 °C 4–7, 19–22 °C 2–4, ab 22 °C sofort.
 */
const WARMUP_POINTS = /** @type {const} */ ([
  [10, 15],
  [12, 12],
  [14, 9],
  [16, 7],
  [17.5, 5.5],
  [19, 4],
  [20.5, 3],
  [21.9, 2],
  [22, 0],
]);
/** Ohne Raumtemperatur: mittlere Aufwärmzeit. */
const WARMUP_UNKNOWN_MIN = 5;

/** @param {number | null} temp */
export function warmupMinutes(temp) {
  if (temp === null || !Number.isFinite(temp)) return WARMUP_UNKNOWN_MIN;
  if (temp <= WARMUP_POINTS[0][0]) return WARMUP_POINTS[0][1];
  for (let i = 1; i < WARMUP_POINTS.length; i++) {
    const [t1, m1] = WARMUP_POINTS[i],
      [t0, m0] = WARMUP_POINTS[i - 1];
    if (temp <= t1) return m0 + ((temp - t0) / (t1 - t0)) * (m1 - m0);
  }
  return 0;
}

const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) =>
  Math.min(hi, Math.max(lo, v));

/**
 * Anstrengung je Quelle (0…1,2), null = Quelle fehlt.
 * @param {{power?: number | null, power3m?: number | null, hr?: number | null}} inputs
 * @param {{ftp?: number | null, hrMax?: number | null}} athlete
 * @returns {{power: number | null, hr: number | null}}
 */
export function effortParts(inputs, {ftp = null, hrMax = null} = {}) {
  const rel = (/** @type {number} */ watt) =>
    ftp && ftp > 0 ? (watt / ftp - 0.45) / (1.05 - 0.45) : (watt - 100) / (270 - 100);
  let pe = null;
  if (typeof inputs.power === 'number') {
    const p15 = clamp(rel(inputs.power), 0, 1.2);
    // 15 s reagiert auf Intervalle (gedämpft), 3 min trägt anhaltende Belastung; kurze Spitzen fallen weg.
    // Ohne 3-min-Mittel (Fahrtbeginn, nach Datenlücken) zählt nur das gedämpfte 15-s-Mittel, gedeckelt
    // unter der Schwelle von Stufe III – ein Antritt allein fordert nie die stärkste Stufe.
    pe =
      typeof inputs.power3m === 'number'
        ? Math.max(0.8 * p15, clamp(rel(inputs.power3m), 0, 1.2))
        : Math.min(0.8 * p15, SPIKE_CAP);
  }
  let he = null;
  if (typeof inputs.hr === 'number' && inputs.hr > 0) {
    // Ohne HFmax feste Werte: 115 bpm = locker, 175 bpm = sehr hart.
    he = hrMax && hrMax > 0 ? (inputs.hr / hrMax - 0.62) / (0.92 - 0.62) : (inputs.hr - 115) / (175 - 115);
    he = clamp(he, 0, 1.2);
  }
  return {power: pe, hr: he};
}

/**
 * Momentane Anstrengung 0…1,2 aus Leistung und Puls (das Stärkere zählt).
 * @param {{power?: number | null, power3m?: number | null, hr?: number | null}} inputs
 * @param {{ftp?: number | null, hrMax?: number | null}} athlete
 * @returns {number | null} null = keine Anstrengungsdaten
 */
export function effort(inputs, athlete = {}) {
  const {power, hr} = effortParts(inputs, athlete);
  if (power === null && hr === null) return null;
  return Math.max(power ?? 0, hr ?? 0);
}

/**
 * Raumeinfluss in Prozentpunkten Kühlbedarf (stufenlos, begrenzt), gewichtet mit dem Temperatur-Vertrauen.
 * @param {number | null | undefined} temp
 * @param {number | null | undefined} humidity
 * @param {number} trust 0…1
 * @param {SmartSettings} s
 */
export function roomShift(temp, humidity, trust, s = SMART_DEFAULTS) {
  if (typeof temp !== 'number' || !Number.isFinite(temp)) return 0;
  const knee = s.neutralTemp - ROOM.coldKnee;
  const t =
    temp >= knee
      ? Math.min(ROOM.warmMax, (temp - s.neutralTemp) * s.perDegree)
      : -ROOM.coldKnee * s.perDegree -
        (knee - Math.max(temp, ROOM.coldFloor)) * s.perDegree * ROOM.coldFactor;
  const h =
    typeof humidity === 'number' && humidity > 60 && temp > 18 ? Math.min(6, (humidity - 60) * 0.3) : 0;
  return (t + h) * clamp(trust, 0, 1);
}

/**
 * 4.1: So viel Anstrengung (0…1) führt ruhende Luft im Raum ab, ohne dass sich Wärme staut – kalt viel, ab
 * neutral nichts. Bei geringem Vertrauen in die Temperatur entsprechend weniger (sicher: eher mehr Wind).
 * @param {number | null | undefined} temp
 * @param {number} trust 0…1
 * @param {SmartSettings} s
 */
export function stillAirCapacity(temp, trust, s = SMART_DEFAULTS) {
  if (typeof temp !== 'number' || !Number.isFinite(temp)) return 0;
  return clamp((s.neutralTemp - temp) * HEAT.stillAir, 0, HEAT.stillAirMax) * clamp(trust, 0, 1);
}

/**
 * @typedef {object} SmartInputs
 * @property {number | null} power 15-s-Mittel (Regelwatt)
 * @property {number | null} [power3m] 3-min-Mittel
 * @property {number | null} hr
 * @property {number | null} temp korrigierte Raumtemperatur
 * @property {number | null} [humidity]
 * @property {number} [trust] Vertrauen in die Temperatur 0…1 (Standard 1)
 * @property {number} [bias] zusätzliche Verschiebung in Prozentpunkten (Tests, Wiedergabe)
 * @property {number | null} [fan] Stufe, die gerade wirklich weht (0 = Aus), null/fehlt = wie gewünscht
 * @typedef {object} SmartState
 * @property {number} level gewünschter Zustand: 0 = Aus, 1…3 = Stufe
 * @property {number} demand Kühlbedarf 0…100 %
 * @property {number} load Belastungsspeicher 0…100 %
 * @property {number} room Raumeinfluss in Prozentpunkten (4.1)
 * @property {number} heat Wärmestau (+) bzw. Auskühlung (−) in Prozentpunkten (4.1, negativ ab 4.5)
 * @property {number} drift Hitzezeichen Puls-Drift in Prozentpunkten (4.5)
 * @property {number} learned gelernte Verschiebung für diese Lage in Prozentpunkten (4.5)
 * @property {number} moment abklingende Rückmeldung in Prozentpunkten (4.5)
 * @property {'kühl' | 'angenehm' | 'warm' | null} feel geschätztes Empfinden beim aktuellen Wind (4.5)
 * @property {number} offDelaySeconds so lange „Aus“, bevor wirklich ausgeschaltet wird (4.5)
 * @property {boolean} warmFloor Mindestwind im warmen Raum greift (4.1)
 * @property {'Aufwärmen ohne Wind' | 'Kühlen' | 'Datenlücke' | 'Bereit'} phase
 * @property {number} warmupLeftSeconds
 * @property {{level: number, inSeconds: number} | null} next anstehender Wechsel
 * @property {string} reason Erklärsatz
 * @typedef {{from: number, to: number, limit: boolean, sample: import('./body.js').ComfortSample | null}} FeedbackResult
 *   limit: höher bzw. niedriger geht es nicht
 */

/** @param {number} l */
const levelName = l => (l === 0 ? 'Aus' : ['I', 'II', 'III'][l - 1]);
const round1 = (/** @type {number} */ v) => Math.round(v * 10) / 10;
const de1 = (/** @type {number} */ v) => v.toFixed(1).replace('.', ',');
/** Schwellen aufwärts und abwärts, in der Kälte verschoben (COLD). @param {number} l @param {number} [cold] */
const up = (l, cold = 0) => {
  const {at, hold} = /** @type {{at: number, hold: number}} */ (UP[l]);
  return {at: at + COLD.shiftAt[l] * cold, hold: hold + (l === 2 ? COLD.secondHoldMore * cold : 0)};
};
/** @param {number} l @param {number} [cold] */
const down = (l, cold = 0) => {
  const {at, hold} = /** @type {{at: number, hold: number}} */ (DOWN[l]);
  return l === 1 ? {at, hold: hold - COLD.offHoldLess * cold} : {at: at + COLD.shiftAt[l] * cold, hold};
};

/** Alles, was sich der Automat merkt – ein reines Datenobjekt, damit der Ausblick auf einer Kopie rechnen kann. */
const newMemory = () => ({
  level: 0,
  load: 0,
  heat: 0,
  warmFloor: false,
  /** @type {number | null} */
  lastT: null,
  /** @type {number | null} */
  riding: null,
  /** @type {number | null} */
  lastRideT: null,
  /** Sekunden „Aufwärmen“ (mit Belastung gewichtet) */
  warmDone: 0,
  /** @type {number | null} „Jetzt Kühlung anfordern“: mindestens Stufe I bis dahin */
  floorUntil: null,
  /** @type {{level: number, since: number} | null} */
  candidate: null,
  drift: newDrift(),
  /** So viel mehr Anstrengung zeigt der Puls als die Leistung (gemittelt, 0…1) – für den Fall, dass er ausfällt */
  hrExtra: 0,
  /** Rest der letzten Rückmeldung über das Gelernte hinaus (Prozentpunkte), klingt ab */
  moment: 0,
  /**
   * Rückmeldung: Stufe bis dahin nicht zurücknehmen; exact (von Hand gewählt): genau diese Stufe.
   * @type {{dir: number, level: number, until: number, exact?: boolean} | null}
   */
  pin: null,
  /** Kühlbedarf ohne Rückmeldung und Gelerntes, ungedeckelt (für die nächste Rückmeldung) */
  base: 0,
  /** @type {number | null} */
  temp: null,
  /** Wie kalt ist der Raum (0…1) */
  cold: 0,
});

/**
 * Smart Auto als Zustandsautomat über die Zeit.
 * @param {{ftp?: number | null, hrMax?: number | null, settings?: Partial<SmartSettings>,
 *   samples?: readonly import('./body.js').ComfortSample[]}} [opts] samples: gemerkte Rückmeldungen (älteste zuerst)
 */
export function createSmartAuto({ftp = null, hrMax = null, settings = {}, samples = []} = {}) {
  const s = {...SMART_DEFAULTS, ...settings};
  let m = newMemory();
  let known = validSamples(samples);
  /** @type {{t: number, dir: number} | null} letzte Rückmeldung (zwei gleiche kurz nacheinander sind eine) */
  let lastFeedback = null;
  /** @type {SmartState} */
  let state = {
    level: 0,
    demand: 0,
    load: 0,
    room: 0,
    heat: 0,
    drift: 0,
    learned: 0,
    moment: 0,
    feel: null,
    offDelaySeconds: OFF_DELAY_S,
    warmFloor: false,
    phase: 'Bereit',
    warmupLeftSeconds: 0,
    next: null,
    reason: 'Noch keine Daten',
  };
  /** Gelernte Verschiebung für die aktuelle Lage. */
  const learnedNow = () => (known.length ? personalShift(known, {temp: m.temp, load: m.load}) : 0);
  /** Neue Fahrt oder Fahrtende: aufwärmen, Rückmeldung und Puls-Vergleich beginnen neu. */
  const freshRide = () => {
    m.riding = null;
    m.warmDone = 0;
    m.level = 0;
    m.candidate = null;
    m.floorUntil = null;
    m.drift = newDrift();
    m.hrExtra = 0;
    m.moment = 0;
    m.pin = null;
  };

  /**
   * Eine Rückmeldung verarbeiten: Stufe setzen und halten, Kühlbedarf passend verschieben, merken.
   * @param {number} t
   * @param {-1 | 0 | 1} dir mehr Wind, weniger Wind, passt
   * @param {number} from Stufe, die weht
   * @param {number} to gewünschte Stufe
   * @param {number} holdSeconds
   * @param {boolean} exact genau diese Stufe halten (von Hand gewählt)
   * @param {string | null} at Zeitstempel fürs Gedächtnis, null = nicht merken
   * @returns {FeedbackResult}
   */
  function tell(t, dir, from, to, holdSeconds, exact, at) {
    const before = learnedNow() + m.moment;
    let total = before;
    if (dir !== 0) {
      // Genau so weit verschieben, dass die neue Stufe auch ohne Haltezeit bestehen bleibt. Geht es nicht mehr
      // höher oder tiefer, nur ein kleiner Schritt.
      const eff = m.base + before;
      const need =
        dir > 0
          ? up(Math.max(1, to), m.cold).at + FEEDBACK_MARGIN
          : down(to + 1, m.cold).at - FEEDBACK_MARGIN;
      const step = to === from ? 0 : need - eff;
      const by = dir > 0 ? Math.max(FEEDBACK_MIN, step) : Math.min(-FEEDBACK_MIN, step);
      total = clamp(before + by, -SHIFT_MAX, SHIFT_MAX);
      if (dir > 0) m.warmDone = Infinity;
      else m.floorUntil = null;
    }
    if (dir !== 0 || exact) {
      m.level = to;
      m.pin = {dir, level: to, until: t + holdSeconds * 1000, exact};
      m.candidate = null;
    }
    /** @type {import('./body.js').ComfortSample | null} */
    let sample = null;
    if (at !== null) {
      sample = {
        at,
        temp: m.temp === null ? null : round1(m.temp),
        load: Math.round(clamp(m.load, 0, 110)),
        shift: round1(total),
        label: dir > 0 ? 'zu warm' : dir < 0 ? 'zu kalt' : 'passt',
      };
      const repeat =
        lastFeedback !== null && lastFeedback.dir === dir && t - lastFeedback.t < FEEDBACK_MERGE_S * 1000;
      known = [...(repeat ? known.slice(0, -1) : known), sample].slice(-COMFORT_MEMORY);
      lastFeedback = {t, dir};
    }
    m.moment = total - learnedNow();
    return {from, to, limit: dir !== 0 && to === from, sample};
  }

  const auto = {
    get state() {
      return state;
    },
    /** Gemerkte Rückmeldungen (älteste zuerst). */
    get samples() {
      return known;
    },
    /** @param {unknown} list */
    setSamples(list) {
      known = validSamples(list);
      lastFeedback = null;
    },
    /**
     * Einstellungen oder Athletenwerte ändern, OHNE den Zustand zu verlieren (Stufe, Belastung, Aufwärmen).
     * Eine Änderung mitten in der Fahrt wirkt dadurch ab dem nächsten Schritt, statt neu aufzuwärmen.
     * @param {{ftp?: number | null, hrMax?: number | null, settings?: Partial<SmartSettings>}} next
     */
    update(next) {
      if ('ftp' in next) ftp = next.ftp ?? null;
      if ('hrMax' in next) hrMax = next.hrMax ?? null;
      if (next.settings) Object.assign(s, SMART_DEFAULTS, next.settings);
    },
    /** Neuer Start (z. B. neue Fahrt). @param {number} [startLevel] */
    reset(startLevel = 0) {
      m = newMemory();
      m.level = startLevel;
      lastFeedback = null;
    },
    /**
     * „Jetzt Kühlung anfordern“: Aufwärmen beenden und für eine Weile mindestens Stufe I.
     * @param {number} t
     * @param {number} [minutes]
     */
    requestCooling(t, minutes = 10) {
      m.warmDone = Infinity;
      m.floorUntil = t + minutes * 60_000;
      if (m.level === 0) m.level = 1;
      m.candidate = null;
      if (m.pin && (m.pin.dir < 0 || m.pin.level === 0)) m.pin = null;
    },
    /** Bekannter Zustand von außen (manuell geschaltet, Boost vorbei …). @param {number} l */
    assume(l) {
      m.level = l;
      m.candidate = null;
    },
    /** Gerade gemeldetes vergessen (neuer Lauf der Automatik); Gelerntes bleibt. */
    clearFeedback() {
      m.moment = 0;
      m.pin = null;
      lastFeedback = null;
    },
    /**
     * 4.5: Rückmeldung „zu warm“ (+1), „zu kalt“ (−1) oder „passt“ (0). Wirkt sofort: eine Stufe mehr oder weniger
     * als der Wind, der gerade weht. „Zu warm“ beendet auch das Aufwärmen.
     * @param {number} t
     * @param {-1 | 0 | 1} dir
     * @param {{fan?: number | null, learn?: boolean, at?: string}} [o] fan: Stufe, die wirklich weht (null = wie
     *   gewünscht), learn: für ähnliche Lagen merken, at: Zeitstempel (ISO)
     * @returns {FeedbackResult}
     */
    feedback(t, dir, {fan = null, learn = true, at = new Date().toISOString()} = {}) {
      const from = typeof fan === 'number' ? clamp(Math.round(fan), 0, 3) : m.level;
      let to = m.level;
      if (dir > 0) to = Math.max(m.level, Math.min(3, from + 1));
      else if (dir < 0) to = Math.min(m.level, Math.max(0, from - 1));
      return tell(t, dir, from, to, FEEDBACK_HOLD_S, false, learn ? at : null);
    },
    /**
     * 4.5: Stufe von Hand gewählt (0 = Aus), während Smart Auto regelt: gilt CHOICE_HOLD_S lang genau so. Danach
     * regelt Smart Auto weiter – der Kühlbedarf ist dann so verschoben, dass die Stufe zur Lage passt.
     * @param {number} t
     * @param {number} level 0…3
     * @param {{fan?: number | null, learn?: boolean, at?: string}} [o] wie bei feedback
     * @returns {FeedbackResult}
     */
    choose(t, level, {fan = null, learn = true, at = new Date().toISOString()} = {}) {
      const from = typeof fan === 'number' ? clamp(Math.round(fan), 0, 3) : m.level;
      const to = clamp(Math.round(level), 0, 3);
      const dir = to > from ? 1 : to < from ? -1 : 0;
      return tell(t, dir, from, to, CHOICE_HOLD_S, true, learn ? at : null);
    },
    /**
     * 4.5: Ausblick – nächster Stufenwechsel, wenn alles so bleibt wie jetzt (rechnet auf einer Kopie).
     * @param {number} t
     * @param {SmartInputs} inputs
     * @returns {{level: number, inSeconds: number} | null} null = in den nächsten 10 min keiner
     */
    forecast(t, inputs) {
      const copy = createSmartAuto({ftp, hrMax, settings: s, samples: known});
      copy.restore(m);
      const start = m.level;
      for (let k = FORECAST_STEP_S; k <= FORECAST_S; k += FORECAST_STEP_S) {
        const st = copy.step(t + k * 1000, {...inputs, fan: null});
        if (st.level !== start) return {level: st.level, inSeconds: k};
      }
      return null;
    },
    /** Zustand einer anderen Instanz übernehmen (Kopie, für den Ausblick). @param {ReturnType<typeof newMemory>} from */
    restore(from) {
      m = structuredClone(from);
    },
    /**
     * @param {number} t Zeit in ms (monoton)
     * @param {SmartInputs} inputs
     * @returns {SmartState}
     */
    step(t, inputs) {
      const dt = m.lastT === null ? 1 : clamp((t - m.lastT) / 1000, 0, 10);
      m.lastT = t;
      const parts = effortParts(inputs, {ftp, hrMax});
      const e = parts.power === null && parts.hr === null ? null : Math.max(parts.power ?? 0, parts.hr ?? 0);
      if (e === null) {
        // Datenverlust: nichts lernen, Stufe halten.
        m.candidate = null;
        state = {
          ...state,
          level: m.level,
          phase: 'Datenlücke',
          next: null,
          feel: null,
          reason: 'Weder Leistung noch Puls – Zustand wird gehalten',
        };
        return state;
      }
      // Fahrt beginnt/endet (Pausen bis 5 min gehören dazu).
      const pedaling = typeof inputs.power === 'number' ? inputs.power >= 40 : e > 0.05;
      if (pedaling) {
        // Neue Fahrt nach mehr als 5 min ohne Treten – auch wenn dazwischen gar keine Daten kamen
        // (Trainer aus): frisch aufwärmen, Belastung über die Pause abklingen lassen.
        if (m.lastRideT !== null && t - m.lastRideT > 300_000) {
          m.load *= Math.exp(-(t - m.lastRideT) / 1000 / s.fallTau);
          m.heat *= Math.exp(-(t - m.lastRideT) / 1000 / HEAT.fallTau);
          freshRide();
        }
        m.riding ??= t;
        m.lastRideT = t;
      } else if (m.lastRideT !== null && t - m.lastRideT > 300_000) {
        // Fahrt vorbei: gewünscht ist Aus; die nächste Fahrt wärmt wieder auf.
        m.lastRideT = null;
        freshRide();
      }
      const trust = clamp(inputs.trust ?? 1, 0, 1);
      const temp = typeof inputs.temp === 'number' && Number.isFinite(inputs.temp) ? inputs.temp : null;
      m.temp = trust >= WARM_FLOOR_TRUST ? temp : null;
      const cold = (m.cold = coldness(temp, trust));
      const mix = (/** @type {number} */ normal, /** @type {number} */ inCold) =>
        normal + (inCold - normal) * cold;
      // Belastungsspeicher: schnell rauf, langsam runter – in der Kälte schneller (verschwitzt im Wind friert man).
      // Lockerlassen im Kalten: das 15-s-Mittel zählt früher als das 3-min-Mittel.
      const now15 = effortParts({power: inputs.power, power3m: inputs.power}, {ftp, hrMax}).power;
      const eased =
        parts.power !== null && now15 !== null
          ? parts.power - Math.max(0, parts.power - now15) * COLD.easeQuick * cold
          : null;
      // Fällt der Puls mitten in der Fahrt aus (Gurt still), bleibt sein Anteil: Wer gerade noch mehr Puls hatte,
      // als die Leistung erwarten lässt, kühlt nicht ab, nur weil der Gurt schweigt.
      if (parts.hr !== null && parts.power !== null && pedaling)
        m.hrExtra += (Math.max(0, parts.hr - parts.power) - m.hrExtra) * (1 - Math.exp(-dt / HR_EXTRA_TAU_S));
      else if (parts.hr === null) m.hrExtra *= Math.exp(-dt / HR_HOLD_TAU_S);
      const hr = parts.hr ?? (eased !== null && pedaling ? eased + m.hrExtra : 0);
      const target = 100 * Math.max(eased ?? 0, hr);
      const tau = target > m.load ? s.riseTau : s.fallTau * (1 - COLD.fallFaster * cold);
      m.load += (target - m.load) * (1 - Math.exp(-dt / tau));
      m.load = clamp(m.load, 0, 110);
      // Wärmebilanz: Arbeit (Leistung, sonst Puls) gegen das, was ruhende Luft und – in der Kälte – der Wind abführen.
      const heatIn = parts.power ?? parts.hr ?? 0;
      const fan = typeof inputs.fan === 'number' ? clamp(Math.round(inputs.fan), 0, 3) : m.level;
      const surplus =
        heatIn - stillAirCapacity(inputs.temp, trust, s) * mix(1, COLD.stillAir) - WIND[fan] * cold;
      const heatTarget =
        surplus >= 0
          ? mix(HEAT.gain * surplus, COLD.maxHeat * (1 - Math.exp((-COLD.gain * surplus) / COLD.maxHeat)))
          : fan > 0
            ? Math.max(COLD.minHeat * cold, COLD.gain * cold * surplus)
            : 0;
      const heatTau = heatTarget > m.heat ? mix(HEAT.riseTau, COLD.riseTau) : mix(HEAT.fallTau, COLD.fallTau);
      m.heat += (heatTarget - m.heat) * (1 - Math.exp(-dt / heatTau));
      const drift = driftPoints(stepDrift(m.drift, dt, pedaling ? inputs.power : null, inputs.hr));
      const room = roomShift(inputs.temp, inputs.humidity, trust, s);
      const learned = learnedNow();
      m.moment *= Math.exp(-dt / FEEDBACK_TAU_S);
      if (Math.abs(m.moment) < 0.5) m.moment = 0;
      m.base = m.load + room + m.heat + drift + (inputs.bias ?? 0) + s.personalBias;
      // Mehr Wind gewünscht verschiebt die Grenze des Mindestwinds höchstens um 5 °C: Eine kalte Hütte wird durch
      // „zu warm“ kein warmer Raum. Weniger Wind darf ihn ganz abschalten.
      const comfort = Math.min(PERSONAL_BIAS_LIMIT, (inputs.bias ?? 0) + s.personalBias + learned + m.moment);
      const sum = m.base + learned + m.moment;
      const raw = clamp(sum, 0, 100);
      // Mindestwind im warmen Raum (mit Abstand beim Abschalten); Regler und Komfort verschieben die Grenze.
      const felt = temp !== null && trust >= WARM_FLOOR_TRUST ? temp + comfort / s.perDegree : null;
      if (felt === null) m.warmFloor = false;
      else if (felt >= WARM_FLOOR_TEMP) m.warmFloor = true;
      else if (felt < WARM_FLOOR_TEMP - WARM_FLOOR_HYST) m.warmFloor = false;
      const cooler = m.pin !== null && m.pin.dir < 0 && t < m.pin.until;
      const floorNow = m.warmFloor && pedaling && m.riding !== null && !cooler;
      const demand = floorNow ? Math.max(raw, up(1).at) : raw;
      // Aufwärmen ohne Wind: Belastung lässt die Zeit schneller laufen (bis 3×), Gelerntes verkürzt oder verlängert.
      const need =
        warmupMinutes(inputs.trust !== undefined && inputs.trust < 0.2 ? null : inputs.temp) *
        60 *
        s.warmupScale *
        clamp(1 - learned / 40, 0.4, 1.5);
      if (m.riding !== null) m.warmDone += dt * (1 + 2 * clamp((m.load - mix(50, 35)) / 50, 0, 1));
      const warming = m.level === 0 && m.warmDone < need;
      const warmupLeftSeconds = Math.max(0, Math.ceil(need - m.warmDone));

      // Wunschstufe: höchste erreichte Aufwärtsschwelle, sonst eine Stufe runter, wenn die Abwärtsschwelle greift.
      let want = m.level;
      for (let l = 3; l > m.level; l--)
        if (demand >= up(l, cold).at) {
          want = l;
          break;
        }
      if (want === m.level && m.level > 0 && demand <= down(m.level, cold).at) want = m.level - 1;
      // Während des Aufwärmens bleibt der Lüfter aus – außer bei sehr hoher Belastung (≥ Schwelle III).
      if (warming && want > 0 && demand < up(3).at) want = 0;
      // In der Kälte sanft anfangen: von Aus immer erst Stufe I.
      if (m.level === 0 && cold >= 0.5) want = Math.min(want, 1);
      // Vom Nutzer angefordert: nicht unter Stufe I.
      if (m.floorUntil !== null) {
        if (t >= m.floorUntil) m.floorUntil = null;
        else if (want < 1) want = 1;
      }
      // Rückmeldung: die gemeldete Richtung wird eine Weile nicht zurückgenommen.
      if (m.pin !== null) {
        if (t >= m.pin.until) m.pin = null;
        else if (m.pin.exact) want = m.pin.level;
        else want = m.pin.dir > 0 ? Math.max(want, m.pin.level) : Math.min(want, m.pin.level);
      }

      /** @type {{level: number, inSeconds: number} | null} */
      let next = null;
      if (want !== m.level) {
        if (m.candidate?.level !== want) m.candidate = {level: want, since: t};
        const hold = want > m.level ? up(want, cold).hold : down(m.level, cold).hold;
        const left = hold - (t - m.candidate.since) / 1000;
        if (left <= 0) {
          m.level = want;
          m.candidate = null;
        } else next = {level: want, inSeconds: Math.ceil(left)};
      } else m.candidate = null;

      const pct = Math.round(demand);
      let reason;
      if (m.pin?.exact)
        reason = `Von Hand ${levelName(m.level)} – noch ${Math.max(1, Math.ceil((m.pin.until - t) / 60_000))} min, dann regelt Smart Auto · Kühlbedarf ${pct} %`;
      else if (m.pin !== null)
        reason = `„${m.pin.dir > 0 ? 'Zu warm' : 'Zu kalt'}“ gemeldet → ${levelName(m.level)} · Kühlbedarf ${pct} %`;
      else if (warming)
        reason = `Aufwärmen ohne Wind: noch ${Math.ceil(warmupLeftSeconds / 60)} min (Raum ${temp !== null ? de1(temp) + ' °C' : 'unbekannt'}) · Kühlbedarf ${pct} %`;
      else if (next) reason = `Kühlbedarf ${pct} % → ${levelName(next.level)} in ${next.inSeconds} s`;
      else if (m.floorUntil !== null && demand < up(1, cold).at)
        reason = `Kühlung angefordert – mindestens I noch ${Math.ceil((m.floorUntil - t) / 60_000)} min · Kühlbedarf ${pct} %`;
      else if (floorNow && raw < up(1).at)
        reason = `Warmer Raum (${de1(/** @type {number} */ (temp))} °C): beim Treten mindestens I`;
      else reason = `Kühlbedarf ${pct} % → ${levelName(m.level)}`;
      state = {
        level: m.level,
        demand: round1(demand),
        load: round1(m.load),
        room: round1(room),
        heat: round1(m.heat),
        drift: round1(drift),
        learned: round1(learned),
        moment: round1(m.moment),
        feel: m.riding === null ? null : feelAt(sum, fan, cold),
        offDelaySeconds: cold >= 0.5 && !warming ? OFF_DELAY_COLD_S : OFF_DELAY_S,
        warmFloor: floorNow,
        phase: warming ? 'Aufwärmen ohne Wind' : m.riding === null && m.level === 0 ? 'Bereit' : 'Kühlen',
        warmupLeftSeconds: warming ? warmupLeftSeconds : 0,
        next,
        reason,
      };
      return state;
    },
  };
  return auto;
}

/**
 * 4.5: Geschätztes Empfinden: Liegt der Kühlbedarf für den Wind, der gerade weht, eher zu hoch oder zu tief?
 * @param {number} sum Kühlbedarf ohne Deckel
 * @param {number} fan Stufe, die weht
 * @param {number} [cold] wie kalt der Raum ist (0…1)
 * @returns {'kühl' | 'angenehm' | 'warm'}
 */
export function feelAt(sum, fan, cold = 0) {
  const lo = fan === 0 ? -20 : down(fan, cold).at,
    hi = fan === 3 ? 105 : up(fan + 1, cold).at;
  const p = (sum - lo) / (hi - lo);
  return p < 0.15 ? 'kühl' : p > 0.85 ? 'warm' : 'angenehm';
}
