// @ts-check
// 3.1: Raumklima (korrigiert/roh, Eigenwärme, drei Zustände) und Kalibrierungsassistent im Bereich System.
import {num, climateView} from './core.js';
import {$, el, api, feedback, setText, confirmDialog} from './ui.js';

const SVG = 'http://www.w3.org/2000/svg';
/** Letzter Stand von /api/climate (Kalibrierung); das Klima selbst kommt mit jedem Telemetrie-Schnappschuss. */
let calib = null;
let loading = false;
let lastLoad = 0;

export function init(app) {
  $('#sClimateRef').addEventListener('submit', e => {
    e.preventDefault();
    quickReference(app);
  });
}

/** @param {any} app @param {string} reason */
export function render(app, reason) {
  renderClimate(app);
  // Kalibrierung: beim Öffnen und während einer Sitzung alle 30 s nachladen.
  const due = reason === 'route' || (calib?.running && Date.now() - lastLoad > 30_000);
  if (due) load(app);
}

async function load(app) {
  if (loading) return;
  loading = true;
  try {
    const r = await api.get('/api/climate');
    calib = r.calibration;
    lastLoad = Date.now();
    renderCalibration(app);
  } catch (e) {
    feedback($('#sCalibFeedback'), e.message, 'crit');
  } finally {
    loading = false;
  }
}

function fact(label, value, unit, note) {
  return el(
    'div',
    {class: 'climate-fact'},
    el('span', {class: 'climate-fact-label', text: label}),
    el('strong', {}, value, unit ? el('small', {text: ` ${unit}`}) : null),
    note ? el('span', {class: 'climate-fact-note', text: note}) : null,
  );
}

function renderClimate(app) {
  const v = climateView(app.state.snap?.climate ?? null);
  setText($('#sClimateFw'), v.firmware ? `Firmware ${v.firmware}` : 'Firmware vor 3.0');
  $('#sClimateFacts').replaceChildren(
    fact('Raum', v.room, '°C', v.corrected ? 'korrigiert' : 'ohne Korrektur'),
    fact('Sensor roh', v.raw, '°C'),
    fact('Eigenwärme', v.selfHeat, 'K'),
    fact('Luftfeuchte', v.humidity, '%'),
  );
  $('#sClimateStates').replaceChildren(
    ...v.states.map(s =>
      el(
        'span',
        {class: 'climate-state', data: {tone: s.tone}},
        el('span', {class: 'dot'}),
        `${s.label}: ${s.value}`,
      ),
    ),
  );
  const off = !v.firmware;
  $('#sClimateRefBtn').disabled = off;
  $('#sCalib').hidden = off;
  setText(
    $('#sClimateHint'),
    off
      ? 'Die Sensorstation hat noch keine Firmware 3.0: Die Raumtemperatur enthält die Abwärme der Box. Firmware aktualisieren, dann erscheinen hier Rohwert, Eigenwärme und der Kalibrierungsassistent.'
      : 'Die Sensorstation rechnet die Abwärme der Box heraus („Eigenwärme“). Mit einem Thermometer daneben lässt sich der Wert sofort abgleichen oder das Modell genau kalibrieren.',
  );
}

async function quickReference(app) {
  const input = $('#sClimateRefValue'),
    out = $('#sClimateFeedback');
  const value = Number(input.value);
  if (input.value.trim() === '' || !Number.isFinite(value) || value < -20 || value > 50) {
    input.setAttribute('aria-invalid', 'true');
    feedback(out, 'Temperatur −20…50 °C eingeben', 'crit');
    return;
  }
  input.setAttribute('aria-invalid', 'false');
  try {
    const r = await api.post('/api/climate/reference', {value});
    feedback(out, r.message, 'ok');
    app.logEvent?.(`Temperatur abgeglichen auf ${num(value, 1)} °C`, 'ok');
    if (calib?.running) load(app);
  } catch (e) {
    feedback(out, e.message, 'crit');
  }
}

function button(label, cls, onclick, disabled = false) {
  return el('button', {class: `btn ${cls}`, type: 'button', text: label, disabled, onclick});
}

/** @param {any} app @param {string} path @param {object} [body] @param {string} [ok] */
async function act(app, path, body = {}, ok = '') {
  const out = $('#sCalibFeedback');
  try {
    await api.post(path, body);
    if (ok) feedback(out, ok, 'ok');
  } catch (e) {
    feedback(out, e.message, 'crit');
  }
  await load(app);
}

