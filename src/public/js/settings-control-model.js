// @ts-check
// 4.0: reine Logik der Seite „Regelung“ (Einstellungen → Lüfter), ohne DOM, in node getestet
// (tests/ui-settings-control.test.js):
//   Kopf und Sperre    pageState, controlGate, modeView
//   Regelkette         thresholdList, meterView, chainView, lastCommandView, adaptText
//   Regelparameter     paramLayout, Feldprüfung, Änderungen (applyEdit, pruneEdits, formStatus), Speicherplan
//                      (planSave, saveMessage), Neuaufbau mit Übernahme (carryEdits, carryMessage),
//                      gerade gespeicherte Werte (savedValues), −/+ am Fernseher (stepValue, atLimit)
//   Steuerprotokoll    actionLabel, activityRows
import {num, clockTime, isLive, shortLevel, levelName, orderSettingWrites, hardwareOf} from './core.js';
import {
  buildSettings,
  SIGNALS,
  ALL_SIGNALS,
  SETTINGS,
  thresholdKeys,
  adaptKeys,
  defaultLevelLabels,
} from '../shared/settings.js';

/** @typedef {import('../shared/settings.js').SettingSpec} SettingSpec */
/** @typedef {'power' | 'hr' | 'temp'} SignalKey */

// ---------- Kopf und Sperre ----------

/**
 * Was die Seite zeigen kann: warten (noch kein Bild), kein Lüfter, keine Steuerung, oder die Seite.
 * @param {any} snap
 * @returns {'wait' | 'nofan' | 'none' | 'page'}
 */
export function pageState(snap) {
  if (!snap) return 'wait';
  if (!hardwareOf(snap).fan.present) return 'nofan';
  if (!snap.control) return 'none';
  return 'page';
}
/** Kurze Leertexte je Zustand. */
export const EMPTY_TEXT = {
  wait: 'Warte auf Daten …',
  nofan: 'Kein Lüfter eingerichtet.',
  none: 'Keine Steuerdaten vom Server.',
};

/**
 * Sperre wie gate() der alten Kühlung (C1): all sperrt alles, rf die Funktasten, auto die Freigabe.
 * Die Regelparameter sperrt nur all (gespeichert wird im Server, nicht über Funk).
 * @param {any} snap
 * @param {boolean} stale
 * @returns {{all: string | null, rf: string | null, auto: string | null}}
 */
export function controlGate(snap, stale) {
  if (!snap || stale) return {all: 'Keine aktuellen Live-Daten – Steuerung gesperrt.', rf: null, auto: null};
  const c = snap.control;
  if (!c) return {all: 'Lüftersteuerung nicht bereit.', rf: null, auto: null};
  const fan = snap.links?.fan ?? {};
  const rf = fan.connected ? null : `Funkstation nicht erreichbar${fan.error ? ` (${fan.error})` : ''}.`;
  const auto = c.canArm?.ok ? null : (c.canArm?.reason ?? 'Nicht bereit');
  return {all: null, rf, auto};
}

/**
 * Modus im Kopf: „Automatik läuft · <Phase>“, „Simulation läuft“, „Manuell“ oder „Keine Steuerdaten“.
 * @param {any} c snapshot.control
 * @param {boolean} locked Sperre „all“ aktiv
 * @returns {{tone: 'ok' | 'info' | 'idle', text: string}}
 */
export function modeView(c, locked) {
  if (!c || locked) return {tone: 'idle', text: 'Keine Steuerdaten'};
  if (c.autoArmed)
    return {tone: 'ok', text: `Automatik läuft${c.phase && c.phase !== 'Stabil' ? ` · ${c.phase}` : ''}`};
  if (c.mode === 'Simulation') return {tone: 'info', text: 'Simulation läuft'};
  return {tone: 'idle', text: 'Manuell'};
}

// ---------- Regelkette ----------

