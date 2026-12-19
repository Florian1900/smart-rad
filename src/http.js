// @ts-check
// HTTP-Server: Sicherheitsheader, PIN-Prüfung, Verteilung auf die Routen in src/routes/ und die
// Live-Schleife (1 Hz: Regel, Aufzeichnung, Vorschau; SSE an alle angemeldeten Browser).
import http from 'node:http';
import {RecentHistory} from './history.js';
import {TrainingInsights} from './insights.js';
import {FtpTest} from './ftp-test.js';
import {Heater} from './heater.js';
import {Strava} from './strava.js';
import {findRoute} from './http/router.js';
import {log as rootLog} from './log.js';
import {
  json,
  redirect,
  originAllowed,
  jsonBody,
  sendEvent,
  hostCheck,
  normalizeOrigin,
} from './http/respond.js';
import * as staticRoutes from './routes/static.js';
import * as authRoutes from './routes/auth.js';
import * as telemetryRoutes from './routes/telemetry.js';
import * as controlRoutes from './routes/control.js';
import * as workoutRoutes from './routes/workouts.js';
import * as exportRoutes from './routes/export.js';
import * as trainingRoutes from './routes/training.js';
import * as ftpRoutes from './routes/ftp.js';
import * as heaterRoutes from './routes/heater.js';
import * as stravaRoutes from './routes/strava.js';
import * as deviceRoutes from './routes/devices.js';
import * as climateRoutes from './routes/climate.js';
import * as replayRoutes from './routes/replay.js';
import * as smartRoutes from './routes/smart.js';
import * as settingsIoRoutes from './routes/settings-io.js';
import * as appRoutes from './routes/app.js';

export {MODULES, SHARED} from './routes/static.js';

/** Ohne Anmeldung erreichbar: Gesundheitsprüfung, Anmeldeseite und der Rücksprung von Strava (an state gebunden). */
const PUBLIC = [
  ...telemetryRoutes.publicRoutes,
  ...staticRoutes.publicRoutes,
  ...authRoutes.publicRoutes,
  ...stravaRoutes.publicRoutes,
];
/** Nur mit gültiger Sitzung. API zuerst, statische Dateien zuletzt. */
const PROTECTED = [
  ...authRoutes.routes,
  ...appRoutes.routes,
  ...telemetryRoutes.routes,
  ...controlRoutes.routes,
  ...stravaRoutes.routes,
  ...workoutRoutes.routes,
  ...exportRoutes.routes,
  ...trainingRoutes.routes,
  ...ftpRoutes.routes,
  ...heaterRoutes.routes,
  ...deviceRoutes.routes,
  ...climateRoutes.routes,
  ...replayRoutes.routes,
  ...smartRoutes.routes,
  ...settingsIoRoutes.routes,
  ...staticRoutes.routes,
];

const log = rootLog.child('http');

/** Abstand der Vorschaupunkte (15-min-Verlauf) und der regulären SSE-Telemetrie. */
const PREVIEW_MS = 1800;
const HEARTBEAT_MS = 15000;

/**
 * Grenzen gegen hängende oder gezielt langsame Verbindungen (Slowloris). Sie gelten nur, bis eine Anfrage
 * vollständig angekommen ist – der SSE-Strom /api/events (Antwort über Stunden) ist davon nicht betroffen.
 * Ein Socket-Leerlauf-Timeout (server.timeout) bleibt bewusst aus (0), sonst bräche ein ruhiger Strom ab.
 */
export const SERVER_LIMITS = Object.freeze({
  /** Ganze Anfrage (Header und Body) muss in 30 s da sein. */
  requestTimeoutMs: 30_000,
  /** Header müssen in 10 s da sein. */
  headersTimeoutMs: 10_000,
  /** Wie oft Node die beiden Grenzen prüft. */
  checkIntervalMs: 5_000,
  /** Gleichzeitige Verbindungen (Browser halten je bis zu 6, dazu bis zu 15 Live-Ströme). */
  maxConnections: 128,
});

/**
 * @typedef {object} AppServerOptions
 * @property {import('./types.js').Clock} [clock]
 * @property {RecentHistory} [history]
 * @property {import('./control.js').FanController | null} [controller]
 * @property {import('./auth.js').PinAuth} auth
 * @property {import('./workouts.js').WorkoutStore | null} [workouts]
 * @property {boolean} [cookieSecure]
 * @property {string | null} [publicOrigin]
 * @property {readonly string[] | null} [allowedHosts] weitere erlaubte Host-Namen (ALLOWED_HOSTS)
 * @property {string | null} [bind] Bind-Adresse (ist sie ein Name, ist er als Host erlaubt)
 * @property {Partial<typeof SERVER_LIMITS>} [limits] nur für Tests: andere Grenzen
 * @property {import('./http/router.js').SensorWriter | null} [sensor] Sensorstation (Geräteauswahl, Kalibrierung)
 * @property {import('./calibration.js').Calibration | null} [calibration]
 * @property {import('./heater.js').Heater | null} [heater] Heizung (4.3); ohne Angabe aus der Datenbank
 * @property {import('./strava.js').Strava | null} [strava] Strava (4.4); ohne Angabe aus der Datenbank
 * @property {string | null} [stravaBase] andere Strava-Adresse (nur der Mock)
 */
