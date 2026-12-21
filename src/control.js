// @ts-check
// Lüfterregel und Funkbefehle für 1–N Stufen. SMART RAD weiß nur, was die Funkstation bestätigt GESENDET
// hat – nie, in welcher Stufe der Lüfter IST (keine Rückmeldung). Die Power-Taste ist ein Umschalter: Die
// Automatik drückt sie nur von einem BEKANNTEN Zustand aus (an/aus), entprellt und nie wiederholt. Ist der
// Zustand unbekannt, schaltet sie nur Stufen und bittet um die Angabe „Lüfter ist an/aus“.
// 4.5: „zu kalt“/„zu warm“ ist ein Wunsch des Nutzers und wirkt sofort um eine Stufe (wie ein Klick auf eine
// Empfehlung: ohne Mindestabstand, aber ebenfalls nur von einem bekannten Zustand aus und nie wiederholt).
import {readFileSync, writeFileSync, renameSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {
  SETTINGS,
  SIGNALS,
  ALL_SIGNALS,
  buildSettings,
  thresholdKeys,
  defaultLevelLabels,
  validSetting,
  chainError,
  MAX_TEMP_DELTA,
  ACTIVE_WATT,
  ACTIVE_PAUSE_SECONDS,
} from './public/shared/settings.js';
import {createSmartAuto, PERSONAL_BIAS_LIMIT, FEEDBACK_HOLD_S, CHOICE_HOLD_S} from './demand.js';
import {validSamples, learnedOverview} from './body.js';
import {PROFILES, WARMUP_SCALE_LIMITS} from './learn.js';

/** 3.5: Einträge im Einstellungs-Verlauf (für Rückgängig). */
export const HISTORY_MAX = 30;
import {classicPolicy} from './replay.js';

/** 3.3: Boost-Dauer (höchste Stufe), nötiger Schattenbetrieb. */
export const BOOST_MS = 120_000;
export const SHADOW_MINUTES_REQUIRED = 20;
/** @param {string} mode */
const mode0 = mode => mode !== 'Manuell';
const SMART_ACTIONS = new Set([
  'algorithm_smart',
  'algorithm_classic',
  'fan_power_on',
  'fan_power_off',
  'fan_state_on',
  'fan_state_off',
  'boost_start',
  'boost_stop',
  'comfort_cold',
  'comfort_ok',
  'comfort_warm',
  'cooling_now',
]);
/** Automatik ohne Freigabe: Start nach so langem Treten, Stopp nach so langem Stillstand. */
export const AUTO_ARM_SECONDS = 30;
export const AUTO_DISARM_SECONDS = 300;
/** Längste Tretpause, die beim Anlauf noch zu den 30 s zählt. */
export const AUTO_ARM_GAP_SECONDS = 10;
/** Smart Auto ist für „Aus + drei echte Stufen“ gebaut. */
const SMART_LEVELS = 3;

/** Automatisches Ein-/Ausschalten: Pause zwischen Power und Stufe beim Einschalten. */
export const POWER_SETTLE_MS = 1500;
/** Mindestabstand zwischen zwei Power-Drücken (automatisch oder per Klick). */
export const POWER_GAP_MS = 90_000;
/** Mindest-An- bzw. Mindest-Aus-Zeit nach einem Umschalten, bevor die Automatik zurückschaltet. */
export const POWER_DWELL_MS = 180_000;
/** Höchstens so viele automatische Umschaltungen je Stunde; darüber nur Empfehlung. */
export const POWER_MAX_PER_HOUR = 4;
/** Smart Auto muss so lange „Aus“ wollen (nach seiner eigenen Haltezeit), bevor ausgeschaltet wird. */
export const POWER_OFF_DELAY_MS = 120_000;
/** Doppelklick-Schutz: so lange nach einem Power-Druck wird ein weiterer Klick abgelehnt. */
export const POWER_CLICK_GUARD_MS = 5000;
/** 4.5: So lange gilt „zu kalt/zu warm“ als Wunsch, der den Lüfter sofort schalten darf. */
export const WISH_MS = 60_000;
/** 4.5: Klassisch verschiebt nach „zu kalt/zu warm“ so lange um eine Stufe. */
export const CLASSIC_COMFORT_MS = 15 * 60_000;
/** 4.5: Ausblick („wenn du so weiterfährst“) so oft neu rechnen. */
const FORECAST_EVERY_MS = 10_000;
/** Uhrabweichung, ab der ein Stromausfall der Funkstation sicher nach der letzten Lüfter-Angabe lag. */
const POWER_LOSS_MARGIN_MS = 60_000;
/** Während einer gesperrten Fahrt höchstens so oft „Fahrt läuft noch“ speichern. */
const SUPPRESS_SAVE_MS = 60_000;
const HOUR_MS = 3_600_000;
const FAN_POWER = ['an', 'aus', 'unbekannt'];
const POWER_SOURCES = ['Automatik', 'Nutzer', 'Annahme'];

/**
 * @typedef {'an' | 'aus' | 'unbekannt'} FanPower
 * @typedef {'Automatik' | 'Nutzer' | 'Annahme'} FanPowerSource Annahme = nur rechnerisch (Simulation)
 * @typedef {{lastPressT: number | null, lastToggleT: number | null, times: number[], limitNoted: boolean}} PowerGuard
 *   lastPressT: letzter Power-Versuch, lastToggleT: letzter erfolgreicher Druck, times: automatische Drücke
 */
/** @returns {PowerGuard} */
const newPowerGuard = () => ({lastPressT: null, lastToggleT: null, times: [], limitNoted: false});
const sleep = (/** @type {number} */ ms) =>
  ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();

/**
 * Smart-Auto-Zustand aus der Einstellungsdatei (Abschnitt „smart“; ältere Dateien haben keinen).
 * @param {string | null} file
 */
export function loadSmart(file, defaults = {}) {
  const out = {
    released: false,
    shadowMinutes: 0,
    personalBias: 0,
    algorithm: /** @type {'klassisch' | 'smart'} */ ('klassisch'),
    /** @type {import('./learn.js').ProfileName} */
    profile: 'smart',
    warmupScale: 1,
    /** @type {{at: string, key: 'personalBias' | 'warmupScale' | 'profile', from: any, to: any, reason: string}[]} */
    history: [],
    /** Automatik startet von selbst, sobald 30 s getreten wird (stoppt nach 5 min Stillstand). */
    autoArm: false,
    /** Automatik schaltet den Lüfter selbst ein und aus (nur von einem bekannten Zustand aus). */
    autoPower: true,
    /**
     * 4.5: Eine Stufentaste schaltet den ausgeschalteten Lüfter ein (server.js: Standard an). Dann ist er nach
     * jeder gesendeten Stufe sicher an, Einschalten braucht kein Power, und „Stufe I, dann Power“ schaltet ihn
     * immer aus – auch wenn der gemerkte Zustand falsch oder unbekannt war.
     */
    levelStarts: false,
    /** @type {{power: FanPower, source: FanPowerSource | null, at: string | null} | null} Lüfter an/aus */
    fan: null,
    /** @type {{since: string, lastRideAt: string} | null} Nutzer hat eingegriffen: kein Selbststart bis Fahrtende */
    suppress: null,
    /** 4.5: aus „zu kalt/passt/zu warm“ lernen */
    learn: true,
    /** @type {import('./body.js').ComfortSample[]} 4.5: gemerkte Rückmeldungen (älteste zuerst) */
    comfort: [],
    ...defaults,
  };
  if (!file) return out;
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'))?.smart;
    if (!s || typeof s !== 'object') return out;
    if (typeof s.released === 'boolean') out.released = s.released;
    if (Number.isFinite(s.shadowMinutes) && s.shadowMinutes >= 0)
      out.shadowMinutes = Math.min(1e6, s.shadowMinutes);
    if (Number.isFinite(s.personalBias) && Math.abs(s.personalBias) <= PERSONAL_BIAS_LIMIT)
      out.personalBias = s.personalBias;
    if (typeof s.autoArm === 'boolean') out.autoArm = s.autoArm;
    if (typeof s.autoPower === 'boolean') out.autoPower = s.autoPower;
    if (typeof s.levelStarts === 'boolean') out.levelStarts = s.levelStarts;
    if (typeof s.learn === 'boolean') out.learn = s.learn;
    out.comfort = validSamples(s.comfort);
    const f = s.fan;
    if (f && FAN_POWER.includes(f.power))
      out.fan = {
        power: f.power,
        source: POWER_SOURCES.includes(f.source) ? f.source : null,
        at: typeof f.at === 'string' ? f.at : null,
      };
    const p = s.suppress;
    if (p && typeof p.since === 'string' && typeof p.lastRideAt === 'string')
      out.suppress = {since: p.since, lastRideAt: p.lastRideAt};
    if (s.algorithm === 'klassisch') out.algorithm = 'klassisch';
    else if (s.algorithm === 'smart' && out.released) out.algorithm = 'smart';
    if (typeof s.profile === 'string' && Object.hasOwn(PROFILES, s.profile)) out.profile = s.profile;
    const [lo, hi] = WARMUP_SCALE_LIMITS;
    if (Number.isFinite(s.warmupScale) && s.warmupScale >= lo && s.warmupScale <= hi)
      out.warmupScale = s.warmupScale;
    if (Array.isArray(s.history))
      out.history = s.history
        .filter(
          (/** @type {any} */ h) =>
            h && ['personalBias', 'warmupScale', 'profile'].includes(h.key) && typeof h.reason === 'string',
        )
        .slice(-HISTORY_MAX);
  } catch {
    // keine oder kaputte Datei: Standard
  }
  return out;
}

export {SETTINGS, validSetting};
const RETRY_MS = 5000;
/** Versuche je Stufentaste bei Netzwerkfehlern (die Power-Taste immer nur einmal). */
const PRESS_ATTEMPTS = 2;

/** @typedef {{label: string, button: string}} FanLevel Beschriftung und ESPHome-Taste einer Stufe */
/** @type {FanLevel[]} */
export const DEFAULT_LEVELS = defaultLevelLabels(3).map(label => ({label, button: label}));
export const DEFAULT_POWER_BUTTON = 'Power umschalten';

/**
 * @typedef {object} Rule
 * @property {string[]} labels Beschriftung je Stufe
 * @property {Record<string, import('./public/shared/settings.js').SettingSpec>} specs
 * @property {string[][]} chains
 * @property {{key: 'power' | 'hr' | 'temp', name: string, unit: string, d: number, t: string[], h: string}[]} signals
 */
/**
 * Regel aus Stufen und vorhandenen Signalen.
 * @param {string[]} [labels]
 * @param {readonly ('power' | 'hr' | 'temp')[]} [signals]
 * @returns {Rule}
 */
export function buildRule(labels = defaultLevelLabels(3), signals = ALL_SIGNALS) {
  const {specs, chains} = buildSettings(labels, signals);
  return {
    labels,
    specs,
    chains,
    signals: signals.map(key => {
      const sig = SIGNALS[key];
      return {
        key,
        name: sig.name,
        unit: sig.unit,
        d: sig.decimals,
        t: thresholdKeys(sig, labels.length),
        h: sig.hysteresis.key,
      };
    }),
  };
}
const DEFAULT_RULE = buildRule();

/** @param {Rule} [rule] */
export function defaultSettings(rule = DEFAULT_RULE) {
  return Object.fromEntries(Object.entries(rule.specs).map(([k, c]) => [k, c.def]));
}

/**
 * Gespeicherte Einstellungen, jeder Wert für sich geprüft; Ungültiges fällt auf den Standard zurück.
 * Passt eine Schwellen-Kette nicht (nicht aufsteigend), gilt für diese Kette der Standard.
 * @param {string | null} file
 * @param {Rule} [rule]
 */
export function loadSettings(file, rule = DEFAULT_RULE) {
  const s = defaultSettings(rule);
  if (!file) return s;
  let data = null;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return s;
  }
  const stored = data?.settings ?? data;
  if (stored && typeof stored === 'object')
    for (const key of Object.keys(rule.specs))
      if (validSetting(key, stored[key], rule.specs)) s[key] = stored[key];
  for (const chain of rule.chains)
    if (chainError(s, [chain], rule.labels)) for (const key of chain) s[key] = rule.specs[key].def;
  return s;
}

/**
 * Stufe für ein Signal. Hysterese hilft nur, eine schon erreichte Stufe zu HALTEN.
 * @param {number | null} value
 * @param {number[]} thresholds Schwellen für Stufe 2…N
 * @param {number} hysteresis
 * @param {number | null} current aktuelle Stufe (null = unbekannt)
 */
export function levelForThresholds(value, thresholds, hysteresis, current) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const cur = current ?? 1;
  for (let i = thresholds.length - 1; i >= 0; i--) {
    const level = i + 2;
    if (value >= thresholds[i] - (cur >= level ? hysteresis : 0)) return level;
  }
  return 1;
}
/** 3-Stufen-Form (wie 2.0): Schwellen für Stufe II und III. */
export function levelFor(value, t2, t3, hysteresis, current) {
  return levelForThresholds(value, [t2, t3], hysteresis, current);
}

const fmt = (v, d) => v.toLocaleString('de-DE', {minimumFractionDigits: d, maximumFractionDigits: d});

