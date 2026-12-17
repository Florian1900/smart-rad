// @ts-check
// 4.0: Verlauf – reine Rechen- und Anzeige-Funktionen für die Liste (#/history) und eine Einheit
// (#/history/<id>). Ohne DOM, damit der Node-Test sie prüfen kann (tests/ui-history.test.js).
// Die Ansichten unter js/views/history.js und js/views/workout.js zeichnen nur, was hier berechnet wird.
import {
  ZONES,
  HR_ZONES,
  METRIC_STATUS,
  num,
  duration,
  minutesLabel,
  hoursLabel,
  clockTime,
  dayLabel,
  zoneOf,
  zoneRanges,
  hrZoneRanges,
  volumeBuckets,
  rideDuration,
  bestOf,
  effortLabel,
  CURVE_SECONDS,
  bestEfforts,
  lapRows,
  extent,
  fanSegments,
  fanStage,
  levelName,
} from './core.js';

const DAY = 86_400_000;
/** @param {unknown} v @returns {v is number} */
const fin = v => typeof v === 'number' && Number.isFinite(v);
/** Zahl oder „—“. @param {unknown} v @param {number} [d] */
const val = (v, d = 0) => (fin(v) ? num(v, d) : '—');
/** „n Einheit“ / „n Einheiten“. @param {number} n */
const units = n => `${n} ${n === 1 ? 'Einheit' : 'Einheiten'}`;

// ---------- Zeitraum, Filter ----------
/** Zeiträume der Liste in Tagen (365 = 12 Monate). */
export const PERIODS = /** @type {const} */ ([7, 30, 90, 365]);
export const PERIOD_LABELS = {7: '7 T', 30: '30 T', 90: '90 T', 365: '12 M'};
export const PERIOD_TITLES = {
  7: 'letzte 7 Tage',
  30: 'letzte 30 Tage',
  90: 'letzte 90 Tage',
  365: 'letzte 12 Monate',
};
export const DEFAULT_PERIOD = 30;

/**
 * Gespeicherten Zeitraum prüfen (prefs 'srad.period').
 * @param {unknown} saved
 * @returns {7 | 30 | 90 | 365}
 */
export function periodOf(saved) {
  const n = Number(saved);
  return /** @type {any} */ (PERIODS).includes(n) ? /** @type {7 | 30 | 90 | 365} */ (n) : DEFAULT_PERIOD;
}

/**
 * Einträge der Übersicht für die Liste: neueste zuerst, die laufende Einheit ergänzt (die Übersicht wird
 * seltener geladen als /api/workouts), gerade gelöschte Einheiten ausgeblendet.
 * @param {any[] | null | undefined} items /api/training/overview → items
 * @param {any} [active] laufende Einheit (st.active) oder null
 * @param {Set<number> | null} [gone] gelöschte IDs, bis die Übersicht neu geladen ist
 */
export function listItems(items, active = null, gone = null) {
  const out = (items ?? []).filter(w => w && !gone?.has(w.id));
  if (active && !out.some(w => w.id === active.id))
    out.push({...active, ended_at: null, analysis: null, stats: null, bestEfforts: [], hasNotes: false});
  return out.sort((a, b) => b.started_at - a.started_at);
}

/**
 * Einträge im Zeitraum, deren Titel die Suche enthält (ohne Groß/Klein).
 * @param {any[]} items
 * @param {{period: number, query?: string, now: number}} opts
 */
export function filterItems(items, {period, query = '', now}) {
  const from = now - period * DAY,
    q = query.trim().toLowerCase();
  return items.filter(
    w =>
      w.started_at >= from &&
      (!q ||
        String(w.title ?? '')
          .toLowerCase()
          .includes(q)),
  );
}

// ---------- Summen ----------
/**
 * Dauer als große Zahl mit leiser Einheit: 45 min → {value: '45', unit: 'min'}, 2 h 15 → {'2:15', 'h'}.
 * @param {number} ms
 */
export function timeParts(ms) {
  const text = hoursLabel(ms);
  const m = /^(.*) (min|h)$/.exec(text);
  return m ? {value: m[1], unit: m[2]} : {value: text, unit: ''};
}

/**
 * Summen im Zeitraum (B3): Einheiten, Zeit, Arbeit, Ø Leistung zeitgewichtet, TSS mit „aus X von Y“.
 * @param {any[]} list gefilterte Einheiten
 * @param {number} now
 */
export function periodTotals(list, now) {
  /** @param {(w: any) => unknown} f */
  const sum = f => list.reduce((a, w) => a + (fin(f(w)) ? /** @type {number} */ (f(w)) : 0), 0);
  const n = list.length;
  const durationMs = sum(w => rideDuration(w, now));
  const kj = sum(w => w.analysis?.workKj);
  const powerSec = sum(w => (fin(w.analysis?.avgPower) ? w.analysis.validPowerSeconds : 0));
  const avgPower = powerSec
    ? sum(w => (fin(w.analysis?.avgPower) ? w.analysis.avgPower * (w.analysis.validPowerSeconds ?? 0) : 0)) /
      powerSec
    : null;
  const withTss = list.filter(w => fin(w.analysis?.tss));
  const tss = withTss.length ? sum(w => w.analysis?.tss) : null;
  const t = timeParts(durationMs);
  return {
    count: n,
    durationMs,
    kj,
    avgPower,
    tss,
    tssCount: withTss.length,
    tiles: [
      {key: 'count', label: 'Einheiten', value: String(n), unit: '', note: ''},
      {key: 'time', label: 'Trainingszeit', value: t.value, unit: t.unit, note: ''},
      {key: 'kj', label: 'Arbeit', value: num(kj), unit: 'kJ', note: ''},
      {
        key: 'power',
        label: 'Ø Leistung',
        value: val(avgPower),
        unit: 'W',
        note: '',
        title: 'zeitgewichtet nach Sekunden mit Leistung',
      },
      {
        key: 'tss',
        label: 'TSS',
        value: tss === null ? '—' : num(tss),
        unit: '',
        note: n && withTss.length < n ? `aus ${withTss.length} von ${n}` : '',
      },
    ],
  };
}