/** Stufenbeschriftungen aus dem Stand (ältere Server: drei Standardstufen). @param {any} c */
export const levelsOf = c =>
  Array.isArray(c?.levels) && c.levels.length ? c.levels.map(String) : defaultLevelLabels(3);
/**
 * Eingänge der Regel aus dem Stand (ohne Angabe: alle), nur bekannte, ohne doppelte.
 * @param {any} c
 * @returns {SignalKey[]}
 */
export function signalsOf(c) {
  const raw = Array.isArray(c?.signals) ? c.signals : ALL_SIGNALS;
  /** @type {SignalKey[]} */
  const out = [];
  for (const k of raw) if (ALL_SIGNALS.includes(k) && !out.includes(k)) out.push(k);
  return out;
}

/** Messwert, Name und Skala je Eingang. */
const METER = {
  power: {measure: 'rulePower', label: 'Regelwatt'},
  hr: {measure: 'heartRate', label: 'Puls'},
  temp: {measure: 'temperature', label: 'Raumtemperatur'},
};
/** Name eines Eingangs in Tabelle und Balken. @param {SignalKey} k */
export const signalLabel = k => METER[k].label;

/**
 * Schwellen eines Eingangs für Stufe 2…N: wirksam (nach Raumtemperatur verschoben), sonst eingestellt.
 * Fehlende Werte fallen weg; jede Schwelle behält ihre Stufe.
 * @param {any} c
 * @param {SignalKey} sig
 * @param {string[]} levels
 * @returns {{level: number, label: string, value: number}[]}
 */
export function thresholdList(c, sig, levels) {
  const eff = c?.effectiveThresholds ?? {},
    set = c?.settings ?? {};
  return thresholdKeys(SIGNALS[sig], levels.length)
    .map((k, i) => ({
      level: i + 2,
      label: levels[i + 1],
      value: Number.isFinite(eff[k]) ? eff[k] : set[k],
    }))
    .filter(t => Number.isFinite(t.value));
}

/** @param {number} x */
const round2 = x => Math.round(x * 100) / 100;
/** @param {number[]} xs */
const lowest = xs => xs.reduce((a, b) => (b < a ? b : a), Infinity);
/** @param {number[]} xs */
const highest = xs => xs.reduce((a, b) => (b > a ? b : a), -Infinity);

/**
 * Messbalken eines Eingangs: Wert, Lage zu den Schwellen („über Stufe II“), Zonen ab jeder Schwelle,
 * Marken mit Kurztext („II 180“). Positionen in Prozent der Skala (0–100).
 * @param {SignalKey} sig
 * @param {any} measurements ctx.measurements() – bei veraltetem Strom ohne gültige Werte
 * @param {any} c snapshot.control
 * @param {string[]} levels
 */
