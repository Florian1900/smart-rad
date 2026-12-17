// 2.3: Härtung der Verbindungen – Messwert-Wächter, lesbare und wiederholbare Fehler, Wiederholung von
// Stufentasten, Neustartgrund der ESP32, „getrennt“ im Log, richtige „letztes Ereignis“-Zeit, mDNS-Socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import dgram from 'node:dgram';
import {EsphomeDevice, STALE_ERROR} from '../src/esphome.js';
import {FakeEsphome} from '../scripts/fake-esphome.mjs';
import {TelemetryStore} from '../src/store.js';
import {FanController} from '../src/control.js';
import {diagnose, resetCause} from '../src/diagnosis.js';
import {openSocket, MDNS_PORT} from '../src/mdns.js';
import {loadConfig} from '../src/config/index.js';
import {wait} from './helpers/wait.mjs';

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
  /** @type {number | null} Lebenszeichen bis zum ersten Abbruch durch den Messwert-Wächter */
  let activityBeforeStale = null;
  // Wächter 1 s bei Pings alle 20 ms: auch unter Last (verzögerte Timer) kommen bis zum Abbruch
  // Dutzende Pings an. Der Verbindungs-Wächter (watchdogMs) liegt bewusst darüber, damit nur der
  // Messwert-Wächter abbrechen kann.
  const dev = new EsphomeDevice({
    label: 'S',
    url,
    password: 'geheim',
    watchdogMs: 5000,
    stateWatchdogMs: 1000,
    retryMaxMs: 40,
    onLink: (c, s) => {
      links.push([c, s.error]);
      if (!c && activityBeforeStale === null && /Keine Messwerte mehr/.test(s.error ?? ''))
        activityBeforeStale = activity.length;
    },
    onActivity: at => activity.push(at),
  });
  try {
    dev.start();
    await wait(() => dev.connected);
    await wait(() => links.some(([c, e]) => !c && /Keine Messwerte mehr/.test(e ?? '')), 8000);
    assert.equal(dev.lastStateAt, null, 'bis zum Abbruch kamen nur Pings, keine Messwerte');
    assert.ok(
      (activityBeforeStale ?? 0) > 3,
      `Pings zählen als Lebenszeichen (für „letztes Ereignis“): ${activityBeforeStale}`,
    );
    await wait(() => dev.connected, 5000);
  } finally {
    await dev.stop();
    await esp.close();
  }
});

test('Messwerte halten die Verbindung, 0 schaltet den Messwert-Wächter ab', async () => {
  const esp = new FakeEsphome({auth: 'digest', pingMs: 20});
  const url = await esp.listen();
  const drops = [];
  const fed = new EsphomeDevice({label: 'S', url, password: 'geheim', stateWatchdogMs: 600, retryMaxMs: 40});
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
    await pause(1500);
    assert.equal(fed.connected, true, 'regelmäßige Messwerte (alle 30 ms, Wächter 600 ms): kein Neuaufbau');
    assert.ok(fed.lastStateAt);
    clearInterval(feed);
    await pause(800);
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
  store.touch('sensor', {connected: false, lastEventAt: new Date(at()).toISOString(), lastStateAt: 'x'});
  assert.notEqual(store.links.sensor.lastEventAt, connectedAt);
  assert.equal(store.links.sensor.lastEventAt, new Date(at()).toISOString());
  assert.equal(store.links.sensor.lastStateAt, 'x', 'auch der letzte Messwert bleibt aktuell');
  assert.equal(store.links.sensor.connected, true, 'verbunden/getrennt ändert nur setLink');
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
    const port = s.port?.();
    assert.ok(Number.isInteger(port) && port > 0, 'Socket ist gebunden');
    // Unter Linux teilt ein reuseAddr-Socket den Port nicht mit einem exklusiven: dann muss er ausweichen.
    // (Windows erlaubt das Teilen per SO_REUSEADDR – dort ist 5353 ebenfalls gültig.)
    if (blocked && process.platform === 'linux')
      assert.notEqual(port, MDNS_PORT, 'auf freien Port ausgewichen');
    s.send(Buffer.from([0]), 9, '127.0.0.1');
    await pause(50);
    s.close();
    assert.equal(errors, 0);
  } finally {
    try {
      blocker.close();
    } catch {
      // nie gebunden
    }
  }
});

// ---------- Korrekturen aus dem Code-Review ----------

