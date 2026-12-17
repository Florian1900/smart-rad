// @ts-check
// Gemeinsam für Server (src/insights.js) und Browser (/shared/efforts.js): Bestleistungen.
// Eine Datei statt zweier Kopien – Server und Oberfläche rechnen garantiert gleich.

// Best mean power over windows fully covered by valid samples; a gap > maxGap seconds splits the data.
// 1 Hz recordings (sample_interval_ms=1000) allow 5 s; legacy ~5 s recordings never get a 5 s value.
export const EFFORT_SECONDS = [5, 60, 300, 1200];
/** Dauern der Leistungskurve (Bestwert je Dauer, logarithmisch verteilt). */
export const CURVE_SECONDS = [
  1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300, 420, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200,
  10800,
];
/**
 * @param {any[]} points
 * @param {{dense?: boolean, seconds?: number[]}} [opts] seconds: Dauern (Standard: EFFORT_SECONDS)
 */
export function bestEfforts(points, {dense = true, seconds: durations = EFFORT_SECONDS} = {}) {
  const maxGap = dense ? 3 : 12,
    runs = [];
  let run = [];
  const flush = () => {
    if (run.length > 1) runs.push(run);
    run = [];
  };
  for (const p of [...(points ?? [])].filter(p => Number.isFinite(p?.at)).sort((a, b) => a.at - b.at)) {
    if (!(Number.isFinite(p.power) && p.power >= 0)) {
      flush();
      continue;
    }
    if (run.length && (p.at - run.at(-1).at) / 1000 > maxGap) flush();
    if (run.length && p.at === run.at(-1).at) run.pop();
    run.push(p);
  }
  flush();
  return durations.map(seconds => {
    if (!dense && seconds < 60)
      return {seconds, watts: null, startAt: null, endAt: null, reason: 'sparse-sampling'};
    let best = null;
    for (const r of runs) {
      const t = r.map(p => p.at / 1000),
        cum = [0];
      for (let i = 1; i < r.length; i++)
        cum.push(cum[i - 1] + (r[i - 1].power + r[i].power) * 0.5 * (t[i] - t[i - 1]));
      if (t.at(-1) - t[0] < seconds) continue;
      for (let i = 0, j = 0; i < r.length; i++) {
        const end = t[i] + seconds;
        if (end > t.at(-1) + 1e-9) break;
        if (j < i) j = i;
        while (j + 1 < r.length && t[j + 1] <= end) j++;
        let energy = cum[j] - cum[i];
        if (t[j] < end && j + 1 < r.length) {
          const x = end - t[j],
            pEnd = r[j].power + ((r[j + 1].power - r[j].power) * x) / (t[j + 1] - t[j]);
          energy += (r[j].power + pEnd) * 0.5 * x;
        }
        if (!best || energy / seconds > best.watts) best = {watts: energy / seconds, startAt: r[i].at};
      }
    }
    return best
      ? {seconds, watts: Math.round(best.watts), startAt: best.startAt, endAt: best.startAt + seconds * 1000}
      : {seconds, watts: null, startAt: null, endAt: null, reason: 'insufficient-data'};
  });
}
