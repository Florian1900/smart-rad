// 4.5: Eine Stufentaste schaltet den Lüfter ein. Gegen einen nachgebauten Lüfter geprüft, der sich verhält wie der
// echte (Power schaltet um, jede Stufe schaltet ein, keine Rückmeldung) – auch mit falschem gemerktem Zustand.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TelemetryStore} from '../src/store.js';
import {
  FanController,
  AUTO_ARM_SECONDS,
  AUTO_DISARM_SECONDS,
  POWER_MAX_PER_HOUR,
  loadSmart,
} from '../src/control.js';
import {CHOICE_HOLD_S} from '../src/demand.js';

const dir = mkdtempSync(join(tmpdir(), 'level-'));
test.after(() => rmSync(dir, {recursive: true, force: true}));
let n = 0;
const POWER = 'Power umschalten';
/** Wie server.js. */
const PROD = {
  released: true,
  algorithm: /** @type {'smart' | 'klassisch'} */ ('smart'),
  autoArm: true,
  levelStarts: true,
};

function rig({smartDefaults = /** @type {any} */ (PROD), file = join(dir, `l${n++}.json`)} = {}) {
  let now = Date.parse('2026-12-21T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  /** @type {string[]} */
  const presses = [];
  /** Der echte Lüfter: läuft auf der letzten Stufe weiter. */
  const real = {on: false, level: 1};
  const fan = {
    /** @type {(name: string) => boolean} */
    fails: () => false,
    async press(/** @type {string} */ name) {
      if (this.fails(name)) throw Object.assign(new Error('Zeitüberschreitung'), {retryable: true});
      presses.push(name);
      if (name === POWER) real.on = !real.on;
      else {
        real.on = true;
        real.level = ['Stufe I', 'Stufe II', 'Stufe III'].indexOf(name) + 1;
      }
      return true;
    },
  };
  const c = new FanController({
    store,
    fan,
    clock: () => now,
    settingsFile: file,
    athlete: () => ({ftp: 260, hrMax: 200}),
    smartDefaults,
    powerSettleMs: 0,
    pressRetryMs: 0,
  });
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.setLink('fan', {connected: true, since: new Date(now).toISOString()});
  let packets = 0;
  const flush = async () => {
    await c.idle();
    await new Promise(r => setImmediate(r));
  };
  return {
    c,
    store,
    fan,
    real,
    presses,
    file,
    get wind() {
      return real.on ? real.level : 0;
    },
    smart: () => c.view(now).smart,
    async click(/** @type {string} */ action, /** @type {string} */ confirm = '') {
      const r = await c.execute(action, confirm);
      await flush();
      return r;
    },
    async ride(/** @type {number} */ seconds, {power = 150, temp = 8, each = () => {}} = {}) {
      for (let i = 0; i < seconds; i++) {
        store.ingest('sensor', 'power', {value: power}, now);
        store.ingest('sensor', 'packets', {value: packets++}, now);
        store.ingest('sensor', 'temperature', {value: temp}, now);
        store.tick(now);
        c.step(now);
        if (c.pending) await flush();
        each();
        now += 1000;
      }
      await flush();
    },
  };
}
/** Losgefahren, Automatik läuft. */
async function started(o = {}) {
  const r = rig(o);
  await r.ride(AUTO_ARM_SECONDS + 5);
  assert.equal(r.c.mode, 'Automatik');
  r.presses.length = 0;
  return r;
}

test('Zustand unbekannt: „zu warm“ sendet nur die Stufe – sie schaltet ein, danach ist er bekannt an', async () => {
  const r = await started();
  assert.equal(r.smart().fanPower, 'unbekannt');
  const res = await r.click('comfort_warm');
  assert.equal(res.message, 'Lüfter geht an, Stufe I. Gemerkt.'.replace(' Gemerkt.', ''));
  assert.deepEqual(r.presses, ['Stufe I']);
  assert.equal(r.wind, 1);
  assert.equal(r.smart().fanPower, 'an');
  assert.equal(r.smart().askFan, false, 'keine Rückfrage nötig');
});

test('Gemerkt „aus“, Stufe von Hand ohne Automatik: Lüfter gilt als an – Power danach schaltet ihn aus, nicht ein', async () => {
  const r = rig();
  await r.click('fan_state_off');
  assert.equal((await r.click('manual_1')).code, 202);
  assert.deepEqual([r.wind, r.smart().fanPower, r.smart().fanPowerSource], [1, 'an', 'Nutzer']);
  assert.equal(r.c.view().sentLevel, 'Stufe I', 'die Aufzeichnung zeigt Stufe I, nicht „Aus“');
  await r.click('toggle_power', 'POWER_TOGGLE');
  assert.deepEqual([r.wind, r.smart().fanPower], [0, 'aus']);
});

test('„Aus“ schaltet immer aus: bekannt an, bekannt aus, unbekannt oder falsch gemerkt – mit und ohne Automatik', async () => {
  for (const auto of [false, true])
    for (const believed of ['an', 'aus', 'unbekannt'])
      for (const on of [false, true]) {
        const r = auto ? await started() : rig();
        r.c.setFanPower(/** @type {any} */ (believed), 'Nutzer');
        r.c.current = null;
        r.real.on = on;
        const res = await r.click('fan_off');
        const where = `${auto ? 'Automatik' : 'Manuell'}, gemerkt ${believed}, wirklich ${on ? 'an' : 'aus'}`;
        assert.equal(res.code, 202, where);
        assert.deepEqual([r.wind, r.smart().fanPower], [0, 'aus'], where);
        assert.deepEqual(r.presses, ['Stufe I', POWER], where);
        assert.equal(r.c.mode, auto ? 'Automatik' : 'Manuell', where);
      }
});

test('Stufe von Hand bei laufendem Smart Auto: gilt genau so, danach regelt es weiter und hat gelernt', async () => {
  const r = await started();
  const res = await r.click('manual_2');
  assert.match(res.message, /Stufe II für 10 min, dann regelt Smart Auto weiter/);
  assert.equal(r.wind, 2);
  assert.match(r.smart().reason, /^Von Hand II – noch 10 min/);
  await r.ride(CHOICE_HOLD_S - 10, {each: () => assert.equal(r.wind, 2)});
  assert.equal(r.c.mode, 'Automatik');
  assert.doesNotMatch(r.smart().reason, /Von Hand II – noch [2-9]/);
  // Lockerlassen: nach der Haltezeit nimmt Smart Auto den Wind von selbst zurück.
  await r.ride(40 * 60, {power: 90});
  assert.equal(r.wind, 0, r.smart().reason);
  assert.equal(r.smart().fanPower, 'aus');
  // Bekannter Zustand: die Wahl zählt als Rückmeldung.
  assert.equal(r.c.smartConf.comfort.length, 0, 'bei unbekanntem Wind nichts gelernt');
  await r.click('manual_1');
  assert.deepEqual(
    r.c.smartConf.comfort.map(x => x.label),
    ['zu warm'],
  );
  const stop = await r.click('auto_stop');
  assert.equal(stop.code, 202);
  await r.click('manual_3');
  await r.ride(120);
  assert.deepEqual([r.c.mode, r.wind], ['Manuell', 3], 'bewusst gestoppt: Hand hat Vorrang');
});

test('„Zu warm“, Stufe läuft angeblich schon: noch einmal senden – ein doch stehender Lüfter springt an', async () => {
  const r = await started();
  await r.click('manual_3');
  r.real.on = false; // am Lüfter selbst ausgeschaltet
  r.presses.length = 0;
  const res = await r.click('comfort_warm');
  assert.match(res.message, /Stufe III läuft schon/);
  assert.deepEqual(r.presses, ['Stufe III']);
  assert.equal(r.wind, 3);
});

test('Power nie ohne bestätigte Stufe davor und nie wiederholt; Einschalten zählt nicht zur Höchstzahl', async () => {
  const r = await started();
  await r.click('manual_1');
  r.presses.length = 0;
  // Stufe kommt nicht durch: kein Power, Lüfter bleibt bekannt an, der Wunsch wird gleich noch einmal versucht.
  r.fan.fails = () => true;
  assert.equal((await r.click('fan_off')).code, 502);
  assert.deepEqual([r.presses.length, r.smart().fanPower], [0, 'an']);
  r.fan.fails = () => false;
  await r.ride(10);
  assert.deepEqual(r.presses, ['Stufe I', POWER]);
  assert.equal(r.wind, 0);
  // Power schlägt fehl: unbekannt, nicht wiederholt.
  await r.ride(10);
  await r.click('manual_1');
  await r.ride(10);
  r.presses.length = 0;
  r.fan.fails = name => name === POWER;
  await r.click('comfort_cold');
  await r.ride(120, {power: 100});
  assert.deepEqual([r.presses.filter(x => x === POWER).length, r.smart().fanPower], [0, 'unbekannt']);
  assert.deepEqual(r.presses, ['Stufe I'], 'danach nichts mehr von selbst');
  r.fan.fails = () => false;
  assert.equal(r.c.powerGuards.real.times.length, 0, 'Wünsche des Nutzers zählen nicht');
  assert.ok(POWER_MAX_PER_HOUR >= 1);
});

test('Start ohne Angabe (FAN_ANY), Boost ohne Rückfrage, Fahrtende schaltet aus', async () => {
  const r = rig();
  await r.ride(20);
  assert.equal((await r.click('auto_start')).code, 400);
  assert.equal((await r.click('auto_start', 'FAN_ANY')).code, 202);
  assert.equal(r.smart().fanPower, 'unbekannt', 'nichts behauptet');
  assert.equal((await r.click('boost_start')).code, 202, 'ohne Bestätigung');
  assert.equal(r.wind, 3);
  await r.click('boost_stop');
  await r.click('manual_1');
  await r.ride(AUTO_DISARM_SECONDS + 10, {power: 0});
  assert.deepEqual([r.wind, r.smart().fanPower], [0, 'aus'], 'Fahrt vorbei');
});

test('Klassisch: bekannt aus → eine Stufe genügt, kein Power', async () => {
  const r = rig({smartDefaults: {...PROD, algorithm: 'klassisch'}});
  await r.click('fan_state_off');
  await r.ride(AUTO_ARM_SECONDS + 10, {power: 200});
  assert.equal(r.c.mode, 'Automatik');
  assert.deepEqual([r.wind > 0, r.presses.includes(POWER)], [true, false]);
  await r.click('manual_2');
  assert.equal(r.c.mode, 'Manuell', '„Klassisch“ stoppt wie bisher');
});

test('Einstellung: gespeichert, abschaltbar; ohne sie gibt es kein „Aus“ und keinen Start ohne Angabe', async () => {
  const r = rig();
  assert.equal(r.c.setLevelStarts('ja').code, 400);
  assert.equal(r.c.setLevelStarts(false).code, 202);
  assert.equal(loadSmart(r.file, PROD).levelStarts, false, 'Datei schlägt die Vorgabe');
  assert.equal(r.smart().levelStarts, false);
  await r.ride(5);
  assert.equal((await r.click('fan_off')).code, 409);
  assert.equal((await r.click('auto_start', 'FAN_ANY')).code, 400);
  await r.click('manual_1');
  assert.equal(r.smart().fanPower, 'unbekannt', 'eine Stufe sagt dann nichts über an/aus');
});

test('Eine Stunde mit wechselnder Belastung und zufälligen Eingriffen: gemerkter und echter Zustand bleiben gleich', async () => {
  const r = await started();
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const actions = [
    'comfort_warm',
    'comfort_cold',
    'comfort_ok',
    'manual_1',
    'manual_2',
    'fan_off',
    'boost_start',
  ];
  for (let minute = 0; minute < 60; minute++) {
    if (rnd() < 0.4) await r.click(actions[Math.floor(rnd() * actions.length)]);
    await r.ride(60, {power: 90 + Math.round(rnd() * 160)});
    if (r.smart().fanPower !== 'unbekannt')
      assert.equal(r.smart().fanPower, r.real.on ? 'an' : 'aus', `Minute ${minute}`);
    if (r.real.on) assert.equal(r.c.blowing, r.real.level, `Minute ${minute}`);
  }
  assert.equal(r.c.mode, 'Automatik');
});
