// @ts-check
// SMART RAD App-Hülle: Zustand, gemeinsames Rendering (Live-Werte, Statusleiste) und Start.
// Live-Strom, Datenabruf, Routing, Aktionen und Tastatur liegen in eigenen Modulen unter js/.
import {
  duration,
  clockTime,
  dayLabel,
  dataIssues,
  worstLevel,
  effectiveMeasurements,
  liveValue,
  fieldValue,
  FIELDS,
  ZONES,
  BOUNDS,
  zoneOf,
  STATUS_TEXT,
  isLive,
  shortLevel,
  hardwareOf,
  num,
} from './js/core.js';
import {$, $$, el, icon, feedback, setText} from './js/ui.js';
import {createLive, STALE_MS} from './js/live.js';
import {createData} from './js/data.js';
import {createRouter} from './js/router.js';
import {createActions} from './js/actions.js';
import {installKeys} from './js/keys.js';
import * as overview from './js/overview.js';
import * as ride from './js/ride.js';
import * as training from './js/training.js';
import * as cooling from './js/cooling.js';
import * as system from './js/system.js';
import * as hud from './js/hud.js';
import * as coolbar from './js/coolbar.js';

const VIEWS = {overview, ride, training, cooling, system};
const state = {
  snap: null,
  snapAt: 0,
  offset: 0,
  stream: 'connecting',
  buffer: [],
  athlete: null,
  active: null,
  analysis: null,
  recording: {error: null, sampleIntervalMs: 1000},
  latest: [],
  overview: null,
  activity: [],
  events: [],
  notice: null,
  route: {view: 'overview', param: null, mode: 'standard'},
  stopping: false, // eigenes Beenden: kein Hinweis „Aufzeichnung beendet“
  resumedNoted: null, // Hinweis „nach Neustart fortgesetzt“ nur einmal je Einheit
};
const handlers = new Map();

export const app = {
  state,
  on(evt, fn) {
    if (!handlers.has(evt)) handlers.set(evt, new Set());
    handlers.get(evt).add(fn);
  },
  emit(evt) {
    for (const fn of handlers.get(evt) ?? []) fn(evt);
    renderVisible(evt);
  },
  now: () => Date.now() + state.offset,
  get streamStale() {
    return !state.snap || Date.now() - state.snapAt > STALE_MS;
  },
  measurements() {
    return effectiveMeasurements(state.snap, this.streamStale);
  },
  // During a recording the stored FTP snapshot drives zones, so live and saved analysis agree.
  ftp() {
    return state.active?.ftp_at_start ?? state.athlete?.ftp ?? null;
  },
  weight() {
    return state.active?.weight_at_start ?? state.athlete?.weightKg ?? null;
  },
  hrMax() {
    return state.active?.hr_max_at_start ?? state.athlete?.hrMax ?? null;
  },
  isVisible(view) {
    return state.route.mode === 'standard' && state.route.view === view;
  },
  liveCtx() {
    return {
      m: this.measurements(),
      ftp: this.ftp(),
      weightKg: this.weight(),
      hrMax: this.hrMax(),
      now: this.now(),
      workout: state.active,
      analysis: state.analysis,
    };
  },
  issues() {
    return dataIssues(state.snap, {
      streamStale: this.streamStale,
      recordingError: state.recording.error,
      recording: Boolean(state.active),
    });
  },
  logEvent(text, tone = '') {
    state.events.unshift({at: Date.now(), text, tone});
    state.events.length = Math.min(state.events.length, 60);
    app.emit('events');
  },
};

