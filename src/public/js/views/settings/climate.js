// @ts-check
// 4.0: Raumklima – Werte der Sensorstation (Raum korrigiert/roh, Eigenwärme, Luftfeuchte, Zustände),
// Schnellabgleich mit einem Thermometer und der Kalibrierungsassistent der Eigenwärme-Korrektur.
// Der Assistent lädt GET /api/climate beim Öffnen, nach jeder Aktion und während einer Messung alle 10 s –
// nur solange die Seite offen ist. Knöpfe werden während einer Aktion über aria-disabled gesperrt (nicht
// disabled), damit der Fokus am Fire TV nicht verloren geht.
import {h, text, show, rebuild} from '../../dom.js';
import {api, confirmDialog, icon} from '../../ui.js';
import {num, clockTime} from '../../core.js';
import {metric} from '../parts.js';
import {
  climatePage,
  parseTemperature,
  calibStatus,
  calibResult,
  calibActions,
  calibChart,
  paramsText,
  CHART_SIZE,
} from '../../settings-devices-model.js';
import {section, status, button, numberField, kv, note} from './kit.js';

const POLL_MS = 10_000;
const SVG = 'http://www.w3.org/2000/svg';

/** @param {unknown} e */
const message = e => (e instanceof Error ? e.message : String(e));

/**
 * Knopf sperren, ohne ihn aus der Fokusreihenfolge zu nehmen.
 * @param {HTMLElement} btn
 * @param {boolean} on
 */
