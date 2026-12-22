// @ts-check
// 3.2: Wiedergabe gespeicherter Fahrten durch einen Lüfter-Algorithmus – ohne Funk. So lassen sich
// „Klassisch“ und (ab 3.3) „Smart Auto“ an echten Fahrten vergleichen, bevor eine neue Automatik sendet.
// Alles hier ist reine Rechnung: keine Uhr, kein Store, kein Netzwerk.
import {evaluate, buildRule, defaultSettings} from './control.js';
import {createSmartAuto} from './demand.js';
import {ACTIVE_WATT, ACTIVE_PAUSE_SECONDS, defaultLevelLabels} from './public/shared/settings.js';

/** Regelwatt wie im Store: 15-s-Mittel, gültig ab 60 % Abdeckung. */
const RULE_SECONDS = 15;
/** Ein Wechsel zurück innerhalb dieser Zeit gilt als „sofortiger Rückwechsel“ (Hektik). */
export const QUICK_REVERSAL_MS = 60_000;
/** Ohne neuen Messpunkt so lange gilt eine Lücke (Werte unbekannt). */
const GAP_MS = 5000;

/**
 * @typedef {{at: number, power: number | null, heartRate: number | null, temperature: number | null,
 *   humidity?: number | null, fanLevel?: string | null, fanSent?: string | null, fanSimulated?: string | null,
 *   fanShadow?: string | null, demand?: number | null}} TracePoint
 * @typedef {{power: number | null, hr: number | null, temp: number | null, humidity?: number | null,
 *   power3s?: number | null, power3m?: number | null}} PolicyInputs
 * @typedef {{level: number | null, reason?: string, demand?: number | null, recommendation?: string | null}} PolicyOutput
 * @typedef {{name: string, step(t: number, inputs: PolicyInputs): PolicyOutput}} Policy
 * @typedef {{at: number, dir: -1 | 0 | 1}} Feedback Rückmeldung während der Fahrt (zu kalt, passt, zu warm)
 */

/**
 * Gleitende Mittel der Leistung je Messpunkt (zeitbasiert, Lücken zählen nicht mit).
 * @param {TracePoint[]} trace nach Zeit sortiert
 * @param {number} seconds
 * @returns {(number | null)[]}
 */
export function rollingPower(trace, seconds) {
  const out = [];
  let lo = 0,
    sum = 0,
    n = 0;
  for (let i = 0; i < trace.length; i++) {
    const p = trace[i];
    if (typeof p.power === 'number') {
      sum += p.power;
      n++;
    }
    while (trace[lo].at <= p.at - seconds * 1000) {
      if (typeof trace[lo].power === 'number') {
        sum -= /** @type {number} */ (trace[lo].power);
        n--;
      }
      lo++;
    }
    out.push(n >= Math.max(2, Math.ceil(seconds * 0.6)) ? sum / n : null);
  }
  return out;
}

/**
 * Eingänge je Messpunkt wie in der Live-Regel (Regelwatt = 15-s-Mittel), dazu 3 s und 3 min für Smart Auto.
 * @param {TracePoint[]} trace
 * @returns {{at: number, inputs: PolicyInputs, gap: boolean}[]}
 */
export function traceInputs(trace) {
  const p15 = rollingPower(trace, RULE_SECONDS),
    p3 = rollingPower(trace, 3),
    p180 = rollingPower(trace, 180);
  return trace.map((p, i) => ({
    at: p.at,
    gap: i > 0 && p.at - trace[i - 1].at > GAP_MS,
    inputs: {
      power: p15[i] === null ? null : Math.round(/** @type {number} */ (p15[i])), // wie store.computedAverage
      hr: p.heartRate ?? null,
      temp: p.temperature ?? null,
      humidity: p.humidity ?? null,
      power3s: p3[i],
      power3m: p180[i],
    },
  }));
}

/**
 * „Klassisch“: dieselbe Entscheidung wie FanController.step im Modus Simulation (Schwellen, Hysterese,
 * Anstiegs-/Abfallzeit, Mindestabstand, Datenlücke), aber als reine Funktion über die Zeit.
 * @param {{settings?: Record<string, number>, rule?: import('./control.js').Rule}} [opts]
 * @returns {Policy}
 */
