// @ts-check
// 3.5: Profile, lernende Vorschläge (mit Zustimmung) und Rückgängig für Smart Auto.
import {json} from '../http/respond.js';
import {PROFILES, suggest} from '../learn.js';

/** @param {import('../http/router.js').Context} ctx */
function suggestionsOf(ctx) {
  const c = ctx.controller,
    w = ctx.workouts;
  if (!c || !w) return [];
  return suggest(w.comfortFeedback(), c.smartConf);
}

/**
 * Smart Auto: Profil, Regler, Vorschläge, Verlauf (auch für /api/app). null ohne Lüftersteuerung.
 * @param {import('../http/router.js').Context} ctx
 */
export function smartBody(ctx) {
  const c = ctx.controller;
  if (!c) return null;
  return {
    profile: c.smartConf.profile,
    profiles: Object.entries(PROFILES).map(([id, p]) => ({id, label: p.label, text: p.text})),
    personalBias: c.smartConf.personalBias,
    warmupScale: c.smartConf.warmupScale,
    suggestions: suggestionsOf(ctx),
    history: [...c.smartConf.history].reverse().slice(0, 10),
  };
}

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/smart',
    handler: (ctx, _req, res) => {
      const body = smartBody(ctx);
      if (!body) return json(res, 503, {error: 'Steuerung nicht konfiguriert'});
      json(res, 200, body);
    },
  },
  {
    method: 'POST',
    path: '/api/smart/profile',
    handler: (ctx, _req, res, {body}) => {
      if (!ctx.controller) return json(res, 503, {error: 'Steuerung nicht konfiguriert'});
      const r = ctx.controller.setProfile(body?.profile);
      json(res, r.code, r);
    },
  },
  {
    method: 'POST',
    path: '/api/smart/suggestion',
    handler: (ctx, _req, res, {body}) => {
      if (!ctx.controller) return json(res, 503, {error: 'Steuerung nicht konfiguriert'});
      const s = suggestionsOf(ctx).find(x => x.id === body?.id);
      if (!s) return json(res, 409, {error: 'Vorschlag gibt es nicht (mehr)'});
      const r = ctx.controller.applyLearned(s);
      json(res, r.code, r);
    },
  },
  {
    method: 'POST',
    path: '/api/smart/undo',
    handler: (ctx, _req, res) => {
      if (!ctx.controller) return json(res, 503, {error: 'Steuerung nicht konfiguriert'});
      const r = ctx.controller.undoSmart();
      json(res, r.code, r);
    },
  },
];
