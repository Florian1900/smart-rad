// 3.0: Eigenwärme-Korrektur der Firmware – was SMART RAD daraus liest und wie sehr die Regel der Temperatur traut.
import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore, temperatureTrust} from '../src/store.js';
import {SENSOR_ENTITIES, FAN_ENTITIES, entityIndex} from '../src/devices.js';
import {EsphomeDevice} from '../src/esphome.js';

const T0 = Date.parse('2026-12-17T14:00:00Z');
function rig() {
  let now = T0;
  const store = new TelemetryStore({clock: () => now});
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString(), error: null, host: 'x'});
  const put = (key, value, state, device = 'sensor') =>
    store.ingest(device, key, {value, state: state ?? String(value)}, now);
  return {store, put, advance: s => (now += s * 1000)};
}

test('Firmware 3.0: korrigierte Werte, Rohwerte, Eigenwärme und drei getrennte Zustände', () => {
  const {store, put} = rig();
  put('temperature', 22.71, '22.71 °C');
  put('temperatureRaw', 25.7, '25.7 °C');
  put('humidity', 48.2, '48.2 %');
  put('humidityRaw', 41.8, '41.8 %');
  put('selfHeat', 2.99, '2.99 K');
  put('firmware', null, '3.0.0');
  put('tempCalibration', null, 'vorläufig');
  put('tempOperation', null, 'Aufwärmen');
  put('tempQuality', null, 'eingeschränkt');
  put('heatEnd', 4.3, '4.30 K');
  put('heatTau', 60, '60 min');
  put('heatCorrection', true, 'ON');
  put('calibrationConfirmed', false, 'OFF');
  const c = store.climate();
  assert.equal(c.firmware, '3.0.0');
  assert.equal(c.corrected, true);
  assert.deepEqual([c.room.value, c.raw.value, c.selfHeat.value], [22.71, 25.7, 2.99]);
  assert.deepEqual([c.calibration, c.operation, c.quality], ['vorläufig', 'Aufwärmen', 'eingeschränkt']);
  assert.deepEqual(
    [c.params.end, c.params.tau, c.params.correction, c.params.confirmed],
    [4.3, 60, true, false],
  );
  assert.equal(c.trust, 0.6);
  assert.equal(store.snapshot().climate.firmware, '3.0.0', 'steht im Live-Stand');
  assert.equal(store.snapshot().devices.sensorstation.firmware, '3.0.0');
});

test('Schalter kommen als ON/OFF an und werden zu true/false', () => {
  const {store} = rig();
  store.ingest('sensor', 'airflowCorrection', {state: 'OFF'});
  store.ingest('sensor', 'heatCorrection', {value: true, state: 'ON'});
  assert.equal(store.climate().params.airflowCorrection, false);
  assert.equal(store.climate().params.correction, true);
});

test('Vertrauen in die Temperatur: alt voll, gut voll, eingeschränkt, Restwärme unbekannt, Fehler', () => {
  assert.equal(temperatureTrust(null, null), 1, 'Firmware vor 3.0 meldet nichts → wie bisher');
  assert.equal(temperatureTrust('Stabil', 'gut'), 1);
  assert.equal(temperatureTrust('Aufwärmen', 'eingeschränkt'), 0.6);
  assert.equal(temperatureTrust('Restwärme unbekannt', 'eingeschränkt'), 0.25);
  assert.equal(temperatureTrust('Fehler', 'unbekannt'), 0);
});

test('Sensorfehler der Firmware (NaN) erscheint als lesbarer Grund, nicht nur als „keine Temperatur“', () => {
  const {store, put} = rig();
  put('temperature', null, 'NA');
  put('tempOperation', null, 'Fehler');
  assert.equal(store.measurement('temperature').value, null);
  assert.match(store.readiness().room.reason, /Sensorfehler/);
  assert.equal(store.climate().trust, 0);
});

test('Firmware vor 3.0: keine Zustände, Korrektur gilt als nicht vorhanden', () => {
  const {store, put} = rig();
  put('temperature', 24.8, '24.8 °C');
  const c = store.climate();
  assert.equal(c.firmware, null);
  assert.equal(c.corrected, false);
  assert.equal(c.trust, 1);
});

test('neue Entitäten werden mit Umlauten und Leerzeichen erkannt', () => {
  const sensor = entityIndex(SENSOR_ENTITIES);
  assert.equal(sensor({id: 'sensor/Hüttentemperatur roh'}), 'temperatureRaw');
  assert.equal(sensor({id: 'sensor/Hüttentemperatur'}), 'temperature');
  assert.equal(sensor({id: 'number/Eigenwärme Endwert'}), 'heatEnd');
  assert.equal(sensor({id: 'switch/Kalibrierung bestätigt'}), 'calibrationConfirmed');
  assert.equal(sensor({id: 'text_sensor/Temperatur Messqualität'}), 'tempQuality');
  assert.equal(entityIndex(FAN_ENTITIES)({id: 'text_sensor/Funkstation Firmware'}), 'fanFirmware');
});

test('setNumber/setSwitch schreiben die richtigen ESPHome-Pfade und melden fehlende Entitäten', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(`${init.method} ${url.pathname}${url.search}`);
    return new Response(null, {status: url.pathname.includes('Fehlt') ? 404 : 200});
  };
  const dev = new EsphomeDevice({label: 'Sensorstation', url: 'http://10.0.0.5', password: null, fetchImpl});
  await dev.setNumber('Eigenwärme Endwert', 3.85);
  await dev.setSwitch('Kalibrierung bestätigt', true);
  await dev.setSwitch('Luftstrom-Korrektur', false);
  assert.deepEqual(calls, [
    'POST /number/Eigenw%C3%A4rme%20Endwert/set?value=3.85',
    'POST /switch/Kalibrierung%20best%C3%A4tigt/turn_on',
    'POST /switch/Luftstrom-Korrektur/turn_off',
  ]);
  await assert.rejects(dev.setNumber('Fehlt', 1), /Firmware aktualisieren/);
  await assert.rejects(dev.setNumber('X', Number.NaN), /kein gültiger Zahlenwert/);
});
