// 2.0: direct ESPHome link - SSE parsing, Digest/Basic auth, watchdog and reconnect, entity matching.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setFlagsFromString} from 'node:v8';
import {runInNewContext} from 'node:vm';
import {SseParser, parseStatePayload, parseChallenge, EsphomeDevice} from '../src/esphome.js';
import {entityIndex, legacyObjectId, SENSOR_ENTITIES, FAN_BUTTONS} from '../src/devices.js';
import {FakeEsphome} from '../scripts/fake-esphome.mjs';
import {wait} from './helpers/wait.mjs';

test('SSE parser follows the WHATWG rules, also across chunk borders', () => {
  const got = [];
  const p = new SseParser((name, data) => got.push([name, data]));
  for (const chunk of [
    'event: st',
    'ate\r',
    '\ndata: {"a":1}\r',
    '\n\r\n',
    ': comment\n',
    'data: x\ndata: y\n\n',
    'event: ping\ndata:\n\n',
  ])
    p.push(chunk);
  assert.deepEqual(got, [
    ['state', '{"a":1}'],
    ['message', 'x\ny'],
    ['ping', ''],
  ]);
  assert.throws(() => new SseParser(() => {}, 100).push('x'.repeat(200)), /zu groß/);
});

test('state payloads with NaN/inf from the ESP become null, garbage is ignored', () => {
  assert.deepEqual(parseStatePayload('{"id":"sensor/A","value":NaN,"state":"NA"}'), {
    id: 'sensor/A',
    value: null,
    state: 'NA',
  });
  assert.deepEqual(parseStatePayload('{"value":-inf}'), {value: null});
  assert.equal(parseStatePayload('{broken'), null);
  assert.deepEqual(parseChallenge('Digest realm="a\\"b", qop="auth,auth-int", nonce=abc'), {
    scheme: 'digest',
    params: {realm: 'a"b', qop: 'auth,auth-int', nonce: 'abc'},
  });
});

test('entity ids: 2026.8+ names, sub-devices, name_id and legacy object ids (with umlauts)', () => {
  const match = entityIndex(SENSOR_ENTITIES);
  assert.equal(match({id: 'sensor/KICKR BLE Leistung'}), 'power');
  assert.equal(match({id: 'sensor/Hütte/Hüttentemperatur'}), 'temperature');
  assert.equal(match({id: 'sensor-smart_rad_puls', name_id: 'sensor/SMART RAD Puls'}), 'heartRate');
  assert.equal(legacyObjectId('Hüttentemperatur'), 'h__ttentemperatur');
  assert.equal(match({id: 'sensor-h__ttentemperatur'}), 'temperature');
  assert.equal(match({id: 'binary_sensor/KICKR BLE Leistung'}), null, 'domain must match');
  assert.equal(match({id: 'sensor/Unbekannt'}), null);
});

for (const auth of ['digest', 'basic', null]) {
  test(`stream and buttons work with ${auth ?? 'no'} auth`, async () => {
    const esp = new FakeEsphome({auth, buttons: Object.values(FAN_BUTTONS), nanStyle: 'raw'});
    const url = await esp.listen();
    esp.publish('sensor', 'KICKR BLE Leistung', 231, 'W');
    esp.publish('sensor', 'Hüttentemperatur', null, '°C');
    const states = [],
      links = [];
    const dev = new EsphomeDevice({
      label: 'Test',
      url,
      password: auth ? 'geheim' : null,
      onState: e => states.push(e),
      onLink: c => links.push(c),
    });
    try {
      dev.start();
      await wait(() => states.length >= 2);
      assert.equal(dev.connected, true);
      assert.deepEqual(
        states.map(s => [s.id, s.value]),
        [
          ['sensor/KICKR BLE Leistung', 231],
          ['sensor/Hüttentemperatur', null],
        ],
      );
      esp.publish('sensor', 'KICKR BLE Leistung', 231, 'W'); // same value again: still an event (liveness)
      await wait(() => states.length === 3);
      assert.equal(await dev.press('Stufe II'), true);
      assert.equal(await dev.press('Power umschalten'), true);
      assert.deepEqual(esp.presses, ['Stufe II', 'Power umschalten']);
      await assert.rejects(dev.press('Stufe IV'), /gibt es auf dem ESP nicht/);
      esp.failPress = 500;
      await assert.rejects(dev.press('Stufe I'), /HTTP 500/);
    } finally {
      await dev.stop();
      await esp.close();
    }
    assert.deepEqual(links, [true, false]);
  });
}

