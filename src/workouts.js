// @ts-check
import {analyzeSamples, orderedSamples} from './analytics.js';
import {openWorkoutDatabase} from './workouts/db.js';
import {log as rootLog} from './log.js';
import {VERSION} from './version.js';
import {SUMMARY_SQL, emptyLiveStats, addPoint, formatSummary} from './workouts/stats.js';

const log = rootLog.child('aufzeichnung');
const isId = id => Number.isInteger(id) && id > 0;
const FAN_LEVELS = new Map([
  ['Stufe I', 'Stufe I'],
  ['Stufe II', 'Stufe II'],
  ['Stufe III', 'Stufe III'],
  ['manual_1', 'Stufe I'],
  ['manual_2', 'Stufe II'],
  ['manual_3', 'Stufe III'],
]);
/**
 * Was die Aufzeichnung aus einer Momentaufnahme liest (Store-Snapshot oder Test-Ersatz).
 * @typedef {{measurements?: Record<string, {status: string, value: number | null}>,
 *   control?: {mode?: string, lastCommand?: string | null, simulatedLevel?: string | null,
 *     recordLevel?: string | null, sentLevel?: string | null, simLevel?: string | null,
 *     shadowLevel?: string | null, demand?: number | null} | null}} SampleSnapshot
 */
/**
 * Welcher Algorithmus beim Start regelte.
 * @param {any} snapshot
 */
function algorithmOf(snapshot) {
  const c = snapshot?.control;
  if (!c) return null;
  if (c.mode === 'Manuell') return 'manuell';
  // Simulation sendet nichts – Komfort-Rückmeldungen dort beziehen sich nicht auf echten Wind.
  if (c.mode === 'Simulation') return 'simulation';
  return c.algorithm ?? 'klassisch';
}
/**
 * Einstellungs-Schnappschuss beim Start: Lüfterregel, Modus, Kalibrierung der Temperatur.
 * @param {any} snapshot
 */
function settingsSnapshot(snapshot) {
  const c = snapshot?.control ?? null,
    k = snapshot?.climate ?? null;
  return {
    mode: c?.mode ?? null,
    levels: c?.levels ?? null,
    signals: c?.signals ?? null,
    settings: c?.settings ?? null,
    smart: c?.smart ?? null,
    climate: k ? {firmware: k.firmware, calibration: k.calibration, params: k.params} : null,
  };
}

