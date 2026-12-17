import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WorkoutStore} from '../src/workouts.js';
import {seedHistory, random, RIDE_TYPES} from '../scripts/mock-history.mjs';

test('Beispiel-Historie: Einheiten mit Runden, 1-Hz-Punkten und plausibler Leistung, reproduzierbar', () => {
  const now = Date.parse('2026-12-17T12:00:00');
  const clock = {now};
  const store = new WorkoutStore(':memory:', {clock: () => clock.now});
  store.setAthlete({ftp: 200, weightKg: 75, hrMax: 188});
  const ids = seedHistory(store, {now, rides: 3, clock});
  assert.equal(ids.length, 3);
  const list = store.list(10);
  assert.equal(list.length, 3);
  for (const [i, w] of [...list].reverse().entries()) {
    const type = RIDE_TYPES[i % RIDE_TYPES.length];
    assert.equal(w.title, type.title);
    assert.ok(w.ended_at !== null && w.ended_at < now, 'abgeschlossen und in der Vergangenheit');
    assert.equal(w.ended_at - w.started_at, type.minutes * 60_000);
    assert.equal(store.laps(w.id).length, type.laps.length + 1);
    const points = store.points(w.id);
    assert.ok(Math.abs(points.length - type.minutes * 60) <= 2, `${points.length} Punkte`);
    const avg = points.reduce((s, p) => s + p.power, 0) / points.length;
    assert.ok(avg > 90 && avg < 200, `Ø ${avg} W`);
    assert.ok(points.every(p => p.heartRate > 60 && p.heartRate <= 188));
  }
  // Startzeiten aufsteigend, mindestens ein Tag Abstand
  const starts = list.map(w => w.started_at).sort((a, b) => a - b);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] > 86_400_000);
  // gleicher Startwert, gleiche Folge
  const a = random(1),
    b = random(1);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  store.close();
});