/**
 * @typedef {object} Adaptation Wie Körper und Raum die Schwellen gerade verändern.
 * @property {number | null} roomDelta Raumtemperatur minus Bezugstemperatur (begrenzt), null = unbekannt
 * @property {{power: number, hr: number, temp: number}} shift Verschiebung der Schwellen je Signal
 * @property {boolean} hrCounts zählt der Puls schon mit (Aufwärmzeit vorbei)?
 * @property {number} warmupLeftSeconds Restzeit bis der Puls zählt
 */
/**
 * Anpassung der Schwellen an Aufwärmen und Raumtemperatur.
 * @param {{power?: number | null, hr?: number | null, temp?: number | null}} inputs
 * @param {Record<string, number>} s
 * @param {Rule} rule
 * @param {{activeSeconds?: number}} [ctx] activeSeconds: so lange wird schon gefahren (Standard: lange)
 * @returns {Adaptation}
 */
export function adaptation(inputs, s, rule, ctx = {}) {
  const has = (/** @type {string} */ k) => rule.signals.some(sig => sig.key === k);
  const temp = inputs.temp;
  const roomDelta =
    has('temp') && typeof temp === 'number' && Number.isFinite(temp) && Number.isFinite(s.tempRef)
      ? Math.max(-MAX_TEMP_DELTA, Math.min(MAX_TEMP_DELTA, temp - s.tempRef))
      : null;
  // Wärmer als die Bezugstemperatur → Schwellen sinken (früher mehr Wind), kälter → sie steigen.
  const by = (/** @type {number | undefined} */ perDegree) =>
    roomDelta === null || !perDegree ? 0 : Math.round(-roomDelta * perDegree) || 0;
  const warmup = has('hr') ? (s.hrWarmupMinutes ?? 0) * 60 : 0;
  const active = ctx.activeSeconds ?? Infinity;
  return {
    roomDelta,
    shift: {power: has('power') ? by(s.tempShiftWatt) : 0, hr: has('hr') ? by(s.tempShiftHr) : 0, temp: 0},
    hrCounts: active >= warmup,
    warmupLeftSeconds: Math.max(0, Math.ceil(warmup - Math.min(active, warmup))),
  };
}

/**
 * Wirksame Schwellen je Signal (nach Raumtemperatur verschoben).
 * @param {Rule} rule
 * @param {Record<string, number>} s
 * @param {Adaptation} adapt
 */
export function effectiveThresholds(rule, s, adapt) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const sig of rule.signals) for (const k of sig.t) out[k] = s[k] + adapt.shift[sig.key];
  return out;
}

/**
 * Reine Regel: was die Signale verlangen, ohne und mit Hysterese, und warum.
 * @param {{power?: number | null, hr?: number | null, temp?: number | null}} inputs
 * @param {Record<string, number>} s Einstellungen
 * @param {number | null} current
 * @param {Rule} [rule]
 * @param {{activeSeconds?: number}} [ctx] Fahrzeit für die Aufwärmzeit des Pulses
 */
export function evaluate(inputs, s, current, rule = DEFAULT_RULE, ctx = {}) {
  const adapt = adaptation(inputs, s, rule, ctx);
  const eff = effectiveThresholds(rule, s, adapt);
  /** @type {number | null} */
  let requested = null;
  /** @type {number | null} */
  let target = null;
  /** Stufe, die der Puls verlangen würde, solange er noch nicht zählt. */
  let hrWaiting = null;
  const why = [];
  for (const sig of rule.signals) {
    const v = inputs[sig.key] ?? null;
    const thresholds = sig.t.map(k => eff[k]);
    let raw = levelForThresholds(v, thresholds, 0, 1);
    let held = levelForThresholds(v, thresholds, s[sig.h] ?? 0, current);
    if (sig.key === 'hr' && !adapt.hrCounts) {
      // Aufwärmen: der Puls ist da, verlangt aber höchstens die unterste Stufe.
      hrWaiting = raw;
      raw = held = raw === null ? null : 1;
    }
    if (raw !== null) requested = Math.max(requested ?? 0, raw);
    if (held !== null) {
      if (target === null || held > target) {
        target = held;
        why.length = 0;
      }
      if (held === target) why.push({sig, v: /** @type {number} */ (v), level: held});
    }
  }
  const name = (/** @type {number} */ level) => rule.labels[level - 1];
  let reason;
  if (target === null) reason = 'Keine aktuellen Werte';
  else if (target === 1)
    reason = rule.labels.length > 1 ? `Alle Werte unter ${name(2)}` : 'Nur eine Stufe eingerichtet';
  else
    reason =
      why
        .map(
          ({sig, v, level}) =>
            `${sig.name} ${fmt(v, sig.d)} ${sig.unit} ≥ ${fmt(eff[sig.t[level - 2]] - (level <= (current ?? 1) ? s[sig.h] : 0), sig.d)}`,
        )
        .join(' · ') + ` → ${name(target)}`;
  const notes = [];
  if (hrWaiting !== null && hrWaiting > (target ?? 1))
    notes.push(
      `Puls zählt erst ab Minute ${s.hrWarmupMinutes} (Aufwärmen, noch ${Math.ceil(adapt.warmupLeftSeconds / 60)} min)`,
    );
  if (notes.length && target !== null) reason += ` · ${notes.join(' · ')}`;
  return {requested, target, reason, adapt, effective: eff};
}

/**
 * @typedef {object} FanControllerOptions
 * @property {import('./store.js').TelemetryStore} store
 * @property {{press(name: string): Promise<boolean>}} fan Funkstation (EsphomeDevice oder Test-Ersatz)
 * @property {string | null} [settingsFile]
 * @property {import('./types.js').Clock} [clock] Wanduhr für Zeitstempel im Protokoll
 * @property {import('./types.js').Clock} [mono] Monotone Uhr für alle Wartezeiten (Standard: clock)
 * @property {FanLevel[]} [levels] Stufen 1…N (Standard: Stufe I–III)
 * @property {string | null} [powerButton] ESPHome-Taste zum Ein/Aus-Umschalten (null = keine)
 * @property {readonly ('power' | 'hr' | 'temp')[]} [signals] Eingänge der Regel (Standard: alle)
 * @property {number} [pressRetryMs] Wartezeit vor dem zweiten Versuch einer Stufentaste
 * @property {() => ({ftp?: number | null, hrMax?: number | null} | null)} [athlete] FTP/HFmax für Smart Auto
 * @property {{released?: boolean, algorithm?: 'klassisch' | 'smart', autoArm?: boolean, autoPower?: boolean, levelStarts?: boolean}} [smartDefaults]
 *   Startwerte, solange die Einstellungsdatei nichts anderes sagt (SMART RAD: Smart Auto frei, Automatik
 *   startet beim Losfahren; Tests: alles aus außer autoPower)
 * @property {number} [powerSettleMs] Pause zwischen Power und Stufe beim Einschalten
 */
export class FanController {
  /** @param {FanControllerOptions} options */
  constructor({
    store,
    fan,
    settingsFile = null,
    clock = () => Date.now(),
    mono = clock,
    levels = DEFAULT_LEVELS,
    powerButton = DEFAULT_POWER_BUTTON,
    signals = ALL_SIGNALS,
    pressRetryMs = 1500,
    athlete = () => null,
    smartDefaults = {},
    powerSettleMs = POWER_SETTLE_MS,
  }) {
    if (!levels.length) throw new Error('Mindestens eine Lüfterstufe nötig');
    this.store = store;
    this.fan = fan;
    this.settingsFile = settingsFile;
    this.clock = clock;
    this.mono = mono;
    this.levels = levels;
    this.powerButton = powerButton;
    this.pressRetryMs = pressRetryMs;
    this.powerSettleMs = powerSettleMs;
    this.rule = buildRule(
      levels.map(l => l.label),
      signals,
    );
    this.settings = loadSettings(settingsFile, this.rule);
    /** @type {number | null} zuletzt bestätigt gesendete Stufe (null nach Power-Taste oder unbekannt) */
    this.lastSentLevel = null;
    /** @type {'Manuell' | 'Automatik' | 'Simulation'} */
    this.mode = 'Manuell';
    /** @type {number | null} level the ESP confirmed it sent while automation runs (null = unknown) */
    this.current = null;
    /** @type {number | null} simulated level */
    this.sim = null;
    /** @type {{level: number, since: number} | null} a change waiting for rise/fall time */
    this.candidate = null;
    /** @type {number | null} */
    this.gapSince = null;
    /** @type {number | null} */
    this.lastSentAt = null;
    /** @type {number | null} */
    this.lastFailAt = null;
    /** @type {{label: string, at: string} | null} zuletzt von der Funkstation bestätigt gesendet */
    this.lastSent = null;
    /** @type {{label: string, at: string, ok: boolean, error: string | null} | null} letzter Versuch */
    this.lastAttempt = null;
    /** Funkbefehle laufen nacheinander durch diese Kette (nie zwei gleichzeitig zur Funkstation). */
    this.queue = Promise.resolve();
    /** Anzahl wartender oder laufender Befehle. */
    this.pending = 0;
    /** @type {number | null} monotoner Beginn der aktuellen Fahrt (für die Aufwärmzeit des Pulses) */
    this.activeSince = null;
    /** @type {number | null} monoton: zuletzt gefahren */
    this.lastActiveT = null;
    /** @type {{requested: number | null, target: number | null, stabilized: number | null, reason: string, phase: string, adapt: Adaptation | null, effective: Record<string, number> | null, activeSeconds: number}} */
    this.decision = {
      requested: null,
      target: null,
      stabilized: null,
      reason: 'Noch nicht berechnet',
      phase: 'Bereit',
      adapt: null,
      effective: null,
      activeSeconds: 0,
    };
    this.log = [];
    this.athlete = athlete;
    /** 3.3: Smart Auto – Freigabe, Schattenminuten, persönlicher Regler, gewählter Algorithmus (gespeichert). */
    this.smartConf = loadSmart(settingsFile, smartDefaults);
    /** Automatik von selbst gestartet (dann stoppt sie auch von selbst nach der Fahrt). */
    this.autoStarted = false;
    /**
     * Nutzer hat in dieser Fahrt eingegriffen (Stopp, Stufe, Power) → nicht wieder selbst starten. Gilt bis
     * AUTO_DISARM_SECONDS ohne Treten und übersteht einen Neustart (gespeichert unter smart.suppress).
     */
    this.autoSuppressed = false;
    /** @type {number | null} monoton: Eingriff bzw. zuletzt gespeicherte Fahrt beim Laden */
    this.suppressT = null;
    /** @type {number | null} monoton: zuletzt „Fahrt läuft noch“ für die Sperre gespeichert */
    this.suppressSavedT = null;
    const sup = this.smartConf.suppress;
    if (sup) {
      const ago = this.clock() - Date.parse(sup.lastRideAt);
      if (Number.isFinite(ago) && ago < AUTO_DISARM_SECONDS * 1000) {
        this.autoSuppressed = true;
        this.suppressT = this.suppressSavedT = this.mono() - Math.max(0, ago);
      } else this.smartConf.suppress = null;
    }
    /** @type {number | null} */
    this.pedalSince = null;
    /** @type {number | null} */
    this.lastPedalAt = null;
    if (levels.length !== SMART_LEVELS) this.smartConf.algorithm = 'klassisch';
    /** @type {Record<string, number> | null} Einstellungen von Smart Auto für die Wiedergabe */
    this.smartSettings = this.effectiveSmart();
    // Ohne Athletenprofil anlegen: das Profil ist beim Bau der Steuerung evtl. noch nicht bereit (Startreihenfolge).
    this.smartAuto = createSmartAuto({
      settings: this.effectiveSmart(),
      samples: this.smartConf.learn ? this.smartConf.comfort : [],
    });
    /** @type {import('./demand.js').SmartState | null} */
    this.smartState = null;
    /**
     * Lüfter an/aus: aus Angaben des Nutzers und eigenen Power-Drücken bekannt, gespeichert (übersteht einen
     * Neustart). „unbekannt“ nach einem fehlgeschlagenen Power-Druck oder Umschalten von unbekannt aus.
     */
    const fanState = this.smartConf.fan;
    /** @type {FanPower} */
    this.fanPower = fanState?.power ?? 'unbekannt';
    /** @type {FanPowerSource | null} wer den Zustand zuletzt gesetzt hat */
    this.fanPowerSource = fanState?.source ?? null;
    /** @type {string | null} wann (ISO) */
    this.fanPowerAt = fanState?.at ?? null;
    /** @type {FanPower} An/Aus in der Simulation – nur rechnerisch, nie gespeichert */
    this.simPower = 'unbekannt';
    /** Ein Power-Druck ist eingereiht oder läuft: kein zweiter (Doppelklick, Automatik). */
    this.powerBusy = false;
    /** Entprellung je Betriebsart (Simulation zählt getrennt, monoton). */
    this.powerGuards = {real: newPowerGuard(), sim: newPowerGuard()};
    /** @type {number | null} monoton: seit wann Smart Auto ohne Unterbrechung „Aus“ will */
    this.zeroSince = null;
    /** @type {{kind: 'power_on' | 'power_off', text: string} | null} Empfehlung, die nur ein Klick ausführt */
    this.recommendation = null;
    /** @type {number | null} monoton: Boost bis */
    this.boostUntil = null;
    /** @type {{label: 'zu kalt' | 'zu warm', dir: -1 | 1, at: number} | null} letzte Komfort-Rückmeldung */
    this.comfort = null;
    /** @type {number | null} monoton: bis dahin darf der Wunsch „zu kalt/zu warm“ sofort schalten */
    this.wishUntil = null;
    /** @type {{delta: number, until: number, now: boolean} | null} Komfort-Verschiebung in „Klassisch“ (Stufen) */
    this.classicComfort = null;
    /** @type {{level: number, inSeconds: number} | null} Ausblick: nächster Wechsel, wenn alles so bleibt */
    this.outlook = null;
    this.outlookT = -Infinity;
    /** @type {{t: number, v: number}[]} Leistung der letzten 3 min (für Smart Auto) */
    this.powerRing = [];
    /** @type {ReturnType<typeof classicPolicy> | null} „Klassisch“ im Schatten, wenn Smart Auto regelt */
    this.classicShadow = null;
    /** @type {string | null} Stufe des jeweils anderen Algorithmus (Schattenbetrieb) */
    this.shadowLabel = null;
    this.shadowSeconds = 0;
    /** @type {((action: string, status: string) => void) | null} 3.2: Ereignisse in die Aufzeichnung */
    this.onRecord = null;
    store.controlView = now => this.view(now);
  }
  entries() {
    return this.log.slice(-100).reverse();
  }
  record(action, status) {
    this.log.push({at: new Date(this.clock()).toISOString(), action, status});
    if (this.log.length > 200) this.log.shift();
    try {
      this.onRecord?.(action, status);
    } catch {
      // Die Aufzeichnung darf die Regel nie stören.
    }
  }
  /** Wartet, bis alle eingereihten Funkbefehle erledigt sind. */
  idle() {
    return this.queue;
  }
  /**
   * Reiht einen Funkbefehl ein. Er startet erst, wenn der vorige fertig ist.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  enqueue(fn) {
    this.pending++;
    const run = this.queue.then(fn).finally(() => {
      this.pending--;
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  inputs(now) {
    const v = k => {
      const m = this.store.measurement(k, now);
      return m.status === 'valid' ? m.value : null;
    };
    return {power: v('rulePower'), hr: v('heartRate'), temp: v('temperature')};
  }
  canArm(now = this.clock()) {
    if (this.mode === 'Automatik') return {ok: false, reason: 'Automatik ist bereits freigegeben'};
    const r = this.store.readiness(now);
    if (!r.fan.ok) return {ok: false, reason: r.fan.reason};
    if (!r.rule.ok) return {ok: false, reason: r.rule.reason};
    return {ok: true, reason: 'Bereit'};
  }

  /**
   * Monotone Zeit zum Wanduhr-Zeitpunkt now: Wartezeiten überstehen Uhrzeitsprünge.
   * @param {number} now
   */
  elapsedAt(now) {
    return this.mono() + (now - this.clock());
  }