export function classicPolicy({rule = buildRule(), settings = defaultSettings(rule)} = {}) {
  /** @type {number | null} */
  let cur = null;
  /** @type {{level: number, since: number} | null} */
  let candidate = null;
  /** @type {number | null} */
  let lastSentAt = null;
  /** @type {number | null} */
  let gapSince = null;
  /** @type {number | null} */
  let activeSince = null;
  /** @type {number | null} */
  let lastActiveT = null;
  return {
    name: 'klassisch',
    step(t, inputs) {
      const riding = inputs.power !== null ? inputs.power >= ACTIVE_WATT : inputs.hr !== null;
      if (riding) {
        activeSince ??= t;
        lastActiveT = t;
      } else if (lastActiveT !== null && t - lastActiveT > ACTIVE_PAUSE_SECONDS * 1000) {
        activeSince = lastActiveT = null;
      }
      const activeSeconds = activeSince === null ? 0 : (t - activeSince) / 1000;
      const ev = evaluate(inputs, settings, cur, rule, {activeSeconds});
      /** @type {number | null} */
      let want = ev.target;
      let reason = ev.reason;
      const effort = rule.signals.filter(s => s.key !== 'temp').map(s => inputs[s.key]);
      if (effort.length && effort.every(v => v === null || v === undefined)) {
        gapSince ??= t;
        if (t - gapSince >= settings.gapSeconds * 1000) {
          const room = evaluate({temp: inputs.temp}, settings, cur, rule).target ?? 1;
          want = cur === null ? null : room;
          reason = 'Datenlücke – nach Raumtemperatur';
        } else {
          want = cur;
          reason = 'Datenlücke – Stufe gehalten';
        }
      } else gapSince = null;
      if (want === null) return {level: cur, reason};
      if (cur === null) {
        cur = want;
        lastSentAt = t;
        candidate = null;
        return {level: cur, reason: `Startstufe · ${reason}`};
      }
      if (want !== cur) {
        if (candidate?.level !== want) candidate = {level: want, since: t};
        const wait = (want > cur ? settings.riseSeconds : settings.fallSeconds) * 1000;
        const left = Math.max(
          candidate.since + wait - t,
          (lastSentAt ?? -Infinity) + settings.minSeconds * 1000 - t,
        );
        if (left <= 0) {
          cur = want;
          lastSentAt = t;
          candidate = null;
        }
      } else candidate = null;
      return {level: cur, reason};
    },
  };
}

/**
 * Policy über eine Fahrt laufen lassen. Lücken: Policy bekommt „keine Werte“, wie live.
 * @param {TracePoint[]} trace
 * @param {Policy} policy
 * @returns {{at: number, level: number | null, demand: number | null}[]}
 */
export function runPolicy(trace, policy) {
  const out = [];
  for (const {at, inputs, gap} of traceInputs(trace)) {
    const r = policy.step(at, gap ? {power: null, hr: null, temp: inputs.temp} : inputs);
    out.push({at, level: r.level, demand: typeof r.demand === 'number' ? r.demand : null});
  }
  return out;
}

/**
 * Stufenbeschriftung → 1…N (0 = Aus), unbekannt → null.
 * @param {string | null | undefined} label
 * @param {string[]} labels
 */
export function levelOf(label, labels) {
  if (!label) return null;
  if (label === 'Aus') return 0;
  const i = labels.indexOf(label);
  return i >= 0 ? i + 1 : null;
}

/**
 * Kennzahlen einer Stufenfolge: Wechsel, Zeit je Stufe (inkl. Aus), sofortige Rückwechsel, Reaktionszeit
 * auf Intervalle (Leistung springt hoch → wann kommt die nächste höhere Stufe?).
 * @param {{at: number, level: number | null}[]} series
 * @param {TracePoint[]} trace gleiche Zeitpunkte
 * @param {{labels: string[], ftp?: number | null}} opts
 */
