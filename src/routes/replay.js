// @ts-check
// 3.2: Lüfter-Auswertung einer Einheit – Ereignisse, gespeicherte Einstellungen und die Wiedergabe der Fahrt
// durch jeden Algorithmus (ohne Funk).
import {json} from '../http/respond.js';
import {compareRide, POLICIES} from '../replay.js';
import {parseComfort} from '../learn.js';
import {withWorkouts} from './workouts.js';
import {defaultSettings, buildRule} from '../control.js';
import {defaultLevelLabels, ALL_SIGNALS} from '../public/shared/settings.js';

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: /^\/api\/workouts\/(\d+)\/fan$/,
    handler: withWorkouts((w, ctx, _req, res, {params: [rawId], url}) => {
      const id = Number(rawId);
      const ride = w.get(id);
      if (!ride) return json(res, 404, {error: 'Training nicht gefunden'});
      const wanted = (url.searchParams.get('algorithms') ?? Object.keys(POLICIES).join(','))
        .split(',')
        .filter(a => Object.hasOwn(POLICIES, a));
      const c = ctx.controller;
      const levels = c?.rule.labels ?? defaultLevelLabels(3);
      const signals = c?.rule.signals.map(s => s.key) ?? [...ALL_SIGNALS];
      const stored = w.settingsOf(id);
      const events = w.events(id);
      // 4.5: „zu kalt/passt/zu warm“ aus der Fahrt gehören zur Wiedergabe von Smart Auto dazu.
      const feedback = events.flatMap(e => {
        const c = e.kind === 'luefter' ? parseComfort(e.detail) : null;
        const dir = /** @type {-1 | 0 | 1} */ (c?.label === 'zu warm' ? 1 : c?.label === 'zu kalt' ? -1 : 0);
        return c ? [{at: e.at, dir}] : [];
      });
      const result = compareRide({
        trace: w.fanTrace(id),
        stored,
        current: {
          levels,
          signals,
          settings: c?.settings ?? defaultSettings(buildRule(levels, signals)),
          smart: c?.smartSettings ?? null,
        },
        ftp: ride.ftp_at_start ?? w.athlete()?.ftp ?? null,
        hrMax: ride.hr_max_at_start ?? w.athlete()?.hrMax ?? null,
        feedback,
        algorithms: wanted,
      });
      json(res, 200, {
        workoutId: id,
        algorithm: stored?.algorithm ?? null,
        version: stored?.version ?? null,
        events,
        ...result,
      });
    }),
  },
];
