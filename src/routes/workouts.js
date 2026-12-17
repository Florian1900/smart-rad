// @ts-check
// Trainings: Liste, Einzelansicht, Analyse, Aufzeichnung (Start, Runde, Stopp), Notizen, Löschen.
import {json} from '../http/respond.js';
import {log as rootLog} from '../log.js';

const log = rootLog.child('http');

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
 * Start, Stopp, Runde und Notiz: ok → 200; sonst der Code aus dem Ergebnis (400 ungültige Eingabe,
 * 404 nicht gefunden, 409 passt nicht zum Zustand, z. B. „Training läuft bereits“). Ein Datenbankfehler
 * (Platte voll, gesperrt) wird zu 500 mit verständlichem Text statt „Interner Serverfehler“.
 * @param {string} what was nicht ging, z. B. „Training konnte nicht gestartet werden“
 * @param {(w: import('../workouts.js').WorkoutStore, ctx: import('../http/router.js').Context, body: any) =>
 *   {ok: boolean, code?: number}} run
 * @returns {Handler}
 */
const recordAction = (what, run) =>
  withWorkouts((w, ctx, _req, res, {body}) => {
    let result;
    try {
      result = run(w, ctx, body);
    } catch (e) {
      log.error(what, {err: e});
      const reason = String(e?.message ?? e).slice(0, 160);
      return json(res, 500, {ok: false, error: `${what}: Datenbankfehler (${reason})`});
    }
    const {code, ...payload} = result;
    json(res, result.ok ? 200 : (code ?? 409), payload);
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
    handler: withWorkouts((w, _ctx, _req, res, {params: [rawId, analysisOnly]}) => {
      const id = Number(rawId);
      const workout = w.get(id);
      if (!workout) return json(res, 404, {error: 'Training nicht gefunden'});
      // Die Analyse-Route lässt die vielen Messpunkte weg (Cockpit fragt sie alle 5 s ab).
      if (analysisOnly) return json(res, 200, {workout, analysis: w.analysis(id, null, workout)});
      const points = w.points(id);
      json(res, 200, {workout, points, analysis: w.analysis(id, points, workout)});
    }),
  },
  {
    method: 'POST',
    path: '/api/workouts/start',
    handler: recordAction('Training konnte nicht gestartet werden', (w, ctx, body) =>
      w.start(body?.title, snapshot(ctx)),
    ),
  },
  {
    method: 'POST',
    path: '/api/workouts/stop',
    handler: recordAction('Training konnte nicht beendet werden – die Aufzeichnung läuft weiter', (w, ctx) =>
      w.stop(snapshot(ctx)),
    ),
  },
  {
    method: 'POST',
    path: '/api/workouts/lap',
    handler: recordAction('Neue Runde konnte nicht gespeichert werden', (w, ctx) => w.lap(snapshot(ctx))),
  },
  {
    method: 'POST',
    path: '/api/workouts/notes',
    handler: recordAction('Notiz konnte nicht gespeichert werden', (w, _ctx, body) =>
      w.setNotes(body?.id, body?.notes),
    ),
  },
  {
    // 4.0: Umbenennen (Verlauf-Ansicht), auch während der Aufzeichnung. {id, title} → {ok, workout}.
    method: 'POST',
    path: '/api/workouts/title',
    handler: recordAction('Titel konnte nicht gespeichert werden', (w, _ctx, body) =>
      w.setTitle(body?.id, body?.title),
    ),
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
