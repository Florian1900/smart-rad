// @ts-check
// SMART RAD UI core: formatting, zones, live field model, aggregation.
// DOM-free on purpose: imported by the browser and by the Node test suite.
import {BOUNDS, HR_BOUNDS, powerZone, hrZone} from '../shared/zones.js';
import {EFFORT_SECONDS, CURVE_SECONDS, bestEfforts} from '../shared/efforts.js';
import {buildSettings, defaultLevelLabels, roman} from '../shared/settings.js';

const DEFAULT_RULE = buildSettings(defaultLevelLabels(3));

export const ZONES = [
  {n: 1, name: 'Regeneration', short: 'Reg'},
  {n: 2, name: 'Ausdauer', short: 'GA'},
  {n: 3, name: 'Tempo', short: 'Tempo'},
  {n: 4, name: 'Schwelle', short: 'Schw'},
  {n: 5, name: 'VO₂max', short: 'VO₂'},
  {n: 6, name: 'Anaerob', short: 'Anae'},
  {n: 7, name: 'Sprint', short: 'Spr'},
];
export {BOUNDS, HR_BOUNDS};
export const zoneOf = powerZone;
// Heart-rate zones as share of max heart rate (Grenzen aus ../shared/zones.js).
export const HR_ZONES = [
  {n: 1, name: 'Erholung'},
  {n: 2, name: 'Grundlage'},
  {n: 3, name: 'Aerob'},
  {n: 4, name: 'Schwelle'},
  {n: 5, name: 'Maximal'},
];
export const hrZoneOf = hrZone;
export function hrZoneRanges(hrMax) {
  return HR_ZONES.map((z, i) => ({
    ...z,
    min: i ? Math.round(HR_BOUNDS[i - 1] * hrMax) : 0,
    max: i < 4 ? Math.round(HR_BOUNDS[i] * hrMax) - 1 : null,
  }));
}
export function zoneRanges(ftp) {
  return ZONES.map((z, i) => ({
    ...z,
    min: i ? Math.round(BOUNDS[i - 1] * ftp) : 0,
    max: i < 6 ? Math.round(BOUNDS[i] * ftp) - 1 : null,
  }));
}

// ---------- Formatting (de-DE, no grouping: "1250 W" reads unambiguously at a glance) ----------
const nf = new Map();
export function num(v, d = 0) {
  if (!Number.isFinite(v)) return '—';
  if (!nf.has(d))
    nf.set(
      d,
      new Intl.NumberFormat('de-DE', {
        minimumFractionDigits: d,
        maximumFractionDigits: d,
        useGrouping: false,
      }),
    );
  const text = nf.get(d).format(v);
  return text === '-0' ? '0' : text;
}
const pad = v => String(v).padStart(2, '0');
// h:mm:ss, or m:ss below one hour unless hours are forced (stable width for a running clock).
export function duration(ms, {hours = false} = {}) {
  if (!Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.floor(ms / 1000)),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60);
  return h || hours ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}
