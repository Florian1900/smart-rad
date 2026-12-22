// 4.0 Fundament: Wachhalten (Zustandsautomat mit Attrappe), Aufräum-Bereich der Ansichten, sicheres
// Einhängen und die Pille der Statuszeile.
import test from 'node:test';
import assert from 'node:assert/strict';

const {createAwake, stayAwake, wakeMode, IDLE_MS, RETRY_MS, MISSING_MS} = await import(
  '../src/public/js/awake.js'
);
const {createFullscreen} = await import('../src/public/js/fullscreen.js');
const {createScope, mountView, unmountView, topPill} = await import('../src/public/js/shell.js');
const {createStore} = await import('../src/public/js/store.js');

const flush = () => new Promise(r => setImmediate(r));

/** Sperre wie WakeLockSentinel: release() gibt frei und meldet „release“. */
function fakeLock() {
  const fns = [];
  return {
    released: false,
    addEventListener: (_t, fn) => fns.push(fn),
    release() {
      this.released = true;
      for (const f of fns) f();
      return Promise.resolve();
    },
    /** Das System gibt frei (Energiesparen, Seite verdeckt). */
    drop() {
      this.released = true;
      for (const f of fns) f();
    },
  };
}

function fakeEnv({lock = true} = {}) {
  const s = {visible: true, t: 100_000, requests: [], plays: 0, pauses: 0, playOk: true, gesture: null};
  const videoFns = {};
  s.fire = type => (videoFns[type] ?? []).forEach(f => f());
  const env = {
    visible: () => s.visible,
    wakeLock: lock
      ? {request: () => new Promise((resolve, reject) => s.requests.push({resolve, reject}))}
      : null,
    video: () => ({
      play() {
        s.plays++;
        return s.playOk ? Promise.resolve() : Promise.reject(new Error('Autoplay'));
      },
      pause() {
        s.pauses++;
        s.fire('pause');
      },
      addEventListener: (type, fn) => (videoFns[type] ??= []).push(fn),
    }),
    onGesture: fn => (s.gesture = fn),
    now: () => s.t,
  };
  return {env, s};
}

test('FEHLER M1: want(true) und gleich want(false) während der Anfrage – die Sperre wird sofort frei', async () => {
  const {env, s} = fakeEnv();
  const a = createAwake(env);
  a.want(true);
  a.want(false);
  assert.equal(s.requests.length, 1);
  const l = fakeLock();
  s.requests[0].resolve(l);
  await flush();
  assert.equal(l.released, true, 'nicht mehr gewollt: freigegeben');
  assert.equal(a.mode, 'off');
});

test('FEHLER M1: refresh() während einer Anfrage fordert keine zweite Sperre an', async () => {
  const {env, s} = fakeEnv();
  const a = createAwake(env);
  a.want(true);
  a.refresh();
  a.refresh();
  assert.equal(s.requests.length, 1, 'eine Anfrage');
  const l = fakeLock();
  s.requests[0].resolve(l);
  await flush();
  assert.equal(s.requests.length, 1, 'danach keine zweite, die Sperre hält');
  assert.equal(a.mode, 'lock');
  assert.equal(l.released, false);
});

test('Wachhalten: vom System bei sichtbarer Seite freigegeben → neu anfordern; gleich wieder → Video', async () => {
  const {env, s} = fakeEnv();
  const a = createAwake(env);
  a.want(true);
  const l1 = fakeLock();
  s.requests[0].resolve(l1);
  await flush();
  s.t += RETRY_MS + 1;
  l1.drop();
  await flush();
  assert.equal(s.requests.length, 2, 'neu angefordert');
  const l2 = fakeLock();
  s.requests[1].resolve(l2);
  await flush();
  assert.equal(a.mode, 'lock');
  // Sofort wieder freigegeben (Energiesparen): nicht im Kreis anfragen, sondern Video
  l2.drop();
  await flush();
  assert.equal(s.requests.length, 2);
  assert.equal(s.plays, 1);
  assert.equal(a.mode, 'off', '„video“ erst, wenn es wirklich läuft');
  s.fire('playing');
  assert.equal(a.mode, 'video');
});

