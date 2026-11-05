// @ts-check
// Kennzahlen einer Einheit (Ø Leistung, Ø Puls, Ø Kadenz, Maxima) – zeitgewichtet, Lücken > 3 s
// zählen nicht. Live während der Aufzeichnung (inkrementell) und aus der Datenbank (SQL) gleich gerechnet.

/**
 * @typedef {object} LiveStats
 * @property {number} samples
 * @property {number | null} maxPower
 * @property {number | null} maxHeartRate
 * @property {number} powerSamples
 * @property {number} powerArea
 * @property {number} powerSeconds
 * @property {number} hrArea
 * @property {number} hrSeconds
 * @property {number} cadenceArea
 * @property {number} cadenceSeconds
 * @property {number | null} singlePower
 * @property {number | null} singleHr
 * @property {number | null} singleCadence
 * @property {number} hrCount
 * @property {number} cadenceCount
 * @property {LivePoint | null} previous
 */
/** @typedef {{at: number, power: number | null, heartRate: number | null, cadence: number | null}} LivePoint */
/**
 * @typedef {object} Summary
 * @property {number} samples
 * @property {number | null} avgPower
 * @property {number | null} maxPower
 * @property {number | null} avgHeartRate
 * @property {number | null} maxHeartRate
 * @property {number | null} avgCadence
 * @property {number} powerSamples
 */

/** Größter Abstand zweier 1-Hz-Punkte, der noch integriert wird. */
export const LIVE_MAX_GAP_S = 3;

/** @returns {LiveStats} */
export function emptyLiveStats() {
  return {
    samples: 0,
    maxPower: null,
    maxHeartRate: null,
    powerSamples: 0,
    powerArea: 0,
    powerSeconds: 0,
    hrArea: 0,
    hrSeconds: 0,
    cadenceArea: 0,
    cadenceSeconds: 0,
    singlePower: null,
    singleHr: null,
    singleCadence: null,
    hrCount: 0,
    cadenceCount: 0,
    previous: null,
  };
}

const CHANNELS = /** @type {const} */ ([
  ['power', 'power', 'powerSamples', 'singlePower'],
  ['heartRate', 'hr', 'hrCount', 'singleHr'],
  ['cadence', 'cadence', 'cadenceCount', 'singleCadence'],
]);

/**
 * Nimmt einen neuen Messpunkt in die laufende Statistik auf (Trapezregel über die Zeit).
 * @param {LiveStats} s
 * @param {LivePoint} point
 */
export function addPoint(s, point) {
  const prev = s.previous,
    dt = prev ? (point.at - prev.at) / 1000 : 0;
  s.samples++;
  for (const [key, prefix, countKey, singleKey] of CHANNELS) {
    if (point[key] !== null) {
      s[countKey]++;
      s[singleKey] = s[countKey] === 1 ? point[key] : null;
    }
    if (prev && dt > 0 && dt <= LIVE_MAX_GAP_S && prev[key] !== null && point[key] !== null) {
      s[`${prefix}Area`] += (prev[key] + point[key]) * 0.5 * dt;
      s[`${prefix}Seconds`] += dt;
    }
  }
  if (point.power !== null) s.maxPower = Math.max(s.maxPower ?? 0, point.power);
  if (point.heartRate !== null) s.maxHeartRate = Math.max(s.maxHeartRate ?? 0, point.heartRate);
  s.previous = point;
}

/**
 * Aus LiveStats oder einer Zeile von SUMMARY_SQL die angezeigte Zusammenfassung.
 * @param {Record<string, any>} [row]
 * @returns {Summary}
 */
export function formatSummary(row = {}) {
  const mean = (prefix, single) =>
    row[prefix + 'Seconds'] > 0
      ? Math.round((row[prefix + 'Area'] / row[prefix + 'Seconds']) * 10) / 10
      : (row[single] ?? null);
  return {
    samples: row.samples ?? 0,
    avgPower: mean('power', 'singlePower'),
    maxPower: row.maxPower ?? null,
    avgHeartRate: mean('hr', 'singleHr'),
    maxHeartRate: row.maxHeartRate ?? null,
    avgCadence: mean('cadence', 'singleCadence'),
    powerSamples: row.powerSamples ?? 0,
  };
}

// Dieselbe Rechnung in SQL für viele Einheiten auf einmal (Fensterfunktion statt Abfrage je Zeile).
// Altaufzeichnungen ohne sample_interval_ms (~5 s) dürfen Lücken bis 12 s überbrücken.
export const SUMMARY_SQL = `WITH ordered AS (
  SELECT s.*,w.sample_interval_ms,
    (at-LAG(at) OVER win)/1000.0 AS dt,
    LAG(power) OVER win AS prev_power,LAG(heart_rate) OVER win AS prev_hr,
    LAG(cadence) OVER win AS prev_cadence
  FROM samples s JOIN workouts w ON w.id=s.workout_id
  WHERE workout_id IN (SELECT value FROM json_each(?))
  WINDOW win AS (PARTITION BY workout_id ORDER BY at,s.id)
) SELECT workout_id,COUNT(*) AS samples,MAX(power) AS maxPower,MAX(heart_rate) AS maxHeartRate,
  COUNT(power) AS powerSamples,
  SUM(CASE WHEN dt>0 AND dt<=CASE WHEN sample_interval_ms IS NULL THEN 12 ELSE 3 END AND power IS NOT NULL AND prev_power IS NOT NULL THEN (power+prev_power)*.5*dt ELSE 0 END) AS powerArea,
  SUM(CASE WHEN dt>0 AND dt<=CASE WHEN sample_interval_ms IS NULL THEN 12 ELSE 3 END AND power IS NOT NULL AND prev_power IS NOT NULL THEN dt ELSE 0 END) AS powerSeconds,
  SUM(CASE WHEN dt>0 AND dt<=CASE WHEN sample_interval_ms IS NULL THEN 12 ELSE 3 END AND heart_rate IS NOT NULL AND prev_hr IS NOT NULL THEN (heart_rate+prev_hr)*.5*dt ELSE 0 END) AS hrArea,
  SUM(CASE WHEN dt>0 AND dt<=CASE WHEN sample_interval_ms IS NULL THEN 12 ELSE 3 END AND heart_rate IS NOT NULL AND prev_hr IS NOT NULL THEN dt ELSE 0 END) AS hrSeconds,
  SUM(CASE WHEN dt>0 AND dt<=CASE WHEN sample_interval_ms IS NULL THEN 12 ELSE 3 END AND cadence IS NOT NULL AND prev_cadence IS NOT NULL THEN (cadence+prev_cadence)*.5*dt ELSE 0 END) AS cadenceArea,
  SUM(CASE WHEN dt>0 AND dt<=CASE WHEN sample_interval_ms IS NULL THEN 12 ELSE 3 END AND cadence IS NOT NULL AND prev_cadence IS NOT NULL THEN dt ELSE 0 END) AS cadenceSeconds,
  CASE WHEN COUNT(power)=1 THEN AVG(power) END AS singlePower,
  CASE WHEN COUNT(heart_rate)=1 THEN AVG(heart_rate) END AS singleHr,
  CASE WHEN COUNT(cadence)=1 THEN AVG(cadence) END AS singleCadence
  FROM ordered GROUP BY workout_id`;
