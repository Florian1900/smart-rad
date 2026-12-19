// @ts-check
// Routen als Tabellen statt einer langen if-Kette. Pfade sind feste Zeichenketten oder reguläre
// Ausdrücke; deren Gruppen kommen als params im Handler an.

/**
 * Alles, was die Routen brauchen. Wird einmal in createAppServer gebaut.
 * @typedef {object} Context
 * @property {import('../store.js').TelemetryStore} store
 * @property {import('../types.js').Clock} clock
 * @property {import('../history.js').RecentHistory} history
 * @property {import('../control.js').FanController | null} controller
 * @property {import('../auth.js').PinAuth} auth
 * @property {import('../workouts.js').WorkoutStore | null} workouts
 * @property {import('../insights.js').TrainingInsights | null} insights
 * @property {boolean} cookieSecure
 * @property {string | null} publicOrigin normalisiert (https://rad.example.org)
 * @property {(host: string | undefined) => boolean} hostAllowed Host-Header erlaubt? (DNS-Rebinding)
 * @property {Set<{req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, streamer?: ReturnType<typeof import('../live-stream.js').createStreamer> | null}>} clients
 * @property {{error: string | null}} recording Zustand der 1-Hz-Aufzeichnung
 * @property {SensorWriter | null} sensor Sensorstation
 * @property {import('../calibration.js').Calibration | null} calibration Kalibrierung der Eigenwärme (3.1)
 * @property {import('../ftp-test.js').FtpTest | null} [ftpTest] geführter FTP-Test (4.2)
 * @property {import('../heater.js').Heater | null} [heater] Hütte vorheizen (4.3)
 * @property {import('../strava.js').Strava | null} [strava] Strava-Upload (4.4)
 */
/**
 * @typedef {{setText(name: string, value: string): Promise<boolean>, setNumber?(name: string, value: number):
 *   Promise<boolean>, setSwitch?(name: string, on: boolean): Promise<boolean>}} SensorWriter
 */

/**
 * @typedef {object} RouteInput
 * @property {URL} url
 * @property {string[]} params Gruppen aus dem Pfad-Ausdruck
 * @property {any} body Geprüfter JSON-Body (nur POST)
 */

/**
 * @typedef {object} Route
 * @property {'GET' | 'POST' | 'DELETE'} method
 * @property {string | RegExp} path
 * @property {(ctx: Context, req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse,
 *   input: RouteInput) => unknown} handler
 */

/**
 * @param {Route[]} routes
 * @param {string | undefined} method
 * @param {string} pathname
 * @returns {{route: Route, params: string[]} | null}
 */
export function findRoute(routes, method, pathname) {
  for (const route of routes) {
    if (route.method !== method) continue;
    if (typeof route.path === 'string') {
      if (route.path === pathname) return {route, params: []};
      continue;
    }
    const m = route.path.exec(pathname);
    if (m) return {route, params: m.slice(1)};
  }
  return null;
}
