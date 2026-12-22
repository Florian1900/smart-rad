// @ts-check
// 4.0: reine Funktionen für die Einstellungsseiten (ohne DOM, in tests/ui-settings.test.js geprüft).
import {num, clockTime} from './core.js';

/**
 * Prüft das Athletenprofil wie der Server (POST /api/athlete). Leere Pflichtfelder kommen als NaN.
 * @param {{ftp: number | null, weightKg: number | null, hrMax: number | null}} v
 * @returns {{ftp?: string, weightKg?: string, hrMax?: string}} Fehlertext je Feld; leer = gültig
 */
export function athleteErrors({ftp, weightKg, hrMax}) {
  /** @type {{ftp?: string, weightKg?: string, hrMax?: string}} */
  const e = {};
  if (ftp === null || !Number.isInteger(ftp) || ftp < 70 || ftp > 600) e.ftp = 'Ganze Zahl von 70 bis 600 W';
  if (weightKg === null || !Number.isFinite(weightKg) || weightKg < 30 || weightKg > 250)
    e.weightKg = '30 bis 250 kg';
  if (hrMax !== null && (!Number.isInteger(hrMax) || hrMax < 120 || hrMax > 230))
    e.hrMax = '120 bis 230 bpm oder leer';
  return e;
}

/**
 * Tabellenzeilen der Leistungszonen.
 * @param {{n: number, name: string, min: number, max: number | null}[]} ranges aus zoneRanges(ftp)
 * @param {number} weightKg
 */
export function powerZoneRows(ranges, weightKg) {
  const wkg = (/** @type {number} */ w) => num(w / weightKg, 2);
  return ranges.map(z => ({
    z: z.n,
    label: String(z.n),
    cells: [
      z.name,
      z.max === null ? `ab ${z.min}` : z.n === 1 ? `bis ${z.max}` : `${z.min}–${z.max}`,
      z.max === null ? `ab ${wkg(z.min)}` : z.n === 1 ? `bis ${wkg(z.max)}` : `${wkg(z.min)}–${wkg(z.max)}`,
    ],
  }));
}

/** HF-Zone → Farbe der Leistungszone (5 HF-Zonen auf 7 Farben verteilt). */
export const HR_ZONE_COLOR = [1, 2, 3, 5, 6];
const HR_SHARE = ['unter 60 %', '60–70 %', '70–80 %', '80–90 %', 'ab 90 %'];

/**
 * Tabellenzeilen der Herzfrequenzzonen.
 * @param {{n: number, name: string, min: number, max: number | null}[]} ranges aus hrZoneRanges(hrMax)
 */
export function hrZoneRows(ranges) {
  return ranges.map((z, i) => ({
    z: HR_ZONE_COLOR[i],
    label: String(z.n),
    cells: [
      z.name,
      z.max === null ? `ab ${z.min}` : z.n === 1 ? `bis ${z.max}` : `${z.min}–${z.max}`,
      HR_SHARE[i],
    ],
  }));
}

/**
 * Dateiname für den Export der Einstellungen.
 * @param {string | undefined} exportedAt ISO-Zeit vom Server
 * @param {number} [now]
 */
export const exportFileName = (exportedAt, now = Date.now()) =>
  `smart-rad-einstellungen-${(typeof exportedAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(exportedAt) ? exportedAt : new Date(now).toISOString()).slice(0, 10)}.json`;

/** Höchstgröße einer Import-Datei (der Server nimmt ohnehin nur wenige KB an). */
export const IMPORT_MAX_BYTES = 200_000;

/**
 * Text der Import-Datei lesen und grob prüfen.
 * @param {string} raw
 * @param {number} size Bytes
 * @returns {{ok: true, data: any, summary: string} | {ok: false, error: string}}
 */
export function parseImport(raw, size) {
  if (size > IMPORT_MAX_BYTES) return {ok: false, error: 'Datei zu groß'};
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return {ok: false, error: 'Keine gültige JSON-Datei'};
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return {ok: false, error: 'Keine SMART-RAD-Einstellungsdatei'};
  const day = typeof data.exportedAt === 'string' ? data.exportedAt.slice(0, 10) : '?';
  return {ok: true, data, summary: `Datei vom ${day} (SMART RAD ${data.version ?? '?'}).`};
}

