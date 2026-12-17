// @ts-check
// 3.1: Klima der Sensorstation (korrigiert/roh, Eigenwärme, Zustände) und Kalibrierungsassistent.
import {json} from '../http/respond.js';

/**
 * @param {import('../http/router.js').Context} ctx
 * @param {import('node:http').ServerResponse} res
 */
function calibrationOf(ctx, res) {
  if (!ctx.calibration) json(res, 503, {error: 'Kalibrierung nicht verfügbar (Datenbank fehlt)'});
  return ctx.calibration;
}

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/climate',
    handler: (ctx, _req, res) =>
      json(res, 200, {climate: ctx.store.climate(ctx.clock()), calibration: ctx.calibration?.view() ?? null}),
  },
  {
    // Schnellabgleich mit einem Thermometer: die Firmware setzt Δ so, dass jetzt dieser Wert gilt.
    method: 'POST',
    path: '/api/climate/reference',
    handler: async (ctx, _req, res, {body}) => {
      const value = Number(body?.value);
      if (!Number.isFinite(value) || value < -20 || value > 50)
        return json(res, 400, {error: 'Temperatur muss −20…50 °C sein'});
      if (!ctx.sensor?.setNumber || !ctx.store.links.sensor.connected)
        return json(res, 409, {error: 'Sensorstation nicht erreichbar'});
      try {
        await ctx.sensor.setNumber(
          ctx.store.entityMaps.sensor.tempReference.name,
          Math.round(value * 10) / 10,
        );
      } catch (e) {
        return json(res, 502, {error: `Sensorstation: ${String(e?.message ?? e).slice(0, 160)}`});
      }
      // Läuft eine Kalibrierung, zählt der Wert dort auch als Referenz.
      if (ctx.calibration?.active()) ctx.calibration.addReference(value);
      json(res, 202, {
        accepted: true,
        message: 'Abgleich gesendet – die Hüttentemperatur zeigt gleich diesen Wert.',
      });
    },
  },
  {
    method: 'POST',
    path: '/api/calibration/start',
    handler: (ctx, _req, res, {body}) => {
      const cal = calibrationOf(ctx, res);
      if (!cal) return;
      const minutesAgo = Number(body?.minutesAgo ?? 0);
      const startedAt =
        Number.isFinite(minutesAgo) && minutesAgo > 0 ? ctx.clock() - minutesAgo * 60_000 : undefined;
      const r = cal.start({note: typeof body?.note === 'string' ? body.note : '', startedAt});
      json(res, r.ok ? 201 : 409, r);
    },
  },
  {
    method: 'POST',
    path: '/api/calibration/reference',
    handler: (ctx, _req, res, {body}) => {
      const cal = calibrationOf(ctx, res);
      if (!cal) return;
      const r = cal.addReference(Number(body?.value));
      json(res, r.ok ? 201 : 400, r);
    },
  },
  {
    method: 'POST',
    path: '/api/calibration/reference/undo',
    handler: (ctx, _req, res) => {
      const cal = calibrationOf(ctx, res);
      if (!cal) return;
      const s = cal.active();
      if (!s) return json(res, 409, {error: 'Keine laufende Kalibrierung'});
      json(res, 200, {removed: cal.removeLastReference(s.id)});
    },
  },
  {
    method: 'POST',
    path: '/api/calibration/stop',
    handler: (ctx, _req, res) => {
      const cal = calibrationOf(ctx, res);
      if (!cal) return;
      const r = cal.stop();
      json(res, r.ok ? 200 : 409, r);
    },
  },
  {
    method: 'POST',
    path: '/api/calibration/cancel',
    handler: (ctx, _req, res) => {
      const cal = calibrationOf(ctx, res);
      if (!cal) return;
      const r = cal.cancel();
      json(res, r.ok ? 200 : 409, r);
    },
  },
  {
    method: 'POST',
    path: '/api/calibration/apply',
    handler: async (ctx, _req, res, {body}) => {
      const cal = calibrationOf(ctx, res);
      if (!cal) return;
      const id = Number(body?.id);
      if (!Number.isInteger(id)) return json(res, 400, {error: 'id fehlt'});
      const r = await cal.apply(id);
      json(res, r.ok ? 200 : 409, r);
    },
  },
  {
    method: 'POST',
    path: '/api/calibration/undo',
    handler: async (ctx, _req, res) => {
      const cal = calibrationOf(ctx, res);
      if (!cal) return;
      const r = await cal.undo();
      json(res, r.ok ? 200 : 409, r);
    },
  },
];
