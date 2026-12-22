// @ts-check
// 4.0: Vollbild-Cockpit (#/full, ersetzt Race und TV von 3.x). Ein Cockpit, Anordnung nach Gerät und Ausrichtung
// (CSS). Die Bedienleiste erscheint bei Tippen oder Taste und verschwindet nach 7 s; am Fire TV holt die
// erste Taste nur die Leiste hervor, ohne etwas auszulösen. Oben steht das wichtigste Problem (Aufnahmefehler,
// fehlende Sensoren) – die Statuszeile der App ist im Vollbild ausgeblendet.
import {FIELDS, fieldValue, clockTime, topIssue, ftpTestView, warmthView, hardwareOf} from '../core.js';
import {icon, prefs} from '../ui.js';
import {h, text, data, show} from '../dom.js';
import {powerView, hrView, valueView, sessionView, lapsOn} from '../model.js';
import {metric, coolbar, deviceRow, openCoolSheet} from './parts.js';
import {Trace} from './trace.js';

/** @typedef {import('../../app.js').Ctx} Ctx */

export const BAR_MS = 7000;
const TRACE_MS = 2000;
// Sechs Summen: passen quer zweispaltig in die rechte Spalte (TSS steht im Verlauf und in den Zusatzfeldern).
const STRIP = ['recordTime', 'avgPower', 'normalizedPower', 'recordKj', 'avgHr', 'temperature'];
const WAKE_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ']);

/**
 * @param {HTMLElement} main
 * @param {Ctx} ctx
 * @param {import('../nav.js').Route} _route
 */
