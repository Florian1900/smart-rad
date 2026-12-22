#!/usr/bin/env node
// @ts-check
// DEVELOPMENT ONLY - never deploy. Runs the real SMART RAD server (src/server.js) against two
// simulated ESP32s (Sensorstation + Funkstation, ESPHome web_server with Digest auth).
//
//   node scripts/dev-mock.mjs                 -> http://127.0.0.1:3100  (PIN 135790)
//   Scenarios while running:  http://127.0.0.1:3101/mock?kickr=off|on|refused&pulse=off|on&sensor=drop&fan=drop|silent|on&ride=off|on&wifi=-86
//   kickr=refused: Trainer lehnt Bluetooth ab (schon mit Zwift verbunden); wifi: WLAN-Signal der Sensorstation in dBm
//   Sensorstation mit Firmware 3.0 (Eigenwärme-Korrektur); MOCK_FIRMWARE=2 simuliert die alte Firmware.
//   &box=cold startet die Box-Erwärmung neu (für den Kalibrierungsassistenten)
//   MOCK_HISTORY=12 legt vorher 12 vergangene Beispiel-Einheiten an (Verlauf, Wochenvolumen, Bestwerte).
import http from 'node:http';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FakeEsphome} from './fake-esphome.mjs';
import {FakeShelly} from './fake-shelly.mjs';
import {FakeStrava} from './fake-strava.mjs';
import {hashPin} from '../src/auth.js';
import {FAN_BUTTONS} from '../src/devices.js';

const PIN = process.env.SMART_RAD_DEV_PIN ?? '135790';
const PORT = Number(process.env.PORT ?? 3100);
const dir = mkdtempSync(join(tmpdir(), 'smart-rad-dev-'));
writeFileSync(join(dir, 'pin_hash'), hashPin(PIN));
writeFileSync(join(dir, 'esp_password'), 'dev-esp');
// Gerätenamen wie in der Hütte des Entwicklers; zeigt nebenbei, wie config.json Namen setzt.
// MOCK_CONFIG (JSON) ergänzt oder ersetzt Teile, z. B. andere Lüfterstufen oder fehlende Geräte.
const extra = JSON.parse(process.env.MOCK_CONFIG || '{}');
const config = {
  ...extra,
  devices: {
    trainer: {name: 'KICKR CORE 2', ...extra.devices?.trainer},
    heartRate: {name: 'COROS', ...extra.devices?.heartRate},
    room: {name: 'SHT31', ...extra.devices?.room},
    fan: {name: 'Vacmaster', ...extra.devices?.fan},
  },
};
writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
/** @type {{label: string, button: string}[] | undefined} */
const levels = config.fan?.levels;
const buttons = levels
  ? [...levels.map(l => l.button), config.fan?.powerButton].filter(Boolean)
  : Object.values(FAN_BUTTONS);

const FW3 = process.env.MOCK_FIRMWARE !== '2';
const sensor = new FakeEsphome({
  auth: 'digest',
  password: 'dev-esp',
  texts: ['Puls Adresse', 'Trainer Adresse'],
  numbers: FW3
    ? {
        'Eigenwärme Endwert': 4.3,
        'Eigenwärme Zeitkonstante': 60,
        'Temperatur Offset': 0,
        'Luftstrom-Faktor': 1,
        Referenztemperatur: 0,
      }
    : {},
  switches: FW3
    ? {'Eigenwärme-Korrektur': true, 'Luftstrom-Korrektur': false, 'Kalibrierung bestätigt': false}
    : {},
});
/** Box: echte Abwärme (Δ∞ 2,8 K, τ 45 min) gegen das Modell der Firmware (Zahlen-Entitäten). */
const box = {trueDelta: 0, modelDelta: 0, since: Date.now(), writes: 0};
const fan = new FakeEsphome({auth: 'digest', password: 'dev-esp', buttons});
const sim = {
  t0: Date.now(),
  ride: true,
  kickr: true,
  /** Trainer lehnt Bluetooth ab (z. B. schon per Bluetooth mit Zwift verbunden). */
  kickrRefused: false,
  pulse: true,
  wifi: -63,
  hr: 105,
  temp: 21.2,
  /** kälter wird der Raum nicht (?temp=8: Hütte im Winter) */
  tempLow: 19,
  packets: 0,
  uptime: 0,
};
const target = sec => {
  const s = sec % 3000;
  if (s < 480) return 140 + (s / 480) * 50;
  if (s < 480 + 5 * 420) return (s - 480) % 420 < 240 ? 310 : 150;
  return 205;
};
const level = () => {
  const i = (levels?.map(l => l.button) ?? ['Stufe I', 'Stufe II', 'Stufe III']).indexOf(
    fan.presses.at(-1) ?? '',
  );
  return Math.min(3, i + 1);
};