export function meterView(sig, measurements, c, levels) {
  const spec = SIGNALS[sig],
    meta = METER[sig],
    d = spec.decimals;
  const m = measurements?.[meta.measure];
  const ok = isLive(m);
  const v = ok ? Number(m.value) : null;
  const ts = thresholdList(c, sig, levels);
  const first = ts.length ? ts[0].value : null,
    top = ts.length ? ts[ts.length - 1].value : null;
  // Skala wie bisher: Platz unter der ersten und über der obersten Schwelle.
  let lo, hi;
  if (sig === 'power') {
    lo = 0;
    hi = Math.max(150, (top ?? 250) * 1.3);
  } else if (sig === 'hr') {
    lo = 80;
    hi = Math.max(170, (top ?? 170) + 15);
  } else {
    lo = Math.min(16, (first ?? 20) - 4);
    hi = Math.max(26, (top ?? 26) + 3);
  }
  const extra = [v, first, top].filter(x => x !== null && Number.isFinite(x));
  lo = Math.min(lo, lowest(extra));
  hi = Math.max(hi, highest(extra));
  const pos = (/** @type {number} */ x) =>
    round2(Math.min(100, Math.max(0, ((x - lo) / Math.max(1e-9, hi - lo)) * 100)));
  const n = ts.length;
  const zones = ts.map((t, i) => {
    const x = pos(t.value);
    const end = i + 1 < n ? pos(ts[i + 1].value) : 100;
    return {
      level: t.level,
      x,
      w: round2(Math.max(0, end - x)),
      o: round2(0.3 + (0.45 * (i + 1)) / n),
      last: i === n - 1,
    };
  });
  const ticks = ts.map((t, i) => {
    const x = pos(t.value);
    return {
      x,
      text: `${shortLevel(t.label)} ${num(t.value, d)}`,
      row: i % 2,
      edge: x < 8 ? 'start' : x > 92 ? 'end' : '',
    };
  });
  let stage = '';
  if (v !== null && n) {
    const reached = ts.filter(t => v >= t.value);
    stage = reached.length ? `über ${reached[reached.length - 1].label}` : `unter ${ts[0].label}`;
  }
  const valueText = v !== null ? `${num(v, d)} ${spec.unit}` : '—';
  return {
    sig,
    label: meta.label,
    unit: spec.unit,
    ok,
    valueText,
    stage,
    mark: v !== null ? pos(v) : null,
    zones,
    ticks,
    /** Aufbau der Spur (Zonen und Marken): ändert er sich, wird sie neu gebaut. */
    key: JSON.stringify([zones, ticks]),
    aria: `${meta.label}: ${v !== null ? `${valueText}${stage ? `, ${stage}` : ''}` : 'kein gültiger Wert'}`,
  };
}

/**
 * Zuletzt gesendet und – falls danach etwas schiefging – der fehlgeschlagene Versuch, getrennt.
 * @param {any} c snapshot.control
 * @returns {{sent: string, failed: string}}
 */
export function lastCommandView(c) {
  const sent = c?.lastCommandTime
    ? `${clockTime(Date.parse(c.lastCommandTime), {seconds: true})} · gesendet, unbestätigt`
    : 'Noch nichts gesendet';
  const a = c?.lastAttempt;
  const failed =
    a && !a.ok
      ? `${a.label ?? '—'} um ${clockTime(Date.parse(a.at), {seconds: true})} fehlgeschlagen: ${a.error ?? 'unbekannt'}`
      : '';
  return {sent, failed};
}

/**
 * Wie Aufwärmen und Raumtemperatur die Regel gerade verändern, in einem Satz.
 * @param {any} c snapshot.control
 */
export function adaptText(c) {
  const a = c?.adaptation,
    st = c?.settings ?? {};
  if (!a) return '—';
  const parts = [];
  if (Number.isFinite(st.hrWarmupMinutes) && st.hrWarmupMinutes > 0)
    parts.push(
      a.hrCounts
        ? `Puls zählt (${Math.floor((a.activeSeconds ?? 0) / 60)} min gefahren)`
        : `Puls zählt ab Minute ${st.hrWarmupMinutes} – noch ${Math.ceil((a.warmupLeftSeconds ?? 0) / 60)} min`,
    );
  if (a.roomDelta !== null && a.roomDelta !== undefined && Number.isFinite(st.tempRef)) {
    const shifts = [
      a.wattShift ? `${a.wattShift > 0 ? '+' : '−'}${Math.abs(a.wattShift)} W` : null,
      a.hrShift ? `${a.hrShift > 0 ? '+' : '−'}${Math.abs(a.hrShift)} bpm` : null,
    ].filter(Boolean);
    const room =
      a.roomDelta === 0
        ? `Raum wie Bezug (${num(st.tempRef, 1)} °C)`
        : `Raum ${num(Math.abs(a.roomDelta), 1)} °C ${a.roomDelta < 0 ? 'kälter' : 'wärmer'} als ${num(st.tempRef, 1)} °C`;
    parts.push(shifts.length ? `${room}: Schwellen ${shifts.join(' / ')}` : room);
  }
  return parts.length ? parts.join(' · ') : 'aus';
}

