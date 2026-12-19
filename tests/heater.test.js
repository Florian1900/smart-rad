// 4.3: Hütte vorheizen – Thermostat, Sicherheitsnetz, nie ein fremdes Gerät, Fahrt, Planung, Neustart, Probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Heater,
  HEATER,
  wantHeat,
  heatRate,
  leadMinutes,
  roomOf,
  windRequested,
  settingValue,
} from '../src/heater.js';
import {openWorkoutDatabase} from '../src/workouts/db.js';
import {ShellyError} from '../src/shelly.js';
import {FakeShelly} from '../scripts/fake-shelly.mjs';

const MIN = 60_000;
const HEATER_IP = '192.168.1.60';
const OTHER_IP = '192.168.1.77';

/**
 * Hütte mit Heizungs-Steckdose, einer fremden Steckdose (an, versorgt etwas) und simuliertem Raum.
 * Der Raum wärmt sich, solange die Heizung Strom zieht (riseKPerMin), und kühlt sonst langsam ab.
 */
function rig({
  room = 10,
  heaterW = 1500,
  watts = 1500,
  riseKPerMin = 0.25,
  db = openWorkoutDatabase(':memory:'),
} = {}) {
  const r = {
    now: Date.UTC(2026, 11, 18, 16),
    room,
    ok: true,
    trust: 1,
    connected: true,
    /** @type {any} */
    control: null,
    /** @type {number | null} */
    rideId: null,
    /** @type {string[]} */
    events: [],
    /** So viele Switch.Set scheitern (Zeitüberschreitung). */
    failSet: 0,
    /** Vor jedem Einschalten (z. B. „jemand schaltet gerade aus“). @type {(() => void) | null} */
    beforeOn: null,
    /** Probe-Pause hält hier an. @type {Promise<void> | null} */
    gate: null,
  };
  const clock = () => r.now;
  const dev = new FakeShelly({clock, heaterW});
  const other = new FakeShelly({id: 'shellyplugsg3-111111111111', name: 'Kühlschrank', clock, heaterW: 210});
  other.output = true;
  /** @type {Record<string, FakeShelly>} */
  const net = {[HEATER_IP]: dev, [OTHER_IP]: other};
  const unreachable = {
    info: async () => {
      throw new ShellyError('nicht erreichbar', 'unreachable');
    },
  };
  const h = new Heater({
    db,
    clock,
    rideId: () => r.rideId,
    event: (_k, d) => r.events.push(d),
    connect: (host, _pw, expectId) => {
      const d = net[host];
      if (!d)
        return /** @type {any} */ ({
          info: unreachable.info,
          status: unreachable.info,
          set: unreachable.info,
          getConfig: unreachable.info,
          setConfig: unreachable.info,
        });
      const c = d.client();
      // wie ShellyClient mit expectId: RPC-Antworten eines anderen Geräts gelten als „nicht erreichbar“
      const own = () => {
        if (expectId && d.id !== expectId) throw new ShellyError(`anderes Gerät (${d.id})`, 'unreachable');
      };
      return /** @type {any} */ ({
        info: c.info,
        status: async () => (own(), c.status()),
        getConfig: async () => (own(), c.getConfig()),
        setConfig: async (/** @type {any} */ x) => (own(), c.setConfig(x)),
        set: async (/** @type {boolean} */ on, /** @type {number | null} */ t) => {
          own();
          if (r.failSet > 0) {
            r.failSet--;
            throw new ShellyError('Zeitüberschreitung', 'unreachable');
          }
          if (on) r.beforeOn?.();
          return c.set(on, t);
        },
      });
    },
    resolve: async id => Object.entries(net).find(([, d]) => d.id === id)?.[0] ?? null,
    browse: async () =>
      Object.entries(net).map(([address, d]) => ({instance: d.id, host: `${d.id}.local`, address, port: 80})),
    sleep: async ms => {
      r.now += ms;
      if (r.gate) await r.gate;
    },
  });
  const snap = () => ({
    measurements: {temperature: {status: r.ok ? 'valid' : 'stale', value: r.ok ? r.room : null}},
    links: {sensor: {connected: r.connected}},
    readiness: {room: {ok: r.ok}},
    climate: {trust: r.trust},
    control: r.control,
  });
  /** Sekunden vorspulen: Raum entwickelt sich, Heizung macht ihren Schritt. */
  async function run(seconds) {
    for (let i = 0; i < seconds; i++) {
      r.now += 1000;
      dev.advance();
      r.room += dev.power() > 0 ? riseKPerMin / 60 : -0.01 / 60;
      h.snap = snap();
      await h.step(r.now);
    }
  }
  async function setup() {
    h.snap = snap();
    const res = await h.setup({host: HEATER_IP, deviceId: dev.id, watts});
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  return {r, h, dev, other, net, run, setup, snap, db};
}

test('4.3: Thermostat, Aufheizrate, Vorlauf, Raumwerte, Wind, Einstellwerte', () => {
  // Aufheizen: durchheizen bis Ziel + 0,3 K; halten: ein unter Ziel − 0,5 K
  assert.equal(wantHeat({room: 14.9, target: 15, on: false, reached: false}), true);
  assert.equal(wantHeat({room: 15.3, target: 15, on: true, reached: false}), false);
  assert.equal(wantHeat({room: 14.7, target: 15, on: false, reached: true}), false, 'Hysterese hält aus');
  assert.equal(wantHeat({room: 14.7, target: 15, on: true, reached: true}), true, 'Hysterese hält an');
  assert.equal(wantHeat({room: 14.5, target: 15, on: false, reached: true}), true);
  assert.equal(heatRate([], 5).rate, HEATER.defaultRate);
  const runs = [
    {startC: 5, riseK: 10, minutes: 50},
    {startC: 6, riseK: 9, minutes: 30},
    {startC: 15, riseK: 2, minutes: 4}, // zu kurz
    {startC: 14, riseK: 4, minutes: 8},
  ];
  assert.deepEqual(heatRate(runs, 5), {rate: 0.25, learned: 2}, 'Median ähnlicher Starttemperatur');
  assert.equal(heatRate(runs, 30).learned, 3, 'ohne ähnliche: alle');
  assert.equal(leadMinutes(10, 15, 0.25), 20);
  assert.equal(leadMinutes(14.9, 15, 0.25), 10, 'mindestens 10 min');
  assert.equal(leadMinutes(0, 22, 0.05), 120, 'höchstens 120 min');
  assert.equal(leadMinutes(null, 15, 0.25), 120);
  const ok = {
    measurements: {temperature: {status: 'valid', value: 9}},
    links: {sensor: {connected: true}},
    readiness: {room: {ok: true}},
    climate: {trust: 1},
  };
  assert.deepEqual(roomOf(ok), {value: 9, ok: true});
  assert.equal(roomOf({...ok, climate: {trust: 0.25}}).ok, false, 'Restwärme unbekannt');
  assert.equal(roomOf({...ok, readiness: {room: {ok: false}}}).ok, false);
  assert.equal(roomOf({...ok, links: {sensor: {connected: false}}}).ok, false);
  assert.equal(roomOf(null).ok, false);
  const since = Date.UTC(2026, 11, 18, 16);
  assert.equal(windRequested({autoArmed: true, requestedLevel: 'I'}, since), true);
  assert.equal(windRequested({autoArmed: true, requestedLevel: null}, since), false);
  const sent = {sentLevel: 'II', lastCommandTime: new Date(since + 5000).toISOString()};
  assert.equal(windRequested(sent, since), true, 'Lüfterbefehl in der Fahrt');
  assert.equal(windRequested({...sent, lastCommandTime: new Date(since - 5000).toISOString()}, since), false);
  assert.equal(windRequested({...sent, sentLevel: 'Aus'}, since), false);
  assert.equal(settingValue('targetC', 15.2), 15);
  assert.equal(settingValue('targetC', 23), null);
  assert.equal(settingValue('priceEurKwh', 0.354), 0.35);
  assert.equal(settingValue('watts', '1500'), null);
});

test('4.3: Einrichtung – nur ausgeschaltete Steckdose mit passender Geräte-ID; Passwort nie lesbar', async () => {
  const {h, dev, other, snap} = rig();
  h.snap = snap();
  let res = await h.setup({host: OTHER_IP, deviceId: other.id, watts: 1500});
  assert.equal(res.code, 409);
  assert.match(res.error, /gerade an/);
  res = await h.setup({host: HEATER_IP, deviceId: other.id});
  assert.equal(res.code, 409, 'andere Geräte-ID unter der Adresse');
  res = await h.setup({host: '8.8.8.8', deviceId: dev.id});
  assert.equal(res.code, 400);
  res = await h.setup({host: HEATER_IP, deviceId: dev.id, watts: 1500, password: 'pw-123'});
  assert.equal(res.ok, true, 'Passwort gesetzt, aber Gerät ohne Anmeldung: trotzdem lesbar');
  res = await h.setup({host: HEATER_IP, deviceId: dev.id, watts: 1500});
  assert.equal(res.ok, true);
  assert.equal(h.config.password, 'pw-123', 'erneut übernommen ohne Passwort: bisheriges bleibt');
  assert.deepEqual(dev.configs.at(-1), {initial_state: 'off', auto_on: false, power_limit: 1800});
  assert.match(res.applied.text, /Leistungsgrenze 1800 W/);
  assert.equal(other.sets.length + other.configs.length, 0, 'fremde Steckdose nie angefasst');
  await h.updateSettings({password: 'pw-123', targetC: 16});
  const info = h.info();
  assert.equal(info.config.hasPassword, true);
  assert.equal(info.config.targetC, 16);
  assert.ok(!JSON.stringify(info).includes('pw-123'), 'Passwort nie in einer Antwort');
  assert.equal((await h.updateSettings({maxRoomC: 40})).code, 400);
  // Discover zeigt beide, die fremde als „in Benutzung“
  const found = await h.discover();
  assert.equal(found.ok, true);
  const byId = Object.fromEntries(found.devices.map(d => [d.id, d]));
  assert.equal(byId[other.id].inUse, true);
  assert.equal(byId[other.id].watts, 210);
  assert.equal(byId[dev.id].configured, true);
});

test('4.3: Jetzt vorheizen – Aufheizen mit Rückfall-Timer, Erneuern, warm, halten, nach Haltezeit aus', async () => {
  const {r, h, dev, other, run, setup} = rig({room: 10});
  await setup();
  const res = await h.start({targetC: 15});
  assert.equal(res.ok, true);
  assert.equal(dev.output, true, 'sofort an');
  assert.equal(dev.sets.at(-1).toggle_after, HEATER.toggleAfterS);
  assert.equal(h.view().phase, 'heating');
  const t0 = r.now;
  await run(5 * 60);
  const renewals = dev.sets.filter(s => s.on && s.at > t0);
  assert.ok(renewals.length >= 2, 'Rückfall-Timer alle 2 min erneuert');
  assert.ok(renewals.every(s => s.toggle_after === 600));
  const v = h.view();
  assert.ok(v.warmAt && v.warmAt > r.now, 'voraussichtlich warm um …');
  assert.ok(v.wh > 100, `Energie gezählt (${v.wh} Wh)`);
  await run(17 * 60); // 10 °C + 22 min × 0,25 K/min ≈ 15,5 °C
  assert.equal(h.view().phase, 'warm');
  assert.equal(dev.output, false, 'aus ab Ziel + 0,3 K');
  // Halten: abkühlen bis unter 14,5 °C → wieder an (simuliert schneller Abfall)
  r.room = 14.4;
  await run(3 * 60);
  assert.equal(dev.output, true, 'Hysterese: wieder an');
  await run(45 * 60);
  assert.equal(h.session, null, 'nach 45 min warm ohne Fahrt beendet');
  assert.equal(dev.output, false);
  assert.match(h.view().last.message, /45 min warm gehalten/);
  assert.equal(h.runs.length, 1, 'Aufheizrate gelernt');
  assert.ok(Math.abs(h.runs[0].riseK / h.runs[0].minutes - 0.25) < 0.05);
  assert.equal(other.sets.length, 0);
  const row = h.info().sessions[0];
  assert.ok(row.wh > 500 && row.costEur > 0.1, JSON.stringify(row));
  assert.equal(row.reachedMinutes, 20);
});

test('4.3: Thermostat schaltet höchstens alle 3 min (Sicherheit sofort)', async () => {
  const {r, h, dev, run, setup} = rig({room: 14.8});
  await setup();
  await h.start({targetC: 15});
  assert.equal(dev.output, true);
  r.room = 15.4;
  await run(1);
  assert.equal(dev.output, true, 'noch keine 3 min seit dem Einschalten');
  await run(3 * 60);
  assert.equal(dev.output, false);
  r.room = 14.0;
  await run(60);
  assert.equal(dev.output, false, 'Mindestabstand');
  await run(2 * 60 + 5);
  assert.equal(dev.output, true);
  r.room = 26.2;
  await run(1);
  assert.equal(dev.output, false, 'Raumgrenze sofort');
  assert.match(h.view().last.message, /Sicherheit: Raum 26,2 °C/);
});

for (const [name, setupFault, expect] of [
  ['Steckdose meldet Fehler', ({dev}) => (dev.errors = ['overtemp']), /Steckdose meldet overtemp/],
  ['Stecker zu warm', ({dev}) => (dev.tempC = 75), /Stecker 75 °C warm/],
  ['Heizung zieht zu viel', ({dev}) => (dev.heaterW = 2100), /zieht 2100 W/],
]) {
  test(`4.3: Sicherheit – ${name}: sofort aus, Ende`, async () => {
    const x = rig({room: 8});
    await x.setup();
    await x.h.start({targetC: 15});
    await x.run(10);
    assert.equal(x.dev.output, true);
    setupFault(x);
    await x.run(6);
    assert.equal(x.dev.output, false);
    assert.equal(x.h.session, null);
    assert.match(x.h.view().last.message, expect);
    assert.equal(x.h.view().last.tone, 'crit');
  });
}

test('4.3: Sicherheit – Heizung zieht keinen Strom (2 min), Laufzeit höchstens 3 h', async () => {
  const a = rig({room: 8, heaterW: 0});
  await a.setup();
  await a.h.start({targetC: 15});
  await a.run(110);
  assert.equal(a.dev.output, true, 'noch innerhalb von 2 min');
  await a.run(20);
  assert.equal(a.dev.output, false);
  assert.match(a.h.view().last.message, /zieht keinen Strom/);

  const b = rig({room: 0, riseKPerMin: 0.01});
  await b.setup();
  await b.h.start({targetC: 22});
  await b.run(179 * 60);
  assert.equal(b.dev.output, true);
  await b.run(61);
  assert.equal(b.dev.output, false);
  assert.match(b.h.view().last.message, /höchstens 3 h/);
});

test('4.3: Sicherheit – Raumtemperatur fehlt: sofort aus, nach 5 min Ende; zurück: weiter', async () => {
  const {r, h, dev, run, setup} = rig({room: 9});
  await setup();
  assert.equal((await h.start()).ok, true);
  r.ok = false;
  await run(1);
  assert.equal(dev.output, false, 'sofort aus');
  assert.equal(h.view().paused, true);
  r.ok = false;
  await run(1);
  r.ok = true;
  await run(5);
  assert.equal(dev.output, false, 'flackernder Sensor: kein Schalten im Sekundentakt');
  await run(3 * 60);
  assert.equal(dev.output, true, 'Werte zurück: weiter');
  r.trust = 0.25; // „Restwärme unbekannt“
  await run(5 * 60 + 2);
  assert.equal(h.session, null);
  assert.equal(dev.output, false);
  assert.match(h.view().last.message, /Keine verlässliche Raumtemperatur/);
  // Ohne verlässliche Temperatur kein Sofortstart
  assert.equal((await h.start()).code, 409);
});

test('4.3: Steckdose nicht erreichbar – nach 3 min Ende; der Rückfall-Timer schaltet selbst ab', async () => {
  const {h, dev, run, setup} = rig({room: 9});
  await setup();
  await h.start();
  await run(10);
  dev.down = true;
  await run(3 * 60 + 10);
  assert.equal(h.session, null);
  assert.match(h.view().last.message, /nicht erreichbar/);
  assert.match(h.view().last.message, /spätestens 10 min selbst ab/);
  dev.down = false;
  await run(HEATER.toggleAfterS);
  assert.equal(dev.output, false, 'Shelly hat selbst abgeschaltet');
});

test('4.3: Nie ein fremdes Gerät – neue IP per mDNS (Geräte-ID), sonst kein Schalten', async () => {
  const {r, h, dev, other, net, run, setup} = rig({room: 9});
  await setup();
  // DHCP: unter der alten Adresse antwortet jetzt die fremde Steckdose (aus), die Heizung hat .61
  other.output = false;
  net[HEATER_IP] = other;
  net['192.168.1.61'] = dev;
  delete net[OTHER_IP];
  await run(31);
  assert.equal((await h.start()).ok, true);
  assert.equal(dev.output, true, 'Heizung unter neuer Adresse geschaltet');
  assert.equal(h.config.host, '192.168.1.61');
  assert.equal(other.sets.length, 0, 'fremde Steckdose nie geschaltet');
  await h.stop();
  // Heizung verschwunden, fremde antwortet unter beiden Adressen: nichts schalten
  delete net['192.168.1.61'];
  net['192.168.1.61'] = other;
  r.now += 2 * MIN;
  const res = await h.start();
  assert.equal(other.sets.length, 0, 'auch nicht beim Start');
  assert.equal(other.output, false);
  assert.ok(res.ok === false || h.view().error, 'Fehler sichtbar');
  if (h.session) await h.stop();
  assert.equal(other.sets.length, 0, 'auch nicht beim Beenden');
});

test('4.3: Fahrt – heizt bis zum Ziel, aus sobald Wind angefordert wird; Fahrtende: aus', async () => {
  const a = rig({room: 11});
  await a.setup();
  await a.h.start({targetC: 15});
  a.r.rideId = 7;
  await a.run(30);
  assert.equal(a.h.view().phase, 'ride');
  assert.equal(a.dev.output, true);
  assert.ok(a.r.events.some(e => /Fahrt läuft/.test(e)));
  a.r.control = {autoArmed: true, requestedLevel: 'I'};
  await a.run(1);
  assert.equal(a.dev.output, false);
  assert.equal(a.h.session, null);
  assert.match(a.h.view().last.message, /Lüfter läuft/);

  const b = rig({room: 11});
  await b.setup();
  await b.h.start({targetC: 15});
  b.r.rideId = 8;
  await b.run(10);
  b.r.rideId = null;
  await b.run(1);
  assert.equal(b.dev.output, false);
  assert.match(b.h.view().last.message, /Fahrt beendet/);

  const c = rig({room: 15.5});
  await c.setup();
  await c.h.start({targetC: 15});
  c.r.rideId = 9;
  c.r.room = 16.1;
  await c.run(1);
  assert.equal(c.h.session, null, 'Ziel + 1 K in der Fahrt: aus');
  assert.match(c.h.view().last.message, /Warm genug/);
});

test('4.3: Warm um – Start so früh wie die Aufheizzeit es braucht; Fahrt vorher startet sofort', async () => {
  const {r, h, dev, run, setup} = rig({room: 10});
  await setup();
  const ready = r.now + 60 * MIN;
  const res = await h.start({targetC: 15, readyAt: ready});
  assert.equal(res.ok, true);
  assert.equal(h.view().phase, 'planned');
  assert.equal(h.view().startAt, ready - 20 * MIN, '5 K bei 0,25 K/min = 20 min Vorlauf');
  await run(37 * 60);
  assert.equal(dev.sets.length, 0, 'vor dem Start nichts geschaltet');
  // der Raum kühlt weiter ab: der Vorlauf wächst mit (≈ 38 min statt 40 min)
  await run(3 * 60);
  assert.equal(dev.output, true);
  assert.equal(h.view().phase, 'heating');
  assert.equal((await h.start({readyAt: r.now - 1})).code, 400);
  assert.equal(
    (await h.start({readyAt: r.now + 25 * 60 * MIN + 1})).code,
    400,
    'höchstens 25 h (Zeitumstellung)',
  );

  const b = rig({room: 10});
  await b.setup();
  await b.h.start({readyAt: b.r.now + 90 * MIN});
  b.r.rideId = 3;
  await b.run(1);
  assert.equal(b.dev.output, true, 'Fahrt vor der Zeit: sofort heizen');
});

test('4.3: Neustart – Heizung an ohne Vorheizen wird ausgeschaltet; offenes Vorheizen geht weiter', async () => {
  const db = openWorkoutDatabase(':memory:');
  const a = rig({room: 10, db});
  await a.setup();
  a.dev.output = true; // z. B. von Hand in der Shelly-App
  const fresh = new Heater({db, clock: () => a.r.now, connect: host => a.net[host].client()});
  fresh.snap = a.snap();
  await fresh.step(a.r.now);
  assert.equal(a.dev.output, false);
  assert.match(fresh.view().last.message, /ohne Vorheizen – ausgeschaltet/);

  await a.h.start({targetC: 15});
  await a.run(60);
  const again = new Heater({db, clock: () => a.r.now, connect: host => a.net[host].client()});
  assert.ok(again.session, 'offenes Vorheizen übernommen');
  again.snap = a.snap();
  await again.step(a.r.now + 1000);
  assert.equal(a.dev.output, true, 'nicht ausgeschaltet');
  assert.equal(a.dev.sets.at(-1).toggle_after, 600, 'Rückfall-Timer neu gesetzt');
  // nach mehr als 3 h: geschlossen
  const late = new Heater({db, clock: () => a.r.now + 4 * 60 * MIN, connect: host => a.net[host].client()});
  assert.equal(late.session, null);
});

test('4.3: Probe – misst die Leistung und schaltet wieder aus', async () => {
  const a = rig();
  await a.setup();
  let res = await a.h.test();
  assert.equal(res.ok, true);
  assert.equal(res.result.ok, true);
  assert.equal(res.result.watts, 1500);
  assert.equal(a.dev.output, false);
  assert.equal(a.dev.sets[0].toggle_after, HEATER.testToggleS, 'auch die Probe mit Rückfall-Timer');
  const b = rig({heaterW: 0});
  await b.setup();
  res = await b.h.test();
  assert.equal(res.result.ok, false);
  assert.match(res.result.text, /Thermostat am Heizgerät/);
  assert.equal(b.dev.output, false);
  await b.h.start({readyAt: b.r.now + 60 * MIN});
  assert.equal((await b.h.test()).code, 409, 'nicht während des Vorheizens');
  assert.equal((await b.h.remove()).code, 409);
  await b.h.stop();
  assert.equal((await b.h.remove()).ok, true);
  assert.equal(b.h.view().configured, false);
});

test('4.3: API – Zustand, Start, Stopp; Passwort nie in der Antwort; Live-Strom trägt die Heizung', async () => {
  const {hashPin, PinAuth} = await import('../src/auth.js');
  const {TelemetryStore} = await import('../src/store.js');
  const {createAppServer} = await import('../src/http.js');
  const {liveOf} = await import('../src/live-stream.js');
  const x = rig({room: 9});
  await x.setup();
  await x.h.updateSettings({password: 'sehr-geheim'});
  const store = new TelemetryStore();
  const auth = new PinAuth({pinHash: hashPin('48151623')});
  const server = createAppServer(store, {auth, heater: x.h, clock: () => x.r.now});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const post = (path, body, cookie) =>
    fetch(base + path, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base, Cookie: cookie},
      body: JSON.stringify(body ?? {}),
    });
  try {
    assert.equal((await fetch(base + '/api/heater')).status, 401);
    const login = await post('/api/login', {pin: '48151623'}, '');
    const cookie = String(login.headers.get('set-cookie')).split(';')[0];
    let r = await fetch(base + '/api/heater', {headers: {Cookie: cookie}});
    let text = await r.text();
    assert.equal(r.status, 200);
    assert.ok(!text.includes('sehr-geheim'));
    assert.equal(JSON.parse(text).config.hasPassword, true);
    x.h.snap = x.snap();
    r = await post('/api/heater/start', {targetC: 14}, cookie);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).heater.phase, 'heating');
    assert.equal(x.dev.output, true);
    const live = liveOf(store.snapshot(x.r.now));
    assert.equal(live.training.heater.phase, 'heating');
    assert.equal(live.training.heater.target, 14);
    r = await post('/api/heater/probe', {host: '1.1.1.1'}, cookie);
    assert.equal(r.status, 400);
    r = await post('/api/heater/stop', {}, cookie);
    assert.equal(r.status, 200);
    assert.equal(x.dev.output, false);
    text = await (await fetch(base + '/api/heater', {headers: {Cookie: cookie}})).text();
    assert.ok(!text.includes('sehr-geheim'));
    r = await post('/api/heater/settings', {targetC: 99}, cookie);
    assert.equal(r.status, 400);
    r = await post('/api/heater/settings', 5, cookie);
    assert.ok(r.status < 500, `kein Objekt als Body: ${r.status}`);
    r = await fetch(base + '/api/heater/stop', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Origin: base, Cookie: cookie},
      body: '{}',
    });
    assert.equal(r.status, 403, 'ohne X-Smart-Rad-Command nichts schalten');
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('4.3: Anzeige – Zustand, Zeile, Zeiten, Energie, Ergebnis; nächste Uhrzeit', async () => {
  const {heaterView, nextClockTime} = await import('../src/public/js/core.js');
  assert.equal(heaterView(null), null);
  assert.equal(heaterView({configured: false}), null);
  const at = new Date(2026, 11, 18, 18, 12).getTime();
  const base = {
    configured: true,
    name: 'Heizung Hütte',
    on: true,
    watts: 1480.4,
    room: 9.84,
    target: 15,
    readyAt: null,
    startAt: null,
    warmAt: null,
    holdUntil: null,
    startedAt: 1,
    wh: 420,
    costEur: 0.15,
    paused: false,
    error: null,
    last: null,
  };
  let v = heaterView({...base, phase: 'heating', warmAt: at});
  assert.equal(v?.state, 'Heizt');
  assert.equal(v?.tone, 'hot');
  assert.equal(v?.line, '9,8 °C → 15,0 °C · 1480 W');
  assert.equal(v?.when, 'warm um ~18:12');
  assert.equal(v?.energy, '0,42 kWh · 0,15 €');
  v = heaterView({
    ...base,
    phase: 'planned',
    on: false,
    startedAt: null,
    readyAt: at,
    startAt: at - 20 * MIN,
  });
  assert.equal(v?.state, 'Geplant');
  assert.equal(v?.when, 'Start ~17:52 · warm um 18:12');
  assert.equal(v?.energy, null, 'vor dem Start keine Energie');
  v = heaterView({...base, phase: 'warm', on: false, holdUntil: at});
  assert.equal(v?.when, 'hält bis 18:12');
  assert.equal(v?.line, '9,8 °C → 15,0 °C · aus');
  v = heaterView({...base, phase: 'heating', paused: true});
  assert.equal(v?.state, 'Pause');
  assert.equal(v?.tone, 'warn');
  v = heaterView({
    ...base,
    phase: 'off',
    on: false,
    wh: null,
    last: {message: 'Sicherheit: Stecker 75 °C warm – Heizung aus', tone: 'crit', at, wh: 800, costEur: 0.28},
  });
  assert.equal(v?.active, false);
  assert.equal(v?.last?.tone, 'crit');
  assert.equal(v?.last?.text, '18:12 · Sicherheit: Stecker 75 °C warm – Heizung aus · 0,80 kWh · 0,28 €');
  const now = new Date(2026, 11, 18, 17, 0).getTime();
  assert.equal(nextClockTime('18:00', now), new Date(2026, 11, 18, 18, 0).getTime());
  assert.equal(nextClockTime('16:30', now), new Date(2026, 11, 19, 16, 30).getTime(), 'vorbei: morgen');
  assert.equal(nextClockTime('17:00', now), new Date(2026, 11, 19, 17, 0).getTime());
  for (const bad of ['24:00', '7', 'x', '', '12:60']) assert.equal(nextClockTime(bad, now), null, bad);
});

