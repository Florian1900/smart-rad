// Fehler A4: Ein Backend-Neustart (Update, Absturz, Stromausfall des Servers) beendete jede laufende Einheit.
// Jetzt: Liegt der letzte Messpunkt weniger als 10 min zurück, läuft die Aufzeichnung weiter. Die Lücke
// bleibt eine Lücke (wird nicht aufgefüllt), Kennzahlen bleiben exakt, die Lüfterautomatik bleibt aus.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkoutStore} from '../src/workouts.js';

/**
 * @param {number} power
 * @param {number | null} [hr] null: kein gültiger Puls
 */
const snap = (power, hr = 140) => ({
  measurements: {
    power: {status: 'valid', value: power},
    heartRate: hr === null ? {status: 'stale', value: null} : {status: 'valid', value: hr},
  },
  control: {mode: 'Manuell', lastCommand: 'Stufe II'},
});
const T0 = Date.parse('2026-11-03T18:00:00Z');

function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'smart-rad-resume-'));
  try {
    return fn(join(dir, 'w.sqlite'));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

/** Fährt eine Einheit und „stürzt ab“ (Datenbank zu, ohne stop). */
function rideAndCrash(file, seconds, now) {
  const w = new WorkoutStore(file, {clock: () => now.t});
  const id = /** @type {number} */ (w.start('Neustart', snap(200)).workout?.id);
  for (let i = 0; i < seconds; i++) {
    now.t += 1000;
    w.sample(snap(150 + (i % 50) * 4, 120 + (i % 30)));
    if (i === Math.floor(seconds / 2)) w.lap(snap(300));
  }
  w.db.close();
  return id;
}

test('Neustart nach 90 s: Aufzeichnung läuft weiter, Kennzahlen exakt, Lücke bleibt Lücke', () =>
  withDb(file => {
    const now = {t: T0};
    const id = rideAndCrash(file, 120, now);
    const lastAt = now.t;
    now.t += 90_000;
    const w = new WorkoutStore(file, {clock: () => now.t});
    assert.equal(w.activeId, id, 'dieselbe Einheit ist wieder aktiv');
    assert.deepEqual(w.resumed, {id, gapMs: 90_000});
    assert.equal(w.get(id)?.ended_at, null);
    const before = w.current()?.stats;
    assert.equal(before?.samples, 121);
    // Weiterfahren: neue Punkte kommen nach der Lücke an.
    for (let i = 0; i < 30; i++) {
      now.t += 1000;
      w.sample(snap(250));
    }
    w.lap(snap(250));
    const stopped = w.stop(snap(250));
    assert.equal(stopped.ok, true);
    const points = w.points(id) ?? [];
    assert.ok(
      points.some((p, i) => i > 0 && p.at - points[i - 1].at === 90_000 + 1000),
      'Lücke von 91 s',
    );
    // Live-Kennzahlen nach dem Neustart = Neuberechnung aus der Datenbank.
    const live = stopped.workout?.stats;
    w.summaryCache.clear();
    w.db.prepare('DELETE FROM workout_summaries WHERE workout_id=?').run(id);
    assert.deepEqual(w.summary(id), live);
    assert.equal(
      w.laps(id).length,
      3,
      'Runde aus der Zeit vor dem Neustart bleibt offen und wird fortgeführt',
    );
    const analysis = w.analysis(id);
    assert.ok((analysis?.stats.elapsedSeconds ?? 0) > (analysis?.stats.validPowerSeconds ?? 0) + 85);
    assert.ok(lastAt > T0);
    w.close();
  }));

test('Neustart nach mehr als 10 min: Einheit wird am letzten Messpunkt beendet', () =>
  withDb(file => {
    const now = {t: T0};
    const id = rideAndCrash(file, 30, now);
    const lastAt = now.t;
    now.t += 10 * 60_000 + 1;
    const w = new WorkoutStore(file, {clock: () => now.t});
    assert.equal(w.activeId, null);
    assert.equal(w.resumed, null);
    assert.equal(w.get(id)?.ended_at, lastAt);
    assert.equal(w.get(id)?.stop_reason, 'Backend neu gestartet');
    w.close();
  }));

test('nach dem Fortsetzen zählt die Inaktivität ab der letzten Aktivität vor dem Neustart', () =>
  withDb(file => {
    const now = {t: T0};
    const w0 = new WorkoutStore(file, {clock: () => now.t, inactivityMs: 5 * 60_000});
    const id = w0.start('Pause', snap(200)).workout?.id;
    // Erst Leistung, dann nur noch Puls (zählt als Aktivität), dann gar nichts mehr.
    for (let i = 0; i < 10; i++) {
      now.t += 1000;
      w0.sample(i < 5 ? snap(200) : i < 7 ? snap(0) : snap(0, null));
    }
    w0.db.close();
    const lastActivity = T0 + 7000;
    now.t += 2 * 60_000;
    const w = new WorkoutStore(file, {clock: () => now.t, inactivityMs: 5 * 60_000});
    try {
      assert.equal(w.activeId, id);
      now.t = lastActivity + 5 * 60_000 + 1000;
      w.sample(snap(0, null));
      assert.equal(w.activeId, null, 'nach 5 min ohne Aktivität automatisch beendet');
      assert.equal(w.get(/** @type {number} */ (id))?.ended_at, lastActivity + 5 * 60_000);
      assert.match(w.get(/** @type {number} */ (id))?.stop_reason ?? '', /ohne Aktivität/);
    } finally {
      w.close();
    }
  }));

test('mehrere offene Einheiten (alter Datenbankstand): nur die neueste wird fortgesetzt', () =>
  withDb(file => {
    const now = {t: T0};
    const old = rideAndCrash(file, 10, now);
    now.t += 11 * 60_000; // alte Einheit wird beim Öffnen geschlossen …
    const w1 = new WorkoutStore(file, {clock: () => now.t});
    w1.db.prepare('UPDATE workouts SET ended_at=NULL WHERE id=?').run(old); // … und künstlich wieder offen
    const newer = w1.start('Neuer', snap(200)).workout?.id;
    now.t += 1000;
    w1.sample(snap(200));
    w1.db.close();
    now.t += 30_000;
    const w = new WorkoutStore(file, {clock: () => now.t});
    assert.equal(w.activeId, newer);
    assert.notEqual(w.get(old)?.ended_at, null);
    w.close();
  }));