  /**
   * Fahrzeit für die Aufwärmzeit des Pulses: läuft, solange getreten wird (Regelwatt ≥ ACTIVE_WATT, ohne
   * Leistungswerte genügt ein gültiger Puls). Pausen bis ACTIVE_PAUSE_SECONDS zählen mit – man bleibt warm.
   * @param {{power: number | null, hr: number | null}} inputs
   * @param {number} t monoton
   */
  activeSeconds(inputs, t) {
    const riding = inputs.power !== null ? inputs.power >= ACTIVE_WATT : inputs.hr !== null;
    if (riding) {
      this.activeSince ??= t;
      this.lastActiveT = t;
    } else if (this.lastActiveT !== null && t - this.lastActiveT > ACTIVE_PAUSE_SECONDS * 1000) {
      this.activeSince = null;
      this.lastActiveT = null;
    }
    return this.activeSince === null ? 0 : Math.max(0, (t - this.activeSince) / 1000);
  }

  /**
   * Wird gerade getreten? Maßgeblich ist die Leistung des Trainers; ohne gültige Leistung (kein Trainer,
   * Trainer aus) zählt ein gültiger Puls als Treten.
   * @param {number} now
   */
  pedalingAt(now) {
    const p = this.store.measurement('power', now);
    if (p.status === 'valid' && typeof p.value === 'number') return p.value >= ACTIVE_WATT;
    const hr = this.store.measurement('heartRate', now);
    return hr.status === 'valid' && typeof hr.value === 'number' && hr.value > 0;
  }

  /**
   * Nutzer greift ein (Stopp, manuelle Stufe, Power): in dieser Fahrt nicht wieder von selbst starten.
   * Gespeichert, damit ein Neustart mitten in der Fahrt die Entscheidung nicht übergeht.
   * @param {number} now
   * @param {number} t monoton
   */
  suppressAutoArm(now, t) {
    const at = new Date(now).toISOString();
    this.autoSuppressed = true;
    this.suppressT = this.suppressSavedT = t;
    this.smartConf.suppress = {since: this.smartConf.suppress?.since ?? at, lastRideAt: at};
    this.saveFile();
  }
  clearSuppress() {
    const had = this.autoSuppressed || this.smartConf.suppress !== null;
    this.autoSuppressed = false;
    this.suppressT = this.suppressSavedT = null;
    if (!had) return;
    this.smartConf.suppress = null;
    this.saveFile();
  }

  /**
   * Automatik ohne Freigabe: startet von selbst, sobald AUTO_ARM_SECONDS lang (Lücken bis AUTO_ARM_GAP_SECONDS)
   * getreten wird, und stoppt nach AUTO_DISARM_SECONDS Stillstand wieder (nur wenn sie selbst gestartet war).
   * Ein Eingriff des Nutzers (Stopp, manuelle Stufe, Power) gilt bis zum Ende der Fahrt (auch über einen
   * Neustart). Am Fahrtende schaltet die Automatik einen bekannt eingeschalteten Lüfter aus (autoPower).
   * @param {number} now
   * @param {number} t monoton
   */
  autoArmTick(now, t) {
    const pedaling = this.pedalingAt(now);
    if (pedaling) {
      this.pedalSince ??= t;
      this.lastPedalAt = t;
    } else if (this.lastPedalAt !== null && t - this.lastPedalAt >= AUTO_DISARM_SECONDS * 1000) {
      this.pedalSince = this.lastPedalAt = null;
      this.rideOver(now, t);
    } else if (this.lastPedalAt === null || t - this.lastPedalAt > AUTO_ARM_GAP_SECONDS * 1000) {
      // Anlauf abgebrochen: die 30 s zählen beim nächsten Treten neu.
      this.pedalSince = null;
    }
    if (this.autoSuppressed) {
      // Die Sperre endet nach AUTO_DISARM_SECONDS ohne Treten – auch wenn der Eingriff nach der Fahrt kam.
      const last = Math.max(this.suppressT ?? -Infinity, this.lastPedalAt ?? -Infinity);
      if (!pedaling && t - last >= AUTO_DISARM_SECONDS * 1000) this.clearSuppress();
      else if (
        pedaling &&
        this.smartConf.suppress &&
        t - (this.suppressSavedT ?? -Infinity) >= SUPPRESS_SAVE_MS
      ) {
        this.suppressSavedT = t;
        this.smartConf.suppress.lastRideAt = new Date(now).toISOString();
        this.saveFile();
      }
    }
    if (!this.smartConf.autoArm || this.mode !== 'Manuell' || this.autoSuppressed) return;
    if (this.pedalSince === null || t - this.pedalSince < AUTO_ARM_SECONDS * 1000) return;
    if (!this.canArm(now).ok) return;
    this.mode = 'Automatik';
    this.autoStarted = true;
    this.startSmartRun();
    this.current = null;
    this.candidate = null;
    this.gapSince = null;
    this.lastFailAt = null;
    const power = !this.smartConf.autoPower
      ? 'Ein/Aus nur per Klick'
      : this.levelStarts
        ? 'Lüfter wird bei Bedarf selbst ein- und ausgeschaltet'
        : this.fanPower === 'unbekannt'
          ? 'Lüfterzustand unbekannt – nur Stufen, bis „Lüfter ist an/aus“ angegeben ist'
          : `Lüfter ist ${this.fanPower}, wird bei Bedarf selbst ein- und ausgeschaltet`;
    this.record(
      'auto_start',
      `von selbst beim Losfahren (${this.algorithm === 'smart' ? 'Smart Auto' : 'Klassisch'}) – ${power}`,
    );
  }

  /**
   * Fahrt vorbei (AUTO_DISARM_SECONDS ohne Treten): Sperre aufheben, bekannt eingeschalteten Lüfter
   * ausschalten (autoPower, Sensorstation erreichbar), selbst gestartete Automatik stoppen.
   * @param {number} now
   * @param {number} t monoton
   */
  rideOver(now, t) {
    this.clearSuppress();
    /** @type {string | null} Grund, warum nicht ausgeschaltet wurde – oder 'aus' */
    let off = null;
    if (this.mode !== 'Manuell' && this.smartConf.autoPower && this.powerButton && this.power === 'an') {
      const why = `Fahrt vorbei – ${AUTO_DISARM_SECONDS / 60} min Stillstand`;
      const hold = this.powerHold(t, {urgent: true});
      if (this.powerBusy || this.pending > 0) off = 'Befehl läuft';
      else if (hold) off = hold.text;
      else if (this.mode !== 'Simulation' && !this.store.links.sensor.connected)
        off = 'Sensorstation nicht erreichbar (Datenlücke)';
      else if (this.mode !== 'Simulation' && !this.store.links.fan.connected)
        off = 'Funkstation nicht erreichbar';
      if (off) this.record('auto_power_off', `nicht geschaltet: ${off} – Lüfter bleibt an`);
      else {
        this.autoPower('off', null, now, t, why);
        off = 'aus';
      }
    }
    if (this.autoStarted && this.mode === 'Automatik') {
      this.mode = 'Manuell';
      this.boostUntil = null;
      this.recommendation = null;
      this.zeroSince = null;
      const fan = off === 'aus' ? 'Lüfter wird ausgeschaltet' : 'Lüfter bleibt in seinem letzten Zustand';
      this.record('auto_stop', `von selbst nach ${AUTO_DISARM_SECONDS / 60} min Stillstand; ${fan}`);
    }
    this.autoStarted = false;
  }

