// @ts-check
// 4.0: alles, was die Oberfläche beim Start braucht, in einer Antwort (statt fünf Einzelabrufen).
import {json} from '../http/respond.js';
import {VERSION} from '../version.js';
import {workoutsBody} from './workouts.js';
import {smartBody} from './smart.js';

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/app',
    handler: (ctx, _req, res) =>
      json(res, 200, {
        version: VERSION,
        athlete: ctx.workouts?.athlete() ?? null,
        workouts: workoutsBody(ctx, 5),
        smart: smartBody(ctx),
        fan: Boolean(ctx.controller),
      }),
  },
];
