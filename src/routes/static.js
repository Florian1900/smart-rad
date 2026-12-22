// @ts-check
// Ausgelieferte Dateien: feste Liste, kein Verzeichnis-Zugriff. Anmeldeseite öffentlich, Rest hinter der PIN.
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {page, font, media, redirect} from '../http/respond.js';

const pub = join(dirname(fileURLToPath(import.meta.url)), '../public');
const HTML = 'text/html; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';

/** Frontend-ES-Module unter /js/. */
export const MODULES = [
  'core',
  'charts',
  'ui',
  'dom',
  'store',
  'nav',
  'device',
  'spatial',
  'stream',
  'session',
  'awake',
  'fullscreen',
  'shell',
  'model',
  'views/parts',
  'views/trace',
  'views/ride',
  'views/full',
  'views/history',
  'views/workout',
  'views/ftp',
  'views/heater',
  'views/settings/heater',
  'views/settings/connections',
  'strava-card',
  'history-model',
  'views/settings',
  'settings-model',
  'settings-control-model',
  'settings-devices-model',
  'views/settings/kit',
  'views/settings/cooling',
  'views/settings/control',
  'views/settings/climate',
  'views/settings/devices',
  'views/settings/problems',
  'views/settings/athlete',
  'views/settings/display',
  'views/settings/backup',
  'views/settings/log',
  'views/settings/access',
];

/** @type {Record<string, import('../http/respond.js').StaticFile>} */
const files = {
  '/': {type: HTML, file: join(pub, 'index.html')},
  '/app.js': {type: JS, file: join(pub, 'app.js')},
  '/style.css': {type: CSS, file: join(pub, 'style.css')},
};
for (const name of MODULES) files[`/js/${name}.js`] = {type: JS, file: join(pub, `js/${name}.js`)};

/** Gemeinsame Module für Server und Browser unter /shared/. */
export const SHARED = ['zones', 'efforts', 'settings'];
for (const name of SHARED) files[`/shared/${name}.js`] = {type: JS, file: join(pub, `shared/${name}.js`)};

// Eigene Schrift für das Cockpit (SIL OFL); CSP default-src 'self' erlaubt sie.
/** @type {Record<string, import('../http/respond.js').StaticFile>} */
const fonts = {};
for (const w of [500, 600, 700])
  fonts[`/fonts/barlow-semi-condensed-${w}.woff2`] = {
    type: 'font/woff2',
    file: join(pub, `fonts/barlow-semi-condensed-${w}.woff2`),
  };

/** @type {Record<string, import('../http/respond.js').StaticFile>} */
const loginFiles = {
  '/login': {type: HTML, file: join(pub, 'login.html')},
  '/login.js': {type: JS, file: join(pub, 'login.js')},
  '/login.css': {type: CSS, file: join(pub, 'login.css')},
  // 3.4: lokale Web-App (Startbildschirm, Vollbild); ohne Geheimnisse, daher öffentlich wie die Anmeldeseite.
  '/manifest.webmanifest': {
    type: 'application/manifest+json; charset=utf-8',
    file: join(pub, 'manifest.webmanifest'),
  },
  '/icon.svg': {type: 'image/svg+xml', file: join(pub, 'icon.svg')},
};

/** @type {import('../http/router.js').Route[]} */
export const publicRoutes = Object.entries(loginFiles).map(([path, file]) => ({
  method: 'GET',
  path,
  handler: (ctx, req, res) => {
    if (path === '/login' && ctx.auth.check(req)) return redirect(res, '/');
    page(res, file);
  },
}));

/** 4.0: Wachhalte-Video (stumm, wenige KB), siehe js/awake.js. */
const mediaFiles = {
  '/media/awake.mp4': {type: 'video/mp4', file: join(pub, 'media/awake.mp4')},
  '/media/awake.webm': {type: 'video/webm', file: join(pub, 'media/awake.webm')},
};

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  ...Object.entries(files).map(([path, file]) => ({
    method: /** @type {const} */ ('GET'),
    path,
    handler: (_ctx, _req, res) => page(res, file),
  })),
  ...Object.entries(fonts).map(([path, file]) => ({
    method: /** @type {const} */ ('GET'),
    path,
    handler: (_ctx, _req, res) => font(res, file),
  })),
  ...Object.entries(mediaFiles).map(([path, file]) => ({
    method: /** @type {const} */ ('GET'),
    path,
    handler: (_ctx, req, res) => media(req, res, file),
  })),
];
