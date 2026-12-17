// 2.0 end to end: the real server.js process against two simulated ESP32s (Digest auth),
// exactly as in the hut - no Home Assistant anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {FakeEsphome} from '../scripts/fake-esphome.mjs';
import {hashPin} from '../src/auth.js';
import {FAN_BUTTONS} from '../src/devices.js';
import {VERSION} from '../src/version.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () =>
  new Promise(r => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
const until = async (fn, ms = 8000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise(r => setTimeout(r, 50));
  }
};

test(
  'server.js reads both ESPs directly, arms the automation and presses the fan button',
  {timeout: 30000},
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'srad-e2e-'));
    const sensor = new FakeEsphome({auth: 'digest', password: 'esp-pass', pingMs: 200});
    const fan = new FakeEsphome({
      auth: 'digest',
      password: 'esp-pass',
      pingMs: 200,
      buttons: Object.values(FAN_BUTTONS),
    });
    const [sensorUrl, fanUrl, port] = [await sensor.listen(), await fan.listen(), await freePort()];
    writeFileSync(join(dir, 'pin_hash'), hashPin('246813'));
    writeFileSync(join(dir, 'esp_password'), 'esp-pass\n');
    let packets = 0;
    const power = 210;
    const ride = setInterval(() => {
      sensor.publish('sensor', 'KICKR BLE Leistung', power, 'W');
      sensor.publish('sensor', 'KICKR BLE Kadenz', 90, 'rpm');
      sensor.publish('sensor', 'KICKR BLE Pakete', packets++);
      sensor.publish('binary_sensor', 'KICKR BLE verbunden', true);
      sensor.publish('sensor', 'SMART RAD Puls', 132, 'bpm');
      sensor.publish('binary_sensor', 'SMART RAD Pulssignal', true);
      sensor.publish('sensor', 'Hüttentemperatur', 21.3, '°C');
      fan.publish('sensor', 'Funkstation WLAN Signal', -61, 'dBm');
    }, 250);
    let log = '';
    const proc = spawn(process.execPath, ['src/server.js'], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        SENSOR_URL: sensorUrl,
        FAN_URL: fanUrl,
        ESP_PASSWORD_FILE: join(dir, 'esp_password'),
        PIN_HASH_FILE: join(dir, 'pin_hash'),
        DB_FILE: join(dir, 'w.sqlite'),
        CONTROL_FILE: join(dir, 'control.json'),
        SESSION_FILE: join(dir, 'sessions.json'),
        CONFIG_FILE: join(dir, 'config.json'), // nie die echte data/config.json lesen
        LOG_LEVEL: 'info',
      },
    });
    proc.stdout.on('data', d => {
      log += d;
    });
    proc.stderr.on('data', d => {
      log += d;
    });
    const base = `http://127.0.0.1:${port}`;
    const cmd = (path, body, cookie) =>
      fetch(base + path, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          'X-Smart-Rad-Command': '1',
          ...(cookie ? {Cookie: cookie} : {}),
        },
      });
    try {
      const health = await until(async () => {
        const r = await fetch(`${base}/health`).catch(() => null);
        const j = r?.ok ? await r.json() : null;
        return j?.sensor && j?.fan ? j : null;
      });
      const {status, version, sensor: sensorOk, fan: fanOk, recording, database, links} = health;
      assert.deepEqual(
        {status, version, sensor: sensorOk, fan: fanOk},
        {status: 'ok', version: VERSION, sensor: true, fan: true},
      );
      assert.equal(recording, false);
      assert.deepEqual(database, {ok: true, error: null});
      assert.equal(links.sensor.connected, true);
      assert.equal((await fetch(`${base}/api/telemetry`)).status, 401, 'PIN still required');
      const login = await cmd('/api/login', {pin: '246813'});
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';')[0];
      assert.match(login.headers.get('set-cookie'), /Max-Age=2592000/, '30 days for the Fire TV');

      const snap = await until(async () => {
        const s = await (await fetch(`${base}/api/telemetry`, {headers: {Cookie: cookie}})).json();
        return s.measurements.rulePower.status === 'valid' ? s : null;
      }, 20000); // the 15-s mean needs 9 one-second samples
      assert.equal(snap.measurements.power.value, 210);
      assert.equal(snap.measurements.heartRate.value, 132);
      assert.equal(snap.devices.kickr.fresh, true);
      assert.equal(snap.control.canArm.ok, true);
      assert.equal(snap.homeAssistant, undefined);

      // SMART RAD startet mit Smart Auto und Selbststart beim Losfahren: beides läuft über dieselbe Freigabe.
      assert.equal(snap.control.smart.autoArm, true, 'Selbststart ist Standard');
      assert.equal(snap.control.algorithm, 'smart');
      // Dieser Test prüft die klassische Regel Schritt für Schritt: Klassisch wählen, Selbststart aus.
      assert.equal((await cmd('/api/control/smart', {autoArm: false}, cookie)).status, 202);
      // Ein/Aus durch die Automatik ist Standard und abschaltbar (gespeichert); die Angabe „Lüfter ist an“
      // geht ohne Funk.
      assert.equal(snap.control.smart.autoPower, true);
      assert.equal(snap.control.smart.fanPower, 'unbekannt');
      assert.equal((await cmd('/api/control/smart', {autoPower: false}, cookie)).status, 202);
      assert.equal(JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).smart.autoPower, false);
      assert.equal((await cmd('/api/control/smart', {autoPower: true}, cookie)).status, 202);
      assert.equal((await cmd('/api/action', {action: 'fan_state_on'}, cookie)).status, 202);
      assert.equal(JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).smart.fan.power, 'an');
      assert.deepEqual(fan.presses, [], 'Angabe sendet nichts');
      assert.equal((await cmd('/api/action', {action: 'algorithm_classic'}, cookie)).status, 202);
      let r = await cmd('/api/settings', {key: 'watt2', value: 200}, cookie);
      assert.equal(r.status, 202);
      assert.equal(JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).settings.watt2, 200);
      r = await cmd('/api/action', {action: 'auto_start', confirm: 'FAN_ON'}, cookie);
      assert.equal(r.status, 202, await r.clone().text());
      assert.deepEqual(fan.presses, ['Stufe II'], '210 W >= 200 W');
      r = await cmd('/api/action', {action: 'manual_1'}, cookie);
      assert.equal(r.status, 202);
      assert.deepEqual(fan.presses, ['Stufe II', 'Stufe I']);
      const activity = await (await fetch(`${base}/api/activity`, {headers: {Cookie: cookie}})).json();
      assert.match(activity.items[0].status, /Funkstation hat gesendet/);

      // The SSE stream to the browser carries the same snapshot.
      const ac = new AbortController();
      const res = await fetch(`${base}/api/events`, {headers: {Cookie: cookie}, signal: ac.signal});
      const reader = res.body.getReader();
      const first =
        new TextDecoder().decode((await reader.read()).value) +
        new TextDecoder().decode((await reader.read()).value);
      ac.abort();
      assert.match(first, /event: telemetry/);
      assert.match(first, /"links"/);

      // Fan ESP vanishes: control refuses with the reason, sensor data keeps flowing.
      await fan.close();
      await until(async () => {
        const s = await (await fetch(`${base}/api/telemetry`, {headers: {Cookie: cookie}})).json();
        return s.links.fan.connected === false;
      }, 15000);
      r = await cmd('/api/action', {action: 'manual_2'}, cookie);
      assert.equal(r.status, 409);
      assert.match((await r.json()).error, /Funkstation nicht erreichbar/);
    } catch (e) {
      console.error('SERVER LOG:\n' + log);
      throw e;
    } finally {
      clearInterval(ride);
      proc.kill('SIGTERM');
      await new Promise(r => proc.once('exit', r));
      await sensor.close();
      await fan.close().catch(() => {});
      rmSync(dir, {recursive: true, force: true});
    }
    assert.match(
      log,
      new RegExp(
        `SMART RAD ${VERSION.replaceAll('.', '\\.')} auf :\\d+ · Sensorstation 127\\.0\\.0\\.1:\\d+ · Funkstation`,
      ),
    );
  },
);
