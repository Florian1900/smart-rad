// 4.0 Fundament: Daten der Oberfläche – session.js mit api-Attrappe (Start, Nachfassen, Start/Stopp/Runde
// gegen veraltete Antworten, Lüfter-Rückfragen) und stream.js (Puffer, Uhrsprung, Verlauf nach Standby).
import test from 'node:test';
import assert from 'node:assert/strict';

const {createSession, BOOT_RETRY_MS} = await import('../src/public/js/session.js');
const {createStore} = await import('../src/public/js/store.js');
const {fanAsk, serverAction} = await import('../src/public/js/model.js');
const {pushPoint, mergePoints, BUFFER_MS, HISTORY_GAP_MS, createStream} = await import(
  '../src/public/js/stream.js'
);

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
    toast: (t, tone) => toasts.push([t, tone]),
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
