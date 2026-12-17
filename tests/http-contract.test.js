// Vertragstest der HTTP-API: Status, wichtige Header und Antworten aller Routen werden mit einer
// gespeicherten Referenz verglichen (tests/fixtures/http-contract.json). So bleibt jeder Umbau der
// Routen nachweislich ohne Verhaltensänderung. Referenz bewusst neu schreiben: UPDATE_CONTRACT=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hashPin, PinAuth} from '../src/auth.js';
import {TelemetryStore} from '../src/store.js';
import {WorkoutStore} from '../src/workouts.js';
import {FanController} from '../src/control.js';
import {createAppServer} from '../src/http.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, 'fixtures/http-contract.json');
const NOW = Date.parse('2026-11-03T18:00:00Z');
const PIN = '48151623';

/** Messpunkte, Uhrzeiten und Sitzungs-Token sind zufällig oder zeitabhängig: nur ihre Form zählt. */
function normalize(value, key = '') {
  if (Array.isArray(value)) {
    if (key === 'points' && value.length > 50) return `[${value.length} Punkte]`;
    return value.map(v => normalize(v));
  }
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, k)]));
  if (key === 'uptimeSeconds') return '[Laufzeit]';
  return value;
}

async function capture(base, cookie, {method = 'GET', path, body, headers = {}, auth = true, csrf = true}) {
  const h = {...headers};
  if (auth && cookie) h.Cookie = cookie;
  if (csrf && method !== 'GET') {
    h['Content-Type'] ??= 'application/json';
    h['X-Smart-Rad-Command'] ??= '1';
    h.Origin ??= base;
  }
  const res = await fetch(base + path, {
    method,
    headers: h,
    redirect: 'manual',
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const type = res.headers.get('content-type') ?? '';
  const out = {
    request: `${method} ${path}${auth ? '' : ' (ohne Anmeldung)'}`,
    status: res.status,
    type,
    location: res.headers.get('location'),
    cookie: res.headers.get('set-cookie')?.replace(/^sr_session=[a-f0-9]+/, 'sr_session=<token>') ?? null,
    csp: Boolean(res.headers.get('content-security-policy')),
    cache: res.headers.get('cache-control'),
    disposition: res.headers.get('content-disposition'),
    nosniff: res.headers.get('x-content-type-options'),
  };
  if (type.startsWith('text/event-stream')) {
    await res.body?.cancel();
    return out;
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (type.startsWith('application/json')) {
    out.body = normalize(JSON.parse(bytes.toString('utf8')));
    // Der 15-min-Verlauf hängt davon ab, wie viele Sekundentakte schon liefen: nur die Form zählt.
    if (path.startsWith('/api/history') && Array.isArray(out.body.points)) out.body.points = '[Verlauf]';
  } else if (/csv|tcx/.test(type))
    out.body = {bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex').slice(0, 16)};
  else out.body = {nonEmpty: bytes.length > 0};
  return out;
}

test('HTTP-Vertrag: alle Routen antworten wie in der Referenz', async () => {
  const now = NOW;
  const clock = () => now;
  const store = new TelemetryStore({clock});
  const fan = {
    async press() {
      return true;
    },
  };
  const controller = new FanController({store, fan, clock});
  const auth = new PinAuth({pinHash: hashPin(PIN, Buffer.alloc(16, 7)), clock});
  // Eine abgeschlossene Einheit mit Runden, damit Liste, Analyse und Export Inhalt haben.
  // Die Uhr der Datenbank wird über t gesteuert: erst die Fahrt vor einer Stunde, dann „jetzt“.
  let t = NOW - 3_600_000;
  const workouts = new WorkoutStore(':memory:', {clock: () => t});
  const snap = (p, hr) => ({
    measurements: {
      power: {status: 'valid', value: p},
      heartRate: {status: 'valid', value: hr},
      cadence: {status: 'valid', value: 88},
      speed: {status: 'valid', value: 31.5},
      temperature: {status: 'valid', value: 21.5},
      humidity: {status: 'valid', value: 50},
    },
    control: {mode: 'Manuell', lastCommand: 'Stufe II'},
  });
  workouts.start('Vertrag', snap(200, 130));
  for (let i = 1; i <= 900; i++) {
    t += 1000;
    workouts.sample(snap(150 + (i % 60) * 3, 120 + (i % 40)));
    if (i === 450) workouts.lap(snap(250, 150));
  }
  workouts.stop(snap(180, 140));
  t = NOW;

  const server = createAppServer(store, {clock, controller, auth, workouts});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  // Erst nach dem ersten Sekundentakt ist der Regelzustand stabil (die Uhr steht fest).
  await new Promise(r => setTimeout(r, 1100));
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const results = [];
  const run = async (opts, cookie = null) => {
    results.push(await capture(base, cookie, opts));
  };
  try {
    // Ohne Anmeldung
    for (const path of [
      '/health',
      '/',
      '/login',
      '/login.js',
      '/login.css',
      '/manifest.webmanifest',
      '/icon.svg',
      '/app.js',
      '/js/core.js',
      '/shared/zones.js',
    ])
      await run({path, auth: false});
    for (const path of ['/api/telemetry', '/api/workouts', '/fonts/barlow-semi-condensed-500.woff2', '/nix'])
      await run({path, auth: false});
    await run({method: 'PUT', path: '/api/telemetry', auth: false});
    await run({
      method: 'POST',
      path: '/api/login',
      body: {pin: PIN},
      auth: false,
      headers: {Origin: 'http://evil.example'},
    });
    await run({method: 'POST', path: '/api/login', body: {pin: '000000'}, auth: false});
    await run({method: 'POST', path: '/api/login', body: '{kaputt', auth: false});
    // Anmeldung
    const login = await fetch(base + '/api/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base},
      body: JSON.stringify({pin: PIN}),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const get = path => run({path}, cookie);
    const send = (method, path, body, extra = {}) => run({method, path, body, ...extra}, cookie);

    for (const path of ['/', '/login', '/app.js', '/style.css', '/js/core.js', '/js/charts.js', '/js/ui.js'])
      await get(path);
    for (const name of ['store', 'nav', 'session', 'views/ride', 'views/history', 'views/settings'])
      await get(`/js/${name}.js`);
    await get('/fonts/barlow-semi-condensed-700.woff2');
    for (const name of ['zones', 'efforts', 'settings']) await get(`/shared/${name}.js`);
    for (const path of [
      '/api/me',
      '/api/app',
      '/api/telemetry',
      '/api/status',
      '/api/activity',
      '/api/history',
      '/api/history?minutes=99',
      '/api/workouts',
      '/api/workouts?limit=0',
      '/api/workouts/1',
      '/api/workouts/1/analysis',
      '/api/workouts/999',
      '/api/workouts/1/export.csv',
      '/api/workouts/1/export.tcx',
      '/api/workouts/999/export.csv',
      '/api/athlete',
      '/api/training/totals',
      '/api/training/totals?days=0',
      '/api/training/overview?days=30',
      '/api/training/overview?days=400',
      '/api/events',
      '/gibt-es-nicht',
    ])
      await get(path);
    await send('PUT', '/api/telemetry');
    await send('POST', '/api/unbekannt', {});
    await send('POST', '/api/action', {action: 'manual_1'}, {headers: {Origin: 'http://evil.example'}});
    await send('POST', '/api/action', {action: 'manual_1'}, {headers: {'Content-Type': 'text/plain'}});
    await send('POST', '/api/action', '{kaputt');
    await send('POST', '/api/action', 'x'.repeat(5000));
    await send('POST', '/api/action', {action: 'shell'});
    await send('POST', '/api/action', {action: 'toggle_power'});
    await send('POST', '/api/action', {action: 'auto_start', confirm: 'FAN_ON'});
    await send('POST', '/api/action', {action: 'simulation_start'});
    await send('POST', '/api/action', {action: 'auto_stop'});
    await send('POST', '/api/settings', {key: 'watt2', value: 185});
    await send('POST', '/api/settings', {key: 'watt2', value: 999});
    await send('POST', '/api/settings', {key: 'rm', value: 1});
    await send('POST', '/api/athlete', {ftp: 250, weightKg: 75.5, hrMax: 185});
    await send('POST', '/api/athlete', {ftp: 5, weightKg: 75});
    await get('/api/athlete');
    await send('POST', '/api/workouts/notes', {id: 1, notes: 'Vertragstest'});
    await send('POST', '/api/workouts/notes', {id: 1, notes: 'x'.repeat(2001)});
    // Umbenennen (4.0): getrimmt wie beim Start; derselbe Titel, damit spätere Antworten gleich bleiben.
    await send('POST', '/api/workouts/title', {id: 1, title: '  Vertrag  '});
    await send('POST', '/api/workouts/title', {id: 1, title: '   '});
    await send('POST', '/api/workouts/title', {id: 0, title: 'Neu'});
    await send('POST', '/api/workouts/title', {id: 999, title: 'Neu'});
    await send('POST', '/api/workouts/lap', {});
    await send('POST', '/api/workouts/stop', {});
    await send('POST', '/api/workouts/start', {title: 'Zweite'});
    await send('POST', '/api/workouts/start', {title: 'Doppelt'});
    await send('DELETE', '/api/workouts/2');
    await send('POST', '/api/workouts/stop', {});
    await send('DELETE', '/api/workouts/1', undefined, {headers: {Origin: 'http://evil.example'}});
    await send('DELETE', '/api/workouts/999');
    await send('DELETE', '/api/workouts/2');
    await get('/api/workouts');
    await send('POST', '/api/logout', {});
    await get('/api/me');
  } finally {
    server.close();
    workouts.close();
  }

  if (process.env.UPDATE_CONTRACT === '1') {
    mkdirSync(dirname(FIXTURE), {recursive: true});
    writeFileSync(FIXTURE, JSON.stringify(results, null, 2) + '\n');
  }
  // Fehlt die Referenz, ist das ein Fehler (sonst wäre der Test still grün und prüfte nichts).
  assert.ok(existsSync(FIXTURE), `Referenz fehlt: ${FIXTURE} – bewusst anlegen mit UPDATE_CONTRACT=1`);
  const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  assert.equal(results.length, expected.length, 'Anzahl der Anfragen');
  for (let i = 0; i < expected.length; i++) assert.deepEqual(results[i], expected[i], expected[i].request);
});