test('4.3: Nie ein fremdes Gerät – auch während des Heizens: Ende ohne fremdes Schalten, danach sicher aus', async () => {
  const {r, h, dev, other, net, run, setup} = rig({room: 9});
  await setup();
  assert.equal((await h.start()).ok, true);
  await run(10);
  assert.equal(dev.output, true);
  // DHCP-Tausch während des Heizens: unter der alten Adresse die fremde Steckdose (an, versorgt etwas)
  net[HEATER_IP] = other;
  net['192.168.1.61'] = dev;
  delete net[OTHER_IP];
  await run(20);
  assert.equal(h.config.host, '192.168.1.61', 'per Geräte-ID wiedergefunden');
  assert.equal(dev.output, true);
  // Heizung verschwindet, die fremde antwortet unter beiden Adressen: Beenden schaltet nichts Fremdes
  net['192.168.1.61'] = other;
  r.now += 2000;
  const res = await h.stop();
  assert.equal(res.ok, true);
  assert.equal(h.session, null);
  assert.match(h.view().last.message, /Ausschalten gescheitert/);
  assert.equal(other.sets.length + other.configs.length, 0, 'fremde Steckdose nie angefasst');
  assert.equal(other.output, true);
  // Heizung taucht unter neuer Adresse wieder auf (Timer läuft noch): wird gefunden und sofort ausgeschaltet
  net['192.168.1.62'] = dev;
  await run(95);
  assert.equal(dev.output, false);
  assert.equal(dev.sets.at(-1).on, false, 'von SMART RAD ausgeschaltet, nicht erst vom Rückfall-Timer');
  assert.equal(h.config.host, '192.168.1.62');
  assert.equal(other.sets.length, 0);
});

