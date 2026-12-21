// @ts-check
// 4.0: Eine Einheit (#/history/<id>) als Analyse-Ansicht. Kopf mit Titel (umbenennbar), sechs große Kennzahlen,
// Kurven mit gemeinsamer Zeitachse (Leistung als Fläche mit Zonenband, Puls, Kadenz, Raum, Lüfterspuren; Zoom,
// Wiedergabe-Schieber, Werte am Cursor), Runden, Zonen, Bestwerte als Leistungskurve, Raumklima,
// Lüfter-Auswertung mit Wiedergabe-Spuren, Notizen, Export und Löschen. Erklärungen nur als title.
// Gerechnet wird in ../history-model.js; hier wird nur gezeichnet und gesendet. Geladen wird einmal beim
// Öffnen (AbortController), danach nur gezielt: Aktualisieren-Knopf, Ende der laufenden Einheit, nach dem Speichern.
// Außerdem: Bausteine, die auch die Liste (views/history.js) nutzt (Abschnitt, Zonen- und Bestwert-Liste).
import {
  bestEfforts,
  levelName,
  fanSegments,
  fanEvalView,
  stravaUploadView,
  stravaDefaults,
  stravaCardModel,
} from '../core.js';
import {stravaCardBlob, saveCard} from '../strava-card.js';
import {segmented} from './settings/kit.js';
import {ChartGroup, TimeChart, LaneChart, PowerCurve, tok, nearest} from '../charts.js';
import {lapsOn} from '../model.js';
import {api, confirmDialog, feedback, icon, prefs} from '../ui.js';
import {h, swap, text, data, show} from '../dom.js';
import {
  detailHead,
  runningHint,
  loadError,
  metricTiles,
  lapView,
  zoneRows,
  ZONE_EMPTY,
  ZONE_EMPTY_TITLE,
  hrZoneView,
  bestRows,
  climateRows,
  replayLanes,
  replayLevelName,
  fanEvents,
  cursorValues,
  scrubToTime,
  timeToScrub,
  rangeText,
  effortZoom,
  powerCurve,
  enduranceView,
  enduranceTiles,
  NOTES_MAX,
  TITLE_MAX,
  notesCount,
  titleError,
  exportLinks,
  deleteDialog,
} from '../history-model.js';

/** @typedef {import('../../app.js').Ctx} Ctx */
/** @typedef {ReturnType<typeof bestRows>[number]} BestRow */
/** @typedef {NonNullable<ReturnType<typeof zoneRows>>[number]} ZoneRow */

// ---------- Bausteine (auch für die Liste) ----------
/**
 * Abschnitt ohne Rahmen: Überschrift, leise Meta-Zeile, optional Werkzeuge rechts.
 * @param {string} title
 * @param {{meta?: string, tools?: HTMLElement | null, cls?: string}} [opts]
 */
export function section(title, {meta = '', tools = null, cls = ''} = {}) {
  const body = h('div.hist-sec-body');
  const metaEl = h('span.hist-sec-meta', null, meta);
  const node = h(
    `section.hist-sec${cls}`,
    {attrs: {'aria-label': title}},
    h('header.hist-sec-head', null, h('h2', null, title), metaEl, tools),
    body,
  );
  return {node, body, meta: metaEl};
}

/**
 * Zeit in Zonen als Liste: Name, Balken in Zonenfarbe, Zeit, Anteil, (breit) Bereich.
 * @param {ZoneRow[]} rows
 * @param {{hr?: boolean}} [opts] hr: Pulszonen (Farben der Pulsskala)
 */
export function zoneList(rows, {hr = false} = {}) {
  return h(
    'ul.hist-zonelist',
    {data: {ranges: rows.some(r => r.range) ? 'true' : null}},
    rows.map(r =>
      h(
        `li.hist-zone${hr ? '.hrz' : ''}`,
        {data: {z: r.n}, attrs: {title: r.range || null}},
        h('span.hist-ztag', null, r.label),
        h('span.bar.hist-zbar', {attrs: {'aria-hidden': 'true'}}, h('span', {style: {'--w': `${r.w}%`}})),
        h('span.hist-ztime.num', null, r.time),
        h('span.hist-zpct.num', null, r.pct),
        h('span.hist-zrange', null, r.range),
      ),
    ),
  );
}

/**
 * Bestwerte: mit Einheit als Link, mit onPick als Knopf (zeigt den Abschnitt im Verlauf), sonst Text.
 * @param {BestRow[]} rows
 * @param {{onPick?: ((b: BestRow) => void) | null}} [opts]
 */
export function bestList(rows, {onPick = null} = {}) {
  return h(
    'ul.hist-bests',
    null,
    rows.map(b => {
      const inner = [
        h('span.hist-bdur', null, b.label),
        h('span.hist-bval.num', null, b.value, b.has ? h('small.unit', null, 'W') : null),
        h('span.hist-bwkg.num', null, b.wkg),
        h('span.hist-bmeta', null, b.meta),
      ];
      if (b.has && b.workoutId)
        return h(
          'li',
          null,
          h(
            'a.hist-best',
            {href: `#/history/${b.workoutId}`, data: {k: b.key}, attrs: {'aria-label': b.aria}},
            inner,
          ),
        );
      if (b.has && onPick)
        return h(
          'li',
          null,
          h(
            'button.hist-best',
            {
              type: 'button',
              data: {k: b.key},
              attrs: {'aria-label': `${b.aria}, im Verlauf zeigen`},
              onclick: () => onPick(b),
            },
            inner,
          ),
        );
      return h('li', null, h('div.hist-best', {data: {empty: b.has ? null : 'true'}}, inner));
    }),
  );
}

/**
 * Kennzahl: Beschriftung, große Zahl mit leiser Einheit, kurze Notiz; Erklärung nur als title.
 * @param {{key: string, label: string, value: string, unit: string, note: string, title?: string, tone?: string}} t
 *   tone: Farbe der Notiz (ok, info, warn, crit) – z. B. die Einordnung der Form
 * @param {string} [cls]
 */
