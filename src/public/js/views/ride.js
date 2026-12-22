// @ts-check
// 4.0: Ansicht „Fahren“ (#/). Passt sich dem Zustand an:
//   Bereit    – Raumklima, Kühlung, Geräte-Ampel, großer Startknopf, diese Woche, letzte Einheit
//   Unterwegs – Watt riesig mit Zone, Puls, Kadenz, Zeit, Zonen live, Kühlleiste, Stopp (Runden nur eingeschaltet),
//               Verlaufskurven (auf Tablet und PC offen)
import {FIELDS, fieldValue, isLive, num} from '../core.js';
import {ChartGroup, TimeChart} from '../charts.js';
import {icon, prefs} from '../ui.js';
import {h, text, data, show, swap} from '../dom.js';
import {
  isRiding,
  moving,
  powerView,
  hrView,
  valueView,
  sessionView,
  fanLine,
  lastRide,
  rideFields,
  lapsOn,
} from '../model.js';
import {weekView, liveZones, fitnessView, formLine} from '../history-model.js';
import {metric, coolbar, deviceRow, openCoolSheet} from './parts.js';
import {ftpCard, ftpTestBanner} from './ftp.js';
import {heaterCard, heaterLine} from './heater.js';

/** @typedef {import('../../app.js').Ctx} Ctx */

const CHANNELS = [
  {
    key: 'power',
    label: 'Leistung',
    unit: 'W',
    color: '--ch-power',
    height: 170,
    minRange: 100,
    floor: 0,
    ceilAtLeast: 150,
    zoneFill: true,
  },
  {key: 'heartRate', label: 'Puls', unit: 'bpm', color: '--ch-hr', height: 110, minRange: 30},
  {
    key: 'cadence',
    label: 'Kadenz',
    unit: 'rpm',
    color: '--ch-cad',
    height: 100,
    minRange: 40,
    floor: 0,
    ceilAtLeast: 100,
  },
  {
    key: 'temperature',
    label: 'Raum',
    unit: '°C',
    color: '--ch-temp',
    height: 80,
    minRange: 2,
    decimals: 1,
    dash: true,
  },
];
const WINDOWS = [1, 5, 15];
const CHART_MS = 2000;

/**
 * @param {HTMLElement} main
 * @param {Ctx} ctx
 * @param {import('../nav.js').Route} _route
 */
export function mount(main, ctx, _route) {
  const st = ctx.st;
  const root = h('div.ride');
  main.append(root);
  /** @type {'ready' | 'riding' | null} */
  let mode = null;
  /** @type {number | null} */
  let lastMoveAt = null;
  /** @type {{render: (topics: Set<string>) => void, destroy?: () => void} | null} */
  let part = null;

  function render(/** @type {Set<string>} */ topics) {
    if (moving(ctx.measurements())) lastMoveAt = Date.now();
    const next = isRiding({active: st.active, control: st.snap?.control, lastMoveAt, now: Date.now()})
      ? 'riding'
      : 'ready';
    if (next !== mode) {
      part?.destroy?.();
      mode = next;
      root.dataset.state = mode;
      swap(root);
      part = mode === 'riding' ? riding(root, ctx) : ready(root, ctx);
      topics = new Set(['all']);
    }
    part?.render(topics);
  }
  const off = ctx.store.on(
    ['live', 'state', 'tick', 'workouts', 'analysis', 'athlete', 'busy', 'buffer', 'overview', 'ftp'],
    render,
  );
  render(new Set(['all']));
  return {
    unmount() {
      off();
      part?.destroy?.();
    },
  };
}

// ---------- Bereit ----------
/**
 * @param {HTMLElement} root
 * @param {Ctx} ctx
 */
