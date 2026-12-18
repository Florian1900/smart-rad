// 4.3: Shelly-Client (Gen2+ RPC) – Steckbrief, Zustand, Schalten mit Rückfall-Timer, Digest SHA-256, Fehler.
import test from 'node:test';
import assert from 'node:assert/strict';
import {ShellyClient, ShellyError, switchStatus, validHost} from '../src/shelly.js';
import {privateHost} from '../src/heater.js';
import {FakeShelly} from '../scripts/fake-shelly.mjs';

/** @param {FakeShelly} dev */
async function serve(dev) {
  const server = await dev.listen(0);
  const port = /** @type {any} */ (server.address()).port;
  return {host: `127.0.0.1:${port}`, close: () => new Promise(r => server.close(r))};
}

test('4.3: Shelly – Steckbrief, Zustand, Schalten mit toggle_after, Einstellungen', async () => {
  const dev = new FakeShelly({heaterW: 1800});
  const {host, close} = await serve(dev);
  try {
    const c = new ShellyClient({host});
    const info = await c.info();
    assert.equal(info.id, 'shellyplugsg3-aabbccddeeff');
    assert.equal(info.name, 'Heizung Hütte');
    assert.equal(info.authEnabled, false);
    let st = await c.status();
    assert.equal(st.output, false);
    assert.equal(st.apower, 0);
    assert.deepEqual(await c.set(true, 600), {wasOn: false});
    st = await c.status();
    assert.equal(st.output, true);
    assert.equal(st.apower, 1800);
    assert.equal(st.timerDuration, 600);
    assert.ok(st.timerStartedAt);
    assert.deepEqual(dev.sets.at(-1), {on: true, toggle_after: 600, at: dev.sets.at(-1).at});
    await c.set(false);
    assert.equal(dev.sets.at(-1).toggle_after, undefined, 'aus ohne Rückfall-Timer');
    await c.setConfig({initial_state: 'off', power_limit: 2160});
    assert.equal(dev.config.initial_state, 'off');
    assert.equal(dev.config.power_limit, 2160);
  } finally {
    await close();
  }
});

test('4.3: Shelly – Digest SHA-256 (admin), falsches und fehlendes Passwort', async () => {
  const dev = new FakeShelly({password: 'geheim-123'});
  const {host, close} = await serve(dev);
  try {
    assert.equal((await new ShellyClient({host}).info()).authEnabled, true, '/shelly ohne Anmeldung');
    const ok = new ShellyClient({host, password: 'geheim-123'});
    assert.equal((await ok.status()).output, false);
    await ok.set(true, 600);
    assert.equal(dev.output, true);
    await ok.set(false);
    await assert.rejects(new ShellyClient({host, password: 'falsch'}).status(), e => {
      assert.ok(e instanceof ShellyError);
      assert.equal(e.code, 'auth');
      assert.match(e.message, /Passwort der Steckdose falsch/);
      return true;
    });
    await assert.rejects(new ShellyClient({host}).status(), /verlangt ein Passwort/);
    assert.equal(dev.output, false, 'ohne gültige Anmeldung nichts geschaltet');
  } finally {
    await close();
  }
});

test('4.3: Shelly – nicht erreichbar, kein Shelly, RPC-Fehler, ungültige Adressen', async () => {
  const dev = new FakeShelly();
  const {host, close} = await serve(dev);
  await close();
  await assert.rejects(new ShellyClient({host, timeoutMs: 500}).status(), e => e.code === 'unreachable');

  const fakeFetch = (/** @type {any} */ body, status = 200) =>
    /** @type {any} */ (async () => new Response(JSON.stringify(body), {status}));
  await assert.rejects(
    new ShellyClient({host: '192.168.1.9', fetch: fakeFetch({id: 'fritzbox'})}).info(),
    /Kein Shelly Gen2\+/,
  );
  await assert.rejects(
    new ShellyClient({
      host: '192.168.1.9',
      fetch: fakeFetch({id: 1, error: {code: -105, message: 'Argument id not found'}}),
    }).status(),
    e => e.code === 'rpc' && /Argument id not found/.test(e.message),
  );
  await assert.rejects(
    new ShellyClient({host: '192.168.1.9', fetch: fakeFetch({id: 1, result: {}})}).status(),
    e => e.code === 'invalid',
  );
  for (const bad of ['http://x', 'a/b', 'x@y', '192.168.1.5/rpc', '', 'host:123456'])
    assert.equal(validHost(bad), false, bad);
  assert.throws(() => new ShellyClient({host: 'evil.com/x'}), /Ungültige Adresse/);
  assert.equal(validHost('192.168.1.60'), true);
  assert.equal(validHost('shellyplugsg3-aabbccddeeff.local'), true);
});