test('wrong or missing password is reported, not retried silently as "ok"', async () => {
  const esp = new FakeEsphome({auth: 'digest'});
  const url = await esp.listen();
  const wrong = new EsphomeDevice({label: 'S', url, password: 'falsch', retryMaxMs: 50});
  const none = new EsphomeDevice({label: 'S', url, password: null, retryMaxMs: 50});
  try {
    wrong.start();
    none.start();
    await wait(() => wrong.error && none.error);
    assert.match(wrong.error, /Passwort falsch/);
    assert.match(none.error, /Passwort fehlt/);
    assert.equal(wrong.connected, false);
  } finally {
    await wrong.stop();
    await none.stop();
    await esp.close();
  }
});

test('a silent ESP trips the watchdog; a dropped stream reconnects by itself', async () => {
  const esp = new FakeEsphome({auth: 'digest', pingMs: 20});
  const url = await esp.listen();
  const links = [];
  const dev = new EsphomeDevice({
    label: 'S',
    url,
    password: 'geheim',
    watchdogMs: 150,
    retryMaxMs: 40,
    onLink: (c, s) => links.push([c, s.error]),
  });
  try {
    dev.start();
    await wait(() => dev.connected);
    esp.silent = true; // socket open, nothing arrives
    await wait(() => !dev.connected, 2000);
    assert.match(links.at(-1)[1], /Zeitüberschreitung/);
    esp.silent = false;
    await wait(() => dev.connected, 3000);
    esp.drop(); // ESP reboots / Wi-Fi hiccup
    await wait(() => !dev.connected, 2000);
    await wait(() => dev.connected, 3000);
    assert.ok(links.filter(([c]) => c).length >= 3);
  } finally {
    await dev.stop();
    await esp.close();
  }
});

test('der Watchdog greift auch, nachdem Node den Speicher aufgeräumt hat (fetch hält sein Abbruchsignal nur schwach)', async () => {
  setFlagsFromString('--expose-gc');
  const gc = /** @type {() => void} */ (runInNewContext('gc'));
  const esp = new FakeEsphome({pingMs: 20});
  const dev = new EsphomeDevice({label: 'S', url: await esp.listen(), watchdogMs: 200, retryMaxMs: 40});
  try {
    dev.start();
    await wait(() => dev.connected);
    for (let i = 0; i < 5; i++) {
      gc();
      await new Promise(r => setTimeout(r, 10));
    }
    esp.silent = true; // WLAN weg: der Socket bleibt offen, es kommt nichts mehr
    await wait(() => !dev.connected, 2000);
    assert.match(String(dev.error), /Zeitüberschreitung/);
    esp.silent = false;
    await wait(() => dev.connected, 3000);
    gc();
    const t0 = Date.now();
    await dev.stop();
    assert.ok(Date.now() - t0 < 1000, 'stop() beendet den Strom sofort');
  } finally {
    await dev.stop();
    await esp.close();
  }
});

test('an unreachable address fails fast with a readable reason', async () => {
  const {createServer} = await import('node:net');
  const probe = createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise(r => probe.close(r)); // a port nobody listens on
  const dev = new EsphomeDevice({label: 'S', url: `http://127.0.0.1:${port}`, retryMaxMs: 50});
  try {
    dev.start();
    await wait(() => dev.error);
    assert.match(dev.error, /abgelehnt|erreichbar/);
  } finally {
    await dev.stop();
  }
  assert.throws(() => new EsphomeDevice({label: 'S', url: 'ftp://x'}), /http/);
  assert.equal(new EsphomeDevice({label: 'S', url: '192.168.1.50'}).host, '192.168.1.50');
});

test('stop() während der Adresssuche öffnet keinen Strom mehr und endet sofort', async () => {
  let fetched = 0;
  let found;
  const fetchImpl = async () => {
    fetched++;
    throw new Error('nie erwartet');
  };
  const dev = new EsphomeDevice({
    label: 'S',
    locate: () => new Promise(r => (found = r)),
    fetchImpl: /** @type {any} */ (fetchImpl),
    watchdogMs: 25_000,
  });
  dev.start();
  const t0 = performance.now();
  const stopping = dev.stop();
  found?.({url: 'http://127.0.0.1:9', source: 'mDNS'});
  await stopping;
  assert.ok(performance.now() - t0 < 1000, 'nicht erst nach dem Wächter (25 s)');
  assert.equal(fetched, 0, 'kein Verbindungsaufbau nach stop()');
});
