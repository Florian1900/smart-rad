// 3.6: Einstellungen exportieren/importieren (ohne Zugangsdaten) und Diagnose der Temperaturkorrektur.
import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore} from '../src/store.js';
import {diagnose} from '../src/diagnosis.js';

test(
  'Export enthält keine Zugangsdaten; Import prüft Format, Bestätigung und Grenzen',
  {timeout: 30000},
  async () => {
    const {startRig} = await import('./helpers/harness.mjs');
    const rig = await startRig({firmware3: true});
    try {
      await rig.start();
      await rig.login();
      const exp = await rig.get('/api/settings/export');
      assert.equal(exp.format, 'smart-rad-settings');
      const text = JSON.stringify(exp).toLowerCase();
      for (const word of ['pin', 'password', 'passwort', 'secret', 'token', 'key"'])
        assert.ok(!text.includes(word), `kein „${word}“ im Export`);
      assert.ok(exp.control.settings && exp.smart.profile === 'smart');
      assert.equal((await rig.post('/api/settings/import', {data: exp})).status, 400, 'ohne Bestätigung');
      assert.equal(
        (await rig.post('/api/settings/import', {data: {format: 'x'}, confirm: 'IMPORT'})).status,
        400,
      );
      const releasedBefore = (await rig.get('/api/telemetry')).control.smart.released;
      const changed = structuredClone(exp);
      changed.smart = {profile: 'intervalle', personalBias: 6, warmupScale: 0.85, released: !releasedBefore};
      const key = Object.keys(changed.control.settings).find(k => k === 'resendSeconds') ?? null;
      if (key) changed.control.settings[key] = 0;
      changed.athlete = {ftp: 255, weightKg: 74, hrMax: 186};
      let r = await rig.post('/api/settings/import', {data: changed, confirm: 'IMPORT'});
      const body = await r.json();
      assert.equal(r.status, 200, JSON.stringify(body));
      assert.ok(
        body.done.some(d => d.startsWith('Regelwerte')),
        JSON.stringify(body),
      );
      const after = await rig.get('/api/settings/export');
      assert.deepEqual(after.smart, {profile: 'intervalle', personalBias: 6, warmupScale: 0.85});
      assert.equal(after.athlete.ftp, 255);
      const bad = structuredClone(after);
      bad.control.settings[Object.keys(bad.control.settings)[0]] = 999999;
      r = await rig.post('/api/settings/import', {data: bad, confirm: 'IMPORT'});
      assert.equal(r.status, 400, 'Wert außerhalb wird abgelehnt');
      const smart = await rig.get('/api/smart');
      assert.equal(smart.profile, 'intervalle', 'nach Ablehnung unverändert');
      const released = await rig.get('/api/telemetry');
      assert.equal(released.control.smart.released, releasedBefore, 'Freigabe nie importiert');
    } finally {
      await rig.stop();
    }
  },
);

test('Diagnose: Sensorfehler, Restwärme unbekannt, vorläufige Kalibrierung, unterschiedliche Firmware', () => {
  const now = Date.parse('2026-12-17T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.setLink('fan', {connected: true, since: new Date(now).toISOString()});
  store.ingest('sensor', 'firmware', {value: '3.0.0'}, now);
  store.ingest('sensor', 'tempOperation', {value: 'Restwärme unbekannt'}, now);
  store.ingest('sensor', 'tempCalibration', {value: 'vorläufig'}, now);
  store.ingest('fan', 'fanFirmware', {value: '2.1.0'}, now);
  const ids = diagnose(store, now).map(p => p.id);
  for (const id of ['temp-residual', 'temp-uncalibrated', 'firmware-mismatch'])
    assert.ok(ids.includes(id), id);
  store.ingest('sensor', 'tempOperation', {value: 'Fehler'}, now);
  store.ingest('fan', 'fanFirmware', {value: '3.0.1'}, now);
  const p = diagnose(store, now);
  assert.equal(p.find(x => x.id === 'temp-fault')?.tone, 'warn');
  assert.ok(!p.some(x => x.id === 'firmware-mismatch'), 'gleiche Hauptversion');
});
