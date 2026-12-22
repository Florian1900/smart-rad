// @ts-check
// Start und Ende des SMART-RAD-Prozesses: Konfiguration, beide ESP32, Lüfterregel, Datenbank, HTTP.
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {TelemetryStore} from './store.js';
import {EsphomeDevice} from './esphome.js';
import {SENSOR_ENTITIES, FAN_ENTITIES, entityIndex, withNames} from './devices.js';
import {FanController} from './control.js';
import {createAppServer} from './http.js';
import {PinAuth} from './auth.js';
import {WorkoutStore} from './workouts.js';
import {VERSION} from './version.js';
import {loadConfig} from './config/index.js';
import {BackupJob} from './backup.js';
import {AddressBook, mdnsLocator} from './discovery.js';
import {log as rootLog} from './log.js';
import {listenWithRetry} from './listen.js';
import {Calibration} from './calibration.js';

const log = rootLog.child('server');
/** Spätestens nach dieser Zeit endet der Prozess beim Herunterfahren, auch wenn etwas hängt. */
const SHUTDOWN_LIMIT_MS = 5000;

/** @param {string} message */
function fail(message) {
  log.error(message);
  process.exitCode = 1;
}
/** @param {string | null} file */
function optionalSecret(file) {
  if (!file) return null;
  try {
    const v = readFileSync(file, 'utf8').trim();
    return v === '' ? null : v;
  } catch {
    return null;
  }
}

