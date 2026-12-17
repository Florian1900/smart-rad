// @ts-check
// Athletenprofil und Auswertungen über mehrere Einheiten.
import {json} from '../http/respond.js';
import {withWorkouts} from './workouts.js';

/**
 * @param {URL} url
 * @param {number} fallback
 * @returns {number | null} Tage 1–365 oder null bei ungültiger Eingabe
 */
function daysParam(url, fallback) {
  const days = Number(url.searchParams.get('days') ?? fallback);
  return Number.isInteger(days) && days >= 1 && days <= 365 ? days : null;
}

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/athlete',
    handler: (ctx, _req, res) => json(res, 200, ctx.workouts?.athlete() ?? null),
  },
  {
    method: 'POST',
    path: '/api/athlete',
    handler: withWorkouts((w, _ctx, _req, res, {body}) => {
      const result = w.setAthlete(body ?? {});
      json(res, result.ok ? 200 : 400, result);
    }),
  },
  {
    method: 'GET',
    path: '/api/training/totals',
    handler: (ctx, _req, res, {url}) => {
      const days = daysParam(url, 7);
      if (days === null) return json(res, 400, {error: 'Tage müssen 1–365 sein'});
      json(res, 200, ctx.workouts?.totals(days) ?? {workouts: 0, durationMs: 0});
    },
  },
  {
    method: 'GET',
    path: '/api/training/overview',
    // Asynchron: fehlende Übersichtswerte werden Fahrt für Fahrt nachgerechnet, dazwischen läuft der 1-Hz-Takt.
    handler: async (ctx, _req, res, {url}) => {
      const days = daysParam(url, 90);
      if (days === null) return json(res, 400, {error: 'Tage müssen 1–365 sein'});
      const items = (await ctx.insights?.overview(days)) ?? [];
      if (res.destroyed) return; // Browser hat inzwischen aufgegeben
      json(res, 200, {days, items});
    },
  },
];