// ---------- Trainingsvolumen ----------
export const VOLUME_METRICS = {
  hours: {
    label: 'Stunden',
    value: (/** @type {any} */ b) => b.durationMs / 3_600_000,
    format: (/** @type {number} */ v) => `${num(v, 1)} h`,
  },
  kj: {
    label: 'kJ',
    value: (/** @type {any} */ b) => b.kj,
    format: (/** @type {number} */ v) => `${num(v)} kJ`,
  },
  tss: {
    label: 'TSS',
    value: (/** @type {any} */ b) => b.tss,
    format: (/** @type {number} */ v) => `${num(v)} TSS`,
  },
};

/**
 * Anzahl Balken: Kalenderwochen bis 90 Tage (einer mehr, damit die angebrochene erste Woche drin ist),
 * sonst 12 Kalendermonate.
 * @param {number} period
 */
export function volumeShape(period) {
  return period > 90
    ? {unit: /** @type {const} */ ('month'), count: 12}
    : {unit: /** @type {const} */ ('week'), count: Math.min(14, Math.ceil(period / 7) + 1)};
}

/**
 * Balken für das Trainingsvolumen (B4).
 * @param {any[]} list gefilterte Einheiten
 * @param {{period: number, metric?: string, now: number}} opts
 */
export function volumeView(list, {period, metric = 'hours', now}) {
  const {unit, count} = volumeShape(period);
  const key = Object.hasOwn(VOLUME_METRICS, metric)
    ? /** @type {keyof typeof VOLUME_METRICS} */ (metric)
    : 'hours';
  const m = VOLUME_METRICS[key];
  const buckets = volumeBuckets(list, {unit, count, now});
  const missing = buckets.reduce((a, b) => a + b.tssMissing, 0);
  return {
    unit,
    metric: key,
    bars: buckets.map((b, i) => {
      const v = m.value(b) || 0;
      const when =
        unit === 'week'
          ? `Woche ab ${new Date(b.start).toLocaleDateString('de-DE', {day: 'numeric', month: 'short'})}`
          : new Date(b.start).toLocaleDateString('de-DE', {month: 'long', year: 'numeric'});
      return {
        start: b.start,
        label: b.label,
        value: v,
        text: m.format(v),
        title: `${when} · ${units(b.count)}`,
        // Der letzte Balken ist die laufende Woche bzw. der laufende Monat
        current: i === buckets.length - 1,
      };
    }),
    hint: [unit === 'week' ? 'je Woche' : 'je Monat', key === 'tss' && missing ? `${missing} ohne TSS` : null]
      .filter(Boolean)
      .join(' · '),
    title:
      key === 'tss' && missing
        ? `${units(missing)} ohne TSS (Altaufzeichnung, zu wenig Daten oder ohne FTP-Snapshot) nicht enthalten`
        : `${unit === 'week' ? 'Kalenderwochen' : 'Kalendermonate'} · ${PERIOD_TITLES[/** @type {7} */ (period)] ?? `letzte ${period} Tage`}`,
  };
}

// ---------- Zonen ----------
export const ZONE_EMPTY = 'Keine Zonendaten';
/** Erklärung zum Leerzustand (nur als title). */
export const ZONE_EMPTY_TITLE = 'Zonen brauchen gültige Leistung und einen FTP-Snapshot';

/**
 * Zeilen „Zeit in Zonen“ (Leistung Z1–Z7 oder Puls Z1–Z5).
 * @param {unknown} seconds Sekunden je Zone
 * @param {{zones: {n: number, name: string}[], ranges?: {min: number, max: number | null}[] | null, unit: string}} def
 */
function zoneTable(seconds, {zones, ranges = null, unit}) {
  const s = zones.map((_, i) => (Array.isArray(seconds) && fin(seconds[i]) ? Math.max(0, seconds[i]) : 0));
  const total = s.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const max = s.reduce((a, b) => Math.max(a, b), 0);
  return zones.map((z, i) => ({
    n: z.n,
    label: `Z${z.n} ${z.name}`,
    seconds: s[i],
    time: minutesLabel(s[i]),
    pct: `${Math.round((s[i] / total) * 100)} %`,
    w: max ? Math.round((s[i] / max) * 1000) / 10 : 0,
    range: ranges ? `${ranges[i].min}${ranges[i].max !== null ? `–${ranges[i].max}` : '+'} ${unit}` : '',
  }));
}

/**
 * Leistungszonen (B5 im Zeitraum, B13 je Einheit). null = keine Zonendaten.
 * @param {unknown} seconds
 * @param {number | null} [ftp] mit FTP stehen die Watt-Bereiche dabei
 */
export function zoneRows(seconds, ftp = null) {
  return zoneTable(seconds, {zones: ZONES, ranges: fin(ftp) && ftp > 0 ? zoneRanges(ftp) : null, unit: 'W'});
}

/**
 * Herzfrequenzzonen einer Einheit (B13).
 * @param {unknown} seconds
 * @param {number | null | undefined} hrMax
 * @returns {{empty: string, title: string, rows: null, meta: string} | {empty: '', title: '', rows: NonNullable<ReturnType<typeof zoneTable>>, meta: string}}
 */
export function hrZoneView(seconds, hrMax) {
  if (!fin(hrMax) || hrMax <= 0)
    return {
      empty: 'HFmax fehlt',
      title: 'Maximale Herzfrequenz unter Einstellungen → Athletenprofil eintragen',
      rows: null,
      meta: '',
    };
  const rows = zoneTable(seconds, {zones: HR_ZONES, ranges: hrZoneRanges(hrMax), unit: 'bpm'});
  if (!rows) return {empty: 'Keine Pulsdaten', title: '', rows: null, meta: `HFmax ${hrMax}`};
  return {empty: '', title: '', rows, meta: `HFmax ${hrMax}`};
}

/**
 * Zonenstreifen einer Zeile: Anteile in Prozent und ein Satz für Screenreader.
 * @param {unknown} seconds
 */
export function zoneStrip(seconds) {
  const s = Array.isArray(seconds) ? seconds.map(v => (fin(v) && v > 0 ? v : 0)) : [];
  const total = s.reduce((a, b) => a + b, 0);
  if (!total) return {parts: [], label: 'Keine Zonendaten'};
  const parts = s.map((v, i) => ({z: i + 1, w: Math.round((v / total) * 10000) / 100})).filter(p => p.w > 0);
  return {parts, label: parts.map(p => `Z${p.z} ${Math.round(p.w)} %`).join(', ')};
}

