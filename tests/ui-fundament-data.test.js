// 4.0 Fundament: Daten der Oberfläche – session.js mit api-Attrappe (Start, Nachfassen, Start/Stopp/Runde
// gegen veraltete Antworten, Lüfter-Rückfragen) und stream.js (Puffer, Uhrsprung, Verlauf nach Standby).
import test from 'node:test';
import assert from 'node:assert/strict';

const {createSession, BOOT_RETRY_MS, ENDED_NOTICE_MS} = await import('../src/public/js/session.js');
const {createStore} = await import('../src/public/js/store.js');
const {fanAsk, serverAction} = await import('../src/public/js/model.js');
const {
  pushPoint,
  mergePoints,
  BUFFER_MS,
  HISTORY_GAP_MS,
  DEVICE_HOLD_MS,
  createStream,
  createDeviceWatch,
  deviceStates,
} = await import('../src/public/js/stream.js');

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
};

/** api-Attrappe: jede Anfrage wartet, bis der Test sie beantwortet. */
function fakeApi() {
  const calls = [];
  const ask = method => (path, body) =>
    new Promise((resolve, reject) => calls.push({method, path, body, resolve, reject, done: false}));
  return {
    calls,
    get: ask('GET'),
    post: ask('POST'),
    /** Älteste offene Anfrage an path beantworten. */
    answer(path, data) {
      const c = calls.find(x => !x.done && x.path === path);
      assert.ok(c, `keine offene Anfrage an ${path}`);
      c.done = true;
      c.resolve(data);
    },
    fail(path, error = Object.assign(new Error('Server nicht erreichbar'), {status: 0})) {
      const c = calls.find(x => !x.done && x.path === path);
      assert.ok(c, `keine offene Anfrage an ${path}`);
      c.done = true;
      c.reject(error);
    },
    count: path => calls.filter(x => x.path === path).length,
    open: path => calls.filter(x => !x.done && x.path === path).length,
  };
}

function setup({confirm = async () => true} = {}) {
  const store = createStore(
    {
      snap: null,
      offset: 0,
      athlete: null,
      smartInfo: null,
      version: '',
      active: null,
      analysis: null,
      recording: {error: null},
      latest: [],
      overview: null,
      activity: [],
      events: [],
      route: {area: 'ride', param: null},
      stopping: false,
      resumedNoted: null,
    },
    {schedule: fn => fn()},
  );
  const api = fakeApi();
  const toasts = [];
  const went = [];
  const asked = [];
  const session = createSession(store, {
    go: h => went.push(h),
    toast: (t, tone, opts) => toasts.push(opts ? [t, tone, opts] : [t, tone]),
    api,
    confirm: async d => {
      asked.push(d.title);
      return confirm(d);
    },
  });
  return {st: store.state, api, toasts, went, asked, session};
}

const APP = {
  version: '4.0.0',
  athlete: {ftp: 250},
  smart: {available: true},
  workouts: {active: null, items: [], recording: {error: null}},
};
const quiet = console.warn;

async function booted(t, opts) {
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000});
  console.warn = () => {};
  t.after(() => (console.warn = quiet));
  const s = setup(opts);
  s.session.boot();
  s.api.answer('/api/app', APP);
  await flush();
  return s;
}

