// @ts-check
// Regelparameter der Lüfterautomatik für 1–N Stufen: Grenzen, Schrittweite, Standardwert, Beschriftung.
// Eine Quelle für Server (Prüfung beim Speichern, Regel) und Oberfläche (Eingabefelder, Vorprüfung).
//
// Schwellen heißen <Signal><Stufe>: watt2 … wattN, hr2 …, temp2 … – ab dieser Schwelle gilt die Stufe.
// Bei 3 Stufen sind das genau die Schlüssel aus SMART RAD 2.0 (control.json bleibt gültig).

/** @typedef {{min: number, max: number, step: number, def: number, label: string, unit: string}} SettingSpec */
/**
 * @typedef {object} SignalSpec
 * @property {'power' | 'hr' | 'temp'} key Eingang der Regel
 * @property {string} prefix Schlüssel-Präfix der Schwellen
 * @property {string} name Name in Begründungen
 * @property {string} label Name in Eingabefeldern
 * @property {string} unit
 * @property {number} decimals
 * @property {number} step
 * @property {[number, number]} first Bereich der Schwelle zur Stufe 2
 * @property {[number, number]} last Bereich der obersten Schwelle
 * @property {[number, number]} defaults Standard für Stufe 2 und oberste Stufe
 * @property {{key: string, label: string, max: number, step: number, def: number}} hysteresis
 */

/** @type {Readonly<Record<'power' | 'hr' | 'temp', SignalSpec>>} */
export const SIGNALS = Object.freeze({
  power: {
    key: 'power',
    prefix: 'watt',
    name: 'Regelwatt',
    label: 'Regelwatt',
    unit: 'W',
    decimals: 0,
    step: 5,
    first: [30, 450],
    last: [50, 600],
    defaults: [180, 250],
    hysteresis: {key: 'hysteresisWatt', label: 'Watt-Hysterese', max: 70, step: 5, def: 20},
  },
  hr: {
    key: 'hr',
    prefix: 'hr',
    name: 'Puls',
    label: 'Puls',
    unit: 'bpm',
    decimals: 0,
    step: 1,
    first: [80, 200],
    last: [90, 220],
    defaults: [140, 160],
    hysteresis: {key: 'hysteresisHr', label: 'Puls-Hysterese', max: 20, step: 1, def: 5},
  },
  temp: {
    key: 'temp',
    prefix: 'temp',
    name: 'Raum',
    label: 'Temperatur',
    unit: '°C',
    decimals: 1,
    step: 0.5,
    first: [10, 40],
    last: [10, 45],
    defaults: [22, 26],
    hysteresis: {key: 'hysteresisTemp', label: 'Temperatur-Hysterese', max: 5, step: 0.5, def: 1},
  },
});
export const ALL_SIGNALS = /** @type {const} */ (['power', 'hr', 'temp']);

/** Zeitparameter (unabhängig von Stufen und Signalen). */
const TIMING = Object.freeze({
  riseSeconds: {min: 5, max: 60, step: 5, def: 10, label: 'Hochregeln nach', unit: 's'},
  fallSeconds: {min: 10, max: 180, step: 5, def: 45, label: 'Runterregeln nach', unit: 's'},
  minSeconds: {min: 0, max: 120, step: 5, def: 15, label: 'Mindestabstand zwischen Funkbefehlen', unit: 's'},
  gapSeconds: {min: 30, max: 600, step: 30, def: 120, label: 'Ohne Daten Stufe halten für', unit: 's'},
  resendSeconds: {min: 0, max: 600, step: 30, def: 0, label: 'Stufe wiederholen alle (0 = nie)', unit: 's'},
});

/**
 * Anpassung an den Körper und den Raum (2.2):
 * - Der Puls steigt beim Losfahren schnell, warm wird einem erst nach einigen Minuten. Deshalb zählt er erst
 *   ab einer Fahrminute mit.
 * - In einer kalten Hütte braucht man weniger Wind als in einer warmen: Watt- und Puls-Schwellen verschieben
 *   sich je °C Abstand zur Bezugstemperatur (kälter → höher, wärmer → niedriger).
 * 0 schaltet die jeweilige Anpassung ab.
 */
const ADAPT = Object.freeze({
  hrWarmupMinutes: {min: 0, max: 30, step: 1, def: 10, label: 'Puls zählt ab Fahrminute', unit: 'min'},
  tempRef: {min: 10, max: 30, step: 0.5, def: 20, label: 'Bezugstemperatur', unit: '°C'},
  tempShiftWatt: {min: 0, max: 15, step: 1, def: 4, label: 'Watt-Schwellen je °C Abstand', unit: 'W/°C'},
  tempShiftHr: {min: 0, max: 5, step: 0.5, def: 1, label: 'Puls-Schwellen je °C Abstand', unit: 'bpm/°C'},
});
/** Größter Temperaturabstand, der die Schwellen verschiebt (darüber bleibt die Verschiebung gleich). */
export const MAX_TEMP_DELTA = 15;
/** Ab dieser Leistung (Regelwatt) gilt man als „fährt“ – für die Aufwärmzeit des Pulses. */
export const ACTIVE_WATT = 40;
/** Längere Pausen setzen die Aufwärmzeit zurück. */
export const ACTIVE_PAUSE_SECONDS = 300;