test('Wachhalten: verdeckt freigeben, sichtbar neu anfordern', async () => {
  const {env, s} = fakeEnv();
  const a = createAwake(env);
  a.want(true);
  const l1 = fakeLock();
  s.requests[0].resolve(l1);
  await flush();
  s.visible = false;
  l1.drop(); // Browser gibt beim Verdecken frei
  await a.refresh();
  assert.equal(s.requests.length, 1, 'verdeckt: keine Anfrage');
  assert.equal(a.mode, 'off');
  s.visible = true;
  a.refresh();
  assert.equal(s.requests.length, 2);
  const l2 = fakeLock();
  s.requests[1].resolve(l2);
  await flush();
  assert.equal(a.mode, 'lock');
  a.want(false);
  await flush();
  assert.equal(l2.released, true);
});

test('Wachhalten ohne HTTPS: Video; Autoplay gesperrt → beim nächsten Tippen', async () => {
  const {env, s} = fakeEnv({lock: false});
  s.playOk = false;
  const a = createAwake(env);
  a.want(true);
  await flush();
  assert.equal(s.plays, 1);
  assert.equal(a.mode, 'off');
  assert.equal(typeof s.gesture, 'function');
  s.playOk = true;
  s.gesture();
  s.gesture(); // zweites Ereignis derselben Geste
  assert.equal(s.plays, 2);
  s.fire('playing');
  assert.equal(a.mode, 'video');
  a.want(false);
  assert.equal(a.mode, 'off');
  assert.equal(s.pauses, 1);
});

test('FEHLER 4.5: Das Wachhalte-Video füllt die Fläche – ein kleines hält Chrome nicht wach', async () => {
  const {readFileSync} = await import('node:fs');
  const css = readFileSync(new URL('../src/public/style.css', import.meta.url), 'utf8');
  const rule = /\.awake-video \{([^}]*)\}/.exec(css)?.[1] ?? '';
  for (const want of ['position: fixed', 'inset: 0', 'width: 100%', 'height: 100%', 'pointer-events: none'])
    assert.ok(rule.includes(want), want);
  assert.doesNotMatch(rule, /display: none|visibility: hidden/);
});

test('Wachhalten: hält nichts, wird es alle 10 s neu versucht und gemeldet', async () => {
  const {env, s} = fakeEnv({lock: false});
  s.playOk = false;
  const a = createAwake(env);
  assert.equal(a.method, 'video');
  a.want(true);
  await flush();
  assert.equal(a.missing, false, 'gerade erst angefordert');
  s.t += MISSING_MS;
  assert.equal(a.missing, true, 'Hinweis im Vollbild');
  a.want(true);
  assert.equal(s.plays, 1, 'noch keine 10 s');
  s.t += RETRY_MS;
  s.playOk = true;
  a.want(true);
  assert.equal(s.plays, 2, 'neuer Versuch');
  s.fire('playing');
  assert.equal(a.missing, false);
  s.t += 10 * RETRY_MS;
  a.want(true);
  assert.equal(s.plays, 2, 'läuft: nichts zu tun');
  // Das System hält das Video an (z. B. Anruf): wieder anwerfen
  s.fire('pause');
  assert.equal(a.missing, true);
  a.want(true);
  assert.equal(s.plays, 3);
  a.want(false);
  assert.equal(a.missing, false, 'nicht gewollt, nichts fehlt');
});

test('Wachhalten: nach dem Entsperren beginnt die Frist für den Hinweis neu', async () => {
  const {env, s} = fakeEnv();
  const a = createAwake(env);
  assert.equal(a.method, 'lock');
  a.want(true);
  const l = fakeLock();
  s.requests[0].resolve(l);
  await flush();
  s.visible = false;
  l.drop();
  s.t += 60_000;
  assert.equal(a.missing, false, 'verdeckt fehlt nichts');
  s.visible = true;
  a.refresh();
  assert.equal(a.missing, false, 'die neue Anfrage läuft noch');
  s.t += MISSING_MS;
  assert.equal(a.missing, true);
});

/** Vollbild-Schnittstelle: request() braucht eine Geste (allowed), wie im Browser. */
function fakeFullscreen({allowed = true, enabled = true} = {}) {
  const s = {on: false, allowed, requests: 0, exits: 0, tap: () => {}, hold: null};
  const env = {
    enabled: () => enabled,
    active: () => s.on,
    async request() {
      s.requests++;
      if (s.hold) await s.hold;
      if (!s.allowed) throw new TypeError('Geste fehlt');
      s.on = true;
    },
    async exit() {
      s.exits++;
      s.on = false;
    },
    onTap: fn => (s.tap = fn),
  };
  return {env, s};
}

