// Backend-Robustheit (Tiefenscan): gespeicherte Übersichtswerte, Host-Prüfung gegen DNS-Rebinding,
// PIN-Fehlversuche (Log, Proxy, Bremse statt globaler Sperre), gleitende Sitzung, Import von Smart Auto,
// lesende Anfragen ohne Schreibzwang, Statuscodes, PUBLIC_ORIGIN, Server-Grenzen und SQLite-Pragmas.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {hostname} from 'node:os';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkoutStore, cleanTitle} from '../src/workouts.js';
import {TrainingInsights, bestEfforts, insightKey} from '../src/insights.js';
import {TelemetryStore} from '../src/store.js';
import {FanController} from '../src/control.js';
import {hashPin, PinAuth} from '../src/auth.js';
import {createAppServer, SERVER_LIMITS} from '../src/http.js';
import {hostCheck, hostOf, normalizeOrigin, originAllowed} from '../src/http/respond.js';
import {loadConfig} from '../src/config/index.js';
import {routes as settingsRoutes, exportSettings} from '../src/routes/settings-io.js';

const PIN = '48151623';
const snap = (power, hr = 140) => ({
  measurements: {
    power: {status: 'valid', value: power},
    heartRate: hr === null ? {status: 'stale', value: null} : {status: 'valid', value: hr},
    cadence: {status: 'valid', value: 90},
  },
  control: {mode: 'Manuell', lastCommand: 'Stufe II'},
});

/** Eine abgeschlossene Fahrt mit `seconds` 1-Hz-Punkten; danach eine Stunde Pause. */
function ride(w, clock, seconds, power = 200) {
  const id = w.start('Fahrt', snap(power)).workout.id;
  for (let i = 0; i < seconds; i++) {
    clock.t += 1000;
    w.sample(snap(power + (i % 20) * 5));
  }
  w.stop(snap(power));
  clock.t += 3_600_000;
  return id;
}

/** Zählt Aufrufe von computeInsight (und den Takt der Ereignisschleife beim Aufruf). */
function spyCompute(w, beat = () => 0) {
  const calls = [];
  const original = w.computeInsight.bind(w);
  w.computeInsight = (row, athlete) => {
    calls.push({id: row.id, beat: beat()});
    return original(row, athlete);
  };
  return calls;
}

const insightRow = (w, id) =>
  w.db.prepare('SELECT key,data FROM workout_insights WHERE workout_id=?').get(id);

// ---------------------------------------------------------------------------------------------------------
// Fund 2: Übersichtswerte werden beim Stopp gespeichert, die Übersicht rechnet nicht mehr alles neu.

test('Übersicht: Werte werden beim Stopp gespeichert und danach nur gelesen', async () => {
  const clock = {t: Date.parse('2026-11-01T18:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t});
  try {
    w.setAthlete({ftp: 250, weightKg: 75, hrMax: 185});
    const id = ride(w, clock, 900);
    const row = insightRow(w, id);
    assert.ok(row, 'beim Stopp gespeichert');
    const header = w.db.prepare('SELECT * FROM workouts WHERE id=?').get(id);
    assert.equal(row.key, insightKey(header, 185));
    assert.match(row.key, /ftp=250\|kg=75\|hf=185\|dt=1000/);

    const calls = spyCompute(w);
    const insights = new TrainingInsights(w);
    const [item] = await insights.overview(30);
    assert.equal(calls.length, 0, 'nichts neu gerechnet');
    // Gleiches Ergebnis wie die direkte Analyse.
    const direct = w.analysis(id).stats;
    for (const key of ['avgPower', 'normalizedPower', 'tss', 'elapsedSeconds', 'hrMax'])
      assert.deepEqual(item.analysis[key], direct[key], key);
    assert.deepEqual(item.bestEfforts, JSON.parse(JSON.stringify(bestEfforts(w.points(id), {dense: true}))));
    assert.equal(item.settings_snapshot, undefined, 'Übersicht ohne Einstellungs-Schnappschuss');
    assert.equal(item.lapCount, 1);

    w.delete(id);
    assert.equal(insightRow(w, id), undefined, 'Löschen entfernt die Übersichtswerte');
  } finally {
    w.close();
  }
});

test('Übersicht: fehlende Werte werden Fahrt für Fahrt nachgerechnet, dazwischen läuft die Ereignisschleife', async () => {
  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t});
  try {
    for (let i = 0; i < 5; i++) ride(w, clock, 120);
    w.db.exec('DELETE FROM workout_insights'); // Stand einer bestehenden Datenbank
    let beat = 0,
      spinning = true;
    const spin = () => {
      beat++;
      if (spinning) setImmediate(spin);
    };
    setImmediate(spin);
    const calls = spyCompute(w, () => beat);
    const items = await new TrainingInsights(w).overview(30);
    spinning = false;
    assert.equal(items.length, 5);
    assert.equal(calls.length, 5);
    for (let i = 1; i < calls.length; i++)
      assert.ok(calls[i].beat > calls[i - 1].beat, 'zwischen zwei Fahrten kam die Ereignisschleife dran');
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM workout_insights').get().n, 5, 'nachgeholt');
    calls.length = 0;
    await new TrainingInsights(w).overview(30);
    assert.equal(calls.length, 0, 'beim nächsten Aufruf nur gelesen');
  } finally {
    w.close();
  }
});