test('4.3: Ohne Vorheizen läuft die Heizung nie – Taste/App im Leerlauf: aus; beim Start: aus, mit Wiederholung', async () => {
  const {r, h, dev, run, setup, snap} = rig();
  await setup();
  await run(31);
  dev.output = true; // Taste am Shelly, ohne Timer
  await run(31);
  assert.equal(dev.output, false);
  assert.match(h.view().last.message, /Taste, Shelly-App oder Stromausfall/);
  // Neustart mit laufender Heizung; das erste Ausschalten scheitert
  dev.output = true;
  r.failSet = 1;
  const fresh = new Heater({db: h.db, clock: () => r.now, connect: h.connect});
  for (let i = 0; i < 70; i++) {
    r.now += 1000;
    dev.advance();
    fresh.snap = snap();
    await fresh.step(r.now);
  }
  assert.equal(r.failSet, 0, 'erster Versuch gescheitert');
  assert.equal(dev.output, false, 'wiederholt, bis aus');
  assert.match(fresh.view().last.message, /beim Start ohne Vorheizen/);
});

test('4.3: Von außen ausgeschaltet (Taste, App, Schutz) – Vorheizen endet, nie wieder ein; auch beim Erneuern', async () => {
  const {r, h, dev, run, setup} = rig({room: 9});
  await setup();
  await h.start({targetC: 15});
  await run(30);
  dev.output = false; // Taste am Shelly
  dev.timer = null;
  await run(10);
  assert.equal(h.session, null);
  assert.match(h.view().last.message, /Steckdose wurde ausgeschaltet/);
  const ons = dev.sets.filter(x => x.on).length;
  await run(5 * 60);
  assert.equal(dev.sets.filter(x => x.on).length, ons, 'nie wieder eingeschaltet');
  // Beim Erneuern meldet der Shelly was_on = false (gerade eben von außen aus): sofort aus, Ende
  assert.equal((await h.start({targetC: 15})).ok, true);
  assert.equal(dev.output, true);
  r.beforeOn = () => {
    dev.output = false;
    dev.timer = null;
  };
  await run(HEATER.renewMs / 1000 + 10);
  r.beforeOn = null;
  assert.equal(h.session, null);
  assert.equal(dev.output, false);
  assert.match(h.view().last.message, /Steckdose wurde ausgeschaltet/);
});