test('4.3: Shelly – Zustand vereinheitlicht, Fehlerliste nur Texte', () => {
  const s = switchStatus({
    output: true,
    apower: 1500.4,
    voltage: 230,
    aenergy: {total: 12.5},
    temperature: {tC: 41.2},
    errors: ['overtemp', 7],
    timer_started_at: 1000,
    timer_duration: 600,
  });
  assert.deepEqual(s, {
    output: true,
    apower: 1500.4,
    voltage: 230,
    energyWh: 12.5,
    tempC: 41.2,
    errors: ['overtemp'],
    timerStartedAt: 1000,
    timerDuration: 600,
  });
  assert.throws(() => switchStatus({apower: 3}), /Unerwartete Antwort/);
});

test('4.3: Nur Adressen im eigenen Netz', () => {
  for (const ok of ['192.168.1.60', '10.0.0.5', '172.16.3.4', '172.31.0.1', '127.0.0.1:3102'])
    assert.equal(privateHost(ok), true, ok);
  for (const bad of [
    '8.8.8.8',
    '172.32.0.1',
    'example.com',
    '300.1.1.1',
    '192.169.1.1',
    'localhost',
    'a/b',
    // oktal/hex/kurz läse der URL-Parser anders (010.8.8.8 = 8.8.8.8); .local nicht vorab prüfbar
    '010.0.0.1',
    '0127.0.0.1',
    '192.168.01.1',
    '127.1',
    '0x7f.0.0.1',
    'heizung.local',
  ])
    assert.equal(privateHost(bad), false, bad);
});

test('4.3: Shelly – nur die eigene Steckdose: Realm und Antwort-src geprüft, nie MD5', async () => {
  const dev = new FakeShelly({password: 'geheim-123'});
  const a = await serve(dev);
  try {
    const mine = new ShellyClient({host: a.host, password: 'geheim-123', expectId: dev.id});
    assert.equal((await mine.status()).output, false);
    const wrong = new ShellyClient({
      host: a.host,
      password: 'geheim-123',
      expectId: 'shellyplugsg3-111111111111',
    });
    await assert.rejects(
      wrong.set(true, 600),
      e => e.code === 'unreachable' && /anderes Gerät/.test(e.message),
    );
    assert.equal(dev.output, false, 'Realm passt nicht: Anmeldung nie gesendet, nichts geschaltet');
  } finally {
    await a.close();
  }
  const open = new FakeShelly();
  const b = await serve(open);
  try {
    await assert.rejects(
      new ShellyClient({host: b.host, expectId: 'shellyplugsg3-111111111111'}).status(),
      e => e.code === 'unreachable',
    );
    assert.equal((await new ShellyClient({host: b.host, expectId: open.id}).status()).output, false);
  } finally {
    await b.close();
  }
  let calls = 0;
  const md5 = /** @type {any} */ (
    async () => {
      calls++;
      return new Response('', {
        status: 401,
        headers: {
          'WWW-Authenticate':
            'Digest qop="auth", realm="shellyplugsg3-aabbccddeeff", nonce="1", algorithm=MD5',
        },
      });
    }
  );
  await assert.rejects(
    new ShellyClient({host: '192.168.1.9', password: 'x', fetch: md5}).status(),
    /nicht SHA-256/,
  );
  assert.equal(calls, 1, 'Passwort nie als MD5-Antwort gesendet');
});