function lock(btn, on) {
  if (on === btn.hasAttribute('aria-disabled')) return;
  if (on) btn.setAttribute('aria-disabled', 'true');
  else btn.removeAttribute('aria-disabled');
}
/** @param {HTMLElement} btn */
const isLocked = btn => btn.getAttribute('aria-disabled') === 'true';

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  const ac = new AbortController();
  let dead = false;
  /** Letzte Antwort von GET /api/climate (calibration); undefined: noch nicht geladen, null: ohne Datenbank. */
  /** @type {any} */
  let calib;
  let loading = false;
  let again = false;
  let busy = false;
  let quickBusy = false;
  let shownStale = ctx.stale;
  /** @type {ReturnType<typeof climatePage>} */
  let view = climatePage(ctx.st.snap, ctx.stale);

  // ---------- Aktuelle Werte ----------
  const now = section('Aktuell');
  const facts = {
    room: metric('Raum', '°C'),
    raw: metric('Sensor roh', '°C'),
    selfHeat: metric('Eigenwärme', 'K'),
    humidity: metric('Luftfeuchte', '%'),
  };
  facts.raw.node.title = 'Messwert des Sensors mit der Abwärme der Box';
  facts.selfHeat.node.title = 'Abwärme der Box, die die Sensorstation herausrechnet';
  const states = h('div.clim-states');
  now.body.append(
    h(
      'div.metrics.clim-facts',
      null,
      Object.values(facts).map(f => f.node),
    ),
    states,
  );

  // ---------- Schnellabgleich ----------
  const quick = section('Schnellabgleich');
  const refField = numberField({
    label: 'Thermometer zeigt',
    unit: '°C',
    min: -20,
    max: 50,
    step: 0.1,
    k: 'ref',
  });
  const refSend = button('Jetzt abgleichen', {icon: 'check', cls: '.primary', k: 'ref-send'});
  refSend.type = 'submit';
  refSend.title = 'Setzt die Eigenwärme so, dass die Raumtemperatur jetzt diesen Wert zeigt';
  const quickOut = status();
  const quickForm = h('form.clim-ref', {attrs: {novalidate: ''}}, refField.node, refSend);
  quick.body.append(quickForm, quickOut.node);

  quickForm.addEventListener('submit', async e => {
    e.preventDefault();
    if (quickBusy || refSend.disabled) return;
    const r = parseTemperature(refField.input.value);
    refField.invalid(r.ok ? null : r.error);
    if (!r.ok || r.value === null) {
      quickOut.set(r.error, 'crit');
      refField.input.focus();
      return;
    }
    const value = r.value;
    quickBusy = true;
    lock(refSend, true);
    try {
      await api.post('/api/climate/reference', {value});
      quickOut.set(`Abgeglichen auf ${num(value, 1)} °C`, 'ok');
      ctx.session.log(`Temperatur abgeglichen auf ${num(value, 1)} °C`, 'ok');
      // Der Wert zählt auch für eine laufende Kalibrierung.
      if (calib?.running) void load();
    } catch (err) {
      quickOut.set(message(err), 'crit');
    } finally {
      quickBusy = false;
      lock(refSend, false);
    }
  });

  // ---------- Kalibrierung ----------
  const cal = section('Kalibrierung');
  const calTitle = h('strong');
  const calLine = h('span.clim-cal-line');
  const calCurrent = h('span.num');
  const chartHost = h('div');
  const resultHost = h('div');
  const reasonHost = h('div');

  const calField = numberField({
    label: 'Thermometer',
    unit: '°C',
    min: -20,
    max: 50,
    step: 0.1,
    k: 'cal-ref',
  });
  const calAdd = button('Wert eintragen', {icon: 'plus', cls: '.primary', k: 'cal-add'});
  calAdd.type = 'submit';
  const calForm = h('form.clim-ref', {attrs: {novalidate: ''}}, calField.node, calAdd);
  const calUndoRef = button('Letzten Wert löschen', {icon: 'trash', cls: '.ghost', k: 'cal-undo-ref'});
  const calStop = button('Auswerten und beenden', {icon: 'stop', k: 'cal-stop'});
  const calCancel = button('Abbrechen', {icon: 'close', cls: '.ghost', k: 'cal-cancel'});
  const runBox = h(
    'div.clim-run',
    null,
    calForm,
    h('div.btn-row.clim-actions', null, calStop, calUndoRef, calCancel),
  );

  const calStart = button('Kalibrierung starten', {icon: 'play', cls: '.primary', k: 'cal-start'});
  calStart.title = 'Mit kalter Box: direkt nach dem Einschalten starten';
  const calApply = button('Übernehmen', {icon: 'check', cls: '.strong', k: 'cal-apply'});
  const calUndo = button('Letzte Übernahme rückgängig', {icon: 'back', cls: '.ghost', k: 'cal-undo'});
  const idleBox = h('div.btn-row.clim-actions', null, calStart, calApply, calUndo);
  const calOut = status();

  const how = h(
    'details.more.clim-how',
    null,
    h('summary', {data: {k: 'how'}}, icon('chevron'), 'Wie funktioniert das?'),
    h(
      'ol.clim-steps',
      null,
      h('li', null, 'Box kalt einschalten, sofort „Kalibrierung starten“.'),
      h(
        'li',
        null,
        'Thermometer neben die Box legen und gleich den ersten Wert eintragen, dann alle 20–30 min einen weiteren (mindestens zwei, besser vier).',
      ),
      h('li', null, 'Nach 1–2 Stunden „Auswerten und beenden“.'),
      h('li', null, 'Bei Qualität „gut“ oder „brauchbar“ übernehmen – rückgängig jederzeit möglich.'),
    ),
    h(
      'p.set-text',
      null,
      'Schnellabgleich: setzt die Eigenwärme sofort so, dass die Raumtemperatur dem Thermometer entspricht. Läuft eine Kalibrierung, zählt der Wert dort mit.',
    ),
  );

  cal.body.append(
    h('p.clim-cal-head', null, calTitle, calLine),
    kv([['Auf der Sensorstation', calCurrent]]),
    chartHost,
    resultHost,
    reasonHost,
    runBox,
    idleBox,
    calOut.node,
  );

  const calButtons = [calAdd, calUndoRef, calStop, calCancel, calStart, calApply, calUndo];
  function paintBusy() {
    for (const b of calButtons) lock(b, busy);
    if (!busy && (calib?.refs?.length ?? 0) === 0) lock(calUndoRef, true);
  }

  /**
   * Aktion des Assistenten: sperrt alle Knöpfe, meldet das Ergebnis und lädt danach neu.
   * @param {HTMLButtonElement} btn
   * @param {() => Promise<{text: string, tone?: 'ok' | 'warn'} | void>} fn
   */
  async function act(btn, fn) {
    if (busy || isLocked(btn) || btn.disabled) return;
    busy = true;
    btn.setAttribute('aria-busy', 'true');
    paintBusy();
    try {
      const r = await fn();
      if (r && !dead) calOut.set(r.text, r.tone ?? 'ok');
    } catch (e) {
      if (!dead) calOut.set(message(e), 'crit');
    } finally {
      busy = false;
      btn.removeAttribute('aria-busy');
      if (!dead) {
        paintBusy();
        await load();
      }
    }
  }

  calForm.addEventListener('submit', e => {
    e.preventDefault();
    if (busy) return;
    // 3.x schickte ein leeres Feld als 0 °C: jetzt wie beim Schnellabgleich im Browser prüfen.
    const r = parseTemperature(calField.input.value);
    calField.invalid(r.ok ? null : r.error);
    if (!r.ok || r.value === null) {
      calOut.set(r.error, 'crit');
      calField.input.focus();
      return;
    }
    const value = r.value;
    void act(calAdd, async () => {
      await api.post('/api/calibration/reference', {value});
      calField.input.value = '';
      return {text: `${num(value, 1)} °C eingetragen`};
    });
  });
  calUndoRef.addEventListener('click', () =>
    act(calUndoRef, async () => {
      const r = await api.post('/api/calibration/reference/undo');
      return r?.removed ? {text: 'Letzten Wert gelöscht'} : {text: 'Kein Wert zum Löschen', tone: 'warn'};
    }),
  );
  calStop.addEventListener('click', () =>
    act(calStop, async () => {
      const r = await api.post('/api/calibration/stop');
      const ok = r?.session?.status === 'evaluated';
      ctx.session.log(
        ok ? 'Kalibrierung ausgewertet' : 'Kalibrierung beendet – nicht auswertbar',
        ok ? 'ok' : 'warn',
      );
      return ok ? {text: 'Ausgewertet'} : {text: 'Nicht auswertbar', tone: 'warn'};
    }),
  );
  calCancel.addEventListener('click', async () => {
    if (busy || isLocked(calCancel)) return;
    const ok = await confirmDialog({
      title: 'Kalibrierung abbrechen?',
      body: ['Die Messreihe bleibt gespeichert, wird aber nicht ausgewertet.'],
      confirmLabel: 'Abbrechen',
      cancelLabel: 'Weiter messen',
      tone: 'warn',
    });
    if (!ok || dead) return;
    await act(calCancel, async () => {
      await api.post('/api/calibration/cancel');
      ctx.session.log('Kalibrierung abgebrochen', 'warn');
      return {text: 'Abgebrochen'};
    });
  });
  calStart.addEventListener('click', () =>
    act(calStart, async () => {
      await api.post('/api/calibration/start', {});
      ctx.session.log('Kalibrierung gestartet', 'ok');
      return {text: 'Messung läuft – ersten Wert eintragen'};
    }),
  );
  calApply.addEventListener('click', async () => {
    const s = calib?.session;
    const fit = calib?.preview;
    if (busy || isLocked(calApply) || calApply.disabled || !s || !fit?.ok) return;
    const grade = fit.quality?.grade;
    const ok = await confirmDialog({
      title: 'Kalibrierung übernehmen?',
      body: [
        `Neu: ${paramsText(fit)}`,
        `Bisher: ${paramsText(calib.current)}`,
        grade === 'gut'
          ? 'Die Sensorstation speichert die Werte dauerhaft. Rückgängig ist jederzeit möglich.'
          : 'Die Sensorstation speichert die Werte dauerhaft, markiert als vorläufig (Qualität brauchbar). Rückgängig ist jederzeit möglich.',
      ],
      confirmLabel: 'Übernehmen',
    });
    if (!ok || dead) return;
    await act(calApply, async () => {
      await api.post('/api/calibration/apply', {id: s.id});
      ctx.session.log(`Kalibrierung übernommen: ${paramsText(fit)}`, 'ok');
      return {text: 'Übernommen und bestätigt'};
    });
  });
  calUndo.addEventListener('click', () =>
    act(calUndo, async () => {
      await api.post('/api/calibration/undo');
      ctx.session.log('Kalibrierung rückgängig gemacht', 'ok');
      return {text: 'Vorige Werte wiederhergestellt'};
    }),
  );

  // ---------- Laden ----------
  async function load() {
    if (dead) return;
    if (loading) {
      again = true;
      return;
    }
    loading = true;
    try {
      const r = await api.get('/api/climate', {signal: ac.signal});
      if (dead) return;
      calib = r?.calibration ?? null;
      renderCal();
    } catch (e) {
      if (dead || (e instanceof Error && e.name === 'AbortError')) return;
      calOut.set(message(e), 'crit');
    } finally {
      loading = false;
      if (again && !dead) {
        again = false;
        void load();
      }
    }
  }
  const timer = setInterval(() => {
    if (calib?.running && !busy && document.visibilityState === 'visible') void load();
  }, POLL_MS);

  // ---------- Zeichnen ----------
  function renderCal() {
    const prev = document.activeElement;
    const loaded = calib !== undefined;
    const a = calibActions(loaded ? calib : undefined, view.state);
    const s = calib?.session ?? null;
    const head = calibStatus(calib, ctx.now());
    text(calTitle, loaded ? head.title : 'Lädt …');
    text(calLine, loaded && head.line ? ` · ${head.line}` : '');
    text(calCurrent, loaded ? head.current : '—');

    const pts = calib?.points ?? [],
      refs = calib?.refs ?? [],
      fit = calib?.preview ?? null;
    const last = pts.length ? pts[pts.length - 1].at : 0;
    const chartKey = s
      ? `${s.id}|${pts.length}|${last}|${refs.map((/** @type {any} */ r) => `${r.at}:${r.value}`).join(',')}|${fit?.ok ? `${fit.end},${fit.tau},${fit.offset}` : ''}`
      : '';
    rebuild(chartHost, chartKey, () => {
      const c = s ? calibChart(pts, refs, fit, s.startedAt) : null;
      return c ? chartNode(c) : null;
    });
    const res = calibResult(fit, a.running);
    rebuild(resultHost, JSON.stringify(res), () => (res ? resultNode(res) : null));
    rebuild(reasonHost, loaded ? a.reason : '', () => (loaded && a.reason ? note(a.reason, 'info') : null));

    show(runBox, loaded && a.running);
    show(idleBox, loaded && !a.running && a.available);
    show(calApply, a.showApply);
    show(calUndo, a.showUndo);
    calStart.disabled = !a.canStart;
    calApply.disabled = a.locked;
    calUndo.disabled = a.locked;
    paintBusy();

    // Fokus lag auf einem Knopf, der jetzt verborgen oder gesperrt ist: zum nächsten sinnvollen Knopf.
    if (
      prev instanceof HTMLElement &&
      cal.node.contains(prev) &&
      (prev.closest('[hidden]') || prev.matches(':disabled'))
    ) {
      const next = [a.running ? calAdd : calStart, calApply, calUndo].find(
        b => !b.closest('[hidden]') && !b.disabled,
      );
      next?.focus({preventScroll: true});
    }
  }

  function render() {
    shownStale = ctx.stale;
    view = climatePage(ctx.st.snap, ctx.stale);
    now.meta(view.meta);
    for (const f of view.facts)
      facts[/** @type {keyof typeof facts} */ (f.k)].set({text: f.value, ok: f.value !== '—', note: f.note});
    rebuild(states, JSON.stringify(view.states), () =>
      view.states.map(s =>
        h('span.pill', {data: {tone: s.tone}}, h('i.dot'), h('span', null, `${s.label}: ${s.value}`)),
      ),
    );
    quick.meta(view.lock);
    refField.input.disabled = !view.ready;
    refSend.disabled = !view.ready;
    renderCal();
  }

  render();
  void load();
  const off = ctx.store.on(['state'], render);
  // Der Strom bricht ab, ohne dass noch ein „state“ kommt: den Wechsel über den Sekundentakt bemerken.
  const offTick = ctx.store.on(['tick'], () => {
    if (ctx.stale !== shownStale) render();
  });
  host.append(now.node, quick.node, cal.node, how);
  return {
    unmount() {
      dead = true;
      off();
      offTick();
      clearInterval(timer);
      ac.abort();
    },
  };
}

