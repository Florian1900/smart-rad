// @ts-check
// SMART RAD 4.0 – Hülle: Zustand, Navigation, Statuszeile, Blätter, Meldungen und Start.
// Ansichten liegen unter js/views/ und melden sich nur für die Themen an, die sie zeichnen.
// mount(main, ctx, route, scope): scope (js/shell.js) räumt beim Verlassen automatisch ab.
import {effectiveMeasurements, dataIssues, worstLevel, clockTime, duration} from './js/core.js';
import {$, $$, icon, prefs, setDialogHistory} from './js/ui.js';
import {h, swap, text, show, rebuild} from './js/dom.js';
import {createStore} from './js/store.js';
import {createNav} from './js/nav.js';
import {installProfile} from './js/device.js';
import {installSpatial} from './js/spatial.js';
import {createStream, STALE_MS} from './js/stream.js';
import {createSession} from './js/session.js';
import {createAwake, stayAwake} from './js/awake.js';
import {createScope, mountView, unmountView, topPill} from './js/shell.js';
import {moving, lapsOn} from './js/model.js';
import * as rideView from './js/views/ride.js';
import * as fullView from './js/views/full.js';
import * as historyView from './js/views/history.js';
import * as settingsView from './js/views/settings.js';

/** @typedef {import('./js/shell.js').Mounted} Mounted */
/** @typedef {import('./js/shell.js').Scope} Scope */
const VIEWS = {ride: rideView, full: fullView, history: historyView, settings: settingsView};

const store = createStore({
  snap: /** @type {any} */ (null),
  snapAt: 0,
  offset: 0,
  stream: 'connecting',
  buffer: /** @type {any[]} */ ([]),
  athlete: /** @type {any} */ (null),
  smartInfo: /** @type {any} */ (null),
  /** 4.2: FTP-Schätzung, Vorschlag und Verlauf (GET /api/athlete/ftp-estimate) */
  ftp: /** @type {any} */ (null),
  version: '',
  active: /** @type {any} */ (null),
  analysis: /** @type {any} */ (null),
  recording: /** @type {{error: string | null, sampleIntervalMs?: number}} */ ({error: null}),
  latest: /** @type {any[]} */ ([]),
  overview: /** @type {any} */ (null),
  overviewError: /** @type {string | null} */ (null),
  activity: /** @type {any[]} */ ([]),
  events: /** @type {any[]} */ ([]),
  route: /** @type {import('./js/nav.js').Route} */ ({area: 'ride', param: null}),
  stopping: false,
  resumedNoted: /** @type {number | null} */ (null),
});
const st = store.state;

// ---------- Meldungen ----------
/** @param {string} msg @param {string} [tone] */
/**
 * Kurze Meldung unten (im Vollbild oben); ms: eigene Standzeit, z. B. 60 s für eine woanders beendete Einheit.
 * @param {string} msg @param {string} [tone] @param {{ms?: number}} [opts]
 */
function toast(msg, tone = '', {ms} = {}) {
  const host = $('[data-toasts]');
  const node = h('div.toast', {data: {tone}, attrs: {role: tone === 'crit' ? 'alert' : 'status'}}, msg);
  host.append(node);
  while (host.children.length > 3) host.firstElementChild?.remove();
  setTimeout(() => node.remove(), ms ?? (tone === 'crit' ? 8000 : 4000));
}

// ---------- Blatt (unten ausfahrend; am TV/PC mittig) ----------
// Eigener Verlaufseintrag: Zurück (Silk/Android: history.back) schließt das Blatt statt die Seite zu
// wechseln. Solange es offen ist, sind Hülle und Sprunglink inert (Tab und Steuerkreuz bleiben im Blatt).
const sheet = {
  /** @type {(() => void) | null} */
  onClose: null,
  /** @type {Element | null} */
  returnFocus: null,
  /** @type {import('./js/nav.js').Overlay | null} */
  entry: null,
  /**
   * @param {string} title
   * @param {(body: HTMLElement) => (() => void) | void} build Inhalt bauen; Rückgabe: Aufräumen
   */
  open(title, build) {
    const focus = this.isOpen() ? this.returnFocus : document.activeElement;
    this.close();
    const node = /** @type {HTMLElement} */ ($('#sheet'));
    this.returnFocus = focus;
    const body = h('div.sheet-body');
    const close = h(
      'button.btn.icon-btn',
      {type: 'button', attrs: {'aria-label': 'Schließen'}, onclick: () => this.close()},
      icon('close'),
    );
    swap(node, h('header.sheet-head', null, h('h2', {attrs: {id: 'sheetTitle'}}, title), close), body);
    node.setAttribute('aria-labelledby', 'sheetTitle');
    node.hidden = false;
    $('[data-sheet-backdrop]').hidden = false;
    node.dataset.open = 'true';
    for (const n of $$('.app, .skip')) n.setAttribute('inert', '');
    this.entry = nav.overlay(() => this.close());
    const cleanup = build(body);
    this.onClose = typeof cleanup === 'function' ? cleanup : null;
    /** @type {HTMLElement | null} */ (body.querySelector('button,a[href],input,select') ?? close).focus();
  },
  isOpen() {
    return $('#sheet').dataset.open === 'true';
  },
  close() {
    const node = /** @type {HTMLElement} */ ($('#sheet'));
    if (node.dataset.open !== 'true') return false;
    node.dataset.open = 'false';
    node.hidden = true;
    $('[data-sheet-backdrop]').hidden = true;
    for (const n of $$('.app, .skip')) n.removeAttribute('inert');
    // Eintrag im Verlauf wieder herausnehmen (Zurück hat ihn schon verlassen: dann nichts).
    this.entry?.close();
    this.entry = null;
    const done = this.onClose;
    this.onClose = null;
    try {
      done?.();
    } catch (e) {
      console.error(e);
    }
    swap(node);
    /** @type {HTMLElement | null} */ (this.returnFocus)?.focus?.({preventScroll: true});
    return true;
  },
};
$('[data-sheet-backdrop]').addEventListener('click', () => sheet.close());