test('FEHLER N3/M4: kein doppelter Abruf beim Start; schlägt /api/app fehl, wird nachgefasst', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000});
  console.warn = () => {};
  t.after(() => (console.warn = quiet));
  const {st, api, session} = setup();
  // nav.install() → onRoute → schedule() noch vor boot()
  session.schedule();
  session.boot();
  assert.equal(api.count('/api/app'), 1, '/api/app einmal');
  assert.equal(api.count('/api/workouts?limit=5'), 0, 'Einheiten kommen mit /api/app');
  api.fail('/api/app');
  await flush();
  assert.equal(st.athlete, null);
  session.schedule();
  assert.equal(api.count('/api/app'), 1, 'nicht sofort wieder');
  t.mock.timers.tick(BOOT_RETRY_MS);
  session.schedule();
  assert.equal(api.count('/api/app'), 2, 'nach 5 s nachgefasst');
  assert.equal(api.count('/api/workouts?limit=5'), 0, 'bis zum Erfolg nichts anderes');
  api.answer('/api/app', APP);
  await flush();
  assert.deepEqual([st.version, st.athlete?.ftp, st.smartInfo?.available], ['4.0.0', 250, true]);
  session.schedule();
  assert.equal(api.count('/api/app'), 2, 'danach nicht mehr');
  assert.equal(api.count('/api/workouts?limit=5'), 0, 'Einheiten frisch aus /api/app');
  t.mock.timers.tick(5000);
  session.schedule();
  assert.equal(api.count('/api/workouts?limit=5'), 1, 'dann im 5-s-Takt');
});

test('FEHLER M10: Start während einer laufenden Abfrage – die veraltete Antwort setzt nichts zurück', async t => {
  const {st, api, toasts, session} = await booted(t);
  t.mock.timers.tick(5000);
  session.schedule(); // Abfrage läuft (vor dem Start gestellt)
  assert.equal(api.open('/api/workouts?limit=5'), 1);
  const started = session.start('Test');
  api.answer('/api/workouts/start', {workout: {id: 7, title: 'Test', started_at: 0}});
  await flush();
  assert.equal(st.active?.id, 7);
  // Die alte Antwort (noch ohne Aufzeichnung) kommt jetzt an
  api.answer('/api/workouts?limit=5', {active: null, items: [], recording: {error: null}});
  await flush();
  assert.equal(st.active?.id, 7, 'nicht zurückgesetzt');
  assert.equal(api.open('/api/workouts?limit=5'), 1, 'gleich neu geladen');
  api.answer('/api/workouts?limit=5', {
    active: {id: 7, title: 'Test', started_at: 0},
    items: [],
    recording: {error: null},
  });
  await started;
  assert.equal(st.active?.id, 7);
  assert.deepEqual(
    toasts.map(([, tone]) => tone),
    ['ok'],
    'nur „Aufzeichnung läuft“, kein „beendet“',
  );
  assert.ok(api.open('/api/workouts/7/analysis') >= 1, 'Analyse angestoßen');
});

test('FEHLER M10: Stopp während einer laufenden Abfrage – die Aufzeichnung kommt nicht zurück', async t => {
  const {st, api, went, asked, session} = await booted(t);
  st.active = {id: 7, title: 'Test', started_at: 0};
  t.mock.timers.tick(5000);
  session.schedule();
  for (const c of api.calls.filter(c => !c.done && c.path.endsWith('/analysis'))) {
    c.done = true;
    c.resolve({analysis: null, workout: {}});
  }
  const stopped = session.stop();
  await flush();
  assert.deepEqual(asked, ['Training beenden?']);
  api.answer('/api/workouts/stop', {workout: {id: 7}});
  await flush();
  assert.equal(st.active, null);
  api.answer('/api/workouts?limit=5', {
    active: {id: 7, title: 'Test', started_at: 0},
    items: [],
    recording: {error: null},
  });
  await flush();
  assert.equal(st.active, null, 'veraltete Antwort verworfen');
  api.answer('/api/workouts?limit=5', {active: null, items: [{id: 7}], recording: {error: null}});
  await stopped;
  assert.equal(st.active, null);
  assert.deepEqual(went, ['#/history/7']);
});

test('FEHLER M10: Runde während einer laufenden Analyse – danach wird frisch geladen', async t => {
  const {st, api, session} = await booted(t);
  st.active = {id: 7, title: 'Test', started_at: 0};
  session.refreshAnalysis();
  const lap = session.lap();
  api.answer('/api/workouts/lap', {lap: 2});
  await flush();
  api.answer('/api/workouts/7/analysis', {analysis: {laps: [1]}, workout: {}});
  await flush();
  assert.equal(st.analysis, null, 'Stand vor der Runde verworfen');
  api.answer('/api/workouts/7/analysis', {analysis: {laps: [1, 2]}, workout: {}});
  await lap;
  assert.deepEqual(st.analysis, {laps: [1, 2]});
  assert.equal(api.count('/api/workouts/7/analysis'), 2);
});

