// 4.0 Fundament: Steuerkreuz (Richtungskegel, Scrollen ohne Ziel, Enter/<select> am TV) und Verlauf
// (Sprunglink, Blatt/Dialog mit eigenem Eintrag, Vollbild verlassen, Rückkehr nach der Anmeldung).
import test from 'node:test';
import assert from 'node:assert/strict';

const {nextIndex, inReach, plan, SCROLL_SHARE} = await import('../src/public/js/spatial.js');
const {createNav, appHash} = await import('../src/public/js/nav.js');

const SCREEN = {x: 0, y: 0, w: 960, h: 540};

test('Steuerkreuz: Richtungskegel – „links“ aus der Seitenmitte springt nicht aufs Logo', () => {
  const btn = {x: 400, y: 300, w: 200, h: 50};
  const logo = {x: 20, y: 10, w: 60, h: 40};
  assert.equal(nextIndex(btn, [logo], 'left'), -1);
  assert.equal(nextIndex(btn, [logo], 'left', {cone: false}), 0, 'ohne Kegel (alt): Sprung aufs Logo');
  // Leicht versetzt in der Nachbarspalte bleibt erreichbar
  const near = {x: 150, y: 330, w: 200, h: 50};
  assert.equal(nextIndex(btn, [logo, near], 'left'), 1);
  // Schräg darunter, aber seitlich weiter weg als nach unten: nicht „runter“
  const far = {x: 900, y: 380, w: 40, h: 40};
  assert.equal(nextIndex(btn, [far], 'down'), -1);
});

test('Steuerkreuz: versteckter Sprunglink (left:-999px) und Ziele außerhalb des Bildes', () => {
  const logo = {x: 20, y: 10, w: 60, h: 40};
  const skip = {x: -999, y: 8, w: 180, h: 32};
  assert.equal(inReach(skip, 'left', SCREEN, 0), false);
  assert.equal(plan(logo, [skip], 'left', {view: SCREEN, room: 0}), null, 'links vom Logo: nichts');
  // Quer zur Laufrichtung außerhalb: nie (auch nicht mit Scrollreserve)
  assert.equal(inReach({x: 1200, y: 600, w: 100, h: 40}, 'down', SCREEN, 300), false);
  // In Laufrichtung: im Bild, oder höchstens einen Scrollschritt dahinter
  assert.equal(inReach({x: 100, y: 520, w: 100, h: 40}, 'down', SCREEN, 0), true, 'angeschnitten');
  assert.equal(inReach({x: 100, y: 600, w: 100, h: 40}, 'down', SCREEN, 0), false);
  assert.equal(inReach({x: 100, y: 600, w: 100, h: 40}, 'down', SCREEN, 200), true);
  assert.equal(inReach({x: 100, y: -300, w: 100, h: 40}, 'up', SCREEN, 200), false);
  assert.equal(inReach({x: 100, y: -150, w: 100, h: 40}, 'up', SCREEN, 200), true);
});

test('Steuerkreuz: ohne Ziel im Bild wird um 60 % gescrollt statt weit zu springen', () => {
  const from = {x: 100, y: 400, w: 200, h: 50};
  const farBelow = {x: 100, y: 1500, w: 200, h: 50};
  const step = Math.round(SCREEN.h * SCROLL_SHARE);
  assert.deepEqual(plan(from, [farBelow], 'down', {view: SCREEN, room: 2000}), {scroll: step});
  assert.deepEqual(plan(from, [], 'down', {view: SCREEN, room: 100}), {scroll: 100}, 'nur bis zum Ende');
  // Knapp unter dem Rand: fokussieren (scrollIntoView holt es ohne Inhalt zu überspringen)
  const below = {x: 100, y: 600, w: 200, h: 50};
  assert.deepEqual(plan(from, [farBelow, below], 'down', {view: SCREEN, room: 2000}), {focus: 1});
  // Hoch mit Reserve nach oben
  const farAbove = {x: 100, y: -900, w: 200, h: 50};
  assert.deepEqual(plan(from, [farAbove], 'up', {view: SCREEN, room: 900}), {scroll: -step});
  // Am Ende: nichts tun (Fokus bleibt), aber nicht weit springen
  assert.equal(plan(from, [farBelow], 'down', {view: SCREEN, room: 0}), null);
});