/**
 * Regelkette (C7): Empfehlung → Hysterese → stabilisierte Sollstufe → letzter Funkbefehl, Regelquelle und
 * Fakten. Bei veraltetem Strom oder ohne Steuerung überall „—“.
 * @param {any} c snapshot.control
 * @param {boolean} stale
 */
export function chainView(c, stale) {
  const fresh = Boolean(c) && !stale;
  const val = (/** @type {unknown} */ x) =>
    fresh && x !== null && x !== undefined && x !== '' ? String(x) : '—';
  const last = fresh ? lastCommandView(c) : {sent: '', failed: ''};
  const smart = fresh && c.algorithm === 'smart' && c.mode !== 'Manuell';
  return {
    steps: [
      {k: 'requested', label: 'Empfehlung der Regel', value: val(c?.requestedLevel)},
      {k: 'hysteresis', label: 'Nach Hysterese', value: val(c?.hysteresisTarget)},
      {k: 'target', label: 'Stabilisierte Sollstufe', value: val(c?.simulatedLevel)},
      {k: 'last', label: 'Letzter Funkbefehl', value: val(c?.lastCommand)},
    ],
    sent: last.sent,
    failed: last.failed,
    source: fresh && c.ruleSource ? `Regelquelle: ${c.ruleSource}` : '',
    /** Smart Auto regelt: die Kette zeigt Smart Auto, die Schwellen gelten für „Klassisch“ im Schatten. */
    smart: smart
      ? `Smart Auto regelt${c.shadowLevel ? ` · Klassisch im Schatten: ${c.shadowLevel}` : ''}`
      : '',
    /** @type {[string, string][]} */
    facts: [
      ['Regelgrund', fresh ? (c.reason ?? '—') : '—'],
      ['Anpassung', fresh ? adaptText(c) : '—'],
      ['Zustand', fresh ? (c.phase ?? '—') : '—'],
      ['Simulation', fresh ? (c.dryRunStatus ?? '—') : '—'],
    ],
  };
}

// ---------- Regelparameter ----------

export const TIMING_KEYS = ['riseSeconds', 'fallSeconds', 'minSeconds', 'gapSeconds', 'resendSeconds'];

/**
 * @typedef {object} ParamField
 * @property {string} key
 * @property {string} label sichtbare Beschriftung („Stufe II ab“, „Hysterese“, „Hochregeln nach“)
 * @property {string} aria Name für Bildschirmleser („Regelwatt: Stufe II ab“)
 * @property {SettingSpec} spec
 */
/**
 * @typedef {object} ParamLayout
 * @property {string} key ändert sich mit Stufen oder Eingängen
 * @property {string[]} levels
 * @property {SignalKey[]} signals
 * @property {Record<string, SettingSpec>} specs
 * @property {string[][]} chains
 * @property {string[]} columns Spaltenköpfe der Schwellen-Tabelle (ohne „Eingang“)
 * @property {{key: SignalKey, label: string, unit: string, fields: ParamField[]}[]} rows
 * @property {ParamField[]} adapt
 * @property {ParamField[]} timing
 * @property {string[]} keys alle Felder in Anzeigereihenfolge
 */

/**
 * Aufbau des Formulars aus Stufen und Eingängen (Grenzen und Labels aus shared/settings.js). Die Power-Taste
 * hat keine Regelparameter und gehört deshalb nicht zum Schlüssel.
 * @param {any} c snapshot.control
 * @returns {ParamLayout}
 */