function run() {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    return fail(e.message);
  }
  const username = config.esp.user;
  const password = optionalSecret(config.paths.espPassword);

  // Alter, Frische, Wartezeiten und Aufzeichnungszeit laufen über eine monotone Uhr:
  // eine springende Systemuhr (NTP, Neustart ohne Echtzeituhr) macht alte Werte nie wieder „live“.
  const mono = () => performance.now();
  // Vorhandene Geräte und ESPHome-Namen aus der Konfiguration; fehlende Geräte werden ausgeblendet.
  const d = config.devices;
  /** @type {import('./devices.js').Hardware} */
  const hardware = {
    trainer: {present: d.trainer.enabled, name: d.trainer.name},
    heartRate: {present: d.heartRate.enabled, name: d.heartRate.name},
    room: {present: d.room.enabled, name: d.room.name},
    fan: {present: d.fan.enabled, name: d.fan.name},
  };
  const entities = {
    sensor: withNames(SENSOR_ENTITIES, config.sensor.entities),
    fan: withNames(FAN_ENTITIES, config.fan.entities),
  };
  const store = new TelemetryStore({mono, entities, hardware});
  const events = rootLog.child('geraete');
  store.onEvent(e => (e.tone === 'warn' ? events.warn : events.info)(e.text));
  /**
   * @param {'sensor' | 'fan'} device
   * @param {Record<string, {domain: string, name: string}>} map
   */
  const book = new AddressBook(config.paths.discovery ?? join(dirname(config.paths.db), 'discovery.json'));
  const link = (device, map) => {
    const match = entityIndex(map);
    const {url, host} = device === 'sensor' ? config.sensor : config.fan;
    return new EsphomeDevice({
      label: device === 'sensor' ? 'Sensorstation' : 'Funkstation',
      // Feste Adresse aus .env/config.json hat Vorrang; sonst per mDNS suchen (nach jedem Abbruch neu).
      url,
      name: `${host}.local`,
      locate: url ? null : mdnsLocator({host, book}),
      username,
      password,
      watchdogMs: config.esp.watchdogSeconds * 1000,
      stateWatchdogMs: config.esp.stateWatchdogSeconds * 1000,
      onState: (event, at) => {
        const key = match(event);
        if (key) store.ingest(device, key, event, at);
      },
      mono,
      onActivity: (_at, status) => store.touch(device, status),
      onLink: (_connected, status) => store.setLink(device, status),
    });
  };
  let sensor, fan;
  try {
    sensor = link('sensor', entities.sensor);
    fan = hardware.fan.present ? link('fan', entities.fan) : null;
  } catch (e) {
    return fail(e.message);
  }
  store.setLink('sensor', sensor.status());
  if (fan) store.setLink('fan', fan.status());
  else store.setLink('fan', {connected: false, error: 'Kein Lüfter eingerichtet'});

  // Nach einem Neustart ist die Lüfterautomatik immer aus: der Lüfterzustand ist unbekannt.
  /** @type {('power' | 'hr' | 'temp')[]} */
  const signals =
    config.rule.signals ??
    /** @type {const} */ ([
      ['power', 'trainer'],
      ['hr', 'heartRate'],
      ['temp', 'room'],
    ])
      .filter(([, part]) => hardware[part].present)
      .map(([sig]) => sig);
  const controller = fan
    ? new FanController({
        store,
        fan,
        settingsFile: config.paths.control,
        mono,
        levels: config.fan.levels,
        powerButton: config.fan.powerButton,
        signals,
        // 3.3: Smart Auto rechnet relativ zur FTP/HFmax aus dem Athletenprofil.
        athlete: () => workouts?.athlete() ?? null,
        // Ohne Freigabe: Smart Auto ist frei und die Automatik startet beim Losfahren (abschaltbar unter
        // Kühlung). Power drückt sie nur nach den Regeln in control.js.
        smartDefaults: {released: true, algorithm: 'smart', autoArm: true, levelStarts: true},
      })
    : null;
  let auth, workouts;
  try {
    auth = new PinAuth({
      pinHash: readFileSync(config.paths.pinHash, 'utf8').trim(),
      sessionFile: config.paths.sessions,
      trustProxy: config.server.trustProxy,
    });
    workouts = new WorkoutStore(config.paths.db, {mono});
  } catch (e) {
    return fail(`PIN/Trainingsdatenbank nicht bereit: ${e.message}`);
  }
  // 3.2: Funkbefehle, Moduswechsel und Verbindungen gehören zur laufenden Einheit.
  if (controller) controller.onRecord = (action, status) => workouts.event('luefter', `${action}: ${status}`);
  store.onEvent(e => workouts.event('geraet', e.text));
  const backups = new BackupJob({
    workouts,
    dir: config.paths.backups ?? join(dirname(config.paths.db), 'backups'),
    at: config.backup.time,
    keepDays: config.backup.keepDays,
  });
  backups.start();
  if (workouts.resumed)
    log.warn('Aufzeichnung nach Neustart fortgesetzt', {
      workout: workouts.resumed.id,
      lueckeSekunden: Math.round(workouts.resumed.gapMs / 1000),
    });

  const server = createAppServer(store, {
    controller,
    auth,
    workouts,
    cookieSecure: config.server.cookieSecure,
    publicOrigin: config.server.publicOrigin,
    allowedHosts: config.server.allowedHosts,
    bind: config.server.bind,
    sensor,
    calibration: new Calibration({db: workouts.db, store, sensor}),
    // Nur für den Mock (scripts/dev-mock.mjs): nachgebautes Strava auf dieser Maschine – nie eine fremde Adresse
    stravaBase: /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(process.env.STRAVA_BASE_URL ?? '')
      ? /** @type {string} */ (process.env.STRAVA_BASE_URL)
      : null,
  });
  if (config.server.bind === '0.0.0.0')
    log.warn(
      'SMART RAD lauscht auf allen Netzwerkschnittstellen (0.0.0.0) – mit network_mode: host SMART_RAD_BIND auf die LAN-Adresse setzen',
    );
  listenWithRetry(server, config.server.port, config.server.bind, {
    onRetry: (attempt, err) => {
      if (attempt === 1 || attempt % 10 === 0)
        log.warn(`Adresse ${config.server.bind} noch nicht verfügbar – warte auf das Netzwerk`, {
          versuch: attempt,
          code: err.code,
        });
    },
  }).then(
    () => {
      log.info(
        `SMART RAD ${VERSION} auf :${config.server.port} · Sensorstation ${sensor.host} · Funkstation ${fan?.host ?? 'keine'}${password ? '' : ' · ohne ESP-Passwort'}`,
        {bind: config.server.bind},
      );
      sensor.start();
      fan?.start();
    },
    e => {
      log.error('Server kann nicht lauschen', {err: e});
      shutdown('listen', 1);
    },
  );

  let stopping = false;
  /**
   * Sauber herunterfahren. Eine laufende Aufzeichnung bleibt offen und wird beim nächsten Start
   * fortgesetzt (Lücke unter 10 min) – ein Update oder Neustart beendet kein Training mehr.
   * @param {string} why
   * @param {number} [code]
   */
  async function shutdown(why, code = 0) {
    if (stopping) return;
    stopping = true;
    log.info('Fahre herunter', {grund: why, trainingOffen: workouts.activeId !== null});
    setTimeout(() => {
      log.error('Herunterfahren dauert zu lange – Prozess wird beendet');
      process.exit(code || 1);
    }, SHUTDOWN_LIMIT_MS).unref();
    backups.stop();
    // Keine neuen Anfragen, Live-Ströme schließen (server.close beendet auch die 1-Hz-Schleife).
    const closed = new Promise(resolve => server.close(() => resolve(undefined)));
    server.closeIdleConnections?.();
    await Promise.allSettled([controller?.idle(), sensor.stop(), fan?.stop()]);
    server.closeAllConnections?.();
    await closed;
    try {
      workouts.close();
    } catch (e) {
      log.error('Datenbank nicht sauber geschlossen', {err: e});
    }
    log.info('Beendet');
    process.exit(code);
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  // Ein unerwarteter Fehler beendet den Prozess geordnet; Docker startet neu, das Training läuft weiter.
  process.on('uncaughtException', e => {
    log.error('Unerwarteter Fehler', {err: e});
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', reason => {
    log.error('Unbehandelte Promise-Ablehnung', {err: reason instanceof Error ? reason : String(reason)});
  });
}
run();
