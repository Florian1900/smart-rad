// 2.0: the fan rule lives in SMART RAD. Pure rule + state machine + commands, with a fake fan ESP.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, readFileSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TelemetryStore} from '../src/store.js';
import {FanController, levelFor, evaluate, loadSettings, defaultSettings, buildRule} from '../src/control.js';
import {defaultLevelLabels} from '../src/public/shared/settings.js';

const S = {
  ...defaultSettings(),
  watt2: 180,
  watt3: 250,
  hr2: 140,
  hr3: 160,
  temp2: 22,
  temp3: 26,
  hysteresisWatt: 20,
  hysteresisHr: 5,
  hysteresisTemp: 1,
  riseSeconds: 10,
  fallSeconds: 30,
  minSeconds: 15,
  gapSeconds: 120,
  resendSeconds: 0,
  // 2.0-Verhalten: Puls zählt sofort, keine Verschiebung (Raum 20 °C = Bezug). Anpassung: eigene Tests.
  hrWarmupMinutes: 0,
};

function rig({fanOnline = true, fail = false} = {}) {
  let now = Date.parse('2026-11-03T18:00:00Z');
  const store = new TelemetryStore({clock: () => now});
  const presses = [];
  const fan = {
    fail,
    async press(name) {
      if (this.fail) throw new Error('Keine Antwort (Zeitüberschreitung)');
      presses.push(name);
      return true;
    },
  };
  const c = new FanController({store, fan, clock: () => now});
  c.settings = {...S};
  store.setLink('sensor', {connected: true, since: new Date(now).toISOString()});
  store.setLink('fan', {connected: fanOnline, since: new Date(now).toISOString()});
  let packets = 0;
  const ride = (seconds, {power = null, hr = null, temp = 20} = {}) => {
    for (let i = 0; i < seconds; i++) {
      if (power !== null) {
        store.ingest('sensor', 'power', {value: power}, now);
        store.ingest('sensor', 'packets', {value: packets++}, now);
      }
      if (hr !== null) store.ingest('sensor', 'heartRate', {value: hr}, now);
      if (temp !== null) store.ingest('sensor', 'temperature', {value: temp}, now);
      store.tick(now);
      c.step(now);
      now += 1000;
    }
  };
  return {store, c, fan, presses, ride, at: () => now};
}
const flush = () => new Promise(r => setImmediate(r));

test('levels per signal; hysteresis only helps to stay', () => {
  assert.deepEqual(
    [179, 180, 249, 250].map(v => levelFor(v, 180, 250, 20, 1)),
    [1, 2, 2, 3],
  );
  assert.equal(levelFor(235, 180, 250, 20, 3), 3, 'stays on III within hysteresis');
  assert.equal(levelFor(229, 180, 250, 20, 3), 2);
  assert.equal(levelFor(165, 180, 250, 20, 2), 2);
  assert.equal(levelFor(NaN, 180, 250, 20, 2), null);
  const e = evaluate({power: 200, hr: 165, temp: null}, S, 1);
  assert.deepEqual([e.requested, e.target], [3, 3]);
  assert.match(e.reason, /Puls 165 bpm ≥ 160 → Stufe III/);
  assert.deepEqual(evaluate({power: null, hr: null, temp: null}, S, 2).target, null);
  assert.match(evaluate({power: 100, hr: 100, temp: 20}, S, 1).reason, /unter Stufe II/);
});

test('REGRESSION 1.3.0: Bluetooth-only KICKR data is enough to arm the automation', async () => {
  const {c, ride, presses} = rig();
  ride(12, {power: 200}); // no Wi-Fi, no Home Assistant anywhere
  assert.deepEqual(c.canArm(), {ok: true, reason: 'Bereit'});
  const r = await c.execute('auto_start', 'FAN_ON');
  assert.equal(r.code, 202);
  assert.deepEqual(presses, ['Stufe II'], 'the start level is sent at once');
  assert.equal(c.view().lastCommandOk, true);
});

