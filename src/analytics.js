// @ts-check
// Integrate timestamps, never sample counts. Missing values and outages stay missing.
export const ZONE_LABELS = [
  'Z1 Regeneration',
  'Z2 Ausdauer',
  'Z3 Tempo',
  'Z4 Schwelle',
  'Z5 VO₂max',
  'Z6 Anaerob',
  'Z7 Sprint',
];
import {BOUNDS, HR_BOUNDS, powerZone, hrZone} from './public/shared/zones.js';

export {HR_BOUNDS, hrZone, powerZone};
const CHANNELS = ['power', 'heartRate', 'cadence', 'speed'];
const round = (value, places = 1) => Math.round(value * 10 ** places) / 10 ** places;
const valid = (point, key) => Number.isFinite(point?.[key]) && point[key] >= 0;

// Normalize once for a ride and reuse for every lap (including neighboring endpoints).
export function orderedSamples(points) {
  const sorted = (points ?? [])
    .filter(p => Number.isFinite(p?.at))
    .slice()
    .sort((a, b) => a.at - b.at);
  return sorted.filter((p, i) => p.at !== sorted[i + 1]?.at); // latest duplicate wins
}
function lowerBound(points, at) {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].at < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Kennzahlen eines Zeitraums aus Messpunkten (Integration über die Zeit, Lücken bleiben Lücken).
 * @param {any[]} points
 * @param {{ftp?: any, weightKg?: any, hrMax?: any, startAt?: any, endAt?: any, maxGapSeconds?: number,
 *   denseSampling?: boolean, ordered?: boolean}} [options] Werte können null sein (z. B. ohne FTP-Snapshot)
 */
