// @ts-check
// Overview: what matters before and between rides. Calm, few numbers, each one actionable.
import {
  num,
  duration,
  hoursLabel,
  dayLabel,
  ageLabel,
  clockTime,
  isLive,
  wifiBars,
  WIFI_TEXT,
  volumeBuckets,
  hardwareOf,
  bestOf,
  effortLabel,
  rideDuration,
} from './core.js';
import {renderBars} from './charts.js';
import {$, el} from './ui.js';
import {renderProblems} from './diagnosis.js';

export function init() {}
export function show(app) {
  app.refreshOverview();
  render(app, 'route');
}
export function render(app, reason) {
  if (['telemetry', 'tick', 'route'].includes(reason)) {
    renderDevices(app);
    renderCooling(app);
  }
  if (['overview', 'workouts', 'athlete', 'route'].includes(reason)) {
    renderLast(app);
    renderVolume(app);
    renderProfile(app);
  }
}

export function wifiNode(dbm) {
  const bars = wifiBars(dbm),
    w = el('span', {class: 'wifi', attrs: {'aria-hidden': 'true'}});
  for (let i = 0; i < 4; i++) w.append(el('i', {class: bars !== null && i < bars ? 'on' : ''}));
  return w;
}
export function deviceRows(app) {
  const s = app.state.snap,
    d = s?.devices ?? {},
    m = s?.measurements ?? {},
    stale = app.streamStale;
  const dbm = k => (isLive(m[k]) ? m[k].value : null);
  const hw = hardwareOf(s);
  const unknown = {tone: 'crit', state: stale && s ? 'Unbekannt – Stream unterbrochen' : 'Keine Daten'};
  if (!s || stale)
    return [
      hw.trainer.present ? hw.trainer.name : null,
      hw.heartRate.present ? hw.heartRate.name : null,
      'Sensorstation',
      hw.fan.present ? 'Funkstation' : null,
    ]
      .filter(Boolean)
      .map(name => ({name, ...unknown, detail: ''}));
  const link = k => s.links?.[k] ?? {};
  const kickr = d.kickr ?? {};
  return [
    hw.trainer.present && {
      name: hw.trainer.name,
      tone: kickr.fresh ? 'ok' : kickr.connected ? 'warn' : 'crit',
      state: kickr.fresh ? 'Live' : kickr.connected ? 'Keine frischen Daten' : 'Getrennt',
      detail: `Bluetooth über die Sensorstation${Number.isFinite(kickr.ageSeconds) ? ` · zuletzt ${ageLabel(kickr.ageSeconds)}` : ''}`,
    },
    hw.heartRate.present && {
      name: hw.heartRate.name,
      tone: !d.sensorstation?.online ? 'warn' : isLive(m.heartRate) ? 'ok' : 'warn',
      state: !d.sensorstation?.online
        ? 'Sensorstation offline'
        : isLive(m.heartRate)
          ? 'Signal'
          : 'Kein Signal',
      detail: d.activeCoros ? `aktiv: ${d.activeCoros}` : '',
    },
    {
      name: 'Sensorstation',
      tone: d.sensorstation?.online ? 'ok' : 'crit',
      state: d.sensorstation?.online ? 'Online' : 'Nicht erreichbar',
      detail: d.sensorstation?.online
        ? dbm('sensorWifi') !== null
          ? `WLAN ${num(dbm('sensorWifi'))} dBm · ${WIFI_TEXT[wifiBars(dbm('sensorWifi'))]}`
          : 'WLAN unbekannt'
        : (link('sensor').error ?? link('sensor').host ?? ''),
      wifi: dbm('sensorWifi'),
    },
    hw.fan.present && {
      name: 'Funkstation',
      tone: d.funkstation?.online ? 'ok' : 'warn',
      state: d.funkstation?.online ? 'Online' : 'Nicht erreichbar',
      detail: d.funkstation?.online
        ? dbm('fanWifi') !== null
          ? `WLAN ${num(dbm('fanWifi'))} dBm · ${WIFI_TEXT[wifiBars(dbm('fanWifi'))]}`
          : 'WLAN unbekannt'
        : (link('fan').error ?? link('fan').host ?? ''),
      wifi: dbm('fanWifi'),
    },
  ].filter(Boolean);
}
function renderDevices(app) {
  const root = $('[data-devices]');
  const rows = deviceRows(app);
  // Störungen mit Ursache und Abhilfe direkt unter den Geräten; Hinweise nur unter System.
  const problems = app.streamStale ? [] : (app.state.snap?.diagnosis ?? []).filter(p => p.tone !== 'info');
  renderProblems($('[data-diagnosis]'), problems);
  root.replaceChildren(
    ...rows.map(r =>
      el(
        'li',
        {class: 'device', data: {tone: r.tone}},
        el(
          'span',
          {class: 'device-name'},
          el('span', {class: 'dot', attrs: {'aria-hidden': 'true'}}),
          r.name,
        ),
        el(
          'span',
          {class: 'device-state'},
          r.wifi !== undefined && r.wifi !== null ? wifiNode(r.wifi) : null,
          r.state,
        ),
        el('span', {class: 'device-detail', text: r.detail || ' '}),
      ),
    ),
  );
}
const kpi = (label, value, unit = '', note = '') =>
  el(
    'div',
    {},
    el('dt', {text: label}),
    el('dd', {}, value, unit ? el('small', {text: unit}) : null),
    note ? el('dd', {class: 'kpi-note', text: note}) : null,
  );