test('Übersicht: neue HFmax rechnet nur Einheiten ohne eigenen HFmax-Schnappschuss neu', async () => {
  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t});
  try {
    const without = ride(w, clock, 120); // HFmax im Profil noch leer → kein Schnappschuss
    w.setAthlete({ftp: 200, weightKg: 75, hrMax: 180});
    const withSnapshot = ride(w, clock, 120);
    const calls = spyCompute(w);
    let items = await new TrainingInsights(w).overview(30);
    assert.deepEqual(
      calls.map(c => c.id),
      [without],
      'nur die Einheit ohne Schnappschuss (gespeichert ohne HFmax)',
    );
    assert.equal(items.find(x => x.id === without).analysis.hrMax, 180);
    assert.match(insightRow(w, without).key, /hf=180/);
    calls.length = 0;
    w.setAthlete({ftp: 200, weightKg: 75, hrMax: 190});
    items = await new TrainingInsights(w).overview(30);
    assert.deepEqual(
      calls.map(c => c.id),
      [without],
    );
    assert.equal(items.find(x => x.id === without).analysis.hrMax, 190);
    assert.equal(items.find(x => x.id === withSnapshot).analysis.hrMax, 180, 'Schnappschuss bleibt');
  } finally {
    w.close();
  }
});

test('Übersicht: laufende Einheit wird höchstens alle 30 s neu analysiert', async () => {
  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t, mono: () => clock.t});
  try {
    const id = w.start('Live', snap(200)).workout.id;
    const tick = seconds => {
      for (let i = 0; i < seconds; i++) {
        clock.t += 1000;
        w.sample(snap(220));
      }
    };
    tick(60);
    const calls = spyCompute(w);
    const insights = new TrainingInsights(w);
    const first = (await insights.overview(1)).find(x => x.id === id);
    tick(10);
    const cached = (await insights.overview(1)).find(x => x.id === id);
    assert.equal(calls.length, 1, 'innerhalb von 30 s aus dem Zwischenspeicher');
    assert.deepEqual(cached.analysis, first.analysis);
    tick(25);
    const fresh = (await insights.overview(1)).find(x => x.id === id);
    assert.equal(calls.length, 2, 'nach 30 s neu');
    assert.ok(fresh.analysis.elapsedSeconds > first.analysis.elapsedSeconds);
    assert.equal(insightRow(w, id), undefined, 'laufende Einheit wird nicht gespeichert');
  } finally {
    w.close();
  }
});

test('Übersicht: Schreibfehler beim Nachholen bricht nichts ab', async () => {
  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t});
  try {
    ride(w, clock, 60);
    w.db.exec('DELETE FROM workout_insights');
    w.stmtSaveInsight = {
      run() {
        throw new Error('database or disk is full');
      },
    };
    const items = await new TrainingInsights(w).overview(30);
    assert.equal(items.length, 1);
    assert.ok(items[0].analysis.elapsedSeconds > 0);
  } finally {
    w.close();
  }
});