test('4.3: Planen – Ziel ändern lässt die Zeit, „Sofort“ startet; höheres Ziel nach warm: neu aufheizen, einmal lernen', async () => {
  const {r, h, dev, run, setup, db} = rig({room: 14});
  await setup();
  const at = r.now + 3 * 60 * MIN;
  await h.start({readyAt: at});
  await h.start({targetC: 16});
  assert.equal(h.view().phase, 'planned', 'nur das Ziel geändert: bleibt geplant');
  assert.equal(h.view().readyAt, at);
  assert.equal(h.view().target, 16);
  assert.equal(dev.sets.length, 0);
  await h.start({readyAt: null});
  assert.equal(h.view().phase, 'heating', '„Sofort starten“');
  assert.equal(dev.output, true);
  await run(12 * 60);
  assert.equal(h.view().phase, 'warm');
  const learned = h.runs.length;
  const reach = () =>
    db.prepare('SELECT reach_c FROM heater_sessions ORDER BY id DESC LIMIT 1').get().reach_c;
  const first = reach();
  await h.start({targetC: 18});
  assert.equal(h.view().phase, 'heating', 'höheres Ziel: wieder aufheizen, Haltezeit später');
  await run(15 * 60);
  assert.equal(h.view().phase, 'warm');
  assert.equal(h.runs.length, learned, 'Aufheizrate nur einmal gelernt');
  assert.equal(reach(), first);
  assert.ok(h.view().holdUntil > r.now, 'Haltezeit ab dem neuen Ziel');
});