  /** Wirksamer An/Aus-Zustand: in der Simulation der rechnerische. */
  get power() {
    return this.mode === 'Simulation' ? this.simPower : this.fanPower;
  }
  /** Schaltet eine Stufentaste den Lüfter ein? Ohne Power-Taste gibt es kein Aus und nichts zu unterscheiden. */
  get levelStarts() {
    return this.smartConf.levelStarts && Boolean(this.powerButton);
  }
  /** @returns {PowerGuard} */
  get guard() {
    return this.mode === 'Simulation' ? this.powerGuards.sim : this.powerGuards.real;
  }
  /**
   * Echten Lüfterzustand setzen und speichern (übersteht einen Neustart).
   * @param {FanPower} power
   * @param {FanPowerSource | null} source
   */
  setFanPower(power, source) {
    this.fanPower = power;
    this.fanPowerSource = source;
    this.fanPowerAt = new Date(this.clock()).toISOString();
    this.smartConf.fan = {power, source, at: this.fanPowerAt};
    const err = this.saveFile();
    if (err) this.record('Lüfterzustand', `nicht gespeichert: ${err}`);
  }
  /**
   * 4.5: War der Strom der Funkstation weg (z. B. Umzug, Hauptschalter), nachdem der Lüfter zuletzt als „an“
   * bekannt war? Dann läuft er wohl nicht mehr – sicher ist es nicht: Zustand unbekannt, der Nutzer gibt ihn an.
   * „aus“ bleibt „aus“. Ohne das hält die Automatik einen stehenden Lüfter für an und schaltet ihn nie ein.
   * @param {number} now
   */
  checkPowerLoss(now) {
    if (this.fanPower !== 'an' || this.powerBusy) return;
    const boot = this.store.fanPoweredUpAt(now);
    if (boot === null || !(Date.parse(this.fanPowerAt ?? '') < boot - POWER_LOSS_MARGIN_MS)) return;
    this.setFanPower('unbekannt', null);
    this.current = null;
    this.record(
      'Lüfterzustand',
      this.levelStarts
        ? 'Strom war weg – jetzt unbekannt, die nächste Stufe schaltet ihn ein'
        : 'Strom war weg – jetzt unbekannt, bitte „Lüfter ist an/aus“ angeben',
    );
  }
  /** 4.5: Stufe, die gerade weht: 0 = Aus, null = unbekannt. */
  get blowing() {
    if (this.power === 'aus') return 0;
    if (this.mode === 'Simulation') return this.sim;
    return this.mode === 'Automatik' ? this.current : this.lastSentLevel;
  }
  /** „Zu warm“ gerade gemeldet, Lüfter gilt als an – vielleicht steht er doch? @param {number} t monoton */
  askFan(t) {
    return (
      !this.levelStarts && // sonst schaltet ihn die nächste Stufe ohnehin ein
      this.fanPower === 'an' &&
      this.mode === 'Automatik' &&
      !this.powerBusy &&
      this.comfort?.dir === 1 &&
      t - this.comfort.at < WISH_MS
    );
  }
  /** Grund für einen Wunsch: Rückmeldung oder Stufe von Hand. */
  get wishText() {
    return this.comfort ? `${this.comfort.label} gemeldet` : 'von Hand gewählt';
  }
  /** Gilt gerade ein Wunsch „zu kalt/zu warm“ oder „Stufe von Hand“? @param {number} t monoton */
  wishing(t) {
    return this.wishUntil !== null && t < this.wishUntil;
  }
  /**
   * Warum die Automatik jetzt nicht umschalten darf (null = darf): höchstens POWER_MAX_PER_HOUR je Stunde,
   * POWER_GAP_MS nach jedem Power-Versuch, POWER_DWELL_MS nach jedem Umschalten.
   * @param {number} t monoton
   * @param {{urgent?: boolean, wish?: boolean, soft?: boolean}} [o] urgent (Fahrtende, Boost): ohne Mindestabstand und Mindestzeit;
   *   wish (4.5, „zu kalt/zu warm“): wie ein Klick – nur der Doppelklick-Schutz; soft (4.5): eine Stufentaste
   *   schaltet ein, kein Power – die Höchstzahl gilt nicht
   * @returns {{text: string, wait: number, limit: boolean} | null}
   */
  powerHold(t, {urgent = false, wish = false, soft = false} = {}) {
    const g = this.guard;
    if (wish) {
      const wait = g.lastPressT === null ? 0 : g.lastPressT + POWER_CLICK_GUARD_MS - t;
      return wait > 0 ? {text: 'Power gerade erst gesendet', wait, limit: false} : null;
    }
    g.times = g.times.filter(x => t - x < HOUR_MS);
    if (!soft && g.times.length >= POWER_MAX_PER_HOUR)
      return {
        text: `Automatik hat schon ${POWER_MAX_PER_HOUR}× in 1 h umgeschaltet`,
        wait: g.times[0] + HOUR_MS - t,
        limit: true,
      };
    g.limitNoted = false;
    if (urgent) return null;
    const gap = g.lastPressT === null ? 0 : g.lastPressT + POWER_GAP_MS - t;
    const dwell = g.lastToggleT === null ? 0 : g.lastToggleT + POWER_DWELL_MS - t;
    if (gap <= 0 && dwell <= 0) return null;
    const text =
      dwell >= gap
        ? `Mindestzeit nach dem letzten Umschalten (${POWER_DWELL_MS / 60000} min)`
        : `Mindestabstand zwischen zwei Power-Drücken (${POWER_GAP_MS / 1000} s)`;
    return {text, wait: Math.max(gap, dwell), limit: false};
  }
  /**
   * Bekannter Zustand und ein Wechsel ist fällig: mit autoPower schaltet die Automatik selbst (entprellt),
   * sonst – oder über der Höchstzahl je Stunde – bleibt es eine Empfehlung, die ein Klick ausführt.
   * @param {'on' | 'off'} dir
   * @param {number | null} level Stufe nach dem Einschalten
   * @param {number} now
   * @param {number} t monoton
   * @param {string} text Grund (Empfehlung und Protokoll)
   * @param {{delay?: number, urgent?: boolean, wish?: boolean}} [o] delay: Restwartezeit vor dem Ausschalten (ms)
   */
  powerStep(dir, level, now, t, text, {delay = 0, urgent = false, wish = false} = {}) {
    const kind = dir === 'on' ? 'power_on' : 'power_off';
    const recommend = () => {
      this.recommendation = {kind, text};
      this.decision.phase =
        dir === 'on' ? 'Empfehlung: Lüfter einschalten' : 'Empfehlung: Lüfter ausschalten';
    };
    if (!this.smartConf.autoPower || !this.powerButton) return recommend();
    if (this.powerBusy || (this.mode !== 'Simulation' && this.pending > 0)) {
      this.recommendation = null;
      this.decision.phase = 'Befehl läuft';
      return;
    }
    const hold = this.powerHold(t, {urgent, wish, soft: dir === 'on' && this.levelStarts});
    if (hold?.limit) {
      if (!this.guard.limitNoted) {
        this.guard.limitNoted = true;
        this.record(
          dir === 'on' ? 'auto_power_on' : 'auto_power_off',
          `nicht geschaltet: ${hold.text} – nur Empfehlung`,
        );
      }
      return recommend();
    }
    this.recommendation = null;
    const left = Math.max(delay, hold?.wait ?? 0);
    if (left > 0) {
      this.decision.phase = `Lüfter ${dir === 'on' ? 'an' : 'aus'} in ${Math.ceil(left / 1000)} s`;
      return;
    }
    if (this.mode !== 'Simulation') {
      if (!this.store.links.fan.connected) {
        this.decision.phase = 'Funkstation nicht erreichbar';
        return;
      }
      if (this.lastFailAt !== null && t - this.lastFailAt < RETRY_MS) {
        this.decision.phase = 'Neuer Versuch gleich';
        return;
      }
    }
    this.autoPower(dir, level, now, t, text, wish);
  }
  /**
   * Die Automatik schaltet selbst (Aufrufer hat Zustand und Entprellung geprüft).
   * @param {'on' | 'off'} dir
   * @param {number | null} level
   * @param {number} now
   * @param {number} t monoton
   * @param {string} why
   * @param {boolean} [wish] vom Nutzer gewünscht: zählt nicht zur Höchstzahl der Automatik
   */
  autoPower(dir, level, now, t, why, wish = false) {
    const until = this.wishUntil;
    this.wishUntil = null;
    this.recommendation = null;
    this.zeroSince = null;
    const action = dir === 'on' ? 'auto_power_on' : 'auto_power_off';
    if (this.mode === 'Simulation') {
      const g = this.guard;
      g.lastPressT = t;
      if (!wish && !(dir === 'on' && this.levelStarts)) g.times.push(t);
      g.lastToggleT = t;
      this.simPower = dir === 'on' ? 'an' : 'aus';
      this.sim = dir === 'on' ? level : null;
      this.lastSentAt = t;
      this.candidate = null;
      this.decision.stabilized = this.sim;
      this.record(
        action,
        this.levelStarts
          ? `Simulation: würde ${dir === 'on' ? this.label(level ?? 1) : `${this.label(1)}, dann Power`} senden (${why})`
          : `Simulation: würde Power${dir === 'on' && level ? ` und ${this.label(level)}` : ''} senden (${why})`,
      );
      return;
    }
    this.decision.phase = dir === 'on' ? 'Lüfter wird eingeschaltet' : 'Lüfter wird ausgeschaltet';
    this.powerJob(dir, level, now, action, why, 'Automatik', {
      count: !wish,
      // Stufe nicht gesendet: Der Wunsch gilt weiter (höchstens so lange wie ursprünglich).
      onLevelFail: () => (this.wishUntil = until),
    });
  }
  /**
   * Power (und beim Einschalten nach kurzer Pause die Stufe) als EIN Auftrag in der Funk-Warteschlange.
   * Power wird nie wiederholt; schlägt der Druck fehl (Zeitüberschreitung, Netz), ist der Zustand unbekannt.
   * 4.5, wenn eine Stufentaste einschaltet (levelStarts): „an“ ist nur die Stufe, „aus“ erst Stufe I, dann Power –
   * danach ist er sicher aus, egal was vorher galt.
   * @param {'on' | 'off' | 'toggle'} dir
   * @param {number | null} level
   * @param {number} now
   * @param {string} action
   * @param {string} why
   * @param {FanPowerSource} source
   * @param {{count?: boolean, onLevelFail?: () => void}} [o] count: Power-Druck zählt zur Höchstzahl der Automatik;
   *   onLevelFail (4.5): die Stufe, die einschaltet, kam nicht an – Power wurde nicht gedrückt
   * @returns {Promise<boolean>}
   */
  powerJob(dir, level, now, action, why, source, {count = false, onLevelFail} = {}) {
    this.powerBusy = true;
    const real = this.powerGuards.real;
    return this.enqueue(async () => {
      try {
        if (this.levelStarts && dir === 'on') {
          const target = level ?? 1;
          const sent = await this.press(target, now, action, `${this.label(target)} – ${why}`, source);
          if (sent) {
            this.current = target;
            this.candidate = null;
          } else {
            // Kam die Stufe noch an? Unbekannt – die nächste Stufe klärt es.
            this.setFanPower('unbekannt', source);
            this.current = null;
            onLevelFail?.();
          }
          return sent;
        }
        if (this.levelStarts && dir === 'off') {
          // Erst sicher an, dann umschalten. Ohne bestätigte Stufe kein Power.
          if (!(await this.press(1, now, action, `${this.label(1)}, dann Power – ${why}`, source))) {
            onLevelFail?.();
            return false;
          }
          this.current = 1;
          await sleep(this.powerSettleMs);
        }
        real.lastPressT = this.mono();
        if (count) real.times.push(real.lastPressT);
        const ok = await this.press('power', now, action, why);
        if (!ok) {
          this.setFanPower('unbekannt', source);
          this.current = null;
          this.record(action, 'Lüfterzustand jetzt unbekannt – Power wird nicht wiederholt');
          return false;
        }
        real.lastToggleT = this.mono();
        const next =
          dir === 'on'
            ? 'an'
            : dir === 'off'
              ? 'aus'
              : this.fanPower === 'an'
                ? 'aus'
                : this.fanPower === 'aus'
                  ? 'an'
                  : 'unbekannt';
        this.setFanPower(next, source);
        this.current = null;
        if (next !== 'an' || level === null || this.mode !== 'Automatik') return true;
        await sleep(this.powerSettleMs);
        if (this.mode !== 'Automatik') return true;
        const sent = await this.press(
          level,
          this.clock(),
          `Automatik: ${this.label(level)}`,
          'nach dem Einschalten',
        );
        if (sent && this.mode === 'Automatik') {
          this.current = level;
          this.candidate = null;
        }
        return true;
      } finally {
        this.powerBusy = false;
      }
    });
  }

  /** Called once per second. Decides, and in Automatik sends at most one command. */
  step(now = this.clock()) {
    const t = this.elapsedAt(now);
    this.checkPowerLoss(now);
    this.autoArmTick(now, t);
    const engaged = this.mode !== 'Manuell';
    const cur = this.mode === 'Simulation' ? this.sim : this.current;
    const inputs = this.inputs(now);
    const activeSeconds = this.activeSeconds(inputs, t);
    const smart = this.stepSmartAuto(now, t, inputs);
    if (engaged && this.algorithm === 'smart') return this.stepSmart(now, t, smart, inputs, activeSeconds);
    // Schatten: was Smart Auto gerade wollte (nur mit 3 Stufen).
    this.shadowLabel = this.levels.length === SMART_LEVELS ? this.smartLabel(smart.level) : null;
    const ev = evaluate(inputs, this.settings, cur, this.rule, {activeSeconds});
    let want,
      reason = ev.reason,
      phase;
    // Leistung und Puls sind „Anstrengungs-Signale“. Fehlen alle eingerichteten, gilt die Datenlücke.
    const effort = this.rule.signals.filter(sig => sig.key !== 'temp').map(sig => inputs[sig.key]);
    if (effort.length && effort.every(v => v === null)) {
      // No effort signal (KICKR and pulse both missing): hold, then fall back to what the room alone asks for.
      this.gapSince ??= t;
      if (t - this.gapSince >= this.settings.gapSeconds * 1000) {
        const room = evaluate({temp: inputs.temp}, this.settings, cur, this.rule).target ?? 1;
        want = cur === null ? null : room;
        reason = `Seit ${this.settings.gapSeconds} s weder Leistung noch Puls – ${this.label(room)}${inputs.temp !== null ? ' nach Raumtemperatur' : ''}`;
      } else {
        want = cur;
        reason = 'Weder Leistung noch Puls – Stufe wird gehalten';
      }
      phase = 'Datenlücke';
    } else {
      this.gapSince = null;
      want = ev.target;
    }
    // 4.5: „zu kalt/zu warm“ verschiebt eine Weile um eine Stufe („Klassisch“ kennt kein Aus).
    const comfort = engaged ? this.classicShift(t) : null;
    if (comfort && want !== null && phase !== 'Datenlücke') {
      const shifted = Math.min(this.levels.length, Math.max(1, want + comfort.delta));
      if (shifted !== want) reason += ` · Komfort: ${this.label(shifted)}`;
      want = shifted;
    }
    // Boost: höchste Stufe für kurze Zeit (Vorrang vor der Automatik, nach Manuell).
    const boostLeft = this.boostLeft(t);
    if (engaged && boostLeft > 0) {
      want = this.levels.length;
      reason = `Boost: ${this.label(want)} noch ${boostLeft} s`;
    }
    this.decision = {
      requested: ev.requested,
      target: want,
      stabilized: engaged ? cur : null,
      reason,
      phase: phase ?? 'Stabil',
      adapt: ev.adapt,
      effective: ev.effective,
      activeSeconds,
    };
    if (!engaged) {
      this.candidate = null;
      this.decision.phase = 'Automatik aus';
      return;
    }
    if (want === null) {
      this.recommendation = null;
      this.decision.phase = 'Wartet auf Daten';
      return;
    }
    // Klassisch will immer eine Stufe: bekannt ausgeschalteten Lüfter während einer Fahrt selbst einschalten
    // (autoPower, nie in einer Datenlücke). Ausgeschaltet wird nur am Fahrtende (rideOver).
    if (
      this.power === 'aus' &&
      this.smartConf.autoPower &&
      this.powerButton &&
      this.lastPedalAt !== null &&
      phase !== 'Datenlücke'
    ) {
      this.powerStep(
        'on',
        want,
        now,
        t,
        boostLeft > 0
          ? 'Boost angefordert – Lüfter ist aus'
          : `${this.label(want)} gewünscht – Lüfter ist aus`,
        {urgent: boostLeft > 0},
      );
      return;
    }
    this.recommendation = null;
    if (cur === null) {
      this.send(want, now, 'Startstufe');
      return;
    }
    if (want !== cur && boostLeft > 0) {
      // Boost wirkt sofort – ohne Anstiegszeit und Mindestabstand.
      this.send(want, now, 'Boost');
      return;
    }
    if (want !== cur && comfort?.now) {
      comfort.now = false;
      this.send(want, now, comfort.delta > 0 ? 'zu warm gemeldet' : 'zu kalt gemeldet');
      return;
    }
    if (want !== cur) {
      const candidate =
        this.candidate?.level === want ? this.candidate : (this.candidate = {level: want, since: t});
      const wait = (want > cur ? this.settings.riseSeconds : this.settings.fallSeconds) * 1000;
      const left = Math.max(
        candidate.since + wait - t,
        (this.lastSentAt ?? -Infinity) + this.settings.minSeconds * 1000 - t,
      );
      if (left <= 0) this.send(want, now, want > cur ? 'hochgeregelt' : 'runtergeregelt');
      else this.decision.phase = `${this.label(want)} in ${Math.ceil(left / 1000)} s`;
      return;
    }
    this.candidate = null;
    const resend = this.settings.resendSeconds * 1000;
    if (resend > 0 && this.lastSentAt !== null && t - this.lastSentAt >= resend)
      this.send(cur, now, 'Wiederholung');
  }