test('Migration: bestehende Datenbank bekommt workout_insights; WAL mit synchronous=NORMAL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'srad-insights-'));
  const file = join(dir, 'w.sqlite');
  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  try {
    let w = new WorkoutStore(file, {clock: () => clock.t});
    const id = ride(w, clock, 90);
    w.db.exec('DROP TABLE workout_insights'); // Datenbank aus einer älteren Version
    w.close();
    w = new WorkoutStore(file, {clock: () => clock.t});
    try {
      const table = w.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workout_insights'")
        .get();
      assert.ok(table, 'Tabelle angelegt');
      assert.equal(w.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
      assert.equal(w.db.prepare('PRAGMA synchronous').get().synchronous, 1, 'NORMAL');
      const items = await new TrainingInsights(w).overview(30);
      assert.equal(items.length, 1);
      assert.ok(insightRow(w, id), 'beim ersten Abruf nachgeholt und gespeichert');
    } finally {
      w.close();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------------------------------------------------
// Fund 6 und 9a: Lesen schreibt höchstens einen Zwischenspeicher; Listen ohne settings_snapshot.

test('Liste und Einzelansicht funktionieren, auch wenn der Zwischenspeicher nicht geschrieben werden kann', () => {
  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t});
  try {
    const id = ride(w, clock, 30);
    w.db.exec('DELETE FROM workout_summaries');
    w.summaryCache.clear();
    w.stmtSaveSummary = {
      run() {
        throw new Error('attempt to write a readonly database');
      },
    };
    const [item] = w.list(10);
    assert.equal(item.stats.samples, 31); // Start + 30 s; der Stopp fällt auf den letzten Punkt
    assert.equal(item.settings_snapshot, undefined, 'Liste ohne Einstellungs-Schnappschuss');
    assert.equal(w.listSince(0)[0].settings_snapshot, undefined);
    w.summaryCache.clear();
    assert.equal(w.summary(id).samples, 31);
    assert.equal(typeof w.get(id).settings_snapshot, 'string', 'Einzelansicht mit Schnappschuss');
  } finally {
    w.close();
  }
});

// ---------------------------------------------------------------------------------------------------------
// HTTP-Hilfen: node:http, weil fetch den Host-Header nicht überschreiben lässt.

/**
 * @param {number} port
 * @param {{method?: string, path?: string, headers?: Record<string, string>, body?: string}} [options]
 * @returns {Promise<{status: number, headers: import('node:http').IncomingHttpHeaders, body: string}>}
 */
function raw(port, {method = 'GET', path = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path, headers}, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', d => (data += d));
      res.on('end', () => resolve({status: res.statusCode ?? 0, headers: res.headers, body: data}));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function listen(server) {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return /** @type {import('node:net').AddressInfo} */ (server.address()).port;
}

const openAuth = {check: () => true, login: async () => ({ok: false, limited: false}), prune() {}};

// ---------------------------------------------------------------------------------------------------------
// Fund 3: Host-Prüfung gegen DNS-Rebinding.

test('hostCheck: IP-Adressen, localhost, Rechnername, PUBLIC_ORIGIN und ALLOWED_HOSTS', () => {
  const ok = hostCheck({
    hostname: 'debian',
    publicOrigin: 'https://Debian.Tail1234.ts.net/',
    allowed: ['rad.fritz.box', '*.example.org'],
  });
  for (const h of [
    '192.168.1.201:3000',
    '127.0.0.1',
    '[::1]:3000',
    '[fe80::1]',
    'localhost:3000',
    'app.localhost',
    'debian:3000',
    'DEBIAN',
    'debian.local:3000',
    'debian.tail1234.ts.net',
    'rad.fritz.box:3000',
    'a.example.org',
    undefined,
  ])
    assert.equal(ok(h), true, String(h));
  for (const h of [
    'evil.example',
    'debian.evil.example',
    'other.tail1234.ts.net',
    'example.org',
    'evil.example/@127.0.0.1',
    'a b',
    'user@127.0.0.1',
  ])
    assert.equal(ok(h), false, h);
  assert.equal(hostCheck({hostname: 'x', allowed: ['*']})('evil.example'), true, '„*“ schaltet ab');
  assert.equal(hostCheck({hostname: 'x'})('foo.ts.net'), false, '*.ts.net nie pauschal');
  assert.equal(hostOf('Rad.Example.org.:443'), 'rad.example.org');
});

test('fremder Host-Name: 421 für alle Anfragen außer /health; IP und Rechnername gehen weiter', async () => {
  const server = createAppServer(new TelemetryStore(), {
    auth: openAuth,
    publicOrigin: 'https://rad.tail1234.ts.net',
    allowedHosts: ['rad.fritz.box'],
  });
  const port = await listen(server);
  try {
    for (const path of ['/', '/login', '/api/telemetry']) {
      const r = await raw(port, {path, headers: {Host: `evil.example:${port}`}});
      assert.equal(r.status, 421, path);
      assert.match(JSON.parse(r.body).error, /ALLOWED_HOSTS/);
    }
    const post = await raw(port, {
      method: 'POST',
      path: '/api/login',
      headers: {Host: 'evil.example', Origin: 'http://evil.example', 'Content-Type': 'application/json'},
      body: '{}',
    });
    assert.equal(post.status, 421);
    assert.equal((await raw(port, {path: '/health', headers: {Host: 'evil.example'}})).status, 200);
    for (const host of [
      `127.0.0.1:${port}`,
      `192.168.1.201:${port}`,
      `${hostname()}:${port}`,
      'rad.tail1234.ts.net',
      'rad.fritz.box',
    ])
      assert.equal((await raw(port, {path: '/api/telemetry', headers: {Host: host}})).status, 200, host);
  } finally {
    await new Promise(r => server.close(r));
  }
});

// ---------------------------------------------------------------------------------------------------------
// Fund 7: Statuscodes.

test('Statuscodes: 400 ungültige Adresse, 404 statt 405, 503 ohne Datenbank, 400/404/409 und Datenbankfehler', async () => {
  const noDb = createAppServer(new TelemetryStore(), {auth: openAuth});
  let port = await listen(noDb);
  try {
    assert.equal((await raw(port, {path: '//'})).status, 400, 'ungültige URL');
    assert.equal((await raw(port, {path: '/api/workouts/1'})).status, 503);
    assert.equal((await raw(port, {path: '/api/workouts/1/analysis'})).status, 503);
    const cmd = {
      'Content-Type': 'application/json',
      'X-Smart-Rad-Command': '1',
      Origin: `http://127.0.0.1:${port}`,
    };
    assert.equal((await raw(port, {method: 'POST', path: '/api/gibt-es-nicht', headers: cmd})).status, 404);
    const del = await raw(port, {method: 'DELETE', path: '/api/telemetry', headers: cmd});
    assert.equal(del.status, 405);
    assert.equal(del.headers.allow, 'GET');
  } finally {
    await new Promise(r => noDb.close(r));
  }

  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t});
  const server = createAppServer(new TelemetryStore(), {auth: openAuth, workouts: w});
  port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const post = (path, body = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base},
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post('/api/workouts/start', {title: ''})).status, 400, 'ungültiger Titel');
    assert.equal((await post('/api/workouts/start', {title: 'A'})).status, 200);
    assert.equal((await post('/api/workouts/start', {title: 'B'})).status, 409, 'läuft bereits');
    assert.equal((await post('/api/workouts/notes', {id: 999, notes: 'x'})).status, 404);
    assert.equal((await post('/api/workouts/notes', {id: 'x', notes: 'x'})).status, 400);
    const ok = await post('/api/workouts/notes', {id: 1, notes: 'gut'});
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).code, undefined, 'kein interner Code im Body');
    // Datenbankfehler beim Stoppen: verständlicher Text, Aufzeichnung bleibt offen.
    w.db.exec(
      "CREATE TRIGGER nope BEFORE UPDATE OF ended_at ON workouts BEGIN SELECT RAISE(ABORT,'database or disk is full'); END",
    );
    clock.t += 5000;
    let r = await post('/api/workouts/stop');
    assert.equal(r.status, 500);
    assert.match(
      (await r.json()).error,
      /nicht beendet werden – die Aufzeichnung läuft weiter: Datenbankfehler \(database or disk is full\)/,
    );
    assert.notEqual(w.activeId, null);
    w.db.exec('DROP TRIGGER nope');
    assert.equal((await post('/api/workouts/stop')).status, 200);
    assert.equal((await post('/api/workouts/stop')).status, 409, 'kein aktives Training');
    w.db.exec(
      "CREATE TRIGGER nope BEFORE INSERT ON workouts BEGIN SELECT RAISE(ABORT,'database or disk is full'); END",
    );
    r = await post('/api/workouts/start', {title: 'C'});
    assert.equal(r.status, 500);
    assert.match((await r.json()).error, /^Training konnte nicht gestartet werden: Datenbankfehler/);
    w.db.exec('DROP TRIGGER nope');
    // Lesen scheitert nicht an einem Schreibfehler des Zwischenspeichers.
    w.db.exec('DELETE FROM workout_summaries');
    w.summaryCache.clear();
    w.stmtSaveSummary = {
      run() {
        throw new Error('database or disk is full');
      },
    };
    for (const path of ['/api/workouts', '/api/app', '/api/workouts/1'])
      assert.equal((await fetch(base + path)).status, 200, path);
  } finally {
    await new Promise(r => server.close(r));
    w.close();
  }
});