test('Echtes Vollbild: ohne Geste abgelehnt → das nächste Tippen füllt den Bildschirm', async () => {
  const {env, s} = fakeFullscreen({allowed: false});
  const f = createFullscreen(env);
  s.tap();
  assert.equal(s.requests, 0, 'auf anderen Seiten tut Tippen nichts');
  f.want(true);
  await flush();
  assert.equal(s.on, false);
  s.allowed = true;
  s.tap();
  await flush();
  assert.equal(s.on, true);
  s.tap();
  assert.equal(s.requests, 2, 'schon im Vollbild: keine weitere Anfrage');
  // vom Rand gewischt, Cockpit noch offen
  s.on = false;
  s.tap();
  await flush();
  assert.equal(s.on, true, 'wieder da');
  f.want(false);
  await flush();
  assert.deepEqual([s.on, s.exits], [false, 1]);
  s.tap();
  await flush();
  assert.equal(s.on, false, 'nach dem Verlassen bleibt es aus');
});

test('Echtes Vollbild: verlassen, während die Anfrage läuft → sofort wieder aus', async () => {
  const {env, s} = fakeFullscreen();
  let go = () => {};
  s.hold = new Promise(r => (go = r));
  const f = createFullscreen(env);
  f.want(true);
  f.want(false);
  assert.equal(s.exits, 0, 'noch nichts zu verlassen');
  go();
  await flush();
  assert.deepEqual([s.on, s.exits], [false, 1]);
});

test('Echtes Vollbild: vom Browser nicht unterstützt → keine Anfrage', async () => {
  const {env, s} = fakeFullscreen({enabled: false});
  createFullscreen(env).want(true);
  await flush();
  assert.equal(s.requests, 0);
});

test('FEHLER N6: Vollbild gibt den Bildschirm nach 15 min ohne Leistung und ohne Aufzeichnung frei', () => {
  const base = {area: 'full', recording: false, automatic: false};
  assert.equal(stayAwake({...base, idleMs: 0}), true);
  assert.equal(stayAwake({...base, idleMs: IDLE_MS - 1}), true);
  assert.equal(stayAwake({...base, idleMs: IDLE_MS}), false);
  assert.equal(stayAwake({...base, recording: true, idleMs: 10 * IDLE_MS}), true, 'Aufzeichnung');
  assert.equal(stayAwake({...base, area: 'ride', idleMs: 0}), false, 'Fahren ohne Fahrt');
  assert.equal(stayAwake({...base, area: 'ride', automatic: true, idleMs: 10 * IDLE_MS}), true);
  assert.equal(stayAwake({...base, area: 'settings', recording: true, idleMs: 0}), false);
});

test('Wach halten: Wahl Automatisch / Immer auf Fahren / Nie, alte Einstellung übernommen', () => {
  const idle = {recording: false, automatic: false, idleMs: 10 * IDLE_MS};
  // Immer: auf Fahren und im Vollbild auch ohne Fahrt, anderswo wie automatisch
  assert.equal(stayAwake({...idle, area: 'ride', mode: 'ride'}), true);
  assert.equal(stayAwake({...idle, area: 'full', mode: 'ride'}), true, 'auch nach 15 min Leerlauf');
  assert.equal(stayAwake({...idle, area: 'history', mode: 'ride'}), false);
  // Nie: auch nicht bei Aufzeichnung oder im Vollbild
  for (const area of ['ride', 'full'])
    assert.equal(stayAwake({area, recording: true, automatic: true, idleMs: 0, mode: 'never'}), false);
  // Automatisch: wie bisher
  assert.equal(stayAwake({...idle, area: 'ride', mode: 'auto'}), false);
  assert.equal(stayAwake({...idle, area: 'ride', recording: true, mode: 'auto'}), true);
  // Gespeicherte Werte: 3.x true/false, Unbekanntes → automatisch
  assert.deepEqual([true, false, 'ride', 'never', 'auto', null, 'quatsch', 1].map(wakeMode), [
    'ride',
    'auto',
    'ride',
    'never',
    'auto',
    'auto',
    'auto',
    'auto',
  ]);
  // Ohne Angabe gilt die gespeicherte Wahl (prefs 'srad.wake' im localStorage)
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let stored = null;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {getItem: k => (k === 'srad.wake' ? stored : null)},
  });
  try {
    assert.equal(stayAwake({...idle, area: 'ride'}), false, 'nichts gespeichert: automatisch');
    stored = '"ride"';
    assert.equal(stayAwake({...idle, area: 'ride'}), true);
    stored = '"never"';
    assert.equal(stayAwake({...idle, area: 'full', recording: true}), false);
    stored = 'true';
    assert.equal(stayAwake({...idle, area: 'ride'}), true, '3.x: an');
  } finally {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
    else delete globalThis.localStorage;
  }
});

