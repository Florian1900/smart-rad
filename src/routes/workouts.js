// @ts-check
// Trainings: Liste, Einzelansicht, Analyse, Aufzeichnung (Start, Runde, Stopp), Notizen, Löschen.
import {json} from '../http/respond.js';

/** @typedef {import('../http/router.js').Route['handler']} Handler */

/**
 * Antwortet mit 503, wenn die Trainingsdatenbank fehlt.
 * @param {(w: import('../workouts.js').WorkoutStore, ...args: Parameters<Handler>) => unknown} run
 * @returns {Handler}
 */
export const withWorkouts =
  run =>
  (ctx, ...rest) => {
    if (!ctx.workouts) return json(rest[1], 503, {error: 'Trainingsdatenbank nicht bereit'});
    return run(ctx.workouts, ctx, ...rest);
  };

/**
 * Start, Stopp, Runde und Notiz: ok → 200, sonst 409 (bisheriges Verhalten der API).
 * @param {(w: import('../workouts.js').WorkoutStore, ctx: import('../http/router.js').Context, body: any) =>
 *   {ok: boolean}} run
 * @returns {Handler}
 */
const recordAction = run =>
  withWorkouts((w, ctx, _req, res, {body}) => {
    const result = run(w, ctx, body);
    json(res, result.ok ? 200 : 409, result);
  });

const snapshot = (/** @type {import('../http/router.js').Context} */ ctx) => ctx.store.snapshot(ctx.clock());

/**
 * Laufende Einheit, letzte Einheiten und Aufzeichnungsstand (auch für /api/app).
 * @param {import('../http/router.js').Context} ctx
 * @param {number} limit
 */
export function workoutsBody(ctx, limit) {
  return {
    active: ctx.workouts?.current() ?? null,
    items: ctx.workouts?.list(limit) ?? [],
    recording: {
      sampleIntervalMs: 1000,
      error: ctx.recording.error,
      // Nach einem Server-Neustart fortgesetzte Einheit (für einen Hinweis in der Oberfläche).
      resumed: ctx.workouts?.resumed
        ? {workoutId: ctx.workouts.resumed.id, gapSeconds: Math.round(ctx.workouts.resumed.gapMs / 1000)}
        : null,
    },
  };
}

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/workouts',
    handler: (ctx, _req, res, {url}) => {
      const limit = Number(url.searchParams.get('limit') ?? 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        return json(res, 400, {error: 'limit muss 1–200 sein'});
      json(res, 200, workoutsBody(ctx, limit));
    },
  },
  {
    method: 'GET',
    path: /^\/api\/workouts\/(\d+)(\/analysis)?$/,
    handler: (ctx, _req, res, {params: [rawId, analysisOnly]}) => {
      const id = Number(rawId);
      const w = ctx.workouts;
      const workout = w?.get(id);
      if (!w || !workout) return json(res, 404, {error: 'Training nicht gefunden'});
      // Die Analyse-Route lässt die vielen Messpunkte weg (Cockpit fragt sie alle 5 s ab).
      if (analysisOnly) return json(res, 200, {workout, analysis: w.analysis(id, null, workout)});
      const points = w.points(id);
      json(res, 200, {workout, points, analysis: w.analysis(id, points, workout)});
    },
  },
  {
    method: 'POST',
    path: '/api/workouts/start',
    handler: recordAction((w, ctx, body) => w.start(body?.title, snapshot(ctx))),
  },
  {method: 'POST', path: '/api/workouts/stop', handler: recordAction((w, ctx) => w.stop(snapshot(ctx)))},
  {method: 'POST', path: '/api/workouts/lap', handler: recordAction((w, ctx) => w.lap(snapshot(ctx)))},
  {
    method: 'POST',
    path: '/api/workouts/notes',
    handler: recordAction((w, _ctx, body) => w.setNotes(body?.id, body?.notes)),
  },
  {
    method: 'DELETE',
    path: /^\/api\/workouts\/(\d+)$/,
    handler: withWorkouts((w, _ctx, _req, res, {params: [rawId]}) => {
      const result = w.delete(Number(rawId));
      json(res, result.code, result);
    }),
  },
];
