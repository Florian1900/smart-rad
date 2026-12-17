// Bluetooth-Geräte automatisch: Die Sensorstation meldet Geräte in der Nähe, SMART RAD zeigt sie an und
// schickt die Auswahl (feste Adresse oder „auto“) an die Text-Entität des ESP.
import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore} from '../src/store.js';
import {startRig, until} from './helpers/harness.mjs';

const LIST = JSON.stringify([
  {k: 'h', m: 'aa:bb:cc:dd:ee:01', n: 'COROS HRM 1', r: -58, a: 1},
  {k: 'h', m: 'AA:BB:CC:DD:EE:02', n: 'COROS HRM 2', r: -80, a: 3},
  {k: 't', m: 'F1:00:00:00:00:10', n: 'KICKR CORE 2 1A2B', r: -66, a: 0},
  {k: 'h', m: 'kaputt', n: 'x'},
]);

test('Store: Geräteliste wird gelesen, kaputte Einträge verworfen, Slots erkannt', () => {
  const now = Date.parse('2026-11-03T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  assert.equal(store.nearby().available, false, 'alte Firmware ohne Gerätesuche');
  store.ingest('sensor', 'nearby', {state: LIST}, now);
  store.ingest('sensor', 'hrAddress', {state: 'AA:BB:CC:DD:EE:02'}, now);
  store.ingest('sensor', 'trainerAddress', {state: 'auto'}, now);
  const n = store.nearby();
  assert.equal(n.available, true);
  assert.equal(n.devices.length, 3);
  assert.deepEqual(n.devices[0], {
    kind: 'heartRate',
    mac: 'AA:BB:CC:DD:EE:01',
    name: 'COROS HRM 1',
    rssi: -58,
    ageSeconds: 1,
  });
  assert.equal(n.devices[2].kind, 'trainer');
  assert.deepEqual(n.heartRate, {selected: 'AA:BB:CC:DD:EE:02', auto: false, unknown: false});
  assert.deepEqual(n.trainer, {selected: null, auto: true, unknown: false});
  // Nach einem Neustart der Sensorstation ist der Text leer: unbekannt, nicht „auto“
  store.ingest('sensor', 'trainerAddress', {state: ''}, now);
  assert.deepEqual(store.nearby().trainer, {selected: null, auto: false, unknown: true});
  store.ingest('sensor', 'trainerAddress', {state: 'auto'}, now);
  store.ingest('sensor', 'nearby', {state: '{kein json'}, now);
  assert.deepEqual(store.nearby().devices, []);
});

test(
  'Auswahl Ende zu Ende: feste Adresse und „auto“ landen in der Sensorstation',
  {timeout: 30000},
  async () => {
    const rig = await startRig();
    rig.sim.nearby = LIST;
    try {
      await rig.start();
      await rig.login();
      const t = await until(
        () => rig.get('/api/telemetry').then(x => (x.nearby?.devices?.length === 3 ? x : null)),
        8000,
        'Geräteliste',
      );
      assert.equal(t.nearby.available, true);
      const select = body => rig.post('/api/devices/select', body);
      let r = await select({slot: 'heartRate', address: 'aa:bb:cc:dd:ee:02'});
      assert.equal(r.status, 202);
      assert.equal(rig.sensor.texts.get('Puls Adresse'), 'AA:BB:CC:DD:EE:02');
      await until(
        () => rig.get('/api/telemetry').then(x => x.nearby.heartRate.selected === 'AA:BB:CC:DD:EE:02'),
        5000,
        'Auswahl zurückgemeldet',
      );
      r = await select({slot: 'trainer', address: 'auto'});
      assert.equal(r.status, 202);
      assert.equal(rig.sensor.texts.get('Trainer Adresse'), 'auto');
      assert.equal((await select({slot: 'puls', address: 'auto'})).status, 400);
      assert.equal((await select({slot: 'heartRate', address: 'AA:BB'})).status, 400);
      assert.equal((await select({slot: 'heartRate', address: 'auto; rm -rf'})).status, 400);
    } catch (e) {
      console.error('SERVER LOG:\n' + rig.log);
      throw e;
    } finally {
      await rig.stop();
    }
  },
);

test(
  'alte Sensorstation-Firmware ohne Slots: verständliche Meldung statt stiller Fehler',
  {timeout: 30000},
  async () => {
    const rig = await startRig({sensorTexts: []});
    try {
      await rig.start();
      await rig.login();
      await until(() => rig.status().then(s => s.links.sensor.connected), 8000, 'verbunden');
      const r = await rig.post('/api/devices/select', {slot: 'heartRate', address: 'auto'});
      assert.equal(r.status, 502);
      assert.match(
        (await r.json()).error,
        /„Puls Adresse“ gibt es auf dem ESP nicht – Firmware aktualisieren/,
      );
    } finally {
      await rig.stop();
    }
  },
);
