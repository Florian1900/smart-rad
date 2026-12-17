// @ts-check
// 3.3: Smart Auto – adaptive Kühlung für einen Lüfter mit „Aus“ und drei echten Stufen (I leicht, II stark,
// III sehr stark). Reine Rechnung ohne Uhr, Store oder Funk: Eingänge pro Sekunde rein, gewünschter Zustand raus.
//
// 1. Belastungsspeicher (0–100 %): geschätzter Kühlbedarf, KEINE Körpertemperatur. Schneller Aufbau, langsamer
//    Abbau. Quelle: Leistung relativ zur FTP (15 s und 3 min, kurze Spitzen zählen nicht) und Puls (relativ zur
//    HFmax, sonst feste Werte). Beide messen dieselbe Belastung → es zählt das Stärkere, nie die Summe.
// 2. Raum wirkt stufenlos: wärmer → früher Wind, kälter → später; Feuchte ab 60 % etwas mehr. Bei geringem
//    Vertrauen in die Temperatur (Restwärme unbekannt, Sensorfehler) entsprechend weniger Einfluss.
// 3. Aufwärmen ohne Wind: Dauer nach Raumtemperatur, hohe Belastung verkürzt. Danach entscheidet die Belastung.
// 4. Stufen mit eigenen Schwellen und Haltezeiten, nie Takten; runter immer nur eine Stufe auf einmal.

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
 * Momentane Anstrengung 0…1,2 aus Leistung und Puls (das Stärkere zählt).
 * @param {{power?: number | null, power3m?: number | null, hr?: number | null}} inputs
 * @param {{ftp?: number | null, hrMax?: number | null}} athlete
 * @returns {number | null} null = keine Anstrengungsdaten
 */
export function effort(inputs, {ftp = null, hrMax = null} = {}) {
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
  if (pe === null && he === null) return null;
  return Math.max(pe ?? 0, he ?? 0);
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
  const t = clamp((temp - s.neutralTemp) * s.perDegree, -16, 24);
  const h =
    typeof humidity === 'number' && humidity > 60 && temp > 18 ? Math.min(6, (humidity - 60) * 0.3) : 0;
  return (t + h) * clamp(trust, 0, 1);
}

/**
 * @typedef {object} SmartInputs
 * @property {number | null} power 15-s-Mittel (Regelwatt)
 * @property {number | null} [power3m] 3-min-Mittel
 * @property {number | null} hr
 * @property {number | null} temp korrigierte Raumtemperatur
 * @property {number | null} [humidity]
 * @property {number} [trust] Vertrauen in die Temperatur 0…1 (Standard 1)
 * @property {number} [bias] Komfort-Bias in Prozentpunkten (zu kalt −, zu warm +)
 * @typedef {object} SmartState
 * @property {number} level gewünschter Zustand: 0 = Aus, 1…3 = Stufe
 * @property {number} demand Kühlbedarf 0…100 %
 * @property {number} load Belastungsspeicher 0…100 %
 * @property {'Aufwärmen ohne Wind' | 'Kühlen' | 'Datenlücke' | 'Bereit'} phase
 * @property {number} warmupLeftSeconds
 * @property {{level: number, inSeconds: number} | null} next anstehender Wechsel
 * @property {string} reason Erklärsatz
 */

/**
 * Smart Auto als Zustandsautomat über die Zeit.
 * @param {{ftp?: number | null, hrMax?: number | null, settings?: Partial<SmartSettings>}} [opts]
 */