/**
 * Diagramm: SVG im 1000er-Raster ohne Seitenverhältnis (füllt die Breite), Striche bleiben über
 * vector-effect gleich dick; Achsenbeschriftung als HTML (bleibt lesbar), Lage über --y.
 * @param {NonNullable<ReturnType<typeof calibChart>>} c
 */
function chartNode(c) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${CHART_SIZE} ${CHART_SIZE}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'clim-svg');
  svg.setAttribute('aria-hidden', 'true');
  /** @param {string} cls @param {string} d */
  const path = (cls, d) => {
    if (!d) return;
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('class', cls);
    p.setAttribute('d', d);
    svg.append(p);
  };
  for (const t of c.ticks) path('clim-grid', `M0,${t.y}H${CHART_SIZE}`);
  path('clim-line clim-raw', c.raw);
  path('clim-line clim-corr', c.corrected);
  path('clim-line clim-model', c.model);
  // Thermometerpunkte: Strich der Länge 0 mit runden Enden – bleibt rund, obwohl das Raster gestreckt ist.
  for (const r of c.refs) path('clim-dot', `M${r.x},${r.y}h0`);
  const label = [
    `Verlauf über ${c.minutes} min`,
    'roh',
    'korrigiert',
    c.refs.length ? `${c.refs.length} Thermometerwerte` : null,
    c.model ? 'Modell' : null,
  ]
    .filter(Boolean)
    .join(', ');
  /** @param {string} kind @param {string} name */
  const lg = (kind, name) => h('span.clim-lg', {data: {s: kind}}, name);
  return h(
    'figure.clim-chart',
    null,
    h(
      'div.clim-plot',
      {attrs: {role: 'img', 'aria-label': label}},
      svg,
      c.ticks.map(t => h('span.clim-tick.num', {style: {'--y': `${t.pct}%`}}, t.label)),
    ),
    h('div.clim-axis.num', null, h('span', null, clockTime(c.start)), h('span', null, `${c.minutes} min`)),
    h(
      'figcaption.clim-legend',
      null,
      lg('raw', 'roh'),
      lg('corr', 'korrigiert'),
      c.refs.length ? lg('ref', 'Thermometer') : null,
      c.model ? lg('model', 'Modell') : null,
    ),
  );
}

/** @param {NonNullable<ReturnType<typeof calibResult>>} r */
function resultNode(r) {
  if (!r.ok)
    return note(
      [h('strong', null, r.title), h('span', null, ` – ${r.params}`)],
      r.tone === 'warn' ? 'warn' : 'info',
    );
  return h(
    'div.clim-result',
    {data: {tone: r.tone}},
    h('p.clim-grade', null, h('i.dot'), h('strong', null, r.title)),
    h('p.clim-params.num', null, r.params),
    r.items.length
      ? h(
          'ul.clim-quality',
          null,
          r.items.map(i => h('li', {data: {tone: i.tone}}, h('i.dot'), h('span', null, i.text))),
        )
      : null,
  );
}
