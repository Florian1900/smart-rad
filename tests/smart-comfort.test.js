// 4.5: „zu kalt/zu warm“ in der Steuerung: wirkt sofort, schaltet nur von einem bekannten Zustand aus, wird
// gemerkt und kann vergessen werden. Dazu: Stromausfall der Funkstation, Klassisch, Einstellungen.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TelemetryStore} from '../src/store.js';
import {
  FanController,
  CLASSIC_COMFORT_MS,
  POWER_MAX_PER_HOUR,
  POWER_CLICK_GUARD_MS,
  WISH_MS,
  loadSmart,
} from '../src/control.js';
import {MIN_RIDES} from '../src/learn.js';
import {routes as smartRoutes, smartBody} from '../src/routes/smart.js';
import {routes as controlRoutes} from '../src/routes/control.js';

const dir = mkdtempSync(join(tmpdir(), 'comfort-'));
test.after(() => rmSync(dir, {recursive: true, force: true}));
let n = 0;
const POWER = 'Power umschalten';
const PROD = {released: true, algorithm: /** @type {'smart'} */ ('smart'), autoArm: true};
const powers = (/** @type {string[]} */ p) => p.filter(x => x === POWER).length;

function rig({file = join(dir, `c${n++}.json`), smartDefaults = /** @type {any} */ (PROD)} = {}) {
  let now = Date.parse('2026-12-21T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  /** @type {string[]} */
  const presses = [];
  const fan = {
    fail: false,
    async press(/** @type {string} */ name) {
      if (this.fail) throw Object.assign(new Error('Zeitüberschreitung'), {retryable: true});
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
      athlete: () => ({ftp: 260, hrMax: 200}),
      smartDefaults,
      powerSettleMs: 0,
      pressRetryMs: 0,
    });
  let c = make();
  const link = () => {
    store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
    store.setLink('fan', {connected: true, since: new Date(now).toISOString()});
  };
  link();
  let packets = 0;
  const flush = async () => {
    await c.idle();
    await new Promise(r => setImmediate(r));
  };
  return {
    store,
    fan,
    presses,
    file,
    flush,
    get c() {
      return c;
    },
    get now() {
      return now;
    },
    view: () => c.view(now),
    /** eine Aktion wie ein Klick, danach sind die Funkbefehle fertig */
    async click(/** @type {string} */ action, /** @type {string} */ confirm = '') {
      const r = await c.execute(action, confirm);
      await flush();
      return r;
    },
    async ride(
      /** @type {number} */ seconds,
      {
        power = 190,
        temp = 8,
        hr = null,
      } = /** @type {{power?: number | null, temp?: number, hr?: number | null}} */ ({}),
    ) {
      for (let i = 0; i < seconds; i++) {
        if (power !== null) {
          store.ingest('sensor', 'power', {value: power}, now);
          store.ingest('sensor', 'packets', {value: packets++}, now);
        }
        if (hr !== null) store.ingest('sensor', 'heartRate', {value: hr}, now);
        store.ingest('sensor', 'temperature', {value: temp}, now);
        store.tick(now);
        c.step(now);
        if (i % 10 === 0) await new Promise(r => setImmediate(r));
        now += 1000;
      }
      await flush();
    },
    restart() {
      c = make();
      return c;
    },
  };
}
/** Fahrt in der kalten Hütte, Automatik an, Lüfter bekannt aus. */
async function coldRide(/** @type {number} */ seconds, o = {}) {
  const r = rig(o);
  await r.ride(20);
  assert.equal((await r.click('auto_start', 'FAN_OFF')).code, 202);
  await r.ride(seconds);
  return r;
}

test('„Zu warm“ bei stehendem Lüfter: geht sofort an, Power und Stufe in einem Auftrag', async () => {
  const r = await coldRide(300);
  assert.deepEqual(r.presses, [], 'wärmt noch ohne Wind auf');
  const a = await r.click('comfort_warm');
  assert.equal(a.code, 202);
  assert.equal(a.message, 'Lüfter geht an, Stufe I. Gemerkt.');
  assert.deepEqual(r.presses, [POWER, 'Stufe I'], 'ohne eine Sekunde zu warten');
  const v = r.view();
  assert.equal(v.smart.fanPower, 'an');
  assert.match(v.reason, /^„Zu warm“ gemeldet → I/);
  assert.equal(v.smart.comfort.label, 'zu warm');
  await r.ride(10 * 60);
  assert.equal(powers(r.presses), 1, 'bleibt an');
});

test('„Zu warm“ bei laufendem Lüfter: jede Rückmeldung eine Stufe mehr, bei III ist Schluss', async () => {
  const r = await coldRide(300);
  await r.click('comfort_warm');
  await r.ride(20);
  assert.equal((await r.click('comfort_warm')).message, 'Stufe II. Gemerkt.');
  await r.ride(20);
  await r.click('comfort_warm');
  assert.deepEqual(r.presses, [POWER, 'Stufe I', 'Stufe II', 'Stufe III']);
  await r.ride(20);
  assert.equal((await r.click('comfort_warm')).message, 'Stufe III läuft schon. Gemerkt.');
  assert.equal(r.presses.length, 4);
});

test('„Zu kalt“ bei Stufe I: Lüfter geht sofort aus, ohne Mindestzeit – und bleibt aus', async () => {
  const r = await coldRide(300);
  await r.click('comfort_warm');
  await r.ride(20); // weniger als Mindestabstand und Mindestlaufzeit der Automatik
  const a = await r.click('comfort_cold');
  assert.equal(a.message, 'Lüfter geht aus. Gemerkt.');
  assert.equal(powers(r.presses), 2);
  assert.equal(r.view().smart.fanPower, 'aus');
  await r.ride(5 * 60);
  assert.equal(powers(r.presses), 2, 'schaltet nicht gleich wieder ein');
});

test('Wunsch-Schaltungen sind entprellt und zählen nicht zu den 4 je Stunde der Automatik', async () => {
  const r = await coldRide(300);
  await r.click('comfort_warm');
  const again = await r.click('comfort_cold'); // sofort danach
  assert.equal(again.code, 202);
  assert.equal(powers(r.presses), 1, `nicht innerhalb von ${POWER_CLICK_GUARD_MS / 1000} s`);
  await r.ride(POWER_CLICK_GUARD_MS / 1000 + 1);
  assert.equal(powers(r.presses), 2, 'danach von selbst nachgeholt');
  for (let i = 0; i < 4; i++) {
    await r.ride(10);
    await r.click(i % 2 ? 'comfort_cold' : 'comfort_warm');
  }
  assert.equal(powers(r.presses), 6);
  assert.ok(r.c.powerGuards.real.times.length < POWER_MAX_PER_HOUR);
  assert.equal(r.c.powerGuards.real.times.length, 0);
});

test('Lüfter an/aus unbekannt: „zu kalt“ und „zu warm“ drücken nie Power, nur Stufen – und merken nichts', async () => {
  const r = rig();
  await r.ride(300); // Selbststart, Zustand unbekannt
  assert.equal(r.c.mode, 'Automatik');
  assert.equal(r.view().smart.fanPower, 'unbekannt');
  const warm = await r.click('comfort_warm');
  assert.match(warm.message, /Lüfterzustand unbekannt/);
  await r.ride(30);
  await r.click('comfort_warm');
  await r.ride(30);
  const cold = await r.click('comfort_cold');
  await r.ride(30);
  await r.click('comfort_cold');
  await r.ride(WISH_MS / 1000 + 30);
  assert.match(cold.message, /Lüfterzustand unbekannt/);
  assert.equal(powers(r.presses), 0);
  assert.equal(r.presses.at(-1), 'Stufe I', 'wenigstens die kleinste Stufe');
  assert.equal(r.c.smartConf.comfort.length, 0, 'ohne bekannten Wind kein Lernen');
});

test('Power schlägt fehl: nie wiederholt, Zustand unbekannt', async () => {
  const r = await coldRide(300);
  r.fan.fail = true;
  await r.click('comfort_warm');
  assert.equal(r.view().smart.fanPower, 'unbekannt');
  r.fan.fail = false;
  await r.ride(5 * 60);
  assert.equal(powers(r.presses), 0);
});

test('„Zu warm“, aber der Lüfter steht doch: „Lüfter ist aus“ schaltet ihn sofort ein', async () => {
  const r = rig();
  await r.ride(20);
  await r.click('auto_start', 'FAN_ON'); // falsch angenommen
  await r.ride(300);
  assert.equal(r.view().smart.askFan, false);
  await r.click('comfort_warm');
  assert.equal(r.view().smart.askFan, true, 'Oberfläche fragt nach');
  await r.ride(20);
  const before = powers(r.presses);
  assert.equal((await r.click('fan_state_off')).code, 202);
  assert.equal(powers(r.presses), before + 1, 'gehört zum selben Wunsch');
  assert.match(String(r.presses.at(-1)), /^Stufe/);
  await r.ride(WISH_MS / 1000 + 5);
  assert.equal(r.view().smart.askFan, false, 'fragt nicht ewig');
});

test('„Zu kalt“ beendet einen Boost', async () => {
  const r = await coldRide(300);
  await r.click('comfort_warm');
  await r.ride(20);
  await r.click('boost_start');
  assert.equal(r.presses.at(-1), 'Stufe III');
  await r.ride(10);
  await r.click('comfort_cold');
  assert.equal(r.view().smart.boostLeftSeconds, 0);
  assert.equal(
    r.presses.at(-1),
    'Stufe I',
    'zurück auf das, was vorher gewünscht war, höchstens eine unter III',
  );
});

test('Gemerkt übersteht einen Neustart, wirkt in der nächsten Fahrt und lässt sich vergessen', async () => {
  const r = await coldRide(300);
  await r.click('comfort_warm');
  const saved = loadSmart(r.file).comfort;
  assert.equal(saved.length, 1);
  assert.deepEqual([saved[0].label, saved[0].temp], ['zu warm', 8]);
  const c = r.restart();
  assert.equal(c.learnedView().count, 1);
  assert.equal(c.learnedView().ranges[0].label, '8–14 °C');
  await r.ride(60);
  assert.ok(r.view().smart.learned >= 3, 'gelernte Verschiebung wirkt');
  assert.equal(r.view().smart.memory.length, 1);

  assert.equal(c.forgetComfort('alles').code, 400);
  assert.equal(c.forgetComfort('last').code, 202);
  assert.equal(c.forgetComfort('last').code, 409);
  await r.ride(2);
  assert.equal(r.view().smart.learned, 0);
  assert.equal(loadSmart(r.file).comfort.length, 0);
});

test('Lernen aus: Rückmeldung wirkt trotzdem sofort, wird aber nicht gemerkt; Gelerntes ruht', async () => {
  const r = await coldRide(300);
  await r.click('comfort_warm');
  assert.equal(r.c.setLearn('ja').code, 400);
  assert.equal(r.c.setLearn(false).code, 202);
  await r.ride(2);
  assert.equal(r.view().smart.learned, 0);
  assert.equal(r.view().smart.learn, false);
  const level = r.presses.at(-1);
  await r.click('comfort_warm');
  assert.notEqual(r.presses.at(-1), level, 'wirkt');
  assert.equal(r.c.smartConf.comfort.length, 1, 'nichts dazu');
  assert.equal(loadSmart(r.file).learn, false);
  assert.equal(r.c.setLearn(true).code, 202);
  await r.ride(2);
  assert.ok(r.view().smart.learned > 0, 'Gelerntes gilt wieder');
});

test('Speicherfehler: Lernen und Vergessen werden zurückgerollt', async () => {
  const blocker = join(dir, `blocker${n++}`);
  writeFileSync(blocker, 'kein Ordner');
  const r = await coldRide(300, {file: join(blocker, 'control.json')});
  await r.click('comfort_warm');
  assert.equal(r.presses.length, 2, 'wirkt auch ohne Speichern');
  assert.ok(r.c.log.some(e => /Rückmeldung nicht gespeichert/.test(e.status)));
  assert.equal(r.c.setLearn(false).code, 500);
  assert.equal(r.c.smartConf.learn, true);
  assert.equal(r.c.forgetComfort('all').code, 500);
  assert.equal(r.c.smartConf.comfort.length, 1);
});

test('Kaputte gemerkte Werte in der Datei werden verworfen', () => {
  const file = join(dir, 'kaputt.json');
  const good = {at: '2026-12-21T18:00:00.000Z', temp: 8, load: 50, shift: 20, label: 'zu warm'};
  writeFileSync(
    file,
    JSON.stringify({version: 1, smart: {learn: 'nein', comfort: [good, {shift: 9e9}, null]}}),
  );
  const s = loadSmart(file);
  assert.equal(s.learn, true);
  assert.deepEqual(s.comfort, [good]);
});

test('Simulation: Rückmeldung wirkt rechnerisch, sendet und merkt nichts', async () => {
  const r = rig();
  await r.click('simulation_start', 'FAN_OFF');
  await r.ride(300);
  await r.click('comfort_warm');
  assert.equal(r.view().simulatedLevel ?? r.c.sim, r.view().simulatedLevel ? 'Stufe I' : 1);
  assert.equal(r.c.simPower, 'an');
  assert.deepEqual(r.presses, []);
  assert.equal(r.c.smartConf.comfort.length, 0);
});

test('Datenlücke: ein Wunsch wirkt trotzdem', async () => {
  const r = await coldRide(300);
  await r.click('comfort_warm');
  await r.ride(20);
  await r.ride(30, {power: null});
  assert.equal(r.view().smart.phase, 'Datenlücke');
  await r.click('comfort_cold');
  assert.equal(r.view().smart.fanPower, 'aus');
  assert.equal(powers(r.presses), 2);
});

test('Klassisch: eine Stufe mehr oder weniger für 15 min, sofort – ohne Aus', async () => {
  const r = rig({smartDefaults: {released: true, algorithm: 'klassisch'}});
  await r.ride(20, {power: 200, temp: 20});
  await r.click('auto_start', 'FAN_ON');
  await r.ride(120, {power: 200, temp: 20});
  assert.equal(r.c.current, 2);
  assert.match((await r.click('comfort_cold')).message, /Eine Stufe weniger für 15 min/);
  assert.equal(r.c.current, 1);
  assert.match((await r.click('comfort_cold')).message, /Kleinste Stufe läuft schon/);
  await r.ride(120, {power: 200, temp: 20});
  assert.equal(r.c.current, 1, 'bleibt');
  await r.click('comfort_ok');
  await r.ride(120, {power: 200, temp: 20});
  assert.equal(r.c.current, 2, '„passt“ hebt es auf');
  await r.click('comfort_warm');
  assert.equal(r.c.current, 3);
  await r.ride(CLASSIC_COMFORT_MS / 1000 + 120, {power: 200, temp: 20});
  assert.equal(r.c.current, 2, 'nach 15 min wieder normal');
  assert.equal(powers(r.presses), 0);
});

test('Funkstation war stromlos: „an“ wird „unbekannt“ – die Automatik drückt deshalb nie Power', async () => {
  const r = rig();
  await r.click('fan_state_on');
  await r.ride(120, {power: 0});
  const boot = (/** @type {number} */ up, reason = 'Power On Reset') => {
    r.store.ingest('fan', 'fanUptime', {value: up}, r.now);
    r.store.ingest('fan', 'fanResetReason', {value: reason}, r.now);
  };
  boot(3600);
  await r.ride(2, {power: 0});
  assert.equal(r.view().smart.fanPower, 'an', 'Start lag vor der Angabe');
  boot(10, 'Software Reset CPU');
  await r.ride(2, {power: 0});
  assert.equal(r.view().smart.fanPower, 'an', 'nur neu gestartet: Lüfter lief weiter');
  boot(10);
  await r.ride(2, {power: 0});
  assert.equal(r.view().smart.fanPower, 'unbekannt');
  assert.ok(r.c.log.some(e => /Strom war weg/.test(e.status)));
  assert.equal(powers(r.presses), 0);
  await r.click('fan_state_off');
  boot(5);
  await r.ride(120, {power: 0});
  assert.equal(r.view().smart.fanPower, 'aus', '„aus“ bleibt „aus“');
});

test('Ausblick und Empfinden stehen in der Ansicht', async () => {
  const r = await coldRide(1);
  await r.ride(6 * 60, {power: 225, temp: 10});
  const s = r.view().smart;
  assert.equal(s.outlook.level, 'Stufe I');
  assert.ok(s.outlook.inMinutes >= 1 && s.outlook.inMinutes <= 10);
  assert.ok(['kühl', 'angenehm', 'warm'].includes(s.feel));
  await r.click('auto_stop');
  await r.ride(20);
  assert.equal(r.view().smart.outlook, null, 'ohne Automatik kein Ausblick');
});

test('API: Lernen schalten, vergessen; keine Regler-Vorschläge, solange dieselben Rückmeldungen schon gemerkt sind', async () => {
  const r = await coldRide(300);
  const rides = Array.from({length: MIN_RIDES}, (_, i) => ({
    id: i + 1,
    algorithm: 'smart',
    events: [{at: 0, detail: 'Komfort: zu warm: 150 W · Kühlen'}],
  }));
  const ctx = /** @type {any} */ ({controller: r.c, workouts: {comfortFeedback: () => rides}});
  const call = async (/** @type {any[]} */ routes, /** @type {string} */ path, /** @type {any} */ body) => {
    let status = 0,
      text = '';
    const res = {
      writeHead: (/** @type {number} */ s) => ((status = s), res),
      setHeader() {},
      end: (/** @type {string} */ t) => (text = String(t)),
    };
    await routes.find(x => x.path === path && x.method === 'POST').handler(ctx, {headers: {}}, res, {body});
    return {status, body: JSON.parse(text)};
  };
  assert.equal(smartBody(ctx)?.suggestions.length, 1, 'alte Rückmeldungen: Vorschlag wie bisher');
  await r.click('comfort_warm');
  assert.deepEqual(smartBody(ctx)?.suggestions, [], 'gemerkt – zählt nicht doppelt');
  assert.equal(smartBody(ctx)?.learned.count, 1);
  assert.equal((await call(controlRoutes, '/api/control/smart', {learn: false})).status, 202);
  assert.equal(smartBody(ctx)?.learned.learn, false);
  assert.equal(smartBody(ctx)?.suggestions.length, 1);
  assert.equal((await call(smartRoutes, '/api/smart/forget', {})).status, 400);
  const f = await call(smartRoutes, '/api/smart/forget', {what: 'all'});
  assert.deepEqual([f.status, f.body.message], [202, 'Alles Gelernte vergessen.']);
  assert.equal((await call(smartRoutes, '/api/smart/forget', {what: 'last'})).status, 409);
});