// ---------- Kontext für die Ansichten ----------
const nav = createNav({onRoute});
const stream = createStream(store, {log: (t, tone) => session.log(t, tone)});
const session = createSession(store, {go: hash => nav.go(hash), toast});
const awake = createAwake();
// Bestätigungsdialog: ebenfalls eigener Verlaufseintrag (Zurück am TV bricht ab).
setDialogHistory(onBack => nav.overlay(onBack));

const ctx = {
  store,
  st,
  session,
  nav,
  sheet,
  toast,
  awake,
  now: () => Date.now() + st.offset,
  /** Geräteprofil (phone, tablet, tv, desktop), siehe js/device.js. */
  get device() {
    return document.documentElement.dataset.device ?? 'desktop';
  },
  sheetOpen: () => $('#sheet').dataset.open === 'true',
  dialogOpen: () => Boolean(/** @type {HTMLDialogElement} */ ($('#dialog')).open),
  get stale() {
    return !st.snap || Date.now() - st.snapAt > STALE_MS;
  },
  measurements() {
    return effectiveMeasurements(st.snap, this.stale);
  },
  /** Während einer Aufzeichnung gilt die gespeicherte FTP (Live und Auswertung stimmen überein). */
  ftp: () => st.active?.ftp_at_start ?? st.athlete?.ftp ?? null,
  weight: () => st.active?.weight_at_start ?? st.athlete?.weightKg ?? null,
  hrMax: () => st.active?.hr_max_at_start ?? st.athlete?.hrMax ?? null,
  liveCtx() {
    return {
      m: this.measurements(),
      ftp: this.ftp(),
      weightKg: this.weight(),
      hrMax: this.hrMax(),
      now: this.now(),
      workout: st.active,
      analysis: st.analysis,
    };
  },
  issues() {
    return dataIssues(st.snap, {
      streamStale: this.stale,
      recordingError: st.recording.error,
      recording: Boolean(st.active),
    });
  },
};
/** @typedef {typeof ctx} Ctx */

// ---------- Ansichten ----------
/** @type {{area: string, view: Mounted, scope: Scope} | null} */
let mounted = null;
/**
 * Statt einer leeren Seite: Meldung mit „Neu laden“.
 * @param {HTMLElement} main
 * @param {unknown} error
 */
function viewFailed(main, error) {
  console.error(error);
  swap(
    main,
    h(
      'div.note',
      {data: {tone: 'crit'}, attrs: {role: 'alert'}},
      h('p', null, 'Diese Ansicht ließ sich nicht öffnen.'),
      h('p.small.faint', null, String(/** @type {any} */ (error)?.message ?? error)),
      h('button.btn', {type: 'button', data: {k: 'reload'}, onclick: () => location.reload()}, 'Neu laden'),
    ),
  );
}
/**
 * @param {HTMLElement} main
 * @param {import('./js/nav.js').Route} route
 */
function mountArea(main, route) {
  unmountView(mounted);
  swap(main);
  const scope = createScope(store);
  const view = mountView(VIEWS[route.area], {main, ctx, route, scope, fail: viewFailed});
  mounted = {area: route.area, view, scope};
}
/**
 * @param {import('./js/nav.js').Route} route
 * @param {import('./js/nav.js').Route | null} prev
 */
