// Datenbank-Schreibfehler (Platte voll, gesperrt, kurz nicht erreichbar): Die Einheit läuft im Speicher
// weiter, der Fehler wird gemeldet, die Punkte werden nachgeschrieben, sobald es wieder geht.
import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkoutStore} from '../src/workouts.js';
import {TelemetryStore} from '../src/store.js';
import {hashPin, PinAuth} from '../src/auth.js';
import {createAppServer} from '../src/http.js';

const snap = p => ({measurements: {power: {status: 'valid', value: p}}, control: null});

/** Lässt die nächsten n Schreibvorgänge für Messpunkte scheitern. */
function breakWrites(w, n) {
  const stmt = w.stmtInsertSample;
  const original = stmt.run.bind(stmt);
  let left = n;
  w.stmtInsertSample = {
    run: (...args) => {
      if (left > 0) {
        left--;
        throw new Error('database or disk is full');
      }
      return original(...args);
    },
  };
}

test('Schreibfehler: Training läuft im Speicher weiter, Fehler gemeldet, Punkte werden nachgeschrieben', () => {
  let now = 1_000_000;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  const id = /** @type {number} */ (w.start('Platte voll', snap(200)).workout?.id);
  breakWrites(w, 3);
  for (let i = 0; i < 3; i++) {
    now += 1000;
    assert.doesNotThrow(() => w.sample(snap(210 + i)));
  }
  assert.match(w.writeError ?? '', /Datenbank-Schreibfehler: database or disk is full/);
  assert.equal(w.backlog.length, 3);
  assert.equal(w.current()?.stats.samples, 4, 'Kennzahlen zählen auch die gepufferten Punkte');
  assert.equal(w.health().ok, false);
  now += 1000;
  w.sample(snap(220)); // Datenbank wieder da: Puffer zuerst, dann der neue Punkt
  assert.equal(w.writeError, null);
  assert.equal(w.backlog.length, 0);
  const points = w.points(id) ?? [];
  assert.deepEqual(
    points.map(p => p.power),
    [200, 210, 211, 212, 220],
  );
  assert.equal(w.health().ok, true);
  w.stop(snap(220));
  w.close();
});

test('Schreibfehler über lange Zeit: Puffer begrenzt, älteste Punkte werden verworfen und gezählt', () => {
  let now = 0;
  const w = new WorkoutStore(':memory:', {clock: () => now, inactivityMs: 10 * 3600_000});
  w.backlogLimit = 5;
  w.start('Lang', snap(200));
  breakWrites(w, 100);
  for (let i = 0; i < 8; i++) {
    now += 1000;
    w.sample(snap(200));
  }
  assert.equal(w.backlog.length, 5);
  assert.equal(w.droppedSamples, 3);
  assert.match(w.writeError ?? '', /3 Messpunkte verloren/);
  w.close();
});

test('/health meldet ESP-Verbindungen, Datenbank und laufende Aufzeichnung', async () => {
  let now = Date.parse('2026-11-03T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  store.setLink('sensor', {
    connected: true,
    since: new Date(now).toISOString(),
    lastEventAt: new Date(now).toISOString(),
  });
  store.setLink('fan', {connected: false, error: 'Nicht erreichbar – ESP an und im WLAN?'});
  const workouts = new WorkoutStore(':memory:', {clock: () => now});
  const auth = new PinAuth({pinHash: hashPin('48151623')});
  const server = createAppServer(store, {auth, workouts, clock: () => now});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  try {
    let h = await (await fetch(base + '/health')).json();
    assert.equal(h.status, 'degraded');
    assert.equal(h.recording, false);
    assert.equal(h.sensor, true);
    assert.equal(h.fan, false);
    assert.equal(h.links.sensor.connected, true);
    assert.equal(h.links.fan.error, 'Nicht erreichbar – ESP an und im WLAN?');
    assert.equal(h.links.sensor.host, undefined, 'keine Adressen ohne Anmeldung');
    assert.deepEqual(h.database, {ok: true, error: null});
    workouts.start('Health', snap(200));
    store.setLink('fan', {connected: true, error: null});
    h = await (await fetch(base + '/health')).json();
    assert.equal(h.status, 'ok');
    assert.equal(h.recording, true);
    breakWrites(workouts, 1);
    now += 1000;
    workouts.sample(snap(200));
    const res = await fetch(base + '/health');
    h = await res.json();
    assert.equal(res.status, 503, 'Datenbank kaputt: Container gilt als ungesund');
    assert.equal(h.status, 'error');
    assert.match(h.database.error, /Schreibfehler/);
  } finally {
    server.close();
    workouts.close();
  }
});
