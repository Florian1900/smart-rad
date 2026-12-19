// @ts-check
// Trainingsdatenbank öffnen: Pragmas, Tabellen und Migrationen. Alle Schritte sind idempotent,
// eine bestehende Datenbank (auch aus 1.x) wird nur ergänzt, nie verändert oder geleert.
import {DatabaseSync} from 'node:sqlite';

/**
 * @param {string} file Pfad oder ':memory:'
 * @returns {DatabaseSync}
 */
export function openWorkoutDatabase(file) {
  const db = new DatabaseSync(file);
  checkIntegrity(db, file);
  // synchronous=NORMAL ist im WAL-Modus sicher (kein Datenverlust bei Prozessabsturz, höchstens die
  // letzten Transaktionen bei Stromausfall) und spart je 1-Hz-Messpunkt ein fsync. Gilt je Verbindung,
  // daher bei jedem Öffnen.
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS workouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at INTEGER NOT NULL, ended_at INTEGER,
      title TEXT NOT NULL DEFAULT 'Indoor Cycling', notes TEXT NOT NULL DEFAULT '', stop_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workout_id INTEGER NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, power REAL, cadence REAL, speed REAL, heart_rate REAL,
      temperature REAL, humidity REAL, fan_level TEXT
    );
    CREATE INDEX IF NOT EXISTS samples_by_workout ON samples(workout_id,at);
    CREATE TABLE IF NOT EXISTS athlete (
      id INTEGER PRIMARY KEY CHECK(id=1), ftp INTEGER NOT NULL, weight_kg REAL NOT NULL
    );
    INSERT OR IGNORE INTO athlete(id,ftp,weight_kg) VALUES(1,200,75);
    CREATE TABLE IF NOT EXISTS laps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workout_id INTEGER NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
      number INTEGER NOT NULL, label TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER,
      UNIQUE(workout_id,number)
    );
    CREATE INDEX IF NOT EXISTS laps_by_workout ON laps(workout_id,number);
    CREATE TABLE IF NOT EXISTS workout_summaries (
      workout_id INTEGER PRIMARY KEY REFERENCES workouts(id) ON DELETE CASCADE,
      summary TEXT NOT NULL
    );
  `);
  const columns = db
    .prepare('PRAGMA table_info(workouts)')
    .all()
    .map(x => x.name);
  if (!columns.includes('ftp_at_start')) db.exec('ALTER TABLE workouts ADD COLUMN ftp_at_start INTEGER');
  if (!columns.includes('weight_at_start')) db.exec('ALTER TABLE workouts ADD COLUMN weight_at_start REAL');
  if (!columns.includes('sample_interval_ms'))
    db.exec('ALTER TABLE workouts ADD COLUMN sample_interval_ms INTEGER');
  if (!columns.includes('hr_max_at_start'))
    db.exec('ALTER TABLE workouts ADD COLUMN hr_max_at_start INTEGER');
  const athleteColumns = db
    .prepare('PRAGMA table_info(athlete)')
    .all()
    .map(x => x.name);
  if (!athleteColumns.includes('hr_max')) db.exec('ALTER TABLE athlete ADD COLUMN hr_max INTEGER');
  // 4.2: zuletzt mit „Nicht jetzt“ abgelehnter FTP-Vorschlag (W).
  if (!athleteColumns.includes('ftp_dismissed'))
    db.exec('ALTER TABLE athlete ADD COLUMN ftp_dismissed INTEGER');
  // 3.2: Algorithmus, Version und Einstellungen je Einheit; gesendete, simulierte und Schatten-Stufe je
  // Messpunkt getrennt; Ereignisse (Funkbefehle, Moduswechsel, Verbindungen). Nur neue Spalten/Tabellen.
  for (const [col, type] of [
    ['algorithm', 'TEXT'],
    ['app_version', 'TEXT'],
    ['settings_snapshot', 'TEXT'],
  ])
    if (!columns.includes(col)) db.exec(`ALTER TABLE workouts ADD COLUMN ${col} ${type}`);
  const sampleColumns = db
    .prepare('PRAGMA table_info(samples)')
    .all()
    .map(x => x.name);
  for (const [col, type] of [
    ['fan_sent', 'TEXT'],
    ['fan_simulated', 'TEXT'],
    ['fan_shadow', 'TEXT'],
    ['temp_raw', 'REAL'],
    ['demand', 'REAL'],
  ])
    if (!sampleColumns.includes(col)) db.exec(`ALTER TABLE samples ADD COLUMN ${col} ${type}`);
  db.exec(`CREATE TABLE IF NOT EXISTS workout_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workout_id INTEGER NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS workout_events_by_workout ON workout_events(workout_id,at);`);
  // 3.1: Kalibrierung der Eigenwärme (eigene Tabellen, ältere Versionen ignorieren sie).
  db.exec(`CREATE TABLE IF NOT EXISTS calibration_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at INTEGER NOT NULL, ended_at INTEGER,
      status TEXT NOT NULL DEFAULT 'running', note TEXT NOT NULL DEFAULT '',
      fit TEXT, applied_at INTEGER, previous TEXT
    );
    CREATE TABLE IF NOT EXISTS calibration_points (
      session_id INTEGER NOT NULL REFERENCES calibration_sessions(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, raw REAL, corrected REAL, self_heat REAL, uptime REAL
    );
    CREATE INDEX IF NOT EXISTS calibration_points_by_session ON calibration_points(session_id,at);
    CREATE TABLE IF NOT EXISTS calibration_refs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES calibration_sessions(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, value REAL NOT NULL
    );
  `);
  // 4.2: Schnitt des 20-min-Tests (W) je Einheit; Verlauf von FTP, Gewicht und HFmax mit Quelle
  // (manuell, Schätzung, Test). Ältere Versionen ignorieren Spalte und Tabelle.
  if (!columns.includes('ftp_test')) db.exec('ALTER TABLE workouts ADD COLUMN ftp_test REAL');
  db.exec(`CREATE TABLE IF NOT EXISTS athlete_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL, ftp INTEGER NOT NULL, weight_kg REAL NOT NULL, hr_max INTEGER,
      source TEXT NOT NULL DEFAULT 'manuell'
    );
    CREATE INDEX IF NOT EXISTS athlete_history_by_at ON athlete_history(at);`);
  // 4.0: Übersichtswerte je beendeter Einheit (Analyse-Zusammenfassung und Bestwerte), damit die
  // Trainingsübersicht nicht bei jedem Abruf alle Fahrten neu rechnet. key hält fest, womit gerechnet wurde
  // (Rechenstand, FTP, Gewicht, HFmax, Messabstand); passt er nicht mehr, wird neu gerechnet. Fehlende Zeilen
  // (bestehende Datenbanken) rechnet die Übersicht schrittweise nach. Ältere Versionen ignorieren die Tabelle.
  db.exec(`CREATE TABLE IF NOT EXISTS workout_insights (
      workout_id INTEGER PRIMARY KEY REFERENCES workouts(id) ON DELETE CASCADE,
      key TEXT NOT NULL, data TEXT NOT NULL
    );`);
  // 4.3: Heizung (Shelly-Steckdose) – Einrichtung als eine Zeile (JSON, mit dem optionalen Passwort der
  // Steckdose; nie in einer Antwort oder im Export) und jedes Vorheizen (Lernen der Aufheizrate, Verlauf).
  db.exec(`CREATE TABLE IF NOT EXISTS heater_config (
      id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS heater_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL, ready_at INTEGER, started_at INTEGER, target_c REAL NOT NULL,
      start_c REAL, reached_at INTEGER, reach_c REAL, ended_at INTEGER, end_c REAL,
      wh REAL NOT NULL DEFAULT 0, workout_id INTEGER, outcome TEXT, tone TEXT
    );`);
  // 4.4: Verbindungen zu Diensten (Strava: Client-ID, Secret und Tokens als JSON – nie in einer Antwort oder im
  // Export) und der Upload-Stand je Fahrt und Dienst.
  db.exec(`CREATE TABLE IF NOT EXISTS integrations (
      service TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS uploads (
      workout_id INTEGER NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
      service TEXT NOT NULL, status TEXT NOT NULL, upload_id TEXT, activity_id TEXT, error TEXT, at INTEGER NOT NULL,
      PRIMARY KEY (workout_id, service)
    );`);
  return db;
}

/**
 * Prüft die Datei, BEVOR irgendetwas geschrieben wird (quick_check: Seiten- und Indexstruktur).
 * Eine beschädigte Datenbank bleibt unverändert; der Start bricht mit einer klaren Anleitung ab.
 * @param {DatabaseSync} db
 * @param {string} file
 */
function checkIntegrity(db, file) {
  let result;
  try {
    db.exec('PRAGMA busy_timeout=3000');
    result = /** @type {{quick_check: string}[]} */ (db.prepare('PRAGMA quick_check').all())
      .map(r => r.quick_check)
      .join('; ');
  } catch (e) {
    result = String(e?.message ?? e);
  }
  if (result === 'ok') return;
  db.close();
  throw new Error(
    `Trainingsdatenbank beschädigt (${file}): ${result.slice(0, 200)}. ` +
      'Die Datei wurde nicht verändert. Wiederherstellen aus data/backups/ – siehe docs/BETRIEB.md.',
  );
}