function onRoute(route, prev) {
  st.route = route;
  sheet.close();
  document.documentElement.dataset.area = route.area;
  for (const t of $$('[data-tab]')) {
    if (t.dataset.tab === route.area) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  }
  const main = /** @type {HTMLElement} */ ($('#main'));
  if (mounted?.area === route.area && mounted.view.update) {
    try {
      mounted.view.update(route);
    } catch (e) {
      console.error(e);
      mountArea(main, route);
    }
  } else mountArea(main, route);
  if (route.area === 'full') {
    enterFull();
    lastMoveAt = Date.now();
  } else if (prev?.area === 'full' && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  if (prev && (prev.area !== route.area || prev.param !== route.param)) {
    window.scrollTo(0, 0);
    main.focus({preventScroll: true});
  }
  wantAwake();
  document.title = `${titleOf(route)} · SMART RAD`;
  store.emit('route');
  session.schedule();
}
/** @param {import('./js/nav.js').Route} r */
const titleOf = r =>
  ({ride: 'Fahren', full: 'Vollbild', history: r.param ? 'Einheit' : 'Verlauf', settings: 'Einstellungen'})[
    r.area
  ];
function enterFull() {
  const el = document.documentElement;
  // Braucht eine Geste des Nutzers; beim Öffnen eines Lesezeichens am TV klappt es nicht – dann ohne.
  if (!document.fullscreenElement && el.requestFullscreen)
    el.requestFullscreen({navigationUI: 'hide'}).catch(() => {});
}
/** Letztes Treten oder Bedienen: das Vollbild gibt den Bildschirm nach 15 min ohne beides frei. */
let lastMoveAt = Date.now();
/** Bildschirm wach halten: im Vollbild (bis 15 min Leerlauf), auf „Fahren“ während Fahrt oder Aufzeichnung. */
function wantAwake() {
  if (moving(ctx.measurements())) lastMoveAt = Date.now();
  awake.want(
    stayAwake({
      area: st.route.area,
      recording: Boolean(st.active),
      automatic: st.snap?.control?.mode === 'Automatik',
      idleMs: Date.now() - lastMoveAt,
    }),
  );
}
for (const type of ['keydown', 'pointerdown'])
  document.addEventListener(type, () => (lastMoveAt = Date.now()), {capture: true, passive: true});

// ---------- Statuszeile ----------
// Aufzeichnungs-Pille bleibt stehen, nur ihre Zeit ändert sich (text()). Neu gebaut wird erst, wenn sich
// der aus den Daten berechnete Schlüssel ändert – so bleibt der Fokus am TV auf dem Problem-Link.
const recTime = h('span.num');
const recPill = h(
  'a.pill.rec',
  {href: '#/', data: {k: 'rec'}, attrs: {'aria-label': 'Aufzeichnung läuft'}},
  h('i.rec-dot'),
  recTime,
);
function renderTop() {
  const issues = ctx.issues();
  const pill = topPill({snap: st.snap, stale: ctx.stale, issues, level: worstLevel(issues)});
  const rec = Boolean(st.active);
  const host = /** @type {HTMLElement} */ ($('[data-top-status]'));
  if (rec) text(recTime, duration(ctx.now() - st.active.started_at, {hours: true}));
  rebuild(host, JSON.stringify([rec, pill]), () => [
    rec ? recPill : null,
    pill.kind === 'issue'
      ? h(
          'a.pill',
          {href: '#/settings/problems', data: {tone: pill.tone, k: 'issue'}, attrs: {title: pill.title}},
          icon('alert'),
          h('span', null, pill.text),
        )
      : h('span.pill', {data: {tone: pill.tone}}, h('i.dot'), h('span', null, pill.text)),
  ]);
  text($('[data-clock]'), clockTime(ctx.now()));
  for (const d of $$('[data-rec-dot]')) show(d, rec);
}
store.on(['live', 'workouts', 'tick', 'route'], renderTop);
store.on(['workouts', 'state', 'tick'], wantAwake);

// ---------- Tasten ----------
installSpatial({
  active: () => document.documentElement.dataset.device === 'tv',
  back: () => {
    if (/** @type {HTMLDialogElement} */ ($('#dialog')).open) return false; // Dialog schließt selbst
    if (sheet.close()) return true;
    if (st.route.area === 'full') {
      nav.leaveFull();
      return true;
    }
    if (st.route.param) {
      nav.up(st.route.area === 'history' ? '#/history' : '#/settings');
      return true;
    }
    return false;
  },
});
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  if (/** @type {HTMLElement} */ (e.target).closest?.('input,textarea,select,[contenteditable="true"]'))
    return;
  if ($('#dialog').open || $('#sheet').dataset.open === 'true') return;
  const k = e.key.toLowerCase();
  if ((k === 'l' || e.key === 'MediaPlayPause') && st.active && lapsOn(prefs)) {
    session.lap();
    e.preventDefault();
  } else if (k === 'f') {
    if (st.route.area === 'full') nav.leaveFull();
    else nav.go('#/full');
  } else if (document.documentElement.dataset.device === 'desktop' && /^[1-3]$/.test(e.key))
    nav.go(['#/', '#/history', '#/settings'][Number(e.key) - 1]);
});
// Sprunglink: Fokus in den Inhalt, ohne „#main“ als Adresse (der Router hielte es sonst für eine Seite).
$('.skip')?.addEventListener('click', (/** @type {Event} */ e) => {
  e.preventDefault();
  const main = /** @type {HTMLElement} */ ($('#main'));
  main.focus();
  main.scrollIntoView({block: 'start'});
});

// ---------- Start ----------
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  stream.watch(true);
  awake.refresh();
  session.refreshWorkouts();
});
window.addEventListener('online', () => stream.watch(true));

installProfile();
// Erst /api/app anstoßen, dann die Route: schedule() aus onRoute lädt bis zum ersten Erfolg nichts doppelt.
session.boot();
nav.install();
stream.connect();
stream.loadHistory();
setInterval(() => {
  stream.watch();
  session.schedule();
  store.emit('tick');
}, 1000);
