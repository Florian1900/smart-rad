// @ts-check
// Lüfter: Tasten, Automatik, Simulation und Regelparameter. Alle Sicherheitsprüfungen liegen im FanController.
import {json} from '../http/respond.js';

/**
 * @param {(c: import('../control.js').FanController, body: any) => Promise<{code: number}> | {code: number}} run
 * @returns {import('../http/router.js').Route['handler']}
 */
const withController =
  run =>
  async (ctx, _req, res, {body}) => {
    if (!ctx.controller) return json(res, 503, {error: 'Steuerung nicht konfiguriert'});
    const result = await run(ctx.controller, body);
    json(res, result.code, result);
  };

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {method: 'POST', path: '/api/action', handler: withController((c, b) => c.execute(b?.action, b?.confirm))},
  {method: 'POST', path: '/api/settings', handler: withController((c, b) => c.setSetting(b?.key, b?.value))},
  // 3.3: persönlicher Regler von Smart Auto („weniger ↔ mehr Wind“).
  {
    method: 'POST',
    path: '/api/control/smart',
    // {autoArm: boolean} Selbststart · {autoPower: boolean} Lüfter selbst ein/aus · {learn: boolean} aus
    // Rückmeldungen lernen · {levelStarts: boolean} eine Stufentaste schaltet den Lüfter ein · sonst {personalBias}
    handler: withController((c, b) =>
      typeof b?.autoPower === 'boolean'
        ? c.setAutoPower(b.autoPower)
        : typeof b?.autoArm === 'boolean'
          ? c.setAutoArm(b.autoArm)
          : typeof b?.learn === 'boolean'
            ? c.setLearn(b.learn)
            : typeof b?.levelStarts === 'boolean'
              ? c.setLevelStarts(b.levelStarts)
              : c.setPersonalBias(b?.personalBias),
    ),
  },
];
