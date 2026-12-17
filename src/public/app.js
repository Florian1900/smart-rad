// @ts-check
// SMART RAD 4.0 – Hülle: Zustand, Navigation, Statuszeile, Blätter, Meldungen und Start.
// Ansichten liegen unter js/views/ und melden sich nur für die Themen an, die sie zeichnen.
import {effectiveMeasurements, dataIssues, worstLevel, clockTime, duration} from './js/core.js';
import {$, $$, icon} from './js/ui.js';
import {h, swap, text, show} from './js/dom.js';
import {createStore} from './js/store.js';
import {createNav} from './js/nav.js';
import {installProfile} from './js/device.js';
import {installSpatial} from './js/spatial.js';
import {createStream, STALE_MS} from './js/stream.js';
import {createSession} from './js/session.js';
import {createAwake} from './js/awake.js';
import * as rideView from './js/views/ride.js';
import * as fullView from './js/views/full.js';
import * as historyView from './js/views/history.js';
import * as settingsView from './js/views/settings.js';

/** @typedef {{update?: (route: any) => void, unmount: () => void}} Mounted */
const VIEWS = {ride: rideView, full: fullView, history: historyView, settings: settingsView};

const store = createStore({
  snap: /** @type {any} */ (null),
  snapAt: 0,
  offset: 0,
  stream: 'connecting',
  buffer: /** @type {any[]} */ ([]),
  athlete: /** @type {any} */ (null),
  smartInfo: /** @type {any} */ (null),
  version: '',
  active: /** @type {any} */ (null),
  analysis: /** @type {any} */ (null),
  recording: {error: null},
  latest: /** @type {any[]} */ ([]),
  overview: /** @type {any} */ (null),
  activity: /** @type {any[]} */ ([]),
  events: /** @type {any[]} */ ([]),
  route: /** @type {import('./js/nav.js').Route} */ ({area: 'ride', param: null}),
  stopping: false,
  resumedNoted: /** @type {number | null} */ (null),
});
const st = store.state;

// ---------- Meldungen ----------
/** @param {string} msg @param {string} [tone] */
function toast(msg, tone = '') {
  const host = $('[data-toasts]');
  const node = h('div.toast', {data: {tone}, attrs: {role: tone === 'crit' ? 'alert' : 'status'}}, msg);
  host.append(node);
  while (host.children.length > 3) host.firstElementChild?.remove();
  setTimeout(() => node.remove(), tone === 'crit' ? 8000 : 4000);
}

// ---------- Blatt (unten ausfahrend; am TV/PC mittig) ----------
const sheet = {
  /** @type {(() => void) | null} */
  onClose: null,
  /** @type {Element | null} */
  returnFocus: null,
  /**
   * @param {string} title
   * @param {(body: HTMLElement) => (() => void) | void} build Inhalt bauen; Rückgabe: Aufräumen
   */
  open(title, build) {
    this.close();
    const node = /** @type {HTMLElement} */ ($('#sheet'));
    this.returnFocus = document.activeElement;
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
    document.querySelector('.app')?.setAttribute('inert', '');
    const cleanup = build(body);
    this.onClose = typeof cleanup === 'function' ? cleanup : null;
    /** @type {HTMLElement | null} */ (body.querySelector('button,a[href],input,select') ?? close).focus();
  },
  close() {
    const node = /** @type {HTMLElement} */ ($('#sheet'));
    if (node.dataset.open !== 'true') return false;
    node.dataset.open = 'false';
    node.hidden = true;
    $('[data-sheet-backdrop]').hidden = true;
    document.querySelector('.app')?.removeAttribute('inert');
    this.onClose?.();
    this.onClose = null;
    swap(node);
    /** @type {HTMLElement | null} */ (this.returnFocus)?.focus?.();
    return true;
  },
};
$('[data-sheet-backdrop]').addEventListener('click', () => sheet.close());

// ---------- Kontext für die Ansichten ----------
const nav = createNav({onRoute});
const stream = createStream(store, {log: (t, tone) => session.log(t, tone)});
const session = createSession(store, {go: hash => nav.go(hash), toast});
const awake = createAwake();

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
/** @type {{area: string, view: Mounted} | null} */
let mounted = null;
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
  if (mounted?.area === route.area && mounted.view.update) mounted.view.update(route);
  else {
    mounted?.view.unmount();
    swap(main);
    const mod = VIEWS[route.area];
    mounted = {area: route.area, view: mod.mount(main, ctx, route)};
  }
  if (route.area === 'full') enterFull();
  else if (prev?.area === 'full' && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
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
/** Bildschirm wach halten: im Vollbild immer, auf „Fahren“ während einer Fahrt oder Aufzeichnung. */
function wantAwake() {
  const riding = Boolean(st.active) || st.snap?.control?.mode === 'Automatik';
  awake.want(st.route.area === 'full' || (st.route.area === 'ride' && riding));
}

// ---------- Statuszeile ----------
function renderTop() {
  const issues = ctx.issues();
  const level = worstLevel(issues);
  const top = issues.find(i => i.level === level && i.level !== 'info');
  const host = /** @type {HTMLElement} */ ($('[data-top-status]'));
  /** @type {HTMLElement[]} */
  const parts = [];
  if (st.active)
    parts.push(
      h(
        'a.pill.rec',
        {href: '#/', attrs: {'aria-label': 'Aufzeichnung läuft'}},
        h('i.rec-dot'),
        h('span.num', null, duration(ctx.now() - st.active.started_at, {hours: true})),
      ),
    );
  if (top)
    parts.push(
      h(
        'a.pill',
        {href: '#/settings/problems', data: {tone: level}, attrs: {title: top.text}},
        icon('alert'),
        h('span', null, issues.length > 1 ? `${top.text} (+${issues.length - 1})` : top.text),
      ),
    );
  else if (st.snap && !ctx.stale)
    parts.push(h('span.pill', {data: {tone: 'ok'}}, h('i.dot'), h('span', null, 'Live')));
  else parts.push(h('span.pill', {data: {tone: 'idle'}}, h('i.dot'), h('span', null, 'Verbinde …')));
  // Nur neu bauen, wenn sich etwas ändert (jede DOM-Schreibung kostet am Fire TV).
  const key = parts.map(p => (p.textContent ?? '') + (p.dataset.tone ?? '')).join('|');
  if (host.dataset.key !== key) {
    host.dataset.key = key;
    swap(host, parts);
  }
  text($('[data-clock]'), clockTime(ctx.now()));
  for (const d of $$('[data-rec-dot]')) show(d, Boolean(st.active));
}
store.on(['live', 'workouts', 'tick', 'route'], renderTop);
store.on(['workouts', 'state'], wantAwake);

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
      nav.go(st.route.area === 'history' ? '#/history' : '#/settings');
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
  if ((k === 'l' || e.key === 'MediaPlayPause') && st.active) {
    session.lap();
    e.preventDefault();
  } else if (k === 'f') {
    if (st.route.area === 'full') nav.leaveFull();
    else nav.go('#/full');
  } else if (document.documentElement.dataset.device === 'desktop' && /^[1-3]$/.test(e.key))
    nav.go(['#/', '#/history', '#/settings'][Number(e.key) - 1]);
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
nav.install();
stream.connect();
stream.loadHistory();
session.boot();
setInterval(() => {
  stream.watch();
  session.schedule();
  store.emit('tick');
}, 1000);
