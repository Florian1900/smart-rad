// @ts-check
// Training library and ride detail: synced charts, zone timeline, replay, interval comparison.
import {
  HR_ZONES,
  hrZoneRanges,
  num,
  duration,
  minutesLabel,
  hoursLabel,
  dayLabel,
  clockTime,
  ZONES,
  zoneOf,
  zoneRanges,
  volumeBuckets,
  zoneTotals,
  bestOf,
  bestEfforts,
  lapRows,
  rideDuration,
  zoneSegments,
  fanSegments,
  fanStage,
  levelName,
  METRIC_STATUS,
  extent,
} from './core.js';
import {fanEvalView} from './core.js';
import {ChartGroup, TimeChart, LaneChart, renderBars, tok, nearest} from './charts.js';
import {$, $$, el, api, feedback, confirmDialog, prefs, setText, icon} from './ui.js';
import {zoneStrip, renderBests} from './overview.js';

let period = 30,
  query = '',
  volumeMetric = 'hours';
let detail = null,
  detailReq = null;

export function init(app) {
  period = [7, 30, 90, 365].includes(prefs.get('srad.period', 30)) ? prefs.get('srad.period', 30) : 30;
  for (const b of $$('[data-period] button')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.days) === period));
    b.addEventListener('click', () => {
      period = Number(b.dataset.days);
      prefs.set('srad.period', period);
      for (const x of $$('[data-period] button')) x.setAttribute('aria-pressed', String(x === b));
      renderLibrary(app);
    });
  }
  for (const b of $$('[data-volume-metric] button'))
    b.addEventListener('click', () => {
      volumeMetric = b.dataset.metricKey;
      for (const x of $$('[data-volume-metric] button')) x.setAttribute('aria-pressed', String(x === b));
      renderLibrary(app);
    });
  $('#libSearch').addEventListener('input', e => {
    query = e.target.value.trim().toLowerCase();
    renderLibrary(app);
  });
  $('#dNotes').addEventListener('input', () =>
    setText($('#dNotesCount'), `${$('#dNotes').value.length} / 2000`),
  );
  $('#dSaveNotes').addEventListener('click', () => saveNotes(app));
  $('#dDelete').addEventListener('click', () => deleteRide(app));
  $('#dZoomReset').addEventListener('click', () => detail?.group.resetZoom());
  $('#dScrub').addEventListener('input', e => {
    const g = detail?.group;
    if (!g?.domain) return;
    const [a, b] = g.domain;
    g.setCursor(a + ((b - a) * Number(e.target.value)) / 1000);
  });
}
export function show(app, param) {
  const id = Number(param);
  const isDetail = Number.isInteger(id) && id > 0;
  $('[data-sub="library"]').hidden = isDetail;
  $('[data-sub="detail"]').hidden = !isDetail;
  if (isDetail) loadDetail(app, id);
  else {
    app.refreshOverview();
    renderLibrary(app);
  }
}
export function render(app, reason) {
  if (!$('[data-sub="library"]').hidden && ['overview', 'workouts', 'route'].includes(reason))
    renderLibrary(app);
}

// ---------------- Library ----------------
const kpi = (label, value, unit = '', note = '') =>
  el(
    'div',
    {},
    el('dt', {text: label}),
    el('dd', {}, value, unit ? el('small', {text: unit}) : null),
    note ? el('dd', {class: 'kpi-note', text: note}) : null,
  );