// ---------------------------------------------------------------------------------------------------------
// Zusatz: Einheit umbenennen (POST /api/workouts/title) – gleiche Titelregel wie beim Start.

test('cleanTitle: gleiche Regel für Start und Umbenennen', () => {
  assert.equal(cleanTitle('  Intervalle  '), 'Intervalle');
  assert.equal(cleanTitle('x'.repeat(80)), 'x'.repeat(80));
  for (const bad of ['', '   ', 'x'.repeat(81), 42, null, undefined, ['A']])
    assert.equal(cleanTitle(bad), null);
  const w = new WorkoutStore(':memory:');
  try {
    assert.equal(w.start('   ').code, 400, 'Start nutzt dieselbe Regel');
    assert.equal(w.start('  Grundlage  ').workout.title, 'Grundlage');
  } finally {
    w.close();
  }
});

test('setTitle: benennt laufende und fertige Einheiten um; 400 bei ungültiger Eingabe, 404 unbekannt', () => {
  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t});
  try {
    const done = ride(w, clock, 30);
    const live = w.start('Live', snap(200)).workout.id;
    clock.t += 1000;
    w.sample(snap(210));
    let r = w.setTitle(live, '  Schwelle 3×10  ');
    assert.equal(r.ok, true);
    assert.equal(r.workout.title, 'Schwelle 3×10');
    assert.equal(w.current().title, 'Schwelle 3×10', 'laufende Aufzeichnung trägt den neuen Titel');
    clock.t += 1000;
    w.sample(snap(210));
    w.stop(snap(200));
    assert.equal(w.get(live).title, 'Schwelle 3×10', 'bleibt nach dem Stopp');
    assert.equal(w.get(live).ended_at !== null, true);
    r = w.setTitle(done, 'Erste Fahrt');
    assert.equal(r.ok, true);
    assert.equal(w.list(10).find(x => x.id === done).title, 'Erste Fahrt');
    for (const [id, title] of [
      [done, '   '],
      [done, 'x'.repeat(81)],
      [done, 7],
      ['1', 'A'],
      [0, 'A'],
      [1.5, 'A'],
      [undefined, 'A'],
    ]) {
      r = w.setTitle(id, title);
      assert.equal(r.ok, false);
      assert.equal(r.code, 400, `${id}/${title}`);
    }
    assert.deepEqual(w.setTitle(999, 'A'), {ok: false, code: 404, error: 'Training nicht gefunden'});
    assert.equal(w.get(done).title, 'Erste Fahrt', 'ungültige Versuche ändern nichts');
  } finally {
    w.close();
  }
});

