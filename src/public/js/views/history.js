// @ts-check
// 4.0: Ansicht „Verlauf“ (#/history) und Weiche zur Einheit (#/history/<id>, siehe views/workout.js).
//   Oben Zeitraum (7 T / 30 T / 90 T / 12 M, gespeichert) und Suche; Summen, Fitness & Form (CTL/ATL/TSB),
//   Trainingsvolumen, Zeit in Zonen, Bestwerte und Leistungsprofil; darunter die Einheiten als fokussierbare Zeilen.
// Daten: st.overview (session.refreshOverview, 365 Tage, Filter im Browser). Kein eigenes Abfragen im Takt.
import {zoneTotals} from '../core.js';
import {renderBars, FitnessChart} from '../charts.js';
import {icon, prefs} from '../ui.js';
import {h, swap, text, rebuild, show} from '../dom.js';
import {
  PERIODS,
  PERIOD_LABELS,
  PERIOD_TITLES,
  DEFAULT_PERIOD,
  VOLUME_METRICS,
  ZONE_EMPTY,
  ZONE_EMPTY_TITLE,
  LOADING_TEXT,
  periodOf,
  listItems,
  filterItems,
  periodTotals,
  volumeView,
  zoneRows,
  periodBests,
  profileView,
  workoutRow,
  listEmpty,
  fitnessView,
  formState,
} from '../history-model.js';
import {mount as mountWorkout, section, zoneList, bestList, tile} from './workout.js';
import {ftpCard} from './ftp.js';

/** @typedef {import('../../app.js').Ctx} Ctx */
/** @typedef {ReturnType<typeof workoutRow>} Row */

/** Gerade gelöschte Einheiten: ausgeblendet, bis die Übersicht neu geladen ist. */
const gone = new Set();

/**
 * @param {HTMLElement} main
 * @param {Ctx} ctx
 * @param {import('../nav.js').Route} route
 */
export function mount(main, ctx, route) {
  /** @type {{unmount: () => void} | null} */
  let sub = null;
  /** @type {string | null} */
  let param = null;
  /** @type {number | null} zuletzt geöffnete Einheit: beim Zurück bekommt ihre Zeile den Fokus */
  let lastId = null;
  /** @param {import('../nav.js').Route} r */
  function open(r) {
    if (sub && r.param === param) return;
    sub?.unmount();
    swap(main);
    param = r.param;
    if (r.param) {
      lastId = Number(r.param);
      sub = mountWorkout(main, ctx, Number(r.param), {onDeleted: id => gone.add(id)});
    } else sub = list(main, ctx, lastId);
  }
  open(route);
  return {
    update: open,
    unmount() {
      sub?.unmount();
      sub = null;
    },
  };
}

// ---------- Liste ----------
/**
 * @param {HTMLElement} main
 * @param {Ctx} ctx
 * @param {number | null} focusId
 */