function filtered(app) {
  const items = app.state.overview?.items ?? [],
    from = app.now() - period * 86400000;
  return items.filter(w => w.started_at >= from && (!query || w.title.toLowerCase().includes(query)));
}
function renderLibrary(app) {
  if (!app.state.overview) {
    $('#libRows').replaceChildren(
      el(
        'tr',
        {},
        el('td', {
          attrs: {colspan: 9},
          class: 'empty',
          text: 'Lade Einheiten … (erste Auswertung kann einige Sekunden dauern)',
        }),
      ),
    );
    return;
  }
  const list = filtered(app),
    now = app.now();
  const sum = f => list.reduce((a, w) => a + (f(w) || 0), 0);
  const powerSec = sum(w => w.analysis?.validPowerSeconds);
  const avgP = powerSec
    ? sum(w => (w.analysis?.avgPower ?? 0) * (w.analysis?.validPowerSeconds ?? 0)) / powerSec
    : null;
  const withTss = list.filter(w => Number.isFinite(w.analysis?.tss));
  $('#libKpis').replaceChildren(
    kpi('Einheiten', String(list.length)),
    kpi('Trainingszeit', hoursLabel(sum(w => rideDuration(w, now)))),
    kpi('Arbeit', num(sum(w => w.analysis?.workKj)), 'kJ'),
    kpi('Ø Leistung', num(avgP), 'W', 'zeitgewichtet'),
    kpi(
      'TSS',
      withTss.length ? num(sum(w => w.analysis?.tss)) : '—',
      '',
      list.length && withTss.length < list.length ? `aus ${withTss.length} von ${list.length} Einheiten` : '',
    ),
  );
  const unit = period > 90 ? 'month' : 'week',
    count = period > 90 ? 12 : Math.min(13, Math.ceil(period / 7) + (period >= 30 ? 1 : 0));
  const buckets = volumeBuckets(list, {unit, count, now});
  const metric = {
    hours: {value: b => b.durationMs / 3600000, format: v => `${num(v, 1)} h`},
    kj: {value: b => b.kj, format: v => `${num(v)} kJ`},
    tss: {value: b => b.tss, format: v => `${num(v)} TSS`},
  }[volumeMetric];
  renderBars($('#libBars'), buckets, {
    ...metric,
    label: b => b.label,
    title: b =>
      `${unit === 'week' ? 'Woche ab' : 'Monat'} ${new Date(b.start).toLocaleDateString('de-DE', unit === 'week' ? {day: 'numeric', month: 'short'} : {month: 'long', year: 'numeric'})} · ${b.count} Einheiten`,
  });
  const missing = buckets.reduce((a, b) => a + b.tssMissing, 0);
  setText(
    $('#libBarsHint'),
    volumeMetric === 'tss' && missing
      ? `${missing} Einheiten ohne TSS (Altaufzeichnung, zu wenig Daten oder ohne FTP-Snapshot) sind nicht enthalten.`
      : `${unit === 'week' ? 'Kalenderwochen' : 'Kalendermonate'} · ${period === 365 ? 'letzte 12 Monate' : `letzte ${period} Tage`}`,
  );
  renderZoneDist($('#libZones'), zoneTotals(list), null);
  renderBests($('#libBests'), bestOf(list), {empty: 'keine Daten'});
  setText($('#libCount'), `${list.length} im Zeitraum`);
  const rows = list.map(w => {
    const a = w.analysis ?? {},
      st = w.stats ?? {},
      active = w.ended_at === null;
    const link = el('a', {href: `#/training/${w.id}`, text: w.title});
    const tr = el(
      'tr',
      {
        onclick: e => {
          if (!e.target.closest('a')) app.navigate(`#/training/${w.id}`);
        },
      },
      el('td', {text: dayLabel(w.started_at, now)}),
      el(
        'td',
        {},
        link,
        active
          ? el('span', {class: 'cell-sub', text: 'läuft gerade'})
          : w.hasNotes
            ? el('span', {class: 'cell-sub', text: 'mit Notiz'})
            : null,
      ),
      el('td', {class: 'r', text: duration(rideDuration(w, now), {hours: true})}),
      el('td', {class: 'r', text: `${num(a.avgPower ?? st.avgPower)} W`}),
      el('td', {
        class: 'r hide-sm',
        text: Number.isFinite(a.normalizedPower) ? `${num(a.normalizedPower)} W` : '—',
      }),
      el('td', {
        class: 'r hide-sm',
        text: Number.isFinite(a.avgHeartRate ?? st.avgHeartRate)
          ? `${num(a.avgHeartRate ?? st.avgHeartRate)} bpm`
          : '—',
      }),
      el('td', {class: 'r hide-sm', text: Number.isFinite(a.workKj) ? `${num(a.workKj)} kJ` : '—'}),
      el('td', {class: 'r hide-sm', text: num(a.tss)}),
      el('td', {}, zoneStrip(a.zoneSeconds)),
    );
    return tr;
  });
  $('#libRows').replaceChildren(
    ...(rows.length
      ? rows
      : [
          el(
            'tr',
            {},
            el('td', {
              attrs: {colspan: 9},
              class: 'empty',
              text: query ? 'Keine Einheit passt zur Suche.' : 'Keine Einheiten in diesem Zeitraum.',
            }),
          ),
        ]),
  );
}
function renderZoneDist(root, seconds, ftp) {
  const total = seconds.reduce((a, b) => a + (b || 0), 0),
    ranges = ftp ? zoneRanges(ftp) : null;
  if (!total) {
    root.replaceChildren(
      el('p', {
        class: 'empty',
        text: 'Keine Zonendaten. Zonen benötigen gültige Leistung und einen FTP-Snapshot.',
      }),
    );
    return;
  }
  const max = Math.max(0, ...seconds);
  root.replaceChildren(
    el(
      'div',
      {class: 'zone-dist'},
      ...ZONES.map((z, i) =>
        el(
          'div',
          {class: 'zone-row'},
          el(
            'span',
            {
              class: 'zone-tag',
              data: {z: z.n},
              attrs: {
                title: ranges
                  ? `${ranges[i].min}${ranges[i].max !== null ? `–${ranges[i].max}` : '+'} W`
                  : '',
              },
            },
            `Z${z.n} ${z.name}`,
          ),
          el(
            'span',
            {class: 'zone-meter', attrs: {'aria-hidden': 'true'}},
            el('span', {data: {z: z.n}, style: {'--w': max ? ((seconds[i] / max) * 100).toFixed(2) : 0}}),
          ),
          el('span', {class: 'zone-time', text: minutesLabel(seconds[i])}),
          el('span', {class: 'zone-pct', text: `${Math.round((seconds[i] / total) * 100)} %`}),
        ),
      ),
    ),
  );
}