test('4.3: Shelly-Einstellungen vor dem Heizen – nicht setzbar: nie einschalten; Auto-Ein wird abgeschaltet', async () => {
  const {h, dev, snap} = rig({room: 9});
  h.snap = snap();
  dev.configError = true;
  let res = await h.setup({host: HEATER_IP, deviceId: dev.id});
  assert.equal(res.ok, true);
  assert.equal(res.applied.ok, false);
  assert.match(res.applied.text, /startet erst, wenn/);
  res = await h.start();
  assert.equal(res.ok, false);
  assert.match(res.error, /Vorheizen nicht gestartet/);
  assert.equal(dev.sets.length, 0, 'nie eingeschaltet');
  assert.equal(h.session, null);
  dev.configError = false;
  res = await h.setup({host: HEATER_IP, deviceId: dev.id});
  assert.deepEqual(
    dev.configs.at(-1),
    {initial_state: 'off', auto_on: false, power_limit: null},
    'ohne Heizleistung: Standard',
  );
  dev.config.auto_on = true; // jemand hat in der Shelly-App Auto-Ein gesetzt
  res = await h.start();
  assert.equal(res.ok, true);
  assert.equal(dev.configs.at(-1).auto_on, false, 'vor dem Heizen abgeschaltet');
  assert.equal(dev.output, true);
  await h.stop();
});