export function tile(t, cls = '') {
  return h(
    `div.metric.hist-tile${cls}`,
    {data: {key: t.key, tone: t.tone || null}, attrs: {title: t.title || null}},
    h('dt.metric-label', null, t.label),
    h(
      'dd.metric-line',
      null,
      h('span.metric-value', null, t.value),
      t.unit && t.value !== '—' ? h('small.unit', null, t.unit) : null,
    ),
    h('dd.metric-note', null, t.note),
  );
}

// ---------- Kurven ----------
const CHANNELS = [
  {
    key: 'power',
    label: 'Leistung',
    unit: 'W',
    color: '--ch-power',
    height: 240,
    minRange: 100,
    floor: 0,
    zoneFill: true,
  },
  {key: 'heartRate', label: 'Puls', unit: 'bpm', color: '--ch-hr', height: 150, minRange: 30},
  {key: 'cadence', label: 'Kadenz', unit: 'rpm', color: '--ch-cad', height: 110, minRange: 40, floor: 0},
  {
    key: 'temperature',
    label: 'Raumtemperatur',
    unit: '°C',
    color: '--ch-temp',
    height: 72,
    minRange: 2,
    decimals: 1,
    dash: true,
  },
];
const LANE_H = 22;

/**
 * @param {HTMLElement} main
 * @param {Ctx} ctx
 * @param {number} id
 * @param {{onDeleted?: (id: number) => void}} [opts]
 */