export function seriesMetrics(series, trace, {labels, ftp = null}) {
  const name = (/** @type {number | null} */ l) =>
    l === null ? 'unbekannt' : l === 0 ? 'Aus' : (labels[l - 1] ?? `Stufe ${l}`);
  /** @type {Record<string, number>} */
  const seconds = {};
  let changes = 0,
    reversals = 0;
  /** @type {{at: number, from: number | null, to: number | null}[]} */
  const switches = [];
  for (let i = 0; i < series.length; i++) {
    const s = series[i],
      next = series[i + 1];
    const dt = next ? Math.min(next.at - s.at, GAP_MS) : 1000;
    seconds[name(s.level)] = (seconds[name(s.level)] ?? 0) + dt / 1000;
    if (i > 0 && s.level !== series[i - 1].level && series[i - 1].level !== null && s.level !== null) {
      changes++;
      const prev = switches.at(-1);
      if (
        prev &&
        prev.from === s.level &&
        prev.to === series[i - 1].level &&
        s.at - prev.at <= QUICK_REVERSAL_MS
      )
        reversals++;
      switches.push({at: s.at, from: series[i - 1].level, to: s.level});
    }
  }
  // Intervallstarts: 15-s-Mittel steigt über „hart“, nachdem es ≥ 60 s unter „locker“ lag.
  const hard = ftp ? 0.9 * ftp : 220,
    easy = ftp ? 0.7 * ftp : 170;
  const p15 = rollingPower(trace, RULE_SECONDS);
  const reactions = [];
  /** @type {number | null} */
  let easySince = null;
  let armed = false,
    missed = 0;
  for (let i = 0; i < trace.length; i++) {
    const v = p15[i];
    if (v === null) continue;
    if (v < easy) {
      easySince ??= trace[i].at;
      if (trace[i].at - easySince >= 60_000) armed = true;
      continue;
    }
    easySince = null;
    if (v >= hard && armed) {
      armed = false;
      const start = trace[i].at,
        before = series[i]?.level ?? null;
      const hit = switches.find(
        sw => sw.at >= start && sw.at - start <= 180_000 && (sw.to ?? 0) > (before ?? 0),
      );
      if (hit) reactions.push((hit.at - start) / 1000);
      else missed++;
    }
  }
  return {
    changes,
    quickReversals: reversals,
    secondsPerLevel: Object.fromEntries(Object.entries(seconds).map(([k, v]) => [k, Math.round(v)])),
    intervals: reactions.length + missed,
    reactionSeconds: reactions.length
      ? Math.round(reactions.reduce((a, b) => a + b, 0) / reactions.length)
      : null,
    intervalsWithoutReaction: missed,
  };
}

/** Registrierte Algorithmen für die Wiedergabe (3.3 ergänzt „smart“). */
/** @type {Record<string, (ctx: {settings: Record<string, number>, rule: import('./control.js').Rule, ftp: number | null, hrMax?: number | null, smart?: any, feedback?: Feedback[]}) => Policy>} */
export const POLICIES = {
  klassisch: ({settings, rule}) => classicPolicy({settings, rule}),
  smart: ({rule, ftp, hrMax, smart, feedback}) =>
    smartPolicy({ftp, hrMax, smart, feedback, levels: rule.labels.length}),
};

/**
 * 3.3: Smart Auto als Wiedergabe. Annahme: Der Nutzer folgt jeder Empfehlung „Lüfter ein/aus“ sofort
 * (beste mögliche Bedienung) – so zeigt die Wiedergabe, was der Algorithmus will. Nur für drei Stufen.
 * 4.5: mit den Rückmeldungen dieser Fahrt und dem, was beim Start schon gelernt war (smart.memory).
 * @param {{ftp?: number | null, hrMax?: number | null, smart?: {personalBias?: number, settings?: Partial<import('./demand.js').SmartSettings>,
 *   memory?: [number | null, number, number][]} | null, feedback?: Feedback[], levels?: number}} [o]
 */
