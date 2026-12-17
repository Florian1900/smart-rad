// @ts-check
// Lüfterregel und Funkbefehle für 1–N Stufen. SMART RAD weiß nur, was die Funkstation bestätigt GESENDET
// hat – nie, in welcher Stufe der Lüfter IST (keine Rückmeldung). Die Automatik schaltet nur Stufen;
// die Power-Taste drückt sie nie (der Zustand An/Aus ist unbekannt, ein Umschalten könnte ausschalten).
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
    /** @type {Record<string, number> | null} 3.3: Einstellungen von Smart Auto (null = Standard) */
    this.smartSettings = null;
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

  /** Called once per second. Decides, and in Automatik sends at most one command. */
  step(now = this.clock()) {
    const t = this.elapsedAt(now);
    const engaged = this.mode !== 'Manuell';
    const cur = this.mode === 'Simulation' ? this.sim : this.current;
    const inputs = this.inputs(now);
    const activeSeconds = this.activeSeconds(inputs, t);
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
      this.decision.phase = 'Wartet auf Daten';
      return;
    }
    if (cur === null) {
      this.send(want, now, 'Startstufe');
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
   */
  async press(button, now, action, why = '') {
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

  async execute(action, confirm) {
    const now = this.clock();
    const manualLevel = /^manual_([1-9]\d?)$/.exec(String(action));
    const level = manualLevel ? Number(manualLevel[1]) : null;
    const known = ['toggle_power', 'auto_start', 'auto_stop', 'simulation_start'].includes(action);
    if ((!known && level === null) || (level !== null && level > this.levels.length))
      return {code: 400, error: 'Aktion nicht freigegeben'};
    if (action === 'toggle_power' && !this.powerButton)
      return {code: 400, error: 'Keine Power-Taste eingerichtet'};
    if (action === 'toggle_power' && confirm !== 'POWER_TOGGLE')
      return {code: 400, error: 'Manuelle Power-Bestätigung fehlt'};
    if (action === 'auto_start' && confirm !== 'FAN_ON')
      return {code: 400, error: 'Bestätigung „Lüfter ist eingeschaltet“ fehlt'};
    if (action === 'auto_stop') {
      const was = this.mode;
      this.mode = 'Manuell';
      this.candidate = null;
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
      this.sim = null;
      this.candidate = null;
      this.gapSince = null;
      this.record('simulation_start', 'Regel rechnet, sendet aber nichts');
      this.step(now);
      return {code: 202, accepted: true, message: 'Simulation läuft – es wird nichts gesendet.'};
    }
    if (action === 'auto_start') {
      const gate = this.canArm(now);
      if (!gate.ok) return {code: 409, error: gate.reason};
      this.mode = 'Automatik';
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
    if (this.mode !== 'Manuell') {
      this.record('auto_stop', `${this.mode} beendet (manuelle Taste)`);
      this.mode = 'Manuell';
    }
    const button = action === 'toggle_power' ? 'power' : /** @type {number} */ (level);
    const ok = await this.enqueue(() => this.press(button, now, action));
    if (!ok) return {code: 502, error: `Funkstation: ${this.lastAttempt?.error}`};
    if (action === 'toggle_power') this.current = null;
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
    if (this.settingsFile) {
      try {
        mkdirSync(dirname(this.settingsFile), {recursive: true});
        const tmp = `${this.settingsFile}.tmp`;
        writeFileSync(tmp, JSON.stringify({version: 1, settings: next}, null, 2) + '\n', {mode: 0o600});
        renameSync(tmp, this.settingsFile);
      } catch (e) {
        return {code: 500, error: `Einstellung nicht gespeichert: ${String(e.message).slice(0, 100)}`};
      }
    }
    this.settings = next;
    this.record(`Einstellung ${key}`, `Wert ${value} gespeichert`);
    return {code: 202, accepted: true};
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
      recordLevel: this.mode === 'Simulation' ? this.label(this.sim) : this.label(this.lastSentLevel),
      // 3.2: getrennt gespeichert – wirklich gesendet (bestätigt von der Funkstation) und simuliert.
      sentLevel: this.label(this.lastSentLevel),
      simLevel: this.mode === 'Simulation' ? this.label(this.sim) : null,
      algorithm: 'klassisch',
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