test('Steuerkreuz: „hoch“ darf schräg zu sichtbaren Tabs, „links“ nie aus dem Kegel', () => {
  const content = {x: 40, y: 400, w: 200, h: 50};
  const tab = {x: 800, y: 20, w: 100, h: 40};
  assert.deepEqual(plan(content, [tab], 'up', {view: SCREEN, room: 0}), {focus: 0});
  assert.deepEqual(
    plan(content, [{...tab, y: -200}], 'up', {view: SCREEN, room: 400}),
    {scroll: -324},
    'Tabs nicht im Bild: erst scrollen',
  );
  assert.equal(plan(tab, [content], 'left', {view: SCREEN, room: 0}), null);
  assert.equal(plan(content, [tab], 'right', {view: SCREEN, room: 0}), null);
});

test('Steuerkreuz: im Blatt zählt der sichtbare Teil des Scrollbereichs, Kopf liegt außerhalb', () => {
  const view = {x: 200, y: 150, w: 560, h: 300};
  const first = {x: 220, y: 160, w: 200, h: 40};
  const close = {x: 700, y: 100, w: 40, h: 40, outer: true};
  const clipped = {x: 220, y: 500, w: 200, h: 40};
  // Oben im Blatt: „hoch“ erreicht den Schließen-Knopf im Kopf (außerhalb des Scrollbereichs)
  assert.deepEqual(plan(first, [close, clipped], 'up', {view, screen: SCREEN, room: 0}), {focus: 0});
  // Abgeschnittenes Element unten: erst scrollen, obwohl es auf dem Bildschirm läge
  assert.deepEqual(plan(first, [clipped], 'down', {view, screen: SCREEN, room: 400}), {focus: 0});
  assert.deepEqual(plan(first, [{...clipped, y: 900}], 'down', {view, screen: SCREEN, room: 800}), {
    scroll: Math.round(view.h * SCROLL_SHARE),
  });
  assert.equal(plan(first, [clipped], 'down', {view, screen: SCREEN, room: 0}), null);
});

