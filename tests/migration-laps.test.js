import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {WorkoutStore} from '../src/workouts.js';
const snap = p => ({
  measurements: {
    power: {status: 'valid', value: p},
    heartRate: {status: 'valid', value: 140},
    cadence: {status: 'valid', value: 88},
    speed: {status: 'valid', value: 26},
    temperature: {status: 'valid', value: 23},
    humidity: {status: 'valid', value: 50},
  },
  control: {lastCommand: 'Stufe I'},
});
test('v1.1 database migrates, historic rows preserved, new lap splits persisted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'srad-migrate-'));
  const path = join(dir, 'train.sqlite');
  let now = 1_720_000_000_000;
  try {
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE workouts(id INTEGER PRIMARY KEY AUTOINCREMENT,started_at INTEGER NOT NULL,ended_at INTEGER,title TEXT NOT NULL DEFAULT 'Indoor Cycling',notes TEXT NOT NULL DEFAULT '',stop_reason TEXT);
    CREATE TABLE samples(id INTEGER PRIMARY KEY AUTOINCREMENT,workout_id INTEGER NOT NULL,at INTEGER NOT NULL,power REAL,cadence REAL,speed REAL,heart_rate REAL,temperature REAL,humidity REAL,fan_level TEXT);
    INSERT INTO workouts(started_at,ended_at,title)VALUES(123,125,'Alt');`);
    db.close();
    const w = new WorkoutStore(path, {clock: () => now});
    assert.equal(w.get(1).title, 'Alt');
    assert.equal(w.analysis(1).stats.ftp, null);
    assert.deepEqual({...w.athlete()}, {ftp: 200, weightKg: 75, hrMax: null});
    assert.equal(w.setAthlete({ftp: 280, weightKg: 82.5}).ok, true);
    assert.equal(w.setAthlete({ftp: 0, weightKg: 82}).ok, false);
    const started = w.start('Test');
    assert.equal(started.ok, true);
    const id = started.workout.id;
    w.sample(snap(100));
    now += 5200;
    w.sample(snap(120));
    now += 5300;
    assert.equal(w.lap().lap, 2);
    assert.equal(w.lap().ok, false);
    now += 5100;
    w.sample(snap(240));
    now += 5200;
    w.sample(snap(240));
    const analysis = w.analysis(id);
    assert.equal(analysis.laps.length, 2);
    assert.equal(analysis.stats.ftp, 280);
    assert.equal(w.stop().ok, true);
    w.setAthlete({ftp: 330, weightKg: 90});
    assert.equal(w.analysis(id).stats.ftp, 280);
    assert.equal(w.lap().ok, false);
    w.close();
    const reopened = new WorkoutStore(path, {clock: () => now + 100000});
    assert.equal(reopened.get(1).title, 'Alt');
    assert.equal(reopened.analysis(id).laps.length, 2);
    reopened.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