/**
 * @param {import('./store.js').TelemetryStore} store
 * @param {AppServerOptions} options
 */
export function createAppServer(
  store,
  {
    clock = () => Date.now(),
    history = new RecentHistory(),
    controller = null,
    auth,
    workouts = null,
    cookieSecure = false,
    publicOrigin = null,
    allowedHosts = null,
    bind = null,
    limits = {},
    sensor = null,
    calibration = null,
    heater = undefined,
    strava = undefined,
    stravaBase = null,
  } = /** @type {any} */ ({}),
) {
  if (!auth || typeof auth.check !== 'function' || typeof auth.login !== 'function')
    throw new Error('PIN-Authentifizierung ist Pflicht');

  /** @type {import('./http/router.js').Context} */
  const ctx = {
    store,
    clock,
    history,
    controller,
    auth,
    workouts,
    insights: workouts ? new TrainingInsights(workouts) : null,
    cookieSecure,
    publicOrigin: normalizeOrigin(publicOrigin),
    hostAllowed: hostCheck({publicOrigin, bind, allowed: allowedHosts}),
    clients: new Set(),
    sensor,
    calibration,
    recording: {error: null},
    // 4.2: geführter FTP-Test (läuft im 1-Hz-Takt, Phasen als Runden).
    ftpTest: workouts ? new FtpTest({workouts, snapshot: () => store.snapshot(clock())}) : null,
    // 4.3: Hütte vorheizen (Shelly-Steckdose; schaltet nur, wenn eingerichtet und gestartet).
    heater:
      heater !== undefined
        ? heater
        : workouts
          ? new Heater({
              db: workouts.db,
              clock,
              rideId: () => workouts.activeId,
              event: (kind, detail) => workouts.event(kind, detail),
            })
          : null,
    // 4.4: Strava – Upload per Knopf (nur mit eigener API-App und Verbindung).
    strava:
      strava !== undefined
        ? strava
        : workouts
          ? new Strava({db: workouts.db, workouts, ...(stravaBase ? {base: stravaBase} : {})})
          : null,
  };
  if (ctx.ftpTest || ctx.heater) {
    const {ftpTest: test, heater: heat} = ctx;
    store.trainingView = () => ({ftpTest: test ? test.view() : null, heater: heat ? heat.view() : null});
  }
  const live = startLiveLoop(ctx);

  const lim = {...SERVER_LIMITS, ...limits};
  const options = {
    requestTimeout: lim.requestTimeoutMs,
    headersTimeout: lim.headersTimeoutMs,
    connectionsCheckingInterval: lim.checkIntervalMs,
  };
  const server = http.createServer(options, async (req, res) => {
    try {
      await handle(ctx, req, res);
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const kind = e?.message;
      json(res, kind === 'too-large' ? 413 : kind === 'bad-json' ? 400 : 500, {
        error:
          kind === 'too-large'
            ? 'Anfrage zu groß'
            : kind === 'bad-json'
              ? 'Ungültiges JSON'
              : 'Interner Serverfehler',
      });
    }
  });
  server.maxConnections = lim.maxConnections;
  const close = server.close.bind(server);
  server.close = (...args) => {
    live.stop();
    return close(...args);
  };
  server.on('close', live.stop);
  return server;
}

/** Methoden, die es für einen Pfad gibt (für 405 mit Allow-Header statt 404). */
const METHODS = /** @type {const} */ (['GET', 'POST', 'DELETE']);

/** Unbekannte Host-Namen nur einmal je Name loggen (begrenzt, damit das Log nicht volläuft). */
const reportedHosts = new Set();