export function createSmartAuto({ftp = null, hrMax = null, settings = {}} = {}) {
  const s = {...SMART_DEFAULTS, ...settings};
  let level = 0,
    load = 0;
  /** @type {number | null} */
  let lastT = null,
    riding = null,
    lastRideT = null;
  let warmDone = 0; // Sekunden „Aufwärmen“ (mit Belastung gewichtet)
  /** @type {number | null} „Jetzt Kühlung anfordern“: mindestens Stufe I bis dahin */
  let floorUntil = null;
  /** @type {{level: number, since: number} | null} */
  let candidate = null;
  /** @type {SmartState} */
  let state = {
    level: 0,
    demand: 0,
    load: 0,
    phase: 'Bereit',
    warmupLeftSeconds: 0,
    next: null,
    reason: 'Noch keine Daten',
  };

  return {
    get state() {
      return state;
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
      level = startLevel;
      load = 0;
      lastT = riding = lastRideT = null;
      warmDone = 0;
      candidate = null;
      floorUntil = null;
    },
    /**
     * „Jetzt Kühlung anfordern“: Aufwärmen beenden und für eine Weile mindestens Stufe I.
     * @param {number} t
     * @param {number} [minutes]
     */
    requestCooling(t, minutes = 10) {
      warmDone = Infinity;
      floorUntil = t + minutes * 60_000;
      if (level === 0) level = 1;
      candidate = null;
    },
    /** Bekannter Zustand von außen (manuell geschaltet, Boost vorbei …). @param {number} l */
    assume(l) {
      level = l;
      candidate = null;
    },
    /**
     * @param {number} t Zeit in ms (monoton)
     * @param {SmartInputs} inputs
     * @returns {SmartState}
     */
    step(t, inputs) {
      const dt = lastT === null ? 1 : clamp((t - lastT) / 1000, 0, 10);
      lastT = t;
      const e = effort(inputs, {ftp, hrMax});
      if (e === null) {
        // Datenverlust: nichts lernen, Stufe halten.
        candidate = null;
        state = {
          ...state,
          level,
          phase: 'Datenlücke',
          next: null,
          reason: 'Weder Leistung noch Puls – Zustand wird gehalten',
        };
        return state;
      }
      // Fahrt beginnt/endet (Pausen bis 5 min gehören dazu).
      const pedaling = typeof inputs.power === 'number' ? inputs.power >= 40 : e > 0.05;
      if (pedaling) {
        // Neue Fahrt nach mehr als 5 min ohne Treten – auch wenn dazwischen gar keine Daten kamen
        // (Trainer aus): frisch aufwärmen, Belastung über die Pause abklingen lassen.
        if (lastRideT !== null && t - lastRideT > 300_000) {
          load *= Math.exp(-(t - lastRideT) / 1000 / s.fallTau);
          riding = null;
          warmDone = 0;
          level = 0;
          candidate = null;
          floorUntil = null;
        }
        riding ??= t;
        lastRideT = t;
      } else if (lastRideT !== null && t - lastRideT > 300_000) {
        // Fahrt vorbei: gewünscht ist Aus; die nächste Fahrt wärmt wieder auf.
        riding = lastRideT = null;
        warmDone = 0;
        level = 0;
        candidate = null;
        floorUntil = null;
      }
      const rideMin = riding === null ? 0 : (t - riding) / 60_000;
      // Belastungsspeicher: schnell rauf, langsam runter; lange Fahrten tragen etwas mehr Wärme.
      const target = 100 * e + (e > 0.3 ? Math.min(8, rideMin * 0.15) : 0);
      const tau = target > load ? s.riseTau : s.fallTau;
      load += (target - load) * (1 - Math.exp(-dt / tau));
      load = clamp(load, 0, 110);
      const room = roomShift(inputs.temp, inputs.humidity, inputs.trust ?? 1, s);
      const demand = clamp(load + room + (inputs.bias ?? 0) + s.personalBias, 0, 100);
      // Aufwärmen ohne Wind: hohe Belastung lässt die Zeit schneller laufen (bis 3×).
      const need =
        warmupMinutes(inputs.trust !== undefined && inputs.trust < 0.2 ? null : inputs.temp) *
        60 *
        s.warmupScale;
      if (riding !== null) warmDone += dt * (1 + 2 * clamp((load - 50) / 50, 0, 1));
      const warming = level === 0 && warmDone < need;
      const warmupLeftSeconds = Math.max(0, Math.ceil(need - warmDone));

      // Wunschstufe: höchste erreichte Aufwärtsschwelle, sonst eine Stufe runter, wenn die Abwärtsschwelle greift.
      let want = level;
      for (let l = 3; l > level; l--)
        if (demand >= /** @type {{at: number}} */ (UP[l]).at) {
          want = l;
          break;
        }
      if (want === level && level > 0 && demand <= /** @type {{at: number}} */ (DOWN[level]).at)
        want = level - 1;
      // Während des Aufwärmens bleibt der Lüfter aus – außer bei sehr hoher Belastung (≥ Schwelle III).
      if (warming && want > 0 && demand < /** @type {{at: number}} */ (UP[3]).at) want = 0;
      // Vom Nutzer angefordert: nicht unter Stufe I.
      if (floorUntil !== null) {
        if (t >= floorUntil) floorUntil = null;
        else if (want < 1) want = 1;
      }

      /** @type {{level: number, inSeconds: number} | null} */
      let next = null;
      if (want !== level) {
        if (candidate?.level !== want) candidate = {level: want, since: t};
        const hold = (
          want > level
            ? /** @type {{hold: number}} */ (UP[want])
            : /** @type {{hold: number}} */ (DOWN[level])
        ).hold;
        const left = hold - (t - candidate.since) / 1000;
        if (left <= 0) {
          level = want;
          candidate = null;
        } else next = {level: want, inSeconds: Math.ceil(left)};
      } else candidate = null;

      const name = (/** @type {number} */ l) => (l === 0 ? 'Aus' : ['I', 'II', 'III'][l - 1]);
      const pct = Math.round(demand);
      let reason;
      if (warming)
        reason = `Aufwärmen ohne Wind: noch ${Math.ceil(warmupLeftSeconds / 60)} min (Raum ${typeof inputs.temp === 'number' ? inputs.temp.toFixed(1).replace('.', ',') + ' °C' : 'unbekannt'}) · Kühlbedarf ${pct} %`;
      else if (next) reason = `Kühlbedarf ${pct} % → ${name(next.level)} in ${next.inSeconds} s`;
      else if (floorUntil !== null && demand < /** @type {{at: number}} */ (UP[1]).at)
        reason = `Kühlung angefordert – mindestens I noch ${Math.ceil((floorUntil - t) / 60_000)} min · Kühlbedarf ${pct} %`;
      else reason = `Kühlbedarf ${pct} % → ${name(level)}`;
      state = {
        level,
        demand: Math.round(demand * 10) / 10,
        load: Math.round(load * 10) / 10,
        phase: warming ? 'Aufwärmen ohne Wind' : riding === null && level === 0 ? 'Bereit' : 'Kühlen',
        warmupLeftSeconds: warming ? warmupLeftSeconds : 0,
        next,
        reason,
      };
      return state;
    },
  };
}