export function mount(main, ctx, _route) {
  const st = ctx.st;
  // Kopf
  const recPill = h('span.pill.rec', null, h('i.rec-dot'), h('span.num'));
  const readyPill = h('span.pill', null, 'Bereit');
  const devices = deviceRow(ctx);
  const clock = h('span.full-clock.num');
  const alertText = h('span.full-alert-text');
  const alert = h('span.pill.full-alert', {attrs: {role: 'status'}}, icon('alert'), alertText);
  // Echtes Vollbild braucht eine Geste: scheitert es beim Öffnen (Lesezeichen am TV) oder verlässt man es
  // mit Esc, holt dieser Knopf es zurück (am Handy jedes Tippen, js/fullscreen.js).
  const fsBtn = h(
    'button.btn.icon-btn.full-fs',
    {
      type: 'button',
      data: {k: 'fullscreen'},
      attrs: {'aria-label': 'Bildschirm füllen', title: 'Bildschirm füllen'},
      onclick: () => ctx.fullscreen.enter(),
    },
    icon('race'),
  );
  // 4.5: Der Bildschirm soll an bleiben, wird aber nicht gehalten (js/awake.js) – ein Tippen genügt meist.
  const wakePill = h(
    'span.pill.full-wake',
    {data: {tone: 'warn'}, attrs: {role: 'status'}},
    icon('alert'),
    h('span', null, 'Display kann ausgehen – tippen'),
  );
  const top = h(
    'header.full-top',
    null,
    recPill,
    readyPill,
    alert,
    wakePill,
    devices.node,
    h('span.spacer'),
    fsBtn,
    clock,
  );
  const fsShow = () => show(fsBtn, Boolean(document.fullscreenEnabled) && !document.fullscreenElement);
  document.addEventListener('fullscreenchange', fsShow);
  fsShow();
  // Leistung
  const watts = h('span.power-value.num', null, '—');
  const pZone = h('span.zone-chip');
  const pPct = h('span.faint');
  const pMarker = h('span.ruler-marker');
  const pRuler = h('div.ruler', {attrs: {'aria-hidden': 'true'}}, h('span.ruler-track'), pMarker);
  const sub = ['avg3', 'avg30', 'wkg'].map(k => ({
    key: k,
    m: metric(k === 'wkg' ? 'W/kg' : FIELDS[k].label, k === 'wkg' ? '' : 'W'),
  }));
  const power = h(
    'section.full-power',
    {attrs: {'aria-label': 'Leistung'}},
    h('span.metric-label', null, 'Leistung'),
    h('p.power-line', null, watts, h('small.unit', null, 'W')),
    h('p.power-sub', null, pZone, pPct),
    pRuler,
    h(
      'div.full-sub',
      null,
      sub.map(s => s.m.node),
    ),
  );
  // Puls
  const bpm = h('span.hr-value.num', null, '—');
  const hZone = h('span.zone-chip');
  const hPct = h('span.faint');
  const hMarker = h('span.ruler-marker');
  const hRuler = h('div.ruler.hr', {attrs: {'aria-hidden': 'true'}}, h('span.ruler-track'), hMarker);
  const hr = h(
    'section.full-hr',
    {attrs: {'aria-label': 'Puls'}},
    h('span.metric-label', null, 'Puls'),
    h('p.hr-line', null, bpm, h('small.unit', null, 'bpm')),
    h('p.power-sub', null, hZone, hPct),
    hRuler,
  );
  // Kadenz und Speed
  const cad = metric('Kadenz', 'rpm', 'big');
  const speed = metric('Speed', 'km/h');
  const cadBox = h('section.full-cad', null, cad.node, speed.node);
  // Runde (nur eingeschaltet, oder die Phase des FTP-Tests) – sonst steht hier das Wärme-Feld
  const laps = lapsOn(prefs);
  const lapNum = h('span.num');
  const lapTitle = h('span', null, 'Runde ');
  const lapTime = h('span.lap-time.num', null, '—');
  const lapStats = ['lapPower', 'lapHr', 'lapNp'].map(k => ({
    key: k,
    m: metric(k === 'lapPower' ? 'Ø Watt' : k === 'lapHr' ? 'Ø Puls' : 'NP', FIELDS[k].unit),
  }));
  const lapCmp = h('p.faint.lap-cmp');
  const lap = h(
    'section.full-lap',
    {attrs: {'aria-label': 'Runde'}},
    h('span.metric-label', null, lapTitle, lapNum),
    lapTime,
    h(
      'div.full-sub',
      null,
      lapStats.map(s => s.m.node),
    ),
    lapCmp,
  );
  // 4.5: Wärme – geschätztes Empfinden, Ausblick und immer sichtbare große Knöpfe für die Rückmeldung
  const warmLabel = h('span.metric-label');
  const warmTitle = h('span.warmth-value', null, '—');
  const warmSub = h('p.faint.warmth-sub');
  const warmBtns = /** @type {HTMLButtonElement[]} */ (
    [
      ['comfort_cold', 'Zu kalt', 'cold'],
      ['comfort_ok', 'Passt', 'check'],
      ['comfort_warm', 'Zu warm', 'warm'],
    ].map(([a, label, ic]) =>
      h(
        'button.btn.xl',
        {type: 'button', data: {k: `full-${a}`, action: a}, onclick: () => ctx.session.fan(a)},
        icon(ic),
        h('span', null, label),
      ),
    )
  );
  const warmRow = h('div.warmth-btns', {attrs: {role: 'group', 'aria-label': 'Rückmeldung'}}, warmBtns);
  const warmth = h(
    'section.full-warmth',
    {attrs: {'aria-label': 'Wärme'}},
    warmLabel,
    warmTitle,
    warmSub,
    warmRow,
  );
  // Kurve
  const traceHost = h('div.trace-host');
  const traceBox = h(
    'section.full-trace',
    {attrs: {'aria-label': 'Verlauf der letzten 10 Minuten'}},
    h(
      'p.trace-legend',
      null,
      h('span.metric-label', null, '10 min'),
      h('i.tk.tk-power'),
      'Leistung',
      h('i.tk.tk-hr'),
      'Puls',
    ),
    traceHost,
  );
  // Summen
  const strip = STRIP.map(k => ({
    key: k,
    m: metric(
      FIELDS[k].label.replace('Trainingszeit', 'Zeit').replace('Raumtemperatur', 'Raum'),
      FIELDS[k].unit,
    ),
  }));
  const stripBox = h(
    'section.full-strip',
    {attrs: {'aria-label': 'Einheit'}},
    strip.map(s => s.m.node),
  );
  // Kühlung
  const cool = coolbar(ctx);
  // Bedienleiste
  const startBtn = h(
    'button.btn.xl.primary',
    {
      type: 'button',
      data: {k: 'start'},
      onclick: () => ctx.session.start(prefs.get('srad.title', 'Indoor Cycling')),
    },
    icon('play', {solid: true}),
    h('span', null, 'Start'),
  );
  const lapBtn = h(
    'button.btn.xl.strong',
    {type: 'button', data: {k: 'lap'}, onclick: () => ctx.session.lap()},
    icon('flag'),
    h('span', null, 'Runde'),
  );
  const stopBtn = h(
    'button.btn.xl.danger',
    {type: 'button', data: {k: 'stop'}, onclick: () => ctx.session.stop()},
    icon('stop', {solid: true}),
    h('span', null, 'Beenden'),
  );
  const coolBtn = h(
    'button.btn.xl',
    {type: 'button', data: {k: 'cool'}, onclick: () => openCoolSheet(ctx)},
    icon('cooling'),
    h('span', null, 'Kühlung'),
  );
  const exitBtn = h(
    'button.btn.xl.ghost',
    {type: 'button', data: {k: 'exit'}, onclick: () => ctx.nav.leaveFull()},
    icon('exit'),
    h('span', null, 'Verlassen'),
  );
  const bar = h(
    'div.full-bar',
    {attrs: {role: 'toolbar', 'aria-label': 'Bedienung'}},
    startBtn,
    lapBtn,
    stopBtn,
    coolBtn,
    exitBtn,
  );
  // Nur am Fernseher ist die Bedienung nicht offensichtlich; Touch und Maus brauchen keinen Hinweis.
  const hint = ctx.device === 'tv' ? h('p.full-hint', null, 'OK: Bedienung · Zurück: Verlassen') : null;

  const root = h(
    'div.full',
    {attrs: {tabindex: '-1'}},
    top,
    power,
    hr,
    cadBox,
    lap,
    warmth,
    traceBox,
    stripBox,
    cool.node,
    bar,
    hint,
  );
  main.append(root);
  const trace = new Trace(traceHost);
  let lastTraceAt = 0;

  // ---------- Bedienleiste ein/aus ----------
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let hideTimer;
  function showBar() {
    data(root, 'bar', 'true');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideBar, BAR_MS);
  }
  function hideBar() {
    if (ctx.sheetOpen()) {
      showBar();
      return;
    }
    const inside = root.contains(document.activeElement) && document.activeElement !== root;
    data(root, 'bar', null);
    if (inside) root.focus({preventScroll: true});
  }
  /** @param {KeyboardEvent} e */
  function onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey || ctx.sheetOpen() || ctx.dialogOpen()) return;
    // Erste Taste (Leiste verborgen oder Fokus noch außerhalb): nur Leiste zeigen und Fokus hineinsetzen,
    // nichts auslösen – am Fire TV landet der Fokus nach dem Laden sonst im Leeren.
    if (WAKE_KEYS.has(e.key) && (root.dataset.bar !== 'true' || !bar.contains(document.activeElement))) {
      e.preventDefault();
      e.stopImmediatePropagation();
      showBar();
      /** @type {HTMLElement | undefined} */ ([startBtn, lapBtn, coolBtn].find(b => !b.hidden))?.focus({
        preventScroll: true,
      });
      return;
    }
    if (root.dataset.bar === 'true') showBar();
  }
  // Tippen holt die Leiste – außer auf einem Knopf: Sie klappte sonst darüber auf und finge den Tipp ab.
  const onPointer = (/** @type {PointerEvent} */ e) => {
    const btn = /** @type {HTMLElement} */ (e.target).closest('button');
    if (!btn || bar.contains(btn)) showBar();
  };
  window.addEventListener('keydown', onKey, true);
  root.addEventListener('pointerdown', onPointer);
  showBar();

  function render(/** @type {Set<string>} */ topics) {
    const m = ctx.measurements();
    const lc = ctx.liveCtx();
    const s = sessionView({active: st.active, analysis: st.analysis, now: ctx.now()});
    show(recPill, s.recording);
    show(readyPill, !s.recording);
    text(/** @type {Element} */ (recPill.lastChild), s.time);
    devices.render();
    const issue = topIssue(ctx.issues());
    show(alert, issue !== null);
    if (issue) {
      data(alert, 'tone', issue.tone);
      text(alertText, issue.more ? `${issue.text} (+${issue.more})` : issue.text);
      alert.title = issue.text;
    }
    show(wakePill, ctx.awake.missing);
    text(clock, clockTime(ctx.now()));
    const p = powerView(m, ctx.ftp());
    text(watts, p.text);
    data(power, 'z', p.zone ? String(p.zone) : null);
    data(power, 'missing', p.ok ? null : 'true');
    text(pZone, p.zoneText || p.note || '—');
    text(pPct, p.pct);
    show(pRuler, p.ruler !== null);
    if (p.ruler !== null) pMarker.style.setProperty('--pos', `${(p.ruler * 100).toFixed(1)}%`);
    for (const x of sub) x.m.set(fieldValue(x.key, lc));
    const present = st.snap?.hardware?.heartRate?.present !== false;
    const hv = hrView(m, ctx.hrMax(), present);
    show(hr, present);
    text(bpm, hv.text);
    data(hr, 'z', hv.zone ? String(hv.zone) : null);
    data(hr, 'missing', hv.ok ? null : 'true');
    text(hZone, hv.zoneText || hv.note || '—');
    text(hPct, hv.pct);
    show(hRuler, hv.ruler !== null);
    if (hv.ruler !== null) hMarker.style.setProperty('--pos', `${(hv.ruler * 100).toFixed(1)}%`);
    cad.set(valueView(m, 'cadence'));
    speed.set(valueView(m, 'speed', 1));
    data(lap, 'rec', String(s.recording));
    // 4.2: FTP-Test – Phase statt Rundennummer, Restzeit statt Rundenzeit, Hinweis statt Vergleich
    const tv = s.recording ? ftpTestView(st.snap?.training?.ftpTest) : null;
    const wv = laps || tv || ctx.stale ? null : warmthView(st.snap?.control, hardwareOf(st.snap).fan.present);
    show(lap, laps || Boolean(tv));
    show(warmth, wv !== null);
    // Die Knöpfe stehen dann schon groß im Wärme-Feld, nicht noch einmal in der Kühlleiste.
    data(root, 'warmth', wv?.buttons ? 'true' : null);
    if (wv) {
      text(warmLabel, wv.label);
      text(warmTitle, wv.title);
      data(warmth, 'tone', wv.tone);
      text(warmSub, wv.sub);
      show(warmRow, wv.buttons);
      for (const b of warmBtns) {
        b.disabled = ctx.session.busy;
        b.setAttribute('aria-pressed', String(wv.pressed === b.dataset.action));
      }
    }
    data(lap, 'test', tv?.tone ?? null);
    text(lapTitle, tv ? `${tv.label}${tv.sub ? ` · ${tv.sub}` : ''} ` : 'Runde ');
    text(lapNum, tv ? '' : s.recording ? String(s.lap) : '');
    text(lapTime, tv?.left || (s.recording ? s.lapTime : '—'));
    for (const x of lapStats) x.m.set(fieldValue(x.key, lc));
    text(lapCmp, tv ? (tv.result ?? tv.hint) : s.recording ? s.compare : '');
    for (const x of strip) x.m.set(fieldValue(x.key, lc));
    cool.render();
    const busy = ctx.session.busy;
    show(startBtn, !s.recording);
    show(lapBtn, s.recording && laps);
    show(stopBtn, s.recording);
    for (const b of [startBtn, lapBtn, stopBtn]) /** @type {HTMLButtonElement} */ (b).disabled = busy;
    const t = Date.now();
    if (topics.has('all') || topics.has('buffer') || topics.has('analysis') || t - lastTraceAt >= TRACE_MS) {
      lastTraceAt = t;
      trace.draw({
        points: st.buffer,
        now: ctx.now(),
        ftp: ctx.ftp(),
        hrMax: ctx.hrMax(),
        laps: st.analysis?.laps ?? st.active?.laps ?? [],
      });
    }
  }
  const off = ctx.store.on(
    ['live', 'state', 'tick', 'workouts', 'analysis', 'athlete', 'busy', 'buffer'],
    render,
  );
  render(new Set(['all']));
  return {
    unmount() {
      off();
      clearTimeout(hideTimer);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('fullscreenchange', fsShow);
      trace.destroy();
    },
  };
}
