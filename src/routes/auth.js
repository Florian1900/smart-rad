// @ts-check
// Anmeldung mit PIN, Abmeldung und Sitzungsprüfung.
import {json, jsonBody, originAllowed} from '../http/respond.js';

/** @type {import('../http/router.js').Route[]} */
export const publicRoutes = [
  {
    method: 'POST',
    path: '/api/login',
    handler: async (ctx, req, res) => {
      if (!originAllowed(req, ctx.publicOrigin)) return json(res, 403, {error: 'Unzulässige Anfrage'});
      const data = await jsonBody(req, 256);
      const result = await ctx.auth.login(data?.pin, req);
      if (!result.ok) {
        if (result.limited && result.retryAfterMs)
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
        return json(res, result.limited ? 429 : 401, {
          error: result.limited ? 'Zu viele Versuche – später erneut versuchen' : 'PIN nicht korrekt',
        });
      }
      res.setHeader('Set-Cookie', ctx.auth.cookieHeader(result.token, {secure: ctx.cookieSecure}));
      json(res, 200, {ok: true});
    },
  },
];

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {method: 'GET', path: '/api/me', handler: (_ctx, _req, res) => json(res, 200, {authenticated: true})},
  {
    method: 'POST',
    path: '/api/logout',
    handler: (ctx, req, res) => {
      ctx.auth.logout(req);
      res.setHeader('Set-Cookie', ctx.auth.clearCookie({secure: ctx.cookieSecure}));
      json(res, 200, {ok: true});
    },
  },
];