function ready(root, ctx) {
  const st = ctx.st;
  const temp = h('span.num', null, '—');
  const hum = h('span.num', null, '—');
  const room = h(
    'section.ready-room',
    {attrs: {'aria-label': 'Raumklima'}},
    h('span.metric-label', null, 'Raum'),
    h(
      'p.ready-climate',
      null,
      h('span.ready-temp', null, temp, h('small.unit', null, '°C')),
      h('span.ready-hum', null, hum, h('small.unit', null, '%')),
    ),
  );
  const fanDot = h('i.dot');
  const fanText = h('span');
  const fan = h(
    'button.fanline',
    {type: 'button', data: {k: 'fanline'}, onclick: () => openCoolSheet(ctx)},
    fanDot,
    h('span.fanline-text', null, fanText),
    h('span.fanline-more', null, 'Kühlung', icon('chevron')),
  );
  const devices = deviceRow(ctx);
  const title = /** @type {HTMLInputElement} */ (
    h('input.input', {
      id: 'rideTitle',
      name: 'title',
      maxLength: 80,
      value: prefs.get('srad.title', 'Indoor Cycling'),
      autocomplete: 'off',
    })
  );
  const startBtn = h(
    'button.btn.primary.xl.block',
    {type: 'submit', data: {k: 'start'}},
    icon('play', {solid: true}),
    h('span', null, 'Training starten'),
  );
  const form = h(
    'form.start',
    {
      onsubmit: (/** @type {Event} */ e) => {
        e.preventDefault();
        const t = title.value.trim() || 'Indoor Cycling';
        prefs.set('srad.title', t);
        ctx.session.start(t);
      },
    },
    startBtn,
    h(
      'details.more.title-edit',
      null,
      h('summary', null, icon('edit'), h('span', null, 'Titel'), h('span.faint', {data: {title: ''}})),
      h('label.field', {attrs: {for: 'rideTitle'}}, h('span', null, 'Titel der Einheit'), title),
    ),
  );
  const titleShown = /** @type {HTMLElement} */ (form.querySelector('[data-title]'));
  // Diese Woche: vier Zahlen und sieben Tagesbalken (heute im Akzent)
  const weekTiles = h('dl.week-tiles');
  const weekBars = h('div.week-bars', {attrs: {role: 'img'}});
  // Fitness und Form (CTL/TSB) als eine Zeile unter den Balken
  const weekForm = h('p.week-form');
  const week = h(
    'section.week',
    {attrs: {'aria-label': 'Diese Woche'}},
    h('h2.metric-label', null, 'Diese Woche'),
    weekTiles,
    weekBars,
    weekForm,
  );
  let weekKey = '';
  const last = h('div.ready-last');
  const full = h(
    'a.btn.ghost',
    {href: '#/full', data: {k: 'full'}},
    icon('race'),
    h('span', null, 'Vollbild'),
  );
  // 4.2: FTP-Vorschlag (nur wenn es etwas zu entscheiden gibt) und geführter 20-min-Test
  const ftp = ftpCard(ctx, {compact: true});
  const ftpTestBtn = h(
    'button.btn.ghost',
    {type: 'button', data: {k: 'ftp-test'}, onclick: () => ctx.session.ftpTestStart()},
    icon('flag'),
    h('span', null, 'FTP-Test'),
  );
  // 4.3: Hütte vorheizen (nur mit eingerichteter Heizung)
  const heat = heaterCard(ctx);
  root.append(
    room,
    fan,
    devices.node,
    form,
    heat.node,
    ftp.node,
    week,
    last,
    h('div.ready-links', null, ftpTestBtn, full),
  );

  return {
    render(/** @type {Set<string>} */ topics) {
      const m = ctx.measurements();
      text(temp, isLive(m?.temperature) ? num(m.temperature.value, 1) : '—');
      text(hum, isLive(m?.humidity) ? num(m.humidity.value) : '—');
      const fl = ctx.stale ? {tone: 'warn', text: 'Keine Live-Daten'} : fanLine(st.snap);
      show(fan, Boolean(fl));
      if (fl) {
        data(fan, 'tone', fl.tone);
        text(fanText, fl.text);
      }
      devices.render();
      heat.render();
      text(titleShown, title.value.trim() || 'Indoor Cycling');
      /** @type {HTMLButtonElement} */ (startBtn).disabled = ctx.session.busy;
      /** @type {HTMLButtonElement} */ (ftpTestBtn).disabled = ctx.session.busy;
      if (topics.has('all') || topics.has('ftp')) ftp.render();
      if (topics.has('all') || topics.has('overview') || topics.has('workouts')) {
        const wv = weekView(st.overview?.items ?? null, ctx.now());
        show(week, Boolean(st.overview));
        const fl = formLine(fitnessView(st.overview?.items ?? [], ctx.now(), {days: 1}));
        const key = JSON.stringify([wv.tiles, wv.days, fl]);
        if (key !== weekKey) {
          weekKey = key;
          show(weekForm, fl !== null);
          data(weekForm, 'tone', fl?.tone ?? null);
          weekForm.title = fl?.title ?? '';
          swap(
            weekForm,
            fl
              ? [
                  h('span', null, 'Fitness ', h('b.num', null, fl.fitness)),
                  h('span', null, 'Form ', h('b.num', null, fl.form), h('em', null, fl.label)),
                ]
              : [],
          );
          swap(
            weekTiles,
            wv.tiles.map(t =>
              h(
                'div',
                {data: {k: t.key}},
                h('dt', null, t.label),
                h('dd.num', null, t.value, t.unit ? h('small.unit', null, t.unit) : null),
              ),
            ),
          );
          weekBars.setAttribute('aria-label', wv.days.map(d => d.title).join(', '));
          swap(
            weekBars,
            wv.days.map(d =>
              h(
                'span.week-day',
                {
                  data: {today: d.today ? 'true' : null, future: d.future ? 'true' : null},
                  attrs: {title: d.title},
                },
                h('span.week-bar', null, h('span', {style: {'--h': `${d.h}%`}})),
                h('span.week-label', null, d.label),
              ),
            ),
          );
        }
      }
      if (topics.has('all') || topics.has('workouts')) {
        const l = lastRide(st.latest, ctx.now());
        swap(
          last,
          l
            ? h(
                'a.row',
                {href: `#/history/${l.id}`, data: {k: 'last'}},
                h(
                  'span.row-main',
                  null,
                  h('span.row-sub', null, 'Letzte Einheit'),
                  h('span.row-title', null, l.title),
                  h('span.row-sub', null, l.text),
                ),
                icon('chevron'),
              )
            : null,
        );
      }
    },
  };
}

