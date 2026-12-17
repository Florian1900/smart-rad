// Gemeinsamer Aufbau für Ende-zu-Ende-Tests: echter server.js-Prozess gegen zwei simulierte ESP32.
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {FakeEsphome} from '../../scripts/fake-esphome.mjs';
import {hashPin} from '../../src/auth.js';
import {FAN_BUTTONS} from '../../src/devices.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
export const PIN = '246813';

export const freePort = () =>
  new Promise(r => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = /** @type {import('node:net').AddressInfo} */ (s.address()).port;
      s.close(() => r(p));
    });
  });

/**
 * Wartet, bis fn einen wahren Wert liefert (Fehler zählen als „noch nicht“).
 * @template T
 * @param {() => Promise<T>} fn
 * @param {number} [ms]
 * @param {string} [what]
 * @returns {Promise<T>}
 */
export async function until(fn, ms = 10000, what = 'Bedingung') {
  const t0 = Date.now();
  let last;
  for (;;) {
    last = await fn().catch(e => e);
    if (last && !(last instanceof Error)) return last;
    if (Date.now() - t0 > ms) throw new Error(`Zeitüberschreitung (${ms} ms): ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

/**
 * Startet zwei Fake-ESPs und den echten Server. ride() lässt den KICKR, Puls und Raum laufen.
 * @param {{sensorPassword?: string, env?: Record<string, string>, config?: object, fanButtons?: string[],
 *   sensorTexts?: string[], firmware3?: boolean}} [options] firmware3: Sensorstation mit Eigenwärme-Korrektur
 */
export async function startRig({
  sensorPassword = 'esp',
  env: extraEnv = {},
  config = null,
  sensorTexts = ['Puls Adresse', 'Trainer Adresse'],
  fanButtons = Object.values(FAN_BUTTONS),
  firmware3 = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'srad-rig-'));
  const sensor = new FakeEsphome({
    auth: 'digest',
    password: sensorPassword,
    pingMs: 200,
    texts: sensorTexts,
    numbers: firmware3
      ? {
          'Eigenwärme Endwert': 4.3,
          'Eigenwärme Zeitkonstante': 60,
          'Temperatur Offset': 0,
          'Luftstrom-Faktor': 1,
          Referenztemperatur: 0,
        }
      : {},
    switches: firmware3
      ? {'Eigenwärme-Korrektur': true, 'Luftstrom-Korrektur': false, 'Kalibrierung bestätigt': false}
      : {},
  });
  const fan = new FakeEsphome({
    auth: 'digest',
    password: 'esp',
    pingMs: 200,
    buttons: fanButtons,
  });
  const [sensorUrl, fanUrl, port] = [await sensor.listen(), await fan.listen(), await freePort()];
  writeFileSync(join(dir, 'pin_hash'), hashPin(PIN));
  writeFileSync(join(dir, 'esp_password'), 'esp\n');
  if (config) writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  const base = `http://127.0.0.1:${port}`;
  /** @type {{kickr: boolean, pulse: boolean, power: number, hr: number, packets: number, uptime: number, nearby: string | null}} */
  const sim = {kickr: true, pulse: true, power: 220, hr: 140, packets: 0, uptime: 100, nearby: null};
  const timer = setInterval(() => {
    if (sim.kickr) {
      sensor.publish('sensor', 'KICKR BLE Leistung', sim.power, 'W');
      sensor.publish('sensor', 'KICKR BLE Kadenz', 90, 'rpm');
      sensor.publish('sensor', 'KICKR BLE Pakete', sim.packets++);
    }
    sensor.publish('binary_sensor', 'KICKR BLE verbunden', sim.kickr);
    sensor.publish('sensor', 'SMART RAD Puls', sim.pulse ? sim.hr : null, 'bpm');
    sensor.publish('binary_sensor', 'SMART RAD Pulssignal', sim.pulse);
    sensor.publish('sensor', 'Hüttentemperatur', 21, '°C');
    if (firmware3) {
      sensor.publish('sensor', 'Hüttentemperatur roh', 23.5, '°C');
      sensor.publish('sensor', 'Eigenwärme', 2.5, 'K');
      sensor.publish('text_sensor', 'Firmware', '3.0.0');
      sensor.publish('text_sensor', 'Temperatur Betriebszustand', 'Stabil');
      sensor.publish('text_sensor', 'Temperatur Messqualität', 'eingeschränkt');
      sensor.publish('text_sensor', 'Temperatur Kalibrierung', 'vorläufig');
    }
    sensor.publish('sensor', 'Laufzeit', (sim.uptime += 0.25), 's');
    if (sim.nearby !== null) sensor.publish('text_sensor', 'BLE Geräte in der Nähe', sim.nearby);
    fan.publish('sensor', 'Funkstation Laufzeit', sim.uptime, 's');
  }, 250);
  const env = {
    ...process.env,
    PORT: String(port),
    SENSOR_URL: sensorUrl,
    FAN_URL: fanUrl,
    ESP_PASSWORD_FILE: join(dir, 'esp_password'),
    PIN_HASH_FILE: join(dir, 'pin_hash'),
    DB_FILE: join(dir, 'w.sqlite'),
    CONTROL_FILE: join(dir, 'control.json'),
    SESSION_FILE: join(dir, 'sessions.json'),
    CONFIG_FILE: join(dir, 'config.json'),
    LOG_LEVEL: 'info',
    ...extraEnv,
  };
  const rig = {
    dir,
    base,
    sensor,
    fan,
    sim,
    log: '',
    /** @type {import('node:child_process').ChildProcess | null} */
    proc: null,
    cookie: '',
    start() {
      rig.proc = spawn(process.execPath, ['src/server.js'], {cwd: root, env});
      rig.proc.stdout?.on('data', d => (rig.log += d));
      rig.proc.stderr?.on('data', d => (rig.log += d));
      return until(() => fetch(base + '/health').then(r => r.status < 500), 10000, 'Server startet');
    },
    async login() {
      const r = await rig.post('/api/login', {pin: PIN});
      rig.cookie = /** @type {string} */ (r.headers.get('set-cookie')).split(';')[0];
    },
    /** @param {string} path */
    get: path => fetch(base + path, {headers: {Cookie: rig.cookie}}).then(r => r.json()),
    /**
     * @param {string} path
     * @param {unknown} [body]
     */
    post: (path, body = {}) =>
      fetch(base + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Smart-Rad-Command': '1',
          Origin: base,
          Cookie: rig.cookie,
        },
        body: JSON.stringify(body),
      }),
    status: () => rig.get('/api/status'),
    async stop() {
      clearInterval(timer);
      // Erst auf das Prozessende warten, dann löschen: Solange server.js lebt, hält er die SQLite-Datei
      // offen (Windows: EPERM beim Löschen, Linux: neue Dateien im halb gelöschten Ordner).
      const proc = rig.proc;
      const running = proc && proc.exitCode === null && proc.signalCode === null;
      const exited = running ? once(proc, 'exit') : Promise.resolve();
      proc?.kill('SIGKILL');
      await Promise.allSettled([exited, sensor.close(), fan.close()]);
      rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
    },
  };
  return rig;
}