test('Lüfter: Rückfrage abgelehnt sendet nichts, bestätigt sendet mit Bestätigung', async t => {
  let yes = false;
  const {api, asked, session} = await booted(t, {confirm: async () => yes});
  const action = 'toggle_power';
  const ask = fanAsk(action, null);
  assert.ok(ask.dialog, 'Power fragt nach');
  assert.equal(await session.fan(action), false);
  assert.equal(api.count('/api/action'), 0);
  yes = true;
  const sent = session.fan(action);
  await flush();
  assert.equal(asked.length, 2);
  const call = api.calls.find(c => c.path === '/api/action');
  assert.deepEqual(call.body, {action: serverAction(action), confirm: ask.confirm});
  api.answer('/api/action', {message: 'Power gesendet'});
  assert.equal(await sent, true);
  // Ohne Rückfrage (Zustand nur angeben): direkt gesendet
  const direct = 'fan_state_on';
  if (!fanAsk(direct, null).dialog) {
    const p = session.fan(direct);
    await flush();
    assert.equal(asked.length, 2, 'keine weitere Rückfrage');
    api.answer('/api/action', {});
    assert.equal(await p, true);
  }
});

test('FEHLER N7: springt die Server-Uhr zurück, beginnt der Puffer neu statt alles abzulehnen', () => {
  const buf = [];
  const t0 = Date.parse('2026-12-17T18:00:00Z');
  assert.equal(pushPoint(buf, {at: t0}), true);
  assert.equal(pushPoint(buf, {at: t0 + 500}), false, 'zu dicht');
  assert.equal(pushPoint(buf, {at: t0 + 1000}), true);
  assert.equal(pushPoint(buf, {at: t0 - 3000}), false, 'kleines Zurückspringen: ignorieren');
  assert.equal(pushPoint(buf, {at: t0 - 60_000}), true, 'Uhr gestellt: neu beginnen');
  assert.deepEqual(
    buf.map(p => p.at),
    [t0 - 60_000],
  );
  assert.equal(pushPoint(buf, {at: t0 - 59_000}), true, 'danach geht es weiter');
  // Älter als 15,5 min fällt heraus
  pushPoint(buf, {at: t0 - 59_000 + BUFFER_MS + 1000});
  assert.equal(buf.length, 1);
});

test('FEHLER M9: Verlauf und Puffer zusammenführen – Lücke gefüllt, keine doppelten Punkte', () => {
  const t0 = 1_000_000;
  const buffer = [{at: t0}, {at: t0 + 1000}, {at: t0 + 60_000}, {at: t0 + 61_000}];
  const history = [];
  for (let s = 0; s <= 61; s++) history.push({at: t0 + s * 1000 + 300, src: 'h'});
  const m = mergePoints(history, buffer);
  const gaps = m.slice(1).map((p, i) => p.at - m[i].at);
  assert.ok(
    gaps.every(g => g >= 800),
    'mindestens 800 ms Abstand',
  );
  assert.ok(
    m.some(p => p.at === t0 + 30_300),
    'Lücke aus dem Verlauf gefüllt',
  );
  assert.ok(m.length >= 60 && m.length <= 63);
  assert.deepEqual(
    m.map(p => p.at),
    [...m.map(p => p.at)].sort((a, b) => a - b),
  );
});

