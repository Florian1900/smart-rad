// 3.3: Smart Auto im FanController – Freigabe, Ein/Aus (autoPower), Simulation ohne Funk, Vorrang, Neustart.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TelemetryStore} from '../src/store.js';
import {
  FanController,
  SHADOW_MINUTES_REQUIRED,
  BOOST_MS,
  AUTO_ARM_SECONDS,
  AUTO_DISARM_SECONDS,
  POWER_GAP_MS,
  POWER_DWELL_MS,
  POWER_MAX_PER_HOUR,
  loadSmart,
} from '../src/control.js';
import {compareRide, smartPolicy, runPolicy} from '../src/replay.js';

const dir = mkdtempSync(join(tmpdir(), 'smart-'));
test.after(() => rmSync(dir, {recursive: true, force: true}));
let n = 0;
const POWER = 'Power umschalten';
/** Wie server.js: Smart Auto frei, Selbststart; autoPower ist Standard. */
const PROD = {released: true, algorithm: /** @type {'smart'} */ ('smart'), autoArm: true};
const powers = (/** @type {string[]} */ p) => p.filter(x => x === POWER).length;

/**
 * @param {{file?: string, ftp?: number, smartDefaults?: object, failPower?: boolean}} [o]
 */
function rig({file = join(dir, `s${n++}.json`), ftp = 250, smartDefaults = {}, failPower = false} = {}) {
  let now = Date.parse('2026-12-17T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  const presses = [];
  /** alle Versuche, auch fehlgeschlagene */
  const calls = [];
  const fan = {
    failPower,
    async press(name) {
      calls.push(name);
      if (name === POWER && this.failPower)
        throw Object.assign(new Error('Keine Antwort (Zeitüberschreitung)'), {retryable: true});
      presses.push(name);
      return true;
    },
  };
  const make = () =>
    new FanController({
      store,
      fan,
      clock: () => now,
      settingsFile: file,
      athlete: () => ({ftp}),
      smartDefaults,
      powerSettleMs: 0,
    });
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
    await c.idle();
    await new Promise(r => setImmediate(r));
  };
  return {
    store,
    get c() {
      return c;
    },
    fan,
    presses,
    calls,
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

test('Smart Auto, Lüfter aus: Aufwärmen ohne Wind, dann schaltet die Automatik selbst ein – Power und Stufe in einem Auftrag', async () => {
  const r = rig();
  await release(r);
  r.presses.length = 0;
  const events = [];
  r.c.onRecord = (a, s) => events.push(`${a}: ${s}`);
  assert.equal(r.c.view().smart.autoPower, true, 'Standard: Automatik schaltet selbst');
  assert.equal((await r.c.execute('auto_start', 'FAN_OFF')).code, 202);
  await r.ride(3 * 60, {power: 160, temp: 14});
  assert.equal(r.c.view().smart.phase, 'Aufwärmen ohne Wind');
  assert.equal(r.presses.length, 0, 'während des Aufwärmens kein Funk');
  await r.ride(15 * 60, {power: 230, temp: 14});
  const v = r.c.view();
  assert.equal(v.smart.recommendation, null, 'keine Empfehlung – die Automatik schaltet selbst');
  assert.equal(v.smart.fanPower, 'an');
  assert.equal(v.smart.fanPowerSource, 'Automatik');
  assert.equal(typeof v.smart.fanPowerAt, 'string');
  assert.equal(r.presses[0], POWER);
  assert.match(r.presses[1], /^Stufe /, 'gleich danach die Stufe');
  assert.equal(powers(r.presses), 1, 'genau ein Power-Druck');
  assert.ok(
    events.some(e => /^auto_power_on: Funkstation hat gesendet \(.*aufgewärmt/.test(e)),
    events.join('\n'),
  );
  assert.equal(loadSmart(r.file).fan?.power, 'an', 'gespeichert');
});

test('Lüfter an, Smart Auto will Aus: erst nach 2 min „Aus“ ausschalten – nie in einer Datenlücke', async () => {
  const r = rig();
  await release(r);
  r.presses.length = 0;
  await r.c.execute('auto_start', 'FAN_ON');
  await r.ride(20, {power: 120, temp: 12});
  // Datenlücke: nichts schalten, keine Empfehlung, die Aus-Wartezeit beginnt danach neu.
  await r.ride(100, {power: null, hr: null, temp: 12});
  assert.equal(r.c.view().smart.phase, 'Datenlücke');
  assert.equal(r.c.view().smart.recommendation, null);
  await r.ride(100, {power: 120, temp: 12});
  assert.equal(r.c.view().smart.phase, 'Aufwärmen ohne Wind');
  assert.equal(powers(r.presses), 0, 'noch keine 2 min „Aus“ am Stück');
  assert.match(r.c.view().phase, /^Lüfter aus in \d+ s$/);
  await r.ride(30, {power: 120, temp: 12});
  assert.deepEqual(r.presses, [POWER], 'ausgeschaltet, keine Stufe hinterher');
  assert.equal(r.c.view().smart.fanPower, 'aus');
  assert.ok(r.c.log.some(e => e.action === 'auto_power_off'));
});

test('Ohne autoPower: nur Empfehlung, Klick mit Bestätigung – Doppelklick schaltet nur einmal', async () => {
  const r = rig();
  await release(r);
  assert.equal(r.c.setAutoPower('ja').code, 400);
  assert.equal(r.c.setAutoPower(false).code, 202);
  assert.equal(loadSmart(r.file).autoPower, false, 'gespeichert');
  assert.equal(r.restart().view().smart.autoPower, false, 'übersteht einen Neustart');
  r.presses.length = 0;
  await r.c.execute('auto_start', 'FAN_OFF');
  await r.ride(18 * 60, {power: 230, temp: 14});
  assert.equal(r.c.view().smart.recommendation?.kind, 'power_on', r.c.view().smart.reason);
  assert.equal(r.presses.length, 0, 'ohne autoPower nie selbst');
  assert.equal((await r.c.execute('fan_power_on')).code, 400, 'Klick braucht Bestätigung');
  const both = await Promise.all([
    r.c.execute('fan_power_on', 'POWER_TOGGLE'),
    r.c.execute('fan_power_on', 'POWER_TOGGLE'),
  ]);
  assert.deepEqual(both.map(x => x.code).sort(), [202, 409], 'zweiter Klick abgelehnt');
  assert.equal(r.presses[0], POWER);
  assert.match(r.presses[1] ?? '', /^Stufe /, 'Klick: Power und Stufe in einem Auftrag');
  await r.ride(3, {power: 230, temp: 14});
  assert.equal(powers(r.presses), 1);
  assert.equal(r.c.view().smart.fanPower, 'an');
  assert.equal(r.c.view().smart.fanPowerSource, 'Nutzer');
  assert.equal((await r.c.execute('fan_power_on', 'POWER_TOGGLE')).code, 409, 'keine Empfehlung mehr');
  // Manuelles Power: nicht zweimal kurz hintereinander.
  assert.equal((await r.c.execute('toggle_power', 'POWER_TOGGLE')).code, 409, 'Power gerade erst gesendet');
  await r.ride(10, {power: 230, temp: 14});
  assert.equal((await r.c.execute('toggle_power', 'POWER_TOGGLE')).code, 202);
  assert.equal(r.c.mode, 'Manuell');
  assert.equal(r.c.view().smart.fanPower, 'aus', 'bekannt an → aus');
  assert.equal((await r.c.execute('toggle_power', 'POWER_TOGGLE')).code, 409, 'Doppelklick');
  assert.equal(powers(r.presses), 2);
});

test('Simulation: schaltet nur rechnerisch, sendet nie und ändert den echten Zustand nicht', async () => {
  const r = rig();
  await release(r);
  r.presses.length = 0;
  await r.c.execute('simulation_start', 'FAN_OFF');
  await r.ride(25 * 60, {power: 260, temp: 24});
  const v = r.c.view();
  assert.equal(v.smart.fanPower, 'an', 'rechnerisch eingeschaltet');
  assert.equal(v.smart.fanPowerSource, 'Annahme');
  assert.ok(v.simLevel?.startsWith('Stufe'), v.simLevel);
  assert.ok(r.c.log.some(e => e.action === 'auto_power_on' && /^Simulation: würde Power/.test(e.status)));
  assert.equal(r.presses.length, 0);
  assert.equal(r.c.fanPower, 'unbekannt', 'echter Zustand bleibt');
  assert.equal(loadSmart(r.file).fan, null, 'nichts gespeichert');
  // Ohne autoPower: Empfehlung, der Klick rechnet nur.
  await r.c.execute('auto_stop');
  assert.equal(r.c.setAutoPower(false).code, 202);
  await r.ride(6 * 60, {power: 0, temp: 24});
  await r.c.execute('simulation_start', 'FAN_OFF');
  await r.ride(25 * 60, {power: 260, temp: 24});
  assert.equal(r.c.view().smart.recommendation?.kind, 'power_on');
  assert.equal((await r.c.execute('fan_power_on', 'POWER_TOGGLE')).code, 202);
  await r.ride(5 * 60, {power: 260, temp: 24});
  assert.ok(r.c.view().simLevel?.startsWith('Stufe'), r.c.view().simLevel);
  assert.equal(r.presses.length, 0);
});

test('An/Aus übersteht einen Neustart: Fahrtende schaltet aus, die nächste Fahrt wieder ein', async () => {
  const r = rig({smartDefaults: PROD});
  assert.equal(r.c.view().smart.fanPower, 'unbekannt');
  assert.equal((await r.c.execute('fan_state_off')).code, 202);
  await r.ride(20 * 60, {power: 230, temp: 22});
  assert.equal(r.c.mode, 'Automatik', 'Selbststart');
  assert.equal(powers(r.presses), 1, 'nach dem Aufwärmen selbst eingeschaltet');
  await r.ride(AUTO_DISARM_SECONDS + 10, {power: 0, temp: 22});
  assert.equal(r.c.mode, 'Manuell', 'Selbst-Stopp');
  assert.equal(powers(r.presses), 2, 'Fahrt vorbei → ausgeschaltet');
  assert.equal(r.c.view().smart.fanPower, 'aus');
  const c2 = r.restart();
  assert.equal(c2.view().smart.fanPower, 'aus', 'nach Neustart bekannt');
  assert.equal(c2.view().smart.fanPowerSource, 'Automatik');
  r.presses.length = 0;
  await r.ride(20 * 60, {power: 230, temp: 22});
  assert.equal(c2.mode, 'Automatik');
  assert.equal(r.presses[0], POWER, 'nächste Fahrt: wieder selbst eingeschaltet');
  assert.match(r.presses[1], /^Stufe /);
  assert.equal(powers(r.presses), 1);
});

test('Produktions-Standard: Neustart mitten in der Fahrt – Zustand bleibt, Selbststart läuft wieder an, kein Power', async () => {
  const r = rig({smartDefaults: PROD});
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 230, temp: 22});
  assert.equal(r.c.mode, 'Automatik');
  assert.equal((await r.c.execute('fan_state_on')).code, 202);
  assert.equal(r.c.mode, 'Automatik', 'die Angabe ist kein Eingriff');
  await r.ride(15 * 60, {power: 230, temp: 22});
  const before = powers(r.presses);
  const c2 = r.restart();
  assert.equal(c2.view().mode, 'Manuell', 'direkt nach dem Neustart');
  assert.equal(c2.view().smart.fanPower, 'an');
  await r.ride(AUTO_ARM_SECONDS + 2, {power: 230, temp: 22});
  assert.equal(c2.mode, 'Automatik', 'nicht gesperrt → Selbststart');
  await r.ride(5 * 60, {power: 230, temp: 22});
  assert.equal(powers(r.presses), before, 'Lüfter ist an, Smart Auto will Wind – kein Power');
  // Ohne Selbststart (alte Installationen, Tests): nach dem Neustart bleibt es bei Manuell.
  const plain = rig();
  await release(plain);
  await plain.c.execute('auto_start', 'FAN_ON');
  await plain.ride(10 * 60, {power: 230, temp: 22});
  assert.equal(plain.restart().view().mode, 'Manuell');
  plain.presses.length = 0;
  await plain.ride(5 * 60, {power: 230, temp: 22});
  assert.equal(plain.presses.length, 0);
});

test('Lüfterzustand unbekannt: nie Power, nur Stufen – „Lüfter ist aus“ lässt die Automatik einschalten', async () => {
  const r = rig({smartDefaults: PROD});
  await r.ride(20 * 60, {power: 230, temp: 24});
  assert.equal(r.c.mode, 'Automatik');
  assert.ok(r.presses.length > 0, 'Stufen werden gesendet');
  assert.equal(powers(r.presses), 0);
  assert.match(r.c.view().reason, /Lüfterzustand unbekannt/);
  assert.equal(r.c.view().smart.recommendation, null);
  assert.equal((await r.c.execute('fan_state_off')).code, 202);
  assert.ok(r.c.log.some(e => e.action === 'fan_state_off' && /Lüfter ist aus/.test(e.status)));
  await r.ride(2, {power: 230, temp: 24});
  assert.equal(powers(r.presses), 1, 'sofort eingeschaltet');
  assert.equal(r.c.view().smart.fanPower, 'an');
  // Am Fahrtende mit unbekanntem Zustand: nichts.
  assert.equal((await r.c.execute('fan_state_on')).code, 202);
  r.c.setFanPower('unbekannt', 'Nutzer');
  await r.ride(AUTO_DISARM_SECONDS + 10, {power: 0, temp: 24});
  assert.equal(r.c.mode, 'Manuell');
  assert.equal(powers(r.presses), 1, 'unbekannt → am Fahrtende kein Power');
});

test('Power mit Zeitüberschreitung: Zustand unbekannt, nie wiederholt; neuer Versuch erst nach Angabe und Mindestabstand', async () => {
  const r = rig({failPower: true});
  await release(r);
  await r.c.execute('auto_start', 'FAN_OFF');
  for (let i = 0; i < 120 && powers(r.calls) === 0; i++) await r.ride(5, {power: 230, temp: 24});
  assert.equal(powers(r.calls), 1, 'Automatik hat eingeschaltet');
  await r.ride(30, {power: 230, temp: 24});
  assert.equal(powers(r.calls), 1, 'ein Versuch, keine Wiederholung');
  assert.equal(r.c.view().smart.fanPower, 'unbekannt');
  assert.ok(r.c.log.some(e => /Lüfterzustand jetzt unbekannt/.test(e.status)));
  assert.ok(
    r.presses.some(p => p.startsWith('Stufe')),
    'bei unbekannt: Stufen',
  );
  r.fan.failPower = false;
  const t0 = r.calls.length;
  await r.c.execute('fan_state_off');
  await r.ride(20, {power: 230, temp: 24});
  assert.equal(
    powers(r.calls.slice(t0)),
    0,
    `Mindestabstand ${POWER_GAP_MS / 1000} s nach dem letzten Versuch`,
  );
  assert.match(r.c.view().phase, /^Lüfter an in \d+ s$/);
  await r.ride(POWER_GAP_MS / 1000, {power: 230, temp: 24});
  assert.equal(powers(r.calls.slice(t0)), 1);
  assert.equal(r.c.view().smart.fanPower, 'an');
});

test('Entprellung (Klassisch): Mindestzeit, höchstens 4 Umschaltungen je Stunde – darüber nur Empfehlung', async () => {
  const r = rig();
  await r.ride(20, {power: 230, temp: 22});
  assert.equal(r.c.algorithm, 'klassisch');
  assert.equal(
    (await r.c.execute('auto_start', 'FAN_OFF')).code,
    202,
    'mit autoPower darf Klassisch aus starten',
  );
  await r.ride(2, {power: 230, temp: 22});
  assert.equal(r.presses[0], POWER, 'bekannt aus → eingeschaltet');
  assert.match(r.presses[1], /^Stufe /);
  for (let i = 2; i <= POWER_MAX_PER_HOUR; i++) {
    await r.c.execute('fan_state_off'); // z. B. am Gerät ausgeschaltet
    await r.ride(60, {power: 230, temp: 22});
    assert.equal(powers(r.presses), i - 1, `Mindestzeit ${POWER_DWELL_MS / 60000} min`);
    assert.match(r.c.view().phase, /^Lüfter an in \d+ s$/);
    await r.ride(POWER_DWELL_MS / 1000 - 60 + 5, {power: 230, temp: 22});
    assert.equal(powers(r.presses), i);
  }
  await r.c.execute('fan_state_off');
  await r.ride(POWER_DWELL_MS / 1000 + 5, {power: 230, temp: 22});
  assert.equal(powers(r.presses), POWER_MAX_PER_HOUR, 'Höchstzahl erreicht');
  assert.equal(r.c.view().smart.recommendation?.kind, 'power_on', 'nur noch Empfehlung');
  assert.equal(
    r.c.log.filter(e => /nicht geschaltet: .*4× in 1 h/.test(e.status)).length,
    1,
    'einmal notiert',
  );
  assert.equal((await r.c.execute('fan_power_on', 'POWER_TOGGLE')).code, 202, 'Klick geht');
  assert.equal(powers(r.presses), POWER_MAX_PER_HOUR + 1);
});

test('Klassisch: schaltet bei bekanntem „aus“ ein, aber nur am Fahrtende aus', async () => {
  const r = rig();
  await r.ride(20, {power: 230, temp: 22});
  await r.c.execute('auto_start', 'FAN_ON');
  await r.ride(10 * 60, {power: 230, temp: 22});
  await r.ride(AUTO_DISARM_SECONDS - 10, {power: 0, temp: 22});
  assert.equal(powers(r.presses), 0, 'Klassisch will nie Aus');
  await r.ride(20, {power: 0, temp: 22});
  assert.equal(powers(r.presses), 1, 'Fahrt vorbei → aus');
  assert.equal(r.c.view().smart.fanPower, 'aus');
  assert.equal(r.c.mode, 'Automatik', 'vom Nutzer freigegeben: läuft weiter');
  await r.ride(4 * 60, {power: 0, temp: 22});
  assert.equal(powers(r.presses), 1, 'ohne Fahrt bleibt er aus');
  await r.ride(5, {power: 230, temp: 22});
  assert.equal(powers(r.presses), 2, 'nächste Fahrt: wieder an');
});

test('Boost bei „aus“ schaltet ohne Bestätigung ein; bei „unbekannt“ nur höchste Stufe mit Bestätigung', async () => {
  const r = rig();
  await release(r);
  r.presses.length = 0;
  await r.c.execute('auto_start', 'FAN_OFF');
  await r.ride(60, {power: 120, temp: 12});
  assert.equal(r.presses.length, 0, 'Aufwärmen');
  assert.equal((await r.c.execute('boost_start')).code, 202);
  await r.ride(2, {power: 120, temp: 12});
  assert.deepEqual(r.presses, [POWER, 'Stufe III']);
  const u = rig({smartDefaults: PROD});
  await u.ride(AUTO_ARM_SECONDS + 2, {power: 120, temp: 12});
  assert.equal(u.c.mode, 'Automatik');
  assert.equal((await u.c.execute('boost_start')).code, 400, 'unbekannt: bestätigen');
  assert.equal((await u.c.execute('boost_start', 'BOOST')).code, 202);
  await u.ride(2, {power: 120, temp: 12});
  assert.deepEqual(u.presses, ['Stufe III'], 'kein Power');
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

test('Algorithmuswahl rollt bei Speicherfehler zurück', async () => {
  const blocker = join(dir, `blocker${n++}`);
  writeFileSync(blocker, 'keine Ordner');
  const r = rig({file: join(blocker, 'control.json')});
  await r.c.execute('simulation_start');
  await r.ride(SHADOW_MINUTES_REQUIRED * 60 + 60, {power: 200, temp: 20});
  await r.c.execute('auto_stop');
  const res = await r.c.execute('algorithm_smart', 'SMART_AUTO');
  assert.equal(res.code, 500);
  assert.equal(r.c.smartConf.released, false, 'Freigabe nicht halb übernommen');
  assert.equal(r.c.algorithm, 'klassisch');
  r.c.smartConf.released = true;
  r.c.smartConf.algorithm = 'smart';
  assert.equal((await r.c.execute('algorithm_classic')).code, 500);
  assert.equal(r.c.algorithm, 'smart');
  assert.equal(r.c.setAutoPower(false).code, 500);
  assert.equal(r.c.view().smart.autoPower, true, 'autoPower zurückgerollt');
});

test('Ohne autoPower: Empfehlung verschwindet in einer Datenlücke', async () => {
  const r = rig();
  await release(r);
  r.c.setAutoPower(false);
  await r.c.execute('auto_start', 'FAN_ON');
  await r.ride(30, {power: 120, temp: 12});
  assert.equal(r.c.view().smart.recommendation?.kind, 'power_off', 'Aufwärmen ohne Wind');
  await r.ride(10, {power: null, hr: null, temp: 12});
  assert.equal(r.c.view().smart.phase, 'Datenlücke');
  assert.equal(r.c.view().smart.recommendation, null, 'keine Empfehlung aus veralteten Werten');
  assert.equal((await r.c.execute('fan_power_off', 'POWER_TOGGLE')).code, 409);
  assert.equal(r.presses.length, 0);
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

test('„Jetzt Kühlung anfordern“ beendet das Aufwärmen – bei Lüfter aus schaltet die Automatik ein', async () => {
  const r = rig();
  await release(r);
  r.presses.length = 0;
  await r.c.execute('auto_start', 'FAN_OFF');
  await r.ride(60, {power: 120, temp: 12});
  assert.equal(r.c.view().smart.phase, 'Aufwärmen ohne Wind');
  assert.equal((await r.c.execute('cooling_now')).code, 202);
  await r.ride(2, {power: 120, temp: 12});
  assert.equal(r.c.view().smart.level, 'Stufe I');
  assert.deepEqual(r.presses, [POWER, 'Stufe I']);
  await r.c.execute('auto_stop');
  assert.equal((await r.c.execute('cooling_now')).code, 409);
});