test('Messwert-Wächter misst mit der monotonen Uhr – Sprünge der Wanduhr lösen nichts aus', async () => {
  const esp = new FakeEsphome({auth: 'digest', pingMs: 20});
  const url = await esp.listen();
  const drops = [];
  let wall = Date.now();
  const dev = new EsphomeDevice({
    label: 'S',
    url,
    password: 'geheim',
    stateWatchdogMs: 100,
    retryMaxMs: 40,
    clock: () => (wall += 60_000), // die Wanduhr rast (NTP-Sprünge)
    mono: () => 0, // monotone Zeit steht: der Wächter darf nie auslösen
    onLink: c => {
      if (!c) drops.push(c);
    },
  });
  try {
    dev.start();
    await wait(() => dev.connected);
    await pause(500);
    assert.equal(dev.connected, true);
    assert.equal(drops.length, 0);
  } finally {
    await dev.stop();
    await esp.close();
  }
});

test('Konfiguration: Messwert-Wächter 120 s, 0 schaltet ab, unter 60 s abgelehnt', () => {
  const env = {SENSOR_URL: 'http://192.0.2.10', FAN_URL: 'http://192.0.2.11'};
  assert.equal(loadConfig({env, file: null}).esp.stateWatchdogSeconds, 120);
  assert.equal(
    loadConfig({env: {...env, ESP_STATE_WATCHDOG_SECONDS: '0'}, file: null}).esp.stateWatchdogSeconds,
    0,
  );
  assert.equal(
    loadConfig({env: {...env, ESP_STATE_WATCHDOG_SECONDS: '300'}, file: null}).esp.stateWatchdogSeconds,
    300,
  );
  assert.throws(
    () => loadConfig({env: {...env, ESP_STATE_WATCHDOG_SECONDS: '30'}, file: null}),
    /stateWatchdogSeconds.*60 bis 900 oder 0 = aus/s,
  );
});

test('ESP hängt (nur Pings): eigener Hinweis, kein WLAN-Abbruch, kein WLAN-Kontext im Log', () => {
  const {store, notes, find, at} = rig();
  store.ingest('sensor', 'sensorWifi', {value: -86}, at());
  store.setLink('sensor', {connected: false, error: STALE_ERROR});
  assert.ok(notes.at(-1).text.endsWith(STALE_ERROR), 'ohne „(WLAN zuletzt …)“');
  store.setLink('sensor', {connected: true});
  const s = store.snapshot(at()).devices.sensorstation;
  assert.equal(s.drops30m, 0);
  assert.equal(s.hangs3h, 1);
  assert.equal(find('sensor-hang')?.tone, 'info');
  assert.match(find('sensor-hang')?.detail ?? '', /kein WLAN-Problem/);
  store.setLink('sensor', {connected: false, error: STALE_ERROR});
  store.setLink('sensor', {connected: true});
  assert.equal(find('sensor-hang')?.tone, 'warn');
});

test('Absturz als Neustartgrund: keine doppelten Ratschläge', () => {
  const {store, find, advance, at} = rig();
  store.ingest('sensor', 'resetReason', {state: 'Task Watchdog'}, at());
  for (const up of [800, 2, 900, 3]) {
    store.ingest('sensor', 'sensorUptime', {value: up}, at());
    advance(600);
  }
  const fixes = find('sensor-restarts')?.fixes ?? [];
  assert.equal(fixes.filter(f => /Firmware/.test(f)).length, 1);
  assert.equal(new Set(fixes).size, fixes.length);
});

test('Neustartgrund eines getrennten ESP wird nicht als aktuell angezeigt', () => {
  const {store, at} = rig();
  store.ingest('sensor', 'resetReason', {state: 'Brownout'}, at());
  store.setLink('sensor', {connected: false, error: 'Keine Antwort (Zeitüberschreitung)'});
  assert.equal(store.snapshot(at()).devices.sensorstation.resetReason, null);
});

test('Wiederholte Stufentaste: Zeitpunkt des erfolgreichen Versuchs zählt', async () => {
  const now = Date.parse('2026-11-13T18:00:00Z');
  let mono = 1000;
  const store = new TelemetryStore({clock: () => now});
  store.setLink('fan', {connected: true});
  let fail = 1;
  const fan = {
    async press() {
      if (fail-- > 0) {
        mono += 7000; // Zeitüberschreitung + Pause
        throw Object.assign(new Error('Keine Antwort (Zeitüberschreitung)'), {retryable: true});
      }
      return true;
    },
  };
  const c = new FanController({store, fan, clock: () => now, mono: () => mono, pressRetryMs: 1});
  assert.equal((await c.execute('manual_2')).code, 202);
  assert.equal(c.view().lastCommandTime, new Date(now + 7000).toISOString());
});