test('FEHLER M9: nach mehr als 20 s Stille (Standby) wird der Verlauf nachgeladen', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-12-17T18:00:00Z')});
  class FakeSource {
    static CLOSED = 2;
    static last = null;
    constructor() {
      this.fns = {};
      this.readyState = 1;
      FakeSource.last = this;
    }
    addEventListener(type, fn) {
      (this.fns[type] ??= []).push(fn);
    }
    emit(type, data) {
      for (const fn of this.fns[type] ?? []) fn({data: JSON.stringify(data)});
    }
    close() {}
  }
  const saved = {EventSource: globalThis.EventSource, document: globalThis.document};
  globalThis.EventSource = FakeSource;
  globalThis.document = {visibilityState: 'visible'};
  t.after(() => {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
  });
  const store = createStore(
    {snap: null, snapAt: 0, offset: 0, stream: 'connecting', buffer: []},
    {
      schedule: fn => fn(),
    },
  );
  const paths = [];
  const s = createStream(store, {
    log() {},
    api: {get: async p => (paths.push(p), {points: []})},
  });
  s.connect();
  const state = () => ({timestamp: new Date(Date.now()).toISOString(), measurements: {}, control: null});
  FakeSource.last.emit('state', state());
  t.mock.timers.tick(5000);
  FakeSource.last.emit('live', {timestamp: new Date(Date.now()).toISOString(), measurements: {}});
  assert.deepEqual(paths, [], 'kurze Pause: nichts nachladen');
  t.mock.timers.tick(HISTORY_GAP_MS + 5000);
  FakeSource.last.emit('state', state());
  await flush();
  assert.deepEqual(paths, ['/api/history?minutes=15']);
});

test('Verlauf: Ladefehler der Übersicht wird sichtbar, Detailseite lädt die Übersicht nicht im Takt', async t => {
  const {st, api, session} = await booted(t);
  st.route = {area: 'history', param: null};
  session.schedule();
  assert.equal(api.open('/api/training/overview?days=365'), 1);
  api.fail('/api/training/overview?days=365');
  await flush();
  assert.equal(st.overview, null);
  assert.equal(st.overviewError, 'Server nicht erreichbar');
  // nach 10 s neuer Versuch (statt 60 s), Erfolg löscht den Fehler
  t.mock.timers.setTime(Date.now() + 10_000);
  session.schedule();
  api.answer('/api/training/overview?days=365', {items: [{id: 1}]});
  await flush();
  assert.equal(st.overviewError, null);
  assert.equal(st.overview.items.length, 1);
  // Detail einer Einheit: kein Nachladen der Übersicht
  st.route = {area: 'history', param: '1'};
  t.mock.timers.setTime(Date.now() + 120_000);
  session.schedule();
  assert.equal(api.open('/api/training/overview?days=365'), 0);
});

test('Fahren: „Diese Woche“ lädt die Übersicht nur ohne laufende Aufnahme', async t => {
  const {st, api, session} = await booted(t);
  st.route = {area: 'ride', param: null};
  st.active = null;
  session.schedule();
  assert.equal(api.open('/api/training/overview?days=365'), 1);
  api.answer('/api/training/overview?days=365', {items: []});
  await flush();
  assert.deepEqual(st.overview.items, []);
  // Während der Aufnahme: keine Übersicht im Takt (Leistung zählt)
  st.active = {id: 7, started_at: Date.now(), laps: []};
  t.mock.timers.setTime(Date.now() + 120_000);
  session.schedule();
  assert.equal(api.open('/api/training/overview?days=365'), 0);
});