// HR zone colors reuse the power heat scale: Z4 orange, Z5 red.
const HR_COLOR = [1, 2, 3, 5, 6];
function renderHrZoneDist(root, seconds, hrMax) {
  const total = (seconds ?? []).reduce((a, b) => a + (b || 0), 0);
  if (!hrMax) {
    root.replaceChildren(
      el('p', {
        class: 'empty',
        text: 'Maximale Herzfrequenz unter System → Athletenprofil eintragen, dann erscheinen die Herzfrequenzzonen.',
      }),
    );
    return;
  }
  if (!total) {
    root.replaceChildren(el('p', {class: 'empty', text: 'Keine gültigen Pulswerte in dieser Einheit.'}));
    return;
  }
  const ranges = hrZoneRanges(hrMax);
  let max = 0;
  for (const v of seconds) max = Math.max(max, v || 0);
  root.replaceChildren(
    el(
      'div',
      {class: 'zone-dist'},
      ...HR_ZONES.map((z, i) =>
        el(
          'div',
          {class: 'zone-row'},
          el(
            'span',
            {
              class: 'zone-tag',
              data: {z: HR_COLOR[i]},
              attrs: {title: `${ranges[i].min}${ranges[i].max !== null ? `–${ranges[i].max}` : '+'} bpm`},
            },
            `Z${z.n} ${z.name}`,
          ),
          el(
            'span',
            {class: 'zone-meter', attrs: {'aria-hidden': 'true'}},
            el('span', {
              data: {z: HR_COLOR[i]},
              style: {'--w': max ? ((seconds[i] / max) * 100).toFixed(2) : 0},
            }),
          ),
          el('span', {class: 'zone-time', text: minutesLabel(seconds[i])}),
          el('span', {class: 'zone-pct', text: `${Math.round((seconds[i] / total) * 100)} %`}),
        ),
      ),
    ),
  );
}