test('Aufräum-Bereich: Themen, Ereignisse, Zeitgeber und Beobachter enden mit dem Verlassen', async () => {
  const store = createStore({}, {schedule: fn => fn()});
  const scope = createScope(store);
  const seen = [];
  scope.on(['live'], () => seen.push('live'));
  const target = new EventTarget();
  scope.listen(target, 'ping', () => seen.push('ping'));
  let ticks = 0;
  scope.timer(() => ticks++, 5, {repeat: true});
  let fired = false;
  scope.timer(() => (fired = true), 5);
  let disconnected = 0;
  const obs = scope.observe({disconnect: () => disconnected++});
  assert.equal(typeof obs.disconnect, 'function', 'gibt den Beobachter zurück');
  store.emit('live');
  target.dispatchEvent(new Event('ping'));
  assert.deepEqual(seen, ['live', 'ping']);
  scope.dispose();
  scope.dispose(); // zweimal schadet nicht
  store.emit('live');
  target.dispatchEvent(new Event('ping'));
  const before = ticks;
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(seen, ['live', 'ping'], 'abgemeldet');
  assert.equal(ticks, before, 'Intervall gestoppt');
  assert.equal(fired, false, 'Zeitgeber gestoppt');
  assert.equal(disconnected, 1);
  assert.equal(scope.signal.aborted, true);
  let late = 0;
  scope.add(() => late++);
  assert.equal(late, 1, 'nach dem Verlassen sofort aufgeräumt');
});

test('FEHLER N9: wirft mount(), bleibt eine Meldung statt einer leeren Seite', () => {
  const store = createStore({}, {schedule: fn => fn()});
  const main = {};
  const failed = [];
  const scope = createScope(store);
  let calls = 0;
  scope.on(['live'], () => calls++);
  const view = mountView(
    {
      mount() {
        throw new Error('kaputt');
      },
    },
    {main, ctx: {}, route: {area: 'ride'}, scope, fail: (m, e) => failed.push([m, e.message])},
  );
  assert.deepEqual(failed, [[main, 'kaputt']]);
  assert.equal(scope.disposed, true);
  store.emit('live');
  assert.equal(calls, 0);
  assert.doesNotThrow(() => unmountView({view, scope}));
  // Ansicht bekommt den Bereich als 4. Argument; ohne Rückgabe trotzdem abhängbar
  const s2 = createScope(store);
  let got = null;
  const v2 = mountView(
    {mount: (_m, _c, _r, sc) => void (got = sc)},
    {main, ctx: {}, route: {}, scope: s2, fail() {}},
  );
  assert.equal(got, s2);
  unmountView({view: v2, scope: s2});
  assert.equal(s2.disposed, true);
  // unmount() wirft: Bereich wird trotzdem geräumt
  const s3 = createScope(store);
  const bad = {
    unmount() {
      throw new Error('x');
    },
  };
  const err = console.error;
  console.error = () => {};
  try {
    unmountView({view: bad, scope: s3});
  } finally {
    console.error = err;
  }
  assert.equal(s3.disposed, true);
});

test('FEHLER M2: Statuszeile – neutral „Verbinde …“ vor dem ersten Bild, Schlüssel ohne laufende Zeit', () => {
  const issues = [{level: 'crit', text: 'Noch keine Live-Daten empfangen'}];
  assert.deepEqual(topPill({snap: null, stale: true, issues, level: 'crit'}), {
    kind: 'connecting',
    tone: 'idle',
    text: 'Verbinde …',
  });
  const two = [
    {level: 'warn', text: 'Kein gültiges Pulssignal'},
    {level: 'info', text: 'Funkstation nicht erreichbar'},
  ];
  assert.deepEqual(topPill({snap: {}, stale: false, issues: two, level: 'warn'}), {
    kind: 'issue',
    tone: 'warn',
    text: 'Kein gültiges Pulssignal (+1)',
    title: 'Kein gültiges Pulssignal',
  });
  assert.equal(topPill({snap: {}, stale: false, issues: [], level: 'ok'}).kind, 'live');
  // Gleiche Daten → gleicher Schlüssel (app.js baut dann nichts neu, die Zeit setzt nur text())
  const a = JSON.stringify([true, topPill({snap: {}, stale: false, issues: two, level: 'warn'})]);
  const b = JSON.stringify([true, topPill({snap: {}, stale: false, issues: two, level: 'warn'})]);
  assert.equal(a, b);
});