test('POST /api/workouts/title: Antwortform, Fehlercodes, Anmeldung und CSRF wie bei den Notizen', async () => {
  const clock = {t: Date.parse('2026-11-01T08:00:00Z')};
  const w = new WorkoutStore(':memory:', {clock: () => clock.t});
  const auth = new PinAuth({pinHash: hashPin(PIN), clock: () => clock.t});
  const server = createAppServer(new TelemetryStore(), {auth, workouts: w});
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(base + '/api/login', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base},
    body: JSON.stringify({pin: PIN}),
  });
  const cookie = /** @type {string} */ (login.headers.get('set-cookie')).split(';')[0];
  const rename = (body, headers = {}) =>
    fetch(base + '/api/workouts/title', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Smart-Rad-Command': '1',
        Origin: base,
        Cookie: cookie,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  try {
    const id = w.start('Live', snap(200)).workout.id;
    let r = await rename({id, title: ' Sweet Spot '});
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.workout.id, id);
    assert.equal(body.workout.title, 'Sweet Spot');
    assert.equal(body.code, undefined);
    const app = await (await fetch(base + '/api/workouts', {headers: {Cookie: cookie}})).json();
    assert.equal(app.active.title, 'Sweet Spot', 'laufende Einheit sofort umbenannt');

    r = await rename({id, title: ''});
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), {ok: false, error: 'Ungültiger Trainingstitel'});
    r = await rename({id: 'eins', title: 'A'});
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), {ok: false, error: 'Ungültige Trainings-ID'});
    r = await rename({id: 999, title: 'A'});
    assert.equal(r.status, 404);
    assert.deepEqual(await r.json(), {ok: false, error: 'Training nicht gefunden'});

    assert.equal((await rename({id, title: 'X'}, {Cookie: ''})).status, 401, 'ohne Anmeldung');
    assert.equal(
      (await rename({id, title: 'X'}, {'X-Smart-Rad-Command': ''})).status,
      403,
      'ohne Befehls-Header',
    );
    assert.equal(
      (await rename({id, title: 'X'}, {Origin: 'http://evil.example'})).status,
      403,
      'fremde Herkunft',
    );
    assert.equal(w.get(id).title, 'Sweet Spot', 'abgewiesene Anfragen ändern nichts');
  } finally {
    await new Promise(r => server.close(r));
    w.close();
  }
  const noDb = createAppServer(new TelemetryStore(), {auth: openAuth});
  const p2 = await listen(noDb);
  try {
    const r = await fetch(`http://127.0.0.1:${p2}/api/workouts/title`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Smart-Rad-Command': '1',
        Origin: `http://127.0.0.1:${p2}`,
      },
      body: JSON.stringify({id: 1, title: 'A'}),
    });
    assert.equal(r.status, 503, 'ohne Datenbank');
  } finally {
    await new Promise(r => noDb.close(r));
  }
});