// ---------- Unterwegs ----------
/**
 * @param {HTMLElement} root
 * @param {Ctx} ctx
 */
function riding(root, ctx) {
  const st = ctx.st;
  // Kopf: Aufzeichnung und – nur mit eingeschalteten Runden – die aktuelle Runde
  const laps = lapsOn(prefs);
  const recPill = h('span.pill.rec', null, h('i.rec-dot'), h('span.num'));
  const lapNum = h('span.num');
  const lapTime = h('span.num');
  const lapCmp = h('span.faint');
  const lapBox = h('span.ride-lap', null, 'Runde ', lapNum, ' · ', lapTime, ' ', lapCmp);
  const fullBtn = h(
    'a.btn.icon-btn.ghost',
    {href: '#/full', data: {k: 'full'}, attrs: {'aria-label': 'Vollbild', title: 'Vollbild (F)'}},
    icon('race'),
  );
  // Kopf nur während der Aufnahme; der Vollbild-Knopf steht neben „Leistung“ (keine Leerzeile ohne Aufnahme)
  // (ohne Runden bleibt er weg: Die Aufnahmezeit steht schon oben in der Kopfzeile der App)
  const head = h('header.ride-head', null, recPill, lapBox);
  // 4.2: laufender FTP-Test (Phase und Restzeit)
  const test = ftpTestBanner(ctx);
  // Leistung
  const watts = h('span.power-value.num', null, '—');
  const zone = h('span.zone-chip');
  const pct = h('span.faint');
  const marker = h('span.ruler-marker');
  const ruler = h('div.ruler', {attrs: {'aria-hidden': 'true'}}, h('span.ruler-track'), marker);
  const power = h(
    'section.ride-power',
    {attrs: {'aria-label': 'Leistung'}},
    h('div.power-head', null, h('span.metric-label', null, 'Leistung'), fullBtn),
    h('p.power-line', null, watts, h('small.unit', null, 'W')),
    h('p.power-sub', null, zone, pct),
    ruler,
  );
  // Puls, Kadenz, Speed
  const hr = metric('Puls', 'bpm', 'big');
  const cad = metric('Kadenz', 'rpm', 'big');
  const speed = metric('Speed', 'km/h');
  const vitals = h('section.ride-vitals', null, hr.node, cad.node, speed.node);
  // Zusatzfelder (unter Einstellungen → Anzeige wählbar)
  const keys = rideFields(prefs.get('srad.fields4', null), {laps});
  const fields = keys.map(k => ({key: k, m: metric(FIELDS[k].label, FIELDS[k].unit)}));
  const fieldRow = h(
    'section.ride-fields',
    {attrs: {'aria-label': 'Einheit'}},
    fields.map(f => f.m.node),
  );
  // Zeit in Zonen (während der Aufnahme, aus der Analyse alle 5 s)
  const zoneStripEl = h('span.zone-strip', {attrs: {role: 'img'}});
  const zoneTop = h('span.zone-top');
  const zones = h(
    'section.ride-zones',
    {attrs: {'aria-label': 'Zeit in Zonen'}},
    h('span.metric-label', null, 'Zonen'),
    zoneStripEl,
    zoneTop,
  );
  let zonesKey = '';
  // Kühlleiste (4.3: darunter die Heizung, solange vorgeheizt wird)
  const cool = coolbar(ctx);
  const heat = heaterLine(ctx);
  cool.node.append(heat.node);
  // Aktionen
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
  const startBtn = h(
    'button.btn.xl.primary',
    {
      type: 'button',
      data: {k: 'start'},
      onclick: () => ctx.session.start(prefs.get('srad.title', 'Indoor Cycling')),
    },
    icon('play', {solid: true}),
    h('span', null, 'Training starten'),
  );
  // 4.2: schon am Treten, noch keine Aufnahme – den FTP-Test gleich von hier starten
  const ftpBtn = h(
    'button.btn.xl',
    {type: 'button', data: {k: 'ftp-test'}, onclick: () => ctx.session.ftpTestStart()},
    icon('flag'),
    h('span', null, 'FTP-Test'),
  );
  const actions = h('div.ride-actions', null, laps ? lapBtn : null, stopBtn, startBtn, ftpBtn);
  // Verlauf (einklappbar, Diagramme erst beim Öffnen)
  const chartHost = h('div.chart-stack');
  const winSeg = h('div.seg', {attrs: {role: 'group', 'aria-label': 'Zeitfenster'}});
  let windowMin = WINDOWS.includes(prefs.get('srad.window', 5)) ? prefs.get('srad.window', 5) : 5;
  const details = /** @type {HTMLDetailsElement} */ (
    h(
      'details.more.ride-charts',
      // Tablet und PC: offen (Platz genug); Handy und Fernseher: zu, bis der Nutzer sie öffnet
      {open: prefs.get('srad.chartsOpen', ctx.device === 'desktop' || ctx.device === 'tablet')},
      h('summary', {data: {k: 'charts'}}, icon('chevron'), h('span', null, 'Verlauf')),
      winSeg,
      chartHost,
    )
  );
  // Kühlung vor den Zonen: am Handy sind „Zu kalt/Zu warm“ so ohne Scrollen erreichbar
  root.append(head, test.node, power, vitals, fieldRow, cool.node, zones, actions, details);

  /** @type {ChartGroup | null} */
  let group = null;
  /** @type {Record<string, TimeChart>} */
  const charts = {};
  let lastChartAt = 0;
  function renderWindows() {
    swap(
      winSeg,
      WINDOWS.map(w =>
        h(
          'button',
          {
            type: 'button',
            data: {k: `win${w}`},
            attrs: {'aria-pressed': String(w === windowMin)},
            onclick: () => {
              windowMin = w;
              prefs.set('srad.window', w);
              renderWindows();
              drawCharts(true);
            },
          },
          `${w} min`,
        ),
      ),
    );
  }
  function buildCharts() {
    if (group) return;
    group = new ChartGroup({minSpanMs: 60000});
    for (const ch of CHANNELS) {
      const readout = h('span.chart-readout');
      const host = h('div.chart-host');
      chartHost.append(
        h(
          'div.chart-block',
          null,
          h(
            'div.chart-head',
            null,
            h('i.key', {style: {'--c': `var(${ch.color})`}}),
            h('span', null, ch.label),
            h('span.faint', null, ch.unit),
            readout,
          ),
          host,
        ),
      );
      charts[ch.key] = /** @type {TimeChart} */ (
        group.add(
          new TimeChart(host, {
            key: ch.key,
            label: ch.label,
            unit: ch.unit,
            color: ch.color,
            height: ch.height,
            minRange: ch.minRange,
            floor: ch.floor,
            ceilAtLeast: ch.ceilAtLeast,
            decimals: ch.decimals ?? 0,
            zoneFill: ch.zoneFill ?? false,
            dash: ch.dash ?? false,
            gapMs: 5000,
            readout,
            live: true,
            sticky: true,
            xMode: 'relative',
          }),
        )
      );
    }
  }
  function destroyCharts() {
    group?.destroy();
    group = null;
    swap(chartHost);
  }
  /** @param {boolean} [force] */
  function drawCharts(force = false) {
    if (!details.open) return;
    const t = Date.now();
    if (!force && t - lastChartAt < CHART_MS) return;
    lastChartAt = t;
    buildCharts();
    if (!group) return;
    const now = ctx.now(),
      laps = st.analysis?.laps ?? st.active?.laps ?? [];
    charts.power.setFtp(ctx.ftp());
    for (const c of Object.values(charts)) c.setData(st.buffer, {laps});
    group.setFull(now - windowMin * 60000, now);
  }
  details.addEventListener('toggle', () => {
    prefs.set('srad.chartsOpen', details.open);
    if (details.open) drawCharts(true);
    else destroyCharts();
  });
  renderWindows();

  return {
    render(/** @type {Set<string>} */ topics) {
      const m = ctx.measurements();
      const lc = ctx.liveCtx();
      const s = sessionView({active: st.active, analysis: st.analysis, now: ctx.now()});
      show(head, s.recording && laps);
      text(/** @type {Element} */ (recPill.lastChild), s.time);
      text(lapNum, String(s.lap));
      text(lapTime, s.lapTime);
      text(lapCmp, s.compare);
      const p = powerView(m, ctx.ftp());
      text(watts, p.text);
      data(power, 'z', p.zone ? String(p.zone) : null);
      data(power, 'missing', p.ok ? null : 'true');
      text(zone, p.zoneText || p.note || '—');
      text(pct, p.pct);
      show(ruler, p.ruler !== null);
      if (p.ruler !== null) marker.style.setProperty('--pos', `${(p.ruler * 100).toFixed(1)}%`);
      const hv = hrView(m, ctx.hrMax(), st.snap?.hardware?.heartRate?.present !== false);
      hr.set({...hv, note: hv.ok ? hv.zoneText : hv.note});
      data(hr.node, 'z', hv.zone ? String(hv.zone) : null);
      cad.set(valueView(m, 'cadence'));
      speed.set(valueView(m, 'speed', 1));
      for (const f of fields) f.m.set(fieldValue(f.key, lc));
      const zv = liveZones(s.recording ? st.analysis?.stats?.zoneSeconds : null);
      show(zones, zv.parts.length > 0);
      const zk = JSON.stringify(zv.parts) + zv.top.map(t => t.text).join();
      if (zk !== zonesKey) {
        zonesKey = zk;
        zoneStripEl.setAttribute('aria-label', zv.label);
        swap(
          zoneStripEl,
          zv.parts.map(p => h('span', {data: {z: String(p.z)}, style: {'--w': String(p.w)}})),
        );
        swap(
          zoneTop,
          zv.top.map(t => h('span', {data: {z: String(t.z)}}, t.text)),
        );
      }
      cool.render();
      heat.render();
      test.render();
      const busy = ctx.session.busy;
      show(lapBtn, s.recording);
      show(stopBtn, s.recording);
      show(startBtn, !s.recording);
      show(ftpBtn, !s.recording);
      for (const b of [lapBtn, stopBtn, startBtn, ftpBtn]) {
        /** @type {HTMLButtonElement} */ (b).disabled = busy;
      }
      if (topics.has('all') || topics.has('buffer') || topics.has('analysis') || topics.has('live'))
        drawCharts(!topics.has('live'));
    },
    destroy() {
      destroyCharts();
    },
  };
}