// ---------------- Detail ----------------
async function loadDetail(app, id) {
  detailReq?.abort();
  const ctrl = new AbortController();
  detailReq = ctrl;
  setText($('#dTitle'), 'Lade Einheit …');
  setText($('#dSub'), '');
  $('#dKpis').replaceChildren();
  $('#dCharts').replaceChildren();
  detail?.group.destroy();
  detail = null;
  feedback($('#dNotesFeedback'), '');
  try {
    const data = await api.get(`/api/workouts/${id}`, {signal: ctrl.signal});
    if (detailReq !== ctrl) return;
    renderDetail(app, data);
  } catch (e) {
    if (e?.name === 'AbortError') return;
    setText(
      $('#dTitle'),
      e.status === 404 ? 'Einheit nicht gefunden' : 'Einheit konnte nicht geladen werden',
    );
    setText($('#dSub'), e.message);
  }
}
function renderDetail(app, {workout: w, points, analysis}) {
  /** @type {string[] | null} Stufenbeschriftungen der aktuellen Konfiguration */
  const labels = app.state.snap?.control?.levels ?? null;
  const a = analysis?.stats ?? {},
    dense = w.sample_interval_ms === 1000,
    gapMs = dense ? 3000 : 12000;
  const end = w.ended_at ?? points.at(-1)?.at ?? w.started_at,
    active = w.ended_at === null;
  setText($('#dTitle'), w.title);
  setText(
    $('#dSub'),
    [
      dayLabel(w.started_at),
      `${clockTime(w.started_at)}–${active ? 'läuft' : clockTime(end)}`,
      w.stop_reason && w.stop_reason !== 'Manuell beendet' ? w.stop_reason : null,
      dense ? '1-Hz-Aufzeichnung' : 'Altaufzeichnung (~5 s Messabstand)',
    ]
      .filter(Boolean)
      .join(' · '),
  );
  $('#dCsv').href = `/api/workouts/${w.id}/export.csv`;
  $('#dTcx').href = `/api/workouts/${w.id}/export.tcx`;
  const del = $('#dDelete');
  del.disabled = active;
  del.title = active ? 'Laufende Einheit zuerst beenden' : '';
  const issues = $('#dIssues');
  issues.hidden = !active;
  if (active)
    issues.replaceChildren(
      el(
        'div',
        {class: 'issue', data: {level: 'info'}},
        icon('alert'),
        el('span', {
          text: `Diese Einheit wird noch aufgezeichnet. Stand ${clockTime(Date.now(), {seconds: true})} – zum Aktualisieren erneut öffnen.`,
        }),
      ),
    );
  const val = (v, d = 0) => (Number.isFinite(v) ? num(v, d) : '—');
  $('#dKpis').replaceChildren(
    kpi('Dauer', duration(end - w.started_at, {hours: true})),
    kpi('Ø Leistung', val(a.avgPower), 'W'),
    kpi(
      'NP',
      val(a.normalizedPower),
      'W',
      a.normalizedPower !== null && !a.normalizedPowerReliable ? 'eingeschränkt' : '',
    ),
    kpi('IF', val(a.intensityFactor, 2)),
    kpi('TSS', val(a.tss), '', Number.isFinite(a.tss) && a.coveragePercent < 100 ? 'Teilabschätzung' : ''),
    kpi('Arbeit', val(a.workKj), 'kJ'),
    kpi(
      'Ø Puls',
      val(a.avgHeartRate),
      'bpm',
      Number.isFinite(w.stats?.maxHeartRate) ? `max ${num(w.stats.maxHeartRate)}` : '',
    ),
    kpi('Ø Kadenz', val(a.avgCadence), 'rpm'),
    kpi('Distanz', val(a.distanceKm, 1), 'km', 'virtuell, aus Trainer-Speed'),
    kpi('Ø W/kg', val(a.avgWkg, 2), '', a.weightKg ? `bei ${num(a.weightKg, 1)} kg` : ''),
    kpi('Datenabdeckung', val(a.coveragePercent), '%', `${minutesLabel(a.validPowerSeconds)} Leistung`),
  );
  const status = METRIC_STATUS[a.trainingMetricsStatus];
  setText(
    $('#dMetricNote'),
    [
      status && a.trainingMetricsStatus !== 'available' ? `NP/IF/TSS: ${status}.` : null,
      !a.ftp ? 'Kein FTP-Snapshot gespeichert: Zonen, IF und TSS bleiben leer.' : null,
      Number.isFinite(a.maxPower) ? `Höchster Messpunkt ${num(a.maxPower)} W.` : null,
    ]
      .filter(Boolean)
      .join(' '),
  );
  setText($('#dFtp'), a.ftp ? `FTP-Snapshot ${a.ftp} W` : 'ohne FTP-Snapshot');

  // Charts
  const host = $('#dCharts');
  host.replaceChildren();
  const group = new ChartGroup({
    minSpanMs: dense ? 20000 : 60000,
    onCursor: t => replay(t),
    onZoom: v => zoomInfo(v),
  });
  const block = (label, unit, keyClass) => {
    const readout = el('span', {class: 'chart-readout'});
    const b = el(
      'div',
      {class: 'chart-block'},
      el(
        'div',
        {class: 'chart-head'},
        keyClass ? el('i', {class: `key ${keyClass}`, attrs: {'aria-hidden': 'true'}}) : null,
        el('span', {class: 'chart-title', text: label}),
        unit ? el('span', {class: 'chart-unit', text: unit}) : null,
        readout,
      ),
      el('div', {class: 'chart-host'}),
    );
    host.append(b);
    return {host: b.lastChild, readout};
  };
  const laps = analysis?.laps ?? [];
  const opts = {xMode: /** @type {const} */ ('elapsed'), origin: w.started_at, gapMs};
  let x = block('Leistung', 'W', 'key-power');
  const power = group.add(
    new TimeChart(x.host, {
      ...opts,
      key: 'power',
      label: 'Leistung',
      unit: 'W',
      color: '--ch-power',
      height: 200,
      minRange: 100,
      floor: 0,
      readout: x.readout,
    }),
  );
  power.setFtp(a.ftp);
  power.setData(points, {laps});
  x = block('Leistungszonen', '');
  const zoneLane = group.add(
    new LaneChart(x.host, {
      ...opts,
      height: 22,
      label: 'Leistungszonen über die Zeit',
      readout: x.readout,
      colorFor: z => tok(`--z${z}`),
      labelFor: z => `Z${z} ${ZONES[z - 1].name}`,
    }),
  );
  zoneLane.setData(zoneSegments(points, a.ftp, gapMs));
  if (!a.ftp) x.readout.textContent = 'ohne FTP-Snapshot nicht verfügbar';
  x = block('Puls', 'bpm', 'key-hr');
  const hr = group.add(
    new TimeChart(x.host, {
      ...opts,
      key: 'heartRate',
      label: 'Puls',
      unit: 'bpm',
      color: '--ch-hr',
      height: 130,
      minRange: 30,
      readout: x.readout,
    }),
  );
  hr.setData(points, {laps});
  x = block('Kadenz', 'rpm', 'key-cad');
  const cad = group.add(
    new TimeChart(x.host, {
      ...opts,
      key: 'cadence',
      label: 'Kadenz',
      unit: 'rpm',
      color: '--ch-cad',
      height: 110,
      minRange: 40,
      floor: 0,
      readout: x.readout,
    }),
  );
  cad.setData(points, {laps});
  x = block('Raumtemperatur', '°C', 'key-temp');
  const temp = group.add(
    new TimeChart(x.host, {
      ...opts,
      key: 'temperature',
      label: 'Raumtemperatur',
      unit: '°C',
      color: '--ch-temp',
      height: 100,
      minRange: 2,
      decimals: 1,
      readout: x.readout,
    }),
  );
  temp.setData(points, {});
  x = block('Lüfter gesendet / simuliert', '');
  const fanLane = group.add(
    new LaneChart(x.host, {
      ...opts,
      height: 22,
      label: 'Lüfterstufen, gesendet oder simuliert, nicht bestätigt',
      readout: x.readout,
      colorFor: s => tok(`--fan${Math.min(s, 6)}`),
      labelFor: s => `${levelName(s, labels)} (unbestätigt)`,
    }),
  );
  fanLane.setData(fanSegments(points, gapMs, labels));
  group.setFull(w.started_at, Math.max(end, w.started_at + 1000));
  detail = {w, points, analysis, group, gapMs, labels, lines: [power, hr, cad, temp]};
  zoomInfo(null);
  replay(null);

  // Laps / interval comparison
  const rows = lapRows(laps),
    maxLap = Math.max(0, ...rows.map(r => r.metrics?.avgPower ?? 0));
  setText(
    $('#dLapsMeta'),
    rows.length > 1 ? `${rows.length} Runden · Zeile wählen zeigt die Runde im Verlauf` : '',
  );
  $('#dLaps').replaceChildren(
    ...(rows.length > 1
      ? rows.map(r => {
          const m = r.metrics ?? {},
            sel = () => group.zoom(r.started_at, r.ended_at ?? end);
          const tr = el(
            'tr',
            {
              attrs: {tabindex: 0},
              onclick: sel,
              onkeydown: e => {
                if (e.key === 'Enter') {
                  sel();
                  e.preventDefault();
                }
              },
            },
            el('th', {attrs: {scope: 'row'}, text: r.label}),
            el('td', {class: 'r', text: duration(r.durationMs)}),
            el('td', {class: 'r', text: Number.isFinite(m.avgPower) ? `${num(m.avgPower)} W` : '—'}),
            el(
              'td',
              {},
              el(
                'span',
                {class: 'lap-bar', attrs: {'aria-hidden': 'true'}},
                el('span', {style: {'--w': maxLap ? (((m.avgPower ?? 0) / maxLap) * 100).toFixed(1) : 0}}),
              ),
            ),
            el('td', {
              class: 'r',
              text: r.delta === null ? '—' : `${r.delta >= 0 ? '+' : '−'}${num(Math.abs(r.delta))} W`,
            }),
            el('td', {
              class: 'r',
              text: Number.isFinite(m.normalizedPower)
                ? `${num(m.normalizedPower)} W${m.normalizedPowerReliable ? '' : ' *'}`
                : '—',
            }),
            el('td', {class: 'r', text: Number.isFinite(m.avgPctFtp) ? `${num(m.avgPctFtp)} %` : '—'}),
            el('td', {
              class: 'r',
              text: Number.isFinite(m.avgHeartRate) ? `${num(m.avgHeartRate)} bpm` : '—',
            }),
            el('td', {class: 'r', text: Number.isFinite(m.avgCadence) ? `${num(m.avgCadence)} rpm` : '—'}),
            el('td', {class: 'r', text: Number.isFinite(m.workKj) ? `${num(m.workKj)} kJ` : '—'}),
          );
          return tr;
        })
      : [
          el(
            'tr',
            {},
            el('td', {
              attrs: {colspan: 10},
              class: 'empty',
              text: 'Keine Rundenmarkierungen: die gesamte Einheit ist Runde 1.',
            }),
          ),
        ]),
  );
  if (rows.some(r => Number.isFinite(r.metrics?.normalizedPower) && !r.metrics.normalizedPowerReliable))
    $('#dLaps').append(
      el(
        'tr',
        {},
        el('td', {
          attrs: {colspan: 10},
          class: 'muted',
          text: '* NP unter 10 Minuten oder mit Lücken: nur eingeschränkt aussagekräftig.',
        }),
      ),
    );

  renderZoneDist($('#dZones'), a.zoneSeconds ?? [], a.ftp);
  renderHrZoneDist($('#dHrZones'), a.hrZoneSeconds, a.hrMax);
  setText($('#dHrMax'), a.hrMax ? `HFmax ${a.hrMax} bpm` : '');
  const efforts = bestEfforts(points, {dense});
  renderBests($('#dBests'), efforts, {
    empty: 'zu wenig lückenlose Daten',
    onPick: b => {
      power.highlights = [{from: b.startAt, to: b.endAt}];
      const pad = Math.max(b.seconds * 1000 * 0.5, 15000);
      group.zoom(b.startAt - pad, b.endAt + pad);
    },
  });
  renderCooling(points, gapMs, labels);
  loadFanEval(w.id);
  $('#dNotes').value = w.notes ?? '';
  setText($('#dNotesCount'), `${(w.notes ?? '').length} / 2000`);
}
function zoomInfo(view) {
  const g = detail?.group;
  if (!g) return;
  $('#dZoomReset').hidden = !view;
  const [a, b] = g.domain;
  setText(
    $('#dRange'),
    view ? `${duration(a - detail.w.started_at)} – ${duration(b - detail.w.started_at)}` : '',
  );
  if (!view) for (const c of detail.lines) c.highlights = [];
}
function replay(t) {
  if (!detail) return;
  const g = detail.group,
    [a, b] = g.domain ?? [0, 1],
    has = Number.isFinite(t);
  if (has) $('#dScrub').value = String(Math.round(((t - a) / Math.max(1, b - a)) * 1000));
  const p = has ? nearest(detail.points, t) : null,
    near = p && Math.abs(p.at - t) <= detail.gapMs;
  const v = (k, d = 0, unit = '') =>
    near && Number.isFinite(p[k]) ? [num(p[k], d), el('small', {text: unit})] : ['—'];
  const z = near ? zoneOf(p.power, detail.analysis?.stats?.ftp) : null,
    fan = near ? fanStage(p.fanLevel, detail.labels) : null;
  const items = [
    ['Zeit', has ? [duration(t - detail.w.started_at, {hours: true})] : ['—'], null],
    ['Uhrzeit', has ? [clockTime(t, {seconds: true})] : ['—'], null],
    ['Leistung', v('power', 0, 'W'), 'key-power'],
    ['Zone', z ? [`Z${z}`] : ['—'], null],
    ['Puls', v('heartRate', 0, 'bpm'), 'key-hr'],
    ['Kadenz', v('cadence', 0, 'rpm'), 'key-cad'],
    ['Raum', v('temperature', 1, '°C'), 'key-temp'],
    [
      'Lüfter gesendet',
      fan ? [levelName(fan, detail.labels)] : near && p.fanLevel ? [p.fanLevel] : ['—'],
      null,
    ],
  ];
  $('#dReplayValues').replaceChildren(
    ...items.map(([label, val, key]) =>
      el(
        'div',
        {},
        el('dt', {}, key ? el('i', {class: `key ${key}`, attrs: {'aria-hidden': 'true'}}) : null, label),
        el('dd', {}, ...val),
      ),
    ),
  );
}
/**
 * @param {any[]} points
 * @param {number} gapMs
 * @param {string[] | null} labels
 */