export function minutesLabel(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const m = Math.round(seconds / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
}
export function hoursLabel(ms) {
  if (!Number.isFinite(ms)) return '—';
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}:${pad(m % 60)} h`;
}
// Formatierer einmal anlegen: toLocaleTimeString baut bei jedem Aufruf einen neuen (Uhr im Sekundentakt).
const CLOCK = new Intl.DateTimeFormat('de-DE', {hour: '2-digit', minute: '2-digit'});
const CLOCK_S = new Intl.DateTimeFormat('de-DE', {hour: '2-digit', minute: '2-digit', second: '2-digit'});
export function clockTime(ts, {seconds = false} = {}) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '—';
  return (seconds ? CLOCK_S : CLOCK).format(d);
}
export function dayLabel(ts, now = Date.now()) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '—';
  const start = x => {
    const c = new Date(x);
    c.setHours(0, 0, 0, 0);
    return c.getTime();
  };
  const diff = Math.round((start(now) - start(ts)) / 86400000);
  const time = clockTime(ts);
  if (diff === 0) return `Heute, ${time}`;
  if (diff === 1) return `Gestern, ${time}`;
  return (
    d.toLocaleDateString('de-DE', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      ...(diff > 300 ? {year: 'numeric'} : {}),
    }) + `, ${time}`
  );
}
export function ageLabel(seconds) {
  if (!Number.isFinite(seconds)) return 'unbekannt';
  if (seconds < 1.5) return 'gerade eben';
  if (seconds < 90) return `vor ${Math.round(seconds)} s`;
  if (seconds < 5400) return `vor ${Math.round(seconds / 60)} min`;
  return `vor ${Math.round(seconds / 3600)} h`;
}

// ---------- Measurement state ----------
export const STATUS_TEXT = {
  valid: 'Live',
  stale: 'Veraltet',
  unavailable: 'Kein Signal',
  disconnected: 'Getrennt',
  invalid: 'Ungültig',
  stream: 'Stream unterbrochen',
  missing: 'Keine Daten',
};
export const isLive = m => m?.status === 'valid' && Number.isFinite(m.value);
export const liveValue = m => (isLive(m) ? m.value : null);
// The browser must never present an old frame as live: a stalled stream invalidates every value.
export function effectiveMeasurements(snapshot, streamStale) {
  const m = snapshot?.measurements;
  if (!m) return null;
  if (!streamStale) return m;
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, {...v, value: null, status: 'stream'}]));
}

// ---------- Fan / Wi-Fi ----------
/**
 * Stufennummer (1…N) zu einer gespeicherten oder gesendeten Beschriftung. Mit den aktuellen Stufen-
 * beschriftungen exakt; sonst (ältere Trainings) „Stufe I…X“ oder „Stufe 1…9“.
 * @param {unknown} text
 * @param {string[] | null} [labels]
 * @returns {number | null}
 */
export function fanStage(text, labels = null) {
  if (typeof text !== 'string' || !text) return null;
  if (labels?.length) {
    const i = labels.indexOf(text);
    if (i >= 0) return i + 1;
  }
  const m = /^stufe\s+([ivx]+|\d)$/i.exec(text.trim());
  if (!m) return null;
  if (/^\d$/.test(m[1])) return Number(m[1]) || null;
  for (let n = 1; n <= 10; n++) if (roman(n) === m[1].toUpperCase()) return n;
  return null;
}
/**
 * Name der Stufe n: aktuelle Beschriftung oder „Stufe <römisch>“.
 * @param {number} n
 * @param {string[] | null} [labels]
 */
export const levelName = (n, labels = null) => labels?.[n - 1] ?? `Stufe ${roman(n)}`;
/** Kurzform für knappe Anzeigen: „Stufe II“ → „II“, eigene Namen bleiben. @param {string | null | undefined} label */
export const shortLevel = label => (label ? label.replace(/^Stufe\s+/i, '') : '—');
export function wifiBars(dbm) {
  if (!Number.isFinite(dbm)) return null;
  return dbm >= -55 ? 4 : dbm >= -65 ? 3 : dbm >= -72 ? 2 : dbm >= -80 ? 1 : 0;
}
export const WIFI_TEXT = ['kritisch', 'schwach', 'mäßig', 'gut', 'sehr gut'];

// ---------- Scales ----------
export function niceStep(range, ticks = 4) {
  const raw = Math.max(range, 1e-9) / Math.max(1, ticks),
    mag = 10 ** Math.floor(Math.log10(raw)),
    f = raw / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
}
export function niceScale(min, max, ticks = 4) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    min = 0;
    max = 1;
  }
  if (max - min < 1e-9) max = min + 1;
  const step = niceStep(max - min, ticks),
    lo = Math.floor(min / step + 1e-9) * step,
    hi = Math.ceil(max / step - 1e-9) * step;
  const out = [];
  for (let v = lo; v <= hi + step * 1e-6; v += step) out.push(Math.round(v * 1e6) / 1e6);
  return {min: lo, max: hi, step, ticks: out};
}
export function extent(values) {
  let lo = Infinity,
    hi = -Infinity;
  for (const v of values)
    if (Number.isFinite(v)) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  return lo === Infinity ? null : [lo, hi];
}

// ---------- Live data fields (Ride, Race, TV) ----------
export const FIELDS = {
  power: {label: 'Leistung', unit: 'W'},
  avg3: {label: '3 s Ø', unit: 'W'},
  avg15: {label: '15 s Ø', unit: 'W'},
  avg30: {label: '30 s Ø', unit: 'W'},
  pctFtp: {label: 'FTP-Anteil', unit: '%'},
  wkg: {label: 'Watt pro kg', unit: 'W/kg'},
  zone: {label: 'Leistungszone', unit: ''},
  heartRate: {label: 'Puls', unit: 'bpm'},
  cadence: {label: 'Kadenz', unit: 'rpm'},
  speed: {label: 'Trainer-Speed', unit: 'km/h'},
  temperature: {label: 'Raumtemperatur', unit: '°C'},
  humidity: {label: 'Luftfeuchte', unit: '%'},
  recordTime: {label: 'Trainingszeit', unit: ''},
  avgPower: {label: 'Ø Leistung', unit: 'W'},
  avgHr: {label: 'Ø Puls', unit: 'bpm'},
  recordKj: {label: 'Arbeit', unit: 'kJ'},
  normalizedPower: {label: 'NP', unit: 'W'},
  lapNumber: {label: 'Runde', unit: ''},
  lapTime: {label: 'Rundenzeit', unit: ''},
  lapPower: {label: 'Runde Ø Leistung', unit: 'W'},
  lapHr: {label: 'Runde Ø Puls', unit: 'bpm'},
  lapNp: {label: 'Runde NP', unit: 'W'},
  tss: {label: 'TSS', unit: ''},
  distance: {label: 'Distanz (virtuell)', unit: 'km'},
  pctHrMax: {label: 'HFmax-Anteil', unit: '%'},
  hrZone: {label: 'HF-Zone', unit: ''},
};
export const PRESETS = {
  race: {label: 'Race', fields: ['avg3', 'wkg', 'lapTime', 'lapPower', 'avg30', 'recordTime']},
  endurance: {
    label: 'Endurance',
    fields: ['recordTime', 'avgPower', 'avgHr', 'recordKj', 'pctFtp', 'temperature'],
  },
  intervals: {label: 'Intervalle', fields: ['lapNumber', 'lapTime', 'lapPower', 'lapHr', 'avg30', 'pctFtp']},
  recovery: {
    label: 'Recovery',
    fields: ['recordTime', 'avgHr', 'pctFtp', 'cadence', 'temperature', 'humidity'],
  },
};
export const FIELD_COUNT = 6;
export function sanitizeFields(saved, fallback = PRESETS.endurance.fields) {
  const out = Array.isArray(saved) ? saved.filter(k => Object.hasOwn(FIELDS, k)).slice(0, FIELD_COUNT) : [];
  for (const k of fallback) if (out.length < FIELD_COUNT && !out.includes(k)) out.push(k);
  return out;
}
// ctx: {m, ftp, weightKg, now, workout, analysis}; returns {text, unit, ok, note}
export function fieldValue(key, ctx) {
  const {m, ftp, weightKg, hrMax, now, workout, analysis} = ctx,
    def = FIELDS[key] ?? {unit: ''};
  const p = liveValue(m?.power);
  const out = (value, d = 0, note = '') => ({
    text: typeof value === 'string' ? value : num(value, d),
    unit: def.unit,
    ok: typeof value === 'string' ? value !== '—' : Number.isFinite(value),
    note,
  });
  const lap = analysis?.laps?.at(-1) ?? null,
    stats = analysis?.stats ?? null;
  // Ohne Aufnahme nur „—“: kein Erklärtext unter jedem Feld.
  const idle = out('—');
  switch (key) {
    case 'pctFtp':
      return p === null || !(ftp > 0) ? out(null) : out((p / ftp) * 100);
    case 'wkg':
      return p === null || !(weightKg > 0) ? out(null) : out(p / weightKg, 2);
    case 'zone': {
      const z = zoneOf(p, ftp);
      return z ? {...out(`Z${z}`), note: ZONES[z - 1].name} : out(null);
    }
    case 'recordTime':
      return workout ? out(duration(now - workout.started_at, {hours: true})) : idle;
    case 'avgPower':
      return workout ? out(stats?.avgPower ?? workout.stats?.avgPower ?? null) : idle;
    case 'avgHr':
      return workout ? out(stats?.avgHeartRate ?? workout.stats?.avgHeartRate ?? null) : idle;
    case 'recordKj':
      return workout ? out(stats?.workKj ?? null, 0) : idle;
    case 'normalizedPower':
      return workout
        ? out(stats?.normalizedPower ?? null, 0, stats?.normalizedPowerReliable ? '' : 'vorläufig')
        : idle;
    case 'lapNumber':
      return workout ? out(lap ? String(lap.number) : '1') : idle;
    case 'lapTime':
      return workout && lap
        ? out(duration(now - lap.started_at))
        : workout
          ? out(duration(now - workout.started_at))
          : idle;
    case 'lapPower':
      return workout ? out(lap?.metrics?.avgPower ?? null) : idle;
    case 'lapHr':
      return workout ? out(lap?.metrics?.avgHeartRate ?? null) : idle;
    case 'lapNp':
      return workout ? out(lap?.metrics?.normalizedPower ?? null) : idle;
    case 'tss':
      return workout
        ? out(
            stats?.tss ?? null,
            0,
            stats?.tss != null && stats?.coveragePercent < 100 ? 'Teilabschätzung' : '',
          )
        : idle;
    case 'distance':
      return workout ? out(stats?.distanceKm ?? null, 1) : idle;
    case 'pctHrMax': {
      const h = liveValue(m?.heartRate);
      return h === null || !(hrMax > 0) ? out(null) : out((h / hrMax) * 100);
    }
    case 'hrZone': {
      const z = hrZoneOf(liveValue(m?.heartRate), hrMax);
      return z ? {...out(`Z${z}`), note: HR_ZONES[z - 1].name} : out(null);
    }
    default: {
      const v = m?.[key];
      return out(
        liveValue(v),
        key === 'temperature' || key === 'speed' ? 1 : 0,
        isLive(v) ? '' : (STATUS_TEXT[v?.status] ?? ''),
      );
    }
  }
}

// ---------- Data quality (shown only when something needs attention) ----------
/** Geräte laut Server; ältere Server ohne hardware: alles vorhanden. */
const ALL_PRESENT = {
  trainer: {present: true, name: 'KICKR'},
  heartRate: {present: true, name: 'Pulsgurt'},
  room: {present: true, name: 'Raumsensor'},
  fan: {present: true, name: 'Lüfter'},
};
/** @param {any} snapshot */
export const hardwareOf = snapshot => snapshot?.hardware ?? ALL_PRESENT;

export function dataIssues(snapshot, {streamStale = false, recordingError = null, recording = false} = {}) {
  const issues = [];
  if (!snapshot) return [{level: 'crit', area: 'stream', text: 'Noch keine Live-Daten empfangen'}];
  if (streamStale)
    issues.push({level: 'crit', area: 'stream', text: 'Live-Stream unterbrochen – Werte ausgeblendet'});
  if (recordingError) issues.push({level: 'crit', area: 'recording', text: recordingError});
  const l = snapshot.links ?? {},
    d = snapshot.devices ?? {},
    m = snapshot.measurements ?? {},
    hw = hardwareOf(snapshot),
    trainer = hw.trainer.name;
  const lvl = recording ? 'crit' : 'warn';
  if (!l.sensor?.connected)
    issues.push({
      level: 'crit',
      area: 'sensor',
      text: `Sensorstation nicht erreichbar${l.sensor?.error ? ` – ${l.sensor.error}` : ''}`,
    });
  else {
    if (!hw.trainer.present) {
      // Kein Trainer eingerichtet: kein Hinweis.
    } else if (!d.kickr?.available)
      issues.push({
        level: lvl,
        area: 'kickr',
        text: `Sensorstation meldet keine Daten vom ${trainer} – ESPHome-Paket eingespielt?`,
      });
    else if (!d.kickr.connected)
      issues.push({
        level: lvl,
        area: 'kickr',
        // Der Server kennt den Grund (Status der Sensorstation ab 2.2): abgelehnt, nicht gefunden …
        text:
          snapshot.readiness?.kickr?.reason ??
          `${trainer} nicht per Bluetooth verbunden – Trainer an und in Reichweite?`,
      });
    else if (!d.kickr.fresh)
      issues.push({
        level: lvl,
        area: 'kickr',
        text: `${trainer} sendet gerade keine Daten (Pause oder Schlafmodus)`,
      });
    if (hw.heartRate.present && !isLive(m.heartRate))
      issues.push({level: 'warn', area: 'hr', text: 'Kein gültiges Pulssignal'});
    const missing = d.sensorstation?.missing ?? [];
    if (missing.length)
      issues.push({
        level: 'warn',
        area: 'sensor',
        text: `Sensorstation liefert nicht: ${missing.join(', ')}`,
      });
  }
  if (hw.fan.present && !l.fan?.connected)
    issues.push({
      level: snapshot.control?.autoArmed ? 'warn' : 'info',
      area: 'fan',
      text: `Funkstation nicht erreichbar – Lüfter nicht steuerbar${l.fan?.error ? ` (${l.fan.error})` : ''}`,
    });
  return issues;
}
/**
 * Das wichtigste Problem für eine Zeile (Vollbild): erst kritisch, dann Warnung; Hinweise zählen nicht.
 * @param {{level: string, area: string, text: string}[]} issues
 */
export function topIssue(issues) {
  const top = issues.find(i => i.level === 'crit') ?? issues.find(i => i.level === 'warn');
  if (!top) return null;
  const more = issues.filter(i => i !== top && i.level !== 'info').length;
  return {tone: top.level, text: top.text, more};
}
export const worstLevel = issues =>
  issues.some(i => i.level === 'crit')
    ? 'crit'
    : issues.some(i => i.level === 'warn')
      ? 'warn'
      : issues.length
        ? 'info'
        : 'ok';

// ---------- Best efforts (gemeinsam mit dem Server: ../shared/efforts.js) ----------
export {EFFORT_SECONDS, CURVE_SECONDS, bestEfforts};
export const effortLabel = s => (s < 60 ? `${s} s` : `${s / 60} min`);

// ---------- Timelines for categorical lanes ----------
// Zone of each valid interval (mean of both ends), merged; gaps stay empty.
export function zoneSegments(points, ftp, gapMs) {
  const out = [];
  if (!(ftp > 0)) return out;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i],
      b = points[i + 1];
    if (!Number.isFinite(a.power) || !Number.isFinite(b.power) || b.at - a.at > gapMs || b.at <= a.at)
      continue;
    const zone = zoneOf((a.power + b.power) / 2, ftp),
      last = out.at(-1);
    if (last && last.value === zone && last.to === a.at) last.to = b.at;
    else out.push({from: a.at, to: b.at, value: zone});
  }
  return out;
}
/**
 * @param {any[]} points
 * @param {number} gapMs
 * @param {string[] | null} [labels] aktuelle Stufenbeschriftungen
 */
export function fanSegments(points, gapMs, labels = null) {
  const out = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i],
      b = points[i + 1],
      stage = fanStage(a.fanLevel, labels);
    if (stage === null || b.at - a.at > gapMs || b.at <= a.at) continue;
    const last = out.at(-1);
    if (last && last.value === stage && last.to === a.at) last.to = b.at;
    else out.push({from: a.at, to: b.at, value: stage});
  }
  return out;
}

// ---------- Aggregation for the training library ----------
export function weekStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}
export function monthStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(1);
  return d.getTime();
}
export function isoWeek(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const jan4 = new Date(d.getFullYear(), 0, 4);
  return 1 + Math.round(((d.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getDay() + 6) % 7)) / 7);
}
export const rideDuration = (w, now = Date.now()) => Math.max(0, (w.ended_at ?? now) - w.started_at);
export function volumeBuckets(items, {unit = 'week', count = 12, now = Date.now()} = {}) {
  const startOf = unit === 'week' ? weekStart : monthStart,
    buckets = [];
  let cursor = startOf(now);
  for (let i = 0; i < count; i++) {
    buckets.unshift({start: cursor, durationMs: 0, kj: 0, tss: 0, count: 0, tssMissing: 0, label: ''});
    const d = new Date(cursor);
    if (unit === 'week') d.setDate(d.getDate() - 7);
    else d.setMonth(d.getMonth() - 1);
    cursor = startOf(d.getTime());
  }
  for (const w of items) {
    const s = startOf(w.started_at),
      b = buckets.find(x => x.start === s);
    if (!b) continue;
    b.count++;
    b.durationMs += rideDuration(w, now);
    b.kj += w.analysis?.workKj ?? 0;
    if (Number.isFinite(w.analysis?.tss)) b.tss += w.analysis.tss;
    else b.tssMissing++;
  }
  for (const b of buckets)
    b.label =
      unit === 'week'
        ? `KW ${isoWeek(b.start)}`
        : new Date(b.start).toLocaleDateString('de-DE', {month: 'short'});
  return buckets;
}
export function zoneTotals(items) {
  const total = Array(7).fill(0);
  for (const w of items)
    (w.analysis?.zoneSeconds ?? []).forEach((s, i) => {
      if (Number.isFinite(s)) total[i] += s;
    });
  return total;
}
export function bestOf(items) {
  return EFFORT_SECONDS.map(seconds => {
    let best = null;
    for (const w of items) {
      const e = w.bestEfforts?.find(x => x.seconds === seconds);
      if (Number.isFinite(e?.watts) && (!best || e.watts > best.watts))
        best = {...e, workoutId: w.id, title: w.title, startedAt: w.started_at};
    }
    return best ?? {seconds, watts: null};
  });
}
// Interval comparison: deviation of each lap from the mean of all laps with power.
export function lapRows(laps) {
  const powered = laps.filter(l => Number.isFinite(l.metrics?.avgPower));
  const mean = powered.length ? powered.reduce((a, l) => a + l.metrics.avgPower, 0) / powered.length : null;
  return laps.map(l => ({
    ...l,
    durationMs: (l.metrics?.elapsedSeconds ?? 0) * 1000,
    delta: mean !== null && Number.isFinite(l.metrics?.avgPower) ? l.metrics.avgPower - mean : null,
    mean,
  }));
}
export const METRIC_STATUS = {
  available: 'Vollständig berechnet',
  'short-duration': 'Kurz (< 10 min) – NP nur eingeschränkt aussagekräftig',
  'sparse-sampling': 'Ältere Aufzeichnung mit ~5-s-Messpunkten – NP/IF/TSS nicht berechenbar',
  'insufficient-coverage': 'Weniger als 80 % Leistungsdaten – NP/IF/TSS nicht berechnet',
  'insufficient-dense-data': 'Zu wenige lückenlose Sekunden – NP/IF/TSS nicht berechnet',
};
// Order threshold writes so stage II always stays strictly below stage III on the server.
/**
 * Reihenfolge zum Speichern geänderter Schwellen, sodass jede Kette (watt2 < watt3 < …) in jedem
 * Zwischenschritt streng aufsteigend bleibt: erst Absenkungen von unten nach oben, dann Anhebungen von oben.
 * @param {Record<string, number>} changes
 * @param {Record<string, number>} current
 * @param {string[][]} [chains]
 * @param {string[]} [labels] Stufenbeschriftungen für die Fehlermeldung
 */
export function orderSettingWrites(
  changes,
  current,
  chains = DEFAULT_RULE.chains,
  labels = defaultLevelLabels(10),
) {
  const ordered = [],
    done = new Set();
  for (const chain of chains) {
    if (!chain.some(k => changes[k] !== undefined)) continue;
    const final = chain.map(k => changes[k] ?? current[k]);
    for (let i = 1; i < chain.length; i++)
      if (Number.isFinite(final[i - 1]) && Number.isFinite(final[i]) && final[i - 1] >= final[i])
        return {
          error: `Die Schwelle für ${labels[i]} muss kleiner als ${labels[i + 1]} sein.`,
          pair: [chain[i - 1], chain[i]],
        };
    const changed = chain.filter(k => changes[k] !== undefined);
    const down = changed.filter(k => changes[k] < current[k]);
    const up = changed.filter(k => !(changes[k] < current[k])).reverse();
    for (const k of [...down, ...up]) {
      ordered.push(k);
      done.add(k);
    }
  }
  for (const k of Object.keys(changes)) if (!done.has(k)) ordered.push(k);
  return {order: ordered};
}

/**
 * 3.0/3.1: Anzeige des Raumklimas aus snapshot.climate – Werte als Text, die drei Zustände mit Ton.
 * @param {any} c snapshot.climate (null bei altem Backend)
 */
export function climateView(c) {
  const val = (m, d) => (m && m.status === 'valid' && Number.isFinite(m.value) ? num(m.value, d) : '—');
  const tone = {
    Stabil: 'ok',
    Aufwärmen: 'info',
    'Restwärme unbekannt': 'warn',
    Fehler: 'crit',
    gut: 'ok',
    eingeschränkt: 'warn',
    unbekannt: 'crit',
    kalibriert: 'ok',
    vorläufig: 'warn',
  };
  const states = c?.firmware
    ? [
        ['Betrieb', c.operation],
        ['Messqualität', c.quality],
        ['Kalibrierung', c.calibration],
      ]
        .filter(([, v]) => typeof v === 'string')
        .map(([label, value]) => ({label, value, tone: tone[value] ?? 'info'}))
    : [];
  return {
    firmware: c?.firmware ?? null,
    corrected: Boolean(c?.corrected),
    room: val(c?.room, 1),
    raw: val(c?.raw, 1),
    selfHeat: val(c?.selfHeat, 2),
    humidity: val(c?.humidity, 0),
    trust: typeof c?.trust === 'number' ? c.trust : 1,
    states,
  };
}

/**
 * 3.2: Tabelle „aufgezeichnet gegen Wiedergabe“ aus /api/workouts/:id/fan.
 * @param {any} r
 */
export function fanEvalView(r) {
  const NAMES = {klassisch: 'Klassisch', smart: 'Smart Auto'};
  const cols = [
    ['aufgezeichnet', r.recorded],
    ...Object.entries(r.replay ?? {}).map(([k, m]) => [`${NAMES[k] ?? k} (Wiedergabe)`, m]),
  ];
  const levelNames = [...new Set(cols.flatMap(([, m]) => Object.keys(m?.secondsPerLevel ?? {})))].sort(
    (a, b) =>
      a === 'Aus'
        ? -1
        : b === 'Aus'
          ? 1
          : a === 'unbekannt'
            ? 1
            : b === 'unbekannt'
              ? -1
              : a.localeCompare(b, 'de'),
  );
  const min = s => (typeof s === 'number' ? `${num(s / 60, s < 600 ? 1 : 0)} min` : '—');
  const rows = [
    ['Stufenwechsel', ...cols.map(([, m]) => String(m?.changes ?? '—'))],
    ['Sofortige Rückwechsel (< 60 s)', ...cols.map(([, m]) => String(m?.quickReversals ?? '—'))],
    [
      'Reaktion auf Intervalle',
      ...cols.map(([, m]) =>
        !m?.intervals
          ? 'keine Intervalle'
          : m.reactionSeconds === null
            ? `keine (${m.intervals}×)`
            : `Ø ${m.reactionSeconds} s · ${m.intervals - m.intervalsWithoutReaction}/${m.intervals}`,
      ),
    ],
    ...levelNames.map(l => [`Zeit ${l}`, ...cols.map(([, m]) => min(m?.secondsPerLevel?.[l]))]),
  ];
  const ALG = {klassisch: 'Klassisch', smart: 'Smart Auto', manuell: 'Manuell', simulation: 'Simulation'};
  return {
    meta: r.algorithm
      ? `${ALG[r.algorithm] ?? r.algorithm}${r.version ? ` · SMART RAD ${r.version}` : ''}`
      : 'vor 3.2 aufgezeichnet',
    columns: cols.map(([name]) => name),
    rows,
    note: `${r.note}. Die Wiedergabe rechnet die Fahrt nach, ohne etwas zu senden; „aufgezeichnet“ sind die gesendeten (oder simulierten) Stufen.`,
  };
}

/** 4.5: geschätztes Empfinden als Wort. @type {Record<string, string>} */
const FEEL = {kühl: 'eher kühl', angenehm: 'angenehm', warm: 'eher warm'};

/**
 * 3.3: Anzeige von Smart Auto aus control (Server-Sicht). Reine Funktion, damit testbar.
 * @param {any} c control aus dem Snapshot
 */
export function smartPanelView(c) {
  const s = c?.smart ?? null;
  if (!s) return null;
  const active = c.algorithm === 'smart';
  const running = c.mode !== 'Manuell';
  const pct = typeof s.demand === 'number' ? Math.round(s.demand) : null;
  const fanText = fanStateText(s);
  const badge = !s.available
    ? {tone: 'idle', text: 'nur mit drei Stufen'}
    : active
      ? {tone: running ? 'ok' : 'info', text: running ? `regelt · ${s.phase ?? '—'}` : 'gewählt'}
      : {tone: 'idle', text: running ? 'rechnet im Schatten mit' : 'Schatten'};
  /** @type {[string, string][]} */
  const facts = [
    ['Belastung', typeof s.load === 'number' ? `${Math.round(s.load)} %` : '—'],
    ['Smart Auto will', s.level ?? '—'],
    active
      ? ['Klassisch würde', c.shadowLevel ?? '—']
      : ['Klassisch sendet', (c.mode === 'Simulation' ? c.simLevel : c.sentLevel) ?? '—'],
    ['Lüfter', fanText],
  ];
  // 4.1: woraus der Kühlbedarf besteht – Raum (kalt −, warm +), Wärmestau langer Fahrten, Mindestwind.
  const pp = (/** @type {number} */ v) => `${v > 0 ? '+' : ''}${v} %`;
  if (typeof s.room === 'number' && Math.round(s.room) !== 0) facts.push(['Raum', pp(Math.round(s.room))]);
  if (typeof s.heat === 'number' && Math.round(s.heat) >= 1)
    facts.push(['Wärmestau', pp(Math.round(s.heat))]);
  // 4.5: Körpermodell – auskühlen im Wind, Puls-Drift als Hitzezeichen, gelernte Rückmeldungen, Empfinden.
  if (typeof s.heat === 'number' && Math.round(s.heat) <= -1)
    facts.push(['Auskühlung', pp(Math.round(s.heat))]);
  if (typeof s.drift === 'number' && Math.round(s.drift) >= 1)
    facts.push(['Puls-Drift', pp(Math.round(s.drift))]);
  if (typeof s.learned === 'number' && Math.round(s.learned) !== 0)
    facts.push(['Gelernt', pp(Math.round(s.learned))]);
  if (s.warmFloor) facts.push(['Mindestwind', 'warmer Raum: mindestens I']);
  if (s.warmupLeftSeconds > 0) facts.push(['Aufwärmen', `noch ${Math.ceil(s.warmupLeftSeconds / 60)} min`]);
  if (s.next) facts.push(['Nächster Wechsel', `${s.next.level} in ${s.next.inSeconds} s`]);
  else if (running && s.outlook)
    facts.push(['Wenn du so weiterfährst', `${s.outlook.level} in etwa ${s.outlook.inMinutes} min`]);
  if (running && s.feel) facts.push(['Dir ist vermutlich', FEEL[s.feel] ?? s.feel]);
  if (s.comfort)
    facts.push(['Gemeldet', `${s.comfort.label}${s.comfort.bias ? ` (${pp(s.comfort.bias)})` : ''}`]);
  const missing = Math.max(0, s.shadowRequired - s.shadowMinutes);
  const selfStart = s.autoSuppressed
    ? 'Selbststart pausiert bis Fahrtende.'
    : 'Startet von selbst, sobald du 30 s fährst; stoppt nach 5 min Stillstand.';
  const powerText = !c.powerButton
    ? 'Ein/Aus von Hand (ohne Power-Taste).'
    : s.autoPower === false
      ? 'Ein/Aus nur als Empfehlung.'
      : s.levelStarts || s.fanPower === 'an' || s.fanPower === 'aus'
        ? 'Smart Auto schaltet den Lüfter selbst ein und aus.'
        : 'Lüfterzustand unbekannt – bitte „an“ oder „aus“ angeben.';
  const hint = !s.available
    ? 'Smart Auto ist für „Aus + drei Stufen“ gebaut; mit anderer Stufenzahl bleibt „Klassisch“.'
    : active
      ? `${s.autoStarted ? 'Von selbst gestartet, stoppt nach 5 min Stillstand. ' : !running && s.autoArm ? `${selfStart} ` : ''}${powerText}`
      : s.released
        ? s.autoArm
          ? `${selfStart} Wechsel zwischen Smart Auto und Klassisch geht jederzeit.`
          : 'Freigegeben – „Smart Auto“ wählen, dann die Automatik starten.'
        : missing > 0
          ? `Noch ${missing} min Schattenbetrieb (Automatik oder Simulation mit „Klassisch“), dann kann Smart Auto freigegeben werden.`
          : 'Schattenbetrieb erfüllt – Smart Auto kann freigegeben werden.';
  return {
    badge,
    demand: pct === null ? '—' : `${pct} %`,
    bar: pct ?? 0,
    reason: s.reason ?? (running ? '' : 'Rechnet, sobald du fährst.'),
    recommendation: s.recommendation
      ? {
          text: s.recommendation.text,
          action: s.recommendation.kind === 'power_on' ? 'fan_power_on' : 'fan_power_off',
          label: s.recommendation.kind === 'power_on' ? 'Lüfter einschalten' : 'Lüfter ausschalten',
        }
      : null,
    facts,
    boostLeft: s.boostLeftSeconds,
    bias: s.personalBias,
    hint,
    active,
    // Freigegeben: Wechsel auch während der Fahrt (Stufe und Aufwärmen bleiben); sonst erst nach der Fahrt.
    canChoose: s.available && (s.released || !running),
    canStartOff: active && !running,
    autoPower: Boolean(c.powerButton) && s.autoPower !== false,
    fanPower: s.fanPower ?? 'unbekannt',
    fanUnknown: Boolean(c.powerButton) && !s.levelStarts && s.fanPower !== 'an' && s.fanPower !== 'aus',
    suppressed: Boolean(s.autoSuppressed),
  };
}

/**
 * Lüfterzustand mit Herkunft: „an · von Smart Auto, 18:05“, „aus · von dir“, „unbekannt“.
 * @param {any} s control.smart
 */
export function fanStateText(s) {
  const state = {an: 'an', aus: 'aus', unbekannt: 'unbekannt'}[s?.fanPower] ?? '—';
  if (state !== 'an' && state !== 'aus') return state;
  const who = {Automatik: 'von Smart Auto', Nutzer: 'von dir', Annahme: 'angenommen'}[s.fanPowerSource] ?? '';
  const at =
    s.fanPowerAt && Number.isFinite(Date.parse(s.fanPowerAt)) ? clockTime(Date.parse(s.fanPowerAt)) : '';
  const tail = [who, at].filter(Boolean).join(', ');
  return tail ? `${state} · ${tail}` : state;
}

/**
 * 3.4: Kühlleiste (Fahrbildschirm/Cockpit). Zeigt, was angefordert ist – der Lüfter meldet nichts zurück.
 * @param {any} c control aus dem Snapshot
 * @param {boolean} [fanPresent]
 */
export function coolbarView(c, fanPresent = true) {
  if (!c || !fanPresent) return null;
  const s = c.smart ?? null;
  const smart = c.algorithm === 'smart' && s;
  const running = c.mode !== 'Manuell';
  const sim = c.mode === 'Simulation';
  const boostLeft = s?.boostLeftSeconds ?? 0;
  const stageLabel = smart && running ? s.level : sim ? c.simLevel : c.sentLevel;
  const stage = stageLabel ? (stageLabel === 'Aus' ? 'Aus' : shortLevel(stageLabel)) : '—';
  const note = !running
    ? 'manuell'
    : sim
      ? 'simuliert'
      : s?.powerBusy
        ? 'Lüfter wird geschaltet'
        : smart && s.fanPower === 'aus'
          ? 'angefordert · Lüfter aus'
          : smart
            ? 'angefordert'
            : 'gesendet';
  const pct = smart && typeof s.demand === 'number' ? Math.max(0, Math.min(100, Math.round(s.demand))) : null;
  const meta = [];
  if (running) meta.push(smart ? 'Smart Auto' : 'Automatik (Klassisch)');
  // Der Grund vom Server nennt Kühlbedarf und nächste Stufe meist schon – dann nicht wiederholen.
  const said = String(s?.reason ?? '');
  if (smart && pct !== null && !said.includes('Kühlbedarf')) meta.push(`Kühlbedarf ${pct} %`);
  if (smart && s.next && !said.includes('→'))
    meta.push(`→ ${shortLevel(s.next.level) || s.next.level} in ${s.next.inSeconds} s`);
  else if (smart && running && !s.next && s.outlook)
    meta.push(`so weiter: ${shortLevel(s.outlook.level) || s.outlook.level} in ~${s.outlook.inMinutes} min`);
  // Der Grund nennt eine frische Rückmeldung schon („Zu warm“ gemeldet …).
  if (s?.comfort && !said.includes('gemeldet')) meta.push(`Komfort: ${s.comfort.label}`);
  if (boostLeft > 0) meta.push(`Boost ${boostLeft} s`);
  // 4.5: „zu warm“ gemeldet, Lüfter gilt als an: Weht trotzdem nichts, steht er wohl doch.
  const askFan = Boolean(running && c.powerButton && s?.askFan && !s.powerBusy);
  if (askFan) meta.push('Kein Wind? „Lüfter ist aus“ antippen');
  const warming = Boolean(smart && running && s.warmupLeftSeconds > 0);
  const show = [];
  if (running) {
    if (warming) show.push('cooling_now');
    show.push('comfort_cold', 'comfort_ok', 'comfort_warm');
    show.push(boostLeft > 0 ? 'boost_stop' : 'boost_start');
    // Zustand unbekannt (Fernbedienung, Fehlschlag): kurze Angabe, dann schaltet die Automatik wieder selbst.
    // Schaltet eine Stufentaste ein (4.5), braucht es die Angabe nicht.
    if (c.powerButton && s && !s.levelStarts && s.fanPower !== 'an' && s.fanPower !== 'aus' && !s.powerBusy)
      show.push('fan_state_on', 'fan_state_off');
    else if (askFan) show.push('fan_state_off');
  }
  return {
    tone: !running ? 'idle' : warming ? 'info' : boostLeft > 0 ? 'warn' : 'ok',
    stage,
    note,
    bar: pct,
    reason: running ? ((smart ? s.reason : c.reason) ?? '') : 'Automatik aus',
    meta: meta.join(' · '),
    recommendation:
      smart && running && s.recommendation
        ? {
            text: s.recommendation.text,
            action: s.recommendation.kind === 'power_on' ? 'fan_power_on' : 'fan_power_off',
            label: s.recommendation.kind === 'power_on' ? 'Lüfter einschalten' : 'Lüfter ausschalten',
          }
        : null,
    show,
    boostLeft,
  };
}

/**
 * 4.5: Wärme-Feld im Vollbild: geschätztes Empfinden (oder was gerade gemeldet wurde) und was als Nächstes kommt.
 * null ohne Lüftersteuerung.
 * @param {any} c control aus dem Snapshot
 * @param {boolean} [fanPresent]
 * @returns {{label: string, title: string, sub: string, tone: 'kühl' | 'angenehm' | 'warm' | null, buttons: boolean, pressed: string | null} | null}
 */
export function warmthView(c, fanPresent = true) {
  if (!c || !fanPresent) return null;
  const s = c.smart ?? null;
  const running = c.mode !== 'Manuell';
  const guess = 'Dir ist vermutlich';
  if (!running)
    return {
      label: guess,
      title: '—',
      sub: s?.autoArm && !s.autoSuppressed ? 'Automatik startet beim Losfahren' : 'Automatik aus',
      tone: null,
      buttons: false,
      pressed: null,
    };
  const smart = c.algorithm === 'smart' && s;
  const short = (/** @type {string} */ l) => (l === 'Aus' ? 'Aus' : shortLevel(l) || l);
  const next = !smart
    ? ''
    : s.next
      ? `${short(s.next.level)} in ${s.next.inSeconds} s`
      : s.outlook
        ? `so weiter: ${short(s.outlook.level)} in ~${s.outlook.inMinutes} min`
        : s.warmupLeftSeconds > 0
          ? 'wärmt noch ohne Wind auf'
          : s.feel && s.level
            ? s.level === 'Aus'
              ? 'Lüfter bleibt vorerst aus'
              : `bleibt vorerst bei ${short(s.level)}`
            : '';
  // Gerade gemeldet: das eigene Wort zählt mehr als die Schätzung.
  if (s?.comfort?.fresh) {
    const cold = s.comfort.label === 'zu kalt';
    return {
      label: 'Gemeldet',
      title: s.comfort.label,
      sub: next,
      tone: cold ? 'kühl' : 'warm',
      buttons: true,
      pressed: cold ? 'comfort_cold' : 'comfort_warm',
    };
  }
  return {
    label: guess,
    title: (smart && s.feel && FEEL[s.feel]) || '—',
    sub: next,
    tone: (smart && s.feel) || null,
    buttons: true,
    pressed: null,
  };
}

// ---------- 4.2: FTP-Schätzung und FTP-Test ----------
const DATE_SHORT = new Intl.DateTimeFormat('de-DE', {day: 'numeric', month: 'numeric'});
/** @param {number} ts */
const dateShort = ts => (Number.isFinite(ts) ? DATE_SHORT.format(new Date(ts)) : '—');

/**
 * Karte „FTP“ (Verlauf, Profil, nach der Fahrt). data = Antwort von GET /api/athlete/ftp-estimate.
 * @param {any} data
 * @returns {null | {
 *   ftp: number, estimate: string | null, source: string | null,
 *   proposal: null | {kind: 'raise' | 'lower', watts: number, text: string, why: string, accept: string},
 *   stale: string | null, history: {date: string, watts: string, source: string}[],
 * }}
 */
export function ftpCardView(data) {
  if (!data || !Number.isFinite(data.ftp)) return null;
  const e = data.estimate;
  const source = e
    ? `aus ${e.effortWatts} W über ${e.label} am ${dateShort(e.at)}${e.factor !== 1 ? ` (× ${String(e.factor).replace('.', ',')})` : ''}`
    : null;
  const p = data.proposal;
  let proposal = null;
  if (p) {
    const why =
      p.source === 'test' && p.test
        ? `FTP-Test am ${dateShort(p.test.at)}: Ø ${p.test.testWatts} W × 0,95`
        : (source ?? '');
    proposal = {
      kind: p.kind,
      watts: p.watts,
      text:
        p.kind === 'raise'
          ? `Deine FTP liegt wohl bei ${p.watts} W statt ${p.from} W`
          : `Der Test ergibt ${p.watts} W statt ${p.from} W`,
      why,
      accept: `Auf ${p.watts} W setzen`,
    };
  }
  return {
    ftp: data.ftp,
    estimate: e ? `geschätzt ${e.watts} W` : null,
    source,
    proposal,
    stale: data.stale ? 'FTP seit 6 Wochen ungeprüft – Test fahren?' : null,
    history: (data.history ?? [])
      .slice(-5)
      .reverse()
      .map((/** @type {any} */ h) => ({
        date: dateShort(h.at),
        watts: `${h.ftp} W`,
        source: h.source === 'Start' ? 'Ausgangswert' : h.source,
      })),
  };
}

/**
 * Anzeige des laufenden FTP-Tests (aus dem Live-Strom: snap.training.ftpTest).
 * @param {any} t
 * @returns {null | {label: string, sub: string | null, left: string, hint: string, next: string | null,
 *   step: string, result: string | null, tone: string, testing: boolean}}
 */
export function ftpTestView(t) {
  if (!t || typeof t.label !== 'string') return null;
  const r = t.result;
  let result = null,
    tone = 'info';
  if (r && 'invalid' in r) {
    result = `Test ungültig: ${r.invalid}`;
    tone = 'warn';
  } else if (r && Number.isFinite(r.testWatts)) {
    result = `Test: Ø ${r.testWatts} W → FTP ≈ ${r.ftp} W`;
    tone = 'ok';
  }
  return {
    label: t.label,
    sub: t.sub ?? null,
    left: Number.isFinite(t.leftSeconds) ? duration(t.leftSeconds * 1000) : '',
    hint: t.hint ?? '',
    next: t.next ? `Danach: ${t.next}` : null,
    step: `${(t.index ?? 0) + 1}/${t.count ?? 5}`,
    result,
    tone: t.key === 'test' ? 'hot' : tone,
    testing: t.key === 'test',
  };
}

/** 4.3: Zustände der Heizung (Hütte vorheizen). */
const HEAT_STATE = {
  off: {state: 'Aus', tone: 'info'},
  planned: {state: 'Geplant', tone: 'info'},
  heating: {state: 'Heizt', tone: 'hot'},
  warm: {state: 'Warm', tone: 'ok'},
  ride: {state: 'Heizt in der Fahrt', tone: 'hot'},
};

/**
 * Anzeige der Heizung (aus dem Live-Strom: snap.training.heater).
 * @param {any} v
 * @returns {null | {phase: string, name: string, state: string, tone: string, active: boolean,
 *   room: string, target: number, line: string, when: string | null, energy: string | null,
 *   power: string | null, last: {text: string, tone: string} | null, error: string | null}}
 */
export function heaterView(v) {
  if (!v || v.configured !== true) return null;
  const phase = typeof v.phase === 'string' && v.phase in HEAT_STATE ? v.phase : 'off';
  const s = /** @type {Record<string, {state: string, tone: string}>} */ (HEAT_STATE)[phase];
  const active = phase !== 'off';
  const room = Number.isFinite(v.room) ? num(v.room, 1) : '—';
  const target = Number.isFinite(v.target) ? v.target : 15;
  const power =
    v.on === true && Number.isFinite(v.watts) ? `${Math.round(v.watts)} W` : v.on === false ? 'aus' : null;
  let when = null;
  if (phase === 'planned' && Number.isFinite(v.readyAt))
    when = `${Number.isFinite(v.startAt) ? `Start ~${clockTime(v.startAt)} · ` : ''}warm um ${clockTime(v.readyAt)}`;
  else if (phase === 'heating' && Number.isFinite(v.warmAt)) when = `warm um ~${clockTime(v.warmAt)}`;
  else if (phase === 'warm' && Number.isFinite(v.holdUntil)) when = `hält bis ${clockTime(v.holdUntil)}`;
  else if (phase === 'ride') when = 'aus, sobald der Lüfter läuft';
  const energy =
    active && v.startedAt !== null && Number.isFinite(v.wh)
      ? `${num(v.wh / 1000, 2)} kWh${Number.isFinite(v.costEur) ? ` · ${num(v.costEur, 2)} €` : ''}`
      : null;
  return {
    phase,
    name: typeof v.name === 'string' ? v.name : 'Heizung',
    state: v.paused ? 'Pause' : s.state,
    tone: v.paused ? 'warn' : s.tone,
    active,
    room,
    target,
    line: v.paused
      ? 'Keine verlässliche Raumtemperatur – Heizung aus, bis Werte da sind'
      : `${room} °C → ${num(target, 1)} °C${power && active ? ` · ${power}` : ''}`,
    when,
    energy,
    power,
    last:
      !active && v.last && typeof v.last.message === 'string'
        ? {
            text: `${clockTime(v.last.at)} · ${v.last.message}${v.last.wh > 0 ? ` · ${num(v.last.wh / 1000, 2)} kWh` : ''}${Number.isFinite(v.last.costEur) && v.last.costEur > 0 ? ` · ${num(v.last.costEur, 2)} €` : ''}`,
            tone: v.last.tone === 'crit' ? 'crit' : v.last.tone === 'warn' ? 'warn' : 'info',
          }
        : null,
    error: typeof v.error === 'string' ? v.error : null,
  };
}

/**
 * Nächster Zeitpunkt zu „HH:MM“ (heute oder morgen), in Ortszeit des Browsers.
 * @param {string} hhmm
 * @param {number} [now]
 * @returns {number | null}
 */
export function nextClockTime(hhmm, now = Date.now()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ---------- 4.4: Strava ----------
/** Nur Links zu einer Strava-Aktivität (die Seite öffnet nichts anderes in einem neuen Fenster). */
const STRAVA_ACTIVITY = /^https:\/\/www\.strava\.com\/activities\/\d{1,20}$/;

/**
 * Einstellungsseite: eingerichtet, verbunden, Kopfzeile und Fakten. Das Secret sieht die Seite nie.
 * @param {any} info Antwort von GET /api/strava
 * @param {string} domain Callback-Domain (Host, mit dem die Seite geöffnet ist)
 * @returns {{configured: boolean, connected: boolean, canUpload: boolean, meta: string, facts: [string, string][]}}
 */
export function stravaSetupView(info, domain) {
  const configured = info?.configured === true;
  const connected = configured && info?.connected === true;
  const canUpload = connected && info?.canUpload !== false;
  /** @type {[string, string][]} */
  const facts = configured
    ? [
        ['Client-ID', String(info.clientId ?? '—')],
        ['Callback-Domain', domain],
        [
          'Konto',
          connected
            ? typeof info.athlete === 'string' && info.athlete
              ? info.athlete
              : 'verbunden'
            : 'nicht verbunden',
        ],
      ]
    : [];
  if (connected && !canUpload) facts.push(['Berechtigung', 'Hochladen fehlt – neu verbinden']);
  return {
    configured,
    connected,
    canUpload,
    meta: connected ? 'verbunden' : configured ? 'nicht verbunden' : 'nicht eingerichtet',
    facts,
  };
}

/**
 * Abschnitt „Strava“ einer Fahrt: was zu tun ist und was angezeigt wird.
 * `stale`: „verarbeitet noch“ seit über 10 min – Zurücksetzen anbieten.
 * @param {{info: any, upload: any, running: boolean, now?: number}} s
 * @returns {{mode: 'running' | 'setup' | 'form' | 'processing' | 'done', text: string, tone: '' | 'info' | 'ok' | 'warn', url: string | null, stale?: boolean}}
 */
export function stravaUploadView({info, upload, running, now = Date.now()}) {
  if (running)
    return {mode: 'running', text: 'Hochladen geht nach dem Beenden der Fahrt.', tone: 'info', url: null};
  const st = upload?.status;
  const url = typeof upload?.url === 'string' && STRAVA_ACTIVITY.test(upload.url) ? upload.url : null;
  if (st === 'done') return {mode: 'done', text: 'Auf Strava hochgeladen.', tone: 'ok', url};
  if (info?.configured !== true || info?.connected !== true)
    return {mode: 'setup', text: 'Noch nicht mit Strava verbunden.', tone: '', url: null};
  if (info.canUpload === false)
    return {
      mode: 'setup',
      text: 'Strava erlaubt das Hochladen nicht – in den Einstellungen neu verbinden.',
      tone: 'warn',
      url: null,
    };
  if (st === 'processing') {
    const stale = typeof upload.at === 'number' && now - upload.at > 10 * 60_000;
    return {
      mode: 'processing',
      text: stale
        ? 'Strava meldet sich nicht – „Status prüfen“ oder zurücksetzen und neu hochladen.'
        : 'Strava verarbeitet die Fahrt noch …',
      tone: stale ? 'warn' : 'info',
      url: null,
      stale,
    };
  }
  if (st === 'failed')
    return {
      mode: 'form',
      text: `Letzter Versuch: ${typeof upload.error === 'string' && upload.error ? upload.error : 'fehlgeschlagen'}`,
      tone: 'warn',
      url: null,
    };
  return {mode: 'form', text: '', tone: '', url: null};
}

/** Intensität einer Fahrt aus dem IF (NP/FTP): Wort und Symbol für den Strava-Namen. */
const STRAVA_INTENSITY = /** @type {const} */ ([
  [0.6, 'Locker', '🌿'],
  [0.75, 'Grundlage', '🚴'],
  [0.85, 'Tempo', '⚡'],
  [0.95, 'Sweet Spot', '🔥'],
  [1.05, 'Schwelle', '🔥'],
  [Infinity, 'Vollgas', '💥'],
]);
/** Standardtitel einer Fahrt (WorkoutStore.start): dann schlägt SMART RAD einen eigenen Namen vor. */
const DEFAULT_RIDE_TITLES = new Set(['', 'indoor cycling']);

/**
 * Vorschlag für Name und Beschreibung beim Hochladen – kurz und mit dem, was Strava selbst nicht zeigt.
 * Name: eigener Titel bleibt; sonst Tageszeit und Intensität („🔥 Abendrunde · Sweet Spot“), beim FTP-Test das Ergebnis.
 * Beschreibung: Notizen, dann ein kurzer Block mit normalen Werten (Zeit, Leistung, Puls, Trittfrequenz, kcal, Raum).
 * @param {any} w Fahrt (title, notes, started_at, ftp_test)
 * @param {any[]} points Messpunkte (temperature, humidity)
 * @param {any} [stats] Auswertung (normalizedPower, intensityFactor, tss, normalizedPowerReliable, avgPower)
 */
export function stravaDefaults(w, points, stats = null) {
  const num = (/** @type {unknown} */ v) => typeof v === 'number' && Number.isFinite(v);
  const reliable =
    stats?.normalizedPowerReliable === true && num(stats?.intensityFactor) && stats.intensityFactor > 0;
  const test = num(w?.ftp_test) && w.ftp_test > 0 ? Math.round(w.ftp_test) : null;
  // Name
  const own = typeof w?.title === 'string' ? w.title.trim() : '';
  let name;
  if (!DEFAULT_RIDE_TITLES.has(own.toLowerCase())) name = own;
  else if (test) name = `🏁 FTP-Test · ${Math.round(test * 0.95)} W FTP`;
  else {
    const hour = num(w?.started_at) ? new Date(w.started_at).getHours() : null;
    const daytime =
      hour === null
        ? 'Indoor-Fahrt'
        : hour >= 5 && hour < 11
          ? 'Morgenrunde'
          : hour >= 11 && hour < 14
            ? 'Mittagsrunde'
            : hour >= 14 && hour < 18
              ? 'Nachmittagsrunde'
              : hour >= 18 && hour < 23
                ? 'Abendrunde'
                : 'Nachtrunde';
    const level = reliable ? STRAVA_INTENSITY.find(([max]) => stats.intensityFactor < max) : null;
    name = level ? `${level[2]} ${daytime} · ${level[1]}` : `🚴 ${daytime} auf der Rolle`;
  }
  // Beschreibung: normale Werte, je drei in einer Zeile
  const facts = rideFacts(points, stats);
  const items = facts.map(f => `${f.emoji} ${f.prefix}${f.value} ${f.unit}`);
  /** @type {string[]} */
  const lines = [];
  if (test) lines.push(`🏁 FTP-Test: 20 min mit ${test} W → FTP ${Math.round(test * 0.95)} W`);
  for (let i = 0; i < items.length; i += 3) lines.push(items.slice(i, i + 3).join(' · '));
  if (lines.length) lines.push('Gefahren mit SMART RAD 🚴');
  const notes = typeof w?.notes === 'string' ? w.notes.trim() : '';
  const description = [notes, lines.join('\n')].filter(Boolean).join('\n\n').slice(0, 1000);
  return {name: name.slice(0, 120), description};
}

/**
 * Normale Kennzahlen einer Fahrt für Strava-Text und -Bild (nur, was bekannt ist; Reihenfolge fest).
 * kcal ≈ geleistete Arbeit in kJ (übliche Faustregel, Wirkungsgrad ≈ 24 %).
 * @param {any[]} points Messpunkte (temperature)
 * @param {any} stats Auswertung (elapsedSeconds, avgPower, avgHeartRate, avgCadence, workKj)
 * @returns {{key: string, emoji: string, label: string, prefix: string, value: string, unit: string}[]}
 */
export function rideFacts(points, stats) {
  const num = (/** @type {unknown} */ v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  /** @type {{key: string, emoji: string, label: string, prefix: string, value: string, unit: string}[]} */
  const out = [];
  const secs = stats?.elapsedSeconds;
  if (num(secs)) {
    const min = Math.round(secs / 60);
    out.push(
      min >= 60
        ? {
            key: 'time',
            emoji: '⏱️',
            label: 'Zeit',
            prefix: '',
            value: `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`,
            unit: 'h',
          }
        : {key: 'time', emoji: '⏱️', label: 'Zeit', prefix: '', value: String(Math.max(1, min)), unit: 'min'},
    );
  }
  if (num(stats?.avgPower))
    out.push({
      key: 'power',
      emoji: '⚡',
      label: 'Ø Leistung',
      prefix: 'Ø ',
      value: String(Math.round(stats.avgPower)),
      unit: 'W',
    });
  if (num(stats?.avgHeartRate))
    out.push({
      key: 'hr',
      emoji: '❤️',
      label: 'Ø Puls',
      prefix: 'Ø ',
      value: String(Math.round(stats.avgHeartRate)),
      unit: 'bpm',
    });
  if (num(stats?.avgCadence))
    out.push({
      key: 'cadence',
      emoji: '🔄',
      label: 'Ø Trittfrequenz',
      prefix: 'Ø ',
      value: String(Math.round(stats.avgCadence)),
      unit: 'rpm',
    });
  if (num(stats?.workKj))
    out.push({
      key: 'kcal',
      emoji: '🔥',
      label: 'Kalorien',
      prefix: '',
      value: String(Math.round(stats.workKj)),
      unit: 'kcal',
    });
  const temps = (Array.isArray(points) ? points : [])
    .map(p => p?.temperature)
    .filter(v => typeof v === 'number' && Number.isFinite(v));
  if (temps.length) {
    const t = temps.reduce((s, x) => s + x, 0) / temps.length;
    out.push({
      key: 'temp',
      emoji: '🌡️',
      label: 'Raum',
      prefix: '',
      value: t.toFixed(1).replace('.', ','),
      unit: '°C',
    });
  }
  return out;
}

/**
 * Bild zur Fahrt (für Strava zum Hinzufügen in der App): Titel, Datum, Leistungsverlauf, bis zu sechs Werte.
 * @param {any} w Fahrt (started_at)
 * @param {any[]} points Messpunkte (power)
 * @param {any} stats Auswertung
 * @param {string} title Name der Fahrt
 */
export function stravaCardModel(w, points, stats, title) {
  const at = typeof w?.started_at === 'number' ? new Date(w.started_at) : null;
  const date = at
    ? `${at.toLocaleDateString('de-DE', {weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric'})} · ${at.toLocaleTimeString('de-DE', {hour: '2-digit', minute: '2-digit'})}`
    : '';
  const list = Array.isArray(points) ? points : [];
  // Leistung in höchstens 120 Abschnitte gemittelt (Lücken = null)
  const n = Math.min(120, list.length);
  /** @type {(number | null)[]} */
  const series = [];
  for (let i = 0; i < n; i++) {
    const part = list.slice(Math.floor((i * list.length) / n), Math.floor(((i + 1) * list.length) / n));
    const v = part.map(p => p?.power).filter(x => typeof x === 'number' && Number.isFinite(x) && x >= 0);
    series.push(v.length ? v.reduce((s, x) => s + x, 0) / v.length : null);
  }
  const known = /** @type {number[]} */ (series.filter(v => v !== null));
  return {
    title: String(title ?? '').trim() || 'Indoor-Fahrt',
    date,
    tiles: rideFacts(points, stats).slice(0, 6),
    series: known.length >= 2 ? series : [],
    max: known.reduce((a, v) => (v > a ? v : a), 0),
    fileName: `smart-rad-${at ? `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}` : 'fahrt'}.png`,
  };
}