// ---------------- Shared live rendering ----------------
const SESSION_KEYS = ['sessionLabel', 'sessionSub', 'heroLine', 'clock', 'dateLine', 'fanSent'];
function sessionModel() {
  const a = state.active,
    m = app.measurements(),
    now = app.now();
  const powerOk = isLive(m?.power);
  let label = 'Bereit',
    sub = 'Aufzeichnung startet erst auf Knopfdruck',
    rec = 'off';
  if (a) {
    rec = state.recording.error || !powerOk ? 'warn' : 'on';
    label = state.recording.error ? 'Aufzeichnung gestört' : 'Aufzeichnung läuft';
    sub =
      state.recording.error ??
      (powerOk
        ? `${a.title} · seit ${clockTime(a.started_at)}`
        : 'Keine gültigen Leistungsdaten – Lücken werden nicht aufgefüllt');
  }
  const last = state.latest.find(w => w.ended_at !== null);
  const hero = a
    ? `${a.title} · ${duration(now - a.started_at, {hours: true})}`
    : last
      ? `Zuletzt: ${last.title}, ${dayLabel(last.started_at, now)}`
      : 'Bereit für die erste Einheit';
  const c = state.snap?.control;
  // Gesendete (oder simulierte) Stufe; nach der Power-Taste ist die Stufe unbekannt.
  const sent = c?.recordLevel ?? null;
  return {
    sessionLabel: label,
    sessionSub: sub,
    heroLine: hero,
    clock: clockTime(now),
    rec,
    dateLine: new Date(now).toLocaleDateString('de-DE', {weekday: 'long', day: 'numeric', month: 'long'}),
    fanSent: sent ? `${shortLevel(sent)}${c.mode === 'Simulation' ? ' (Sim.)' : ''}` : '—',
  };
}
function buildIntensity(node, ftp) {
  if (node.dataset.ftp === String(ftp)) return;
  node.dataset.ftp = String(ftp);
  node.replaceChildren();
  const edges = [0, ...BOUNDS, 1.6],
    track = el('div', {class: 'int-track'});
  for (let i = 0; i < 7; i++)
    track.append(
      el('span', {
        class: 'int-seg',
        data: {z: i + 1},
        style: {'--w': (((edges[i + 1] - edges[i]) / 1.6) * 100).toFixed(3)},
      }),
    );
  const scale = el(
    'div',
    {class: 'int-scale', attrs: {'aria-hidden': 'true'}},
    el('span', {text: '0', style: {'--at': 0}}),
    el('span', {text: ftp ? `FTP ${ftp}` : 'FTP', style: {'--at': 62.5}}),
    el('span', {text: '150 %', style: {'--at': 93.75}}),
  );
  node.append(track, el('span', {class: 'int-marker'}), scale);
  node.setAttribute('role', 'img');
}
function renderLive() {
  const ctx = app.liveCtx(),
    model = sessionModel(),
    root = state.route.mode === 'standard' ? $(`#view-${state.route.view}`) : $('#cockpit');
  const scopes = [root, $('.appbar')].filter(Boolean);
  for (const scope of scopes) {
    for (const node of scope.querySelectorAll('[data-bind]')) {
      const key = node.dataset.bind;
      if (Object.hasOwn(FIELDS, key)) setText(node, fieldValue(key, ctx).text);
      else if (SESSION_KEYS.includes(key)) setText(node, model[key]);
    }
  }
  if (!root) return;
  const m = ctx.m;
  for (const node of root.querySelectorAll('[data-metric]')) {
    const v = m?.[node.dataset.metric];
    node.dataset.ok = String(isLive(v));
  }
  for (const node of root.querySelectorAll('[data-tag]')) {
    const v = m?.[node.dataset.tag];
    setText(node, !m ? 'Keine Daten' : isLive(v) ? '' : (STATUS_TEXT[v?.status] ?? 'Keine Daten'));
    node.dataset.tone = v?.status === 'stream' || v?.status === 'disconnected' ? 'crit' : 'warn';
  }
  const p = liveValue(m?.power),
    ftp = ctx.ftp,
    z = zoneOf(p, ftp);
  for (const node of root.querySelectorAll('[data-zone-tag]')) {
    setText(node, z ? `Z${z} · ${ZONES[z - 1].name}` : '—');
    if (z) node.dataset.z = String(z);
    else delete node.dataset.z;
  }
  for (const node of root.querySelectorAll('[data-intensity]')) {
    buildIntensity(node, ftp);
    const on = z !== null;
    node.dataset.off = String(!on);
    if (on)
      node
        .querySelector('.int-marker')
        .style.setProperty('--pos', ((Math.min(1.6, p / ftp) / 1.6) * 100).toFixed(2));
    node.querySelectorAll('.int-seg').forEach((s, i) => s.classList.toggle('is-on', i === z - 1));
    node.setAttribute(
      'aria-label',
      on ? `Intensität ${num((p / ftp) * 100)} % FTP, Zone ${z}` : 'Intensität: keine gültige Leistung',
    );
  }
  const recording = Boolean(state.active);
  for (const node of root.querySelectorAll('[data-session],[data-hero]')) node.dataset.rec = model.rec;
  for (const node of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.ck-top,.appbar')))
    node.dataset.rec = model.rec;
  for (const node of root.querySelectorAll('[data-start-form]')) node.hidden = recording;
  for (const node of root.querySelectorAll('[data-rec-actions],[data-when-rec]')) node.hidden = !recording;
  for (const node of $$('#cockpit [data-cmd="lap"],#cockpit [data-cmd="stop"]')) node.hidden = !recording;
  if (state.notice && Date.now() < state.notice.until)
    for (const node of root.querySelectorAll('[data-feedback="session"]'))
      if (!node.textContent) feedback(node, state.notice.text, state.notice.tone);
}
function renderChrome() {
  // Ohne Lüfter gibt es keine Kühlungsansicht.
  const fanPresent = hardwareOf(state.snap).fan.present;
  for (const a of $$('[data-nav="cooling"]')) a.hidden = !fanPresent;
  const hw = hardwareOf(state.snap);
  setText($('[data-ride-sub]'), `Live vom ${hw.trainer.name} · große Wattzahl ungefiltert`);
  setText($('[data-fan-name]'), hw.fan.name);
  const issues = app.issues(),
    level = worstLevel(issues),
    sensor = state.snap?.links?.sensor;
  const link = $('[data-link-status]');
  let tone = 'ok',
    text = 'Live',
    sub = '';
  if (!state.snap) {
    tone = state.stream === 'error' ? 'crit' : 'idle';
    text = state.stream === 'error' ? 'Keine Verbindung' : 'Verbinde …';
  } else if (app.streamStale) {
    tone = 'crit';
    text = 'Stream unterbrochen';
    sub = `letzte Daten ${clockTime(state.snapAt, {seconds: true})}`;
  } else if (!sensor?.connected) {
    tone = 'crit';
    text = 'Sensorstation getrennt';
    sub = sensor?.error ?? '';
  } else {
    tone = level === 'crit' || level === 'warn' ? 'warn' : 'ok';
    text = tone === 'ok' ? 'Live' : 'Live, eingeschränkt';
    sub = 'direkt über ESPHome';
  }
  link.dataset.tone = tone;
  setText($('[data-link-text]'), text);
  setText($('[data-link-sub]'), sub);
  link.title = `${text}${sub ? ` · ${sub}` : ''}`;
  const chip = $('[data-rec-chip]');
  chip.hidden = !state.active;
  for (const d of $$('[data-rec-dot]')) d.hidden = !state.active;
  const issueChip = $('[data-issue-chip]'),
    top = issues.find(i => i.level === level);
  issueChip.hidden = !top || level === 'info' || state.route.mode !== 'standard';
  if (top) {
    issueChip.dataset.tone = level;
    issueChip.replaceChildren(
      icon('alert'),
      el('span', {text: issues.length > 1 ? `${top.text} (+${issues.length - 1})` : top.text}),
    );
  }
  for (const box of $$('[data-issues]')) {
    const view = box.closest('[data-view]')?.dataset.view;
    const shown = issues.filter(i => i.level !== 'info' || view === 'overview');
    box.hidden = !shown.length;
    box.replaceChildren(
      ...shown.map(i =>
        el(
          'div',
          {class: 'issue', data: {level: i.level}, attrs: {role: i.level === 'crit' ? 'alert' : 'status'}},
          icon('alert'),
          el('span', {text: i.text}),
        ),
      ),
    );
  }
  const alert = $('[data-ck-alert]');
  const ckIssue =
    issues.find(i => i.level === 'crit') ??
    issues.find(i => i.level === 'warn' && ['kickr', 'hr', 'sensor'].includes(i.area));
  alert.hidden = !ckIssue;
  if (ckIssue) {
    alert.dataset.level = ckIssue.level;
    alert.replaceChildren(icon('alert'), el('span', {text: ckIssue.text}));
  }
}
function renderVisible(reason) {
  if (reason === 'events' && !app.isVisible('system')) return;
  const {view, mode} = state.route;
  if (mode === 'standard') VIEWS[view]?.render?.(app, reason);
  else hud.renderCockpit(app, reason);
}
function frame(reason) {
  renderLive();
  renderChrome();
  renderVisible(reason);
  if (['telemetry', 'tick', 'route', 'workouts'].includes(reason)) coolbar.render(app);
}
app.on('telemetry', () => {
  renderLive();
  renderChrome();
});
for (const evt of ['workouts', 'analysis', 'athlete'])
  app.on(evt, () => {
    renderLive();
    renderChrome();
  });

// ---------------- Boot ----------------
// Module zusammenstecken. Sie bekommen app und ihre Abhängigkeiten übergeben (keine Import-Zyklen).
const live = createLive(app);
const data = createData(app);
Object.assign(app, data);
const router = createRouter(app, {views: VIEWS, hud, frame, schedule: data.schedule});
app.navigate = router.navigate;
app.updateWakeLock = router.updateWakeLock;
const actions = createActions(app, {frame});
installKeys(app, {views: VIEWS, lap: actions.lap, exitMode: router.exitMode, toggleMode: router.toggleMode});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    live.watchStream(true);
    router.updateWakeLock();
    data.refreshWorkouts();
  }
});
window.addEventListener('online', () => live.watchStream(true));
document.addEventListener('submit', e => {
  const form = /** @type {HTMLElement} */ (e.target).closest('[data-start-form]');
  if (!form) return;
  e.preventDefault();
  actions.startWorkout(form);
});
document.addEventListener('click', e => {
  const cmd = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-cmd]'))
    ?.dataset.cmd;
  if (!cmd) return;
  if (cmd === 'lap') actions.lap();
  else if (cmd === 'stop') actions.stopWorkout();
  else if (cmd === 'lock') actions.lock();
  else if (cmd === 'exit-mode') router.exitMode();
  else if (cmd === 'fullscreen') router.tryFullscreen();
});

function boot() {
  for (const v of Object.values(VIEWS)) v.init?.(app);
  hud.initCockpit(app);
  coolbar.init(app);
  const exit = $('#cockpit .ck-exit');
  if (document.documentElement.requestFullscreen)
    exit.before(
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-quiet ck-exit',
          data: {cmd: 'fullscreen'},
          attrs: {'aria-label': 'Vollbild'},
        },
        icon('race'),
        el('span', {text: 'Vollbild'}),
      ),
    );
  document.addEventListener('fullscreenchange', () => {
    const b = $('[data-cmd="fullscreen"]');
    if (b) b.hidden = Boolean(document.fullscreenElement);
  });
  window.addEventListener('hashchange', router.route);
  if (!location.hash) history.replaceState(null, '', '#/overview');
  router.route();
  live.connect();
  live.loadHistory();
  data.refreshAthlete();
  data.refreshWorkouts();
  setInterval(() => {
    live.watchStream();
    data.schedule();
    frame('tick');
  }, 1000);
}
boot();
