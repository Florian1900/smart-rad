import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {hashPin, PinAuth} from '../src/auth.js';
import {TelemetryStore} from '../src/store.js';
import {createAppServer} from '../src/http.js';

const hash = hashPin('52780439', 'f'.repeat(32));
test('PIN hash verification, cookie session, logout and lockout', async () => {
  let now = 1_000_000;
  const auth = new PinAuth({pinHash: hash, clock: () => now, sessionMs: 2000});
  const req = {headers: {}, socket: {remoteAddress: '1.1.1.1'}};
  assert.equal((await auth.login('bad', req)).ok, false);
  const login = await auth.login('52780439', req);
  assert.equal(login.ok, true);
  req.headers.cookie = `sr_session=${login.token}`;
  assert.equal(auth.check(req), true);
  const cookie = auth.cookieHeader(login.token, {secure: true});
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Secure/);
  now += 2001;
  assert.equal(auth.check(req), false);
  for (let i = 0; i < 5; i++) await auth.login('11111111', req);
  assert.equal((await auth.login('52780439', req)).limited, true);
  now += 300001;
  assert.equal((await auth.login('52780439', req)).ok, true);
});
test('all telemetry, static assets and control requests require valid PIN session', async () => {
  const auth = new PinAuth({pinHash: hash});
  const server = createAppServer(new TelemetryStore(), {auth});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base};
  try {
    let r = await fetch(base + '/');
    assert.equal(r.status, 200); // fetch follows /login
    assert.match(await r.text(), /PIN/);
    r = await fetch(base + '/api/telemetry');
    assert.equal(r.status, 401);
    r = await fetch(base + '/api/events');
    assert.equal(r.status, 401);
    r = await fetch(base + '/app.js');
    assert.equal(r.status, 401);
    r = await fetch(base + '/api/login', {method: 'POST', headers, body: JSON.stringify({pin: '52780439'})});
    assert.equal(r.status, 200);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    assert.match(cookie, /^sr_session=/);
    r = await fetch(base + '/api/telemetry', {headers: {Cookie: cookie}});
    assert.equal(r.status, 200);
    r = await fetch(base + '/api/workouts', {headers: {Cookie: cookie}});
    assert.equal(r.status, 200);
    r = await fetch(base + '/api/action', {
      method: 'POST',
      headers: {...headers, Cookie: cookie, Origin: 'http://evil.example'},
      body: JSON.stringify({action: 'auto_start'}),
    });
    assert.equal(r.status, 403);
    r = await fetch(base + '/api/logout', {
      method: 'POST',
      headers: {...headers, Cookie: cookie},
      body: '{}',
    });
    assert.equal(r.status, 200);
    r = await fetch(base + '/api/telemetry', {headers: {Cookie: cookie}});
    assert.equal(r.status, 401);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('FEHLER A5: erfolgreiche Anmeldungen zählen nicht zur globalen Sperre', async () => {
  let now = 1_000_000;
  const auth = new PinAuth({pinHash: hashPin('48151623'), clock: () => now});
  const req = {headers: {}, socket: {remoteAddress: '192.0.2.5'}};
  for (let i = 0; i < 35; i++) {
    const r = await auth.login('48151623', req);
    assert.equal(r.ok, true, `Anmeldung ${i + 1}`);
    now += 1000;
  }
  // Fehlversuche werden weiterhin begrenzt.
  const other = {headers: {}, socket: {remoteAddress: '192.0.2.6'}};
  for (let i = 0; i < 5; i++) await auth.login('000000', other);
  assert.equal((await auth.login('48151623', other)).limited, true, 'nach 5 Fehlversuchen gesperrt');
});

test('scripts/hash-pin.mjs (install.sh): Hash für gültige PIN, Exit-Code 2 für ungültige', () => {
  const run = (/** @type {string} */ input) =>
    spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/hash-pin.mjs', import.meta.url))], {
      input,
      encoding: 'utf8',
    });
  const ok = run('52780439\n');
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}\n$/);
  // Nur „PIN ungültig“ heißt: neu fragen. Andere Fehler (Docker, Node) sollen install.sh abbrechen.
  const bad = run('12\n');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /6 bis 12 Ziffern/);
});
