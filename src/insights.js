// @ts-check
// Trainingsübersicht für die Oberfläche (Umfang, Zonen, NP/TSS, Bestwerte).
// 4.0: Analyse-Zusammenfassung und Bestwerte je Einheit werden beim Beenden berechnet und in der Datenbank
// gespeichert (Tabelle workout_insights). Die Übersicht liest nur noch gespeicherte Werte; fehlende oder
// veraltete (andere HFmax, älterer Rechenstand) werden schrittweise nachgerechnet und gespeichert – zwischen
// zwei Fahrten bekommt die Ereignisschleife Luft, damit der 1-Hz-Takt einer laufenden Fahrt nie einfriert.

import {EFFORT_SECONDS, bestEfforts} from './public/shared/efforts.js';
import {FTP_SECONDS} from './ftp.js';

export {EFFORT_SECONDS, bestEfforts};

/**
 * Rechenstand der gespeicherten Übersichtswerte. Erhöhen, wenn sich Analyse oder Bestwerte ändern.
 * 2 (4.2): zusätzlich Bestwerte über 8, 20 und 60 min für die FTP-Schätzung (ftpEfforts).
 */
export const INSIGHT_VERSION = 2;

/** Wie lange die Werte der laufenden Einheit wiederverwendet werden (ms, monotone Uhr). */
export const LIVE_INSIGHT_MS = 30_000;

export const ANALYSIS_KEYS = /** @type {const} */ ([
  'elapsedSeconds',
  'validPowerSeconds',
  'coveragePercent',
  'workKj',
  'zoneSeconds',
  'avgPower',
  'avgHeartRate',
  'normalizedPower',
  'intensityFactor',
  'tss',
  'trainingMetricsStatus',
  'normalizedPowerReliable',
  'distanceKm',
  'hrZoneSeconds',
  'hrMax',
]);

/**
 * @typedef {{analysis: Record<string, any>, bestEfforts: ReturnType<typeof bestEfforts>,
 *   ftpEfforts: ReturnType<typeof bestEfforts>}} RideInsight
 */

/**
 * Übersichtswerte einer Einheit.
 * @param {Record<string, any> | null | undefined} stats Ergebnis von analyzeSamples über die ganze Einheit
 * @param {import('./types.js').SamplePoint[]} points Messpunkte (nach Zeit geordnet)
 * @param {boolean} dense 1-Hz-Aufzeichnung (erst dann gibt es den 5-s-Bestwert)
 * @returns {RideInsight}
 */
export function rideInsight(stats, points, dense) {
  const s = stats ?? {};
  return {
    analysis: Object.fromEntries(ANALYSIS_KEYS.map(k => [k, s[k] ?? null])),
    bestEfforts: bestEfforts(points, {dense}),
    ftpEfforts: bestEfforts(points, {dense, seconds: [...FTP_SECONDS]}),
  };
}

/**
 * Wovon die gespeicherten Werte abhängen. Ändert sich etwas davon (z. B. die HFmax im Athletenprofil bei
 * Einheiten ohne eigenen HFmax-Schnappschuss), passt der Schlüssel nicht mehr und es wird neu gerechnet.
 * @param {import('./types.js').WorkoutRow} ride
 * @param {number | null} hrMax die für diese Einheit gültige HFmax
 */
export function insightKey(ride, hrMax) {
  const v = (/** @type {unknown} */ x) => (x === null || x === undefined ? '-' : String(x));
  return `v${INSIGHT_VERSION}|ftp=${v(ride.ftp_at_start)}|kg=${v(ride.weight_at_start)}|hf=${v(hrMax)}|dt=${v(ride.sample_interval_ms)}`;
}

/** Ereignisschleife kurz freigeben (andere Anfragen, 1-Hz-Takt). */
const yieldToLoop = () => new Promise(resolve => setImmediate(resolve));

export class TrainingInsights {
  /**
   * @param {import('./workouts.js').WorkoutStore} workouts
   * @param {{liveMs?: number}} [options] liveMs: so lange gelten die Werte der laufenden Einheit
   */
  constructor(workouts, {liveMs = LIVE_INSIGHT_MS} = {}) {
    this.workouts = workouts;
    this.liveMs = liveMs;
    /** @type {{id: number, at: number, insight: RideInsight} | null} */
    this.live = null;
  }
  /**
   * Laufende Einheit: höchstens alle liveMs neu rechnen (die Übersicht wird oft abgefragt, die Fahrt wächst
   * nur um einen Punkt je Sekunde).
   * @param {import('./types.js').WorkoutRow} row
   * @returns {RideInsight | null}
   */
  liveInsight(row) {
    const now = this.workouts.mono();
    if (this.live && this.live.id === row.id && now - this.live.at >= 0 && now - this.live.at < this.liveMs)
      return this.live.insight;
    const fresh = this.workouts.computeInsight(row);
    this.live = fresh ? {id: row.id, at: now, insight: fresh.insight} : null;
    return fresh?.insight ?? null;
  }
  /**
   * Alle Einheiten der letzten `days` Tage mit Übersichtswerten (neueste zuerst).
   * @param {number} [days]
   */
  async overview(days = 90) {
    if (!Number.isInteger(days) || days < 1 || days > 365) return null;
    const w = this.workouts;
    const from = w.clock() - days * 86400000,
      all = w.listSince(from);
    const athlete = w.athlete();
    const stored = w.storedInsights(all.filter(row => row.ended_at !== null).map(row => row.id));
    const items = [];
    for (const row of all) {
      /** @type {RideInsight | null} */
      let insight;
      if (row.ended_at === null) insight = this.liveInsight(row);
      else {
        const saved = stored.get(row.id);
        if (saved && saved.key === w.insightKey(row, athlete)) insight = saved.insight;
        else {
          // Fehlt oder veraltet: einzeln nachrechnen, dazwischen die Ereignisschleife freigeben.
          await yieldToLoop();
          const fresh = w.computeInsight(row, athlete);
          if (!fresh) continue; // inzwischen gelöscht
          w.saveInsight(row.id, fresh.key, fresh.insight);
          insight = fresh.insight;
        }
      }
      const {notes, laps, ...head} = row;
      items.push({
        ...head,
        hasNotes: String(notes ?? '').trim().length > 0,
        lapCount: laps?.length ?? 0,
        ...(insight ?? rideInsight(null, [], row.sample_interval_ms === 1000)),
      });
    }
    return items;
  }
}