  get algorithm() {
    return this.smartConf.algorithm;
  }
  /** FTP/HFmax und Einstellungen in den laufenden Automaten übernehmen. */
  refreshSmart() {
    const a = this.athlete?.() ?? null;
    this.smartAuto.update({ftp: a?.ftp ?? null, hrMax: a?.hrMax ?? null, settings: this.effectiveSmart()});
  }
  newSmart() {
    const a = this.athlete?.() ?? null;
    return createSmartAuto({
      ftp: a?.ftp ?? null,
      hrMax: a?.hrMax ?? null,
      settings: this.effectiveSmart(),
    });
  }
  /** Profil + persönlicher Regler + gelernte Werte → Einstellungen für Smart Auto. */
  effectiveSmart() {
    const p = /** @type {{personalBias?: number, riseTau?: number, fallTau?: number}} */ (
      PROFILES[this.smartConf.profile]?.settings ?? {}
    );
    return {
      ...p,
      personalBias: (p.personalBias ?? 0) + this.smartConf.personalBias,
      warmupScale: this.smartConf.warmupScale,
    };
  }
  /**
   * 3.5: eine Einstellung von Smart Auto ändern – gespeichert, im Verlauf, sofort wirksam.
   * @param {'personalBias' | 'warmupScale' | 'profile'} key
   * @param {any} to
   * @param {string} reason
   * @param {boolean} [remember] false beim Rückgängigmachen
   */
  changeSmart(key, to, reason, remember = true) {
    const conf = /** @type {any} */ (this.smartConf);
    const from = conf[key];
    if (from === to) return {code: 200, accepted: true, message: 'Unverändert.'};
    conf[key] = to;
    if (remember) {
      this.smartConf.history.push({at: new Date(this.clock()).toISOString(), key, from, to, reason});
      this.smartConf.history = this.smartConf.history.slice(-HISTORY_MAX);
    }
    const err = this.saveFile();
    if (err) {
      conf[key] = from;
      if (remember) this.smartConf.history.pop();
      return {code: 500, error: `Nicht gespeichert: ${err}`};
    }
    this.smartSettings = this.effectiveSmart();
    this.refreshSmart(); // Zustand bleibt – wirkt ab dem nächsten Schritt, ohne neu aufzuwärmen
    this.record('Smart Auto', `${reason}: ${key} ${String(from)} → ${String(to)}`);
    return {code: 202, accepted: true};
  }
  /** @param {unknown} on */
  setAutoArm(on) {
    if (typeof on !== 'boolean') return {code: 400, error: 'An oder aus erwartet'};
    const before = this.smartConf.autoArm;
    this.smartConf.autoArm = on;
    const err = this.saveFile();
    if (err) {
      this.smartConf.autoArm = before;
      return {code: 500, error: `Nicht gespeichert: ${err}`};
    }
    this.record('Automatik', on ? 'startet beim Losfahren von selbst' : 'nur noch per Freigabe');
    return {code: 202, accepted: true};
  }
  /**
   * Automatik schaltet den Lüfter selbst ein und aus (nur von einem bekannten Zustand aus) – oder empfiehlt nur.
   * @param {unknown} on
   */
  setAutoPower(on) {
    if (typeof on !== 'boolean') return {code: 400, error: 'An oder aus erwartet'};
    const before = this.smartConf.autoPower;
    this.smartConf.autoPower = on;
    const err = this.saveFile();
    if (err) {
      this.smartConf.autoPower = before;
      return {code: 500, error: `Nicht gespeichert: ${err}`};
    }
    this.recommendation = null;
    this.record(
      'Automatik',
      on ? 'schaltet den Lüfter selbst ein und aus' : 'Ein/Aus nur noch als Empfehlung',
    );
    return {code: 202, accepted: true};
  }
  /**
   * 4.5: Schaltet eine Stufentaste den ausgeschalteten Lüfter ein? (Eigenschaft des Lüfters)
   * @param {unknown} on
   */
  setLevelStarts(on) {
    if (typeof on !== 'boolean') return {code: 400, error: 'An oder aus erwartet'};
    const before = this.smartConf.levelStarts;
    this.smartConf.levelStarts = on;
    const err = this.saveFile();
    if (err) {
      this.smartConf.levelStarts = before;
      return {code: 500, error: `Nicht gespeichert: ${err}`};
    }
    this.record(
      'Lüfter',
      on ? 'eine Stufentaste schaltet ihn ein' : 'nur Power schaltet ihn ein, Stufentasten nicht',
    );
    return {code: 202, accepted: true};
  }
  /** @param {unknown} name */
  setProfile(name) {
    if (typeof name !== 'string' || !Object.hasOwn(PROFILES, name))
      return {code: 400, error: 'Unbekanntes Profil'};
    return this.changeSmart(
      'profile',
      name,
      `Profil ${PROFILES[/** @type {import('./learn.js').ProfileName} */ (name)].label}`,
    );
  }
  /**
   * Gelernten Vorschlag übernehmen (nur nach Zustimmung im Browser; Grenzen prüft der Server).
   * @param {{key: string, from: number, to: number, title: string}} s
   */
  applyLearned(s) {
    const [lo, hi] = WARMUP_SCALE_LIMITS;
    const conf = /** @type {any} */ (this.smartConf);
    if (s.key === 'personalBias' && !(Number.isInteger(s.to) && Math.abs(s.to) <= PERSONAL_BIAS_LIMIT))
      return {code: 400, error: 'Vorschlag außerhalb der Grenzen'};
    if (s.key === 'warmupScale' && !(Number.isFinite(s.to) && s.to >= lo && s.to <= hi))
      return {code: 400, error: 'Vorschlag außerhalb der Grenzen'};
    if (s.key !== 'personalBias' && s.key !== 'warmupScale')
      return {code: 400, error: 'Unbekannte Einstellung'};
    if (conf[s.key] !== s.from) return {code: 409, error: 'Einstellung hat sich inzwischen geändert'};
    // Gelernte Werte sind persönliche Abweichungen und wirken zusätzlich zum gewählten Profil (das Profil
    // bleibt, sonst gingen dessen Werte verloren). Ein Eintrag im Verlauf – ein Rückgängig nimmt ihn zurück.
    return this.changeSmart(s.key, s.to, `Vorschlag „${s.title}“ übernommen`);
  }
  /** Letzte Änderung zurücknehmen (auch übernommene Vorschläge). */
  undoSmart() {
    const last = this.smartConf.history.at(-1);
    if (!last) return {code: 409, error: 'Nichts rückgängig zu machen'};
    this.smartConf.history.pop();
    const r = this.changeSmart(last.key, last.from, `Rückgängig (${last.reason})`, false);
    if (r.code >= 400) this.smartConf.history.push(last);
    return r.code >= 400 ? r : {code: 202, accepted: true, message: `Rückgängig: ${last.reason}`};
  }
  /** @param {number} level 0 = Aus */
  smartLabel(level) {
    return level === 0 ? 'Aus' : this.label(level);
  }
  /** @param {number} t monoton */
  boostLeft(t) {
    if (this.boostUntil === null) return 0;
    const left = Math.ceil((this.boostUntil - t) / 1000);
    if (left <= 0) {
      this.boostUntil = null;
      this.record('boost_end', 'Boost vorbei – Automatik übernimmt wieder');
      return 0;
    }
    return left;
  }
  /** Komfort-Verschiebung in „Klassisch“ (Stufen), null = keine. @param {number} t */
  classicShift(t) {
    if (this.classicComfort && t >= this.classicComfort.until) this.classicComfort = null;
    return this.classicComfort;
  }
  /** 4.5: aus Rückmeldungen lernen – an oder aus (Gelerntes bleibt gespeichert). @param {unknown} on */
  setLearn(on) {
    if (typeof on !== 'boolean') return {code: 400, error: 'An oder aus erwartet'};
    const before = this.smartConf.learn;
    this.smartConf.learn = on;
    const err = this.saveFile();
    if (err) {
      this.smartConf.learn = before;
      return {code: 500, error: `Nicht gespeichert: ${err}`};
    }
    this.smartAuto.setSamples(on ? this.smartConf.comfort : []);
    this.record('Smart Auto', on ? 'lernt aus „zu kalt/zu warm“' : 'lernt nicht mehr, Gelerntes ruht');
    return {code: 202, accepted: true, message: on ? 'Lernen an.' : 'Lernen aus.'};
  }
  /**
   * 4.5: Gelerntes vergessen – die letzte Rückmeldung oder alles.
   * @param {unknown} what 'last' | 'all'
   */
  forgetComfort(what) {
    if (what !== 'last' && what !== 'all') return {code: 400, error: 'Letzte oder alle?'};
    const before = this.smartConf.comfort;
    if (!before.length) return {code: 409, error: 'Noch nichts gelernt'};
    this.smartConf.comfort = what === 'all' ? [] : before.slice(0, -1);
    const err = this.saveFile();
    if (err) {
      this.smartConf.comfort = before;
      return {code: 500, error: `Nicht gespeichert: ${err}`};
    }
    this.smartAuto.setSamples(this.smartConf.learn ? this.smartConf.comfort : []);
    this.smartAuto.clearFeedback();
    this.comfort = null;
    const message = what === 'all' ? 'Alles Gelernte vergessen.' : 'Letzte Rückmeldung vergessen.';
    this.record('Smart Auto', message);
    return {code: 202, accepted: true, message};
  }
  /**
   * Smart Auto rechnet jede Sekunde mit – als Regel oder im Schatten.
   * @param {number} now
   * @param {number} t
   * @param {{power: number | null, hr: number | null, temp: number | null}} inputs
   */
  stepSmartAuto(now, t, inputs) {
    const p = this.store.measurement('power', now);
    if (p.status === 'valid' && typeof p.value === 'number') this.powerRing.push({t, v: p.value});
    while (this.powerRing.length && this.powerRing[0].t < t - 180_000) this.powerRing.shift();
    const power3m =
      this.powerRing.length >= 108
        ? this.powerRing.reduce((s, x) => s + x.v, 0) / this.powerRing.length
        : null;
    const hum = this.store.measurement('humidity', now);
    const smartInputs = {
      power: inputs.power,
      power3m,
      hr: inputs.hr,
      temp: inputs.temp,
      humidity: hum.status === 'valid' ? hum.value : null,
      trust: this.store.climate(now).trust,
      fan: this.boostUntil !== null && t < this.boostUntil ? SMART_LEVELS : this.blowing,
    };
    const st = this.smartAuto.step(t, smartInputs);
    this.smartState = st;
    // Ausblick alle paar Sekunden – nur, wenn Smart Auto regelt und gefahren wird.
    if (this.algorithm !== 'smart' || this.mode === 'Manuell' || st.feel === null) this.outlook = null;
    else if (t - this.outlookT >= FORECAST_EVERY_MS) {
      this.outlookT = t;
      this.outlook = this.smartAuto.forecast(t, smartInputs);
    }
    // Schattenminuten zählen, solange Smart Auto bei einer echten Fahrt neben „Klassisch“ mitrechnet.
    if (
      this.algorithm === 'klassisch' &&
      this.mode !== 'Manuell' &&
      st.phase !== 'Bereit' &&
      st.phase !== 'Datenlücke'
    ) {
      this.shadowSeconds++;
      if (this.shadowSeconds >= 60) {
        this.shadowSeconds = 0;
        this.smartConf.shadowMinutes++;
        this.saveFile();
      }
    }
    return st;
  }
  /**
   * Smart Auto regelt: Stufen nur bei eingeschaltetem (oder unbekanntem) Lüfter senden. Ein- und Ausschalten
   * nur von einem bekannten Zustand aus: mit autoPower selbst (entprellt, Aus erst nach POWER_OFF_DELAY_MS
   * „Aus“, nie in einer Datenlücke), sonst als Empfehlung für einen Klick. Bei „unbekannt“ nie Power.
   * @param {number} now
   * @param {number} t
   * @param {import('./demand.js').SmartState} st
   * @param {{power: number | null, hr: number | null, temp: number | null}} inputs
   * @param {number} activeSeconds
   */
  stepSmart(now, t, st, inputs, activeSeconds) {
    this.classicShadow ??= classicPolicy({settings: this.settings, rule: this.rule});
    this.shadowLabel = this.label(this.classicShadow.step(t, inputs).level);
    const cur = this.mode === 'Simulation' ? this.sim : this.current;
    const power = this.power;
    let want = st.level,
      reason = st.reason;
    const boostLeft = this.boostLeft(t);
    if (boostLeft > 0) {
      want = SMART_LEVELS;
      reason = `Boost: ${this.label(want)} noch ${boostLeft} s`;
    }
    const unknownNote =
      power !== 'unbekannt' || (this.levelStarts && this.smartConf.autoPower)
        ? ''
        : this.smartConf.autoPower
          ? ' · Lüfterzustand unbekannt – Ein/Aus erst nach der Angabe „Lüfter ist an/aus“'
          : ' · Lüfterzustand unbekannt';
    this.decision = {
      requested: want,
      target: want,
      stabilized: cur,
      reason: reason + unknownNote,
      phase: st.phase,
      adapt: null,
      effective: null,
      activeSeconds,
    };
    const wish = this.wishing(t);
    if (st.phase === 'Datenlücke' && boostLeft === 0 && !wish) {
      // halten, nichts senden – und keine Empfehlung aus veralteten Werten
      this.recommendation = null;
      this.zeroSince = null;
      return;
    }
    if (want === 0) {
      this.zeroSince ??= t;
      // 4.5: „Zu kalt“ oder „Aus“ von Hand bei unbekanntem Zustand: Stufe I macht ihn bekannt an, dann Power.
      const sure = wish && power === 'unbekannt' && this.levelStarts && this.smartConf.autoPower;
      if (power !== 'an' && !sure) {
        this.recommendation = null;
        // Zu kalt, aber An/Aus unbekannt: nie Power – wenigstens die kleinste Stufe.
        if (wish && power === 'unbekannt' && cur !== 1) this.send(1, now, 'zu kalt gemeldet');
        return;
      }
      const delay = Math.min(POWER_OFF_DELAY_MS, st.offDelaySeconds * 1000);
      this.powerStep(
        'off',
        null,
        now,
        t,
        wish
          ? this.wishText
          : st.phase === 'Aufwärmen ohne Wind'
            ? 'Aufwärmen ohne Wind – Lüfter kann aus'
            : 'Kühlung nicht mehr nötig – Lüfter kann aus',
        {delay: wish ? 0 : this.zeroSince + delay - t, wish},
      );
      return;
    }
    this.zeroSince = null;
    if (power === 'aus') {
      this.powerStep(
        'on',
        want,
        now,
        t,
        boostLeft > 0
          ? 'Boost angefordert – Lüfter ist aus'
          : wish
            ? this.wishText
            : 'Du bist aufgewärmt – leichte Kühlung empfohlen',
        {urgent: boostLeft > 0, wish},
      );
      return;
    }
    this.recommendation = null;
    if (cur !== want) {
      this.send(
        want,
        now,
        boostLeft > 0
          ? 'Boost'
          : wish
            ? this.wishText
            : cur === null
              ? 'Startstufe'
              : want > (cur ?? 0)
                ? 'hochgeregelt'
                : 'runtergeregelt',
      );
      return;
    }
    const resend = this.settings.resendSeconds * 1000;
    if (resend > 0 && this.lastSentAt !== null && t - this.lastSentAt >= resend)
      this.send(cur, now, 'Wiederholung');
  }
  /** Einstellungen und Smart-Auto-Zustand atomar speichern. */
  saveFile(settings = this.settings) {
    if (!this.settingsFile) return null;
    try {
      mkdirSync(dirname(this.settingsFile), {recursive: true});
      const tmp = `${this.settingsFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({version: 1, settings, smart: this.smartConf}, null, 2) + '\n', {
        mode: 0o600,
      });
      renameSync(tmp, this.settingsFile);
      return null;
    } catch (e) {
      return String(/** @type {any} */ (e)?.message ?? e).slice(0, 100);
    }
  }
  /**
   * Persönlicher Regler „weniger ↔ mehr Wind“ (Prozentpunkte Kühlbedarf).
   * @param {unknown} value
   */
  setPersonalBias(value) {
    if (typeof value !== 'number' || !Number.isInteger(value) || Math.abs(value) > PERSONAL_BIAS_LIMIT)
      return {
        code: 400,
        error: `Regler muss eine ganze Zahl von −${PERSONAL_BIAS_LIMIT} bis ${PERSONAL_BIAS_LIMIT} sein`,
      };
    return this.changeSmart('personalBias', value, 'Persönlicher Regler');
  }

  send(level, now, why) {
    const t = this.elapsedAt(now);
    if (this.mode === 'Simulation') {
      this.sim = level;
      this.lastSentAt = t;
      this.candidate = null;
      this.decision.stabilized = level;
      this.record(`Simulation: ${this.label(level)}`, `würde senden (${why})`);
      return;
    }
    if (this.pending > 0) {
      this.decision.phase = 'Befehl läuft';
      return;
    }
    if (!this.store.links.fan.connected) {
      this.decision.phase = 'Funkstation nicht erreichbar';
      return;
    }
    if (this.lastFailAt !== null && t - this.lastFailAt < RETRY_MS) {
      this.decision.phase = 'Neuer Versuch gleich';
      return;
    }
    this.decision.phase = `Sende ${this.label(level)}`;
    this.enqueue(async () => {
      const ok = await this.press(level, now, `Automatik: ${this.label(level)}`, why);
      if (!ok || this.mode !== 'Automatik') return;
      this.current = level;
      this.candidate = null;
    });
  }

  /**
   * Beschriftung einer Stufe (1…N) oder null.
   * @param {number | null | undefined} level
   */
  label(level) {
    return level ? (this.rule.labels[level - 1] ?? null) : null;
  }

  /**
   * Drückt eine Taste der Funkstation.
   * @param {number | 'power'} button Stufe 1…N oder die Power-Taste
   * @param {number} now
   * @param {string} action
   * @param {string} [why]
   * @param {FanPowerSource} [source] wer schaltet (für den Lüfterzustand)
   */
  async press(button, now, action, why = '', source = 'Automatik') {
    const isPower = button === 'power';
    const name = isPower ? /** @type {string} */ (this.powerButton) : this.levels[button - 1].button;
    const shown = isPower ? name : this.levels[button - 1].label;
    let t = this.elapsedAt(now);
    const m0 = this.mono();
    try {
      // Stufentasten sind gefahrlos wiederholbar (gleiche Stufe nochmal), die Power-Taste nie: ein
      // doppeltes Umschalten würde den Lüfter wieder ausschalten. Wiederholt wird nur bei Netzwerkfehlern
      // (retryable) – etwa wenn das WLAN der Funkstation kurz weg war –, nie bei „Passwort falsch“.
      let retried = false;
      for (let attempt = 1; ; attempt++) {
        try {
          await this.fan.press(name);
          break;
        } catch (e) {
          retried = true;
          if (isPower || attempt >= PRESS_ATTEMPTS || e?.retryable !== true) throw e;
          this.record(action, `Funkstation: ${String(e?.message ?? e).slice(0, 120)} – neuer Versuch`);
          await new Promise(resolve => setTimeout(resolve, this.pressRetryMs));
        }
      }
      // Nach einer Wiederholung gilt der Zeitpunkt des erfolgreichen Versuchs (bis zu ~14 s später):
      // daran misst sich der Mindestabstand zum nächsten Befehl, und so steht es in „zuletzt gesendet“.
      const late = retried ? Math.max(0, this.mono() - m0) : 0;
      t += late;
      this.lastSentAt = t;
      this.lastFailAt = null;
      const at = new Date(now + late).toISOString();
      this.lastSent = {label: shown, at};
      this.lastSentLevel = isPower ? null : button;
      this.lastAttempt = {label: shown, at, ok: true, error: null};
      if (!isPower && this.levelStarts && this.fanPower !== 'an') {
        // Die Stufe hat ihn eingeschaltet (oder er lief schon): ab jetzt sicher an.
        this.powerGuards.real.lastToggleT = this.mono();
        this.setFanPower('an', source);
      }
      this.record(
        action,
        `Funkstation hat gesendet${why ? ` (${why})` : ''} · Lüfter selbst meldet nichts zurück`,
      );
      return true;
    } catch (e) {
      this.lastFailAt = t;
      const msg = String(e?.message ?? e).slice(0, 160);
      // Fehlgeschlagen: lastSent bleibt der zuletzt wirklich gesendete Befehl.
      this.lastAttempt = {label: shown, at: new Date(now).toISOString(), ok: false, error: msg};
      this.record(action, `Fehler: ${msg}`);
      return false;
    }
  }

  /** Neuer Lauf von Automatik/Simulation: Smart Auto und Schatten frisch, Boost/Komfort weg. */
  startSmartRun() {
    // Smart Auto rechnet ständig mit und kennt die laufende Fahrt schon (Aufwärmen, Belastung) – nicht
    // neu anlegen, nur FTP/Einstellungen auffrischen. Eine neue Fahrt erkennt der Automat selbst.
    this.refreshSmart();
    this.classicShadow = null;
    this.boostUntil = null;
    this.clearComfort();
    this.recommendation = null;
    this.zeroSince = null;
  }
  /** Aktuelle Rückmeldung zurücknehmen (Gelerntes bleibt). */
  clearComfort() {
    this.comfort = null;
    this.wishUntil = null;
    this.classicComfort = null;
    this.outlook = null;
    this.outlookT = -Infinity;
    this.smartAuto.clearFeedback();
  }
  /**
   * 3.3-Aktionen: Algorithmus wählen, Empfehlung per Klick ausführen, Boost, Komfort.
   * @param {unknown} action
   * @param {unknown} confirm
   * @param {number} now
   * @param {number} t
   * @returns {Promise<{code: number, [k: string]: unknown}>}
   */
  async executeSmart(action, confirm, now, t) {
    const engaged = this.mode !== 'Manuell';
    switch (action) {
      case 'algorithm_smart': {
        if (this.levels.length !== SMART_LEVELS)
          return {code: 409, error: 'Smart Auto braucht genau drei Lüfterstufen'};
        if (!this.smartConf.released) {
          if (this.smartConf.shadowMinutes < SHADOW_MINUTES_REQUIRED)
            return {
              code: 409,
              error: `Smart Auto erst nach ${SHADOW_MINUTES_REQUIRED} min Schattenbetrieb (bisher ${this.smartConf.shadowMinutes} min) – Automatik oder Simulation mit „Klassisch“ fahren`,
            };
          if (confirm !== 'SMART_AUTO') return {code: 400, error: 'Freigabe von Smart Auto nicht bestätigt'};
        }
        const before = {released: this.smartConf.released, algorithm: this.smartConf.algorithm};
        this.smartConf.released = true;
        this.smartConf.algorithm = 'smart';
        const err = this.saveFile();
        if (err) {
          Object.assign(this.smartConf, before);
          return {code: 500, error: `Nicht gespeichert: ${err}`};
        }
        this.refreshSmart();
        this.record('Smart Auto', mode0(this.mode) ? 'gewählt – regelt ab jetzt' : 'gewählt');
        if (this.mode !== 'Manuell') this.step(now);
        return {code: 202, accepted: true, message: 'Smart Auto gewählt.'};
      }
      case 'algorithm_classic': {
        const before = this.smartConf.algorithm;
        this.smartConf.algorithm = 'klassisch';
        const err = this.saveFile();
        if (err) {
          this.smartConf.algorithm = before;
          return {code: 500, error: `Nicht gespeichert: ${err}`};
        }
        this.candidate = null;
        this.recommendation = null;
        this.zeroSince = null;
        this.record('Smart Auto', 'Klassisch gewählt – Smart Auto rechnet im Schatten mit');
        return {code: 202, accepted: true, message: 'Klassisch gewählt.'};
      }
      case 'fan_power_on':
      case 'fan_power_off': {
        // Klick auf eine Empfehlung (ohne autoPower oder über der Höchstzahl je Stunde).
        const kind = action === 'fan_power_on' ? 'power_on' : 'power_off';
        if (!engaged) return {code: 409, error: 'Nur mit laufender Automatik oder Simulation'};
        if (this.powerBusy) return {code: 409, error: 'Power-Befehl läuft gerade'};
        if (this.recommendation?.kind !== kind) return {code: 409, error: 'Keine passende Empfehlung (mehr)'};
        if (confirm !== 'POWER_TOGGLE') return {code: 400, error: 'Manuelle Power-Bestätigung fehlt'};
        if (!this.powerButton) return {code: 400, error: 'Keine Power-Taste eingerichtet'};
        const target = kind === 'power_on' && this.decision.target ? this.decision.target : null;
        if (this.mode === 'Simulation') {
          this.simPower = kind === 'power_on' ? 'an' : 'aus';
          this.sim = null;
          this.powerGuards.sim.lastPressT = this.powerGuards.sim.lastToggleT = t;
          this.recommendation = null;
          this.record(action, 'Simulation: würde Power senden (Klick)');
          return {code: 202, accepted: true, message: 'Simulation: Power würde gesendet.'};
        }
        if (!this.store.links.fan.connected) return {code: 409, error: this.store.readiness(now).fan.reason};
        // Empfehlung sofort weg: ein zweiter Klick (Doppelklick) findet keine mehr.
        this.recommendation = null;
        this.zeroSince = null;
        const ok = await this.powerJob(
          kind === 'power_on' ? 'on' : 'off',
          target,
          now,
          action,
          'Klick auf Empfehlung',
          'Nutzer',
        );
        if (!ok)
          return {code: 502, error: `Funkstation: ${this.lastAttempt?.error} – Lüfterzustand unbekannt`};
        return {
          code: 202,
          accepted: true,
          message: 'Power gesendet. Am Lüfter prüfen – er meldet nichts zurück.',
        };
      }
      case 'fan_state_on':
      case 'fan_state_off': {
        // Angabe des Nutzers „Lüfter ist an/aus“ – ohne Funk, korrigiert den gemerkten Zustand.
        if (this.powerBusy) return {code: 409, error: 'Power-Befehl läuft gerade'};
        const power = action === 'fan_state_on' ? 'an' : 'aus';
        // „Zu warm“ gemeldet, aber es kam kein Wind: die Korrektur gehört zum selben Wunsch – gleich einschalten.
        if (power === 'aus' && this.askFan(t)) this.wishUntil = t + WISH_MS;
        this.setFanPower(power, 'Nutzer');
        if (this.mode === 'Simulation') {
          this.simPower = power;
          this.sim = null;
        }
        this.current = null; // Stufe unbekannt: wird bei Bedarf neu gesendet
        this.recommendation = null;
        this.zeroSince = null;
        this.record(action, `Angabe: Lüfter ist ${power}`);
        if (this.mode !== 'Manuell') this.step(now);
        return {code: 202, accepted: true, message: `Notiert: Lüfter ist ${power}.`};
      }
      case 'boost_start': {
        if (!engaged) return {code: 409, error: 'Boost nur mit laufender Automatik oder Simulation'};
        // Bekannt aus und autoPower: Boost schaltet selbst ein – sonst bleibt die Bestätigung nötig.
        const selfOn =
          this.levelStarts || (this.power === 'aus' && this.smartConf.autoPower && Boolean(this.powerButton));
        if (this.power !== 'an' && !selfOn && confirm !== 'BOOST')
          return {code: 400, error: `Lüfter ist ${this.power} – Boost bitte bestätigen`};
        this.boostUntil = t + BOOST_MS;
        this.record('boost_start', `${BOOST_MS / 1000} s höchste Stufe`);
        this.step(now);
        return {code: 202, accepted: true, message: `Boost für ${BOOST_MS / 60000} min.`};
      }
      case 'boost_stop': {
        if (this.boostUntil === null) return {code: 409, error: 'Kein Boost aktiv'};
        this.boostUntil = null;
        this.record('boost_stop', 'abgebrochen');
        return {code: 202, accepted: true, message: 'Boost beendet.'};
      }
      case 'cooling_now': {
        if (!engaged || this.algorithm !== 'smart') return {code: 409, error: 'Nur mit laufendem Smart Auto'};
        this.smartAuto.requestCooling(t);
        this.record('cooling_now', 'Kühlung angefordert – Aufwärmen beendet, mindestens Stufe I für 10 min');
        this.step(now);
        return {code: 202, accepted: true, message: 'Kühlung angefordert.'};
      }
      case 'comfort_cold':
      case 'comfort_ok':
      case 'comfort_warm': {
        if (!engaged) return {code: 409, error: 'Komfort nur mit laufender Automatik oder Simulation'};
        return this.giveComfort(action === 'comfort_cold' ? -1 : action === 'comfort_warm' ? 1 : 0, now, t);
      }
      default:
        return {code: 400, error: 'Unbekannte Aktion'};
    }
  }

  /**
   * 4.5: „zu kalt“ (−1), „passt“ (0), „zu warm“ (+1): sofort eine Stufe weniger bzw. mehr, und merken.
   * Gelernt wird nur, wenn der Wind bekannt und echt ist (keine Simulation, An/Aus bekannt).
   * @param {-1 | 0 | 1} dir
   * @param {number} now
   * @param {number} t monoton
   */
  giveComfort(dir, now, t) {
    const label = dir < 0 ? 'zu kalt' : dir > 0 ? 'zu warm' : 'passt';
    const blowing = this.blowing;
    this.recordComfort(label, now);
    // Zu kalt beendet auch einen Boost.
    if (dir < 0 && this.boostUntil !== null) this.boostUntil = null;
    this.comfort = dir === 0 ? null : {label: dir < 0 ? 'zu kalt' : 'zu warm', dir, at: t};
    this.outlookT = -Infinity;
    if (this.algorithm !== 'smart') {
      const cur = this.mode === 'Simulation' ? this.sim : this.current;
      if (dir === 0) this.classicComfort = null;
      else
        this.classicComfort = {
          delta: Math.max(
            -this.levels.length,
            Math.min(this.levels.length, (this.classicShift(t)?.delta ?? 0) + dir),
          ),
          until: t + CLASSIC_COMFORT_MS,
          now: true,
        };
      this.step(now);
      const atEnd = dir < 0 ? cur === 1 : dir > 0 && cur === this.levels.length;
      return {
        code: 202,
        accepted: true,
        message:
          dir === 0
            ? 'Notiert: passt.'
            : atEnd
              ? dir < 0
                ? 'Kleinste Stufe läuft schon. Ganz aus kann nur Smart Auto.'
                : 'Höchste Stufe läuft schon.'
              : `${dir < 0 ? 'Eine Stufe weniger' : 'Eine Stufe mehr'} für ${CLASSIC_COMFORT_MS / 60_000} min.`,
      };
    }
    const learn = this.canLearn;
    const r = this.smartAuto.feedback(t, dir, {fan: blowing, learn, at: new Date(now).toISOString()});
    this.saveSample(r);
    if (dir !== 0) this.wishUntil = t + WISH_MS;
    // Zu warm, obwohl die Stufe schon laufen soll: noch einmal senden – steht der Lüfter doch, springt er an.
    if (dir > 0 && this.levelStarts) this.current = null;
    this.step(now);
    return {code: 202, accepted: true, message: this.comfortMessage(dir, r, learn)};
  }
  /** Gelernt wird nur, wenn der Wind bekannt und echt ist. */
  get canLearn() {
    return this.smartConf.learn && this.mode === 'Automatik' && this.power !== 'unbekannt';
  }
  /** @param {import('./demand.js').FeedbackResult} r */
  saveSample(r) {
    if (!r.sample) return;
    this.smartConf.comfort = [...this.smartAuto.samples];
    const err = this.saveFile();
    if (err) this.record('Smart Auto', `Rückmeldung nicht gespeichert: ${err}`);
  }
  /**
   * 4.5: Stufe von Hand (0 = Aus), während Smart Auto regelt: Sie gilt sofort und CHOICE_HOLD_S lang genau so,
   * dann regelt Smart Auto weiter und hat die Wahl gelernt. Bis 4.4 stoppte jede Taste die Automatik für den
   * Rest der Fahrt – wer einmal nachhalf, musste danach alles selbst schalten.
   * @param {number} level
   * @param {number} now
   * @returns {Promise<{code: number, [k: string]: unknown}>}
   */
  async chooseLevel(level, now) {
    const t = this.elapsedAt(now);
    const name = this.smartLabel(level),
      minutes = CHOICE_HOLD_S / 60;
    const learn = this.canLearn;
    const fan = this.boostUntil !== null && t < this.boostUntil ? SMART_LEVELS : this.blowing;
    this.boostUntil = null;
    this.comfort = null;
    this.outlookT = -Infinity;
    this.record(`Von Hand: ${name}`, `gilt ${minutes} min, dann regelt Smart Auto weiter`);
    this.saveSample(this.smartAuto.choose(t, level, {fan, learn, at: new Date(now).toISOString()}));
    this.wishUntil = t + WISH_MS;
    // Auch die gleiche Stufe noch einmal senden. „Aus“ trotz gemerktem „aus“: Der Lüfter läuft wohl doch.
    if (level > 0) this.current = null;
    else if (this.fanPower === 'aus' && this.levelStarts) this.setFanPower('unbekannt', 'Nutzer');
    const before = this.lastAttempt;
    this.step(now);
    await this.idle();
    const last = this.lastAttempt;
    if (last && last !== before && !last.ok)
      return {code: 502, error: `Funkstation: ${last.error} – Smart Auto versucht es noch einmal`};
    return {
      code: 202,
      accepted: true,
      message: `${level === 0 ? 'Lüfter aus' : name} für ${minutes} min, dann regelt Smart Auto weiter.`,
    };
  }
  /**
   * Was die Rückmeldung bewirkt hat – ein Satz für den Nutzer.
   * @param {-1 | 0 | 1} dir
   * @param {import('./demand.js').FeedbackResult} r
   * @param {boolean} learned
   */
  comfortMessage(dir, r, learned) {
    const note = learned ? ' Gemerkt.' : '';
    if (dir === 0) return `Passt.${note}`;
    if (this.power === 'unbekannt' && !this.levelStarts)
      return `${this.smartLabel(Math.max(1, r.to))}. Lüfterzustand unbekannt – bitte „Lüfter ist an“ oder „aus“ antippen.`;
    if (r.limit)
      return `${r.to === 0 ? 'Lüfter ist schon aus' : `${this.smartLabel(r.to)} läuft schon`}.${note}`;
    if (this.recommendation)
      return `Bitte bestätigen: ${this.recommendation.kind === 'power_on' ? 'Lüfter einschalten' : 'Lüfter ausschalten'}.${note}`;
    if (r.to === 0) return `Lüfter geht aus.${note}`;
    return `${r.from === 0 ? `Lüfter geht an, ${this.smartLabel(r.to)}` : this.smartLabel(r.to)}.${note}`;
  }
  /**
   * Rückmeldung mit Kontext ins Protokoll und in die Aufzeichnung (learn.js und die Wiedergabe lesen sie).
   * @param {'zu kalt' | 'passt' | 'zu warm'} label
   * @param {number} now
   */
  recordComfort(label, now) {
    const st = this.smartState,
      i = this.inputs(now);
    const ftp = this.athlete?.()?.ftp ?? null;
    const lv = this.mode === 'Simulation' ? this.sim : this.current;
    const ctx = [
      i.power !== null
        ? `${Math.round(i.power)} W${ftp ? ` (${Math.round((100 * i.power) / ftp)} % FTP)` : ''}`
        : null,
      i.hr !== null ? `Puls ${Math.round(i.hr)}` : null,
      i.temp !== null ? `Raum ${i.temp.toFixed(1).replace('.', ',')} °C` : null,
      st ? `Kühlbedarf ${Math.round(st.demand)} %` : null,
      st ? st.phase : null,
      this.power === 'aus' ? 'Lüfter aus' : lv === null ? 'Stufe unbekannt' : this.smartLabel(lv),
    ].filter(Boolean);
    this.record(`Komfort: ${label}`, ctx.join(' · '));
  }

  async execute(action, confirm) {
    const now = this.clock();
    const manualLevel = /^manual_([1-9]\d?)$/.exec(String(action));
    const level = manualLevel ? Number(manualLevel[1]) : action === 'fan_off' ? 0 : null;
    // 3.3-Aktionen; die übrigen laufen ohne zusätzliches await (Reihenfolge wie bisher).
    if (SMART_ACTIONS.has(String(action)))
      return this.executeSmart(action, confirm, now, this.elapsedAt(now));
    const known = ['toggle_power', 'auto_start', 'auto_stop', 'simulation_start'].includes(action);
    if ((!known && level === null) || (level !== null && level > this.levels.length))
      return {code: 400, error: 'Aktion nicht freigegeben'};
    // „Aus“ (4.5): Stufe I, dann Power – geht nur, wenn eine Stufentaste den Lüfter einschaltet.
    if (level === 0 && !this.levelStarts)
      return {code: 409, error: '„Aus“ geht nur, wenn eine Stufentaste den Lüfter einschaltet'};
    if (action === 'toggle_power' && !this.powerButton)
      return {code: 400, error: 'Keine Power-Taste eingerichtet'};
    if (action === 'toggle_power' && confirm !== 'POWER_TOGGLE')
      return {code: 400, error: 'Manuelle Power-Bestätigung fehlt'};
    // Smart Auto darf mit ausgeschaltetem Lüfter starten (Aufwärmen ohne Wind); Klassisch braucht ihn an –
    // außer die Automatik schaltet ihn selbst ein (autoPower).
    const fanOffStart = confirm === 'FAN_OFF' && (this.algorithm === 'smart' || this.smartConf.autoPower);
    // 4.5: Schaltet eine Stufe den Lüfter ein, braucht der Start keine Angabe.
    const anyStart = confirm === 'FAN_ANY' && this.levelStarts && this.smartConf.autoPower;
    if (action === 'auto_start' && confirm !== 'FAN_ON' && !fanOffStart && !anyStart)
      return {code: 400, error: 'Bestätigung „Lüfter ist eingeschaltet“ fehlt'};
    if (action === 'auto_stop') {
      const was = this.mode;
      // Bewusst gestoppt: in dieser Fahrt nicht wieder von selbst starten (auch nicht nach einem Neustart).
      if (was !== 'Manuell') this.suppressAutoArm(now, this.elapsedAt(now));
      this.autoStarted = false;
      this.mode = 'Manuell';
      this.candidate = null;
      this.boostUntil = null;
      this.recommendation = null;
      this.zeroSince = null;
      this.record(
        'auto_stop',
        was === 'Manuell' ? 'war schon aus' : `${was} beendet; Lüfter bleibt in seinem letzten Zustand`,
      );
      return {
        code: 202,
        accepted: true,
        message: `${was === 'Simulation' ? 'Simulation' : 'Automatik'} gestoppt.`,
      };
    }
    if (action === 'simulation_start') {
      this.mode = 'Simulation';
      // Rechnerischer Zustand: aus der Bestätigung, sonst der gemerkte echte. Die Simulation ändert ihn nie.
      this.simPower = confirm === 'FAN_OFF' ? 'aus' : confirm === 'FAN_ON' ? 'an' : this.fanPower;
      this.powerGuards.sim = newPowerGuard();
      this.startSmartRun();
      this.sim = null;
      this.candidate = null;
      this.gapSince = null;
      this.record('simulation_start', 'Regel rechnet, sendet aber nichts');
      this.step(now);
      return {code: 202, accepted: true, message: 'Simulation läuft – es wird nichts gesendet.'};
    }
    if (action === 'auto_start' && this.mode === 'Automatik' && this.autoStarted) {
      // Selbst gestartet, jetzt vom Nutzer bestätigt (z. B. Schnellstart): übernehmen, Stufe behalten.
      this.autoStarted = false;
      if (confirm === 'FAN_ON' || confirm === 'FAN_OFF')
        this.setFanPower(confirm === 'FAN_ON' ? 'an' : 'aus', 'Nutzer');
      this.record('auto_start', 'vom Nutzer übernommen – läuft, bis sie gestoppt wird');
      this.step(now);
      return {code: 202, accepted: true, message: 'Automatik läuft.'};
    }
    if (action === 'auto_start') {
      const gate = this.canArm(now);
      if (!gate.ok) return {code: 409, error: gate.reason};
      this.mode = 'Automatik';
      // Vom Nutzer freigegeben: läuft, bis er sie stoppt (kein Selbst-Stopp nach Stillstand).
      this.autoStarted = false;
      if (!anyStart) this.setFanPower(fanOffStart ? 'aus' : 'an', 'Nutzer');
      this.startSmartRun();
      this.current = null;
      this.candidate = null;
      this.gapSince = null;
      this.lastFailAt = null;
      this.record('auto_start', 'freigegeben; erste Stufe wird sofort gesendet');
      this.step(now);
      await this.idle();
      return {code: 202, accepted: true, message: 'Automatik läuft.'};
    }
    // Manual buttons and power: need the fan ESP.
    if (!this.store.links.fan.connected) return {code: 409, error: this.store.readiness(now).fan.reason};
    if (action === 'toggle_power') {
      // Doppelklick-Schutz: nie zwei Power-Drücke kurz hintereinander (der zweite schaltet zurück).
      const last = this.powerGuards.real.lastPressT;
      if (this.powerBusy) return {code: 409, error: 'Power-Befehl läuft gerade'};
      if (last !== null && this.mono() - last < POWER_CLICK_GUARD_MS)
        return {code: 409, error: 'Power wurde gerade gesendet – erst am Lüfter prüfen'};
    }
    if (level !== null && this.mode === 'Automatik' && this.algorithm === 'smart' && this.smartConf.autoPower)
      return this.chooseLevel(level, now);
    if (this.mode !== 'Manuell') {
      this.record('auto_stop', `${this.mode} beendet (manuelle Taste)`);
      this.mode = 'Manuell';
    }
    // Manuell hat Vorrang: in dieser Fahrt startet die Automatik nicht mehr von selbst.
    this.suppressAutoArm(now, this.elapsedAt(now));
    this.autoStarted = false;
    this.recommendation = null;
    this.zeroSince = null;
    if (action === 'toggle_power') {
      // Manuelles Umschalten: An/Aus ist danach nur bekannt, wenn er vorher bekannt war.
      const ok = await this.powerJob('toggle', null, now, action, '', 'Nutzer');
      if (!ok) return {code: 502, error: `Funkstation: ${this.lastAttempt?.error} – Lüfterzustand unbekannt`};
    } else if (level === 0) {
      if (this.powerBusy) return {code: 409, error: 'Power-Befehl läuft gerade'};
      const ok = await this.powerJob('off', null, now, action, 'von Hand', 'Nutzer');
      if (!ok) return {code: 502, error: `Funkstation: ${this.lastAttempt?.error}`};
    } else {
      const ok = await this.enqueue(() =>
        this.press(/** @type {number} */ (level), now, action, '', 'Nutzer'),
      );
      if (!ok) return {code: 502, error: `Funkstation: ${this.lastAttempt?.error}`};
    }
    return {
      code: 202,
      accepted: true,
      message: 'Funkstation hat gesendet. Am Lüfter prüfen – er meldet nichts zurück.',
    };
  }

  setSetting(key, value) {
    if (!Object.hasOwn(this.rule.specs, key)) return {code: 400, error: 'Einstellung nicht freigegeben'};
    if (!validSetting(key, value, this.rule.specs))
      return {code: 400, error: 'Wert außerhalb des zulässigen Bereichs oder Schritts'};
    const next = {...this.settings, [key]: value};
    const broken = chainError(next, this.rule.chains, this.rule.labels);
    if (broken) return {code: 400, error: broken};
    const err = this.saveFile(next);
    if (err) return {code: 500, error: `Einstellung nicht gespeichert: ${err}`};
    this.settings = next;
    this.record(`Einstellung ${key}`, `Wert ${value} gespeichert`);
    return {code: 202, accepted: true};
  }

  /**
   * 3.6: Einstellungen als Ganzes übernehmen (Import). Erst alles prüfen, dann einmal speichern.
   * @param {unknown} values
   * @returns {{code: number, error?: string, accepted?: boolean, applied?: string[]}}
   */
  importSettings(values) {
    if (!values || typeof values !== 'object' || Array.isArray(values))
      return {code: 400, error: 'Keine Einstellungen in der Datei'};
    const next = {...this.settings};
    const applied = [];
    for (const [key, value] of Object.entries(values)) {
      if (!Object.hasOwn(this.rule.specs, key)) continue; // andere Stufen/Eingänge: überspringen
      if (!validSetting(key, value, this.rule.specs))
        return {code: 400, error: `${key}: Wert außerhalb des zulässigen Bereichs oder Schritts`};
      next[key] = value;
      applied.push(key);
    }
    const broken = chainError(next, this.rule.chains, this.rule.labels);
    if (broken) return {code: 400, error: broken};
    if (this.mode === 'Automatik') return {code: 409, error: 'Erst die Automatik stoppen'};
    const err = this.saveFile(next);
    if (err) return {code: 500, error: `Nicht gespeichert: ${err}`};
    this.settings = next;
    this.record('Einstellungen importiert', `${applied.length} Werte`);
    return {code: 202, accepted: true, applied};
  }

  /** Aktuelle Rückmeldung, solange sie noch wirkt (fresh: in den ersten 5 min). @param {number} t */
  comfortView(t) {
    if (!this.comfort) return null;
    const {label, at} = this.comfort;
    const fresh = t - at < FEEDBACK_HOLD_S * 1000;
    if (this.algorithm !== 'smart') return this.classicShift(t) ? {label, bias: 0, fresh} : null;
    const bias = Math.round(this.smartState?.moment ?? 0);
    return fresh || bias !== 0 ? {label, bias, fresh} : null;
  }
  /** 4.5: Übersicht „Gelernt“ für die Einstellungen. */
  learnedView() {
    return {
      learn: this.smartConf.learn,
      count: this.smartConf.comfort.length,
      ranges: learnedOverview(this.smartConf.comfort),
    };
  }
  smartView() {
    const st = this.smartState,
      t = this.mono();
    return {
      available: this.levels.length === SMART_LEVELS,
      released: this.smartConf.released,
      shadowMinutes: this.smartConf.shadowMinutes,
      shadowRequired: SHADOW_MINUTES_REQUIRED,
      personalBias: this.smartConf.personalBias,
      autoArm: this.smartConf.autoArm,
      autoStarted: this.autoStarted,
      profile: this.smartConf.profile,
      warmupScale: this.smartConf.warmupScale,
      settings: this.effectiveSmart(),
      canUndo: this.smartConf.history.length > 0,
      personalBiasLimit: PERSONAL_BIAS_LIMIT,
      fanPower: this.power,
      fanPowerSource: this.mode === 'Simulation' ? 'Annahme' : this.fanPowerSource,
      fanPowerAt: this.mode === 'Simulation' ? null : this.fanPowerAt,
      autoPower: this.smartConf.autoPower,
      levelStarts: this.levelStarts,
      powerBusy: this.powerBusy,
      autoSuppressed: this.autoSuppressed,
      recommendation: this.recommendation ? {...this.recommendation} : null,
      boostLeftSeconds: this.boostUntil === null ? 0 : Math.max(0, Math.ceil((this.boostUntil - t) / 1000)),
      comfort: this.comfortView(t),
      // 4.5: „zu warm“, Lüfter gilt als an – kommt kein Wind, ist er vielleicht doch aus: kurz nachfragen.
      askFan: this.askFan(t),
      learn: this.smartConf.learn,
      // Gemerkte Rückmeldungen kompakt [°C, Belastung, Verschiebung] – für die Wiedergabe dieser Fahrt.
      memory: this.smartAuto.samples.map(x => [x.temp, x.load, x.shift]),
      demand: st?.demand ?? null,
      load: st?.load ?? null,
      // ganze Prozentpunkte: reicht für die Anzeige und hält den Live-Strom ruhig
      room: st ? Math.round(st.room) : null,
      heat: st ? Math.round(st.heat) : null,
      drift: st ? Math.round(st.drift) : null,
      learned: st ? Math.round(st.learned) : null,
      feel: st?.feel ?? null,
      outlook: this.outlook
        ? {
            level: this.smartLabel(this.outlook.level),
            inMinutes: Math.max(1, Math.round(this.outlook.inSeconds / 60)),
          }
        : null,
      warmFloor: st?.warmFloor ?? false,
      phase: st?.phase ?? null,
      level: st ? this.smartLabel(st.level) : null,
      warmupLeftSeconds: st?.warmupLeftSeconds ?? 0,
      next: st?.next ? {level: this.smartLabel(st.next.level), inSeconds: st.next.inSeconds} : null,
      reason: st?.reason ?? null,
    };
  }

  /** @returns {import('./types.js').ControlView} */
  view(now = this.clock()) {
    const d = this.decision,
      r = this.store.readiness(now),
      gate = this.canArm(now);
    return {
      mode: this.mode,
      autoArmed: this.mode === 'Automatik',
      phase: d.phase,
      // lastCommand/-Time: zuletzt wirklich gesendet. lastCommandOk/-Error und lastAttempt: letzter Versuch.
      lastCommand: this.lastSent?.label ?? null,
      lastCommandTime: this.lastSent?.at ?? null,
      lastCommandOk: this.lastAttempt?.ok ?? null,
      lastCommandError: this.lastAttempt?.error ?? null,
      lastAttempt: this.lastAttempt ? {...this.lastAttempt} : null,
      settings: {...this.settings},
      requestedLevel: this.label(d.requested),
      hysteresisTarget: this.label(d.target),
      simulatedLevel: this.label(
        this.mode === 'Automatik' ? this.current : this.mode === 'Simulation' ? this.sim : null,
      ),
      reason: d.reason,
      dataStatus: r.rule.ok ? 'Bereit' : 'Keine Daten',
      ruleSource: this.rule.signals
        .map(sig => ({power: 'Regelwatt = 15-s-Mittel', hr: 'Puls', temp: 'Raumtemperatur'})[sig.key])
        .join(' · '),
      dryRunStatus:
        this.mode === 'Simulation' ? `läuft · ${this.label(this.sim) ?? 'noch keine Stufe'}` : 'aus',
      commandsEnabled: r.fan.ok,
      canArm: gate,
      realFanLevelConfirmed: false,
      // Stufen und Regel-Eingänge, damit die Oberfläche Tasten und Felder passend aufbaut.
      levels: [...this.rule.labels],
      signals: this.rule.signals.map(s => s.key),
      powerButton: Boolean(this.powerButton),
      // Was eine Aufzeichnung als Lüfterstufe speichert: simuliert oder zuletzt bestätigt gesendet.
      recordLevel:
        this.power === 'aus'
          ? 'Aus'
          : this.mode === 'Simulation'
            ? this.label(this.sim)
            : this.label(this.lastSentLevel),
      // 3.2: getrennt gespeichert – wirklich gesendet (bestätigt von der Funkstation) und simuliert.
      sentLevel: this.fanPower === 'aus' ? 'Aus' : this.label(this.lastSentLevel),
      simLevel: this.mode === 'Simulation' ? (this.simPower === 'aus' ? 'Aus' : this.label(this.sim)) : null,
      algorithm: this.algorithm,
      shadowLevel: this.shadowLabel,
      demand: this.smartState ? this.smartState.demand : null,
      smart: this.smartView(),
      // 2.2: wirksame Schwellen (nach Raumtemperatur) und Aufwärmzeit des Pulses.
      effectiveThresholds: d.effective ? {...d.effective} : null,
      adaptation: d.adapt
        ? {
            roomDelta: d.adapt.roomDelta === null ? null : Math.round(d.adapt.roomDelta * 10) / 10,
            wattShift: d.adapt.shift.power,
            hrShift: d.adapt.shift.hr,
            hrCounts: d.adapt.hrCounts,
            warmupLeftSeconds: d.adapt.warmupLeftSeconds,
            activeSeconds: Math.round(d.activeSeconds),
          }
        : null,
    };
  }
}