export class WorkoutStore {
  /**
   * @param {string} [file]
   * @param {{clock?: import('./types.js').Clock, mono?: import('./types.js').Clock, inactivityMs?: number,
   *   resumeMs?: number}} [options]
   *   clock: Wanduhr (Startzeit, Anzeige). mono: monotone Uhr; während einer Aufzeichnung laufen die
   *   Zeitstempel ab dem Start mit ihr weiter, damit Uhrzeitsprünge keine Messpunkte verwerfen.
   *   resumeMs: eine beim Neustart offene Einheit wird fortgesetzt, wenn ihr letzter Messpunkt höchstens
   *   so lange zurückliegt (Standard 10 min); sonst wird sie am letzten Messpunkt beendet.
   */
  constructor(
    file = ':memory:',
    {clock = () => Date.now(), mono = clock, inactivityMs = 30 * 60_000, resumeMs = 10 * 60_000} = {},
  ) {
    /** @type {string | null} Algorithmus der laufenden Einheit (zuletzt geschrieben) */
    this.activeAlgorithm = null;
    this.clock = clock;
    this.mono = mono;
    /** @type {{wall: number, mono: number} | null} Zeitbasis der laufenden Aufzeichnung */
    this.anchor = null;
    /** Abweichung der Systemuhr von der Aufzeichnungszeit in ms (0 = keine). */
    this.clockSkewMs = 0;
    /** @type {any[][]} Messpunkte, die wegen eines Schreibfehlers noch nicht in der Datenbank sind */
    this.backlog = [];
    /** Höchstens eine Stunde 1-Hz-Daten puffern. */
    this.backlogLimit = 3600;
    this.droppedSamples = 0;
    /** @type {string | null} */
    this.writeError = null;
    if (!Number.isFinite(inactivityMs) || inactivityMs < 1000)
      throw new Error('Ungültiges Inaktivitätslimit');
    this.inactivityMs = inactivityMs;
    this.db = openWorkoutDatabase(file);
    this.athleteVersion = 0;
    // Nach einem Neustart: die neueste offene Einheit fortsetzen, wenn die Lücke kurz ist. Alle anderen
    // am LETZTEN MESSPUNKT schließen (die Ausfallzeit zählt nicht als Training).
    const now = clock();
    /** @type {{id: number, lastAt: number} | null} */
    let resume = null;
    /** @type {{id: number, gapMs: number} | null} Fortgesetzte Einheit nach einem Neustart */
    this.resumed = null;
    const pending = /** @type {{id: number, started_at: number}[]} */ (
      this.db
        .prepare('SELECT id,started_at FROM workouts WHERE ended_at IS NULL ORDER BY started_at DESC,id DESC')
        .all()
    );
    for (const [index, ride] of pending.entries()) {
      const last = /** @type {{at: number | null} | undefined} */ (
        this.db.prepare('SELECT MAX(at) AS at FROM samples WHERE workout_id=?').get(ride.id)
      )?.at;
      const lastAt = Math.max(ride.started_at, last ?? ride.started_at);
      if (index === 0 && now >= lastAt && now - lastAt <= resumeMs) {
        resume = {id: ride.id, lastAt};
        continue;
      }
      const ended = Math.min(now, lastAt);
      this.db
        .prepare("UPDATE workouts SET ended_at=?,stop_reason='Backend neu gestartet' WHERE id=?")
        .run(ended, ride.id);
      this.db
        .prepare('UPDATE laps SET ended_at=MAX(started_at,?) WHERE workout_id=? AND ended_at IS NULL')
        .run(ended, ride.id);
    }
    /** @type {number | null} */
    this.activeId = null;
    /** @type {number | null} */
    this.lastSampleAt = null;
    /** @type {number | null} */
    this.lastActivityAt = null;
    /** @type {import('./workouts/stats.js').LiveStats | null} */
    this.liveStats = null;
    this.summaryCache = new Map();
    this.analysisCache = new Map();
    this.stmtSaveSummary = this.db.prepare(
      'INSERT OR REPLACE INTO workout_summaries(workout_id,summary) VALUES(?,?)',
    );
    this.stmtInsertSample = this.db
      .prepare(`INSERT INTO samples(workout_id,at,power,cadence,speed,heart_rate,temperature,humidity,fan_level,
      fan_sent,fan_simulated,fan_shadow,temp_raw,demand) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    this.stmtEvent = this.db.prepare('INSERT INTO workout_events(workout_id,at,kind,detail) VALUES(?,?,?,?)');
    this.stmtPoints = this.db
      .prepare(`SELECT at,power,cadence,speed,heart_rate AS heartRate,temperature,humidity,fan_level AS fanLevel
      FROM samples WHERE workout_id=? ORDER BY at,id LIMIT ?`);
    this.stmtHeader = this.db.prepare('SELECT * FROM workouts WHERE id=?');
    // One window query for every selected ride, instead of a query per list row.
    this.stmtSummaries = this.db.prepare(SUMMARY_SQL);
    if (resume) this.resume(resume.id, resume.lastAt, now);
  }
  /**
   * Setzt eine beim Neustart offene Einheit fort: Kennzahlen aus den gespeicherten Punkten neu
   * aufbauen, letzte Aktivität bestimmen, neue Zeitbasis ab jetzt. Die offene Runde läuft weiter.
   * @param {number} id
   * @param {number} lastAt letzter gespeicherter Messpunkt
   * @param {number} now
   */
  resume(id, lastAt, now) {
    const stats = emptyLiveStats();
    const ride = /** @type {import('./types.js').WorkoutRow} */ (this.stmtHeader.get(id));
    let lastActivityAt = ride.started_at;
    for (const p of this.pointIterator(id)) {
      addPoint(stats, {at: p.at, power: p.power, heartRate: p.heartRate, cadence: p.cadence});
      if ((p.power ?? 0) > 0) lastActivityAt = p.at;
    }
    this.activeId = id;
    this.activeAlgorithm = ride.algorithm ?? null;
    this.liveStats = stats;
    this.lastSampleAt = stats.samples ? lastAt : null;
    this.lastActivityAt = lastActivityAt;
    this.anchor = {wall: now, mono: this.mono()};
    this.clockSkewMs = 0;
    this.resumed = {id, gapMs: now - lastAt};
  }
  /**
   * Zeit für Messpunkte: während einer Aufzeichnung Startzeit + vergangene monotone Zeit, sonst die
   * Wanduhr. Springt die Systemuhr, wird das einmal gemeldet und die Aufzeichnung läuft gleichmäßig weiter.
   */
  recordingNow() {
    if (!this.anchor) return this.clock();
    const at = this.anchor.wall + (this.mono() - this.anchor.mono);
    const skew = this.clock() - at;
    if (Math.abs(skew) > 5000 && Math.abs(skew - this.clockSkewMs) > 5000) {
      log.warn('Systemuhr weicht von der Aufzeichnungszeit ab – Aufzeichnung läuft gleichmäßig weiter', {
        abweichungSekunden: Math.round(skew / 1000),
      });
      this.clockSkewMs = skew;
    }
    return at;
  }
  /** @returns {import('./types.js').Athlete} */
  athlete() {
    return /** @type {import('./types.js').Athlete} */ (
      this.db.prepare('SELECT ftp,weight_kg AS weightKg,hr_max AS hrMax FROM athlete WHERE id=1').get()
    );
  }
  /** @param {{ftp?: any, weightKg?: any, hrMax?: any}} [input] Unvalidierte Eingabe aus der API */
  setAthlete({ftp, weightKg, hrMax} = {}) {
    if (
      !Number.isInteger(ftp) ||
      ftp < 70 ||
      ftp > 600 ||
      typeof weightKg !== 'number' ||
      !Number.isFinite(weightKg) ||
      weightKg < 30 ||
      weightKg > 250
    )
      return {ok: false, error: 'FTP muss 70–600 W und Gewicht 30–250 kg betragen'};
    if (hrMax !== undefined && hrMax !== null && (!Number.isInteger(hrMax) || hrMax < 120 || hrMax > 230))
      return {ok: false, error: 'Maximale Herzfrequenz muss 120–230 bpm betragen'};
    // FTP changes during a workout only affect the next recording; each ride has a snapshot.
    const current = this.athlete();
    this.db
      .prepare('UPDATE athlete SET ftp=?,weight_kg=?,hr_max=? WHERE id=1')
      .run(ftp, weightKg, hrMax === undefined ? current.hrMax : hrMax);
    if (hrMax !== undefined && hrMax !== current.hrMax) {
      this.analysisCache.clear();
      this.athleteVersion++;
    }
    return {ok: true, athlete: this.athlete()};
  }
  /**
   * @param {unknown} [title] Unvalidierte Eingabe aus der API
   * @param {SampleSnapshot | null} [snapshot]
   */
  start(title = 'Indoor Cycling', snapshot = null) {
    if (this.activeId !== null) return {ok: false, error: 'Training läuft bereits'};
    if (typeof title !== 'string' || title.length > 80 || title.trim().length === 0)
      return {ok: false, error: 'Ungültiger Trainingstitel'};
    const now = this.clock(),
      user = this.athlete();
    this.anchor = {wall: now, mono: this.mono()};
    this.clockSkewMs = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = this.db
        .prepare(
          'INSERT INTO workouts(started_at,title,ftp_at_start,weight_at_start,hr_max_at_start,sample_interval_ms,algorithm,app_version,settings_snapshot) VALUES(?,?,?,?,?,1000,?,?,?)',
        )
        .run(
          now,
          title.trim(),
          user.ftp,
          user.weightKg,
          user.hrMax ?? null,
          algorithmOf(snapshot),
          VERSION,
          JSON.stringify(settingsSnapshot(snapshot)),
        );
      this.activeId = Number(r.lastInsertRowid);
      this.activeAlgorithm = algorithmOf(snapshot);
      this.lastSampleAt = null;
      this.lastActivityAt = now;
      this.liveStats = emptyLiveStats();
      this.db
        .prepare('INSERT INTO laps(workout_id,number,label,started_at) VALUES(?,?,?,?)')
        .run(this.activeId, 1, 'Runde 1', now);
      this.sample(snapshot, {force: true, at: now, checkInactivity: false});
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      this.activeId = null;
      this.liveStats = null;
      this.anchor = null;
      throw e;
    }
    return {ok: true, workout: this.get(this.activeId)};
  }
  /**
   * @param {SampleSnapshot | null} [snapshot]
   * @param {{reason?: string, at?: number}} [options]
   */
  stop(snapshot = null, {reason = 'Manuell beendet', at = this.recordingNow()} = {}) {
    if (this.activeId === null) return {ok: false, error: 'Kein aktives Training'};
    // Gepufferte Punkte zuerst schreiben; geht das nicht, bleibt die Einheit offen (Fehler an den Aufrufer).
    if (!this.flushBacklog()) throw new Error(this.writeError ?? 'Datenbank-Schreibfehler');
    const id = this.activeId,
      now = Math.max(at, this.lastSampleAt ?? at);
    const saved = {
      lastSampleAt: this.lastSampleAt,
      lastActivityAt: this.lastActivityAt,
      liveStats: structuredClone(this.liveStats),
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.sample(snapshot, {force: true, at: now, checkInactivity: false});
      this.db.prepare('UPDATE workouts SET ended_at=?,stop_reason=? WHERE id=?').run(now, reason, id);
      this.db.prepare('UPDATE laps SET ended_at=? WHERE workout_id=? AND ended_at IS NULL').run(now, id);
      this.stmtSaveSummary.run(id, JSON.stringify(this.formatSummary(this.liveStats ?? undefined)));
      this.db.exec('COMMIT');
      this.activeId = null;
      this.liveStats = null;
      this.anchor = null;
    } catch (e) {
      this.db.exec('ROLLBACK');
      Object.assign(this, saved);
      throw e;
    }
    return {ok: true, workout: this.get(id)};
  }
  /** @param {SampleSnapshot | null} [snapshot] */
  lap(snapshot = null) {
    if (this.activeId === null) return {ok: false, error: 'Kein aktives Training'};
    const id = this.activeId,
      now = this.recordingNow();
    const last = /** @type {{number: number, started_at: number} | undefined} */ (
      this.db
        .prepare('SELECT number,started_at FROM laps WHERE workout_id=? ORDER BY number DESC LIMIT 1')
        .get(id)
    );
    if (!last || now - last.started_at < 1000)
      return {ok: false, error: 'Mindestens 1 Sekunde zwischen Runden'};
    if (last.number >= 200) return {ok: false, error: 'Maximal 200 Runden'};
    const saved = {
      lastSampleAt: this.lastSampleAt,
      lastActivityAt: this.lastActivityAt,
      liveStats: structuredClone(this.liveStats),
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.sample(snapshot, {force: true, at: now, checkInactivity: false});
      this.db.prepare('UPDATE laps SET ended_at=? WHERE workout_id=? AND ended_at IS NULL').run(now, id);
      this.db
        .prepare('INSERT INTO laps(workout_id,number,label,started_at) VALUES(?,?,?,?)')
        .run(id, last.number + 1, `Runde ${last.number + 1}`, now);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      Object.assign(this, saved);
      throw e;
    }
    return {ok: true, lap: last.number + 1};
  }
  setNotes(id, notes) {
    if (!isId(id) || typeof notes !== 'string' || notes.length > 2000)
      return {ok: false, error: 'Ungültige Notiz oder Trainings-ID'};
    const r = this.db.prepare('UPDATE workouts SET notes=? WHERE id=?').run(notes, id);
    return r.changes ? {ok: true, workout: this.get(id)} : {ok: false, error: 'Training nicht gefunden'};
  }
  /**
   * @param {SampleSnapshot | null} snapshot
   * @param {{force?: boolean, at?: number, checkInactivity?: boolean}} [options]
   */
  sample(snapshot, {force = false, at = this.recordingNow(), checkInactivity = true} = {}) {
    if (this.activeId === null || !this.liveStats) return;
    const lastActivityAt = this.lastActivityAt ?? at; // während einer Aufzeichnung immer gesetzt
    if (checkInactivity && at - lastActivityAt >= this.inactivityMs) {
      return this.stop(null, {
        reason: `Automatisch beendet: ${this.inactivityMs / 60000} Minuten ohne Leistung`,
        at: lastActivityAt + this.inactivityMs,
      });
    }
    if (
      !snapshot ||
      (this.lastSampleAt !== null && (at <= this.lastSampleAt || (!force && at - this.lastSampleAt < 900)))
    )
      return;
    // Der Algorithmus kann erst nach dem Start dazukommen (Training starten, dann Automatik): nachtragen,
    // sobald die Automatik regelt. „manuell“ überschreibt nie einen Algorithmus.
    const alg = algorithmOf(snapshot);
    if (alg && alg !== 'manuell' && alg !== this.activeAlgorithm) {
      this.db.prepare('UPDATE workouts SET algorithm=? WHERE id=?').run(alg, this.activeId);
      this.activeAlgorithm = alg;
    }
    const m = snapshot.measurements ?? {},
      c = snapshot.control ?? {};
    const get = k => (m[k]?.status === 'valid' && Number.isFinite(m[k].value) ? m[k].value : null);
    const point = {at, power: get('power'), heartRate: get('heartRate'), cadence: get('cadence')};
    // Gespeichert wird die gesendete (oder simulierte) Stufe als Beschriftung, z. B. „Stufe II“.
    // Ältere Momentaufnahmen ohne recordLevel: Zuordnung wie in 2.0.
    const fan =
      c.recordLevel !== undefined
        ? (c.recordLevel ?? null)
        : (FAN_LEVELS.get((c.mode === 'Simulation' ? c.simulatedLevel : c.lastCommand) ?? '') ?? null);
    const row = [
      this.activeId,
      at,
      point.power,
      point.cadence,
      get('speed'),
      point.heartRate,
      get('temperature'),
      get('humidity'),
      fan,
      // 3.2: getrennt, was wirklich gesendet wurde, was die Simulation wollte und was Smart Auto im
      // Schattenbetrieb gewählt hätte; dazu der Rohwert der Temperatur und der Kühlbedarf (0–100 %).
      c.sentLevel ?? null,
      c.simLevel ?? null,
      c.shadowLevel ?? null,
      get('temperatureRaw'),
      typeof c.demand === 'number' ? c.demand : null,
    ];
    // Start, Runde und Stopp schreiben in einer Transaktion: dort bleibt ein Fehler ein Fehler (Rollback).
    // Im 1-Hz-Takt wird bei einem Schreibfehler gepuffert und später nachgeschrieben.
    if (force) this.stmtInsertSample.run(...row);
    else this.writeBuffered(row);
    this.lastSampleAt = at;
    if ((point.power ?? 0) > 0) this.lastActivityAt = at;
    addPoint(this.liveStats, point);
  }
  /**
   * Schreibt einen Messpunkt; vorher noch gepufferte Punkte in ihrer Reihenfolge. Scheitert das
   * Schreiben, bleibt der Punkt im Puffer und writeError beschreibt den Fehler.
   * @param {any[]} row
   */
  writeBuffered(row) {
    this.backlog.push(row);
    if (this.backlog.length > this.backlogLimit) {
      this.backlog.shift();
      this.droppedSamples++;
    }
    this.flushBacklog();
  }
  /** @returns {boolean} true, wenn der Puffer leer ist */
  flushBacklog() {
    try {
      while (this.backlog.length) {
        this.stmtInsertSample.run(...this.backlog[0]);
        this.backlog.shift();
      }
      if (this.writeError) {
        log.warn('Datenbank schreibt wieder', {verloren: this.droppedSamples});
        this.writeError = null;
      }
      return true;
    } catch (e) {
      const lost = this.droppedSamples ? `; ${this.droppedSamples} Messpunkte verloren` : '';
      const message = `Datenbank-Schreibfehler: ${String(e?.message ?? e).slice(0, 120)}${lost}`;
      if (message !== this.writeError) log.error(message, {gepuffert: this.backlog.length});
      this.writeError = message;
      return false;
    }
  }
  /**
   * Konsistente Kopie der Datenbank (VACUUM INTO), auch während des Betriebs.
   * @param {string} file Ziel; darf noch nicht existieren
   */
  backupTo(file) {
    this.db.prepare('VACUUM INTO ?').run(file);
  }
  /** Zustand der Datenbank für /health. */
  health() {
    try {
      this.db.prepare('SELECT 1').get();
    } catch (e) {
      return {ok: false, error: `Datenbank nicht erreichbar: ${e.message}`};
    }
    return this.writeError ? {ok: false, error: this.writeError} : {ok: true, error: null};
  }
  /** @param {Record<string, any>} [row] */
  formatSummary(row) {
    return formatSummary(row);
  }
  summary(id) {
    if (id === this.activeId && this.liveStats) return this.formatSummary(this.liveStats);
    if (this.summaryCache.has(id)) return this.summaryCache.get(id);
    const saved = /** @type {{summary: string} | undefined} */ (
      this.db.prepare('SELECT summary FROM workout_summaries WHERE workout_id=?').get(id)
    );
    const summary = saved
      ? JSON.parse(saved.summary)
      : this.formatSummary(this.stmtSummaries.get(JSON.stringify([id])));
    const ride = /** @type {import('./types.js').WorkoutRow | undefined} */ (this.stmtHeader.get(id));
    if (!saved && ride && ride.ended_at !== null) this.stmtSaveSummary.run(id, JSON.stringify(summary));
    this.cacheSummary(id, summary);
    return summary;
  }
  cacheSummary(id, summary) {
    if (this.summaryCache.size >= 200) this.summaryCache.delete(this.summaryCache.keys().next().value);
    this.summaryCache.set(id, summary);
  }
  /** @param {number} id */
  get(id) {
    if (!isId(id)) return null;
    const row = /** @type {import('./types.js').WorkoutRow | undefined} */ (this.stmtHeader.get(id));
    return row ? {...row, stats: this.summary(id), laps: this.laps(id)} : null;
  }
  current() {
    return this.activeId === null ? null : this.get(this.activeId);
  }
  /** @param {number} [limit] neueste zuerst, 1–200 */
  list(limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('Limit muss 1–200 sein');
    return this.decorate(
      /** @type {import('./types.js').WorkoutRow[]} */ (
        this.db.prepare('SELECT * FROM workouts ORDER BY started_at DESC,id DESC LIMIT ?').all(limit)
      ),
    );
  }
  /**
   * Alle Einheiten ab einem Zeitpunkt (für Auswertungen über einen Zeitraum, ohne Obergrenze).
   * @param {number} from
   */
  listSince(from) {
    return this.decorate(
      /** @type {import('./types.js').WorkoutRow[]} */ (
        this.db
          .prepare('SELECT * FROM workouts WHERE started_at>=? ORDER BY started_at DESC,id DESC')
          .all(from)
      ),
    );
  }
  /**
   * Ergänzt Zeilen um Kennzahlen (aus Cache, gespeicherter Zusammenfassung oder einmal berechnet) und Runden.
   * @param {import('./types.js').WorkoutRow[]} rows
   */
  decorate(rows) {
    const ids = JSON.stringify(rows.map(row => row.id));
    const uncached = rows
      .filter(row => row.id !== this.activeId && !this.summaryCache.has(row.id))
      .map(row => row.id);
    if (uncached.length)
      for (const row of /** @type {{workout_id: number, summary: string}[]} */ (
        this.db
          .prepare(
            'SELECT workout_id,summary FROM workout_summaries WHERE workout_id IN (SELECT value FROM json_each(?))',
          )
          .all(JSON.stringify(uncached))
      )) {
        this.cacheSummary(row.workout_id, JSON.parse(row.summary));
      }
    const missing = uncached.filter(id => !this.summaryCache.has(id));
    if (missing.length) {
      const stats = new Map(
        this.stmtSummaries.all(JSON.stringify(missing)).map(row => [row.workout_id, this.formatSummary(row)]),
      );
      for (const id of missing) {
        const summary = stats.get(id) ?? this.formatSummary();
        this.cacheSummary(id, summary);
        this.stmtSaveSummary.run(id, JSON.stringify(summary));
      }
    }
    const laps = new Map();
    for (const lap of this.db
      .prepare(
        'SELECT workout_id,number,label,started_at,ended_at FROM laps WHERE workout_id IN (SELECT value FROM json_each(?)) ORDER BY workout_id,number',
      )
      .all(ids)) {
      const {workout_id, ...item} = lap;
      if (!laps.has(workout_id)) laps.set(workout_id, []);
      laps.get(workout_id).push(item);
    }
    return rows.map(row => ({...row, stats: this.summary(row.id), laps: laps.get(row.id) ?? []}));
  }
  /**
   * @param {number} id
   * @returns {import('./types.js').SamplePoint[] | null}
   */
  points(id, limit = -1) {
    if (!isId(id) || !this.stmtHeader.get(id)) return null;
    if (!Number.isInteger(limit) || limit === 0 || limit < -1)
      throw new RangeError('Ungültiges Messpunktlimit');
    return /** @type {import('./types.js').SamplePoint[]} */ (this.stmtPoints.all(id, limit)); // no silent 20,000-point truncation
  }
  /**
   * @param {number} id
   * @returns {IterableIterator<import('./types.js').SamplePoint>}
   */
  pointIterator(id) {
    const last =
      /** @type {{id: number | null} | undefined} */ (
        this.db.prepare('SELECT MAX(id) AS id FROM samples WHERE workout_id=?').get(id)
      )?.id ?? 0;
    return /** @type {IterableIterator<import('./types.js').SamplePoint>} */ (
      this.db
        .prepare(
          `SELECT at,power,cadence,speed,heart_rate AS heartRate,temperature,humidity,fan_level AS fanLevel
      FROM samples WHERE workout_id=? AND id<=? ORDER BY at,id`,
        )
        .iterate(id, last)
    );
  }
  /**
   * @param {number} id
   * @returns {import('./types.js').LapRow[]}
   */
  laps(id) {
    if (!isId(id)) return [];
    return /** @type {import('./types.js').LapRow[]} */ (
      this.db
        .prepare('SELECT number,label,started_at,ended_at FROM laps WHERE workout_id=? ORDER BY number')
        .all(id)
    );
  }
  /**
   * @param {number} id
   * @param {import('./types.js').SamplePoint[] | null} [preloadedPoints]
   * @param {(import('./types.js').WorkoutRow & {laps?: import('./types.js').LapRow[]}) | null} [preloadedRide]
   */
  analysis(id, preloadedPoints = null, preloadedRide = null) {
    const ride = preloadedRide ?? this.get(id);
    if (!ride) return null;
    if (ride.ended_at !== null && this.analysisCache.has(id)) return this.analysisCache.get(id);
    const points = orderedSamples(preloadedPoints ?? this.points(id)),
      now = id === this.activeId ? this.recordingNow() : this.clock();
    // Max heart rate barely changes over time: older rides without a snapshot use the current value.
    const hrMax = ride.hr_max_at_start ?? this.athlete()?.hrMax ?? null;
    const options = {
      ftp: ride.ftp_at_start,
      weightKg: ride.weight_at_start,
      hrMax,
      ordered: true,
      denseSampling: ride.sample_interval_ms === 1000,
      maxGapSeconds: ride.sample_interval_ms === 1000 ? 3 : 12,
    };
    const stats = analyzeSamples(points, {...options, startAt: ride.started_at, endAt: ride.ended_at ?? now});
    const laps = (ride.laps ?? this.laps(id)).map(lap => ({
      ...lap,
      metrics: analyzeSamples(points, {...options, startAt: lap.started_at, endAt: lap.ended_at ?? now}),
    }));
    const result = {stats, laps};
    if (ride.ended_at !== null) {
      if (this.analysisCache.size >= 16) this.analysisCache.delete(this.analysisCache.keys().next().value);
      this.analysisCache.set(id, result);
    }
    return result;
  }
  /**
   * Ereignis zur laufenden Einheit (Funkbefehl, Moduswechsel, Verbindung, Komfort …). Ohne Aufzeichnung
   * nichts. Fehler beim Schreiben brechen nie die Regel oder die Aufzeichnung ab.
   * @param {string} kind
   * @param {string} detail
   */
  event(kind, detail) {
    if (this.activeId === null) return false;
    try {
      this.stmtEvent.run(
        this.activeId,
        this.recordingNow(),
        String(kind).slice(0, 40),
        String(detail).slice(0, 300),
      );
      return true;
    } catch (e) {
      log.warn('Ereignis nicht gespeichert', {err: e});
      return false;
    }
  }
  /** @param {number} id */
  events(id) {
    if (!isId(id)) return [];
    return /** @type {{at: number, kind: string, detail: string}[]} */ (
      this.db.prepare('SELECT at,kind,detail FROM workout_events WHERE workout_id=? ORDER BY at,id').all(id)
    );
  }
  /**
   * 3.5: Komfort-Rückmeldungen der letzten Einheiten (neueste zuerst) für die lernenden Vorschläge.
   * @param {number} [rides]
   * @returns {{id: number, startedAt: number, algorithm: string | null, events: {at: number, detail: string}[]}[]}
   */
  comfortFeedback(rides = 12) {
    const list = /** @type {{id: number, startedAt: number, algorithm: string | null}[]} */ (
      this.db
        .prepare('SELECT id, started_at AS startedAt, algorithm FROM workouts ORDER BY id DESC LIMIT ?')
        .all(rides)
    );
    const stmt = this.db.prepare(
      "SELECT at, detail FROM workout_events WHERE workout_id=? AND kind='luefter' AND detail LIKE 'Komfort:%' ORDER BY at,id",
    );
    return list.map(w => ({
      id: w.id,
      startedAt: w.startedAt,
      algorithm: w.algorithm,
      events: /** @type {{at: number, detail: string}[]} */ (stmt.all(w.id)),
    }));
  }
  /**
   * Lüfterspur einer Einheit für Auswertung und Wiedergabe (alte Einheiten: nur fan_level).
   * @param {number} id
   */
  fanTrace(id) {
    if (!isId(id)) return [];
    const rows = this.db
      .prepare(
        `SELECT at,power,heart_rate AS heartRate,temperature,humidity,fan_level AS fanLevel,fan_sent AS fanSent,
          fan_simulated AS fanSimulated,fan_shadow AS fanShadow,temp_raw AS tempRaw,demand
          FROM samples WHERE workout_id=? ORDER BY at,id`,
      )
      .all(id);
    return /** @type {import('./replay.js').TracePoint[]} */ (rows);
  }
  /**
   * Gespeicherte Einstellungen einer Einheit (null bei Einheiten vor 3.2).
   * @param {number} id
   */
  settingsOf(id) {
    const r = /** @type {any} */ (this.stmtHeader.get(id));
    if (!r?.settings_snapshot) return null;
    try {
      return {algorithm: r.algorithm, version: r.app_version, ...JSON.parse(r.settings_snapshot)};
    } catch {
      return null;
    }
  }
  delete(id) {
    if (!isId(id)) return {ok: false, code: 400, error: 'Ungültige Trainings-ID'};
    if (id === this.activeId) return {ok: false, code: 409, error: 'Aktives Training zuerst beenden'};
    // Explicit child deletes also support legacy databases without FK declarations.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.stmtHeader.get(id)) {
        this.db.exec('ROLLBACK');
        return {ok: false, code: 404, error: 'Training nicht gefunden'};
      }
      this.db.prepare('DELETE FROM samples WHERE workout_id=?').run(id);
      this.db.prepare('DELETE FROM workout_events WHERE workout_id=?').run(id);
      this.db.prepare('DELETE FROM laps WHERE workout_id=?').run(id);
      this.db.prepare('DELETE FROM workout_summaries WHERE workout_id=?').run(id);
      this.db.prepare('DELETE FROM workouts WHERE id=?').run(id);
      this.db.exec('COMMIT');
      this.summaryCache.delete(id);
      this.analysisCache.delete(id);
      return {ok: true, code: 200};
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  totals(days = 7) {
    if (!Number.isInteger(days) || days < 1 || days > 365) return null;
    const now = this.clock(),
      from = now - days * 86400000;
    return this.db
      .prepare(
        `SELECT COUNT(*) AS workouts,COALESCE(SUM(MAX(0,COALESCE(ended_at,?)-started_at)),0) AS durationMs FROM workouts WHERE started_at>=?`,
      )
      .get(now, from);
  }
  close() {
    this.db.close();
  }
}