function renderCalibration(app) {
  const s = calib?.session ?? null,
    running = Boolean(calib?.running),
    fit = calib?.preview ?? null;
  const status = $('#sCalibStatus');
  if (!s)
    status.replaceChildren(
      el('p', {
        class: 'note',
        text: 'Noch keine Kalibrierung. Aktuelle Werte: ' + paramsText(calib?.current),
      }),
    );
  else {
    const started = new Date(s.startedAt);
    const mins = Math.round(((s.endedAt ?? Date.now()) - s.startedAt) / 60_000);
    const STATUS = {
      running: 'läuft',
      evaluated: 'ausgewertet',
      failed: 'nicht auswertbar',
      applied: 'übernommen',
      reverted: 'rückgängig gemacht',
      cancelled: 'abgebrochen',
    };
    status.replaceChildren(
      el(
        'p',
        {class: 'calib-line'},
        el('strong', {text: `Sitzung ${STATUS[s.status] ?? s.status}`}),
        ` · seit ${started.toLocaleTimeString('de-DE', {hour: '2-digit', minute: '2-digit'})} · ${mins} min · ${calib.refs?.length ?? 0} Thermometerwerte`,
      ),
      el('p', {class: 'note', text: `Aktuell auf der Sensorstation: ${paramsText(calib.current)}`}),
    );
  }
  renderChart($('#sCalibChart'), calib?.points ?? [], calib?.refs ?? [], fit, s?.startedAt ?? 0);
  $('#sCalibChart').hidden = !s || (calib?.points?.length ?? 0) < 2;

  const result = $('#sCalibResult');
  if (!fit) result.replaceChildren();
  else if (!fit.ok) result.replaceChildren(el('p', {class: 'note', text: fit.error}));
  else {
    const grade = fit.quality?.grade ?? 'brauchbar';
    result.replaceChildren(
      el(
        'p',
        {
          class: 'calib-grade',
          data: {tone: grade === 'gut' ? 'ok' : grade === 'brauchbar' ? 'warn' : 'crit'},
        },
        el('span', {class: 'dot'}),
        `${running ? 'Vorschau' : 'Ergebnis'}: Qualität ${grade} · Endwert ${num(fit.end, 2)} K · Zeitkonstante ${fit.tau} min · Offset ${num(fit.offset, 2)} K${fit.offsetFitted ? '' : ' (nicht bestimmbar, 0)'}`,
      ),
      el(
        'ul',
        {class: 'calib-quality'},
        ...(fit.quality?.items ?? []).map(i =>
          el(
            'li',
            {data: {tone: i.level === 'gut' ? 'ok' : i.level === 'mittel' ? 'warn' : 'crit'}},
            el('span', {class: 'dot'}),
            i.text,
          ),
        ),
      ),
    );
  }

  const actions = [];
  if (running) {
    const refForm = el(
      'form',
      {class: 'climate-row', novalidate: true},
      el(
        'label',
        {class: 'field-input'},
        el('span', {text: 'Thermometer'}),
        el(
          'span',
          {class: 'input-unit'},
          el('input', {
            class: 'input',
            type: 'number',
            step: '0.1',
            min: '-20',
            max: '50',
            inputMode: 'decimal',
            id: 'sCalibRefValue',
          }),
          el('span', {text: '°C'}),
        ),
      ),
      el('button', {class: 'btn btn-primary', type: 'submit', text: 'Wert eintragen'}),
    );
    refForm.addEventListener('submit', e => {
      e.preventDefault();
      const value = Number(/** @type {HTMLInputElement} */ ($('#sCalibRefValue')).value);
      act(app, '/api/calibration/reference', {value}, `${num(value, 1)} °C eingetragen`);
    });
    actions.push(
      refForm,
      button('Letzten Wert löschen', 'btn-quiet', () => act(app, '/api/calibration/reference/undo')),
      button('Auswerten und beenden', 'btn-secondary', () =>
        act(app, '/api/calibration/stop', {}, 'Ausgewertet.'),
      ),
      button('Abbrechen', 'btn-danger-text', async () => {
        if (
          await confirmDialog({
            title: 'Kalibrierung abbrechen?',
            body: ['Die Messreihe bleibt gespeichert, wird aber nicht ausgewertet.'],
            confirmLabel: 'Abbrechen',
            cancelLabel: 'Weiter messen',
            tone: 'warn',
          })
        )
          act(app, '/api/calibration/cancel');
      }),
    );
  } else {
    actions.push(
      button('Kalibrierung starten (Box gerade eingeschaltet)', 'btn-primary', () =>
        act(app, '/api/calibration/start', {}, 'Messung läuft – jetzt den ersten Thermometerwert eintragen.'),
      ),
    );
    if (s?.status === 'evaluated' && fit?.ok && fit.quality?.grade !== 'unzureichend')
      actions.push(
        button('Übernehmen', 'btn-strong', async () => {
          const ok = await confirmDialog({
            title: 'Kalibrierung übernehmen?',
            body: [
              `Neu: ${paramsText(fit)}`,
              `Bisher: ${paramsText(calib.current)}`,
              'Die Sensorstation speichert die Werte dauerhaft. Rückgängig ist jederzeit möglich.',
            ],
            confirmLabel: 'Übernehmen',
          });
          if (ok)
            act(app, '/api/calibration/apply', {id: s.id}, 'Übernommen und von der Sensorstation bestätigt.');
        }),
      );
    if (calib?.canUndo)
      actions.push(
        button('Letzte Übernahme rückgängig', 'btn-quiet', () =>
          act(app, '/api/calibration/undo', {}, 'Vorige Werte wiederhergestellt.'),
        ),
      );
  }
  $('#sCalibActions').replaceChildren(...actions);
}