// ---------------------------------------------------------------------------------------------------------
// Fund 4: Fehlversuche loggen, Reverse-Proxy, globale Bremse statt Sperre.

function recorder() {
  const entries = [];
  const logger = /** @type {any} */ ({
    debug() {},
    info: (msg, fields = {}) => entries.push({level: 'info', msg, ...fields}),
    warn: (msg, fields = {}) => entries.push({level: 'warn', msg, ...fields}),
    error: (msg, fields = {}) => entries.push({level: 'error', msg, ...fields}),
  });
  logger.child = () => logger;
  return {entries, logger};
}
const from = (address, forwarded) => ({
  headers: forwarded ? {'x-forwarded-for': forwarded} : {},
  socket: {remoteAddress: address},
});

test('PIN-Fehlversuche und Sperre werden geloggt – ohne die PIN', async () => {
  const now = 1_000_000;
  const {entries, logger} = recorder();
  const auth = new PinAuth({pinHash: hashPin(PIN), clock: () => now, logger});
  for (let i = 0; i < 5; i++) await auth.login('99887766', from('192.0.2.9'));
  const warns = entries.filter(e => e.level === 'warn');
  assert.equal(warns.length, 5);
  assert.equal(warns.filter(e => e.msg === 'PIN-Fehlversuch').length, 4);
  assert.match(warns[4].msg, /gesperrt/);
  assert.equal(warns[4].adresse, '192.0.2.9');
  assert.ok(!JSON.stringify(entries).includes('99887766'), 'PIN steht nie im Log');
  const limited = await auth.login(PIN, from('192.0.2.9'));
  assert.equal(limited.ok, false);
  assert.ok(limited.retryAfterMs > 0 && limited.retryAfterMs <= 5 * 60_000);
});

test('TRUST_PROXY: Sperre je Browser hinter dem Proxy (letzter X-Forwarded-For-Eintrag)', async () => {
  const now = 1_000_000;
  const {logger} = recorder();
  const proxied = new PinAuth({pinHash: hashPin(PIN), clock: () => now, trustProxy: true, logger});
  for (let i = 0; i < 5; i++) await proxied.login('00000000', from('127.0.0.1', '203.0.113.7'));
  assert.equal((await proxied.login(PIN, from('127.0.0.1', '203.0.113.7'))).ok, false, 'Angreifer gesperrt');
  // Vorgeschobene Einträge zählen nicht: der Proxy hängt die echte Adresse hinten an.
  assert.equal((await proxied.login(PIN, from('127.0.0.1', '198.51.100.1, 203.0.113.7'))).ok, false);
  assert.equal((await proxied.login(PIN, from('127.0.0.1', '203.0.113.8'))).ok, true, 'anderer Browser');
  assert.equal(proxied.address(from('127.0.0.1')), '127.0.0.1', 'ohne Header: Socket-Adresse');

  const direct = new PinAuth({pinHash: hashPin(PIN), clock: () => now, logger});
  for (let i = 0; i < 5; i++) await direct.login('00000000', from('127.0.0.1', '203.0.113.7'));
  assert.equal(
    (await direct.login(PIN, from('127.0.0.1', '203.0.113.8'))).ok,
    false,
    'ohne TRUST_PROXY zählt nur die Socket-Adresse (Header wird ignoriert)',
  );
});