/** 3.2: Lüfter-Auswertung – aufgezeichnet gegen die Wiedergabe jedes Algorithmus (ohne Funk). */
async function loadFanEval(id) {
  $('#dFanTable').replaceChildren();
  setText($('#dFanNote'), 'Lade Auswertung …');
  try {
    const r = await api.get(`/api/workouts/${id}/fan`);
    if (detail?.w.id !== id) return;
    const v = fanEvalView(r);
    setText($('#dFanMeta'), v.meta);
    $('#dFanTable').replaceChildren(
      el(
        'thead',
        {},
        el(
          'tr',
          {},
          el('th', {attrs: {scope: 'col'}, text: ''}),
          ...v.columns.map(c => el('th', {attrs: {scope: 'col'}, class: 'r', text: c})),
        ),
      ),
      el(
        'tbody',
        {},
        ...v.rows.map(([label, ...cells]) =>
          el(
            'tr',
            {},
            el('th', {attrs: {scope: 'row'}, text: label}),
            ...cells.map(c => el('td', {class: 'r', text: c})),
          ),
        ),
      ),
    );
    setText($('#dFanNote'), v.note);
    setText($('#dFanEventsSummary'), `Ereignisse (${r.events.length})`);
    $('#dFanEvents').replaceChildren(
      ...r.events.map(e =>
        el('li', {}, el('time', {text: new Date(e.at).toLocaleTimeString('de-DE')}), ` ${e.detail}`),
      ),
    );
  } catch (e) {
    setText($('#dFanNote'), `Auswertung nicht verfügbar: ${e.message}`);
  }
}
function renderCooling(points, gapMs, labels) {
  const temps = points.map(p => p.temperature).filter(Number.isFinite),
    hums = points.map(p => p.humidity).filter(Number.isFinite);
  const ext = extent(temps),
    first = temps[0],
    last = temps.at(-1);
  const segs = fanSegments(points, gapMs, labels),
    perStage = new Map();
  for (const s of segs) {
    const x = perStage.get(s.value) ?? {ms: 0, from: []};
    x.ms += s.to - s.from;
    x.from.push(s);
    perStage.set(s.value, x);
  }
  const avgIn = (stage, key) => {
    let sum = 0,
      n = 0;
    for (const p of points) {
      if (fanStage(p.fanLevel, labels) === stage && Number.isFinite(p[key])) {
        sum += p[key];
        n++;
      }
    }
    return n ? sum / n : null;
  };
  let changes = 0;
  for (let i = 1; i < segs.length; i++) if (segs[i].value !== segs[i - 1].value) changes++;
  const rows = [
    [
      'Raumtemperatur Start → Ende',
      Number.isFinite(first) ? `${num(first, 1)} → ${num(last, 1)} °C` : '—',
      Number.isFinite(first) ? `${last - first >= 0 ? '+' : '−'}${num(Math.abs(last - first), 1)} °C` : '',
    ],
    ['Höchste Raumtemperatur', ext ? `${num(ext[1], 1)} °C` : '—'],
    ['Ø Luftfeuchte', hums.length ? `${num(hums.reduce((x, y) => x + y, 0) / hums.length)} %` : '—'],
    ['Stufenwechsel (gesendet/simuliert)', segs.length ? String(changes) : 'keine Lüfterdaten'],
    ...[...perStage.keys()]
      .sort((a, b) => a - b)
      .map(s => [
        levelName(s, labels),
        minutesLabel(perStage.get(s).ms / 1000),
        [
          avgIn(s, 'power') !== null ? `Ø ${num(avgIn(s, 'power'))} W` : null,
          avgIn(s, 'heartRate') !== null ? `Ø ${num(avgIn(s, 'heartRate'))} bpm` : null,
        ]
          .filter(Boolean)
          .join(' · '),
      ]),
  ];
  $('#dCooling').replaceChildren(
    ...rows.map(([k, v, n]) =>
      el('div', {}, el('dt', {text: k}), el('dd', {}, v, n ? el('small', {text: n}) : null)),
    ),
  );
}
async function saveNotes(app) {
  if (!detail) return;
  const notes = $('#dNotes').value;
  try {
    await api.post('/api/workouts/notes', {id: detail.w.id, notes});
    detail.w.notes = notes;
    feedback($('#dNotesFeedback'), 'Notiz gespeichert', 'ok');
    app.refreshOverview(true);
  } catch (e) {
    feedback($('#dNotesFeedback'), e.message, 'crit');
  }
}
async function deleteRide(app) {
  const w = detail?.w;
  if (!w || w.ended_at === null) return;
  const ok = await confirmDialog({
    title: 'Einheit endgültig löschen?',
    tone: 'danger',
    confirmLabel: 'Endgültig löschen',
    body: [
      `„${w.title}“ vom ${new Date(w.started_at).toLocaleString('de-DE', {dateStyle: 'medium', timeStyle: 'short'})} wird mit allen ${detail.points.length} Messpunkten, Runden und der Notiz aus der Datenbank entfernt.`,
      'Das lässt sich nicht rückgängig machen. Exportiere vorher bei Bedarf die CSV-Datei.',
    ],
    acknowledge: 'Ich möchte diese Einheit endgültig löschen.',
  });
  if (!ok) return;
  try {
    await api.del(`/api/workouts/${w.id}`);
    app.logEvent(`Einheit gelöscht: ${w.title}`, 'warn');
    await app.refreshOverview(true);
    app.navigate('#/training');
  } catch (e) {
    feedback($('#dNotesFeedback'), `Löschen fehlgeschlagen: ${e.message}`, 'crit');
  }
}
