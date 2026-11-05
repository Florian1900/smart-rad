// @ts-check
// Read-only training aggregates for the UI (volume, zones, NP/TSS, best efforts).
// Uses only the public WorkoutStore API; never writes to the database.

import {EFFORT_SECONDS, bestEfforts} from './public/shared/efforts.js';

export {EFFORT_SECONDS, bestEfforts};

const ANALYSIS_KEYS = [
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
];
export class TrainingInsights {
  constructor(workouts) {
    this.workouts = workouts;
    this.cache = new Map();
    this.version = workouts.athleteVersion ?? 0;
  }
  summarize(row) {
    if ((this.workouts.athleteVersion ?? 0) !== this.version) {
      this.cache.clear();
      this.version = this.workouts.athleteVersion ?? 0;
    }
    if (row.ended_at !== null && this.cache.has(row.id)) return this.cache.get(row.id);
    const points = this.workouts.points(row.id) ?? [];
    const analysis = this.workouts.analysis(row.id, points, row)?.stats ?? {};
    const result = {
      analysis: Object.fromEntries(ANALYSIS_KEYS.map(k => [k, analysis[k] ?? null])),
      bestEfforts: bestEfforts(points, {dense: row.sample_interval_ms === 1000}),
    };
    if (row.ended_at !== null) this.cache.set(row.id, result);
    return result;
  }
  overview(days = 90) {
    if (!Number.isInteger(days) || days < 1 || days > 365) return null;
    const from = this.workouts.clock() - days * 86400000,
      all = this.workouts.listSince(from);
    const known = new Set(all.map(row => row.id));
    for (const id of this.cache.keys()) if (!known.has(id)) this.cache.delete(id); // gelöscht oder außerhalb des Zeitraums
    return all.map(row => {
      const {notes, laps, ...head} = row;
      return {
        ...head,
        hasNotes: String(notes ?? '').trim().length > 0,
        lapCount: laps?.length ?? 0,
        ...this.summarize(row),
      };
    });
  }
}