/**
 * Reihenfolge der Prüfungen: Adresse (URL, Host) → öffentliche Route → Sitzung → Route und Methode →
 * Herkunft (CSRF) → Body.
 * @param {import('./http/router.js').Context} ctx
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
async function handle(ctx, req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  let url;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return json(res, 400, {error: 'Ungültige Adresse'});
  }
  // DNS-Rebinding: nur bekannte Host-Namen (siehe hostCheck). /health bleibt für Docker und Skripte offen.
  if (url.pathname !== '/health' && !ctx.hostAllowed(req.headers.host)) {
    const host = String(req.headers.host ?? '').slice(0, 100);
    if (reportedHosts.size < 20 && !reportedHosts.has(host)) {
      reportedHosts.add(host);
      log.warn('Anfrage mit unbekanntem Host-Namen abgewiesen – falls gewollt, in ALLOWED_HOSTS eintragen', {
        host,
      });
    }
    return json(res, 421, {
      error:
        'Unbekannter Host-Name. Ist das deine SMART-RAD-Adresse, trage sie in ALLOWED_HOSTS ein (docs/BETRIEB.md).',
    });
  }

  const open = findRoute(PUBLIC, req.method, url.pathname);
  if (open) return open.route.handler(ctx, req, res, {url, params: open.params, body: null});

  if (!ctx.auth.check(req)) {
    if (req.method === 'GET' && url.pathname === '/') return redirect(res, '/login');
    return json(res, 401, {error: 'PIN-Anmeldung erforderlich'});
  }
  // Gleitende Sitzung: höchstens einmal am Tag wieder volle Laufzeit und ein neues Cookie.
  const renewed = ctx.auth.renew?.(req);
  if (renewed) res.setHeader('Set-Cookie', ctx.auth.cookieHeader(renewed, {secure: ctx.cookieSecure}));

  const hit = findRoute(PROTECTED, req.method, url.pathname);
  if (!hit) {
    const path = url.pathname;
    const allowed = METHODS.filter(m => findRoute(PROTECTED, m, path) || findRoute(PUBLIC, m, path));
    if (!allowed.length) return json(res, 404, {error: 'not found'});
    res.setHeader('Allow', allowed.join(', '));
    return json(res, 405, {error: 'Methode nicht erlaubt'});
  }
  let body = null;
  if (req.method !== 'GET') {
    if (!originAllowed(req, ctx.publicOrigin))
      return json(res, 403, {error: 'Zugriff gesperrt (CSRF/Origin)'});
    if (req.method === 'POST') body = await jsonBody(req);
  }
  return hit.route.handler(ctx, req, res, {url, params: hit.params, body});
}

/**
 * Sekundentakt: Rollmittel, Lüfterregel, 1-Hz-Aufzeichnung; alle 1,8 s Vorschaupunkt und SSE.
 * Änderungen aus dem Store gehen zusätzlich gebündelt (200 ms) an die Browser.
 * @param {import('./http/router.js').Context} ctx
 */
function startLiveLoop(ctx) {
  const {store, clock, controller, workouts, history, auth, clients} = ctx;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let debounceTimer = null;
  /** @type {number | null} monoton (performance.now): Uhrzeitsprünge setzen die Vorschau nicht aus */
  let lastPreviewAt = null;

  /**
   * @param {any} [snapshot]
   * @param {{v1?: boolean}} [opts] v1: auch die alten Browser (volles Bild als „telemetry“) bedienen
   */
  function publish(snapshot = store.snapshot(clock()), {v1 = true} = {}) {
    const now = clock();
    for (const client of clients) {
      if (!auth.check(client.req)) {
        client.res.end();
        clients.delete(client);
        continue;
      }
      // 4.0: schlanker Strom (1×/s „live“, volles „state“ nur bei Änderung) – siehe live-stream.js.
      if (client.streamer)
        for (const [name, data] of client.streamer.next(snapshot, now)) sendEvent(client.res, name, data);
      else if (v1) sendEvent(client.res, 'telemetry', snapshot);
    }
  }
  const unsubscribe = store.onChange(() => {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      publish();
    }, 200);
  });
  const sampling = setInterval(() => {
    const now = clock();
    store.tick?.(now);
    try {
      controller?.step?.(now);
    } catch (e) {
      log.error('Lüfterregel', {err: e});
    }
    try {
      ctx.calibration?.tick(now);
    } catch (e) {
      log.error('Kalibrierung', {err: e});
    }
    const snap = store.snapshot(now);
    try {
      workouts?.sample(snap);
      ctx.recording.error = workouts?.writeError ?? null;
    } catch (e) {
      if (!ctx.recording.error) log.error('Trainingsaufzeichnung fehlgeschlagen', {err: e});
      ctx.recording.error = 'Aufzeichnung fehlgeschlagen; Serverprotokoll prüfen';
    }
    try {
      ctx.ftpTest?.tick();
    } catch (e) {
      log.error('FTP-Test', {err: e});
    }
    try {
      ctx.heater?.tick(snap);
    } catch (e) {
      log.error('Heizung', {err: e});
    }
    const t = performance.now();
    if (lastPreviewAt === null || t - lastPreviewAt >= PREVIEW_MS) {
      history.push(snap);
      publish(snap);
      lastPreviewAt = t;
    } else publish(snap, {v1: false}); // schlanker Strom: jede Sekunde
  }, 1000);
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!auth.check(client.req)) {
        client.res.end();
        clients.delete(client);
        continue;
      }
      if (!client.res.destroyed) client.res.write(': heartbeat\n\n');
    }
    auth.prune?.();
  }, HEARTBEAT_MS);

  return {
    stop() {
      clearInterval(sampling);
      clearInterval(heartbeat);
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
      for (const c of clients) c.res.end();
      clients.clear();
    },
  };
}
