// Anpassbarkeit: eigene Geräte, Namen und Lüfterstufen über config.json; fehlende Geräte sind kein Fehler.
import test from 'node:test';
import assert from 'node:assert/strict';
import {loadConfig} from '../src/config/index.js';
import {TelemetryStore} from '../src/store.js';
import {FanController} from '../src/control.js';
import {DEFAULT_HARDWARE, withNames, SENSOR_ENTITIES, requiredEntities} from '../src/devices.js';
import {startRig, until} from './helpers/harness.mjs';

const ENV = {SENSOR_URL: 'http://192.0.2.10', FAN_URL: 'http://192.0.2.11'};
const cfg = json => loadConfig({env: ENV, file: 'c', readFile: () => JSON.stringify(json)});

test('Konfiguration: Stufen, Power-Taste, Namen, Geräte und Regel-Eingänge mit verständlichen Fehlern', () => {
  const c = cfg({});
  assert.deepEqual(
    c.fan.levels.map(l => l.label),
    ['Stufe I', 'Stufe II', 'Stufe III'],
  );
  assert.equal(c.fan.powerButton, 'Power umschalten');
  assert.equal(c.devices.trainer.enabled, true);
  assert.equal(c.rule.signals, null);
  assert.equal(c.sensor.entities.power, null, 'Standardname aus devices.js');
  const own = cfg({
    fan: {
      levels: [
        {label: 'Leise', button: 'A'},
        {label: 'Laut', button: 'B'},
      ],
      powerButton: null,
    },
    sensor: {entities: {power: 'Trainer Watt'}},
    devices: {heartRate: {enabled: false}, trainer: {name: 'Tacx Neo'}},
  });
  assert.equal(own.fan.levels.length, 2);
  assert.equal(own.fan.powerButton, null);
  assert.equal(own.devices.trainer.name, 'Tacx Neo');
  assert.equal(own.devices.heartRate.name, DEFAULT_HARDWARE.heartRate.name);
  assert.equal(withNames(SENSOR_ENTITIES, own.sensor.entities).power.name, 'Trainer Watt');
  assert.equal(withNames(SENSOR_ENTITIES, own.sensor.entities).cadence.name, 'KICKR BLE Kadenz');
  // Ohne Lüfter ist keine Funkstation nötig.
  assert.doesNotThrow(() =>
    loadConfig({
      env: {SENSOR_URL: 'x.local'},
      file: 'c',
      readFile: () => '{"devices":{"fan":{"enabled":false}}}',
    }),
  );
  const bad = [
    [{fan: {levels: []}}, /„fan\.levels“ braucht mindestens 1 Einträge/],
    [{fan: {levels: [{label: 'A'}]}}, /„fan\.levels\[0\]\.button“ fehlt/],
    [
      {
        fan: {
          levels: [
            {label: 'A', button: '1'},
            {label: 'A', button: '2'},
          ],
        },
      },
      /eigene Beschriftung/,
    ],
    [{sensor: {entities: {leistung: 'x'}}}, /„sensor\.entities\.leistung“ ist unbekannt/],
    [{rule: {signals: ['puls']}}, /„rule\.signals\[0\]“ muss power, hr oder temp sein/],
    [
      {rule: {signals: ['hr']}, devices: {heartRate: {enabled: false}}},
      /enthält hr, aber „devices\.heartRate\.enabled“/,
    ],
  ];
  for (const [json, msg] of bad) assert.throws(() => cfg(json), msg);
});

test('fehlende Geräte: nicht eingerichtet statt Fehler, Regel nur mit vorhandenen Signalen', async () => {
  let now = Date.parse('2026-11-03T18:00:00Z');
  const hardware = {
    ...DEFAULT_HARDWARE,
    trainer: {present: false, name: 'Trainer'},
    heartRate: {present: false, name: 'Gurt'},
  };
  const store = new TelemetryStore({clock: () => now, hardware});
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.setLink('fan', {connected: true, since: new Date(now).toISOString()});
  assert.deepEqual(requiredEntities(hardware).sensor, ['temperature']);
  const r = store.readiness();
  assert.deepEqual([r.kickr.absent, r.heartRate.absent, r.room.absent], [true, true, undefined]);
  assert.match(r.kickr.reason, /Trainer: nicht eingerichtet/);
  assert.equal(r.rule.ok, false, 'noch keine Raumtemperatur');
  store.ingest('sensor', 'temperature', {value: 27}, now);
  assert.equal(store.readiness().rule.ok, true, 'Raumtemperatur reicht ohne Trainer und Puls');
  assert.deepEqual(store.snapshot().hardware.trainer, {present: false, name: 'Trainer'});

  const presses = [];
  const c = new FanController({
    store,
    fan: {press: async n => presses.push(n) > 0},
    clock: () => now,
    signals: ['temp'],
  });
  assert.equal((await c.execute('auto_start', 'FAN_ON')).code, 202);
  await c.idle();
  assert.deepEqual(presses, ['Stufe III'], '27 °C ≥ 26 °C → Stufe III, ohne Datenlücke');
  for (let i = 0; i < 200; i++) {
    now += 1000;
    store.ingest('sensor', 'temperature', {value: 27}, now);
    c.step(now);
  }
  assert.notEqual(c.view().phase, 'Datenlücke');
});