test('4.3: Geplanter Start – kurzer WLAN-Aussetzer: warten; langer: Abbruch (nie blind einschalten)', async () => {
  const {r, h, dev, run, setup} = rig({room: 12});
  await setup();
  await h.start({readyAt: r.now + 30 * MIN});
  // Startzeit wandert mit dem abkühlenden Raum: bis kurz davor
  while (h.view().startAt - r.now > 3000) await run(1);
  dev.down = true;
  await run(60);
  assert.equal(h.view().phase, 'planned', 'wartet auf die Steckdose');
  assert.equal(dev.sets.length, 0);
  dev.down = false;
  await run(20);
  assert.equal(h.view().phase, 'heating');
  assert.equal(dev.output, true);
  await h.stop();
  await h.start({readyAt: r.now + 30 * MIN});
  dev.down = true;
  await run(Math.ceil((h.view().startAt - r.now) / 1000) + 4 * 60);
  assert.equal(h.session, null);
  assert.match(h.view().last.message, /Vorheizen nicht gestartet/);
  assert.equal(dev.output, false);
});

test('4.3: Probe und Takt greifen nie gleichzeitig zu', async () => {
  const {r, h, dev, setup, snap} = rig();
  await setup();
  /** @type {() => void} */
  let release = () => {};
  r.gate = new Promise(res => (release = res));
  const probe = h.test();
  await new Promise(res => setImmediate(res));
  assert.equal(dev.output, true, 'Probe läuft');
  h.tick(snap());
  await new Promise(res => setImmediate(res));
  assert.equal(dev.output, true, 'Takt wartet (sonst schaltete er die „Heizung ohne Vorheizen“ aus)');
  assert.equal(dev.sets.length, 1);
  r.gate = null;
  release();
  assert.equal((await probe).result.ok, true);
  await h.chain;
  assert.equal(dev.output, false);
  assert.doesNotMatch(h.view().last?.message ?? '', /ohne Vorheizen/);
});

test('4.3: Uhr springt zurück – Abfragen und Erneuern laufen weiter; neue Adresse nur im eigenen Netz', async () => {
  const {r, h, dev, net, run, setup} = rig({room: 9, riseKPerMin: 0.02});
  await setup();
  await h.start({targetC: 15});
  await run(60);
  r.now -= 30 * MIN; // NTP-Korrektur
  const before = dev.sets.filter(x => x.on).length;
  await run(HEATER.renewMs / 1000 + 10);
  assert.ok(dev.sets.filter(x => x.on).length > before, 'Rückfall-Timer weiter erneuert');
  assert.ok(h.dev.at !== null && r.now - h.dev.at <= HEATER.pollActiveMs + 1000, 'Zustand weiter gelesen');
  assert.ok(h.session, 'Vorheizen läuft weiter');
  await h.stop();
  delete net[HEATER_IP];
  net['8.8.8.8'] = dev;
  await run(65);
  assert.equal(h.config.host, HEATER_IP, 'keine Adresse außerhalb des eigenen Netzes übernommen');
});
