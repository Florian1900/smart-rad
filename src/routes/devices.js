// @ts-check
// Bluetooth-Geräte der Sensorstation auswählen: je Slot (Puls, Trainer) eine feste Adresse oder „auto“.
// Die Auswahl schreibt SMART RAD in die Text-Entität der Sensorstation; der ESP merkt sie sich im Flash.
import {json} from '../http/respond.js';

const SLOTS = /** @type {const} */ ({heartRate: 'hrAddress', trainer: 'trainerAddress'});
const MAC = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/i;

/** @type {import('../http/router.js').Route[]} */
export const routes = [
  {
    method: 'POST',
    path: '/api/devices/select',
    handler: async (ctx, _req, res, {body}) => {
      const slot = body?.slot,
        address = typeof body?.address === 'string' ? body.address.trim() : '';
      if (slot !== 'heartRate' && slot !== 'trainer')
        return json(res, 400, {error: 'Slot muss heartRate oder trainer sein'});
      if (address !== 'auto' && !MAC.test(address))
        return json(res, 400, {error: 'Adresse muss AA:BB:CC:DD:EE:FF oder auto sein'});
      if (!ctx.store.hardware[slot].present)
        return json(res, 409, {error: `${ctx.store.hardware[slot].name}: nicht eingerichtet`});
      if (!ctx.sensor || !ctx.store.links.sensor.connected)
        return json(res, 409, {error: 'Sensorstation nicht erreichbar'});
      const entity = ctx.store.entityMaps.sensor[SLOTS[slot]].name;
      try {
        await ctx.sensor.setText(entity, address === 'auto' ? 'auto' : address.toUpperCase());
      } catch (e) {
        return json(res, 502, {error: `Sensorstation: ${String(e?.message ?? e).slice(0, 160)}`});
      }
      json(res, 202, {
        accepted: true,
        message:
          address === 'auto'
            ? 'Automatische Auswahl aktiv – die Sensorstation verbindet sich selbst.'
            : 'Gespeichert – die Sensorstation verbindet sich mit diesem Gerät.',
      });
    },
  },
];
