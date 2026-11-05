import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkoutStore} from '../src/workouts.js';
const snapshot = (power, hr) => ({
  measurements: {
    power: {status: 'valid', value: power},
    cadence: {status: 'valid', value: 88},
    speed: {status: 'valid', value: 25},
    heartRate: {status: 'valid', value: hr},
    temperature: {status: 'valid', value: 21},
    humidity: {status: 'valid', value: 49},
  },
  control: {lastCommand: 'Stufe II'},
});
test('persistent SQLite logging, valid 0 W, averaging, note and stop', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smart-rad-test-'));
  let now = 1_700_000_000_000;
  const file = join(dir, 'workouts.sqlite');
  const clock = () => now;
  try {
    let w = new WorkoutStore(file, {clock});
    assert.equal(w.start('Race Simulation').ok, true);
    assert.equal(w.start('Duplicate').ok, false);
    w.sample(snapshot(0, 120));
    now += 1000;
    w.sample(snapshot(210, 160));
    assert.equal(w.current().stats.samples, 2);
    assert.equal(w.current().stats.avgPower, 105);
    const id = w.current().id;
    assert.equal(w.setNotes(id, 'Test in Zwift').ok, true);
    assert.equal(w.get(id).notes, 'Test in Zwift');
    now += 5000;
    const stopped = w.stop();
    assert.equal(stopped.ok, true);
    w.close();
    w = new WorkoutStore(file, {clock});
    assert.equal(w.list().length, 1);
    assert.equal(w.get(id).stats.samples, 2);
    assert.equal(w.points(id)[0].power, 0);
    assert.equal(w.get(id).stop_reason, 'Manuell beendet');
    assert.equal(w.setNotes(id, 'x'.repeat(2001)).ok, false);
    w.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
test('backend crash auto-closes dangling recording', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smart-rad-crash-'));
  try {
    const file = join(dir, 'x.db');
    let clock = () => 1000;
    const w = new WorkoutStore(file, {clock});
    const started = w.start();
    assert.equal(started.ok, true);
    w.close();
    // Länger als 10 min Lücke: nicht fortsetzen, sondern am letzten Messpunkt schließen.
    clock = () => 1000 + 11 * 60_000;
    const reopened = new WorkoutStore(file, {clock});
    assert.equal(reopened.current(), null);
    assert.equal(reopened.list()[0].stop_reason, 'Backend neu gestartet');
    reopened.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
