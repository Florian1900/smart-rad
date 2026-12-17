// @ts-check
// 3.6: Einstellungen exportieren und importieren – Regelwerte, Smart Auto, Athletenprofil. Keine Zugangsdaten:
// PIN, ESP-Passwörter und Schlüssel stehen in secrets/ bzw. der Konfiguration und gehören nie in die Datei.
import {json} from '../http/respond.js';
import {VERSION} from '../version.js';
import {PROFILES} from '../learn.js';
import {PERSONAL_BIAS_LIMIT} from '../demand.js';

export const FORMAT = 'smart-rad-settings';

/** @param {import('../http/router.js').Context} ctx */
export function exportSettings(ctx) {
  const c = ctx.controller,
    a = ctx.workouts?.athlete() ?? null;
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    control: c
      ? {levels: c.rule.labels, signals: c.rule.signals.map(s => s.key), settings: c.settings}
      : null,
    smart: c
      ? {
          profile: c.smartConf.profile,
          personalBias: c.smartConf.personalBias,
          warmupScale: c.smartConf.warmupScale,
        }
      : null,
    athlete: a ? {ftp: a.ftp ?? null, weightKg: a.weightKg ?? null, hrMax: a.hrMax ?? null} : null,
  };
}

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'GET',
    path: '/api/settings/export',
    handler: (ctx, _req, res) => json(res, 200, exportSettings(ctx)),
  },
  {
    method: 'POST',
    path: '/api/settings/import',
    handler: (ctx, _req, res, {body}) => {
      const d = body?.data;
      if (body?.confirm !== 'IMPORT') return json(res, 400, {error: 'Import nicht bestätigt'});
      if (!d || d.format !== FORMAT) return json(res, 400, {error: 'Keine SMART-RAD-Einstellungsdatei'});
      const done = [],
        skipped = [];
      const c = ctx.controller;
      if (c && d.control?.settings) {
        const sameShape =
          JSON.stringify(d.control.levels) === JSON.stringify(c.rule.labels) &&
          JSON.stringify(d.control.signals) === JSON.stringify(c.rule.signals.map(s => s.key));
        if (!sameShape) skipped.push('Regelwerte (andere Stufen oder Eingänge)');
        else {
          const r = c.importSettings(d.control.settings);
          if (r.code >= 400) return json(res, r.code, {error: `Regelwerte: ${r.error}`});
          done.push(`Regelwerte (${r.applied?.length ?? 0})`);
        }
      }
      if (c && d.smart) {
        const s = d.smart;
        if (typeof s.profile === 'string' && Object.hasOwn(PROFILES, s.profile))
          c.changeSmart('profile', s.profile, 'Import');
        if (Number.isInteger(s.personalBias) && Math.abs(s.personalBias) <= PERSONAL_BIAS_LIMIT)
          c.changeSmart('personalBias', s.personalBias, 'Import');
        if (Number.isFinite(s.warmupScale) && s.warmupScale >= 0.5 && s.warmupScale <= 1.5)
          c.changeSmart('warmupScale', s.warmupScale, 'Import');
        done.push('Smart Auto (Profil, Regler)');
      }
      if (ctx.workouts && d.athlete && typeof d.athlete === 'object') {
        const r = ctx.workouts.setAthlete(d.athlete);
        if (r?.ok === false) skipped.push(`Athletenprofil (${r.error})`);
        else done.push('Athletenprofil');
      }
      json(res, 200, {done, skipped, note: 'Freigabe von Smart Auto und Automatik werden nie importiert.'});
    },
  },
];