export function paramLayout(c) {
  const levels = levelsOf(c);
  const signals = signalsOf(c);
  const {specs, chains} = buildSettings(levels, signals);
  const upper = levels.slice(1);
  /** @param {string} key @param {string} label @param {string} [aria] @returns {ParamField} */
  const field = (key, label, aria = label) => ({key, label, aria, spec: specs[key]});
  const rows = upper.length
    ? signals.map(k => {
        const sig = SIGNALS[k];
        const name = signalLabel(k);
        return {
          key: k,
          label: name,
          unit: sig.unit,
          fields: [
            ...thresholdKeys(sig, levels.length).map((t, i) =>
              field(t, `${upper[i]} ab`, `${name}: ${upper[i]} ab`),
            ),
            field(sig.hysteresis.key, 'Hysterese', `${name}: Hysterese`),
          ],
        };
      })
    : [];
  const adapt = adaptKeys(signals, levels.length).map(k => field(k, specs[k].label));
  const timing = TIMING_KEYS.filter(k => specs[k]).map(k => field(k, specs[k].label));
  return {
    key: JSON.stringify([levels, signals]),
    levels,
    signals,
    specs,
    chains,
    columns: upper.length ? [...upper.map(l => `${l} ab`), 'Hysterese'] : [],
    rows,
    adapt,
    timing,
    keys: [
      ...rows.flatMap(r => r.fields.map(f => f.key)),
      ...adapt.map(f => f.key),
      ...timing.map(f => f.key),
    ],
  };
}

/** Nachkommastellen eines Feldes (0,5er-Schritte: eine). @param {SettingSpec} spec */
export const decimalsOf = spec => (spec.step < 1 ? 1 : 0);
/**
 * Eingabe als Zahl (Komma erlaubt); leer oder kaputt: NaN.
 * @param {unknown} raw
 */
export function parseValue(raw) {
  const s = String(raw ?? '')
    .trim()
    .replace(',', '.');
  if (s === '') return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}
/** „30–450 W, Schritt 5“ @param {SettingSpec} spec */
export function rangeText(spec) {
  const d = decimalsOf(spec);
  return `${num(spec.min, d)}–${num(spec.max, d)} ${spec.unit}, Schritt ${num(spec.step, d)}`;
}
/**
 * Prüfung im Browser wie beim Server: Zahl, Bereich, Raster der Schrittweite.
 * @param {unknown} raw
 * @param {SettingSpec} spec
 * @returns {string | null}
 */
export function fieldError(raw, spec) {
  const v = parseValue(raw),
    d = decimalsOf(spec);
  if (!Number.isFinite(v)) return 'Zahl eingeben';
  if (v < spec.min || v > spec.max) return `${num(spec.min, d)}–${num(spec.max, d)} ${spec.unit}`;
  if (Math.abs(Math.round((v - spec.min) / spec.step) * spec.step + spec.min - v) > 1e-4)
    return `Schritt ${num(spec.step, d)}`;
  return null;
}
/** Eingabe entspricht dem gespeicherten Wert. @param {unknown} raw @param {unknown} saved */
export const sameValue = (raw, saved) =>
  typeof saved === 'number' && Number.isFinite(saved) && Math.abs(parseValue(raw) - saved) < 1e-9;
/** Wert für ein Zahlenfeld (Punkt als Dezimalzeichen). @param {unknown} v */
export const inputValue = v => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
/** Wert zum Lesen („22,5“). @param {unknown} raw @param {SettingSpec} spec */
export function displayValue(raw, spec) {
  const v = parseValue(raw);
  return Number.isFinite(v) ? num(v, decimalsOf(spec)) : '—';
}

/**
 * Eingabe merken; entspricht sie dem gespeicherten Wert, ist es keine Änderung (mehr).
 * @param {Record<string, string>} edits
 * @param {string} key
 * @param {string} raw
 * @param {unknown} saved
 * @returns {Record<string, string>}
 */
export function applyEdit(edits, key, raw, saved) {
  const next = {...edits};
  if (sameValue(raw, saved)) delete next[key];
  else next[key] = String(raw);
  return next;
}
/**
 * Änderungen, die inzwischen dem gespeicherten Wert entsprechen (anderer Browser, Import), fallen weg.
 * @param {Record<string, string>} edits
 * @param {Record<string, any>} saved
 */
export function pruneEdits(edits, saved) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, raw] of Object.entries(edits)) if (!sameValue(raw, saved[k])) out[k] = raw;
  return out;
}

/** @param {number} n */
const changesText = n => `${n} ${n === 1 ? 'Änderung' : 'Änderungen'}`;

