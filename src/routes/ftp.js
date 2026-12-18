// @ts-check
// 4.2: FTP-Schätzung (Vorschlag, übernehmen, „Nicht jetzt“) und geführter 20-min-Test.
import {json} from '../http/respond.js';
import {log as rootLog} from '../log.js';
import {ftpStatus, FTP_WINDOW_DAYS, STALE_DAYS} from '../ftp.js';
import {withWorkouts} from './workouts.js';

const log = rootLog.child('http');
const DAY = 86_400_000;

/**
 * Schätzung, Test und Vorschlag aus den gespeicherten Bestwerten (fehlende rechnet die Übersicht nach).
 * @param {import('../http/router.js').Context} ctx
 */
export async function ftpBody(ctx) {
  const w = ctx.workouts;
  if (!w || !ctx.insights) return null;
  const days = Math.max(FTP_WINDOW_DAYS, STALE_DAYS);
  const items = (await ctx.insights.overview(days)) ?? [];
  const rides = items
    .filter(r => r.ended_at !== null)
    .map(r => ({
      id: r.id,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      bestEfforts: r.bestEfforts ?? null,
      ftpEfforts: r.ftpEfforts ?? null,
      ftpTest: r.ftp_test ?? null,
    }));
  const athlete = w.athlete();
  const now = ctx.clock();
  const status = ftpStatus({
    ftp: athlete.ftp,
    rides,
    now,
    dismissed: w.ftpDismissed(),
    lastTestAcceptedAt: w.lastFtpChangeAt('Test'),
    lastChangeAt: w.lastFtpChangeAt(),
  });
  return {
    ...status,
    dismissed: w.ftpDismissed(),
    history: ftpChanges(w.athleteHistory(now - 365 * DAY)),
  };
}

/**
 * Nur Zeilen, in denen sich die FTP ändert (Gewicht/HFmax allein zählen hier nicht).
 * @param {{at: number, ftp: number, source: string}[]} rows
 */
function ftpChanges(rows) {
  /** @type {{at: number, ftp: number, source: string}[]} */
  const out = [];
  for (const {at, ftp, source} of rows) if (out.at(-1)?.ftp !== ftp) out.push({at, ftp, source});
  return out;
}

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/athlete/ftp-estimate',
    handler: async (ctx, _req, res) => {
      const body = await ftpBody(ctx);
      if (res.destroyed) return;
      if (!body) return json(res, 503, {error: 'Trainingsdatenbank nicht bereit'});
      json(res, 200, body);
    },
  },
  {
    // {watts} muss dem aktuellen Vorschlag entsprechen – sonst hat sich inzwischen etwas geändert.
    method: 'POST',
    path: '/api/athlete/ftp-estimate/accept',
    handler: async (ctx, _req, res, {body}) => {
      const status = await ftpBody(ctx);
      if (res.destroyed) return;
      if (!status || !ctx.workouts) return json(res, 503, {error: 'Trainingsdatenbank nicht bereit'});
      const p = status.proposal;
      if (!p || body?.watts !== p.watts)
        return json(res, 409, {error: 'Vorschlag hat sich geändert – bitte neu laden'});
      const a = ctx.workouts.athlete();
      const r = ctx.workouts.setAthlete(
        {ftp: p.watts, weightKg: a.weightKg, hrMax: a.hrMax},
        {source: p.source === 'test' ? 'Test' : 'Schätzung'},
      );
      if (!r.ok) return json(res, 400, r);
      log.info('FTP übernommen', {von: p.from, auf: p.watts, quelle: p.source});
      json(res, 200, r);
    },
  },
  {
    method: 'POST',
    path: '/api/athlete/ftp-estimate/dismiss',
    handler: withWorkouts((w, _ctx, _req, res, {body}) => {
      const watts = body?.watts;
      if (!Number.isInteger(watts) || watts < 1 || watts > 2000)
        return json(res, 400, {error: 'watts muss eine ganze Zahl sein'});
      json(res, 200, w.setFtpDismissed(watts));
    }),
  },
  {
    // Neue Einheit als FTP-Test starten (oder den Test in der gerade gestarteten Einheit beginnen).
    method: 'POST',
    path: '/api/ftp-test/start',
    handler: withWorkouts((w, ctx, _req, res, {body}) => {
      if (!ctx.ftpTest) return json(res, 503, {error: 'FTP-Test nicht verfügbar'});
      let started = null;
      if (w.activeId === null) {
        try {
          const r = w.start(body?.title ?? 'FTP-Test', ctx.store.snapshot(ctx.clock()));
          if (!r.ok) return json(res, r.code ?? 409, r);
          started = r.workout;
        } catch (e) {
          log.error('FTP-Test konnte nicht gestartet werden', {err: e});
          return json(res, 500, {
            ok: false,
            error: 'FTP-Test konnte nicht gestartet werden: Datenbankfehler',
          });
        }
      }
      try {
        const r = ctx.ftpTest.start();
        if (!r.ok) return json(res, r.code ?? 409, {...r, workout: started});
        json(res, 200, {ok: true, test: r.test, workout: started ?? w.current()});
      } catch (e) {
        log.error('FTP-Test konnte nicht beginnen', {err: e});
        json(res, 500, {
          ok: false,
          error: 'FTP-Test konnte nicht beginnen: Datenbankfehler',
          workout: started,
        });
      }
    }),
  },
  {
    method: 'POST',
    path: '/api/ftp-test/cancel',
    handler: (ctx, _req, res) => {
      if (!ctx.ftpTest) return json(res, 503, {error: 'FTP-Test nicht verfügbar'});
      const r = ctx.ftpTest.cancel();
      json(res, r.ok ? 200 : (r.code ?? 409), r);
    },
  },
];
