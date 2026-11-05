// @ts-check
// Downloads: CSV mit allen Messpunkten und TCX für Strava, intervals.icu & Co. Beides wird gestreamt.
import {json, streamChunks} from '../http/respond.js';
import {workoutTcx} from '../export.js';

const CSV_COLUMNS = /** @type {const} */ ([
  'at',
  'power',
  'cadence',
  'speed',
  'heartRate',
  'temperature',
  'humidity',
  'fanLevel',
]);

/**
 * Eine CSV-Zelle. Zellen, die wie eine Formel beginnen (Gleich, Plus, At-Zeichen, Minus vor
 * Nicht-Ziffer), bekommen ein Hochkomma davor (Schutz gegen CSV-Injection).
 * @param {unknown} value
 */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  const cell = String(value).replace(/^[=+@-](?!\d)/, "'");
  return /[",\r\n]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell;
}

/**
 * @param {Iterable<import('../types.js').SamplePoint>} points
 * @returns {Generator<string>}
 */
function* csvLines(points) {
  yield CSV_COLUMNS.join(',') + '\n';
  for (const pt of points)
    yield CSV_COLUMNS.map(key => csvCell(key === 'at' ? new Date(pt.at).toISOString() : pt[key])).join(',') +
      '\n';
}

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: /^\/api\/workouts\/(\d+)\/export\.csv$/,
    handler: async (ctx, _req, res, {params: [rawId]}) => {
      const id = Number(rawId);
      const w = ctx.workouts;
      if (!w?.get(id)) return json(res, 404, {error: 'Training nicht gefunden'});
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="smart-rad-training-${id}.csv"`,
        'Cache-Control': 'no-store',
      });
      await streamChunks(res, csvLines(w.pointIterator(id)));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/workouts\/(\d+)\/export\.tcx$/,
    handler: async (ctx, _req, res, {params: [rawId]}) => {
      const id = Number(rawId);
      const w = ctx.workouts;
      const workout = w?.get(id);
      if (!w || !workout) return json(res, 404, {error: 'Training nicht gefunden'});
      const points = w.points(id) ?? [];
      const analysis = w.analysis(id, points, workout);
      const name = `smart-rad-${new Date(workout.started_at).toISOString().slice(0, 10)}-${id}.tcx`;
      res.writeHead(200, {
        'Content-Type': 'application/vnd.garmin.tcx+xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store',
      });
      const maxGapSeconds = workout.sample_interval_ms === 1000 ? 3 : 12;
      await streamChunks(res, workoutTcx(workout, points, analysis, {maxGapSeconds}));
    },
  },
];
