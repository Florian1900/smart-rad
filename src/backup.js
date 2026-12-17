// @ts-check
// Nächtliche Sicherung der Trainingsdatenbank: einmal pro Tag ab einer Uhrzeit (Standard 03:30),
// nie während einer Aufzeichnung, als konsistente Kopie (VACUUM INTO). Ältere Sicherungen als
// keepDays werden gelöscht – nur Dateien, die SMART RAD selbst angelegt hat (workouts-JJJJ-MM-TT.sqlite).
// Von den Sicherungen, die update.sh vor jedem Update anlegt (vor-update-JJJJ-MM-TT-HHMMSS.sqlite),
// bleiben die neuesten keepUpdates.
import {mkdirSync, readdirSync, renameSync, rmSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {log as rootLog} from './log.js';

const log = rootLog.child('sicherung');
const NAME = /^workouts-(\d{4}-\d{2}-\d{2})\.sqlite$/;
const UPDATE_NAME = /^vor-update-\d{4}-\d{2}-\d{2}-\d{6}\.sqlite$/;
const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
/** @param {Date} d Lokales Datum als JJJJ-MM-TT */
const day = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export class BackupJob {
  /**
   * @param {object} options
   * @param {{activeId: number | null, backupTo(file: string): void}} options.workouts
   * @param {string} options.dir
   * @param {() => number} [options.clock]
   * @param {number} [options.keepDays]
   * @param {number} [options.keepUpdates] so viele vor-update-Sicherungen bleiben (die neuesten)
   * @param {string} [options.at] lokale Uhrzeit HH:MM
   */
  constructor({workouts, dir, clock = () => Date.now(), keepDays = 14, keepUpdates = 5, at = '03:30'}) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(at);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59)
      throw new Error(`Ungültige Sicherungszeit „${at}“ (HH:MM)`);
    this.workouts = workouts;
    this.dir = dir;
    this.clock = clock;
    this.keepDays = keepDays;
    this.keepUpdates = keepUpdates;
    this.minuteOfDay = Number(m[1]) * 60 + Number(m[2]);
    /** @type {ReturnType<typeof setInterval> | null} */
    this.timer = null;
  }

  /**
   * Führt die Sicherung aus, wenn sie fällig ist.
   * @returns {string | null} Pfad der neuen Sicherung oder null
   */
  check() {
    const now = new Date(this.clock());
    if (now.getHours() * 60 + now.getMinutes() < this.minuteOfDay) return null;
    const target = join(this.dir, `workouts-${day(now)}.sqlite`);
    if (existsSync(target)) return null;
    if (this.workouts.activeId !== null) return null; // nach dem Training nachholen
    mkdirSync(this.dir, {recursive: true});
    const tmp = `${target}.tmp`;
    rmSync(tmp, {force: true});
    try {
      this.workouts.backupTo(tmp);
      renameSync(tmp, target);
    } catch (e) {
      rmSync(tmp, {force: true});
      log.error('Sicherung fehlgeschlagen', {err: e.message});
      return null;
    }
    log.info('Sicherung erstellt', {datei: target});
    this.prune(now);
    return target;
  }

  /** @param {Date} now */
  prune(now) {
    const oldest = new Date(now);
    oldest.setDate(oldest.getDate() - (this.keepDays - 1));
    const limit = day(oldest);
    const names = readdirSync(this.dir);
    // Zeitstempel im Namen: alphabetisch sortiert = zeitlich sortiert, die ältesten stehen vorn.
    const updates = names.filter(n => UPDATE_NAME.test(n)).sort();
    const stale = new Set(updates.slice(0, Math.max(0, updates.length - this.keepUpdates)));
    for (const name of names) {
      const m = NAME.exec(name);
      if ((m && m[1] < limit) || stale.has(name)) {
        rmSync(join(this.dir, name), {force: true});
        log.info('Alte Sicherung gelöscht', {datei: name});
      }
    }
  }

  /** Prüft alle 5 Minuten (und sofort), ob eine Sicherung fällig ist. */
  start() {
    const tick = () => {
      try {
        this.check();
      } catch (e) {
        log.error('Sicherung fehlgeschlagen', {err: e});
      }
    };
    tick();
    this.timer = setInterval(tick, 5 * 60_000);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}