export function zoneStrip(seconds) {
  const total = (seconds ?? []).reduce((a, b) => a + (b || 0), 0),
    strip = el('span', {class: 'zone-strip', attrs: {role: 'img'}});
  if (!total) {
    strip.setAttribute('aria-label', 'Keine Zonendaten');
    return strip;
  }
  seconds.forEach((s, i) => {
    if (s > 0) strip.append(el('span', {data: {z: i + 1}, style: {'--w': ((s / total) * 100).toFixed(2)}}));
  });
  strip.setAttribute(
    'aria-label',
    seconds
      .map((s, i) => (s > 0 ? `Z${i + 1} ${Math.round((s / total) * 100)} %` : null))
      .filter(Boolean)
      .join(', '),
  );
  return strip;
}
function renderLast(app) {
  const root = $('#ovLast'),
    items = app.state.overview?.items ?? [];
  const w = items.find(x => x.ended_at !== null) ?? app.state.latest.find(x => x.ended_at !== null);
  if (!w) {
    root.replaceChildren(
      el('p', {
        class: 'empty',
        text: app.state.overview ? 'Noch keine Einheit gespeichert.' : 'Lade Einheiten …',
      }),
    );
    return;
  }
  const a = w.analysis ?? {},
    st = w.stats ?? {};
  root.replaceChildren(
    el(
      'div',
      {class: 'ov-last-title'},
      el('a', {href: `#/training/${w.id}`, text: w.title}),
      el('span', {class: 'panel-meta', text: dayLabel(w.started_at)}),
    ),
    el(
      'dl',
      {class: 'kpis kpis-compact'},
      kpi('Dauer', duration(rideDuration(w), {hours: true})),
      kpi('Ø Leistung', num(a.avgPower ?? st.avgPower), 'W'),
      kpi(
        'NP',
        num(a.normalizedPower),
        'W',
        a.normalizedPower === null || a.normalizedPower === undefined ? 'nicht verfügbar' : '',
      ),
      kpi('Ø Puls', num(a.avgHeartRate ?? st.avgHeartRate), 'bpm'),
      kpi('Arbeit', num(a.workKj), 'kJ'),
    ),
    w.analysis ? zoneStrip(a.zoneSeconds) : null,
  );
}
function renderVolume(app) {
  const items = app.state.overview?.items;
  const root = $('#ovVolume');
  if (!items) {
    root.replaceChildren(el('p', {class: 'empty', text: 'Lade …'}));
    return;
  }
  const now = app.now(),
    within = d => items.filter(w => w.started_at >= now - d * 86400000);
  const sum = (list, f) => list.reduce((a, w) => a + (f(w) || 0), 0);
  const w7 = within(7),
    w30 = within(30);
  root.replaceChildren(
    kpi(
      '7 Tage',
      hoursLabel(sum(w7, w => rideDuration(w, now))),
      '',
      `${w7.length} ${w7.length === 1 ? 'Einheit' : 'Einheiten'} · ${num(sum(w7, w => w.analysis?.workKj))} kJ`,
    ),
    kpi(
      '30 Tage',
      hoursLabel(sum(w30, w => rideDuration(w, now))),
      '',
      `${w30.length} ${w30.length === 1 ? 'Einheit' : 'Einheiten'} · ${num(sum(w30, w => w.analysis?.workKj))} kJ`,
    ),
  );
  const buckets = volumeBuckets(items, {unit: 'week', count: 12, now});
  renderBars($('#ovBars'), buckets, {
    value: b => b.durationMs / 3600000,
    format: v => `${num(v, 1)} h`,
    label: b => b.label,
    title: b => `Woche ab ${new Date(b.start).toLocaleDateString('de-DE')} (${b.count} Einheiten)`,
  });
}
function renderProfile(app) {
  const ath = app.state.athlete,
    root = $('#ovProfile');
  root.replaceChildren(
    kpi('FTP', num(ath?.ftp), 'W'),
    kpi('FTP pro kg', ath ? num(ath.ftp / ath.weightKg, 2) : '—', 'W/kg'),
    kpi('Gewicht', num(ath?.weightKg, 1), 'kg'),
  );
  const items = (app.state.overview?.items ?? []).filter(w => w.started_at >= app.now() - 90 * 86400000);
  renderBests($('#ovBests'), bestOf(items), {empty: app.state.overview ? 'Noch keine Bestwerte' : 'Lade …'});
}
export function renderBests(root, bests, {onPick = null, empty = '—'} = {}) {
  root.replaceChildren(
    ...bests.map(b => {
      const has = Number.isFinite(b.watts);
      const meta =
        has && b.workoutId
          ? `${b.title} · ${new Date(b.startedAt).toLocaleDateString('de-DE', {day: 'numeric', month: 'short'})}`
          : has
            ? ''
            : b.reason === 'sparse-sampling'
              ? 'Altdaten ohne 1-Hz-Auflösung'
              : empty;
      const body = [
        el('span', {class: 'best-dur', text: effortLabel(b.seconds)}),
        el('span', {class: 'best-val num'}, has ? num(b.watts) : '—', has ? el('small', {text: 'W'}) : null),
        el('span', {class: 'best-meta', text: meta}),
      ];
      if (has && b.workoutId)
        return el(
          'a',
          {
            class: 'best',
            href: `#/training/${b.workoutId}`,
            attrs: {'aria-label': `Bestwert ${effortLabel(b.seconds)}: ${b.watts} Watt, ${meta}`},
          },
          ...body,
        );
      if (has && onPick)
        return el(
          'button',
          {
            type: 'button',
            class: 'best',
            onclick: () => onPick(b),
            attrs: {'aria-label': `Bestwert ${effortLabel(b.seconds)}: ${b.watts} Watt, im Diagramm zeigen`},
          },
          ...body,
        );
      return el('div', {class: 'best'}, ...body);
    }),
  );
}
function renderCooling(app) {
  $('#ovCooling').closest('section').hidden = !hardwareOf(app.state.snap).fan.present;
  const c = app.state.snap?.control,
    m = app.measurements(),
    root = $('#ovCooling');
  const stage = t => t ?? '—';
  const rows =
    c && !app.streamStale
      ? [
          ['Modus', c.mode ?? '—'],
          ['Automatik', c.autoArmed ? 'freigegeben' : 'aus'],
          ['Sollstufe der Regel', stage(c.hysteresisTarget)],
          [
            'Zuletzt gesendet',
            `${stage(c.lastCommand)}${c.lastCommandTime ? ` · ${clockTime(Date.parse(c.lastCommandTime))}` : ''}`,
            'unbestätigt',
          ],
          [
            'Raum',
            isLive(m?.temperature)
              ? `${num(m.temperature.value, 1)} °C · ${isLive(m.humidity) ? num(m.humidity.value) + ' %' : '— %'}`
              : '—',
          ],
        ]
      : [['Status', 'Keine aktuellen Daten']];
  root.replaceChildren(
    ...rows.map(([k, v, n]) =>
      el('div', {}, el('dt', {text: k}), el('dd', {}, v, n ? el('small', {text: n}) : null)),
    ),
  );
}