/** @param {{end?: number | null, tau?: number | null, offset?: number | null} | null | undefined} p */
function paramsText(p) {
  if (!p || typeof p.end !== 'number') return 'unbekannt';
  return `Endwert ${num(p.end, 2)} K · Zeitkonstante ${p.tau ?? '—'} min · Offset ${num(p.offset ?? 0, 2)} K`;
}

/**
 * Kleines Liniendiagramm: roh, korrigiert, Thermometer (Punkte), Modell aus der Vorschau.
 * @param {HTMLElement} host
 * @param {{at: number, raw: number | null, corrected: number | null}[]} points
 * @param {{at: number, value: number}[]} refs
 * @param {any} fit
 * @param {number} startAt
 */
function renderChart(host, points, refs, fit, startAt) {
  const W = 640,
    H = 200,
    P = {l: 36, r: 8, t: 8, b: 20};
  if (points.length < 2) return host.replaceChildren();
  const t0 = points[0].at,
    t1 = points.at(-1)?.at ?? t0 + 1;
  const ys = [...points.flatMap(p => [p.raw, p.corrected]), ...refs.map(r => r.value)].filter(
    v => typeof v === 'number',
  );
  let lo = ys.reduce((a, b) => Math.min(a, b), Infinity),
    hi = ys.reduce((a, b) => Math.max(a, b), -Infinity);
  if (hi - lo < 1) {
    lo -= 0.5;
    hi += 0.5;
  }
  const x = t => P.l + ((t - t0) / Math.max(1, t1 - t0)) * (W - P.l - P.r);
  const y = v => P.t + (1 - (v - lo) / (hi - lo)) * (H - P.t - P.b);
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'calib-svg');
  const add = (tag, attrs) => {
    const n = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    svg.append(n);
    return n;
  };
  for (let i = 0; i <= 4; i++) {
    const v = lo + ((hi - lo) * i) / 4;
    add('line', {x1: P.l, x2: W - P.r, y1: y(v), y2: y(v), class: 'calib-grid'});
    add('text', {x: 2, y: y(v) + 4, class: 'calib-axis'}).textContent = num(v, 1);
  }
  const path = key => {
    let d = '';
    for (const p of points)
      if (typeof p[key] === 'number') d += `${d ? 'L' : 'M'}${x(p.at).toFixed(1)},${y(p[key]).toFixed(1)}`;
    return d;
  };
  add('path', {d: path('raw'), class: 'calib-raw'});
  add('path', {d: path('corrected'), class: 'calib-corr'});
  // Modell: Thermometer-Mittel + Δ(t) + Offset – zeigt, wie der Fit den Rohwert erklärt.
  if (fit?.ok && refs.length) {
    const room = refs.reduce((s, r) => s + r.value, 0) / refs.length;
    let d = '';
    for (const p of points) {
      const m = (p.at - startAt) / 60_000;
      const v = room + fit.end * (1 - Math.exp(-m / fit.tau)) + fit.offset;
      d += `${d ? 'L' : 'M'}${x(p.at).toFixed(1)},${y(v).toFixed(1)}`;
    }
    add('path', {d, class: 'calib-model'});
  }
  for (const r of refs) add('circle', {cx: x(r.at), cy: y(r.value), r: 4, class: 'calib-ref'});
  const mins = Math.round((t1 - t0) / 60_000);
  add('text', {x: W - P.r, y: H - 4, class: 'calib-axis', 'text-anchor': 'end'}).textContent = `${mins} min`;
  host.replaceChildren(
    svg,
    el(
      'p',
      {class: 'calib-legend'},
      el('span', {class: 'calib-lg calib-lg-raw', text: 'roh'}),
      el('span', {class: 'calib-lg calib-lg-corr', text: 'korrigiert'}),
      el('span', {class: 'calib-lg calib-lg-ref', text: 'Thermometer'}),
      fit?.ok ? el('span', {class: 'calib-lg calib-lg-model', text: 'Modell'}) : null,
    ),
  );
}