/**
 * Zustand des Formulars: geänderte Felder, Fehler je Feld, Kettenfehler (Schwellen müssen steigen),
 * ob „Übernehmen“ und „Verwerfen“ gehen und warum nicht.
 * @param {Record<string, string>} edits
 * @param {Record<string, any>} saved
 * @param {ParamLayout} layout
 * @param {{busy?: boolean, lock?: string | null}} [opts]
 */
export function formStatus(edits, saved, layout, {busy = false, lock = null} = {}) {
  const dirty = layout.keys.filter(k => k in edits && !sameValue(edits[k], saved[k]));
  /** @type {Record<string, string>} */
  const errors = {};
  for (const k of dirty) {
    const e = fieldError(edits[k], layout.specs[k]);
    if (e) errors[k] = e;
  }
  /** @type {{error: string, keys: string[]} | null} */
  let chain = null;
  if (dirty.length && !Object.keys(errors).length) {
    const changes = Object.fromEntries(dirty.map(k => [k, parseValue(edits[k])]));
    const plan = orderSettingWrites(changes, saved, layout.chains, layout.levels);
    if (plan.error) {
      const keys = plan.pair ?? [];
      const row = layout.rows.find(r => r.fields.some(f => keys.includes(f.key)));
      chain = {error: row ? `${row.label}: ${plan.error}` : plan.error, keys};
    }
  }
  const invalid = Object.keys(errors).length > 0 || chain !== null;
  const canSave = dirty.length > 0 && !invalid && !busy && !lock;
  const reason = lock
    ? lock
    : busy
      ? 'Speichert …'
      : !dirty.length
        ? 'Keine Änderungen'
        : chain
          ? chain.error
          : invalid
            ? 'Markierte Felder prüfen'
            : '';
  return {
    dirty,
    errors,
    chain,
    canSave,
    canDiscard: dirty.length > 0 && !busy,
    reason,
    summary: dirty.length ? `${changesText(dirty.length)} nicht übernommen` : '',
  };
}

/**
 * Speicherplan: Prüfung, dann Reihenfolge aus orderSettingWrites (Schwellen bleiben in jedem Schritt
 * aufsteigend).
 * @param {Record<string, string>} edits
 * @param {Record<string, any>} saved
 * @param {ParamLayout} layout
 * @returns {{ok: true, order: string[], changes: Record<string, number>, raws: Record<string, string>, names: Record<string, string>, labels: Record<string, string>} | {ok: false, error: string, keys: string[]}}
 *   names: Feldname („Regelwatt Stufe II“), labels: mit Wert („Regelwatt Stufe II 185 W“)
 */
export function planSave(edits, saved, layout) {
  const s = formStatus(edits, saved, layout);
  if (!s.dirty.length) return {ok: false, error: 'Keine Änderungen', keys: []};
  const bad = s.dirty.find(k => s.errors[k]);
  if (bad) return {ok: false, error: `${layout.specs[bad].label}: ${s.errors[bad]}`, keys: [bad]};
  if (s.chain) return {ok: false, error: s.chain.error, keys: s.chain.keys};
  /** @type {Record<string, number>} */
  const changes = {};
  /** @type {Record<string, string>} */
  const raws = {};
  /** @type {Record<string, string>} */
  const names = {};
  /** @type {Record<string, string>} */
  const labels = {};
  for (const k of s.dirty) {
    const spec = layout.specs[k];
    changes[k] = parseValue(edits[k]);
    raws[k] = edits[k];
    names[k] = spec.label;
    labels[k] = `${spec.label} ${num(changes[k], decimalsOf(spec))} ${spec.unit}`;
  }
  const plan = orderSettingWrites(changes, saved, layout.chains, layout.levels);
  return {ok: true, order: plan.order ?? s.dirty, changes, raws, names, labels};
}