function list(main, ctx, focusId) {
  const st = ctx.st;
  let period = periodOf(prefs.get('srad.period', DEFAULT_PERIOD));
  /** @type {keyof typeof VOLUME_METRICS} */
  let metric = 'hours';
  let query = '';
  let focusPending = focusId !== null;
  const root = h('div.hist');
  main.append(root);

  // Kopf: Zeitraum und Suche
  const periodSeg = h('div.seg.hist-seg.hist-period', {attrs: {role: 'group', 'aria-label': 'Zeitraum'}});
  const search = /** @type {HTMLInputElement} */ (
    h('input.input.hist-search-input', {
      type: 'search',
      id: 'histSearch',
      name: 'q',
      autocomplete: 'off',
      placeholder: 'Titel suchen',
      data: {k: 'search'},
      attrs: {'aria-label': 'Einheiten nach Titel suchen', enterkeyhint: 'search'},
    })
  );
  search.addEventListener('input', () => {
    query = search.value;
    render();
  });
  search.addEventListener('keydown', e => {
    // Escape leert zuerst die Suche; erst ein leeres Feld lässt Zurück durch.
    if (e.key === 'Escape' && search.value) {
      e.preventDefault();
      search.value = '';
      query = '';
      render();
    }
  });
  const head = h(
    'header.hist-head',
    null,
    h('h1', null, 'Verlauf'),
    h('div.hist-tools', null, periodSeg, h('label.hist-search', null, icon('search'), search)),
  );

  // Summen
  const totals = h('dl.hist-totals', {attrs: {'aria-label': 'Summen im Zeitraum'}});
  // Trainingsvolumen
  const metricSeg = h('div.seg.hist-seg.hist-metric', {attrs: {role: 'group', 'aria-label': 'Messgröße'}});
  const vol = section('Trainingsvolumen', {tools: metricSeg, cls: '.hist-volume'});
  const bars = h('div.hist-bars');
  vol.body.append(bars);
  // Fitness und Form: über alle Einheiten der Übersicht; gezeigt werden mindestens 6 Wochen
  const fitReadout = h('span.fit-readout.num');
  const fit = section('Fitness & Form', {cls: '.hist-fitness'});
  const fitFacts = h('dl.fit-facts');
  const fitEmpty = h(
    'p.hist-empty',
    {attrs: {title: 'Der TSS braucht Leistung im Sekundentakt und eine FTP im Athletenprofil'}},
    'Noch keine Einheiten mit TSS',
  );
  const fitHost = h('div.fit-chart');
  const fitLegend = h(
    'p.fit-legend',
    {attrs: {'aria-hidden': 'true'}},
    h('span', null, h('i.key', {style: {'--c': 'var(--info)'}}), 'Fitness'),
    h('span', null, h('i.key', {style: {'--c': 'var(--ch-hr)'}}), 'Ermüdung'),
    h('span', null, h('i.key.key-bar', {style: {'--c': 'var(--ok)'}}), 'Form'),
    fitReadout,
  );
  // 4.2: FTP mit Schätzung, Vorschlag und Verlauf
  const ftp = ftpCard(ctx);
  fit.body.append(fitFacts, fitEmpty, fitLegend, fitHost, ftp.node);
  /** @type {FitnessChart | null} */
  let fitChart = null;
  let fitKey = '';
  // Zonen, Bestwerte, Profil
  const zones = section('Leistungszonen', {cls: '.hist-zones'});
  const bests = section('Bestwerte', {cls: '.hist-best-sec'});
  const prof = section('Leistungsprofil', {cls: '.hist-profile'});
  // Einheiten
  const units = section('Einheiten', {cls: '.hist-units'});
  const rows = h('ol.hist-list');
  units.body.append(rows);

  root.append(
    head,
    totals,
    fit.node,
    h('div.hist-grid', null, vol.node, zones.node),
    h('div.hist-grid', null, bests.node, prof.node),
    units.node,
  );

  function renderSegs() {
    rebuild(periodSeg, String(period), () =>
      PERIODS.map(p =>
        h(
          'button',
          {
            type: 'button',
            data: {k: `p${p}`},
            attrs: {'aria-pressed': String(p === period), title: PERIOD_TITLES[p]},
            onclick: () => {
              period = p;
              prefs.set('srad.period', p);
              render();
            },
          },
          PERIOD_LABELS[p],
        ),
      ),
    );
    rebuild(metricSeg, metric, () =>
      /** @type {(keyof typeof VOLUME_METRICS)[]} */ (Object.keys(VOLUME_METRICS)).map(k =>
        h(
          'button',
          {
            type: 'button',
            data: {k: `m-${k}`},
            attrs: {'aria-pressed': String(k === metric)},
            onclick: () => {
              metric = k;
              render();
            },
          },
          VOLUME_METRICS[k].label,
        ),
      ),
    );
  }

  /** @param {Row} r */
  const rowNode = r =>
    h(
      'li',
      null,
      h(
        'a.hist-row',
        {
          href: r.href,
          data: {k: `w${r.id}`, running: r.running ? 'true' : null},
          attrs: {'aria-label': r.aria},
        },
        h('span.hist-date', null, r.date),
        h(
          'span.hist-title',
          null,
          h('span.hist-name', null, r.title),
          r.flag
            ? h(
                'span.hist-flag',
                null,
                r.running ? h('i.rec-dot', {attrs: {'aria-hidden': 'true'}}) : null,
                r.flag,
              )
            : null,
        ),
        h('span.hist-c.hist-dur.num', null, r.duration),
        h('span.hist-c.hist-pow.num', null, r.power, r.power === '—' ? null : h('small.unit', null, 'W')),
        h('span.hist-c.hist-np.num', null, r.np, r.np === '—' ? null : h('small.unit', null, 'W')),
        h('span.hist-c.hist-hr.num', null, r.hr, r.hr === '—' ? null : h('small.unit', null, 'bpm')),
        h('span.hist-c.hist-kj.num', null, r.kj, r.kj === '—' ? null : h('small.unit', null, 'kJ')),
        h('span.hist-c.hist-tss.num', null, r.tss),
        h(
          'span.hist-strip',
          {attrs: {role: 'img', 'aria-label': r.zones.label}},
          r.zones.parts.map(p => h('span', {data: {z: p.z}, style: {'--w': String(p.w)}})),
        ),
      ),
    );
  const colsHead = h(
    'li.hist-row.hist-cols',
    {attrs: {'aria-hidden': 'true'}},
    h('span.hist-date', null, 'Datum'),
    h('span.hist-title', null, 'Titel'),
    h('span.hist-c.hist-dur', null, 'Dauer'),
    h('span.hist-c.hist-pow', null, 'Ø W'),
    h('span.hist-c.hist-np', null, 'NP'),
    h('span.hist-c.hist-hr', null, 'Puls'),
    h('span.hist-c.hist-kj', null, 'kJ'),
    h('span.hist-c.hist-tss', null, 'TSS'),
    h('span.hist-strip', null, 'Zonen'),
  );

  function render() {
    const now = ctx.now();
    const loaded = Boolean(st.overview);
    const all = listItems(st.overview?.items, st.active, gone);
    const fl = filterItems(all, {period, query, now});
    renderSegs();

    // Summen (B3)
    const tot = periodTotals(fl, now);
    const tiles = loaded ? tot.tiles : tot.tiles.map(t => ({...t, value: '—', note: ''}));
    rebuild(totals, JSON.stringify(tiles), () => tiles.map(t => tile(t)));

    ftp.render();
    // Fitness & Form
    const fv = fitnessView(all, now, {days: Math.max(42, period)});
    const fk = JSON.stringify([loaded, fv.ctl, fv.atl, fv.tsb, fv.series.length, fv.series.at(-1)?.at]);
    if (fk !== fitKey) {
      fitKey = fk;
      show(fitEmpty, loaded && !fv.has);
      show(fitLegend, fv.has);
      show(fitHost, fv.has);
      const fs = fv.tsb === null ? null : formState(fv.tsb);
      const signed = (/** @type {number | null} */ v) => (v === null ? '—' : `${v > 0 ? '+' : ''}${v}`);
      rebuild(fitFacts, JSON.stringify([loaded, fv.ctl, fv.atl, fv.tsb, fv.ramp]), () => [
        tile({
          key: 'ctl',
          label: 'Fitness',
          value: fv.ctl === null ? '—' : String(fv.ctl),
          unit: '',
          note: fv.ramp === null ? '' : `${signed(fv.ramp)} in 7 Tagen`,
          title: 'CTL: Trainingsbelastung der letzten ~6 Wochen (TSS je Tag, geglättet über 42 Tage)',
        }),
        tile({
          key: 'atl',
          label: 'Ermüdung',
          value: fv.atl === null ? '—' : String(fv.atl),
          unit: '',
          note: '',
          title: 'ATL: Belastung der letzten Tage (geglättet über 7 Tage)',
        }),
        tile({
          key: 'tsb',
          label: 'Form',
          value: signed(fv.tsb),
          unit: '',
          note: fs?.label ?? '',
          tone: fs?.tone,
          title: fs ? `TSB = Fitness − Ermüdung · ${fs.hint}` : '',
        }),
      ]);
      if (fv.has) {
        fitChart ??= new FitnessChart(fitHost, {readout: fitReadout});
        fitChart.setData(fv.series);
      }
    }

    // Volumen (B4)
    const vv = volumeView(fl, {period, metric, now});
    const vKey = JSON.stringify([vv.bars.map(b => [b.start, b.text, b.title, b.current]), metric]);
    if (bars.dataset.key !== vKey) {
      bars.dataset.key = vKey;
      renderBars(bars, vv.bars, {
        value: b => b.value,
        format: v => VOLUME_METRICS[metric].format(v),
        label: b => b.label,
        title: b => b.title,
        key: b => `v${b.start}`,
        current: b => b.current,
      });
    }
    text(vol.meta, vv.hint);
    if (vol.meta.title !== vv.title) vol.meta.title = vv.title;

    // Zeit in Zonen (B5)
    const zr = zoneRows(zoneTotals(fl));
    rebuild(zones.body, JSON.stringify([loaded, zr]), () =>
      zr
        ? zoneList(zr)
        : h('p.hist-empty', {attrs: {title: loaded ? ZONE_EMPTY_TITLE : null}}, loaded ? ZONE_EMPTY : '…'),
    );
    text(zones.meta, PERIOD_TITLES[period]);

    // Bestwerte im Zeitraum (B6)
    const br = periodBests(fl, st.athlete?.weightKg ?? null);
    rebuild(bests.body, JSON.stringify([loaded, br]), () => bestList(br));
    text(bests.meta, PERIOD_TITLES[period]);

    // Leistungsprofil und Umfang (B8)
    const pv = profileView(st.athlete, all, now);
    rebuild(prof.body, JSON.stringify([loaded, pv]), () => [
      h(
        'dl.hist-facts',
        null,
        pv.facts.map(f => tile({...f, note: ''})),
      ),
      h(
        'dl.hist-facts.hist-vol2',
        null,
        pv.volume.map(v => tile(loaded ? v : {...v, value: '—', note: ''})),
      ),
    ]);

    // Einheiten (B7)
    const list = fl.map(w => workoutRow(w, now));
    text(units.meta, loaded ? `${list.length} im Zeitraum` : '');
    // Die Dauer der laufenden Einheit ändert sich ständig: nicht im Schlüssel, danach direkt gesetzt.
    const key = JSON.stringify([
      loaded,
      st.overviewError ?? '',
      query.trim() !== '',
      list.map(r => (r.running ? {...r, duration: '', aria: ''} : r)),
    ]);
    const built = rebuild(rows, key, () =>
      !loaded
        ? h(
            'li.hist-empty',
            {attrs: {role: 'status'}},
            st.overviewError ? `Fehler: ${st.overviewError}` : LOADING_TEXT,
          )
        : list.length
          ? [colsHead, ...list.map(rowNode)]
          : h('li.hist-empty', null, listEmpty(query)),
    );
    for (const r of list)
      if (r.running) {
        const a = /** @type {HTMLElement | null} */ (rows.querySelector(`[data-k="w${r.id}"]`));
        text(a?.querySelector('.hist-dur') ?? null, r.duration);
        if (a && a.getAttribute('aria-label') !== r.aria) a.setAttribute('aria-label', r.aria);
      }
    if (built && focusPending && loaded) focusRow();
  }

  /** Zurück aus einer Einheit: deren Zeile fokussieren und in die Mitte holen (Steuerkreuz am TV). */
  function focusRow() {
    focusPending = false;
    const a = /** @type {HTMLElement | null} */ (rows.querySelector(`[data-k="w${focusId}"]`));
    if (!a) return;
    // Nach dem Seitenwechsel setzt die Hülle den Fokus auf <main>; danach die Zeile.
    setTimeout(() => {
      if (!a.isConnected) return;
      a.focus({preventScroll: true});
      a.scrollIntoView({block: 'center'});
    }, 0);
  }

  const off = ctx.store.on(['overview', 'athlete', 'workouts', 'ftp'], () => render());
  render();
  return {
    unmount() {
      off();
      fitChart?.destroy();
    },
  };
}
