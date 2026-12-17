// Datenbank: Integritätsprüfung beim Start (eine beschädigte Datei wird nicht angefasst) und
// nächtliche Sicherung mit VACUUM INTO, 14 Tage Aufbewahrung, nie während einer Aufzeichnung.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {WorkoutStore} from '../src/workouts.js';
import {BackupJob} from '../src/backup.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'smart-rad-backup-'));
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const snap = {measurements: {power: {status: 'valid', value: 200}}, control: null};
/** Lokale Zeit (TZ des Prozesses) als Zeitstempel. */
const local = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();

test('beschädigte Datenbank: klarer Fehler beim Start, Datei bleibt unverändert', () => {
  const dir = tmp();
  try {
    const file = join(dir, 'workouts.sqlite');
    writeFileSync(file, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096, 0xab)]));
    const before = sha(file);
    assert.throws(() => new WorkoutStore(file), /Trainingsdatenbank beschädigt/);
    assert.equal(sha(file), before, 'nichts überschrieben');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('nächtliche Sicherung: ab 03:30 einmal pro Tag, lesbare Kopie, 14 Tage aufbewahren', () => {
  const dir = tmp();
  try {
    let now = local(2026, 11, 3, 3, 0);
    const w = new WorkoutStore(join(dir, 'workouts.sqlite'), {clock: () => now});
    w.start('Gesichert', snap);
    w.stop(snap);
    const backups = join(dir, 'backups');
    // Alte Sicherungen: 20 und 13 Tage alt, dazu eine fremde Datei.
    mkdirSync(backups, {recursive: true});
    writeFileSync(join(backups, 'workouts-2026-10-14.sqlite'), 'alt');
    writeFileSync(join(backups, 'workouts-2026-10-21.sqlite'), 'neuer');
    writeFileSync(join(backups, 'notiz.txt'), 'bleibt');
    const job = new BackupJob({workouts: w, dir: backups, clock: () => now, keepDays: 14, at: '03:30'});
    assert.equal(job.check(), null, 'vor 03:30 keine Sicherung');
    now = local(2026, 11, 3, 3, 31);
    const file = job.check();
    assert.equal(file, join(backups, 'workouts-2026-11-03.sqlite'));
    const copy = new DatabaseSync(/** @type {string} */ (file), {readOnly: true});
    assert.equal(copy.prepare('SELECT title FROM workouts').get()?.title, 'Gesichert');
    copy.close();
    assert.equal(job.check(), null, 'nur einmal pro Tag');
    assert.deepEqual(readdirSync(backups).sort(), [
      'notiz.txt',
      'workouts-2026-10-21.sqlite',
      'workouts-2026-11-03.sqlite',
    ]);
    w.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Sicherungen von update.sh: nur die neuesten bleiben, fremde Dateien nie', () => {
  const dir = tmp();
  try {
    const now = local(2026, 11, 5, 4, 0);
    const w = new WorkoutStore(join(dir, 'workouts.sqlite'), {clock: () => now});
    const backups = join(dir, 'backups');
    mkdirSync(backups, {recursive: true});
    const updates = [
      'vor-update-2026-09-30-235959.sqlite',
      'vor-update-2026-10-01-080000.sqlite',
      'vor-update-2026-10-01-200000.sqlite',
      'vor-update-2026-10-15-120000.sqlite',
      'vor-update-2026-11-02-070000.sqlite',
      'vor-update-2026-11-04-213000.sqlite',
    ];
    for (const name of updates) writeFileSync(join(backups, name), 'x');
    // Ähnliche Namen, die nicht von update.sh stammen, bleiben.
    writeFileSync(join(backups, 'vor-update-notiz.sqlite'), 'bleibt');
    writeFileSync(join(backups, 'vor-update-2026-01-01-000000.sqlite.bak'), 'bleibt');
    const job = new BackupJob({workouts: w, dir: backups, clock: () => now, keepUpdates: 3});
    assert.match(String(job.check()), /workouts-2026-11-05\.sqlite$/);
    assert.deepEqual(readdirSync(backups).sort(), [
      'vor-update-2026-01-01-000000.sqlite.bak',
      'vor-update-2026-10-15-120000.sqlite',
      'vor-update-2026-11-02-070000.sqlite',
      'vor-update-2026-11-04-213000.sqlite',
      'vor-update-notiz.sqlite',
      'workouts-2026-11-05.sqlite',
    ]);
    // Standard: die neuesten 5.
    assert.equal(new BackupJob({workouts: w, dir: backups}).keepUpdates, 5);
    w.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Sicherung wartet, solange eine Aufzeichnung läuft, und holt sie danach nach', () => {
  const dir = tmp();
  try {
    let now = local(2026, 11, 4, 3, 40);
    const w = new WorkoutStore(join(dir, 'workouts.sqlite'), {clock: () => now});
    w.start('Nachts', snap);
    const job = new BackupJob({workouts: w, dir: join(dir, 'b'), clock: () => now});
    assert.equal(job.check(), null);
    assert.equal(existsSync(join(dir, 'b')), false);
    now += 60_000;
    w.stop(snap);
    assert.match(String(job.check()), /workouts-2026-11-04\.sqlite$/);
    // Eine schon vorhandene Sicherung von heute zählt (z. B. nach einem Neustart am Morgen).
    const again = new BackupJob({workouts: w, dir: join(dir, 'b'), clock: () => now});
    assert.equal(again.check(), null);
    w.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