// ---------- Bestwerte, Leistungsprofil ----------
/**
 * Bestwert-Zeilen (B6, B8, B14).
 * @param {any[]} bests aus bestOf() oder bestEfforts()
 * @param {{empty?: string, weightKg?: number | null}} [opts]
 */
export function bestRows(bests, {empty = '—', weightKg = null} = {}) {
  return bests.map(b => {
    const has = fin(b.watts);
    const when = b.startedAt
      ? new Date(b.startedAt).toLocaleDateString('de-DE', {day: 'numeric', month: 'short'})
      : '';
    const meta =
      has && b.workoutId
        ? `${b.title} · ${when}`
        : has
          ? ''
          : b.reason === 'sparse-sampling'
            ? 'Altdaten'
            : empty;
    const label = effortLabel(b.seconds);
    const wkg = has && fin(weightKg) && weightKg > 0 ? `${num(b.watts / weightKg, 1)} W/kg` : '';
    return {
      key: `b${b.seconds}`,
      seconds: b.seconds,
      label,
      has,
      value: has ? num(b.watts) : '—',
      watts: has ? Number(b.watts) : 0,
      wkg,
      meta,
      workoutId: has && b.workoutId ? b.workoutId : null,
      startAt: has ? (b.startAt ?? null) : null,
      endAt: has ? (b.endAt ?? null) : null,
      aria: has
        ? `Bestwert ${label}: ${b.watts} Watt${meta ? `, ${meta}` : ''}`
        : `Bestwert ${label}: ${meta}`,
    };
  });
}

/**
 * Bestwerte im Zeitraum (B6) – je Dauer die beste Einheit.
 * @param {any[]} list
 */
/** @param {any[]} list @param {number | null} [weightKg] mit Gewicht steht W/kg dabei */
export const periodBests = (list, weightKg = null) =>
  bestRows(bestOf(list), {empty: 'keine Daten', weightKg});

/**
 * Leistungsprofil und Umfang aus der alten Übersicht (B8): FTP, W/kg, Gewicht; 7 und 30 Tage;
 * Bestwerte der letzten 90 Tage mit W/kg. Unabhängig von Zeitraum und Suche.
 * @param {any} athlete
 * @param {any[]} items alle Einheiten der Übersicht
 * @param {number} now
 */
export function profileView(athlete, items, now) {
  const ftp = fin(athlete?.ftp) ? athlete.ftp : null;
  const kg = fin(athlete?.weightKg) && athlete.weightKg > 0 ? athlete.weightKg : null;
  /** @param {number} d */
  const within = d => items.filter(w => w.started_at >= now - d * DAY);
  return {
    facts: [
      {key: 'ftp', label: 'FTP', value: val(ftp), unit: 'W'},
      {key: 'wkg', label: 'FTP pro kg', value: ftp && kg ? num(ftp / kg, 2) : '—', unit: 'W/kg'},
      {key: 'kg', label: 'Gewicht', value: val(kg, 1), unit: 'kg'},
    ],
    volume: [7, 30].map(d => {
      const l = within(d);
      const ms = l.reduce((a, w) => a + rideDuration(w, now), 0);
      const kj = l.reduce((a, w) => a + (fin(w.analysis?.workKj) ? w.analysis.workKj : 0), 0);
      const t = timeParts(ms);
      return {
        key: `v${d}`,
        label: `${d} Tage`,
        value: t.value,
        unit: t.unit,
        note: `${units(l.length)} · ${num(kj)} kJ`,
      };
    }),
  };
}

// ---------- Zeilen der Liste ----------
/**
 * Eine Einheit als Zeile (B7). Am Handy: Datum, Titel, Dauer, Ø W, Zonen; breit dazu NP, Puls, kJ, TSS.
 * @param {any} w Eintrag der Übersicht
 * @param {number} now
 */
export function workoutRow(w, now) {
  const a = w.analysis ?? {},
    s = w.stats ?? {};
  const running = w.ended_at === null || w.ended_at === undefined;
  const power = a.avgPower ?? s.avgPower,
    hr = a.avgHeartRate ?? s.avgHeartRate;
  const date = dayLabel(w.started_at, now);
  // Kurz wie die Summen oben: „35 min“, „1:10 h“
  const dur = hoursLabel(rideDuration(w, now));
  return {
    id: w.id,
    href: `#/history/${w.id}`,
    date,
    title: String(w.title ?? ''),
    flag: running ? 'läuft gerade' : w.hasNotes ? 'mit Notiz' : '',
    running,
    duration: dur,
    power: val(power),
    np: val(a.normalizedPower),
    hr: val(hr),
    kj: val(a.workKj),
    tss: val(a.tss),
    zones: zoneStrip(a.zoneSeconds),
    aria: [
      w.title,
      date,
      running ? 'läuft gerade' : w.hasNotes ? 'mit Notiz' : null,
      `Dauer ${dur}`,
      fin(power) ? `Ø ${num(power)} Watt` : null,
    ]
      .filter(Boolean)
      .join(', '),
  };
}

/** @param {string} query */
export const listEmpty = query => (query.trim() ? 'Keine Treffer' : 'Keine Einheiten');
export const LOADING_TEXT = 'Lädt …';

// ---------- Eine Einheit: Kopf ----------
/**
 * Nur das Datum: „Heute“, „Gestern“ oder „Mi., 10. Dez.“ (mit Jahr, wenn lange her).
 * @param {number} ts
 * @param {number} now
 */
export function dateOnly(ts, now) {
  const start = (/** @type {number} */ x) => {
    const c = new Date(x);
    c.setHours(0, 0, 0, 0);
    return c.getTime();
  };
  const diff = Math.round((start(now) - start(ts)) / DAY);
  if (diff === 0) return 'Heute';
  if (diff === 1) return 'Gestern';
  return new Date(ts).toLocaleDateString('de-DE', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(diff > 300 ? {year: 'numeric'} : {}),
  });
}