test('globale Fehlversuche bremsen nur – die richtige PIN kommt nach kurzer Wartezeit durch', async () => {
  let now = 1_000_000;
  const {entries, logger} = recorder();
  const auth = new PinAuth({pinHash: hashPin(PIN), clock: () => now, logger});
  // 30 Fehlversuche von 30 Adressen (keine Adresse erreicht ihre eigene Sperre).
  for (let i = 0; i < 30; i++) await auth.login('00000000', from(`198.51.100.${i + 1}`));
  // Ab jetzt höchstens eine Prüfung je 2 s – über alle Adressen.
  const first = await auth.login('00000000', from('198.51.100.200'));
  assert.equal(first.ok, false);
  assert.equal(first.limited, false, 'wurde noch geprüft');
  const blocked = await auth.login(PIN, from('192.0.2.1'));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.limited, true);
  assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 2000);
  assert.ok(entries.some(e => e.level === 'warn' && /gebremst/.test(e.msg)));
  // Der Angriff geht weiter, aber keine harte Sperre: nach der Wartezeit kommt die richtige PIN durch.
  now += 2000;
  assert.equal((await auth.login(PIN, from('192.0.2.1'))).ok, true);
  now += 2000;
  await auth.login('00000000', from('198.51.100.201'));
  now += 2000;
  assert.equal((await auth.login(PIN, from('192.0.2.2'))).ok, true);
  // Nach 5 min ohne neue Fehlversuche ist die Bremse weg.
  now += 5 * 60_000 + 1;
  auth.prune();
  assert.equal(auth.globalFails.length, 0);
  assert.equal((await auth.login(PIN, from('192.0.2.3'))).ok, true);
  assert.equal((await auth.login(PIN, from('192.0.2.4'))).ok, true, 'ohne Wartezeit');
});

// ---------------------------------------------------------------------------------------------------------
// 9c: gleitende Sitzung.

test('gleitende Sitzung: höchstens einmal am Tag verlängert, neues Cookie, Fire TV fliegt nicht raus', async () => {
  const day = 86_400_000;
  let now = Date.parse('2026-11-01T08:00:00Z');
  const auth = new PinAuth({pinHash: hashPin(PIN), clock: () => now});
  const server = createAppServer(new TelemetryStore(), {auth});
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const login = await fetch(base + '/api/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base},
      body: JSON.stringify({pin: PIN}),
    });
    const cookie = /** @type {string} */ (login.headers.get('set-cookie')).split(';')[0];
    const me = () => fetch(base + '/api/me', {headers: {Cookie: cookie}});
    now += day / 2;
    let r = await me();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('set-cookie'), null, 'jünger als ein Tag: nichts zu tun');
    now += day;
    r = await me();
    assert.equal(r.status, 200);
    const renewed = r.headers.get('set-cookie') ?? '';
    assert.ok(renewed.startsWith(cookie + ';'), 'dasselbe Token, neues Cookie');
    assert.match(renewed, /Max-Age=2592000/);
    assert.equal((await me()).headers.get('set-cookie'), null, 'höchstens einmal am Tag');
    // 30 Tage nach der Anmeldung wäre die Sitzung ohne Verlängerung abgelaufen.
    now += 29 * day;
    assert.equal((await me()).status, 200);
    now += 31 * day; // ohne Nutzung läuft sie weiterhin ab
    assert.equal((await me()).status, 401);
  } finally {
    await new Promise(r => server.close(r));
  }
});

// ---------------------------------------------------------------------------------------------------------
// Fund 5: Import meldet Smart Auto nur, wenn es übernommen wurde.

function importCall(ctx, data) {
  const route = settingsRoutes.find(r => r.method === 'POST' && r.path === '/api/settings/import');
  const out = {status: 0, body: /** @type {any} */ (null)};
  const res = /** @type {any} */ ({
    setHeader() {},
    writeHead(code) {
      out.status = code;
    },
    end(text) {
      out.body = JSON.parse(text);
    },
  });
  route?.handler(ctx, /** @type {any} */ ({}), res, {
    url: new URL('http://x/'),
    params: [],
    body: {confirm: 'IMPORT', data},
  });
  return out;
}

test('Import: ungültige Smart-Auto-Werte werden übersprungen, Speicherfehler gemeldet', () => {
  const now = Date.parse('2026-11-01T08:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  const controller = new FanController({store, fan: {press: async () => true}, clock: () => now});
  const ctx = /** @type {any} */ ({controller, workouts: null});
  const data = exportSettings(ctx);
  delete data.control;
  data.smart = {profile: 'gibt-es-nicht', personalBias: 3, warmupScale: 7};
  let r = importCall(ctx, data);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.done, ['Smart Auto (persönlicher Regler)']);
  assert.deepEqual(r.body.skipped, [
    'Smart Auto: Profil (ungültiger Wert)',
    'Smart Auto: Aufwärmen (ungültiger Wert)',
  ]);
  assert.equal(controller.smartConf.personalBias, 3);

  // Speichern scheitert (Platte voll): kein „übernommen“, sondern ein Fehler.
  controller.changeSmart = () => ({code: 500, error: 'Nicht gespeichert: Platte voll'});
  data.smart = {profile: 'intervalle'};
  r = importCall(ctx, data);
  assert.equal(r.status, 500);
  assert.equal(r.body.error, 'Smart Auto (Profil): Nicht gespeichert: Platte voll');
  assert.ok(!r.body.done.some(d => d.startsWith('Smart Auto')));
});