test('arming is refused with the same reason the UI shows', async () => {
  const offline = rig({fanOnline: false});
  offline.ride(12, {power: 200});
  let r = await offline.c.execute('auto_start', 'FAN_ON');
  assert.equal(r.code, 409);
  assert.match(r.error, /Funkstation nicht erreichbar/);
  assert.equal(offline.c.view().canArm.reason, r.error);
  const idle = rig();
  idle.ride(3, {temp: 21});
  r = await idle.c.execute('auto_start', 'FAN_ON');
  assert.equal(r.code, 409);
  assert.match(r.error, /Keine aktuellen Trainingsdaten/);
  assert.equal((await idle.c.execute('auto_start', '')).code, 400);
  const hrOnly = rig();
  hrOnly.ride(3, {hr: 150});
  assert.equal(
    (await hrOnly.c.execute('auto_start', 'FAN_ON')).code,
    202,
    'pulse alone also drives the rule',
  );
});

test('rise and fall wait their time, minimum spacing is kept, no flapping', async () => {
  const {c, ride, presses} = rig();
  ride(16, {power: 200});
  await c.execute('auto_start', 'FAN_ON');
  await flush();
  assert.deepEqual(presses, ['Stufe II']);
  ride(9, {power: 300});
  await flush();
  assert.deepEqual(presses, ['Stufe II'], 'not before riseSeconds (and 15-s mean)');
  assert.match(c.view().phase, /Stufe III in \d+ s/);
  ride(20, {power: 300});
  await flush();
  assert.deepEqual(presses, ['Stufe II', 'Stufe III']);
  ride(40, {power: 240});
  await flush();
  assert.deepEqual(presses, ['Stufe II', 'Stufe III'], '240 W stays on III (hysteresis 20 W)');
  ride(60, {power: 150});
  await flush();
  assert.deepEqual(presses, ['Stufe II', 'Stufe III', 'Stufe I']);
  const v = c.view();
  assert.deepEqual(
    [v.requestedLevel, v.hysteresisTarget, v.simulatedLevel, v.lastCommand],
    ['Stufe I', 'Stufe I', 'Stufe I', 'Stufe I'],
  );
});

test('data gap: hold the level, after gapSeconds back to Stufe I; pause with pulse keeps cooling', async () => {
  const {c, ride, presses} = rig();
  ride(16, {power: 300});
  await c.execute('auto_start', 'FAN_ON');
  await flush();
  assert.deepEqual(presses, ['Stufe III']);
  ride(100, {temp: 20});
  await flush(); // KICKR gone, no pulse
  assert.deepEqual(presses, ['Stufe III']);
  assert.equal(c.view().phase, 'Datenlücke');
  ride(70, {temp: 20});
  await flush();
  assert.deepEqual(presses, ['Stufe III', 'Stufe I']);
  assert.match(c.view().reason, /weder Leistung noch Puls – Stufe I nach Raumtemperatur/);
  const hot = rig();
  hot.ride(16, {power: 300, temp: 27});
  await hot.c.execute('auto_start', 'FAN_ON');
  await flush();
  hot.ride(200, {temp: 27});
  await flush();
  assert.deepEqual(hot.presses, ['Stufe III'], 'a hot room keeps III even without rider data');
  const pause = rig();
  pause.ride(16, {power: 300, hr: 165});
  await pause.c.execute('auto_start', 'FAN_ON');
  await flush();
  pause.ride(120, {hr: 165});
  await flush(); // coasting with high pulse: still III
  assert.deepEqual(pause.presses, ['Stufe III']);
});

test('a failed command is retried, never counted as sent', async () => {
  const {c, ride, presses, fan} = rig({fail: true});
  ride(16, {power: 200});
  await c.execute('auto_start', 'FAN_ON');
  assert.deepEqual(presses, []);
  assert.equal(c.view().lastCommandOk, false);
  assert.match(c.view().lastCommandError, /Zeitüberschreitung/);
  assert.equal(c.view().simulatedLevel, null);
  fan.fail = false;
  ride(3, {power: 200});
  await flush();
  assert.deepEqual(presses, [], 'waits 5 s before retrying');
  ride(3, {power: 200});
  await flush();
  assert.deepEqual(presses, ['Stufe II']);
  assert.match(c.entries()[0].status, /Funkstation hat gesendet/);
});