test('Protokoll: eigener Start und Stopp, woanders gestartet/beendet, Neustart – nicht beim ersten Laden', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000});
  console.warn = () => {};
  t.after(() => (console.warn = quiet));
  const {st, api, toasts, session} = setup();
  const texts = () => st.events.map(e => [e.text, e.tone]).reverse();
  // Beim Laden läuft schon eine Aufzeichnung: kein „gestartet“
  session.boot();
  api.answer('/api/app', {
    ...APP,
    workouts: {active: {id: 5, title: 'Vorher', started_at: 0}, items: [], recording: {error: null}},
  });
  await flush();
  assert.deepEqual(texts(), []);
  // Woanders beendet (z. B. Stillstand): längerer Hinweis und Protokoll
  session.refreshWorkouts();
  api.answer('/api/workouts?limit=5', {
    active: null,
    items: [{id: 5, stop_reason: 'Stillstand'}],
    recording: {error: null},
  });
  await flush();
  assert.deepEqual(toasts.at(-1), ['Aufzeichnung beendet: Stillstand', 'warn', {ms: ENDED_NOTICE_MS}]);
  assert.ok(ENDED_NOTICE_MS >= 30_000, 'deutlich länger als ein normaler Hinweis');
  // Woanders gestartet
  t.mock.timers.tick(20_000);
  session.refreshWorkouts();
  const handy = {id: 6, title: 'Handy', started_at: 0};
  api.answer('/api/workouts?limit=5', {active: handy, items: [], recording: {error: null}});
  await flush();
  // Server neu gestartet, dieselbe Einheit läuft weiter
  t.mock.timers.tick(20_000);
  session.refreshWorkouts();
  api.answer('/api/workouts?limit=5', {
    active: handy,
    items: [],
    recording: {error: null, resumed: {workoutId: 6, gapSeconds: 12}},
  });
  await flush();
  // Eigener Stopp
  const stopped = session.stop();
  await flush();
  api.answer('/api/workouts/stop', {workout: {id: 6}});
  await flush();
  api.answer('/api/workouts?limit=5', {active: null, items: [{id: 6}], recording: {error: null}});
  await stopped;
  // Eigener Start: eine Zeile, auch wenn die Abfrage danach dieselbe Einheit bringt
  const started = session.start('Abend');
  api.answer('/api/workouts/start', {workout: {id: 7, title: 'Abend', started_at: 0}});
  await flush();
  api.answer('/api/workouts?limit=5', {
    active: {id: 7, title: 'Abend', started_at: 0},
    items: [],
    recording: {error: null},
  });
  await started;
  assert.deepEqual(texts(), [
    ['Aufzeichnung beendet: Stillstand', 'warn'],
    ['Aufzeichnung gestartet: Handy', 'ok'],
    ['Aufzeichnung nach Neustart fortgesetzt (Lücke 12 s)', 'warn'],
    ['Aufzeichnung beendet: Handy', 'ok'],
    ['Aufzeichnung gestartet: Abend', 'ok'],
  ]);
  assert.ok(
    !toasts.some(([text]) => text === 'Aufzeichnung beendet: Handy'),
    'eigener Stopp: nur „Training gespeichert“',
  );
});

test('Protokoll: Fehler einer Lüfter-Aktion als crit', async t => {
  const {st, api, toasts, session} = await booted(t);
  const p = session.fan('fan_state_on');
  await flush();
  api.fail('/api/action', Object.assign(new Error('Funkstation nicht erreichbar'), {status: 503}));
  assert.equal(await p, false);
  assert.deepEqual(toasts.at(-1), ['Funkstation nicht erreichbar', 'crit']);
  assert.deepEqual(
    st.events.map(e => [e.text, e.tone]),
    [['Funkstation nicht erreichbar', 'crit']],
  );
});

/** Bild mit Geräten wie vom Server (links, devices, hardware). */
const devSnap = ({sensor = true, fresh = true, pulse = true, fan = true, hardware} = {}) => ({
  links: {sensor: {connected: sensor}, fan: {connected: fan}},
  devices: {kickr: {connected: true, fresh}, pulsePresent: pulse},
  hardware: hardware ?? {
    trainer: {present: true, name: 'KICKR CORE'},
    heartRate: {present: true, name: 'COROS'},
    room: {present: true, name: 'SHT31'},
    fan: {present: true, name: 'Vacmaster'},
  },
});