export function smartPolicy({ftp = null, hrMax = null, smart = null, feedback = [], levels = 3} = {}) {
  // Gespeicherte Einheiten ab 3.5 enthalten die wirksamen Einstellungen, ältere nur den Regler.
  const auto = createSmartAuto({
    ftp,
    hrMax,
    settings: smart?.settings ?? {personalBias: smart?.personalBias ?? 0},
    samples: (Array.isArray(smart?.memory) ? smart.memory : []).map(([temp, load, shift]) => ({
      at: new Date(0).toISOString(),
      temp,
      load,
      shift,
      label: shift > 0 ? 'zu warm' : shift < 0 ? 'zu kalt' : 'passt',
    })),
  });
  const waiting = [...feedback].sort((a, b) => a.at - b.at);
  return {
    name: 'smart',
    /**
     * @param {number} t
     * @param {{power: number | null, hr: number | null, temp: number | null, humidity?: number | null, power3m?: number | null}} inputs
     */
    step(t, inputs) {
      if (levels !== 3) return {level: null, reason: 'Smart Auto braucht drei Stufen', demand: null};
      while (waiting.length && waiting[0].at <= t)
        auto.feedback(t, /** @type {Feedback} */ (waiting.shift()).dir, {at: new Date(0).toISOString()});
      const st = auto.step(t, {
        power: inputs.power,
        power3m: inputs.power3m ?? null,
        hr: inputs.hr,
        temp: inputs.temp,
        humidity: inputs.humidity ?? null,
      });
      return {level: st.level, reason: st.reason, demand: st.demand};
    },
  };
}

/**
 * Eine gespeicherte Fahrt vergleichen: aufgezeichnete Stufen gegen jede Wiedergabe.
 * @param {object} input
 * @param {TracePoint[]} input.trace
 * @param {{levels?: string[] | null, signals?: ('power' | 'hr' | 'temp')[] | null, settings?: Record<string, number> | null, smart?: any} | null} input.stored
 *   Einstellungen aus der Einheit (ab 3.2), sonst null
 * @param {{levels: string[], signals: ('power' | 'hr' | 'temp')[], settings: Record<string, number>, smart?: any}} input.current
 *   aktuelle Einstellungen (Ersatz für ältere Einheiten)
 * @param {number | null} input.ftp
 * @param {number | null} [input.hrMax]
 * @param {Feedback[]} [input.feedback] Rückmeldungen während der Fahrt
 * @param {string[]} [input.algorithms]
 */
export function compareRide({
  trace,
  stored,
  current,
  ftp,
  hrMax = null,
  feedback = [],
  algorithms = Object.keys(POLICIES),
}) {
  const comparable = Boolean(stored?.settings && stored?.levels);
  const levels = (comparable ? stored?.levels : null) ?? current.levels ?? defaultLevelLabels(3);
  const signals = (comparable ? stored?.signals : null) ?? current.signals;
  const settings = {...current.settings, ...(comparable ? stored?.settings : {})};
  const rule = buildRule(levels, signals);
  const recordedSeries = trace.map(p => ({
    at: p.at,
    level: levelOf(p.fanSent ?? p.fanLevel ?? null, levels),
  }));
  const result = {
    comparable,
    note: comparable
      ? 'Einstellungen dieser Einheit verwendet'
      : 'Eingeschränkt vergleichbar: Einheit vor 3.2 ohne gespeicherte Einstellungen – aktuelle Einstellungen verwendet',
    points: trace.length,
    recorded: seriesMetrics(recordedSeries, trace, {labels: levels, ftp}),
    /** @type {Record<string, ReturnType<typeof seriesMetrics> & {series: {at: number, level: number | null}[]}>} */
    replay: {},
  };
  for (const name of algorithms) {
    const make = POLICIES[name];
    if (!make) continue;
    if (name === 'smart' && levels.length !== 3) continue; // Smart Auto ist für drei Stufen gebaut
    const series = runPolicy(
      trace,
      make({settings, rule, ftp, hrMax, feedback, smart: stored?.smart ?? current.smart}),
    );
    result.replay[name] = {
      ...seriesMetrics(series, trace, {labels: levels, ftp}),
      series: downsample(series, 600),
    };
  }
  return result;
}

/**
 * Höchstens n Punkte, Wechsel bleiben erhalten.
 * @template {{at: number, level: number | null}} T
 * @param {T[]} series
 * @param {number} n
 * @returns {T[]}
 */
export function downsample(series, n) {
  if (series.length <= n) return series;
  const step = Math.ceil(series.length / n);
  return series.filter(
    (p, i) => i % step === 0 || i === series.length - 1 || p.level !== series[i - 1]?.level,
  );
}