test('manual buttons stop the automation; power needs its own confirmation; simulation sends nothing', async () => {
  const {c, ride, presses} = rig();
  ride(16, {power: 200});
  await c.execute('auto_start', 'FAN_ON');
  assert.equal((await c.execute('manual_3')).code, 202);
  assert.equal(c.mode, 'Manuell');
  assert.equal((await c.execute('toggle_power', 'nope')).code, 400);
  assert.equal((await c.execute('toggle_power', 'POWER_TOGGLE')).code, 202);
  assert.deepEqual(presses, ['Stufe II', 'Stufe III', 'Power umschalten']);
  assert.equal((await c.execute('rm -rf')).code, 400);
  assert.equal(c.view().smart.fanPower, 'aus', 'bekannt an → aus');
  await c.execute('simulation_start');
  ride(30, {power: 300});
  await flush();
  assert.deepEqual(presses.length, 3);
  assert.equal(c.view().smart.fanPower, 'an', 'Simulation schaltet rechnerisch ein');
  assert.equal(c.fanPower, 'aus', 'der echte Zustand bleibt');
  assert.equal(c.view().simulatedLevel, 'Stufe III');
  assert.match(c.view().dryRunStatus, /läuft · Stufe III/);
  await c.execute('auto_stop');
  assert.equal(c.view().mode, 'Manuell');
});

test('Power: Doppelklick abgelehnt; Zeitüberschreitung macht den Zustand unbekannt, kein zweiter Versuch', async () => {
  const {c, ride, fan, presses} = rig();
  ride(16, {power: 200});
  assert.equal((await c.execute('fan_state_on')).code, 202, 'Angabe ohne Funk, auch im Modus Manuell');
  assert.deepEqual(presses, []);
  assert.equal(c.view().smart.fanPowerSource, 'Nutzer');
  assert.equal((await c.execute('toggle_power', 'POWER_TOGGLE')).code, 202);
  assert.equal(c.view().smart.fanPower, 'aus');
  assert.equal((await c.execute('toggle_power', 'POWER_TOGGLE')).code, 409, 'Doppelklick');
  ride(10, {power: 200});
  fan.fail = true;
  const r = await c.execute('toggle_power', 'POWER_TOGGLE');
  assert.equal(r.code, 502);
  assert.match(r.error, /unbekannt/);
  assert.equal(c.view().smart.fanPower, 'unbekannt');
  assert.deepEqual(presses, ['Power umschalten']);
  assert.ok(c.entries().some(e => /Lüfterzustand jetzt unbekannt/.test(e.status)));
});

test('Klassisch: Boost wirkt sofort – ohne Anstiegszeit und Mindestabstand', async () => {
  const {c, ride, presses} = rig();
  ride(16, {power: 100});
  await c.execute('auto_start', 'FAN_ON');
  assert.deepEqual(presses, ['Stufe I']);
  assert.equal((await c.execute('boost_start')).code, 202);
  await c.idle();
  assert.deepEqual(presses, ['Stufe I', 'Stufe III'], 'gleich, nicht erst nach riseSeconds');
});

test('manual buttons need the fan ESP', async () => {
  const {c} = rig({fanOnline: false});
  const r = await c.execute('manual_2');
  assert.equal(r.code, 409);
  assert.match(r.error, /Funkstation/);
});