test('Gerätewechsel: nichts beim ersten Bild, entprellt, kurze Aussetzer nicht', () => {
  const w = createDeviceWatch();
  let now = 0;
  const step = (s, ms = 1000) => {
    now += ms;
    return w.next(s, now);
  };
  assert.deepEqual(w.next(devSnap({fresh: false, pulse: false}), now), [], 'erstes Bild: nur merken');
  assert.deepEqual(step(devSnap({fresh: false, pulse: false})), []);
  // Pulssignal kurz da (unter der Haltezeit): nichts
  assert.deepEqual(step(devSnap({fresh: false, pulse: true})), []);
  assert.deepEqual(step(devSnap({fresh: false, pulse: false})), []);
  // Trainer liefert Daten und bleibt dabei: nach der Haltezeit eine Zeile
  const out = [];
  for (let i = 0; i <= DEVICE_HOLD_MS / 1000; i++) out.push(...step(devSnap({pulse: false})));
  assert.deepEqual(out, [{text: 'KICKR CORE liefert Daten', tone: 'ok'}]);
  assert.deepEqual(step(devSnap({pulse: false})), [], 'nur beim Wechsel');
  // Funkstation weg
  const gone = [];
  for (let i = 0; i <= DEVICE_HOLD_MS / 1000; i++) gone.push(...step(devSnap({pulse: false, fan: false})));
  assert.deepEqual(gone, [{text: 'Funkstation offline', tone: 'warn'}]);
});

test('Gerätewechsel: ohne Sensorstation nur eine Zeile; nicht eingerichtete Geräte schweigen', () => {
  const w = createDeviceWatch(0);
  w.next(devSnap(), 0);
  assert.deepEqual(w.next(devSnap({sensor: false, fresh: false, pulse: false}), 1), [
    {text: 'Sensorstation offline', tone: 'crit'},
  ]);
  // Wieder da, Trainer schläft inzwischen: Sensorstation online, Trainer ohne frische Daten
  assert.deepEqual(w.next(devSnap({fresh: false}), 2), [
    {text: 'Sensorstation online', tone: 'ok'},
    {text: 'KICKR CORE: keine frischen Daten', tone: 'warn'},
  ]);
  const noFan = {
    trainer: {present: true, name: 'KICKR'},
    heartRate: {present: false, name: 'Puls'},
    room: {present: true, name: 'SHT31'},
    fan: {present: false, name: 'Lüfter'},
  };
  assert.deepEqual(deviceStates(devSnap({hardware: noFan, fan: false, pulse: false})), {
    sensor: true,
    trainer: true,
    pulse: null,
    fan: null,
  });
  const w2 = createDeviceWatch(0);
  w2.next(devSnap({hardware: noFan}), 0);
  assert.deepEqual(w2.next(devSnap({hardware: noFan, fan: false, pulse: false}), 1), []);
});

test('Gerätewechsel landen über den Live-Strom im Protokoll', t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-12-17T18:00:00Z')});
  class FakeSource {
    static CLOSED = 2;
    static last = null;
    constructor() {
      this.fns = {};
      this.readyState = 1;
      FakeSource.last = this;
    }
    addEventListener(type, fn) {
      (this.fns[type] ??= []).push(fn);
    }
    emit(type, data) {
      for (const fn of this.fns[type] ?? []) fn({data: JSON.stringify(data)});
    }
    close() {}
  }
  const saved = {EventSource: globalThis.EventSource, document: globalThis.document};
  globalThis.EventSource = FakeSource;
  globalThis.document = {visibilityState: 'visible'};
  t.after(() => {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
  });
  const store = createStore(
    {snap: null, snapAt: 0, offset: 0, stream: 'connecting', buffer: []},
    {schedule: fn => fn()},
  );
  const logged = [];
  const s = createStream(store, {
    log: (text, tone) => logged.push([text, tone]),
    api: {get: async () => ({})},
  });
  s.connect();
  const state = over => ({
    ...devSnap(over),
    timestamp: new Date(Date.now()).toISOString(),
    measurements: {},
    control: null,
  });
  FakeSource.last.emit('state', state());
  t.mock.timers.tick(1000);
  FakeSource.last.emit('state', state({pulse: false}));
  // „live“ führt das Bild fort (Geräte aus dem letzten „state“); nach der Haltezeit eine Zeile
  for (let i = 0; i < DEVICE_HOLD_MS / 1000; i++) {
    t.mock.timers.tick(1000);
    FakeSource.last.emit('live', {timestamp: new Date(Date.now()).toISOString(), measurements: {}});
  }
  assert.deepEqual(logged, [['Pulssignal weg', 'warn']]);
});