export function analyzeSamples(
  points,
  {
    ftp = null,
    weightKg = null,
    hrMax = null,
    startAt = null,
    endAt = null,
    maxGapSeconds = 12,
    denseSampling = true,
    ordered = false,
  } = {},
) {
  const all = ordered ? points : orderedSamples(points);
  const initial = Number.isFinite(startAt) ? startAt : (all[0]?.at ?? 0);
  const final = Math.max(initial, Number.isFinite(endAt) ? endAt : (all.at(-1)?.at ?? initial));
  const elapsed = (final - initial) / 1000;
  const first = Math.max(0, lowerBound(all, initial) - 1);
  const last = Math.min(all.length, lowerBound(all, final) + 1);
  const sums = Object.fromEntries(CHANNELS.map(key => [key, {area: 0, seconds: 0, sum: 0, count: 0}]));
  const zones = Array(7).fill(0);
  const hrZones = Number.isFinite(hrMax) && hrMax > 0 ? Array(5).fill(0) : null;
  let maxPower = null,
    tempStart = null,
    tempEnd = null;
  for (let i = first; i < last; i++) {
    const p = all[i];
    if (p.at < initial || p.at > final) continue;
    for (const key of CHANNELS)
      if (valid(p, key)) {
        sums[key].sum += p[key];
        sums[key].count++;
      }
    if (valid(p, 'power')) maxPower = Math.max(maxPower ?? 0, p.power);
    if (Number.isFinite(p.temperature)) {
      tempStart ??= p.temperature;
      tempEnd = p.temperature;
    }
  }

  // Exactly 30 complete one-second energy bins per rolling mean.
  // Missing seconds reset the window; partial windows never fill outages.
  const ring = new Float64Array(30);
  let ringCount = 0,
    ringAt = 0,
    ringSum = 0,
    pow4 = 0,
    windows = 0,
    denseSeconds = 0;
  let bin = null,
    binArea = 0,
    binSeconds = 0,
    previousBin = null;
  function flushBin() {
    if (bin === null) return;
    if (Math.abs(binSeconds - 1) > 1e-6 || (previousBin !== null && bin !== previousBin + 1)) {
      ringCount = 0;
      ringAt = 0;
      ringSum = 0;
    }
    if (Math.abs(binSeconds - 1) <= 1e-6) {
      denseSeconds++;
      if (ringCount === 30) ringSum -= ring[ringAt];
      else ringCount++;
      ring[ringAt] = binArea;
      ringSum += binArea;
      ringAt = (ringAt + 1) % 30;
      if (ringCount === 30) {
        pow4 += (ringSum / 30) ** 4;
        windows++;
      }
    }
    previousBin = bin;
  }
  for (let i = first; i < last - 1; i++) {
    const a = all[i],
      b = all[i + 1],
      gap = (b.at - a.at) / 1000;
    const from = Math.max(initial, a.at),
      to = Math.min(final, b.at);
    if (to <= from || gap <= 0 || gap > maxGapSeconds) continue;
    const seconds = (to - from) / 1000;
    const fractionA = (from - a.at) / (b.at - a.at),
      fractionB = (to - a.at) / (b.at - a.at);
    for (const key of CHANNELS) {
      if (!valid(a, key) || !valid(b, key)) continue;
      const left = a[key] + (b[key] - a[key]) * fractionA,
        right = a[key] + (b[key] - a[key]) * fractionB;
      sums[key].area += (left + right) * 0.5 * seconds;
      sums[key].seconds += seconds;
      if (key === 'heartRate' && hrZones) {
        const z = hrZone((left + right) / 2, hrMax);
        if (z) hrZones[z - 1] += seconds;
      }
      if (key !== 'power') continue;
      maxPower = Math.max(maxPower ?? 0, left, right);
      // Split linear segments at zone crossings: zone times conserve duration.
      const cuts = [0, 1];
      if (ftp > 0 && right !== left)
        for (const bound of BOUNDS) {
          const f = (bound * ftp - left) / (right - left);
          if (f > 0 && f < 1) cuts.push(f);
        }
      cuts.sort((x, y) => x - y);
      for (let j = 0; j < cuts.length - 1; j++) {
        const zone = powerZone(left + (right - left) * (cuts[j] + cuts[j + 1]) * 0.5, ftp);
        if (zone) zones[zone - 1] += (cuts[j + 1] - cuts[j]) * seconds;
      }
      if (!denseSampling || gap > 2.5) continue; // sparse records cannot become 1Hz data
      let cursor = (from - initial) / 1000;
      const finish = (to - initial) / 1000;
      while (cursor < finish - 1e-9) {
        const index = Math.floor(cursor + 1e-9),
          edge = Math.min(finish, index + 1);
        if (index !== bin) {
          flushBin();
          bin = index;
          binArea = 0;
          binSeconds = 0;
        }
        const l = a.power + ((b.power - a.power) * (initial + cursor * 1000 - a.at)) / (b.at - a.at);
        const r = a.power + ((b.power - a.power) * (initial + edge * 1000 - a.at)) / (b.at - a.at);
        binArea += (l + r) * 0.5 * (edge - cursor);
        binSeconds += edge - cursor;
        cursor = edge;
      }
    }
  }
  flushBin();
  const average = key => {
    const s = sums[key];
    return s.seconds > 0 ? s.area / s.seconds : s.count === 1 ? s.sum : null;
  };
  const avgP = average('power'),
    validSeconds = sums.power.seconds;
  const coverage = elapsed > 0 ? Math.min(1, validSeconds / elapsed) : 0;
  const denseCoverage = elapsed > 0 ? Math.min(1, denseSeconds / elapsed) : 0;
  const np =
    denseSampling && coverage >= 0.8 && denseCoverage >= 0.8 && windows > 0 ? (pow4 / windows) ** 0.25 : null;
  const factor = np !== null && Number.isFinite(ftp) && ftp > 0 ? np / ftp : null;
  const roundedZones = zones.map(s => round(s, 3));
  if (zones.some(s => s > 0)) {
    const largest = zones.indexOf(Math.max(...zones));
    roundedZones[largest] = round(
      roundedZones[largest] + round(validSeconds, 3) - roundedZones.reduce((a, b) => a + b, 0),
      3,
    );
  }
  return {
    ftp,
    weightKg,
    elapsedSeconds: round(elapsed, 3),
    coveragePercent: round(coverage * 100),
    validPowerSeconds: round(validSeconds, 3),
    workKj: round(sums.power.area / 1000),
    zoneSeconds: roundedZones,
    avgPower: avgP === null ? null : round(avgP),
    maxPower,
    avgHeartRate: average('heartRate') === null ? null : round(average('heartRate')),
    avgCadence: average('cadence') === null ? null : round(average('cadence')),
    avgSpeed: average('speed') === null ? null : round(average('speed')),
    avgWkg: avgP !== null && weightKg > 0 ? round(avgP / weightKg, 2) : null,
    avgPctFtp: avgP !== null && ftp > 0 ? round((avgP / ftp) * 100, 0) : null,
    tempStart,
    tempEnd,
    normalizedPower: np === null ? null : round(np),
    intensityFactor: factor === null ? null : round(factor, 3),
    // Use unrounded values and recorded valid duration; do not invent missing work.
    tss: factor === null ? null : round((validSeconds / 3600) * factor ** 2 * 100),
    normalizedPowerReliable: np !== null && elapsed >= 600,
    // Virtual distance from the trainer's speed; not a real-world distance.
    distanceKm: sums.speed.seconds > 0 ? round(sums.speed.area / 3600, 2) : null,
    hrMax: hrZones ? hrMax : null,
    hrZoneSeconds: hrZones ? hrZones.map(v => round(v, 3)) : null,
    trainingMetricsStatus: !denseSampling
      ? 'sparse-sampling'
      : coverage < 0.8
        ? 'insufficient-coverage'
        : np === null
          ? 'insufficient-dense-data'
          : elapsed < 600
            ? 'short-duration'
            : 'available',
    denseCoveragePercent: round(denseCoverage * 100),
    normalizedPowerWindows: windows,
  };
}