test('settings are validated, saved atomically and survive a restart; broken files fall back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'srad-ctl-'));
  try {
    const file = join(dir, 'control.json');
    const {store} = rig();
    const c = new FanController({store, fan: {}, settingsFile: file});
    assert.equal(c.setSetting('watt2', 185).code, 202);
    assert.equal(c.setSetting('watt2', 187).code, 400, 'step 5');
    assert.equal(c.setSetting('watt2', 600).code, 400, 'range');
    assert.equal(c.setSetting('watt3', 185).code, 400, 'II must stay below III');
    assert.equal(c.setSetting('unknown', 1).code, 400);
    // Windows kennt keine Unix-Dateirechte (statSync meldet dort immer 0o666/0o444).
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(loadSettings(file).watt2, 185);
    writeFileSync(
      file,
      JSON.stringify({settings: {watt2: 300, watt3: 200, hr2: 'x', riseSeconds: 7, fallSeconds: 60}}),
    );
    const s = loadSettings(file);
    assert.deepEqual([s.watt2, s.watt3, s.hr2, s.riseSeconds, s.fallSeconds], [180, 250, 140, 10, 60]);
    writeFileSync(file, '{kaputt');
    assert.deepEqual(loadSettings(file), defaultSettings());
    assert.match(readFileSync(file, 'utf8'), /kaputt/, 'a broken file is not overwritten on load');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('FEHLER A3: ein fehlgeschlagener Befehl gilt nie als „zuletzt gesendet“ – weder in der Anzeige noch im Training', async () => {
  const {c, store, fan} = rig();
  assert.equal((await c.execute('manual_1')).code, 202);
  fan.fail = true;
  assert.equal((await c.execute('manual_3')).code, 502);
  const v = c.view();
  assert.equal(v.lastCommand, 'Stufe I', 'gesendet wurde zuletzt Stufe I');
  assert.equal(v.lastCommandOk, false, 'der letzte Versuch ist fehlgeschlagen');
  assert.match(v.lastCommandError ?? '', /Zeitüberschreitung/);
  assert.equal(v.lastAttempt?.label, 'Stufe III');
  assert.equal(v.lastAttempt?.ok, false);
  // Die Aufzeichnung speichert die tatsächlich gesendete Stufe.
  const {WorkoutStore} = await import('../src/workouts.js');
  const w = new WorkoutStore(':memory:');
  w.start('A3', {...store.snapshot(), control: v});
  const [point] = w.points(/** @type {number} */ (w.activeId)) ?? [];
  assert.equal(point.fanLevel, 'Stufe I');
  w.close();
});

test('FEHLER A6: gleichzeitige Tastendrücke laufen nacheinander, nie parallel zur Funkstation', async () => {
  const {c} = rig();
  let running = 0,
    maxParallel = 0;
  const order = [];
  c.fan = {
    async press(name) {
      running++;
      maxParallel = Math.max(maxParallel, running);
      await new Promise(r => setTimeout(r, 20));
      order.push(name);
      running--;
      return true;
    },
  };
  const results = await Promise.all([c.execute('manual_1'), c.execute('manual_2'), c.execute('manual_3')]);
  assert.deepEqual(
    results.map(r => r.code),
    [202, 202, 202],
  );
  assert.equal(maxParallel, 1, 'immer nur ein Befehl gleichzeitig');
  assert.deepEqual(order, ['Stufe I', 'Stufe II', 'Stufe III'], 'in der Reihenfolge der Tastendrücke');
  assert.equal(c.view().lastCommand, 'Stufe III');
});

// ---------- 2.2: Anpassung an Aufwärmen und Raumtemperatur ----------

test('Aufwärmen: hoher Puls in den ersten Minuten hebt die Stufe nicht, danach schon', () => {
  const {c, ride} = rig();
  c.settings = {...S, hrWarmupMinutes: 10};
  ride(60, {power: 150, hr: 165}); // Puls schon über Stufe III, Leistung unter Stufe II
  assert.equal(c.view().hysteresisTarget, 'Stufe I', 'beim Losfahren ist einem noch nicht warm');
  assert.match(c.view().reason, /Puls zählt erst ab Minute 10 \(Aufwärmen, noch 10 min\)/);
  assert.equal(c.view().adaptation?.hrCounts, false);
  ride(9 * 60 + 1, {power: 150, hr: 165});
  assert.equal(c.view().hysteresisTarget, 'Stufe III', 'nach 10 min Fahrt zählt der Puls');
  assert.equal(c.view().adaptation?.hrCounts, true);
  assert.doesNotMatch(c.view().reason, /Aufwärmen/);
});

test('Aufwärmen: kurze Pause zählt weiter, lange Pause beginnt neu', () => {
  const {c, ride} = rig();
  c.settings = {...S, hrWarmupMinutes: 10};
  ride(8 * 60, {power: 150, hr: 120});
  ride(3 * 60, {power: 0, hr: 110}); // Ampel, Trinkpause: man bleibt warm
  ride(60, {power: 150, hr: 165});
  assert.equal(c.view().adaptation?.hrCounts, true, '8 + 3 + 1 min ≥ 10 min');
  ride(6 * 60, {power: 0, hr: 90}); // lange Pause
  ride(30, {power: 150, hr: 165});
  assert.equal(c.view().adaptation?.hrCounts, false, 'nach mehr als 5 min Pause wieder Aufwärmen');
  assert.equal(c.view().hysteresisTarget, 'Stufe I');
});

test('Aufwärmen ohne Trainerdaten: ein gültiger Puls zählt als Fahren', () => {
  const {c, ride} = rig();
  c.settings = {...S, hrWarmupMinutes: 2};
  ride(60, {hr: 150});
  assert.equal(c.view().hysteresisTarget, 'Stufe I');
  ride(61, {hr: 150});
  assert.equal(c.view().hysteresisTarget, 'Stufe II');
});

test('Raumtemperatur verschiebt Watt- und Puls-Schwellen: kalte Hütte später, warme früher', () => {
  const {c, ride} = rig();
  c.settings = {...S, tempRef: 20, tempShiftWatt: 4, tempShiftHr: 1};
  ride(20, {power: 200, hr: 120, temp: 5}); // 15 °C kälter: +60 W → Stufe II erst ab 240 W
  assert.equal(c.view().hysteresisTarget, 'Stufe I');
  assert.equal(c.view().effectiveThresholds?.watt2, 240);
  assert.equal(c.view().effectiveThresholds?.hr2, 155);
  assert.deepEqual(
    {...c.view().adaptation, activeSeconds: 0},
    {roomDelta: -15, wattShift: 60, hrShift: 15, hrCounts: true, warmupLeftSeconds: 0, activeSeconds: 0},
  );
  ride(20, {power: 165, hr: 120, temp: 24}); // 4 °C wärmer: −16 W → Stufe II ab 164 W
  assert.equal(c.view().hysteresisTarget, 'Stufe II');
  assert.match(c.view().reason, /Regelwatt 165 W ≥ 164 · Raum 24,0 °C ≥ 22,0 → Stufe II/);
  assert.equal(c.view().adaptation?.wattShift, -16);
  assert.equal(c.view().adaptation?.hrShift, -4);
  assert.equal(c.view().effectiveThresholds?.temp2, 22, 'Raum-Schwellen selbst verschieben sich nicht');
});

test('Raumtemperatur: Abstand begrenzt, 0 schaltet ab, ohne Temperatur keine Verschiebung', () => {
  const rule = buildRule();
  const s = {...S, tempRef: 20, tempShiftWatt: 4, tempShiftHr: 1};
  assert.equal(evaluate({power: 200, temp: -10}, s, 1, rule).effective.watt2, 240, 'höchstens 15 °C');
  assert.equal(evaluate({power: 200, temp: 5}, {...s, tempShiftWatt: 0}, 1, rule).target, 2);
  assert.equal(evaluate({power: 200, temp: null}, s, 1, rule).target, 2);
  assert.equal(evaluate({power: 200, temp: null}, s, 1, rule).adapt.roomDelta, null);
});

test('Aufwärmen: nur Puls als Signal – Startstufe ist die unterste, nicht „keine Daten“', () => {
  const rule = buildRule(defaultLevelLabels(3), ['hr']);
  const s = {...defaultSettings(rule), hrWarmupMinutes: 10};
  const r = evaluate({hr: 170}, s, null, rule, {activeSeconds: 30});
  assert.equal(r.target, 1);
  assert.match(r.reason, /Alle Werte unter Stufe II · Puls zählt erst ab Minute 10/);
  assert.equal(evaluate({hr: 170}, s, null, rule, {activeSeconds: 600}).target, 3);
});