export function mount(main, ctx, id, {onDeleted} = {}) {
  const st = ctx.st;
  const root = h('div.wo', {data: {state: 'loading'}});
  main.append(root);
  const titleEl = h('h1.wo-title', null, 'Lade Einheit …');
  const subEl = h('p.wo-sub');
  const back = h(
    'a.btn.ghost.icon-btn',
    {
      href: '#/history',
      data: {k: 'back'},
      attrs: {'aria-label': 'Zurück zum Verlauf', title: 'Zurück zum Verlauf'},
    },
    icon('back'),
  );
  const editBtn = h(
    'button.btn.ghost.icon-btn',
    {
      type: 'button',
      hidden: true,
      data: {k: 'rename'},
      attrs: {'aria-label': 'Titel ändern', title: 'Titel ändern'},
      onclick: () => openRename(),
    },
    icon('edit'),
  );
  const body = h('div.wo-body');
  root.append(h('header.wo-head', null, back, h('div.wo-head-main', null, titleEl, subEl), editBtn), body);

  /** @type {AbortController | null} */
  let ctrl = null;
  let disposed = false;
  let wasActive = st.active?.id === id;
  /**
   * @type {null | {w: any, points: any[], analysis: any, a: any, hd: ReturnType<typeof detailHead>,
   *   labels: string[] | null, loadedAt: number}}
   */
  let detail = null;
  /** @type {ChartGroup | null} */
  let group = null;
  /** @type {TimeChart | null} */
  let powerChart = null;
  /** @type {PowerCurve | null} */
  let curveChart = null;
  /** @type {ReturnType<typeof replayLanes>} */
  let lanes = [];
  /** Elemente, die beim Cursor/Zoom aktualisiert werden. */
  const ui = {
    range: h('span.wo-range.num'),
    reset: h(
      'button.btn.wo-reset',
      {type: 'button', hidden: true, data: {k: 'zoom-reset'}},
      'Gesamte Einheit',
    ),
    scrub: /** @type {HTMLInputElement} */ (
      h('input.wo-scrub', {
        type: 'range',
        min: '0',
        max: '1000',
        step: '1',
        value: '0',
        data: {k: 'scrub'},
        attrs: {'aria-label': 'Wiedergabe: Position im sichtbaren Bereich'},
      })
    ),
    cursor: h('dl.wo-cursor'),
    stack: h('div.chart-stack.wo-charts'),
    curves: /** @type {HTMLElement | null} */ (null),
    laps: /** @type {HTMLElement[]} */ ([]),
  };
  /** @type {number | null} gewählte Runde (zeigt aria-pressed) */
  let pickedLap = null;
  let zoomingLap = false;

  ui.reset.addEventListener('click', () => group?.resetZoom());
  ui.scrub.addEventListener('input', () => {
    const d = group?.domain;
    if (d) group?.setCursor(scrubToTime(Number(ui.scrub.value), d));
  });

  // ---------- Laden ----------
  async function load() {
    ctrl?.abort();
    const c = new AbortController();
    ctrl = c;
    const keepK =
      document.activeElement instanceof HTMLElement && root.contains(document.activeElement)
        ? document.activeElement.dataset.k
        : undefined;
    if (!detail) swap(body, h('p.empty', null, 'Lade Einheit …'));
    try {
      const d = await api.get(`/api/workouts/${id}`, {signal: c.signal});
      if (c !== ctrl || disposed) return;
      render(d, c.signal);
      if (keepK !== undefined)
        /** @type {HTMLElement | null} */ (root.querySelector(`[data-k="${CSS.escape(keepK)}"]`))?.focus({
          preventScroll: true,
        });
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err?.name === 'AbortError' || c !== ctrl || disposed) return;
      destroyCharts();
      detail = null;
      const v = loadError(err);
      root.dataset.state = 'error';
      text(titleEl, v.title);
      text(subEl, '');
      show(editBtn, false);
      swap(
        body,
        h(
          'div.note',
          {data: {tone: err?.status === 404 ? 'warn' : 'crit'}, attrs: {role: 'alert'}},
          icon('alert'),
          h('span', null, v.sub || v.title),
        ),
        h(
          'div.btn-row.wo-retry',
          null,
          h('a.btn', {href: '#/history', data: {k: 'to-list'}}, icon('back'), h('span', null, 'Zum Verlauf')),
          err?.status === 404
            ? null
            : h(
                'button.btn.primary',
                {type: 'button', data: {k: 'retry'}, onclick: () => load()},
                h('span', null, 'Erneut versuchen'),
              ),
        ),
      );
    }
  }

  function destroyCharts() {
    group?.destroy();
    group = null;
    curveChart?.destroy();
    curveChart = null;
    powerChart = null;
    lanes = [];
    swap(ui.stack);
  }

  // ---------- Zeichnen ----------
  /**
   * @param {{workout: any, points: any[], analysis: any}} d
   * @param {AbortSignal} signal
   */
  function render({workout: w, points, analysis}, signal) {
    destroyCharts();
    points = Array.isArray(points) ? points : [];
    const labels = st.snap?.control?.levels ?? null;
    const a = analysis?.stats ?? {};
    const hd = detailHead(w, points, ctx.now());
    detail = {w, points, analysis, a, hd, labels, loadedAt: ctx.now()};
    if (hd.running && st.active?.id === id) wasActive = true;
    root.dataset.state = hd.running ? 'running' : 'done';
    text(titleEl, hd.title);
    text(subEl, hd.sub);
    show(editBtn, true);
    pickedLap = null;

    /** @type {HTMLElement[]} */
    const parts = [];
    if (hd.running)
      parts.push(
        h(
          'div.note.wo-running',
          {data: {tone: 'info'}, attrs: {role: 'status'}},
          h('i.rec-dot', {attrs: {'aria-hidden': 'true'}}),
          h('span.wo-running-text', null, runningHint(detail.loadedAt)),
          h(
            'button.btn',
            {type: 'button', data: {k: 'refresh'}, onclick: () => load()},
            h('span', null, 'Aktualisieren'),
          ),
        ),
      );
    parts.push(kpiSection(w, a, hd, points));
    parts.push(curveSection(hd));
    // 4.5: ohne Runden (und ausgeschaltet) kein leerer Abschnitt
    if (lapsOn(prefs) || (analysis?.laps ?? []).length > 1) parts.push(lapSection(analysis?.laps ?? [], hd));
    parts.push(h('div.wo-cols', null, ...zoneSections(a)));
    parts.push(h('div.wo-cols', null, bestSection(points, hd, a), climateSection(points, hd, labels)));
    const fan = fanSection();
    parts.push(fan.node);
    parts.push(h('div.wo-cols', null, notesSection(w), exportSection(w, hd)));
    parts.push(stravaSection(w, points, hd, a, signal));
    swap(body, parts);
    buildCharts(w, points, analysis, a, hd, labels);
    loadFan(w.id, fan, signal);
  }

  /** @param {any} w @param {any} a @param {ReturnType<typeof detailHead>} hd @param {any[]} points */
  function kpiSection(w, a, hd, points) {
    // Ausdauer-Kennzahlen (EF, VI, Entkopplung) gleich hinter Max und Kadenz
    const base = metricTiles(w, a, hd.end);
    const at = base.findIndex(t => t.key === 'wkg');
    const tiles = [...base.slice(0, at), ...enduranceTiles(enduranceView(points, a)), ...base.slice(at)];
    return h(
      'section.wo-kpis',
      {attrs: {'aria-label': 'Kennzahlen'}},
      h(
        'dl.wo-kpi-main',
        null,
        tiles.filter(t => t.primary).map(t => tile(t)),
      ),
      h(
        'dl.wo-kpi-more',
        null,
        tiles.filter(t => !t.primary).map(t => tile(t)),
      ),
    );
  }

  /** @param {ReturnType<typeof detailHead>} hd */
  function curveSection(hd) {
    const zoomOut = h(
      'button.btn.icon-btn',
      {
        type: 'button',
        data: {k: 'zoom-out'},
        attrs: {'aria-label': 'Verkleinern (mehr Zeit zeigen)', title: 'Verkleinern (−)'},
        onclick: () => group?.zoomBy(2),
      },
      icon('minus'),
    );
    const zoomIn = h(
      'button.btn.icon-btn',
      {
        type: 'button',
        data: {k: 'zoom-in'},
        attrs: {'aria-label': 'Vergrößern (weniger Zeit zeigen)', title: 'Vergrößern (+)'},
        onclick: () => group?.zoomBy(0.5),
      },
      icon('plus'),
    );
    const how =
      ctx.device === 'tv'
        ? 'Diagramm wählen: ←/→ bewegt den Cursor, Zurück zeigt wieder alles.'
        : ctx.device === 'desktop'
          ? 'Ziehen zoomt, Doppelklick zeigt alles. Im Diagramm: ←/→ (mit Shift weiter), Pos1/Ende, +/−, Esc.'
          : 'Schieber bewegt den Cursor; Runde oder Bestwert wählen zoomt.';
    const sec = section('Kurven', {
      meta: hd.dense ? '' : 'Altaufzeichnung',
      tools: h(
        'div.wo-zoom',
        {attrs: {role: 'group', 'aria-label': 'Zoom', title: how}},
        ui.range,
        ui.reset,
        zoomOut,
        zoomIn,
      ),
      cls: '.wo-curves',
    });
    sec.body.append(
      ui.stack,
      h(
        'div.wo-replay',
        null,
        h('label.wo-scrub-wrap', null, h('span.metric-label', null, 'Wiedergabe'), ui.scrub),
        ui.cursor,
      ),
    );
    ui.curves = sec.node;
    return sec.node;
  }

  /**
   * @param {any} w @param {any[]} points @param {any} analysis @param {any} a
   * @param {ReturnType<typeof detailHead>} hd @param {string[] | null} labels
   */
  function buildCharts(w, points, analysis, a, hd, labels) {
    const g = new ChartGroup({
      minSpanMs: hd.minSpanMs,
      onCursor: t => renderCursor(t),
      onZoom: v => renderZoom(v),
    });
    group = g;
    const laps = analysis?.laps ?? [];
    const opts = {xMode: /** @type {const} */ ('elapsed'), origin: w.started_at, gapMs: hd.gapMs};
    /** @param {string} label @param {string} unit @param {string} color @param {boolean} [lane] */
    const block = (label, unit, color, lane = false) => {
      const readout = h('span.chart-readout');
      const host = h('div.chart-host');
      ui.stack.append(
        h(
          `div.chart-block${lane ? '.wo-lane' : ''}`,
          null,
          h(
            'div.chart-head',
            null,
            color ? h('i.key', {style: {'--c': `var(${color})`}, attrs: {'aria-hidden': 'true'}}) : null,
            h('span', null, label),
            unit ? h('span.faint', null, unit) : null,
            readout,
          ),
          host,
        ),
      );
      return {host, readout};
    };
    /** @param {LaneChart} lane */
    const quiet = lane => {
      // Spuren: mit der Maus bedienbar, aber kein eigener Fokus-Halt (Steuerkreuz: weniger Stopps).
      lane.canvas.tabIndex = -1;
      return lane;
    };
    const has = (/** @type {string} */ k) => points.some(p => Number.isFinite(p[k]));
    for (const ch of CHANNELS) {
      if (ch.key !== 'power' && !has(ch.key)) continue;
      const b = block(ch.key === 'temperature' ? 'Raum' : ch.label, ch.unit, ch.color);
      const c = /** @type {TimeChart} */ (
        g.add(
          new TimeChart(b.host, {
            ...opts,
            key: ch.key,
            label: ch.label,
            unit: ch.unit,
            color: ch.color,
            height: ch.height,
            minRange: ch.minRange,
            floor: ch.floor,
            decimals: ch.decimals ?? 0,
            readout: b.readout,
            zoneFill: ch.zoneFill ?? false,
            dash: ch.dash ?? false,
          }),
        )
      );
      c.setData(points, {laps: ch.key === 'temperature' ? [] : laps});
      if (ch.key === 'power') {
        // Fläche in Zonenfarben (--z1..--z7), FTP als Bezugslinie
        c.setFtp(a.ftp);
        powerChart = c;
      }
    }
    const f = block('Lüfter', '', '', true);
    const fanLane = quiet(
      /** @type {LaneChart} */ (
        g.add(
          new LaneChart(f.host, {
            ...opts,
            height: LANE_H,
            label: 'Lüfterstufen, gesendet oder simuliert, nicht bestätigt',
            readout: f.readout,
            emptyText: 'keine Lüfterdaten',
            colorFor: s => tok(`--fan${Math.min(s, 6)}`),
            labelFor: s => `${levelName(s, labels)} (unbestätigt)`,
          }),
        )
      ),
    );
    fanLane.setData(fanSegments(points, hd.gapMs, labels));
    g.setFull(w.started_at, Math.max(hd.end, w.started_at + 1000));
    renderZoom(null);
    renderCursor(null);
  }

  /**
   * Wiedergabe-Spuren der Lüfter-Algorithmen unter „Lüfter gesendet“ ergänzen (B16).
   * @param {ReturnType<typeof replayLanes>} list
   */
  function addReplayLanes(list) {
    const g = group,
      d = detail;
    if (!g || !d || !list.length) return;
    lanes = list;
    for (const l of list) {
      const readout = h('span.chart-readout');
      const host = h('div.chart-host');
      ui.stack.append(
        h(
          'div.chart-block.wo-lane.wo-replay-lane',
          null,
          h('div.chart-head', null, h('span', null, l.label), readout),
          host,
        ),
      );
      const lane = /** @type {LaneChart} */ (
        g.add(
          new LaneChart(host, {
            xMode: 'elapsed',
            origin: d.w.started_at,
            height: LANE_H,
            label: `${l.label}: Stufen, die ${l.name} gesendet hätte`,
            readout,
            colorFor: v => (v === 0 ? tok('--raised') : tok(`--fan${Math.min(v, 6)}`)),
            labelFor: v => replayLevelName(v, d.labels),
          }),
        )
      );
      lane.canvas.tabIndex = -1;
      lane.setData(l.segments);
    }
    g.draw();
    renderCursor(g.cursor);
  }

  /** @param {number | null} t */
  function renderCursor(t) {
    const d = detail;
    if (!d) return;
    const g = group;
    if (g?.domain && Number.isFinite(t)) {
      const v = String(timeToScrub(/** @type {number} */ (t), g.domain));
      if (ui.scrub.value !== v) ui.scrub.value = v;
    }
    const items = cursorValues({
      t,
      start: d.w.started_at,
      point: Number.isFinite(t) ? nearest(d.points, t) : null,
      gapMs: d.hd.gapMs,
      ftp: d.a.ftp ?? null,
      labels: d.labels,
      lanes,
    });
    const key = items.map(i => i.key).join(',');
    if (ui.cursor.dataset.key !== key) {
      ui.cursor.dataset.key = key;
      swap(
        ui.cursor,
        items.map(i =>
          h(
            'div.wo-cv',
            {data: {cv: i.key}},
            h(
              'dt',
              null,
              i.color
                ? h('i.key', {style: {'--c': `var(${i.color})`}, attrs: {'aria-hidden': 'true'}})
                : null,
              i.label,
            ),
            h('dd.num', null, h('span.wo-cv-v'), h('small.unit')),
          ),
        ),
      );
    }
    for (const i of items) {
      const node = /** @type {HTMLElement | null} */ (ui.cursor.querySelector(`[data-cv="${i.key}"]`));
      if (!node) continue;
      text(node.querySelector('.wo-cv-v'), i.value);
      text(node.querySelector('.unit'), i.unit);
      data(node, 'z', i.z ? String(i.z) : null);
    }
  }

  /** @param {[number, number] | null} view */
  function renderZoom(view) {
    const d = detail;
    if (!d) return;
    text(ui.range, rangeText(view, d.w.started_at));
    show(ui.reset, Boolean(view));
    if (!view && powerChart) {
      powerChart.highlights = [];
      powerChart.draw();
    }
    if (!zoomingLap) pickedLap = null;
    for (const b of ui.laps) b.setAttribute('aria-pressed', String(Number(b.dataset.lap) === pickedLap));
    const t = group?.cursor;
    if (group?.domain && Number.isFinite(t))
      ui.scrub.value = String(timeToScrub(/** @type {number} */ (t), group.domain));
  }

  /** Nach Runde/Bestwert: Kurven zeigen. Am TV landet der Fokus in der Leistungskurve (←/→ geht sofort). */
  function showCurves() {
    if (ctx.device === 'tv' && powerChart) {
      powerChart.canvas.focus({preventScroll: true});
      ui.curves?.scrollIntoView({block: 'start'});
      return;
    }
    const r = ui.curves?.getBoundingClientRect();
    if (r && (r.bottom < 0 || r.top > window.innerHeight * 0.6)) ui.curves?.scrollIntoView({block: 'start'});
  }

  /** @param {any[]} laps @param {ReturnType<typeof detailHead>} hd */
  function lapSection(laps, hd) {
    const v = lapView(laps, hd.end);
    const sec = section('Runden', {meta: v.meta, cls: '.wo-laps'});
    ui.laps = [];
    if (!v.rows.length) {
      sec.body.append(h('p.hist-empty', null, v.empty));
      return sec.node;
    }
    const cols = /** @type {const} */ ([
      ['Runde', 'lab'],
      ['Dauer', 'dur'],
      ['Ø W', 'pow'],
      ['', 'bar'],
      ['Δ W', 'dlt'],
      ['NP', 'np'],
      ['% FTP', 'ftp'],
      ['Puls', 'hr'],
      ['Kadenz', 'cad'],
      ['kJ', 'kj'],
    ]);
    const head = h(
      'div.wo-lap.wo-lap-head',
      {attrs: {'aria-hidden': 'true'}},
      cols.map(([label, k]) =>
        h(`span.wo-l-${k}`, {attrs: {title: k === 'np' && v.footnote ? v.footnote : null}}, label),
      ),
    );
    const rows = v.rows.map(r => {
      const b = h(
        'button.wo-lap',
        {
          type: 'button',
          data: {k: r.key, lap: String(r.number)},
          attrs: {'aria-label': r.aria, 'aria-pressed': 'false'},
          onclick: () => {
            pickedLap = r.number;
            zoomingLap = true;
            group?.zoom(r.from, r.to);
            zoomingLap = false;
            showCurves();
          },
        },
        h('span.wo-l-lab', null, r.label),
        h('span.wo-l-dur.num', null, r.duration),
        h('span.wo-l-pow.num', null, r.power, r.power === '—' ? null : h('small.unit', null, 'W')),
        h(
          'span.wo-l-bar.bar',
          {attrs: {'aria-hidden': 'true'}, data: {z: r.zone ? String(r.zone) : null}},
          h('span', {style: {'--w': `${r.bar}%`}}),
        ),
        h('span.wo-l-dlt.num', null, r.delta),
        h('span.wo-l-np.num', null, r.np),
        h('span.wo-l-ftp.num', null, r.pctFtp),
        h('span.wo-l-hr.num', null, r.hr),
        h('span.wo-l-cad.num', null, r.cad),
        h('span.wo-l-kj.num', null, r.kj),
      );
      ui.laps.push(b);
      return b;
    });
    sec.body.append(
      h('div.wo-laplist', {attrs: {role: 'group', 'aria-label': 'Runden, Zeile wählen zoomt'}}, head, rows),
    );
    return sec.node;
  }

  /** Leistungs- und Pulszonen als zwei Abschnitte (B13). @param {any} a */
  function zoneSections(a) {
    const pz = zoneRows(a.zoneSeconds, a.ftp);
    const hz = hrZoneView(a.hrZoneSeconds, a.hrMax);
    const p = section('Leistungszonen', {meta: a.ftp ? `FTP ${a.ftp}` : '', cls: '.wo-zones'});
    p.body.append(pz ? zoneList(pz) : h('p.hist-empty', {attrs: {title: ZONE_EMPTY_TITLE}}, ZONE_EMPTY));
    const r = section('Pulszonen', {meta: hz.meta, cls: '.wo-zones.wo-hrzones'});
    r.body.append(
      hz.rows
        ? zoneList(hz.rows, {hr: true})
        : h('p.hist-empty', {attrs: {title: hz.title || null}}, hz.empty),
    );
    return [p.node, r.node];
  }

  /** @param {any[]} points @param {ReturnType<typeof detailHead>} hd @param {any} a */
  function bestSection(points, hd, a) {
    const readout = h('span.wo-curve-readout.num');
    const sec = section('Leistungskurve', {cls: '.wo-bests'});
    const rows = bestRows(bestEfforts(points, {dense: hd.dense}), {
      empty: 'zu wenig Daten',
      weightKg: a.weightKg ?? null,
    });
    const curve = powerCurve(points, {dense: hd.dense});
    const pickBest = (/** @type {any} */ b) => {
      if (!group || b.startAt === null || b.endAt === null) return;
      if (powerChart) powerChart.highlights = [{from: b.startAt, to: b.endAt}];
      const z = effortZoom({seconds: b.seconds, startAt: b.startAt, endAt: b.endAt});
      group.zoom(z.from, z.to);
      showCurves();
    };
    if (curve.length >= 2) {
      const host = h('div.wo-curve');
      sec.body.append(h('p.wo-curve-head', null, readout), host);
      curveChart?.destroy();
      curveChart = new PowerCurve(host, {readout, ariaLabel: 'Leistungskurve: Bestwert je Dauer'});
      curveChart.setData(curve, a.ftp ?? null);
    }
    // Die vier Eckwerte als Knöpfe: wählen zoomt auf die Stelle in den Kurven
    sec.body.append(
      h(
        'div.wo-best-row',
        {attrs: {role: 'group', 'aria-label': 'Bestwerte, wählen zeigt die Stelle'}},
        rows.map(b =>
          h(
            'button.wo-best',
            {
              type: 'button',
              data: {k: b.key},
              disabled: !b.has || b.startAt === null,
              attrs: {'aria-label': b.aria},
              onclick: () => pickBest(b),
            },
            h('span.wo-best-label', null, b.label),
            h('span.wo-best-value.num', null, b.value, b.has ? h('small.unit', null, 'W') : null),
            h('span.wo-best-wkg', null, b.wkg || (b.has ? '' : b.meta)),
          ),
        ),
      ),
    );
    return sec.node;
  }

  /** @param {any[]} points @param {ReturnType<typeof detailHead>} hd @param {string[] | null} labels */
  function climateSection(points, hd, labels) {
    const sec = section('Raumklima', {cls: '.wo-climate'});
    sec.body.append(
      h(
        'dl.wo-kv',
        null,
        climateRows(points, hd.gapMs, labels).map(r =>
          h(
            'div',
            null,
            h('dt', null, r.label),
            h('dd', null, h('span.num', null, r.value), r.note ? h('small', null, r.note) : null),
          ),
        ),
      ),
    );
    return sec.node;
  }

  function fanSection() {
    const sec = section('Lüfter', {cls: '.wo-fan'});
    sec.body.append(h('p.hist-empty', null, 'Lädt …'));
    return sec;
  }

  /**
   * Lüfter-Auswertung laden (B16): Tabelle „aufgezeichnet gegen Wiedergabe“, Ereignisse und die
   * Wiedergabe-Spuren im Verlauf.
   * @param {number} wid
   * @param {ReturnType<typeof section>} sec
   * @param {AbortSignal} signal
   */
  async function loadFan(wid, sec, signal) {
    try {
      const r = await api.get(`/api/workouts/${wid}/fan`, {signal});
      if (disposed || signal.aborted || detail?.w.id !== wid) return;
      const v = fanEvalView(r);
      const ev = fanEvents(r.events);
      const rl = replayLanes(r);
      text(sec.meta, v.meta);
      swap(
        sec.body,
        h(
          'div.table-wrap',
          {
            attrs: {
              title: [
                rl.length
                  ? `Wiedergabe-Spuren in den Kurven: so hätte ${rl.map(l => l.name).join(' bzw. ')} geschaltet`
                  : null,
                v.note,
              ]
                .filter(Boolean)
                .join(' · '),
            },
          },
          h(
            'table.table.wo-fan-table',
            null,
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', {attrs: {scope: 'col'}}, h('span.sr-only', null, 'Kennzahl')),
                v.columns.map(c => h('th', {attrs: {scope: 'col'}}, c)),
              ),
            ),
            h(
              'tbody',
              null,
              v.rows.map(([label, ...cells]) =>
                h(
                  'tr',
                  null,
                  h('th', {attrs: {scope: 'row'}}, label),
                  cells.map(c => h('td.num', null, c)),
                ),
              ),
            ),
          ),
        ),
        h(
          'details.more.wo-events',
          null,
          h(
            'summary',
            {data: {k: 'fan-events'}},
            icon('chevron'),
            h('span', null, `Ereignisse (${ev.length})`),
          ),
          ev.length
            ? h(
                'ol.wo-eventlist',
                null,
                ev.map(e => h('li', null, h('time.num', null, e.time), h('span', null, e.text))),
              )
            : h('p.hist-empty', null, 'Keine Ereignisse'),
        ),
      );
      addReplayLanes(rl);
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err?.name === 'AbortError' || disposed || signal.aborted) return;
      swap(sec.body, h('p.small.wo-warn', null, `Nicht verfügbar: ${err?.message ?? ''}`));
    }
  }

  /** @param {any} w */
  function notesSection(w) {
    const sec = section('Notizen', {cls: '.wo-notes'});
    const area = /** @type {HTMLTextAreaElement} */ (
      h('textarea.input.wo-notes-input', {
        id: 'woNotes',
        name: 'notes',
        rows: 4,
        maxLength: NOTES_MAX,
        value: w.notes ?? '',
        data: {k: 'notes'},
        attrs: {'aria-label': 'Notiz zur Einheit', placeholder: 'Wie lief es?'},
      })
    );
    const count = h('span.small.faint.num', null, notesCount(area.value));
    const fb = h('p.feedback', {attrs: {role: 'status'}});
    const save = /** @type {HTMLButtonElement} */ (
      h(
        'button.btn',
        {type: 'button', disabled: true, data: {k: 'notes-save'}},
        icon('check'),
        h('span', null, 'Speichern'),
      )
    );
    area.addEventListener('input', () => {
      text(count, notesCount(area.value));
      save.disabled = area.value === (w.notes ?? '');
      feedback(fb, '');
    });
    // Escape/Zurück im Textfeld verlässt nur das Feld, nicht die Seite (Notiz geht nicht verloren).
    area.addEventListener('keydown', e => {
      if (e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack') {
        e.preventDefault();
        area.blur();
      }
    });
    save.addEventListener('click', async () => {
      const notes = area.value;
      save.disabled = true;
      feedback(fb, 'Speichere …');
      try {
        await api.post('/api/workouts/notes', {id: w.id, notes});
        w.notes = notes;
        feedback(fb, 'Notiz gespeichert', 'ok');
        ctx.session.refreshOverview(true);
      } catch (e) {
        feedback(fb, /** @type {Error} */ (e).message, 'crit');
        save.disabled = area.value === (w.notes ?? '');
      }
    });
    sec.body.append(area, h('div.wo-notes-foot', null, count, save), fb);
    return sec.node;
  }

  /**
   * 4.4: Zu Strava hochladen (nur per Knopf), danach der Link zur Aktivität.
   * @param {any} w @param {any[]} points @param {ReturnType<typeof detailHead>} hd @param {any} stats Auswertung
   * @param {AbortSignal} signal
   */
  function stravaSection(w, points, hd, stats, signal) {
    const sec = section('Strava', {cls: '.wo-strava'});
    const fb = h('p.feedback', {attrs: {role: 'status'}});
    const defaults = stravaDefaults(w, points, stats);
    let sport = 'Ride';
    /** @type {any} */
    let info = null;
    sec.body.append(h('p.hist-empty', null, 'Lädt …'));

    /** @param {any} upload */
    function draw(upload) {
      const v = stravaUploadView({info, upload, running: hd.running});
      /** @type {HTMLElement[]} */
      const nodes = [];
      if (v.text)
        nodes.push(h('p.note.wo-strava-state', {data: {tone: v.tone || null, k: 'strava-state'}}, v.text));
      if (v.mode === 'setup')
        nodes.push(
          h(
            'div.btn-row',
            null,
            h(
              'a.btn',
              {href: '#/settings/connections', data: {k: 'strava-setup'}},
              icon('edit'),
              h('span', null, 'Strava einrichten'),
            ),
          ),
        );
      if (v.mode === 'done' && v.url)
        nodes.push(
          h(
            'div.btn-row',
            null,
            h(
              'a.btn.primary',
              {href: v.url, data: {k: 'strava-open'}, attrs: {target: '_blank', rel: 'noopener noreferrer'}},
              icon('exit'),
              h('span', null, 'Auf Strava ansehen'),
            ),
            imageButton(() => defaults.name),
          ),
          imageHint(),
        );
      if (v.mode === 'processing') {
        const check = /** @type {HTMLButtonElement} */ (
          h(
            'button.btn',
            {type: 'button', data: {k: 'strava-check'}},
            icon('search'),
            h('span', null, 'Status prüfen'),
          )
        );
        check.addEventListener('click', async () => {
          check.disabled = true;
          try {
            const r = await api.post(`/api/workouts/${w.id}/strava/check`, {});
            if (!disposed) draw(r.upload);
          } catch (e) {
            if (disposed) return;
            // Der Stand kann sich trotzdem geändert haben (z. B. „fehlgeschlagen“): neu laden und zeichnen
            await reload();
            feedback(fb, /** @type {Error} */ (e).message, 'crit');
          }
        });
        nodes.push(
          h('div.btn-row', null, check, ...(v.stale ? [unlink('Zurücksetzen', 'strava-reset')] : [])),
        );
      }
      if (v.mode === 'done') nodes.push(h('div.btn-row', null, unlink('Verknüpfung lösen', 'strava-unlink')));
      if (v.mode === 'form') nodes.push(form());
      swap(sec.body, [...nodes, fb]);
    }

    /**
     * „Bild für Strava“: Werte und Leistungsverlauf als Bild – Strava nimmt Bilder nur in der App an.
     * @param {() => string} title aktueller Name
     */
    function imageButton(title) {
      const b = /** @type {HTMLButtonElement} */ (
        h(
          'button.btn',
          {type: 'button', data: {k: 'strava-image'}},
          icon('download'),
          h('span', null, 'Bild für Strava'),
        )
      );
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          const m = stravaCardModel(w, points, stats, title());
          const r = await saveCard(await stravaCardBlob(m), m.fileName, m.title);
          if (disposed) return;
          if (r === 'saved')
            feedback(fb, 'Bild gespeichert – in der Strava-App bei der Aktivität „Foto hinzufügen“.', 'ok');
          else if (r === 'shared') feedback(fb, 'Bild geteilt.', 'ok');
        } catch (e) {
          if (!disposed) feedback(fb, /** @type {Error} */ (e).message, 'crit');
        } finally {
          b.disabled = false;
        }
      });
      return b;
    }
    const imageHint = () =>
      h(
        'p.small.faint',
        null,
        'Ein Bild kann nur die Strava-App anhängen: speichern, dann bei der Aktivität „Foto hinzufügen“.',
      );

    /** Stand neu vom Server holen und zeichnen. */
    async function reload() {
      try {
        const u = await api.get(`/api/workouts/${w.id}/strava`);
        if (!disposed) draw(u?.upload ?? null);
      } catch {
        /* Meldung zeigt der Aufrufer */
      }
    }

    /**
     * Verknüpfung lösen bzw. hängendes „verarbeitet noch“ zurücksetzen – die Aktivität auf Strava bleibt.
     * @param {string} label @param {string} k
     */
    function unlink(label, k) {
      const b = /** @type {HTMLButtonElement} */ (
        h('button.btn.ghost', {type: 'button', data: {k}}, icon('close'), h('span', null, label))
      );
      b.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: `${label}?`,
          body: [
            'SMART RAD vergisst nur den Strava-Stand dieser Fahrt; auf Strava ändert sich nichts.',
            'Danach lässt sich die Fahrt neu hochladen – z. B. wenn du die Aktivität auf Strava gelöscht hast.',
          ],
          confirmLabel: label,
          tone: 'warn',
        });
        if (!ok || disposed) return;
        b.disabled = true;
        try {
          await api.del(`/api/workouts/${w.id}/strava`);
          if (disposed) return;
          draw(null);
          feedback(fb, 'Gelöst – die Fahrt lässt sich neu hochladen.', 'ok');
        } catch (e) {
          if (disposed) return;
          feedback(fb, /** @type {Error} */ (e).message, 'crit');
          b.disabled = false;
        }
      });
      return b;
    }

    function form() {
      const nameIn = /** @type {HTMLInputElement} */ (
        h('input.input', {
          id: 'stravaName',
          type: 'text',
          maxLength: 120,
          value: defaults.name,
          data: {k: 'strava-name'},
        })
      );
      const descIn = /** @type {HTMLTextAreaElement} */ (
        h('textarea.input', {
          id: 'stravaDesc',
          rows: 5,
          maxLength: 1000,
          value: defaults.description,
          data: {k: 'strava-desc'},
        })
      );
      const seg = segmented(
        'Art',
        [
          {value: 'Ride', label: 'Radfahren drinnen', title: 'Rolle/Trainer (Strava: Fahrt, „Trainer“)'},
          {value: 'VirtualRide', label: 'Virtuelle Fahrt', title: 'Strava: Virtuelle Fahrt'},
        ],
        {
          value: sport,
          k: 'strava-sport',
          onChange: v => {
            sport = v;
            seg.set(v);
          },
        },
      );
      const up = /** @type {HTMLButtonElement} */ (
        h(
          'button.btn.primary',
          {type: 'button', data: {k: 'strava-upload'}},
          icon('upload'),
          h('span', null, 'Zu Strava hochladen'),
        )
      );
      up.addEventListener('click', async () => {
        const name = nameIn.value.trim();
        if (!name) {
          nameIn.focus();
          return;
        }
        up.disabled = true;
        feedback(fb, 'Lade zu Strava hoch …');
        try {
          const r = await api.post(`/api/workouts/${w.id}/strava`, {
            name,
            description: descIn.value.trim() || null,
            sportType: sport,
          });
          if (disposed) return;
          draw(r.upload);
          const done = r.upload?.status === 'done';
          feedback(
            fb,
            r.duplicate
              ? 'Die Fahrt war schon auf Strava – verknüpft.'
              : done
                ? 'Hochgeladen.'
                : 'Strava verarbeitet die Fahrt noch – später „Status prüfen“.',
            done ? 'ok' : 'info',
          );
          if (done) ctx.session.log(`Zu Strava hochgeladen: ${name}`, 'ok');
        } catch (e) {
          if (disposed) return;
          // z. B. „Strava lehnt den Upload ab“: der Stand der Fahrt hat sich geändert – neu zeichnen, Meldung zeigen
          await reload();
          feedback(fb, /** @type {Error} */ (e).message, 'crit');
        }
      });
      return h(
        'div.wo-strava-form',
        null,
        h('label.field', {attrs: {for: 'stravaName'}}, h('span', null, 'Name'), nameIn),
        h('label.field', {attrs: {for: 'stravaDesc'}}, h('span', null, 'Beschreibung'), descIn),
        seg.node,
        h(
          'p.small.faint',
          null,
          'Wer die Fahrt sieht, bestimmen deine Einstellungen bei Strava. Spätere Änderungen hier gehen nicht mit.',
        ),
        h(
          'div.btn-row',
          null,
          up,
          imageButton(() => nameIn.value.trim() || defaults.name),
        ),
      );
    }

    Promise.all([api.get('/api/strava'), api.get(`/api/workouts/${w.id}/strava`)])
      .then(([i, u]) => {
        if (signal.aborted || disposed) return;
        info = i;
        draw(u?.upload ?? null);
      })
      .catch(e => {
        if (signal.aborted || disposed) return;
        swap(sec.body, [h('p.hist-empty', null, `Strava: ${/** @type {Error} */ (e).message}`)]);
      });
    return sec.node;
  }

  /** @param {any} w @param {ReturnType<typeof detailHead>} hd */
  function exportSection(w, hd) {
    const sec = section('Export', {cls: '.wo-export'});
    const fb = h('p.feedback', {attrs: {role: 'status'}});
    const del = /** @type {HTMLButtonElement} */ (
      h(
        'button.btn.danger',
        {
          type: 'button',
          disabled: hd.running,
          data: {k: 'delete'},
          attrs: {title: hd.running ? 'Laufende Einheit zuerst beenden' : null},
          onclick: () => remove(del, fb),
        },
        icon('trash'),
        h('span', null, 'Einheit löschen'),
      )
    );
    sec.body.append(
      h(
        'div.btn-row',
        null,
        exportLinks(w).map(l =>
          h(
            'a.btn',
            {href: l.href, data: {k: `export-${l.key}`}, attrs: {download: l.download, title: l.title}},
            icon('download'),
            h('span', null, l.label),
          ),
        ),
      ),
      h('div.btn-row.wo-delete', null, del),
      fb,
    );
    return sec.node;
  }

  /** @param {HTMLButtonElement} btn @param {HTMLElement} fb */
  async function remove(btn, fb) {
    const d = detail;
    if (!d || d.hd.running) return;
    const ok = await confirmDialog(deleteDialog(d.w, d.points.length));
    if (!ok || disposed) return;
    btn.disabled = true;
    feedback(fb, 'Lösche …');
    try {
      await api.del(`/api/workouts/${d.w.id}`);
      onDeleted?.(d.w.id);
      ctx.session.log(`Einheit gelöscht: ${d.w.title}`, 'warn');
      ctx.toast(`Einheit gelöscht: ${d.w.title}`, 'ok');
      ctx.session.refreshOverview(true);
      ctx.session.refreshWorkouts();
      ctx.nav.go('#/history');
    } catch (e) {
      feedback(fb, `Löschen fehlgeschlagen: ${/** @type {Error} */ (e).message}`, 'crit');
      btn.disabled = false;
    }
  }

  // ---------- Titel ändern ----------
  function openRename() {
    const d = detail;
    if (!d) return;
    const w = d.w;
    ctx.sheet.open('Titel ändern', sheetBody => {
      const input = /** @type {HTMLInputElement} */ (
        h('input.input', {
          id: 'woTitle',
          name: 'title',
          maxLength: TITLE_MAX,
          value: w.title,
          autocomplete: 'off',
          attrs: {'aria-describedby': 'woTitleFb', enterkeyhint: 'done'},
        })
      );
      const count = h('small.faint.num', null, `${input.value.length} / ${TITLE_MAX}`);
      const fb = h('p.feedback', {id: 'woTitleFb', attrs: {role: 'status'}});
      const save = /** @type {HTMLButtonElement} */ (
        h(
          'button.btn.primary.lg',
          {type: 'submit', data: {k: 'title-save'}},
          icon('check'),
          h('span', null, 'Speichern'),
        )
      );
      input.addEventListener('input', () => {
        text(count, `${input.value.length} / ${TITLE_MAX}`);
        input.removeAttribute('aria-invalid');
        feedback(fb, '');
      });
      const form = h(
        'form.form.wo-rename',
        {
          onsubmit: async (/** @type {Event} */ e) => {
            e.preventDefault();
            const err = titleError(input.value);
            if (err) {
              input.setAttribute('aria-invalid', 'true');
              feedback(fb, err, 'crit');
              input.focus();
              return;
            }
            const title = input.value.trim();
            if (title === w.title) {
              ctx.sheet.close();
              return;
            }
            save.disabled = true;
            feedback(fb, 'Speichere …');
            try {
              const r = await api.post('/api/workouts/title', {id: w.id, title});
              w.title = r?.workout?.title ?? title;
              if (detail?.w === w) {
                text(titleEl, w.title);
                detail.hd.title = w.title;
              }
              ctx.sheet.close();
              ctx.toast('Titel gespeichert', 'ok');
              ctx.session.refreshOverview(true);
              ctx.session.refreshWorkouts();
            } catch (e) {
              const x = /** @type {any} */ (e);
              input.setAttribute('aria-invalid', String(x?.status === 400));
              feedback(fb, x?.message ?? 'Fehler', 'crit');
              save.disabled = false;
            }
          },
        },
        h('label.field', {attrs: {for: 'woTitle'}}, h('span', null, 'Titel der Einheit'), input, count),
        fb,
        h(
          'div.btn-row',
          null,
          save,
          h(
            'button.btn.lg',
            {type: 'button', data: {k: 'title-cancel'}, onclick: () => ctx.sheet.close()},
            'Abbrechen',
          ),
        ),
      );
      sheetBody.append(form);
    });
  }

  // Laufende Einheit: wenn sie endet, einmal neu laden (kein Abfragen im Takt).
  const off = ctx.store.on(['workouts'], () => {
    const nowActive = st.active?.id === id;
    if (detail?.hd.running && wasActive && !nowActive) load();
    wasActive = nowActive;
  });
  load();

  return {
    unmount() {
      disposed = true;
      off();
      ctrl?.abort();
      destroyCharts();
      if (ctx.sheetOpen()) ctx.sheet.close();
    },
  };
}