// ---------------------------------------------------------------------------------------------------------
// Fund 8 und Konfiguration.

test('PUBLIC_ORIGIN wird normalisiert; ALLOWED_HOSTS und TRUST_PROXY aus der Umgebung', () => {
  const c = loadConfig({
    env: {
      PUBLIC_ORIGIN: 'https://Rad.Example.org:443/',
      ALLOWED_HOSTS: ' debian , *.example.org,',
      TRUST_PROXY: '1',
    },
    file: null,
  });
  assert.equal(c.server.publicOrigin, 'https://rad.example.org');
  assert.deepEqual(c.server.allowedHosts, ['debian', '*.example.org']);
  assert.equal(c.server.trustProxy, true);
  const d = loadConfig({env: {}, file: null});
  assert.deepEqual(d.server.allowedHosts, []);
  assert.equal(d.server.trustProxy, false);
  assert.equal(
    loadConfig({env: {PUBLIC_ORIGIN: 'http://debian:3000'}, file: null}).server.publicOrigin,
    'http://debian:3000',
  );
  assert.throws(
    () => loadConfig({env: {ALLOWED_HOSTS: 'http://debian:3000'}, file: null}),
    /server\.allowedHosts\[0\]/,
  );
  assert.throws(() => loadConfig({env: {PUBLIC_ORIGIN: 'https://[kaputt'}, file: null}), /publicOrigin/);

  assert.equal(normalizeOrigin('HTTPS://Rad.Example.org:443/'), 'https://rad.example.org');
  assert.equal(normalizeOrigin('ftp://x'), null);
  const req = /** @type {any} */ ({
    headers: {
      origin: 'https://rad.example.org',
      host: '127.0.0.1:3000',
      'x-smart-rad-command': '1',
      'content-type': 'application/json',
    },
  });
  assert.equal(originAllowed(req, 'https://Rad.Example.org/'), true, 'auch ohne Normalisierung im Aufrufer');
});

// ---------------------------------------------------------------------------------------------------------
// 9b: Server-Grenzen. Der SSE-Strom darf nicht abbrechen, halbe Anfragen werden beendet.

test('Server-Grenzen: Live-Strom läuft über das Anfrage-Limit hinaus, halbe Anfragen werden getrennt', async () => {
  const server = createAppServer(new TelemetryStore(), {
    auth: openAuth,
    limits: {requestTimeoutMs: 400, headersTimeoutMs: 300, checkIntervalMs: 100},
  });
  const port = await listen(server);
  try {
    assert.equal(server.maxConnections, SERVER_LIMITS.maxConnections);
    assert.equal(server.requestTimeout, 400);
    assert.equal(SERVER_LIMITS.requestTimeoutMs, 30_000);
    // Live-Strom: 1,6 s offen (Limit 0,4 s) und bekommt weiter Ereignisse.
    const stream = await new Promise((resolve, reject) => {
      const req = http.request({host: '127.0.0.1', port, path: '/api/events'}, res => {
        let text = '',
          closed = false;
        res.setEncoding('utf8');
        res.on('data', d => (text += d));
        res.on('close', () => (closed = true));
        setTimeout(() => {
          resolve({status: res.statusCode, events: text.split('event: telemetry').length - 1, closed});
          req.destroy();
        }, 1600);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(stream.status, 200);
    assert.equal(stream.closed, false, 'Strom bleibt offen');
    assert.ok(stream.events >= 2, `weitere Ereignisse nach dem Limit (${stream.events})`);
    // Slowloris: Header kommen nie vollständig an → Verbindung wird beendet.
    const ended = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () =>
        socket.write('GET /api/telemetry HTTP/1.1\r\nHost: x\r\n'),
      );
      const t0 = Date.now();
      socket.on('close', () => resolve(Date.now() - t0));
      socket.on('error', () => {});
      socket.resume(); // Antwort (408) lesen, sonst kommt „close“ nie an
      setTimeout(() => {
        socket.destroy();
        resolve(Infinity);
      }, 3000);
    });
    assert.ok(ended < 3000, `halbe Anfrage nach ${ended} ms getrennt`);
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
});