test(
  'Ende zu Ende mit config.json: 2 Stufen mit eigenen Tasten, eigener Trainername, ohne Pulsgurt',
  {timeout: 40000},
  async () => {
    const rig = await startRig({
      fanButtons: ['Lüfter leise', 'Lüfter laut'],
      config: {
        fan: {
          levels: [
            {label: 'Leise', button: 'Lüfter leise'},
            {label: 'Laut', button: 'Lüfter laut'},
          ],
          powerButton: null,
        },
        devices: {trainer: {name: 'Tacx Neo 2T'}, heartRate: {enabled: false}},
      },
    });
    try {
      await rig.start();
      await rig.login();
      const s = await until(() => rig.status().then(x => (x.readiness.rule.ok ? x : null)), 10000, 'bereit');
      assert.deepEqual(s.control.levels, ['Leise', 'Laut']);
      assert.deepEqual(s.control.signals, ['power', 'temp']);
      assert.equal(s.readiness.heartRate.absent, true);
      assert.match(s.readiness.kickr.reason, /Tacx Neo 2T liefert Daten/);
      const t = await rig.get('/api/telemetry');
      assert.equal(t.hardware.trainer.name, 'Tacx Neo 2T');
      const pressed = await rig.post('/api/action', {action: 'manual_2'});
      assert.equal(pressed.status, 202, JSON.stringify(await pressed.clone().json()));
      assert.deepEqual(rig.fan.presses, ['Lüfter laut']);
      assert.equal((await rig.post('/api/action', {action: 'manual_3'})).status, 400);
      assert.equal(
        (await rig.post('/api/action', {action: 'toggle_power', confirm: 'POWER_TOGGLE'})).status,
        400,
      );
    } catch (e) {
      console.error('SERVER LOG:\n' + rig.log);
      throw e;
    } finally {
      await rig.stop();
    }
  },
);

test(
  'Ende zu Ende ohne Lüfter: keine Funkstation nötig, Steuerung meldet „nicht konfiguriert“',
  {timeout: 30000},
  async () => {
    const rig = await startRig({env: {FAN_URL: ''}, config: {devices: {fan: {enabled: false}}}});
    try {
      await rig.start();
      await rig.login();
      const s = await until(() => rig.status().then(x => (x.readiness.rule.ok ? x : null)), 10000, 'bereit');
      assert.equal(s.readiness.fan.absent, true);
      assert.equal(s.control, null);
      assert.equal((await rig.post('/api/action', {action: 'manual_1'})).status, 503);
      assert.equal(rig.fan.requests, 0, 'keine Verbindung zur Funkstation');
      assert.match(rig.log, /Funkstation keine/);
    } finally {
      await rig.stop();
    }
  },
);

test('Bereitschaft: Trainer liefert, Regelwatt läuft noch an – verständlicher Grund statt Widerspruch', () => {
  let now = Date.parse('2026-11-03T18:00:00Z');
  const store = new TelemetryStore({
    clock: () => now,
    hardware: {...DEFAULT_HARDWARE, heartRate: {present: false, name: 'G'}},
  });
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.ingest('sensor', 'packets', {value: 1}, now);
  now += 1000;
  store.ingest('sensor', 'power', {value: 200}, now);
  store.ingest('sensor', 'packets', {value: 2}, now);
  store.tick(now);
  const r = store.readiness();
  assert.equal(r.kickr.ok, true);
  assert.equal(r.rule.ok, false);
  assert.equal(r.rule.reason, 'Keine aktuellen Trainingsdaten: Regelwatt (15-s-Mittel) läuft noch an');
});
