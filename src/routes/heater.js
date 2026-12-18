// @ts-check
// 4.3: Hütte vorheizen (Shelly-Steckdose) – Zustand, Einrichtung, Probe, Start und Stopp.
// Das Passwort der Steckdose lässt sich nur setzen, nie lesen.
import {json} from '../http/respond.js';

/**
 * @param {import('node:http').ServerResponse} res
 * @param {{ok: boolean, code?: number, error?: string} & Record<string, unknown>} r
 */
function reply(res, r) {
  if (res.destroyed) return;
  if (!r.ok) return json(res, r.code ?? 400, {error: r.error ?? 'Fehler'});
  const {ok: _ok, code: _code, ...rest} = r;
  json(res, 200, rest);
}

/**
 * @param {(h: import('../heater.js').Heater, body: any) => Promise<any>} fn
 * @returns {import('../http/router.js').Route['handler']}
 */
const withHeater =
  fn =>
  async (ctx, _req, res, {body}) => {
    if (!ctx.heater) return json(res, 503, {error: 'Heizung nicht verfügbar'});
    reply(res, await fn(ctx.heater, body && typeof body === 'object' && !Array.isArray(body) ? body : {}));
  };

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {method: 'GET', path: '/api/heater', handler: withHeater(async h => ({ok: true, ...h.info()}))},
  {method: 'GET', path: '/api/heater/discover', handler: withHeater(h => h.discover())},
  {
    method: 'POST',
    path: '/api/heater/probe',
    handler: withHeater((h, b) => h.probe(b.host, typeof b.password === 'string' ? b.password : null)),
  },
  {method: 'POST', path: '/api/heater/setup', handler: withHeater((h, b) => h.setup(b))},
  {method: 'POST', path: '/api/heater/settings', handler: withHeater((h, b) => h.updateSettings(b))},
  {method: 'POST', path: '/api/heater/test', handler: withHeater(h => h.test())},
  {method: 'POST', path: '/api/heater/start', handler: withHeater((h, b) => h.start(b))},
  {method: 'POST', path: '/api/heater/stop', handler: withHeater(h => h.stop())},
  {method: 'DELETE', path: '/api/heater', handler: withHeater(h => h.remove())},
];
