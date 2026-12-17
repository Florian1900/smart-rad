// @ts-check
// 3.6: Einstellungen exportieren und importieren – Regelwerte, Smart Auto, Athletenprofil. Keine Zugangsdaten:
// PIN, ESP-Passwörter und Schlüssel stehen in secrets/ bzw. der Konfiguration und gehören nie in die Datei.
import {json} from '../http/respond.js';
import {VERSION} from '../version.js';
import {PROFILES, WARMUP_SCALE_LIMITS} from '../learn.js';
import {PERSONAL_BIAS_LIMIT} from '../demand.js';

export const FORMAT = 'smart-rad-settings';

/**
 * Importierbare Werte von Smart Auto: Schlüssel, Bezeichnung, Prüfung (dieselben Grenzen wie in der Oberfläche).
 * @type {[key: 'profile' | 'personalBias' | 'warmupScale', label: string, valid: (v: any) => boolean][]}
 */
const SMART_FIELDS = [
  ['profile', 'Profil', v => typeof v === 'string' && Object.hasOwn(PROFILES, v)],
  ['personalBias', 'persönlicher Regler', v => Number.isInteger(v) && Math.abs(v) <= PERSONAL_BIAS_LIMIT],
  [
    'warmupScale',
    'Aufwärmen',
    v => Number.isFinite(v) && v >= WARMUP_SCALE_LIMITS[0] && v <= WARMUP_SCALE_LIMITS[1],
  ],
];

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
      if (c && d.smart && typeof d.smart === 'object') {
        // Jeder Wert einzeln: ungültige landen in „übersprungen“, ein Speicherfehler bricht ab (wie bei den
        // Regelwerten). „Übernommen“ nennt nur, was wirklich übernommen wurde.
        const applied = [];
        for (const [key, label, valid] of SMART_FIELDS) {
          const value = d.smart[key];
          if (value === undefined) continue;
          if (!valid(value)) {
            skipped.push(`Smart Auto: ${label} (ungültiger Wert)`);
            continue;
          }
          const r = c.changeSmart(key, value, 'Import');
          if (!r || r.code >= 400)
            return json(res, r?.code ?? 500, {
              error: `Smart Auto (${label}): ${r?.error ?? 'nicht übernommen'}`,
              done,
              skipped,
            });
          applied.push(label);
        }
        if (applied.length) done.push(`Smart Auto (${applied.join(', ')})`);
      }
      if (ctx.workouts && d.athlete && typeof d.athlete === 'object') {
        let r;
        try {
          r = ctx.workouts.setAthlete(d.athlete);
        } catch (e) {
          const reason = String(e?.message ?? e).slice(0, 160);
          return json(res, 500, {error: `Athletenprofil: nicht gespeichert (${reason})`, done, skipped});
        }
        if (r?.ok === false) skipped.push(`Athletenprofil (${r.error})`);
        else done.push('Athletenprofil');
      }
      json(res, 200, {done, skipped, note: 'Freigabe von Smart Auto und Automatik werden nie importiert.'});
    },
  },
];