setInterval(() => {
  const sec = (Date.now() - sim.t0) / 1000,
    riding = sim.ride && sim.kickr;
  const p = riding ? Math.max(0, Math.round(target(sec) + (Math.random() - 0.5) * 36)) : 0;
  sim.hr += ((riding ? 95 + p * 0.22 : 72) - sim.hr) / 25;
  sim.temp = Math.min(
    26.5,
    Math.max(sim.tempLow, sim.temp + (riding ? 0.0012 : -0.0005) - [0, 0.0004, 0.0009, 0.0016][level()]),
  );
  sim.uptime++;
  if (sim.kickr) {
    sensor.publish('sensor', 'KICKR BLE Leistung', p, 'W');
    sensor.publish('sensor', 'KICKR BLE Kadenz', p > 0 ? Math.round(84 + Math.random() * 10) : 0, 'rpm');
    sensor.publish('sensor', 'KICKR BLE Geschwindigkeit', p > 0 ? +(17 + p * 0.06).toFixed(1) : 0, 'km/h');
    if (sim.uptime % 2 === 0) sensor.publish('sensor', 'KICKR BLE Pakete', (sim.packets += 8));
  }
  sensor.publish('binary_sensor', 'KICKR BLE verbunden', sim.kickr);
  if (sim.uptime % 5 === 0 || sim.uptime === 1) {
    // Status der Bluetooth-Slots wie die Sensorstation-Firmware ab 2.2.
    sensor.publish(
      'text_sensor',
      'Trainer Status',
      sim.kickr ? 'verbunden' : sim.kickrRefused ? 'abgelehnt:3' : 'sucht',
    );
    sensor.publish('text_sensor', 'Puls Status', sim.pulse ? 'verbunden' : 'sucht');
    sensor.publish('sensor', 'WLAN Signal', sim.wifi, 'dBm');
  }
  if (sim.uptime % 2 === 0) {
    const hr = sim.pulse ? Math.round(sim.hr) : null;
    sensor.publish('sensor', 'SMART RAD Puls', hr, 'bpm');
    sensor.publish('binary_sensor', 'SMART RAD Pulssignal', hr !== null);
    sensor.publish('text_sensor', 'Aktiver Pulsgurt', hr !== null ? 'COROS HRM 4F1A' : 'Keiner');
  }
  if (FW3) {
    const n = name => /** @type {number} */ (sensor.numbers.get(name));
    box.trueDelta += (2.8 - box.trueDelta) * (1 - Math.exp(-1 / (45 * 60)));
    box.modelDelta +=
      (n('Eigenwärme Endwert') - box.modelDelta) * (1 - Math.exp(-1 / (n('Eigenwärme Zeitkonstante') * 60)));
    const raw = sim.temp + box.trueDelta;
    // Abgleich wie die Firmware: Δ so setzen, dass jetzt die Referenz gilt.
    if (sensor.writes.length > box.writes) {
      for (const [name, v] of sensor.writes.slice(box.writes))
        if (name === 'Referenztemperatur')
          box.modelDelta = Math.max(0, raw - Number(v) - n('Temperatur Offset'));
      box.writes = sensor.writes.length;
    }
    if (sim.uptime % 5 === 0 || sim.uptime === 1) {
      const on = sensor.switches.get('Eigenwärme-Korrektur');
      const corrected = on ? raw - box.modelDelta - n('Temperatur Offset') : raw;
      sensor.publish('sensor', 'Hüttentemperatur roh', +raw.toFixed(2), '°C');
      sensor.publish('sensor', 'Luftfeuchtigkeit roh', 42, '%');
      sensor.publish('sensor', 'Hüttentemperatur', +corrected.toFixed(2), '°C');
      sensor.publish('sensor', 'Luftfeuchtigkeit', 48, '%');
      sensor.publish('sensor', 'Eigenwärme', +box.modelDelta.toFixed(2), 'K');
      const settled = Math.abs(n('Eigenwärme Endwert') - box.modelDelta) < 0.15;
      sensor.publish('text_sensor', 'Temperatur Betriebszustand', settled ? 'Stabil' : 'Aufwärmen');
      const confirmed = sensor.switches.get('Kalibrierung bestätigt');
      sensor.publish('text_sensor', 'Temperatur Kalibrierung', confirmed ? 'kalibriert' : 'vorläufig');
      sensor.publish('text_sensor', 'Temperatur Messqualität', confirmed && on ? 'gut' : 'eingeschränkt');
      sensor.publish('text_sensor', 'Firmware', '3.0.0');
    }
  } else if (sim.uptime % 5 === 0 || sim.uptime === 1) {
    sensor.publish('sensor', 'Hüttentemperatur', +sim.temp.toFixed(1), '°C');
    sensor.publish('sensor', 'Luftfeuchtigkeit', 48, '%');
  }
  if (sim.uptime % 5 === 0) {
    // Gerätesuche der Sensorstation: zwei Pulsgurte und ein Trainer in Reichweite.
    const jitter = () => Math.round((Math.random() - 0.5) * 6);
    sensor.publish(
      'text_sensor',
      'BLE Geräte in der Nähe',
      JSON.stringify([
        {k: 'h', m: 'C4:2A:11:00:00:01', n: 'COROS HRM 4F1A', r: -58 + jitter(), a: 1},
        {k: 'h', m: 'C4:2A:11:00:00:02', n: 'COROS HRM 77B0', r: -79 + jitter(), a: 2},
        {k: 't', m: 'C0:FF:EE:00:00:10', n: 'KICKR CORE 2 1A2B', r: -64 + jitter(), a: 0},
      ]),
    );
  }
  if (sim.uptime === 1) for (const [name, value] of sensor.texts) sensor.publish('text', name, value);
  if (sim.uptime % 30 === 1) {
    sensor.publish('sensor', 'Laufzeit', sim.uptime, 's');
    sensor.publish('sensor', 'Freier Speicher', 61234, 'B');
    sensor.publish('text_sensor', 'Neustartgrund', 'Power On Reset');
    fan.publish('text_sensor', 'Funkstation Neustartgrund', 'Power On Reset');
    sensor.publish('sensor', 'KICKR BLE Signal', -71, 'dBm');
    fan.publish('sensor', 'Funkstation WLAN Signal', -58, 'dBm');
    fan.publish('sensor', 'Funkstation Laufzeit', sim.uptime, 's');
  }
}, 1000);

