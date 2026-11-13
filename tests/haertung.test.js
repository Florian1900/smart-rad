// 2.3: Härtung der Verbindungen – Messwert-Wächter, lesbare und wiederholbare Fehler, Wiederholung von
// Stufentasten, Neustartgrund der ESP32, „getrennt“ im Log, richtige „letztes Ereignis“-Zeit, mDNS-Socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import dgram from 'node:dgram';
import {EsphomeDevice} from '../src/esphome.js';
import {FakeEsphome} from '../scripts/fake-esphome.mjs';
import {TelemetryStore} from '../src/store.js';
import {FanController} from '../src/control.js';
import {diagnose, resetCause} from '../src/diagnosis.js';
import {openSocket, MDNS_PORT} from '../src/mdns.js';

const wait = (/** @type {() => unknown} */ fn, ms = 3000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (fn()) {
        clearInterval(iv);
        resolve(undefined);
      } else if (Date.now() - t0 > ms) {
        clearInterval(iv);
        reject(new Error('timeout'));
      }
    }, 10);
  });
const pause = (/** @type {number} */ ms) => new Promise(r => setTimeout(r, ms));

async function freePort() {
  const probe = createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (probe.address()).port;
  await new Promise(r => probe.close(() => r(undefined)));
  return port;
}

