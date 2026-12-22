// 2.2: Verbindungsdiagnose – Ursache und Abhilfe aus den Werten, die SMART RAD wirklich hat.
// Die Fälle stammen aus der Hütte (11.11.2026): schwaches WLAN, Sensorstation reißt ab, Trainer bei
// Zwift per Bluetooth (weil Home Assistant den WLAN-Zugang des Trainers belegt hatte).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {TelemetryStore} from '../src/store.js';
import {diagnose, parseBleStatus} from '../src/diagnosis.js';
import {listenWithRetry} from '../src/listen.js';

function rig() {
  let now = Date.parse('2026-11-11T19:05:00Z');
  const store = new TelemetryStore({clock: () => now});
  const notes = [];
  store.onEvent(e => notes.push(e));
  store.setLink('sensor', {connected: true});
  store.setLink('fan', {connected: true});
  const advance = (/** @type {number} */ s) => (now += s * 1000);
  const ids = () => diagnose(store, now).map(p => p.id);
  const find = (/** @type {string} */ id) => diagnose(store, now).find(p => p.id === id);
  return {store, notes, advance, ids, find, at: () => now};
}

test('Status der Bluetooth-Slots wird gelesen', () => {
  assert.deepEqual(parseBleStatus('abgelehnt:3'), {code: 'abgelehnt', fails: 3});
  assert.deepEqual(parseBleStatus('sucht'), {code: 'sucht', fails: 0});
  assert.equal(parseBleStatus('quatsch'), null);
  assert.equal(parseBleStatus(null), null);
});

test('alles in Ordnung: keine Probleme', () => {
  const {store, ids, at} = rig();
  store.ingest('sensor', 'sensorWifi', {value: -60}, at());
  store.ingest('sensor', 'trainerStatus', {state: 'verbunden'}, at());
  store.ingest('sensor', 'power', {value: 150}, at());
  store.ingest('sensor', 'heartRate', {value: 120}, at());
  assert.deepEqual(ids(), []);
});

test('Trainer lehnt ab: Hinweis auf Zwift per WLAN und die Home-Assistant-Integration', () => {
  const {store, find, notes, at} = rig();
  store.ingest('sensor', 'trainerStatus', {state: 'verbinde'}, at());
  store.ingest('sensor', 'trainerStatus', {state: 'abgelehnt:3'}, at());
  const p = find('trainer-refused');
  assert.ok(p);
  assert.equal(p.tone, 'warn');
  assert.match(p.title, /lehnt die Bluetooth-Verbindung ab \(3 Versuche\)/);
  assert.match(p.fixes[0], /Zwift .* per WLAN/);
  assert.match(p.fixes[1], /höchstens 3 Bluetooth-Verbindungen/);
  assert.match(p.fixes[2], /Home Assistant/);
  assert.ok(
    notes.some(n => /Smart-Trainer lehnt die Bluetooth-Verbindung ab/.test(n.text) && n.tone === 'warn'),
  );
  assert.match(store.readiness(at()).kickr.reason, /lehnt Bluetooth ab – vermutlich schon mit Zwift/);
});

test('Trainer nicht gefunden: ohne Fahrt nur Hinweis, mit Puls (jemand fährt) eine Störung', () => {
  const {store, find, at} = rig();
  store.ingest('sensor', 'trainerStatus', {state: 'sucht'}, at());
  assert.equal(find('trainer-missing')?.tone, 'info');
  assert.match(find('trainer-missing')?.detail ?? '', /Normal, wenn er aus ist/);
  store.ingest('sensor', 'heartRate', {value: 130}, at());
  assert.equal(find('trainer-missing')?.tone, 'warn');
  assert.match(find('trainer-missing')?.detail ?? '', /obwohl gefahren wird/);
});

test('alte Firmware ohne Status: trotzdem ein Hinweis, plus Empfehlung zum Flashen', () => {
  const {find} = rig();
  const p = find('trainer-missing');
  assert.ok(p);
  assert.ok(p.fixes.some(f => /Firmware ab SMART RAD 2\.2/.test(f)));
});

test('schwaches WLAN und häufige Abbrüche: Ursache WLAN, mit Signal im Log', () => {
  const {store, find, notes, advance, at} = rig();
  store.ingest('sensor', 'sensorWifi', {value: -86}, at());
  assert.match(find('sensor-wifi')?.title ?? '', /WLAN der Sensorstation schwach \(-86 dBm\)/);
  for (let i = 0; i < 3; i++) {
    store.setLink('sensor', {connected: false, error: 'Keine Antwort (Zeitüberschreitung)'});
    advance(20);
    store.setLink('sensor', {connected: true});
    advance(60);
  }
  const p = find('sensor-unstable');
  assert.ok(p, 'drei Abbrüche in 30 min');
  assert.match(p.title, /3× in 30 min/);
  assert.match(p.detail, /-86 dBm zu schwach/);
  assert.equal(find('sensor-wifi'), undefined, 'nicht doppelt melden');
  const last = notes.filter(n => /getrennt/.test(n.text)).at(-1);
  assert.match(last.text, /WLAN zuletzt -86 dBm, 3× in 30 min/);
  advance(31 * 60);
  assert.equal(find('sensor-unstable'), undefined, 'nach 30 min ohne Abbruch vergessen');
});

test('Sensorstation offline ist ein Fehler, steht vorne', () => {
  const {store, ids, at} = rig();
  store.ingest('sensor', 'trainerStatus', {state: 'abgelehnt:3'}, at());
  store.setLink('sensor', {connected: false, error: 'Keine Antwort (Zeitüberschreitung)'});
  assert.equal(ids()[0], 'sensor-offline');
  assert.ok(!ids().includes('trainer-refused'), 'ohne Sensorstation weiß man über den Trainer nichts');
});