const [sensorUrl, fanUrl] = [await sensor.listen(), await fan.listen()];
// 4.3: simulierte Heizungs-Steckdose (Shelly Plug S Gen3, 1500 W) auf PORT+2 – in den Einstellungen unter
// Heizung die Adresse 127.0.0.1:<PORT+2> eingeben. MOCK_SHELLY=0 schaltet sie ab.
const shelly = process.env.MOCK_SHELLY === '0' ? null : new FakeShelly({heaterW: 1500});
if (shelly) await shelly.listen(PORT + 2, process.env.MOCK_BIND ?? '127.0.0.1');
// 4.4: nachgebautes Strava auf PORT+3 (Client-ID 12345, Secret 40× „f“). MOCK_STRAVA=0 schaltet es ab.
const strava = process.env.MOCK_STRAVA === '0' ? null : new FakeStrava();
if (strava) await strava.listen(PORT + 3, '127.0.0.1');
http
  .createServer((req, res) => {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    for (const k of ['kickr', 'pulse', 'ride'])
      if (q.has(k)) sim[k] = !['off', 'refused'].includes(q.get(k) ?? '');
    if (q.has('kickr')) sim.kickrRefused = q.get('kickr') === 'refused';
    if (q.has('wifi') && Number.isFinite(Number(q.get('wifi')))) sim.wifi = Number(q.get('wifi'));
    if (q.has('temp') && Number.isFinite(Number(q.get('temp')))) {
      sim.temp = Number(q.get('temp'));
      sim.tempLow = Math.min(19, sim.temp);
    }
    if (q.get('sensor') === 'drop') sensor.drop();
    if (q.get('box') === 'cold') box.trueDelta = box.modelDelta = 0;
    if (q.get('fan') === 'drop') fan.drop();
    if (q.has('fan')) fan.silent = q.get('fan') === 'silent';
    // &heater=off|on|nodraw|down: Steckdose von Hand aus/an, Heizung zieht nichts, Steckdose weg
    if (shelly && q.has('heater')) {
      const v = q.get('heater');
      if (v === 'on' || v === 'off') shelly.output = v === 'on';
      shelly.heaterW = v === 'nodraw' ? 0 : 1500;
      shelly.down = v === 'down';
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(
      JSON.stringify({
        ...sim,
        presses: fan.presses,
        heater: shelly ? {on: shelly.output, sets: shelly.sets.length} : null,
      }),
    );
  })
  .listen(PORT + 1, process.env.MOCK_BIND ?? '127.0.0.1');

Object.assign(process.env, {
  PORT: String(PORT),
  SENSOR_URL: sensorUrl,
  FAN_URL: fanUrl,
  ESP_PASSWORD_FILE: join(dir, 'esp_password'),
  PIN_HASH_FILE: join(dir, 'pin_hash'),
  DB_FILE: join(dir, 'workouts.sqlite'),
  CONTROL_FILE: join(dir, 'control.json'),
  SESSION_FILE: join(dir, 'sessions.json'),
  CONFIG_FILE: join(dir, 'config.json'), // nie die echte data/config.json des Repos lesen
  ...(strava ? {STRAVA_BASE_URL: `http://127.0.0.1:${PORT + 3}`} : {}),
});
// MOCK_HISTORY=12 oder --history=12: vergangene Beispiel-Einheiten für Verlauf und Statistik
// (scripts/mock-history.mjs).
const historyArg = process.argv.find(a => a.startsWith('--history='))?.slice(10);
const historyRides = Math.min(60, Math.max(0, Number(historyArg ?? process.env.MOCK_HISTORY) || 0));
if (historyRides) {
  const {WorkoutStore} = await import('../src/workouts.js');
  const {seedHistory} = await import('./mock-history.mjs');
  const clock = {now: Date.now()};
  const store = new WorkoutStore(join(dir, 'workouts.sqlite'), {clock: () => clock.now});
  store.setAthlete({ftp: 200, weightKg: 75, hrMax: 188});
  const ids = seedHistory(store, {now: Date.now(), rides: historyRides, clock});
  store.close();
  console.log(`DEV-MOCK: ${ids.length} Beispiel-Einheiten angelegt`);
}
console.log(
  `DEV-MOCK: http://127.0.0.1:${PORT}  PIN ${PIN}  ·  Szenarien: http://127.0.0.1:${PORT + 1}/mock?kickr=off` +
    (shelly ? `  ·  Heizung (Shelly): 127.0.0.1:${PORT + 2}` : '') +
    (strava ? '  ·  Strava (nachgebaut): Client-ID 12345, Secret 40× f' : ''),
);
await import('../src/server.js');
