// 2.0: freshness is decided once, from SMART RAD's own receive times.
import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore} from '../src/store.js';
import {dataIssues} from '../src/public/js/core.js';

const T0 = Date.parse('2026-11-03T18:00:00Z');
function rig() {
  let now = T0;
  const store = new TelemetryStore({clock: () => now});
  const link = (device, connected, error = null) =>
    store.setLink(device, {
      connected,
      since: connected ? new Date(now).toISOString() : null,
      error,
      host: '192.168.1.9',
    });
  const put = (key, value, state, device = 'sensor') =>
    store.ingest(device, key, {value, state: state ?? String(value)}, now);
  return {
    store,
    link,
    put,
    at: () => now,
    advance: s => {
      now += s * 1000;
    },
  };
}

test('KICKR is live only while Bluetooth packets keep arriving', () => {
  const {store, link, put, advance} = rig();
  link('sensor', true);
  put('packets', 100); // first value after (re)connect is only a baseline
  assert.equal(store.kickrFresh(), false);
  put('power', 240);
  put('cadence', 91);
  put('bleLink', true, 'ON');
  assert.equal(store.measurement('power').value, 240);
  assert.equal(store.measurement('power').source, 'ble');
  advance(4);
  put('packets', 112);
  advance(4); // power event 8 s old, but packets moved 4 s ago
  assert.equal(store.kickrFresh(), true);
  assert.equal(store.measurement('power').status, 'stale', 'the value itself is too old');
  put('power', 0); // valid zero while coasting
  assert.deepEqual([store.measurement('power').value, store.measurement('power').status], [0, 'valid']);
  advance(7); // nothing at all for 7 s
  assert.equal(store.kickrFresh(), false);
  assert.equal(store.measurement('cadence').status, 'stale');
  assert.match(store.readiness().kickr.reason, /keine Daten/);
  put('bleLink', false, 'OFF');
  assert.match(store.readiness().kickr.reason, /nicht per Bluetooth/);
});

test('a reconnect replaying an old packet counter does not fake liveness', () => {
  const {store, link, put, advance} = rig();
  link('sensor', true);
  put('packets', 5);
  advance(1);
  put('packets', 6);
  assert.equal(store.kickrFresh(), true);
  advance(30);
  link('sensor', false, 'Nicht erreichbar');
  link('sensor', true);
  put('packets', 6); // ESP sends all current states on connect
  assert.equal(store.kickrFresh(), false);
  put('packets', 9);
  assert.equal(store.kickrFresh(), true);
});

test('NAN from the ESP, out-of-range values and a lost link are never shown as live', () => {
  const {store, link, put, advance} = rig();
  link('sensor', true);
  put('heartRate', 151);
  put('pulsePresent', true, 'ON');
  assert.equal(store.measurement('heartRate').value, 151);
  put('pulsePresent', false, 'OFF');
  assert.equal(store.measurement('heartRate').status, 'unavailable');
  put('pulsePresent', true, 'ON');
  put('heartRate', null, 'NA');
  assert.equal(store.measurement('heartRate').status, 'unavailable');
  put('heartRate', 400);
  assert.equal(store.measurement('heartRate').status, 'invalid');
  put('temperature', 21.4);
  advance(31);
  assert.equal(store.measurement('temperature').status, 'stale');
  put('temperature', 21.5);
  link('sensor', false, 'Keine Antwort');
  assert.equal(store.measurement('temperature').status, 'disconnected');
  assert.equal(store.measurement('fanWifi').status, 'disconnected');
  assert.deepEqual(
    dataIssues(store.snapshot()).map(i => i.area),
    ['sensor', 'fan'],
  );
});

test('rolling means and Regelwatt are computed from 1 Hz samples, never invented', () => {
  const {store, link, put, advance, at} = rig();
  link('sensor', true);
  for (let i = 0; i < 31; i++) {
    put('power', i < 16 ? 200 : 300);
    put('packets', i);
    store.tick(at());
    advance(1);
  }
  advance(-1);
  const m = store.snapshot().measurements;
  assert.equal(m.avg3.value, 300);
  assert.equal(m.rulePower.value, 300);
  assert.ok(m.avg30.value > 200 && m.avg30.value < 300);
  advance(5);
  assert.equal(store.measurement('rulePower').value, null);
  assert.equal(store.readiness().rule.ok, false);
});

test('Regelwatt und Mittelwerte sind bei getrennter Sensorstation sofort ungültig', () => {
  const {store, link, put, advance, at} = rig();
  link('sensor', true);
  for (let i = 0; i < 20; i++) {
    put('power', 220);
    put('packets', i);
    store.tick(at());
    advance(1);
  }
  advance(-1);
  assert.equal(store.measurement('rulePower').status, 'valid');
  link('sensor', false, 'Verbindung verloren');
  for (const k of ['rulePower', 'avg3', 'avg15', 'avg30']) {
    assert.equal(store.measurement(k).status, 'disconnected', k);
    assert.equal(store.measurement(k).value, null, k);
  }
  assert.equal(store.readiness().rule.ok, false, 'keine 2,5 s Nachlauf');
});

test('ESP restarts are counted and required entities that never arrive are named', () => {
  const {store, link, put, advance} = rig();
  const notes = [];
  store.onEvent(e => notes.push(e.text));
  link('sensor', true);
  link('fan', true);
  put('sensorUptime', 5000);
  advance(60);
  put('sensorUptime', 12);
  put('fanUptime', 100, '100 s', 'fan');
  assert.equal(store.snapshot().devices.sensorstation.restarts, 1);
  assert.ok(notes.includes('Sensorstation wurde neu gestartet'));
  const fresh = rig();
  fresh.link('sensor', true);
  fresh.put('power', 100);
  fresh.put('packets', 1);
  fresh.put('heartRate', 120);
  assert.deepEqual(fresh.store.missing('sensor'), [], 'grace period after connect');
  fresh.advance(11);
  assert.deepEqual(fresh.store.missing('sensor'), ['KICKR BLE Kadenz', 'Hüttentemperatur']);
  assert.match(
    dataIssues(fresh.store.snapshot()).find(i => /liefert nicht/.test(i.text)).text,
    /Hüttentemperatur/,
  );
});