test('Neustarts der Sensorstation: Speicher im Log, Hinweis ab 2 in 3 h', () => {
  const {store, find, notes, advance, at} = rig();
  store.ingest('sensor', 'sensorHeap', {value: 41388}, at());
  for (const up of [500, 2, 900, 3]) {
    store.ingest('sensor', 'sensorUptime', {value: up}, at());
    advance(600);
  }
  assert.ok(notes.some(n => n.text === 'Sensorstation wurde neu gestartet (freier Speicher zuvor 40 kB)'));
  const p = find('sensor-restarts');
  assert.ok(p);
  assert.match(p.title, /2× in 3 h/);
  assert.match(p.fixes[0], /Firmware ab SMART RAD 2\.2/);
});

test('Pulsgurt: abgelehnt und nicht gefunden', () => {
  const {store, find, at} = rig();
  store.ingest('sensor', 'hrStatus', {state: 'abgelehnt:3'}, at());
  assert.match(find('hr-refused')?.detail ?? '', /nur eine Bluetooth-Verbindung/);
  store.ingest('sensor', 'hrStatus', {state: 'sucht'}, at());
  assert.equal(find('hr-missing')?.tone, 'info');
});

test('Pulsgurt verbunden, aber stumm: eigene Ursache, beim Treten eine Störung', () => {
  const {store, find, advance, at} = rig();
  store.ingest('sensor', 'hrStatus', {state: 'verbunden'}, at());
  assert.equal(find('hr-silent')?.tone, 'info');
  assert.equal(find('hr-missing'), undefined);
  advance(1);
  store.ingest('sensor', 'power', {value: 150}, at());
  assert.equal(find('hr-silent')?.tone, 'warn');
  assert.match(find('hr-silent')?.title ?? '', /verbunden, sendet aber keinen Puls/);
});

test('Pulsausfall beim Treten steht einmal im Protokoll, das Ende mit Dauer', () => {
  const {store, notes, advance, at} = rig();
  store.ingest('sensor', 'hrStatus', {state: 'verbunden'}, at());
  const ride = (/** @type {number} */ s, /** @type {boolean} */ pulse) => {
    for (let i = 0; i < s; i++) {
      advance(1);
      store.ingest('sensor', 'power', {value: 150}, at());
      if (pulse) store.ingest('sensor', 'heartRate', {value: 130}, at());
      store.tick(at());
    }
  };
  const pulse = () => notes.map(n => n.text).filter(x => /Puls /.test(x));
  ride(20, true);
  ride(20, false);
  ride(5, true);
  assert.deepEqual(pulse(), [], 'kurze Aussetzer sind kein Ereignis');
  ride(300, false);
  assert.equal(pulse().length, 1);
  assert.match(pulse()[0], /liefert keinen Puls mehr – verbunden, aber stumm/);
  ride(3, true);
  assert.equal(pulse().length, 2);
  assert.match(pulse()[1], /Puls wieder da nach 5 min/);
  // Nächste Fahrt am selben Tag ohne Gurt: keine Lücke dieser Fahrt.
  advance(3 * 3600);
  ride(60, false);
  assert.equal(pulse().length, 2);
});

test('Statuswechsel im Protokoll: verbunden, Abbruch – aber kein Rauschen beim Suchen', () => {
  const {store, notes, at} = rig();
  const before = notes.length;
  store.ingest('sensor', 'trainerStatus', {state: 'sucht'}, at());
  store.ingest('sensor', 'trainerStatus', {state: 'verbinde'}, at());
  assert.equal(notes.length, before, 'Suchen und Verbinden sind kein Ereignis');
  store.ingest('sensor', 'trainerStatus', {state: 'verbunden'}, at());
  store.ingest('sensor', 'trainerStatus', {state: 'sucht'}, at());
  assert.deepEqual(
    notes.slice(before).map(n => n.text),
    ['Smart-Trainer per Bluetooth verbunden', 'Smart-Trainer getrennt – sendet kein Bluetooth-Signal mehr'],
  );
});

test('Snapshot enthält Diagnose und Verbindungszähler', () => {
  const {store, at} = rig();
  const s = store.snapshot(at());
  assert.ok(Array.isArray(s.diagnosis));
  assert.equal(s.devices.sensorstation.drops30m, 0);
  assert.equal(s.devices.sensorstation.restarts3h, 0);
});

test('Start vor dem Netzwerk: EADDRNOTAVAIL wird abgewartet statt abzustürzen', async () => {
  const server = createServer();
  const real = server.listen.bind(server);
  let calls = 0;
  const retries = [];
  // Die ersten zwei Versuche scheitern wie beim Systemstart (Adresse noch nicht per DHCP da).
  server.listen = /** @type {any} */ (
    (/** @type {number} */ port, /** @type {string} */ host) => {
      calls++;
      if (calls <= 2) {
        const err = Object.assign(new Error('listen EADDRNOTAVAIL'), {code: 'EADDRNOTAVAIL'});
        setImmediate(() => server.emit('error', err));
        return server;
      }
      return real(port, host);
    }
  );
  await listenWithRetry(server, 0, '127.0.0.1', {delayMs: 5, onRetry: a => retries.push(a)});
  assert.equal(calls, 3);
  assert.deepEqual(retries, [1, 2]);
  await new Promise(r => server.close(r));
});

test('Start: andere Fehler (Port belegt) werden nicht endlos wiederholt', async () => {
  const blocker = createServer();
  await new Promise(r => blocker.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (blocker.address()).port;
  const server = createServer();
  await assert.rejects(listenWithRetry(server, port, '127.0.0.1', {delayMs: 5}), {code: 'EADDRINUSE'});
  await new Promise(r => blocker.close(r));
});
