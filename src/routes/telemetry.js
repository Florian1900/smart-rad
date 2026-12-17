// @ts-check
// Live-Daten: Gesundheitsprüfung, Momentaufnahme, Status, Verlauf, Steuerprotokoll und SSE-Strom.
import {json, sendEvent} from '../http/respond.js';
import {VERSION} from '../version.js';
import {createStreamer} from '../live-stream.js';

/** Höchstzahl gleichzeitiger Live-Ströme; der älteste wird bei Bedarf getrennt. */
const MAX_STREAMS = 15;

/** @type {import('../http/router.js').Route[]} */
export const publicRoutes = [
  {
    method: 'GET',
    path: '/health',
    // Öffentlich (Docker-Healthcheck, update.sh): keine Adressen, nur Zustände.
    // 503 nur, wenn die Datenbank nicht schreibt – ESP-Ausfälle sind „degraded“, kein Grund für einen Neustart.
    handler: (ctx, _req, res) => {
      const l = ctx.store.links,
        now = ctx.clock();
      const link = (/** @type {import('../types.js').LinkStatus} */ s) => ({
        connected: Boolean(s?.connected),
        since: s?.since ?? null,
        lastEventAgeSeconds: s?.lastEventAt
          ? Math.max(0, Math.round((now - Date.parse(s.lastEventAt)) / 1000))
          : null,
        error: s?.connected ? null : (s?.error ?? null),
      });
      const database = ctx.workouts?.health() ?? {ok: true, error: null};
      const status = !database.ok ? 'error' : l.sensor?.connected && l.fan?.connected ? 'ok' : 'degraded';
      json(res, database.ok ? 200 : 503, {
        status,
        version: VERSION,
        uptimeSeconds: Math.round(process.uptime()),
        recording: ctx.workouts?.activeId != null,
        sensor: Boolean(l.sensor?.connected),
        fan: Boolean(l.fan?.connected),
        links: {sensor: link(l.sensor), fan: link(l.fan)},
        database,
      });
    },
  },
];

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/telemetry',
    handler: (ctx, _req, res) => json(res, 200, ctx.store.snapshot(ctx.clock())),
  },
  {
    method: 'GET',
    path: '/api/status',
    handler: (ctx, _req, res) => {
      const s = ctx.store.snapshot(ctx.clock());
      json(res, 200, {
        version: s.version,
        timestamp: s.timestamp,
        links: s.links,
        devices: s.devices,
        readiness: s.readiness,
        control: s.control,
      });
    },
  },
  {
    method: 'GET',
    path: '/api/activity',
    handler: (ctx, _req, res) => json(res, 200, {items: ctx.controller ? ctx.controller.entries() : []}),
  },
  {
    method: 'GET',
    path: '/api/history',
    handler: (ctx, _req, res, {url}) => {
      const minutes = Number(url.searchParams.get('minutes') ?? 15);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 15)
        return json(res, 400, {error: 'minutes must be integer 1..15'});
      json(res, 200, {retention: 'memory 15m', points: ctx.history.list(minutes, ctx.clock())});
    },
  },
  {
    method: 'GET',
    path: '/api/events',
    handler: (ctx, req, res, {url}) => {
      // Ein Browser, der ohne Abmelden verschwand (schwaches WLAN, Fire TV im Standby), hält seinen
      // Socket minutenlang. Den ältesten Strom trennen statt den neu verbindenden Browser abzuweisen.
      if (ctx.clients.size >= MAX_STREAMS) {
        const oldest = ctx.clients.values().next().value;
        ctx.clients.delete(oldest);
        oldest.res.destroy();
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      // ?v=2 (Oberfläche 4.0): schlanker Strom mit „state“ und „live“; ohne: volles „telemetry“ wie bisher.
      const streamer = url.searchParams.get('v') === '2' ? createStreamer() : null;
      const client = {req, res, streamer};
      ctx.clients.add(client);
      const snap = ctx.store.snapshot(ctx.clock());
      if (streamer) for (const [name, data] of streamer.next(snap, ctx.clock())) sendEvent(res, name, data);
      else sendEvent(res, 'telemetry', snap);
      res.on('close', () => ctx.clients.delete(client));
    },
  },
];