/** Kleine DOM-Attrappe für den Tastenweg von installSpatial. */
async function spatialKeys() {
  class FakeElement {
    /** @param {string} kind */
    constructor(kind) {
      this.kind = kind;
      this.clicks = 0;
      this.picker = 0;
    }
    matches(sel) {
      if (sel === 'input[type=checkbox],input[type=radio],summary')
        return ['checkbox', 'radio', 'summary'].includes(this.kind);
      return false;
    }
    click() {
      this.clicks++;
    }
  }
  class FakeSelect extends FakeElement {
    showPicker() {
      this.picker++;
    }
  }
  /** @type {Array<(e: any) => void>} */
  const handlers = [];
  const saved = {};
  for (const k of [
    'document',
    'window',
    'HTMLElement',
    'HTMLSelectElement',
    'getComputedStyle',
    'matchMedia',
  ])
    saved[k] = globalThis[k];
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLSelectElement = FakeSelect;
  globalThis.window = {innerWidth: 960, innerHeight: 540, scrollX: 0, scrollY: 0};
  globalThis.matchMedia = () => ({matches: false});
  const doc = {
    activeElement: null,
    body: {},
    documentElement: {},
    scrollingElement: null,
    addEventListener: (type, fn) => type === 'keydown' && handlers.push(fn),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.document = doc;
  const {installSpatial} = await import('../src/public/js/spatial.js');
  installSpatial({active: () => true, back: () => false});
  const press = (key, el) => {
    doc.activeElement = el;
    const e = {
      key,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const h of handlers) h(e);
    return e.defaultPrevented;
  };
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
  return {press, restore, FakeElement, FakeSelect};
}

test('FEHLER H4/H5: am TV schaltet Enter Kästchen und <summary> um, <select> öffnet nur Enter', async () => {
  const k = await spatialKeys();
  try {
    const box = new k.FakeElement('checkbox');
    assert.equal(k.press('Enter', box), true, 'Enter verbraucht');
    assert.equal(box.clicks, 1, 'Kästchen (auch .switch, Bestätigung im Dialog) umgeschaltet');
    const summary = new k.FakeElement('summary');
    k.press('Enter', summary);
    assert.equal(summary.clicks, 1, 'einmal, nicht doppelt (Browser-Standard unterdrückt)');
    const button = new k.FakeElement('button');
    assert.equal(k.press('Enter', button), false, 'Knöpfe: Browser-Standard');
    const select = new k.FakeSelect('select');
    assert.equal(k.press('ArrowDown', select), true, 'Pfeil auf <select> navigiert statt den Wert zu ändern');
    assert.equal(k.press('ArrowUp', select), true);
    assert.equal(select.picker, 0);
    k.press('Enter', select);
    assert.equal(select.picker, 1, 'Enter öffnet die Liste');
  } finally {
    k.restore();
  }
});

/**
 * Fenster-Attrappe mit Verlauf wie im Browser: location.hash legt einen Eintrag an (popstate sofort,
 * hashchange danach), history.back/forward und setTimeout laufen erst mit run().
 * @param {string} [start]
 */
function fakeWindow(start = '') {
  const entries = [{hash: start, state: null}];
  let at = 0;
  const on = {popstate: [], hashchange: []};
  const tasks = [];
  const fire = type => {
    for (const f of on[type]) f({type});
  };
  function traverse(d) {
    const to = at + d;
    if (to < 0 || to >= entries.length) return;
    const before = entries[at].hash;
    at = to;
    fire('popstate');
    if (entries[at].hash !== before) tasks.push(() => fire('hashchange'));
  }
  const win = {
    location: {
      get hash() {
        return entries[at].hash;
      },
      set hash(h) {
        const v = h.startsWith('#') ? h : `#${h}`;
        if (v === entries[at].hash) return;
        entries.splice(at + 1, Infinity, {hash: v, state: null});
        at++;
        fire('popstate');
        tasks.push(() => fire('hashchange'));
      },
    },
    history: {
      get state() {
        return entries[at].state;
      },
      pushState(state, _t, url) {
        entries.splice(at + 1, Infinity, {hash: url ?? entries[at].hash, state: structuredClone(state)});
        at++;
      },
      replaceState(state, _t, url) {
        entries[at] = {hash: url ?? entries[at].hash, state: structuredClone(state)};
      },
      back: () => tasks.push(() => traverse(-1)),
      forward: () => tasks.push(() => traverse(1)),
    },
    addEventListener: (type, fn) => on[type].push(fn),
    setTimeout: fn => tasks.push(fn),
  };
  return {
    win,
    entries,
    get at() {
      return at;
    },
    run() {
      while (tasks.length) tasks.shift()();
    },
  };
}

function app(start) {
  const w = fakeWindow(start);
  const routes = [];
  const nav = createNav({onRoute: r => routes.push(r.param ? `${r.area}/${r.param}` : r.area), win: w.win});
  nav.install();
  w.run();
  return {w, nav, routes};
}

test('FEHLER H3: Sprunglink „#main“ wechselt nicht auf Fahren, die Route bleibt', () => {
  const {w, routes} = app('#/history');
  assert.deepEqual(routes, ['history']);
  w.win.location.hash = '#main';
  w.run();
  assert.deepEqual(routes, ['history'], 'kein Seitenwechsel');
  assert.equal(w.win.location.hash, '#/history', 'Adresse zurückgesetzt');
});

test('Router: alte Adresse wird ersetzt, der Eintrag trägt den Stempel', () => {
  const {w, routes} = app('#/training/7');
  assert.deepEqual(routes, ['history/7']);
  assert.equal(w.win.location.hash, '#/history/7');
  assert.equal(w.entries.length, 1);
  assert.deepEqual(w.win.history.state.srad, {i: 0, back: null});
});

test('FEHLER M5: Blatt mit eigenem Verlaufseintrag – Zurück schließt es, die Seite bleibt', () => {
  const {w, nav, routes} = app('#/');
  let closed = 0;
  nav.overlay(() => closed++);
  assert.equal(w.entries.length, 2);
  assert.equal(w.win.location.hash, '#/', 'gleiche Adresse');
  w.win.history.back(); // Zurück-Taste (Silk/Android)
  w.run();
  assert.equal(closed, 1);
  assert.deepEqual(routes, ['ride'], 'kein Seitenwechsel');
  // Schließen per Knopf nimmt den Eintrag wieder heraus
  const sheet = nav.overlay(() => closed++);
  sheet.close();
  w.run();
  assert.equal(w.at, 0);
  assert.equal(closed, 1, 'onClose nur bei Zurück');
});

test('Blatt: Link im Blatt navigiert weiter; Zurück überspringt danach den alten Blatt-Eintrag', () => {
  const {w, nav, routes} = app('#/');
  const sheet = nav.overlay(() => {});
  // Klick auf „Mehr zur Kühlung“: onclick schließt das Blatt, dann folgt der Link
  sheet.close();
  w.win.location.hash = '#/settings/cooling';
  w.run();
  assert.deepEqual(routes, ['ride', 'settings/cooling'], 'nicht zurückgesprungen');
  w.win.history.back();
  w.run();
  assert.deepEqual(routes, ['ride', 'settings/cooling', 'ride']);
  assert.equal(w.at, 0, 'toter Blatt-Eintrag übersprungen');
});

test('Blatt und Dialog übereinander: Zurück schließt erst den Dialog, dann das Blatt', () => {
  const {w, nav} = app('#/full');
  const log = [];
  nav.overlay(() => log.push('blatt'));
  nav.overlay(() => log.push('dialog'));
  w.win.history.back();
  w.run();
  assert.deepEqual(log, ['dialog']);
  w.win.history.back();
  w.run();
  assert.deepEqual(log, ['dialog', 'blatt']);
});

test('FEHLER M5: Vollbild verlassen geht im Verlauf zurück statt einen Eintrag anzulegen', () => {
  const {w, nav, routes} = app('#/history');
  nav.go('#/full');
  w.run();
  assert.equal(w.entries.length, 2);
  nav.leaveFull();
  w.run();
  assert.deepEqual(routes, ['history', 'full', 'history']);
  assert.equal(w.at, 0, 'zurück auf dem alten Eintrag – Zurück verlässt jetzt nicht ins Vollbild');
  // Lesezeichen direkt aufs Vollbild: ersetzen statt zurück (davor liegt keine Seite der App)
  const b = app('#/full');
  b.nav.leaveFull();
  b.w.run();
  assert.deepEqual(b.routes, ['full', 'ride']);
  assert.equal(b.w.entries.length, 1);
  assert.equal(b.w.win.location.hash, '#/');
});

test('Zur Liste: über den Verlauf, wenn sie der vorige Eintrag ist, sonst ersetzen', () => {
  const {w, nav, routes} = app('#/history');
  nav.go('#/history/42');
  w.run();
  nav.up('#/history');
  w.run();
  assert.deepEqual(routes, ['history', 'history/42', 'history']);
  assert.equal(w.at, 0);
  const deep = app('#/history/42');
  deep.nav.up('#/history');
  deep.w.run();
  assert.equal(deep.w.entries.length, 1, 'ersetzt');
  assert.deepEqual(deep.routes, ['history/42', 'history']);
});

test('Neuladen auf einem Blatt-Eintrag: wird zu einem gewöhnlichen Eintrag', () => {
  const w = fakeWindow('#/');
  w.win.history.replaceState({srad: {i: 3, back: '#/', overlay: 'o1'}}, '');
  const routes = [];
  createNav({onRoute: r => routes.push(r.area), win: w.win}).install();
  w.run();
  assert.deepEqual(routes, ['ride']);
  assert.deepEqual(w.win.history.state.srad, {i: 3, back: '#/'});
});

test('FEHLER N4: nach der Anmeldung zurück zur gemerkten Adresse – nur Adressen der App', () => {
  assert.equal(appHash('#/full'), '#/full');
  assert.equal(appHash('#/history/42'), '#/history/42');
  assert.equal(appHash('#/settings/cooling'), '#/settings/cooling');
  assert.equal(appHash(''), '');
  assert.equal(appHash('#main'), '');
  assert.equal(appHash('#/x?next=https://evil.example'), '');
  assert.equal(appHash('#//evil.example'), '', 'kein Punkt, keine fremde Adresse');
  assert.equal(appHash('javascript:alert(1)'), '');
});

test('Steuerkreuz: gehaltene Taste scrollt sofort, einzelne Taste weich', async () => {
  const {scrollBehavior, REPEAT_MS} = await import('../src/public/js/spatial.js');
  assert.equal(scrollBehavior({reduced: false, repeat: false, sinceLast: 2000}), 'smooth');
  assert.equal(scrollBehavior({reduced: false, repeat: true, sinceLast: 2000}), 'auto');
  assert.equal(scrollBehavior({reduced: false, repeat: false, sinceLast: REPEAT_MS - 1}), 'auto');
  assert.equal(scrollBehavior({reduced: true, repeat: false, sinceLast: 2000}), 'auto');
});