/**
 * Meldung nach dem Speichern: alles, Teilerfolg oder nichts.
 * @param {string[]} done gespeicherte Schlüssel
 * @param {string | null} failed Schlüssel, bei dem es scheiterte
 * @param {string} error
 * @param {{names: Record<string, string>, labels: Record<string, string>}} plan aus planSave
 * @returns {{text: string, tone: 'ok' | 'crit', list: string}}
 */
export function saveMessage(done, failed, error, {names, labels}) {
  const list = done.map(k => labels[k] ?? k).join(', ');
  if (!failed) return {text: `Gespeichert: ${list}`, tone: 'ok', list};
  const fail = `Fehler bei ${names[failed] ?? failed}: ${error}`;
  return {text: done.length ? `Gespeichert: ${list}. ${fail}` : fail, tone: 'crit', list};
}

/**
 * Neuaufbau nach geänderten Stufen oder Eingängen: noch gültige Eingaben für Felder, die es weiter gibt,
 * bleiben; die übrigen werden gemeldet. Eingaben gleich dem gespeicherten Wert fallen still weg.
 * @param {Record<string, string>} edits
 * @param {ParamLayout | null} before
 * @param {ParamLayout} after
 * @param {Record<string, any>} saved
 */
export function carryEdits(edits, before, after, saved) {
  /** @type {Record<string, string>} */
  const kept = {};
  /** @type {{key: string, label: string, why: string}[]} */
  const dropped = [];
  for (const [k, raw] of Object.entries(edits)) {
    const spec = after.specs[k];
    const label = (before?.specs[k] ?? spec)?.label ?? k;
    if (!spec) dropped.push({key: k, label, why: 'entfällt'});
    else if (fieldError(raw, spec)) dropped.push({key: k, label, why: 'ungültig'});
    else if (!sameValue(raw, saved[k])) kept[k] = raw;
  }
  return {edits: kept, kept: Object.keys(kept), dropped};
}
/**
 * @param {{kept: string[], dropped: {label: string, why: string}[]}} r Ergebnis von carryEdits
 * @param {string} [why] Anlass
 * @returns {{text: string, tone: '' | 'warn'} | null}
 */
export function carryMessage(r, why = 'Stufen oder Eingänge geändert') {
  if (!r.kept.length && !r.dropped.length) return null;
  const kept = r.kept.length ? `${changesText(r.kept.length)} behalten` : '';
  if (!r.dropped.length) return {text: `${why} – ${kept}`, tone: ''};
  const lost = `verworfen: ${r.dropped.map(d => `${d.label} (${d.why})`).join(', ')}`;
  return {text: `${why} – ${[kept, lost].filter(Boolean).join(', ')}`, tone: 'warn'};
}

/** So lange gilt ein gerade gespeicherter Wert, bis der Server-Stand ihn bringt. */
export const PENDING_MS = 15_000;
/**
 * Gespeicherte Werte: Server-Stand, überlagert von gerade gespeicherten (der nächste volle Stand kommt erst
 * in 2–15 s – ohne Überlagerung spränge das Feld kurz auf den alten Wert zurück).
 * @param {Record<string, any> | null | undefined} settings snapshot.control.settings
 * @param {Record<string, {value: number, at: number}>} pending
 * @param {number} now
 */
export function savedValues(settings, pending, now) {
  /** @type {Record<string, any>} */
  const values = {...(settings ?? {})};
  /** @type {Record<string, {value: number, at: number}>} */
  const left = {};
  for (const [k, p] of Object.entries(pending)) {
    if (values[k] === p.value || now - p.at > PENDING_MS) continue;
    values[k] = p.value;
    left[k] = p;
  }
  return {values, pending: left};
}

/**
 * −/+ am Fernseher: einen Schritt auf dem Raster, in den Grenzen. Leeres oder kaputtes Feld beginnt beim
 * gespeicherten Wert (sonst beim Standard).
 * @param {unknown} raw
 * @param {1 | -1} dir
 * @param {SettingSpec} spec
 * @param {unknown} [fallback]
 * @returns {string}
 */
