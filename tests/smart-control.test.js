// 3.3: Smart Auto im FanController – Freigabe, Power nur per Klick, Simulation ohne Funk, Vorrang, Neustart.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TelemetryStore} from '../src/store.js';
import {FanController, SHADOW_MINUTES_REQUIRED, BOOST_MS, loadSmart} from '../src/control.js';
import {compareRide, smartPolicy, runPolicy} from '../src/replay.js';

const dir = mkdtempSync(join(tmpdir(), 'smart-'));
test.after(() => rmSync(dir, {recursive: true, force: true}));
let n = 0;

function rig({file = join(dir, `s${n++}.json`), ftp = 250} = {}) {
  let now = Date.parse('2026-12-17T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  const presses = [];
  const fan = {
    async press(name) {
      presses.push(name);
      return true;
    },
  };
  const make = () =>
    new FanController({store, fan, clock: () => now, settingsFile: file, athlete: () => ({ftp})});
  let c = make();
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.setLink('fan', {connected: true, since: new Date(now).toISOString()});
  let packets = 0;
  const ride = async (seconds, {power = null, hr = null, temp = 20} = {}) => {
    for (let i = 0; i < seconds; i++) {
      if (power !== null) {
        store.ingest('sensor', 'power', {value: power}, now);
        store.ingest('sensor', 'packets', {value: packets++}, now);
      }
      if (hr !== null) store.ingest('sensor', 'heartRate', {value: hr}, now);
      if (temp !== null) store.ingest('sensor', 'temperature', {value: temp}, now);
      store.tick(now);
      c.step(now);
      if (i % 20 === 0) await new Promise(r => setImmediate(r));
      now += 1000;
    }
    await new Promise(r => setImmediate(r));
  };
  return {
    store,
    get c() {
      return c;
    },
    presses,
    ride,
    file,
    restart() {
      c = make();
      return c;
    },
  };
}

/** Schattenminuten sammeln (Klassisch in Simulation) und Smart Auto freigeben. */
async function release(r) {
  await r.c.execute('simulation_start');
  await r.ride(SHADOW_MINUTES_REQUIRED * 60 + 60, {power: 200, temp: 20});
  await r.c.execute('auto_stop');
  const res = await r.c.execute('algorithm_smart', 'SMART_AUTO');
  // Pause > 5 min: die nächste Fahrt beginnt frisch (Aufwärmen), wie im echten Betrieb.
  await r.ride(6 * 60, {power: 0, temp: 20});
  return res;
}

test('Freigabe erst nach Schattenbetrieb und mit Bestätigung; gespeichert über Neustart', async () => {
  const r = rig();
  const early = await r.c.execute('algorithm_smart', 'SMART_AUTO');
  assert.equal(early.code, 409);
  assert.match(early.error, /Schattenbetrieb/);
  await r.c.execute('simulation_start');
  await r.ride(SHADOW_MINUTES_REQUIRED * 60 + 60, {power: 200, temp: 20});
  assert.ok(r.c.view().smart.shadowMinutes >= SHADOW_MINUTES_REQUIRED);
  assert.ok(r.c.view().shadowLevel !== undefined, 'Schatten liefert eine Stufe');
  assert.equal(r.presses.length, 0, 'Simulation sendet nichts');
  await r.c.execute('auto_stop');
  assert.equal((await r.c.execute('algorithm_smart')).code, 400, 'ohne Bestätigung');
  assert.equal((await r.c.execute('algorithm_smart', 'SMART_AUTO')).code, 202);
  assert.equal(r.c.view().algorithm, 'smart');
  assert.equal(r.restart().view().algorithm, 'smart', 'bleibt nach Neustart');
  assert.equal(loadSmart(r.file).released, true);
  assert.equal((await r.c.execute('algorithm_classic')).code, 202);
  assert.equal(r.restart().view().algorithm, 'klassisch');
});

test('Smart Auto: kalter Raum, Lüfter aus → Aufwärmen ohne Wind, dann nur Empfehlung, Power erst per Klick', async () => {
  const r = rig();
  await release(r);
  r.presses.length = 0;
  assert.equal((await r.c.execute('auto_start', 'FAN_OFF')).code, 202);
  await r.ride(3 * 60, {power: 160, temp: 14});
  assert.equal(r.c.view().smart.phase, 'Aufwärmen ohne Wind');
  assert.equal(r.presses.length, 0, 'während des Aufwärmens kein Funk');
  await r.ride(15 * 60, {power: 230, temp: 14});
  const v = r.c.view();
  assert.equal(v.smart.recommendation?.kind, 'power_on', v.smart.reason);
  assert.equal(r.presses.length, 0, 'Automatik drückt nie Power');
  assert.equal((await r.c.execute('fan_power_on')).code, 400, 'Klick braucht Bestätigung');
  assert.equal((await r.c.execute('fan_power_on', 'POWER_TOGGLE')).code, 202);
  assert.deepEqual(r.presses, ['Power umschalten']);
  await r.ride(3, {power: 230, temp: 14});
  assert.ok(r.presses.length >= 2 && r.presses[1] !== 'Power umschalten', 'danach eine Stufe');
  assert.equal(r.presses.filter(p => p === 'Power umschalten').length, 1);
});

test('Smart Auto im Modus Simulation sendet nie etwas – auch nicht beim Klick', async () => {
  const r = rig();
  await release(r);
  r.presses.length = 0;
  await r.c.execute('simulation_start', 'FAN_OFF');
  await r.ride(25 * 60, {power: 260, temp: 24});
  assert.equal(r.c.view().smart.recommendation?.kind, 'power_on');
  assert.equal((await r.c.execute('fan_power_on', 'POWER_TOGGLE')).code, 202);
  await r.ride(5 * 60, {power: 260, temp: 24});
  assert.ok(r.c.view().simLevel?.startsWith('Stufe'), r.c.view().simLevel);
  assert.equal(r.presses.length, 0);
});

test('Neustart der Konsole während der Fahrt: Lüfter „unbekannt“, nie Power', async () => {
  const r = rig();
  await release(r);
  await r.c.execute('auto_start', 'FAN_ON');
  await r.ride(10 * 60, {power: 230, temp: 22});
  const c2 = r.restart();
  assert.equal(c2.view().smart.fanPower, 'unbekannt');
  assert.equal(c2.view().mode, 'Manuell', 'nach Neustart keine Automatik ohne Freigabe');
  r.presses.length = 0;
  await r.ride(5 * 60, {power: 40, temp: 12});
  assert.ok(!r.presses.includes('Power umschalten'));
});

test('Vorrang: Manuell > Boost > Automatik; Boost läuft ab; Komfort wird mit Kontext notiert', async () => {
  const r = rig();
  await release(r);
  const events = [];
  r.c.onRecord = (a, s) => events.push(`${a}: ${s}`);
  await r.c.execute('auto_start', 'FAN_ON');
  await r.ride(10 * 60, {power: 150, temp: 21});
  assert.equal((await r.c.execute('boost_start')).code, 202);
  await r.ride(5, {power: 150, temp: 21});
  assert.equal(r.c.view().sentLevel, 'Stufe III');
  assert.ok(r.c.view().smart.boostLeftSeconds > 100);
  await r.ride(BOOST_MS / 1000 + 5, {power: 150, temp: 21});
  assert.equal(r.c.view().smart.boostLeftSeconds, 0);
  assert.ok(events.some(e => e.startsWith('boost_end')));
  assert.equal((await r.c.execute('comfort_warm')).code, 202);
  const comfort = events.find(e => e.startsWith('Komfort: zu warm'));
  assert.match(comfort ?? '', /150 W \(60 % FTP\).*Raum 21,0 °C.*Kühlbedarf/);
  assert.ok(r.c.view().smart.comfort?.bias > 0);
  await r.c.execute('auto_stop');
  const before = r.presses.length;
  await r.c.execute('manual_1');
  assert.equal(r.presses.length, before + 1);
  await r.ride(60, {power: 300, temp: 26});
  assert.equal(r.presses.length, before + 1, 'Manuell: Automatik sendet nichts');
  assert.equal((await r.c.execute('boost_start')).code, 409);
});

test('Datenverlust: Smart Auto hält die Stufe und sendet nichts', async () => {
  const r = rig();
  await release(r);
  await r.c.execute('auto_start', 'FAN_ON');
  await r.ride(15 * 60, {power: 240, temp: 22});
  const level = r.c.view().sentLevel,
    count = r.presses.length;
  await r.ride(90, {power: null, hr: null, temp: 22});
  assert.equal(r.c.view().sentLevel, level);
  assert.equal(r.presses.length, count);
});

test('Persönlicher Regler: begrenzt, gespeichert, wirkt in der Wiedergabe', async () => {
  const r = rig();
  assert.equal((await r.c.setPersonalBias(25)).code, 400);
  assert.equal((await r.c.setPersonalBias(10)).code, 202);
  assert.equal(JSON.parse(readFileSync(r.file, 'utf8')).smart.personalBias, 10);
  assert.equal(r.restart().view().smart.personalBias, 10);
  const trace = Array.from({length: 1200}, (_, s) => ({
    at: s * 1000,
    power: 170,
    heartRate: null,
    temperature: 21,
  }));
  const plain = runPolicy(trace, smartPolicy({ftp: 250}));
  const more = runPolicy(trace, smartPolicy({ftp: 250, smart: {personalBias: 15}}));
  assert.ok(/** @type {number} */ (more.at(-1)?.demand) > /** @type {number} */ (plain.at(-1)?.demand));
  const cmp = compareRide({
    trace,
    stored: null,
    current: {
      levels: ['Stufe I', 'Stufe II', 'Stufe III'],
      signals: ['power', 'hr', 'temp'],
      settings: r.c.settings,
    },
    ftp: 250,
  });
  assert.deepEqual(Object.keys(cmp.replay).sort(), ['klassisch', 'smart']);
});

test('„Jetzt Kühlung anfordern“ beendet das Aufwärmen – bei Lüfter aus nur als Empfehlung', async () => {
  const r = rig();
  await release(r);
  r.presses.length = 0;
  await r.c.execute('auto_start', 'FAN_OFF');
  await r.ride(60, {power: 120, temp: 12});
  assert.equal(r.c.view().smart.phase, 'Aufwärmen ohne Wind');
  assert.equal((await r.c.execute('cooling_now')).code, 202);
  await r.ride(2, {power: 120, temp: 12});
  assert.equal(r.c.view().smart.level, 'Stufe I');
  assert.equal(r.c.view().smart.recommendation?.kind, 'power_on');
  assert.equal(r.presses.length, 0, 'kein Power ohne Klick');
  await r.c.execute('auto_stop');
  assert.equal((await r.c.execute('cooling_now')).code, 409);
});