/**
 * Kopf einer Einheit (B9): Unterzeile, Ende, Messabstand, Lückengrenze und kleinster Zoom.
 * @param {any} w workout
 * @param {any[]} points
 * @param {number} now
 */
export function detailHead(w, points, now) {
  const running = w.ended_at === null || w.ended_at === undefined;
  const dense = w.sample_interval_ms === 1000;
  const lastAt = points.length ? points[points.length - 1].at : null;
  const end = w.ended_at ?? lastAt ?? w.started_at;
  return {
    title: String(w.title ?? ''),
    running,
    dense,
    end,
    gapMs: dense ? 3000 : 12000,
    minSpanMs: dense ? 20000 : 60000,
    sub: [
      dateOnly(w.started_at, now),
      `${clockTime(w.started_at)}–${running ? 'läuft' : clockTime(end)}`,
      w.stop_reason && w.stop_reason !== 'Manuell beendet' ? w.stop_reason : null,
      dense ? null : 'Altaufzeichnung',
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

/**
 * Hinweis für eine laufende Einheit: Stand der Daten, Aktualisieren per Knopf.
 * @param {number} at Zeitpunkt des Ladens
 */
export const runningHint = at => `Läuft · Stand ${clockTime(at, {seconds: true})}`;

/**
 * Fehler beim Laden (B9).
 * @param {{status?: number, message?: string}} e
 */
export function loadError(e) {
  return {
    title: e?.status === 404 ? 'Einheit nicht gefunden' : 'Einheit konnte nicht geladen werden',
    sub: e?.message ?? '',
  };
}

// ---------- Kennzahlen ----------
/**
 * Kennzahlen einer Einheit (B10). primary = große Zeile oben.
 * @param {any} w workout
 * @param {any} a analysis.stats
 * @param {number} end Ende in ms
 */
export function metricTiles(w, a, end) {
  a = a ?? {};
  const status = /** @type {Record<string, string>} */ (METRIC_STATUS)[a.trainingMetricsStatus];
  const shaky = status && a.trainingMetricsStatus !== 'available' ? `NP/IF/TSS: ${status}` : '';
  const partial = fin(a.tss) && fin(a.coveragePercent) && a.coveragePercent < 100;
  const maxHr = w.stats?.maxHeartRate;
  return [
    {
      key: 'dur',
      label: 'Dauer',
      value: duration(end - w.started_at, {hours: true}),
      unit: '',
      note: '',
      primary: true,
    },
    {key: 'power', label: 'Ø Leistung', value: val(a.avgPower), unit: 'W', note: '', primary: true},
    {
      key: 'np',
      label: 'NP',
      value: val(a.normalizedPower),
      unit: 'W',
      note: fin(a.normalizedPower) && !a.normalizedPowerReliable ? 'eingeschränkt' : '',
      title: ['Normalisierte Leistung', shaky].filter(Boolean).join(' · '),
      primary: true,
    },
    {
      key: 'tss',
      label: 'TSS',
      value: val(a.tss),
      unit: '',
      note: fin(a.intensityFactor) ? `IF ${num(a.intensityFactor, 2)}` : '',
      title: [
        'Trainingsbelastung · IF = NP / FTP',
        partial ? 'Teilabschätzung (nicht durchgehend Leistung)' : null,
        a.ftp ? null : 'ohne FTP-Snapshot leer',
        shaky,
      ]
        .filter(Boolean)
        .join(' · '),
      primary: true,
    },
    {
      key: 'hr',
      label: 'Ø Puls',
      value: val(a.avgHeartRate),
      unit: 'bpm',
      note: fin(maxHr) ? `max ${num(maxHr)}` : '',
      primary: true,
    },
    {key: 'kj', label: 'Arbeit', value: val(a.workKj), unit: 'kJ', note: '', primary: true},
    {key: 'max', label: 'Max', value: val(a.maxPower), unit: 'W', note: '', primary: false},
    {key: 'cad', label: 'Ø Kadenz', value: val(a.avgCadence), unit: 'rpm', note: '', primary: false},
    {
      key: 'wkg',
      label: 'Ø W/kg',
      value: val(a.avgWkg, 2),
      unit: '',
      note: '',
      title: fin(a.weightKg) && a.weightKg > 0 ? `bei ${num(a.weightKg, 1)} kg` : '',
      primary: false,
    },
    {
      key: 'ftp',
      label: 'FTP',
      value: val(a.ftp),
      unit: 'W',
      note: '',
      title: 'FTP-Snapshot beim Start',
      primary: false,
    },
    {
      key: 'dist',
      label: 'Distanz',
      value: val(a.distanceKm, 1),
      unit: 'km',
      note: '',
      title: 'virtuell, aus Trainer-Speed',
      primary: false,
    },
    {
      key: 'cov',
      label: 'Abdeckung',
      value: val(a.coveragePercent),
      unit: '%',
      note: '',
      title: `Datenabdeckung · ${minutesLabel(a.validPowerSeconds ?? 0)} mit Leistung`,
      primary: false,
    },
  ];
}

// ---------- Runden ----------
/**
 * Runden und Intervalle (B12). Erst ab zwei Runden eine Tabelle.
 * @param {any[]} laps analysis.laps
 * @param {number} end Ende der Einheit (für die laufende letzte Runde)
 */
export function lapView(laps, end) {
  const rows = lapRows(laps ?? []);
  if (rows.length <= 1) return {rows: [], meta: '', empty: 'Keine Runden', footnote: ''};
  const maxLap = rows.reduce((m, r) => Math.max(m, fin(r.metrics?.avgPower) ? r.metrics.avgPower : 0), 0);
  const out = rows.map(r => {
    const m = r.metrics ?? {};
    const d = r.delta === null ? null : Math.round(r.delta);
    const shaky = fin(m.normalizedPower) && !m.normalizedPowerReliable;
    return {
      number: r.number,
      key: `lap${r.number}`,
      label: r.label ?? `Runde ${r.number}`,
      from: r.started_at,
      to: r.ended_at ?? end,
      duration: duration(r.durationMs),
      power: val(m.avgPower),
      bar: maxLap && fin(m.avgPower) ? Math.round((m.avgPower / maxLap) * 1000) / 10 : 0,
      // Zone des Rundenmittels (Farbe des Balkens), aus % FTP
      zone: fin(m.avgPctFtp) ? zoneOf(m.avgPctFtp, 100) : null,
      delta: d === null ? '—' : `${d > 0 ? '+' : d < 0 ? '−' : '±'}${num(Math.abs(d))}`,
      np: fin(m.normalizedPower) ? `${num(m.normalizedPower)}${shaky ? ' *' : ''}` : '—',
      pctFtp: val(m.avgPctFtp),
      hr: val(m.avgHeartRate),
      cad: val(m.avgCadence),
      kj: val(m.workKj),
      aria: [
        r.label ?? `Runde ${r.number}`,
        duration(r.durationMs),
        fin(m.avgPower) ? `Ø ${num(m.avgPower)} Watt` : null,
        d === null ? null : `${d >= 0 ? 'plus' : 'minus'} ${Math.abs(d)} Watt zum Mittel`,
        'im Verlauf zeigen',
      ]
        .filter(Boolean)
        .join(', '),
    };
  });
  return {
    rows: out,
    meta: `${out.length} Runden`,
    empty: '',
    footnote: rows.some(r => fin(r.metrics?.normalizedPower) && !r.metrics.normalizedPowerReliable)
      ? '* NP unter 10 min oder mit Lücken: eingeschränkt'
      : '',
  };
}

// ---------- Kühlung und Raumklima ----------
/**
 * Kühlung und Raumklima einer Einheit (B15): Temperaturverlauf, Feuchte, Stufenwechsel, je Stufe Zeit, Ø W, Ø bpm.
 * @param {any[]} points
 * @param {number} gapMs
 * @param {string[] | null} labels aktuelle Stufenbeschriftungen
 * @returns {{label: string, value: string, note: string}[]}
 */
export function climateRows(points, gapMs, labels = null) {
  const temps = points.map(p => p.temperature).filter(fin),
    hums = points.map(p => p.humidity).filter(fin);
  const ext = extent(temps),
    first = temps[0],
    last = temps[temps.length - 1];
  const segs = fanSegments(points, gapMs, labels);
  /** @type {Map<number, number>} */
  const perStage = new Map();
  for (const s of segs) perStage.set(s.value, (perStage.get(s.value) ?? 0) + (s.to - s.from));
  /** @type {Map<number, {p: number, pn: number, h: number, hn: number}>} */
  const acc = new Map();
  for (const p of points) {
    const st = fanStage(p.fanLevel, labels);
    if (st === null) continue;
    const x = acc.get(st) ?? {p: 0, pn: 0, h: 0, hn: 0};
    if (fin(p.power)) {
      x.p += p.power;
      x.pn++;
    }
    if (fin(p.heartRate)) {
      x.h += p.heartRate;
      x.hn++;
    }
    acc.set(st, x);
  }
  let changes = 0;
  for (let i = 1; i < segs.length; i++) if (segs[i].value !== segs[i - 1].value) changes++;
  const delta = fin(first) && fin(last) ? last - first : null;
  return [
    {
      label: 'Raumtemperatur Start → Ende',
      value: fin(first) ? `${num(first, 1)} → ${num(last, 1)} °C` : '—',
      note: delta === null ? '' : `${delta >= 0 ? '+' : '−'}${num(Math.abs(delta), 1)} °C`,
    },
    {label: 'Höchste Raumtemperatur', value: ext ? `${num(ext[1], 1)} °C` : '—', note: ''},
    {
      label: 'Ø Luftfeuchte',
      value: hums.length ? `${num(hums.reduce((x, y) => x + y, 0) / hums.length)} %` : '—',
      note: '',
    },
    {
      label: 'Stufenwechsel',
      value: segs.length ? String(changes) : 'keine Lüfterdaten',
      note: '',
    },
    ...[...perStage.keys()]
      .sort((a, b) => a - b)
      .map(s => {
        const x = acc.get(s);
        return {
          label: levelName(s, labels),
          value: minutesLabel((perStage.get(s) ?? 0) / 1000),
          note: [x?.pn ? `Ø ${num(x.p / x.pn)} W` : null, x?.hn ? `Ø ${num(x.h / x.hn)} bpm` : null]
            .filter(Boolean)
            .join(' · '),
        };
      }),
  ];
}

// ---------- Lüfter: Auswertung und Wiedergabe ----------
export const REPLAY_NAMES = {klassisch: 'Klassisch', smart: 'Smart Auto'};

/**
 * Name einer Stufe aus der Wiedergabe (0 = Aus).
 * @param {number} v
 * @param {string[] | null} labels
 */
export const replayLevelName = (v, labels) => (v === 0 ? 'Aus' : levelName(v, labels));

/**
 * Stufenfolge der Wiedergabe [{at, level}] → Abschnitte [{from, to, value}] (0 = Aus, null = unbekannt
 * bleibt leer). Gleiche Stufen hintereinander werden zusammengefasst.
 * @param {{at: number, level: number | null}[] | null | undefined} series
 */
export function replaySegments(series) {
  /** @type {{from: number, to: number, value: number}[]} */
  const out = [];
  const s = series ?? [];
  for (let i = 0; i < s.length - 1; i++) {
    const a = s[i],
      b = s[i + 1];
    if (!fin(a.level) || !fin(a.at) || !fin(b.at) || b.at <= a.at) continue;
    const last = out[out.length - 1];
    if (last && last.value === a.level && last.to === a.at) last.to = b.at;
    else out.push({from: a.at, to: b.at, value: a.level});
  }
  return out;
}

/**
 * Spuren der Lüfter-Wiedergabe für den Verlauf (B16): je Algorithmus eine Spur, gleiche Zeitachse.
 * @param {any} r Antwort von /api/workouts/<id>/fan
 */
export function replayLanes(r) {
  return Object.entries(r?.replay ?? {})
    .map(([key, m]) => ({
      key,
      name: /** @type {Record<string, string>} */ (REPLAY_NAMES)[key] ?? key,
      label: `${/** @type {Record<string, string>} */ (REPLAY_NAMES)[key] ?? key} (Wiedergabe)`,
      segments: replaySegments(m?.series),
    }))
    .filter(l => l.segments.length);
}

/**
 * Abschnitt zur Zeit t (oder null).
 * @param {{from: number, to: number, value: number}[]} segments
 * @param {number} t
 */
export function segmentAt(segments, t) {
  let lo = 0,
    hi = segments.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1,
      s = segments[m];
    if (t < s.from) hi = m - 1;
    else if (t > s.to) lo = m + 1;
    else return s;
  }
  return null;
}

/**
 * Ereignisse der Lüfter-Auswertung als Zeilen.
 * @param {any[] | null | undefined} events
 */
export const fanEvents = events =>
  (events ?? []).map(e => ({
    time: clockTime(typeof e.at === 'number' ? e.at : Date.parse(e.at), {seconds: true}),
    text: String(e.detail ?? e.kind ?? ''),
  }));

// ---------- Wiedergabe-Cursor ----------
/**
 * Werte am Cursor (B11): Zeit, Uhrzeit, Leistung, Zone, Puls, Kadenz, Raum, Lüfter und Wiedergabe-Stufen.
 * @param {{t: number | null, start: number, point: any, gapMs: number, ftp: number | null,
 *   labels: string[] | null, lanes?: {key: string, name: string, segments: {from: number, to: number, value: number}[]}[]}} o
 * @returns {{key: string, label: string, value: string, unit: string, color: string, z: number | null}[]}
 */
export function cursorValues({t, start, point, gapMs, ftp, labels, lanes = []}) {
  const has = fin(t);
  const near = has && point && Math.abs(point.at - /** @type {number} */ (t)) <= gapMs;
  /** @param {string} k @param {number} [d] */
  const v = (k, d = 0) => (near && fin(point[k]) ? num(point[k], d) : '—');
  const z = near ? zoneOf(point.power, ftp) : null;
  const fan = near ? fanStage(point.fanLevel, labels) : null;
  /** @param {string} key @param {string} label @param {string} value @param {string} [unit] @param {string} [color] */
  const item = (key, label, value, unit = '', color = '') => ({
    key,
    label,
    value,
    unit: value === '—' ? '' : unit,
    color,
    z: null,
  });
  return [
    item('time', 'Zeit', has ? duration(/** @type {number} */ (t) - start, {hours: true}) : '—'),
    item('clock', 'Uhrzeit', has ? clockTime(/** @type {number} */ (t), {seconds: true}) : '—'),
    item('power', 'Leistung', v('power'), 'W', '--ch-power'),
    {...item('zone', 'Zone', z ? `Z${z}` : '—'), z},
    item('hr', 'Puls', v('heartRate'), 'bpm', '--ch-hr'),
    item('cad', 'Kadenz', v('cadence'), 'rpm', '--ch-cad'),
    item('temp', 'Raum', v('temperature', 1), '°C', '--ch-temp'),
    item(
      'fan',
      'Lüfter gesendet',
      fan
        ? levelName(fan, labels)
        : near && typeof point.fanLevel === 'string' && point.fanLevel
          ? point.fanLevel
          : '—',
    ),
    ...lanes.map(l => {
      const s = has ? segmentAt(l.segments, /** @type {number} */ (t)) : null;
      return item(`replay-${l.key}`, `${l.name} (Wiedergabe)`, s ? replayLevelName(s.value, labels) : '—');
    }),
  ];
}

/**
 * Schieber 0–1000 über den sichtbaren Bereich.
 * @param {number} v
 * @param {[number, number]} domain
 */
export const scrubToTime = (v, [a, b]) => a + ((b - a) * Math.max(0, Math.min(1000, v))) / 1000;
/**
 * @param {number} t
 * @param {[number, number]} domain
 */
export const timeToScrub = (t, [a, b]) =>
  Math.max(0, Math.min(1000, Math.round(((t - a) / Math.max(1, b - a)) * 1000)));

/**
 * Anzeige des Zoombereichs.
 * @param {[number, number] | null} view
 * @param {number} start Beginn der Einheit
 */
export const rangeText = (view, start) =>
  view ? `${duration(view[0] - start)} – ${duration(view[1] - start)}` : 'Gesamte Einheit';

/**
 * Bereich, auf den ein Bestwert zoomt: der Abschnitt mit etwas Rand.
 * @param {{seconds: number, startAt: number, endAt: number}} b
 */
export function effortZoom(b) {
  const pad = Math.max(b.seconds * 1000 * 0.5, 15000);
  return {from: b.startAt - pad, to: b.endAt + pad};
}

// ---------- Notiz, Titel, Export, Löschen ----------
export const NOTES_MAX = 2000;
export const TITLE_MAX = 80;
/** @param {string} s */
export const notesCount = s => `${s.length} / ${NOTES_MAX}`;

/**
 * Titel prüfen wie beim Start (Server: Text, höchstens 80 Zeichen, nicht leer). null = in Ordnung.
 * @param {unknown} title
 */
export function titleError(title) {
  if (typeof title !== 'string' || !title.trim()) return 'Bitte einen Titel eingeben.';
  if (title.trim().length > TITLE_MAX) return `Höchstens ${TITLE_MAX} Zeichen.`;
  return null;
}

/**
 * Lokales Datum JJJJ-MM-TT (für Dateinamen).
 * @param {number} ts
 */
const isoDay = ts => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * Export-Links (B19).
 * @param {any} w
 */
export function exportLinks(w) {
  return [
    {
      key: 'tcx',
      label: 'TCX',
      href: `/api/workouts/${w.id}/export.tcx`,
      download: `smart-rad-${isoDay(w.started_at)}-${w.id}.tcx`,
      title: 'Für Strava, intervals.icu, TrainingPeaks',
    },
    {
      key: 'csv',
      label: 'CSV',
      href: `/api/workouts/${w.id}/export.csv`,
      download: `smart-rad-training-${w.id}.csv`,
      title: 'Alle Messpunkte als Tabelle',
    },
  ];
}

/**
 * Rückfrage vor dem Löschen (B20) – mit Pflicht-Haken.
 * @param {any} w
 * @param {number} pointCount
 */
export function deleteDialog(w, pointCount) {
  const when = new Date(w.started_at).toLocaleString('de-DE', {dateStyle: 'medium', timeStyle: 'short'});
  return {
    title: 'Einheit endgültig löschen?',
    tone: 'danger',
    confirmLabel: 'Endgültig löschen',
    acknowledge: 'Ich möchte diese Einheit endgültig löschen.',
    body: [
      `„${w.title}“ vom ${when} wird mit allen ${pointCount} Messpunkten, Runden und der Notiz aus der Datenbank entfernt.`,
      'Das lässt sich nicht rückgängig machen. Exportiere vorher bei Bedarf die CSV-Datei.',
    ],
  };
}

/**
 * Beschriftung einer Dauer auf der Leistungskurve: „5 s“, „1 min“, „1:30 min“, „1 h“, „1,5 h“.
 * @param {number} s Sekunden
 */
export function curveLabel(s) {
  if (s < 60) return `${s} s`;
  if (s < 3600)
    return s % 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} min` : `${s / 60} min`;
  return `${num(s / 3600, s % 3600 ? 1 : 0)} h`;
}

/**
 * Leistungskurve einer Einheit: Bestwert je Dauer (CURVE_SECONDS) bis zur Länge der Fahrt.
 * Bei alten ~5-s-Aufzeichnungen erst ab 1 min (wie die Bestwerte).
 * @param {any[]} points nach Zeit sortiert
 * @param {{dense?: boolean}} [opts]
 * @returns {{seconds: number, watts: number, startAt: number, endAt: number, label: string}[]}
 */
export function powerCurve(points, {dense = true} = {}) {
  const valid = (points ?? []).filter(p => Number.isFinite(p?.at));
  if (valid.length < 2) return [];
  const span = (valid.at(-1).at - valid[0].at) / 1000;
  const seconds = CURVE_SECONDS.filter(s => s <= span && (dense || s >= 60));
  return bestEfforts(valid, {dense, seconds})
    .filter(e => e.watts !== null)
    .map(e => ({
      seconds: e.seconds,
      watts: /** @type {number} */ (e.watts),
      startAt: /** @type {number} */ (e.startAt),
      endAt: /** @type {number} */ (e.endAt),
      label: curveLabel(e.seconds),
    }));
}

// ---------- Fahren: diese Woche, Zonen live ----------
const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

/**
 * „Diese Woche“ (Montag bis Sonntag, Ortszeit) für die Seite Fahren: Summen und Minuten je Tag.
 * @param {any[] | null | undefined} items Übersicht (/api/training/overview)
 * @param {number} now
 */
export function weekView(items, now) {
  const d = new Date(now);
  const dow = (d.getDay() + 6) % 7;
  const dayStart = (/** @type {number} */ i) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow + i).getTime();
  const start = dayStart(0);
  const list = (items ?? []).filter(w => fin(w?.started_at) && w.started_at >= start && w.started_at <= now);
  const minutes = WEEKDAYS.map((_, i) => {
    const a = dayStart(i),
      b = dayStart(i + 1);
    const ms = list
      .filter(w => w.started_at >= a && w.started_at < b)
      .reduce((s, w) => s + rideDuration(w, now), 0);
    return Math.round(ms / 60000);
  });
  const top = Math.max(60, ...minutes);
  const t = periodTotals(list, now);
  const time = timeParts(t.durationMs);
  return {
    count: t.count,
    tiles: [
      {key: 'time', label: 'Zeit', value: t.count ? time.value : '0', unit: t.count ? time.unit : 'h'},
      {key: 'count', label: 'Einheiten', value: String(t.count), unit: ''},
      {key: 'kj', label: 'Arbeit', value: num(t.kj), unit: 'kJ'},
      {key: 'tss', label: 'TSS', value: t.tss === null ? '—' : num(t.tss), unit: ''},
    ],
    days: WEEKDAYS.map((label, i) => ({
      label,
      minutes: minutes[i],
      h: Math.round((minutes[i] / top) * 1000) / 10,
      today: i === dow,
      future: i > dow,
      title: `${label}: ${minutes[i] ? `${minutes[i]} min` : 'kein Training'}`,
    })),
  };
}

/**
 * Zeit in Leistungszonen während der Fahrt: Streifen und die zwei größten Anteile in Worten.
 * @param {unknown} seconds analysis.stats.zoneSeconds
 */
export function liveZones(seconds) {
  const strip = zoneStrip(seconds);
  const s = Array.isArray(seconds) ? seconds : [];
  const top = strip.parts
    .slice()
    .sort((a, b) => b.w - a.w)
    .slice(0, 3)
    .map(p => ({z: p.z, text: `Z${p.z} ${minutesLabel(s[p.z - 1])}`}));
  return {...strip, top};
}

// ---------- Fitness und Form ----------
/** Zeitkonstanten der Belastungsmodelle (Tage): Fitness (chronisch) und Ermüdung (akut). */
export const CTL_DAYS = 42;
export const ATL_DAYS = 7;

/**
 * Einordnung der Form (TSB = Fitness − Ermüdung, Stand Tagesbeginn).
 * @param {number} tsb
 * @returns {{label: string, tone: 'ok' | 'info' | 'warn' | 'crit' | 'idle', hint: string}}
 */
export function formState(tsb) {
  if (tsb > 25) return {label: 'Sehr frisch', tone: 'idle', hint: 'lange wenig Belastung – Fitness sinkt'};
  if (tsb > 5) return {label: 'Frisch', tone: 'ok', hint: 'ausgeruht – gut für Tests und Wettkampf'};
  if (tsb >= -10)
    return {label: 'Ausgeglichen', tone: 'info', hint: 'Belastung und Erholung im Gleichgewicht'};
  if (tsb >= -30) return {label: 'Aufbau', tone: 'ok', hint: 'produktive Belastung – Fitness steigt'};
  return {label: 'Sehr belastet', tone: 'crit', hint: 'hohe Ermüdung – Erholung einplanen'};
}

/**
 * Fitness (CTL, 42 Tage), Ermüdung (ATL, 7 Tage) und Form (TSB) aus dem TSS je Tag – exponentiell
 * geglättet ab dem ersten Tag der Übersicht. Einheiten ohne TSS (ohne FTP, Altdaten) zählen nicht.
 * @param {any[] | null | undefined} items Übersicht (bis 365 Tage)
 * @param {number} now
 * @param {{days?: number}} [opts] days: Länge der zurückgegebenen Reihe
 */
export function fitnessView(items, now, {days = 90} = {}) {
  const list = (items ?? []).filter(w => fin(w?.started_at) && w.started_at <= now);
  const withTss = list.filter(w => fin(w.analysis?.tss));
  const today = new Date(now);
  const dayStart = (/** @type {number} */ back) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - back).getTime();
  const first = withTss.reduce((m, w) => Math.min(m, w.started_at), Infinity);
  if (!Number.isFinite(first))
    return {has: false, series: [], ctl: null, atl: null, tsb: null, ramp: null, missing: list.length};
  // Tage vom ersten Training bis heute (höchstens 365)
  let span = 0;
  while (span < 365 && dayStart(span) > first) span++;
  const tssOf = new Map();
  for (const w of withTss) {
    const d = new Date(w.started_at);
    const key = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    tssOf.set(key, (tssOf.get(key) ?? 0) + w.analysis.tss);
  }
  let ctl = 0,
    atl = 0;
  /** @type {{at: number, ctl: number, atl: number, tsb: number, tss: number}[]} */
  const series = [];
  for (let back = span; back >= 0; back--) {
    const at = dayStart(back);
    const tsb = ctl - atl; // Form am Morgen: aus dem Stand von gestern
    const tss = tssOf.get(at) ?? 0;
    ctl += (tss - ctl) / CTL_DAYS;
    atl += (tss - atl) / ATL_DAYS;
    series.push({at, ctl, atl, tsb, tss});
  }
  const last = series.at(-1),
    weekAgo = series.at(-8);
  return {
    has: true,
    series: series.slice(-days),
    ctl: Math.round(/** @type {any} */ (last).ctl),
    atl: Math.round(/** @type {any} */ (last).atl),
    tsb: Math.round(/** @type {any} */ (last).tsb),
    // Fitness-Zuwachs in 7 Tagen (Rampe); über ~8 pro Woche gilt als steil
    ramp: weekAgo ? Math.round(/** @type {any} */ (last).ctl - weekAgo.ctl) : null,
    missing: list.length - withTss.length,
  };
}

// ---------- Effizienz und Ausdauer einer Einheit ----------
/**
 * Effizienz (EF = NP bzw. Ø W je Puls), Variabilität (VI = NP / Ø W) und Pw:HR-Entkopplung
 * (Watt je Schlag in der zweiten Hälfte gegenüber der ersten; unter 5 % = gute Grundlagenausdauer).
 * Entkopplung erst ab 20 min mit Leistung und Puls.
 * @param {any[]} points nach Zeit sortiert
 * @param {any} a analysis.stats
 */
export function enduranceView(points, a) {
  a = a ?? {};
  const np = fin(a.normalizedPower) ? a.normalizedPower : null,
    avgP = fin(a.avgPower) && a.avgPower > 0 ? a.avgPower : null,
    avgHr = fin(a.avgHeartRate) && a.avgHeartRate > 0 ? a.avgHeartRate : null;
  const ef = avgHr && (np ?? avgP) ? /** @type {number} */ (np ?? avgP) / avgHr : null;
  const vi = np && avgP ? np / avgP : null;
  const both = (points ?? []).filter(
    p => fin(p?.at) && fin(p.power) && p.power >= 0 && fin(p.heartRate) && p.heartRate > 0,
  );
  let decoupling = null;
  if (both.length >= 2 && both.at(-1).at - both[0].at >= 20 * 60000) {
    const mid = both[0].at + (both.at(-1).at - both[0].at) / 2;
    const half = (/** @type {any[]} */ l) => {
      const p = l.reduce((s, x) => s + x.power, 0),
        h = l.reduce((s, x) => s + x.heartRate, 0);
      return h > 0 ? p / h : null;
    };
    const r1 = half(both.filter(p => p.at < mid)),
      r2 = half(both.filter(p => p.at >= mid));
    if (r1 && r2) decoupling = ((r1 - r2) / r1) * 100;
  }
  return {
    ef: ef === null ? null : Math.round(ef * 100) / 100,
    vi: vi === null ? null : Math.round(vi * 100) / 100,
    decoupling: decoupling === null ? null : Math.round(decoupling * 10) / 10,
  };
}

/**
 * Kacheln für EF, VI und Entkopplung (nur vorhandene Werte), passend zu metricTiles.
 * @param {ReturnType<typeof enduranceView>} e
 */
export function enduranceTiles(e) {
  /** @type {{key: string, label: string, value: string, unit: string, note: string, title: string, primary: boolean}[]} */
  const out = [];
  if (e.ef !== null)
    out.push({
      key: 'ef',
      label: 'EF',
      value: num(e.ef, 2),
      unit: '',
      note: '',
      title: 'Effizienz: NP je Herzschlag (Ø Puls) – steigt mit der Grundlagenform',
      primary: false,
    });
  if (e.vi !== null)
    out.push({
      key: 'vi',
      label: 'VI',
      value: num(e.vi, 2),
      unit: '',
      note: '',
      title: 'Variabilität: NP / Ø Leistung – 1,00 = ganz gleichmäßig gefahren',
      primary: false,
    });
  if (e.decoupling !== null)
    out.push({
      key: 'dec',
      label: 'Entkopplung',
      value: num(e.decoupling, 1),
      unit: '%',
      note: e.decoupling < 5 ? 'stabil' : 'Drift',
      title: 'Pw:HR – Watt je Herzschlag, 2. gegen 1. Hälfte; unter 5 % = gute Grundlagenausdauer',
      primary: false,
    });
  return out;
}

/**
 * Eine Zeile für „Diese Woche“: Fitness und Form mit Einordnung, ohne TSS-Daten nichts.
 * @param {ReturnType<typeof fitnessView>} fv
 */
export function formLine(fv) {
  if (!fv.has || fv.ctl === null || fv.tsb === null) return null;
  const fs = formState(fv.tsb);
  return {
    fitness: String(fv.ctl),
    form: `${fv.tsb > 0 ? '+' : ''}${fv.tsb}`,
    label: fs.label,
    tone: fs.tone,
    title: `Fitness (CTL) ${fv.ctl} · Ermüdung (ATL) ${fv.atl} · Form (TSB) ${fv.tsb} – ${fs.hint}`,
  };
}