function rig() {
  let now = Date.parse('2026-11-13T19:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  const notes = [];
  store.onEvent(e => notes.push(e));
  store.setLink('sensor', {connected: true});
  store.setLink('fan', {connected: true});
  return {
    store,
    notes,
    advance: (/** @type {number} */ s) => (now += s * 1000),
    at: () => now,
    find: (/** @type {string} */ id) => diagnose(store, now).find(p => p.id === id),
  };
}

// ---------- Verbindung zum ESP ----------

test('ESP pingt nur noch, schickt aber keine Messwerte: Messwert-Wächter verbindet neu', async () => {
  const esp = new FakeEsphome({auth: 'digest', pingMs: 20});
  const url = await esp.listen();
  const links = [];
  const activity = [];
  const dev = new EsphomeDevice({
    label: 'S',
    url,
    password: 'geheim',
    watchdogMs: 1000,
    stateWatchdogMs: 200,
    retryMaxMs: 40,
    onLink: (c, s) => links.push([c, s.error]),
    onActivity: at => activity.push(at),
  });
  try {
    dev.start();
    await wait(() => dev.connected);
    await wait(() => links.some(([c, e]) => !c && /Keine Messwerte mehr/.test(e ?? '')), 3000);
    assert.ok(activity.length > 3, 'Pings zählen als Lebenszeichen (für „letztes Ereignis“)');
    await wait(() => dev.connected, 3000);
  } finally {
    await dev.stop();
    await esp.close();
  }
});

test('Messwerte halten die Verbindung, 0 schaltet den Messwert-Wächter ab', async () => {
  const esp = new FakeEsphome({auth: 'digest', pingMs: 20});
  const url = await esp.listen();
  const drops = [];
  const fed = new EsphomeDevice({label: 'S', url, password: 'geheim', stateWatchdogMs: 150, retryMaxMs: 40});
  const off = new EsphomeDevice({
    label: 'S',
    url,
    password: 'geheim',
    stateWatchdogMs: 0,
    retryMaxMs: 40,
    onLink: c => {
      if (!c) drops.push(c);
    },
  });
  const feed = setInterval(() => esp.publish('sensor', 'WLAN Signal', -60, 'dBm'), 30);
  try {
    fed.start();
    off.start();
    await wait(() => fed.connected && off.connected);
    await pause(500);
    assert.equal(fed.connected, true, 'regelmäßige Messwerte: kein Neuaufbau');
    assert.ok(fed.lastStateAt);
    clearInterval(feed);
    await pause(400);
    assert.equal(off.connected, true, 'abgeschaltet: Pings genügen');
    assert.equal(drops.length, 0);
  } finally {
    clearInterval(feed);
    await fed.stop();
    await off.stop();
    await esp.close();
  }
});

test('Befehl an einen nicht erreichbaren ESP: lesbarer, wiederholbarer Fehler', async () => {
  const dev = new EsphomeDevice({label: 'F', url: `http://127.0.0.1:${await freePort()}`, password: 'x'});
  await assert.rejects(
    dev.press('Stufe I'),
    (/** @type {any} */ e) => e.retryable === true && /abgelehnt|erreichbar/.test(e.message),
  );
});

test('falsches Passwort beim Tastendruck ist nicht wiederholbar', async () => {
  const esp = new FakeEsphome({auth: 'digest', buttons: ['Stufe I']});
  const url = await esp.listen();
  try {
    const dev = new EsphomeDevice({label: 'F', url, password: 'falsch'});
    await assert.rejects(
      dev.press('Stufe I'),
      (/** @type {any} */ e) => e.retryable !== true && /Passwort falsch/.test(e.message),
    );
  } finally {
    await esp.close();
  }
});

// ---------- Funkbefehle ----------

test('Stufentaste: Netzwerkfehler wird einmal wiederholt, Power-Taste nie', async () => {
  const now = Date.parse('2026-11-13T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  store.setLink('fan', {connected: true});
  const calls = [];
  let failures = 0;
  const fan = {
    async press(/** @type {string} */ name) {
      calls.push(name);
      if (failures > 0) {
        failures--;
        throw Object.assign(new Error('Verbindung unterbrochen (WLAN?)'), {retryable: true});
      }
      return true;
    },
  };
  const c = new FanController({store, fan, clock: () => now, pressRetryMs: 5});
  failures = 1;
  assert.equal((await c.execute('manual_2')).code, 202, 'zweiter Versuch klappt');
  assert.deepEqual(calls, ['Stufe II', 'Stufe II']);
  assert.ok(c.entries().some(e => /neuer Versuch/.test(e.status)));
  calls.length = 0;
  failures = 1;
  assert.equal((await c.execute('toggle_power', 'POWER_TOGGLE')).code, 502, 'Power: kein zweiter Versuch');
  assert.deepEqual(calls, ['Power umschalten']);
  calls.length = 0;
  failures = 5;
  assert.equal((await c.execute('manual_1')).code, 502, 'höchstens zwei Versuche');
  assert.deepEqual(calls, ['Stufe I', 'Stufe I']);
});

test('Stufentaste: Fehler ohne „wiederholbar“ (z. B. Passwort falsch) wird nicht wiederholt', async () => {
  const now = Date.parse('2026-11-13T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  store.setLink('fan', {connected: true});
  const calls = [];
  const fan = {
    async press(/** @type {string} */ name) {
      calls.push(name);
      throw new Error('Passwort falsch');
    },
  };
  const c = new FanController({store, fan, clock: () => now, pressRetryMs: 5});
  assert.equal((await c.execute('manual_3')).code, 502);
  assert.deepEqual(calls, ['Stufe III']);
});

// ---------- Protokoll und Diagnose ----------

test('Trennung mit sofortigem Neuverbinden steht im Log', () => {
  const {store, notes, at} = rig();
  store.ingest('sensor', 'trainerStatus', {state: 'verbunden'}, at());
  const before = notes.length;
  store.ingest('sensor', 'trainerStatus', {state: 'verbinde'}, at());
  assert.deepEqual(
    notes.slice(before).map(n => n.text),
    ['Smart-Trainer getrennt – verbinde neu'],
  );
});

test('Neustartgrund: im Log nachgereicht, in der Diagnose gedeutet', () => {
  const {store, find, notes, advance, at} = rig();
  store.ingest('sensor', 'sensorUptime', {value: 5000}, at());
  advance(30);
  // Nach dem Neustart kommt erst die Laufzeit, dann (als Text) der Grund.
  store.ingest('sensor', 'sensorUptime', {value: 3}, at());
  advance(1);
  store.ingest('sensor', 'resetReason', {state: 'Brownout'}, at());
  assert.ok(notes.some(n => n.text === 'Sensorstation: Neustartgrund Brownout – Spannung eingebrochen'));
  advance(600);
  store.ingest('sensor', 'sensorUptime', {value: 900}, at());
  advance(30);
  store.ingest('sensor', 'sensorUptime', {value: 2}, at());
  const p = find('sensor-restarts');
  assert.ok(p);
  assert.match(p.detail, /Letzter Grund: Brownout – Spannung eingebrochen/);
  assert.match(p.fixes[0], /Netzteil/);
  // Ein erneut gesendeter Grund ohne Neustart (z. B. nach einem WLAN-Abbruch) ist kein Ereignis.
  const n = notes.length;
  advance(120);
  store.ingest('sensor', 'resetReason', {state: 'Brownout'}, at());
  assert.equal(notes.length, n);
  assert.equal(store.snapshot(at()).devices.sensorstation.resetReason, 'Brownout');
});

test('Neustartgrund schon da: steht direkt in der Neustart-Meldung', () => {
  const {store, notes, advance, at} = rig();
  store.ingest('fan', 'fanUptime', {value: 4000}, at());
  advance(60);
  store.ingest('fan', 'fanResetReason', {state: 'Task Watchdog'}, at());
  store.ingest('fan', 'fanUptime', {value: 4}, at());
  assert.ok(notes.some(x => x.text === 'Funkstation wurde neu gestartet – Grund: Task Watchdog'));
});

test('Neustartgründe werden verständlich gedeutet', () => {
  assert.equal(resetCause('Brownout')?.kind, 'power');
  assert.equal(resetCause('Task Watchdog')?.kind, 'crash');
  assert.equal(resetCause('Exception/panic')?.kind, 'crash');
  assert.equal(resetCause('Reboot request from wifi')?.kind, 'software');
  assert.match(resetCause('Reboot request from wifi')?.short ?? '', /WLAN/);
  assert.equal(resetCause('Power On Reset')?.kind, 'manual');
  assert.equal(resetCause('Software Reset via esp_restart')?.kind, 'software');
  assert.equal(resetCause(''), null);
  assert.equal(resetCause('Sonnenwind'), null);
});

test('„letztes Ereignis“ ist das letzte Lebenszeichen, nicht der Verbindungsaufbau', () => {
  const {store, advance, at} = rig();
  const connectedAt = store.links.sensor.lastEventAt;
  advance(3600);
  store.touch('sensor', at());
  assert.notEqual(store.links.sensor.lastEventAt, connectedAt);
  assert.equal(store.links.sensor.lastEventAt, new Date(at()).toISOString());
});

test('Trainer lehnt ab: Hinweis auf die drei Bluetooth-Plätze des KICKR CORE 2', () => {
  const {store, find, at} = rig();
  store.ingest('sensor', 'trainerStatus', {state: 'abgelehnt:3'}, at());
  const p = find('trainer-refused');
  assert.ok(p);
  assert.match(p.detail, /Bluetooth-Plätze sind belegt/);
  assert.ok(p.fixes.some(f => /höchstens 3 Bluetooth-Verbindungen/.test(f)));
});

// ---------- mDNS ----------

test('mDNS: Port 5353 nicht verfügbar → frischer Socket auf freiem Port, kein Absturz', async () => {
  // Port 5353 exklusiv belegen (ohne reuseAddr), damit openSocket ausweichen muss.
  const blocker = dgram.createSocket({type: 'udp4', reuseAddr: false});
  const blocked = await new Promise(resolve => {
    blocker.once('error', () => resolve(false));
    blocker.bind(MDNS_PORT, () => resolve(true));
  });
  try {
    const s = await openSocket();
    let errors = 0;
    s.on('error', () => errors++);
    s.send(Buffer.from([0]), 9, '127.0.0.1');
    await pause(50);
    s.close();
    assert.equal(errors, 0);
    assert.ok(blocked !== undefined);
  } finally {
    try {
      blocker.close();
    } catch {
      // nie gebunden
    }
  }
});