/**
 * Ergebnis des Imports als Satz.
 * @param {{done?: string[], skipped?: string[], note?: string}} r
 * @returns {{text: string, tone: 'ok' | 'warn'}}
 */
export function importResult(r) {
  const done = r.done ?? [],
    skipped = r.skipped ?? [];
  return {
    text: `Übernommen: ${done.join(', ') || 'nichts'}${skipped.length ? ` · übersprungen: ${skipped.join(', ')}` : ''}${r.note ? ` · ${r.note}` : ''}`,
    tone: skipped.length || !done.length ? 'warn' : 'ok',
  };
}

/**
 * Ereignisse dieses Browsers (neueste zuerst) als Zeilen.
 * @param {{at: number, text: string, tone?: string}[]} events
 */
export const eventRows = events =>
  (events ?? []).map(e => ({
    time: clockTime(e.at, {seconds: true}),
    text: e.text,
    tone: e.tone === 'crit' ? 'crit' : e.tone === 'warn' ? 'warn' : e.tone === 'ok' ? 'ok' : '',
  }));

/**
 * Rückmeldung eines Einstellungsblocks: Erfolg nur als Meldung (Toast); Fehler und Warnungen zusätzlich als
 * Zeile direkt am Block (bleibt bis zum nächsten Erfolg) – eine Statuszeile ganz unten sähe man am Handy nicht.
 * @param {string} msg
 * @param {'' | 'ok' | 'warn' | 'crit'} [tone]
 * @returns {{line: string, lineTone: '' | 'warn' | 'crit', toast: string, toastTone: string}}
 */
export function blockFeedback(msg, tone = '') {
  const bad = tone === 'crit' || tone === 'warn' ? tone : '';
  return {line: bad ? msg : '', lineTone: bad, toast: msg, toastTone: tone};
}

/**
 * Tastenkürzel eines Geräts; die Runden-Taste nur, wenn Runden eingeschaltet sind.
 * @param {string} device phone, tablet, desktop, tv
 * @param {{laps?: boolean}} [o]
 */
export function shortcutRows(device, {laps = true} = {}) {
  const rows = device === 'tv' ? SHORTCUTS.tv : device === 'desktop' ? SHORTCUTS.desktop : SHORTCUTS.touch;
  return laps ? rows : rows.filter(([, what]) => !what.startsWith('Runde'));
}

/** 4.5: Zeilen „Gelernt“ (Einstellungen → Kühlung). @param {any} learned @returns {[string, string][]} */
export function learnedRows(learned) {
  return (learned?.ranges ?? []).map((/** @type {any} */ r) => {
    const n = Math.round(r.shift);
    const what = n === 0 ? 'passt so' : n > 0 ? `früher Wind (+${n} %)` : `später Wind (−${-n} %)`;
    return [r.label, `${what} · ${r.count} ${r.count === 1 ? 'Rückmeldung' : 'Rückmeldungen'}`];
  });
}

/** Tastenkürzel je Gerät (für Einstellungen → Anzeige). */
export const SHORTCUTS = {
  desktop: [
    ['1 · 2 · 3', 'Fahren · Verlauf · Einstellungen'],
    ['F', 'Vollbild an und aus'],
    ['L', 'Runde (während der Aufzeichnung)'],
    ['Esc', 'Blatt, Dialog oder Vollbild schließen'],
  ],
  tv: [
    ['Pfeiltasten', 'Fokus bewegen'],
    ['OK', 'Auswählen'],
    ['Zurück', 'Eine Ebene zurück, Vollbild verlassen'],
    ['Play/Pause', 'Runde (während der Aufzeichnung)'],
  ],
  touch: [['Tippen', 'Alles ist direkt bedienbar; eine Tastatur kann F und Esc nutzen.']],
};

/**
 * Feldauswahl tauschen: Feld an Platz i setzen; steht es schon an anderer Stelle, tauschen die beiden.
 * @param {string[]} fields aktuelle Auswahl (fester Umfang)
 * @param {number} i
 * @param {string} key
 */
export function placeField(fields, i, key) {
  const out = [...fields];
  const j = out.indexOf(key);
  if (j === i) return out;
  if (j >= 0) out[j] = out[i];
  out[i] = key;
  return out;
}

