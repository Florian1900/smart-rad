// Backend-Neustart mitten im Training, mit dem echten server.js gegen zwei simulierte ESP32:
// SIGTERM beendet den Prozess sauber und schnell, die Einheit bleibt offen und läuft nach dem
// Neustart weiter. Die Lüfterautomatik ist danach aus; der Lüfterzustand (an/aus) und ein Stopp durch den
// Nutzer bleiben gespeichert – kein Selbststart in derselben Fahrt.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {FakeEsphome} from '../scripts/fake-esphome.mjs';
import {hashPin} from '../src/auth.js';
import {FAN_BUTTONS} from '../src/devices.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PIN = '246813';
const freePort = () =>
  new Promise(r => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = /** @type {import('node:net').AddressInfo} */ (s.address()).port;
      s.close(() => r(p));
    });
  });
const until = async (fn, ms = 10000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise(r => setTimeout(r, 100));
  }
};

test(
  'Neustart mitten im Training: sauberes Ende, Einheit läuft danach weiter, Nutzer-Stopp gilt weiter',
  {timeout: 120000},
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'srad-restart-'));
    const sensor = new FakeEsphome({auth: 'digest', password: 'esp', pingMs: 200});
    const fan = new FakeEsphome({
      auth: 'digest',
      password: 'esp',
      pingMs: 200,
      buttons: Object.values(FAN_BUTTONS),
    });
    const [sensorUrl, fanUrl, port] = [await sensor.listen(), await fan.listen(), await freePort()];
    writeFileSync(join(dir, 'pin_hash'), hashPin(PIN));
    writeFileSync(join(dir, 'esp_password'), 'esp\n');
    let packets = 0;
    const ride = setInterval(() => {
      sensor.publish('sensor', 'KICKR BLE Leistung', 220, 'W');
      sensor.publish('sensor', 'KICKR BLE Pakete', packets++);
      sensor.publish('sensor', 'SMART RAD Puls', 140, 'bpm');
      sensor.publish('binary_sensor', 'SMART RAD Pulssignal', true);
      sensor.publish('sensor', 'Hüttentemperatur', 21, '°C');
    }, 250);
    const base = `http://127.0.0.1:${port}`;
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
    };
    let log = '';
    const start = () => {
      const proc = spawn(process.execPath, ['src/server.js'], {cwd: root, env});
      proc.stdout.on('data', d => (log += d));
      proc.stderr.on('data', d => (log += d));
      return proc;
    };
    const post = (path, body, cookie) =>
      fetch(base + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Smart-Rad-Command': '1',
          Origin: base,
          Cookie: cookie ?? '',
        },
        body: JSON.stringify(body),
      });
    let proc = start();
    try {
      await until(() => fetch(base + '/health').then(r => r.ok));
      const login = await post('/api/login', {pin: PIN});
      const cookie = /** @type {string} */ (login.headers.get('set-cookie')).split(';')[0];
      const get = path => fetch(base + path, {headers: {Cookie: cookie}}).then(r => r.json());
      await until(() => get('/api/status').then(s => s.readiness.rule.ok));
      const started = await (await post('/api/workouts/start', {title: 'Neustart'}, cookie)).json();
      const id = started.workout.id;
      assert.equal(
        (await post('/api/action', {action: 'auto_start', confirm: 'FAN_ON'}, cookie)).status,
        202,
      );
      await new Promise(r => setTimeout(r, 3000));
      // Nutzer stoppt die Automatik mitten in der Fahrt: die Entscheidung muss einen Neustart überstehen.
      assert.equal((await post('/api/action', {action: 'auto_stop'}, cookie)).status, 202);

      // Neustart: SIGTERM → sauberes, schnelles Ende.
      const t0 = Date.now();
      const exited = new Promise(r => proc.once('exit', code => r(code)));
      proc.kill('SIGTERM');
      // Windows kennt kein SIGTERM: kill() beendet dort hart (Exit-Code null, kein sauberes Herunterfahren).
      const win = process.platform === 'win32';
      assert.equal(await exited, win ? null : 0, 'Exit-Code 0');
      assert.ok(Date.now() - t0 < 5000, 'beendet in weniger als 5 s');
      if (!win) assert.match(log, /Fahre herunter.*"trainingOffen":true/);

      proc = start();
      await until(() => fetch(base + '/health').then(r => r.ok));
      const list = await get('/api/workouts');
      assert.equal(list.active?.id, id, 'dieselbe Einheit läuft weiter');
      assert.equal(list.recording.resumed.workoutId, id);
      assert.ok(list.recording.resumed.gapSeconds < 30);
      const status = await get('/api/status');
      assert.equal(status.control.mode, 'Manuell', 'Lüfterautomatik ist nach dem Neustart aus');
      assert.equal(status.control.smart.fanPower, 'an', 'Lüfterzustand gespeichert');
      assert.equal(status.control.smart.fanPowerSource, 'Nutzer');
      assert.equal(status.control.smart.autoSuppressed, true, 'Nutzer-Stopp gilt weiter');
      assert.match(log, /Aufzeichnung nach Neustart fortgesetzt/);
      // Es wird weiter aufgezeichnet.
      const before = list.active.stats.samples;
      await until(() => get('/api/workouts').then(l => l.active?.stats.samples > before + 2));
      // Die Fahrt läuft weiter (220 W): auch nach mehr als 30 s Treten kein Selbststart.
      await new Promise(r => setTimeout(r, 34_000));
      const later = await get('/api/status');
      assert.equal(later.control.mode, 'Manuell', 'kein Selbststart in derselben Fahrt');
      assert.equal(later.control.smart.autoSuppressed, true);
      const stopped = await (await post('/api/workouts/stop', {}, cookie)).json();
      assert.equal(stopped.workout.stop_reason, 'Manuell beendet');
    } catch (e) {
      console.error('SERVER LOG:\n' + log);
      throw e;
    } finally {
      clearInterval(ride);
      proc.kill('SIGKILL');
      await Promise.all([sensor.close(), fan.close()]);
      rmSync(dir, {recursive: true, force: true});
    }
  },
);

test('Docker-Healthcheck fragt die gebundene Adresse ab', {timeout: 20000}, async () => {
  const http = await import('node:http');
  let status = 200;
  const srv = http.createServer((req, res) => {
    res.writeHead(req.url === '/health' ? status : 404);
    res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', () => r(undefined)));
  const port = String(/** @type {import('node:net').AddressInfo} */ (srv.address()).port);
  const run = env =>
    new Promise(r =>
      spawn(process.execPath, ['src/healthcheck.js'], {cwd: root, env: {...process.env, ...env}}).on(
        'exit',
        r,
      ),
    );
  try {
    assert.equal(await run({SMART_RAD_BIND: '127.0.0.1', PORT: port}), 0);
    assert.equal(await run({SMART_RAD_BIND: '0.0.0.0', PORT: port}), 0, '0.0.0.0 → 127.0.0.1');
    status = 503;
    assert.equal(await run({SMART_RAD_BIND: '127.0.0.1', PORT: port}), 1);
    assert.equal(
      await run({SMART_RAD_BIND: '127.0.0.1', PORT: String(Number(port) + 1)}),
      1,
      'keine Antwort',
    );
  } finally {
    srv.close();
  }
});
