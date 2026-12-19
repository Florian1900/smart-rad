// @ts-check
// 4.4: Strava – App-Daten (Client-ID, Secret nur schreibbar), Verbinden (OAuth), Trennen und Hochladen per Knopf.
// Der Rücksprung von Strava ist öffentlich: Das Sitzungs-Cookie (SameSite=Strict) fehlt beim Sprung von strava.com.
// Er ist an den einmaligen state gebunden, den nur eine angemeldete Sitzung bekommt (src/strava.js).
import {json} from '../http/respond.js';

/**
 * @param {import('node:http').ServerResponse} res
 * @param {{ok: boolean, code?: number, error?: string} & Record<string, unknown>} r
 */
function reply(res, r) {
  if (res.destroyed) return;
  if (!r.ok) {
    const {ok: _ok, code, error, ...rest} = r;
    return json(res, code ?? 400, {error: error ?? 'Fehler', ...rest});
  }
  const {ok: _ok, code: _code, ...rest} = r;
  json(res, 200, rest);
}

/**
 * @param {(s: import('../strava.js').Strava, body: any, req: import('node:http').IncomingMessage,
 *   params: string[]) => any} fn
 * @returns {import('../http/router.js').Route['handler']}
 */
const withStrava =
  fn =>
  async (ctx, req, res, {body, params}) => {
    if (!ctx.strava) return json(res, 503, {error: 'Strava nicht verfügbar'});
    const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    reply(res, await fn(ctx.strava, input, req, params ?? []));
  };

const escapeHtml = (/** @type {string} */ s) =>
  s.replace(/[<>&"']/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;'})[c] ?? c);

/**
 * Kleine Zwischenseite nach dem Rücksprung: Meta-Refresh zurück in die App. Diese Weiterleitung geht von der
 * eigenen Seite aus (same-site), deshalb schickt der Browser das Sitzungs-Cookie wieder mit.
 * @param {import('node:http').ServerResponse} res
 * @param {{ok: boolean, error?: string}} r
 */
function landing(res, r) {
  const target = '/#/settings/connections';
  const text = r.ok ? 'Mit Strava verbunden.' : `Nicht verbunden: ${r.error ?? 'Fehler'}`;
  res.writeHead(r.ok ? 200 : 400, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
  });
  res.end(
    '<!DOCTYPE html><html lang="de"><head><meta charset="utf-8">' +
      `<meta http-equiv="refresh" content="${r.ok ? 1 : 4};url=${target}">` +
      '<meta name="viewport" content="width=device-width, initial-scale=1"><title>SMART RAD · Strava</title></head>' +
      `<body><p>${escapeHtml(text)}</p><p><a href="${target}">Zurück zu SMART RAD</a></p></body></html>`,
  );
}

/** @type {import('../http/router.js').Route[]} */
export const publicRoutes = [
  {
    method: 'GET',
    path: '/api/strava/callback',
    handler: async (ctx, _req, res, {url}) => {
      if (!ctx.strava) return json(res, 503, {error: 'Strava nicht verfügbar'});
      const q = url.searchParams;
      const r = await ctx.strava.exchange({
        state: q.get('state') ?? undefined,
        code: q.get('code') ?? undefined,
        scope: q.get('scope') ?? undefined,
        error: q.get('error') ?? undefined,
      });
      landing(res, r);
    },
  },
];

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {method: 'GET', path: '/api/strava', handler: withStrava(s => ({ok: true, ...s.info()}))},
  {method: 'POST', path: '/api/strava/app', handler: withStrava((s, b) => s.setApp(b))},
  {
    method: 'POST',
    path: '/api/strava/connect',
    // Origin ist hier schon geprüft (originAllowed: gleiche Herkunft oder PUBLIC_ORIGIN).
    handler: withStrava((s, b, req) => s.authorize({origin: req.headers.origin, paste: b.paste === true})),
  },
  {method: 'POST', path: '/api/strava/code', handler: withStrava((s, b) => s.exchangeUrl(b.url))},
  {method: 'POST', path: '/api/strava/disconnect', handler: withStrava(s => s.disconnect())},
  {method: 'DELETE', path: '/api/strava', handler: withStrava(s => s.remove())},
  {
    method: 'GET',
    path: /^\/api\/workouts\/(\d+)\/strava$/,
    handler: withStrava((s, _b, _req, [id]) => ({ok: true, upload: s.uploadView(Number(id))})),
  },
  {
    method: 'POST',
    path: /^\/api\/workouts\/(\d+)\/strava$/,
    handler: withStrava((s, b, _req, [id]) =>
      s.upload(Number(id), {name: b.name, description: b.description, sportType: b.sportType}),
    ),
  },
  {
    method: 'DELETE',
    path: /^\/api\/workouts\/(\d+)\/strava$/,
    handler: withStrava((s, _b, _req, [id]) => s.reset(Number(id))),
  },
  {
    method: 'POST',
    path: /^\/api\/workouts\/(\d+)\/strava\/check$/,
    handler: withStrava((s, _b, _req, [id]) => s.check(Number(id))),
  },
];