/** Bereich einer Browser-Meldung (dataIssues) → Gerät der Server-Diagnose. */
const AREA_DEVICE = {sensor: 'sensor', fan: 'fan', kickr: 'trainer', hr: 'heartRate'};
const TONE_RANK = {crit: 0, warn: 1, info: 2};

/**
 * Probleme für „Probleme und Abhilfe“: Browser-Sicht (Strom, Aufzeichnung) und Server-Diagnose zusammen,
 * ohne Doppelungen (hat der Server einen Befund zum selben Gerät, entfällt die kürzere Browser-Meldung).
 * Schwerste zuerst.
 * @param {{level: string, area: string, text: string}[]} issues aus dataIssues()
 * @param {{id: string, tone: string, device: string, title: string, detail?: string, fixes?: string[]}[]} diagnosis
 * @param {boolean} [stale] Strom unterbrochen: Server-Befunde sind dann veraltet
 * @returns {{id: string, tone: 'crit' | 'warn' | 'info', title: string, detail: string, fixes: string[]}[]}
 */
export function problemList(issues, diagnosis, stale = false) {
  const server = stale ? [] : (diagnosis ?? []);
  const covered = new Set(server.map(p => p.device));
  /** @type {{id: string, tone: 'crit' | 'warn' | 'info', title: string, detail: string, fixes: string[]}[]} */
  const out = [];
  for (const i of issues ?? []) {
    const dev = AREA_DEVICE[/** @type {keyof typeof AREA_DEVICE} */ (i.area)];
    if (dev && covered.has(dev)) continue;
    const tone = i.level === 'crit' ? 'crit' : i.level === 'warn' ? 'warn' : 'info';
    out.push({
      id: `ui-${i.area}-${i.text}`,
      tone,
      title: i.text,
      detail: '',
      fixes:
        i.area === 'stream'
          ? ['Prüfen, ob der Server läuft und das Netz verbunden ist.', 'Seite neu laden.']
          : [],
    });
  }
  for (const p of server)
    out.push({
      id: p.id,
      tone: p.tone === 'crit' || p.tone === 'warn' ? p.tone : 'info',
      title: p.title,
      detail: p.detail ?? '',
      fixes: Array.isArray(p.fixes) ? p.fixes : [],
    });
  return out.sort((a, b) => TONE_RANK[a.tone] - TONE_RANK[b.tone]);
}

/** Grenze des persönlichen Reglers (wie PERSONAL_BIAS_LIMIT im Server). */
export const BIAS_LIMIT = 20;
/** @param {number} v */
export const clampBias = v => Math.max(-BIAS_LIMIT, Math.min(BIAS_LIMIT, Math.round(Number(v) || 0)));
/** „+5“, „0“, „−5“ (echtes Minuszeichen). @param {number} v */
export const biasLabel = v => (v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0');

/**
 * Gilt gerade eine Komfort-Rückmeldung? control.smart.comfort.label → Aktion des Knopfs („passt“ hebt sie auf).
 * @param {string | undefined} label
 */
export const comfortAction = label =>
  label === 'zu kalt' ? 'comfort_cold' : label === 'zu warm' ? 'comfort_warm' : null;

const SMART_KEY = {personalBias: 'Regler', warmupScale: 'Aufwärmen', profile: 'Profil'};

/**
 * Verlauf der Smart-Auto-Einstellungen (neueste zuerst) als Zeilen.
 * @param {{at: string, key: string, from: any, to: any, reason: string}[]} history
 */
export function smartHistoryRows(history) {
  return (history ?? []).map(e => {
    const t = Date.parse(e.at);
    const d = new Date(t);
    const time = Number.isFinite(t)
      ? `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}. ${clockTime(t)}`
      : '—';
    const fmt = (/** @type {any} */ v) =>
      e.key === 'personalBias' && Number.isFinite(v)
        ? biasLabel(v)
        : v === null || v === undefined
          ? '—'
          : String(v);
    const what = SMART_KEY[/** @type {keyof typeof SMART_KEY} */ (e.key)] ?? e.key;
    return {time, text: `${e.reason}: ${what} ${fmt(e.from)} → ${fmt(e.to)}`};
  });
}