/**
 * Welche Anpassungen es für die vorhandenen Signale gibt.
 * @param {readonly ('power' | 'hr' | 'temp')[]} signals
 * @param {number} levels
 */
export function adaptKeys(signals, levels) {
  if (levels < 2) return [];
  const has = (/** @type {'power' | 'hr' | 'temp'} */ k) => signals.includes(k);
  return [
    has('hr') ? 'hrWarmupMinutes' : null,
    has('temp') && (has('power') || has('hr')) ? 'tempRef' : null,
    has('temp') && has('power') ? 'tempShiftWatt' : null,
    has('temp') && has('hr') ? 'tempShiftHr' : null,
  ].filter(k => k !== null);
}

const ROMAN = [
  ['X', 10],
  ['IX', 9],
  ['V', 5],
  ['IV', 4],
  ['I', 1],
];
/** @param {number} n */
export function roman(n) {
  let out = '';
  for (const [sym, val] of /** @type {[string, number][]} */ (ROMAN))
    while (n >= val) {
      out += sym;
      n -= val;
    }
  return out;
}
/** Standard-Beschriftungen „Stufe I“ … „Stufe N“. @param {number} n */
export const defaultLevelLabels = n => Array.from({length: n}, (_, i) => `Stufe ${roman(i + 1)}`);

/**
 * Schwellenschlüssel eines Signals für die Stufen 2…N.
 * @param {SignalSpec} sig
 * @param {number} levels
 */
export const thresholdKeys = (sig, levels) =>
  Array.from({length: levels - 1}, (_, i) => `${sig.prefix}${i + 2}`);

/** @param {number} v @param {number} step */
const snap = (v, step) => Math.round(v / step) * step;

/**
 * Alle Regelparameter für eine Stufenzahl und die vorhandenen Signale.
 * @param {string[]} levelLabels Beschriftung je Stufe (Länge = Stufenzahl)
 * @param {readonly ('power' | 'hr' | 'temp')[]} [signals]
 * @returns {{specs: Record<string, SettingSpec>, chains: string[][]}} chains: Schwellen je Signal, die
 *   streng aufsteigend bleiben müssen
 */
export function buildSettings(levelLabels, signals = ALL_SIGNALS) {
  const n = levelLabels.length;
  /** @type {Record<string, SettingSpec>} */
  const specs = {};
  const chains = [];
  for (const key of signals) {
    const sig = SIGNALS[key];
    const keys = thresholdKeys(sig, n);
    keys.forEach((k, i) => {
      const level = i + 2;
      const range = n === 2 || level === 2 ? sig.first : level === n ? sig.last : [sig.first[0], sig.last[1]];
      const [lo, hi] = sig.defaults;
      const def = n <= 2 ? lo : snap(lo + ((hi - lo) * i) / (n - 2), sig.step);
      specs[k] = {
        min: range[0],
        max: range[1],
        step: sig.step,
        def,
        label: `${sig.label} ${levelLabels[i + 1]}`,
        unit: sig.unit,
      };
    });
    if (keys.length) {
      const h = sig.hysteresis;
      specs[h.key] = {min: 0, max: h.max, step: h.step, def: h.def, label: h.label, unit: sig.unit};
    }
    if (keys.length > 1) chains.push(keys);
  }
  for (const k of adaptKeys(signals, n)) specs[k] = ADAPT[k];
  Object.assign(specs, TIMING);
  return {specs, chains};
}

/** Standard: 3 Stufen, alle Signale – die Schlüssel aus SMART RAD 2.0 plus die Anpassung aus 2.2. */
const DEFAULT = buildSettings(defaultLevelLabels(3));
/** @type {Readonly<Record<string, SettingSpec>>} */
export const SETTINGS = Object.freeze(DEFAULT.specs);
/** Schwellen-Paare der Standardregel: die untere muss kleiner als die obere bleiben. */
export const PAIRS = Object.freeze({watt2: 'watt3', hr2: 'hr3', temp2: 'temp3'});

/**
 * Gültiger Wert: Zahl im Bereich und auf dem Raster der Schrittweite.
 * @param {string} key
 * @param {unknown} value
 * @param {Readonly<Record<string, SettingSpec>>} [specs]
 */
export function validSetting(key, value, specs = SETTINGS) {
  const c = specs[key];
  return (
    Boolean(c) &&
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= c.min &&
    value <= c.max &&
    Math.abs(Math.round((value - c.min) / c.step) * c.step + c.min - value) < 1e-4
  );
}

/**
 * Prüft, ob die Schwellen jedes Signals streng aufsteigen.
 * @param {Record<string, number>} settings
 * @param {string[][]} chains
 * @param {string[]} [labels] Stufenbeschriftungen für die Meldung
 * @returns {string | null} Fehlermeldung
 */
export function chainError(settings, chains, labels = defaultLevelLabels(10)) {
  for (const keys of chains)
    for (let i = 1; i < keys.length; i++)
      if (!(settings[keys[i - 1]] < settings[keys[i]]))
        return `Schwelle für ${labels[i]} muss kleiner als ${labels[i + 1]} sein`;
  return null;
}