export function stepValue(raw, dir, spec, fallback) {
  let v = parseValue(raw);
  if (!Number.isFinite(v))
    v = typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : spec.def;
  const pos = (v - spec.min) / spec.step;
  const k = dir > 0 ? Math.floor(pos + 1e-9) + 1 : Math.ceil(pos - 1e-9) - 1;
  const next = Math.min(spec.max, Math.max(spec.min, spec.min + k * spec.step));
  return String(Number(next.toFixed(decimalsOf(spec) + 2)));
}
/** −/+ hat nichts mehr zu tun. @param {unknown} raw @param {1 | -1} dir @param {SettingSpec} spec */
export function atLimit(raw, dir, spec) {
  const v = parseValue(raw);
  return Number.isFinite(v) && (dir < 0 ? v <= spec.min : v >= spec.max);
}

// ---------- Steuerprotokoll ----------

/** Aktionen des Servers (src/control.js record) in Worten. Texte ohne Eintrag zeigt die Liste wie geliefert. */
export const ACTION_LABELS = {
  toggle_power: 'Power-Taste gesendet',
  fan_off: 'Lüfter aus (von Hand)',
  auto_start: 'Automatik freigegeben',
  auto_stop: 'Automatik gestoppt',
  simulation_start: 'Simulation gestartet',
  auto_start_off: 'Smart Auto freigegeben (Lüfter aus)',
  algorithm_smart: 'Smart Auto gewählt',
  algorithm_classic: 'Klassisch gewählt',
  fan_power_on: 'Lüfter eingeschaltet (Klick)',
  fan_power_off: 'Lüfter ausgeschaltet (Klick)',
  fan_state_on: 'Angabe: Lüfter ist an',
  fan_state_off: 'Angabe: Lüfter ist aus',
  auto_power_on: 'Automatik: Lüfter ein',
  auto_power_off: 'Automatik: Lüfter aus',
  boost_start: 'Boost',
  boost_stop: 'Boost abgebrochen',
  boost_end: 'Boost vorbei',
  cooling_now: 'Kühlung angefordert',
  comfort_cold: 'Komfort: zu kalt',
  comfort_ok: 'Komfort: passt',
  comfort_warm: 'Komfort: zu warm',
};
export const ACTIVITY_EMPTY = 'Noch keine Steueraktionen seit dem Serverstart.';
export const ACTIVITY_LIMIT = 30;

/**
 * @param {unknown} action
 * @param {string[] | null} [levels]
 * @param {Record<string, SettingSpec> | null} [specs]
 */
export function actionLabel(action, levels = null, specs = null) {
  const a = String(action ?? '');
  const m = /^manual_(\d+)$/.exec(a);
  if (m) return `${levelName(Number(m[1]), levels)} gesendet`;
  if (a.startsWith('Einstellung ')) {
    const key = a.slice('Einstellung '.length);
    return `Parameter ${specs?.[key]?.label ?? SETTINGS[key]?.label ?? key}`;
  }
  return Object.hasOwn(ACTION_LABELS, a) ? ACTION_LABELS[/** @type {keyof typeof ACTION_LABELS} */ (a)] : a;
}

/**
 * Steuerprotokoll (neueste zuerst): Zeit, Aktion in Worten, Status; rot, wenn der Status mit „Fehler“ beginnt.
 * @param {any[]} items aus GET /api/activity
 * @param {{levels?: string[] | null, specs?: Record<string, SettingSpec> | null, limit?: number}} [opts]
 * @returns {{time: string, label: string, status: string, tone: '' | 'crit'}[]}
 */
export function activityRows(items, {levels = null, specs = null, limit = ACTIVITY_LIMIT} = {}) {
  return (Array.isArray(items) ? items : []).slice(0, limit).map(i => {
    const status = String(i?.status ?? '');
    return {
      time: clockTime(Date.parse(i?.at), {seconds: true}),
      label: actionLabel(i?.action, levels, specs),
      status,
      tone: /^Fehler/.test(status) ? 'crit' : '',
    };
  });
}
