// @ts-check
// Ride view (live instrument, configurable fields, synced live charts) and the Race/TV cockpit.
import {FIELDS, PRESETS, sanitizeFields, fieldValue, num, clockTime, isLive} from './core.js';
import {ChartGroup, TimeChart} from './charts.js';
import {$, $$, el, prefs, setText} from './ui.js';

const GROUPS = [
  ['Leistung', ['power', 'avg3', 'avg15', 'avg30', 'pctFtp', 'wkg', 'zone', 'normalizedPower']],
  ['Puls, Kadenz, Speed', ['heartRate', 'pctHrMax', 'hrZone', 'cadence', 'speed']],
  ['Einheit', ['recordTime', 'avgPower', 'avgHr', 'recordKj', 'tss', 'distance']],
  ['Runde', ['lapNumber', 'lapTime', 'lapPower', 'lapHr', 'lapNp']],
  ['Raum', ['temperature', 'humidity']],
];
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
    zones: true,
    keyClass: 'key-power',
  },
  {
    key: 'heartRate',
    label: 'Puls',
    unit: 'bpm',
    color: '--ch-hr',
    height: 120,
    minRange: 30,
    keyClass: 'key-hr',
  },
  {
    key: 'cadence',
    label: 'Kadenz',
    unit: 'rpm',
    color: '--ch-cad',
    height: 110,
    minRange: 40,
    floor: 0,
    ceilAtLeast: 100,
    keyClass: 'key-cad',
  },
  {
    key: 'temperature',
    label: 'Raumtemperatur',
    unit: '°C',
    color: '--ch-temp',
    height: 100,
    minRange: 2,
    decimals: 1,
    keyClass: 'key-temp',
  },
];
let fields,
  editing = false,
  group = null,
  windowMin = 5;
const charts = {};

function loadFields() {
  const saved = prefs.get('srad.fields', null);
  if (saved) return sanitizeFields(saved);
  const legacy = prefs.get('srad_widgets', null); // v1.2: four fields per browser
  return sanitizeFields(Array.isArray(legacy) ? legacy : PRESETS.endurance.fields);
}
function presetOf(list) {
  return Object.entries(PRESETS).find(([, p]) => p.fields.join() === list.join())?.[0] ?? 'custom';
}
export function fieldsSummary() {
  return (fields ?? loadFields()).map(k => FIELDS[k].label).join(' · ');
}

export function init(app) {
  fields = loadFields();
  windowMin = [1, 5, 15].includes(prefs.get('srad.window', 5)) ? prefs.get('srad.window', 5) : 5;
  const presetBox = $('[data-presets]');
  for (const [key, p] of Object.entries(PRESETS)) {
    presetBox.append(
      el('button', {
        type: 'button',
        text: p.label,
        data: {preset: key},
        attrs: {'aria-pressed': 'false'},
        onclick: () => {
          fields = [...p.fields];
          prefs.set('srad.fields', fields);
          buildFields(app);
        },
      }),
    );
  }
  $('[data-edit-fields]').addEventListener('click', e => {
    editing = !editing;
    e.currentTarget.setAttribute('aria-pressed', String(editing));
    e.currentTarget.lastChild.textContent = editing ? 'Fertig' : 'Anpassen';
    buildFields(app);
  });
  buildFields(app);
  for (const b of $$('[data-window] button'))
    b.addEventListener('click', () => setWindow(app, Number(b.dataset.min)));
  for (const b of $$('[data-chart-tabs] button'))
    b.addEventListener('click', () => {
      for (const x of $$('[data-chart-tabs] button')) x.setAttribute('aria-selected', String(x === b));
      $('[data-live-charts]').dataset.tab = b.dataset.tab;
      group?.draw();
    });
  $('[data-live-charts]').dataset.tab = 'power';
  buildCharts(app);
  setWindow(app, windowMin, false);
}
function setWindow(app, min, save = true) {
  windowMin = min;
  if (save) prefs.set('srad.window', min);
  for (const b of $$('[data-window] button'))
    b.setAttribute('aria-pressed', String(Number(b.dataset.min) === min));
  drawCharts(app);
}
function buildFields(app) {
  const root = $('[data-fields]');
  root.replaceChildren();
  const preset = presetOf(fields);
  for (const b of $$('[data-presets] button'))
    b.setAttribute('aria-pressed', String(b.dataset.preset === preset));
  fields.forEach((key, i) => {
    const cell = el(
      'div',
      {class: 'field', data: {field: key}},
      el('span', {class: 'field-label', text: FIELDS[key].label}),
      el(
        'span',
        {class: 'field-value num'},
        el('span', {class: 'fv', text: '—'}),
        el('small', {text: FIELDS[key].unit}),
      ),
      el('span', {class: 'field-note'}),
    );
    if (editing) {
      const select = el('select', {class: 'input', attrs: {'aria-label': `Datenfeld ${i + 1}`}});
      for (const [label, keys] of GROUPS) {
        const og = el('optgroup', {attrs: {label}});
        for (const k of keys) og.append(el('option', {value: k, text: FIELDS[k].label, selected: k === key}));
        select.append(og);
      }
      select.addEventListener('change', () => {
        fields[i] = select.value;
        fields = sanitizeFields(fields);
        prefs.set('srad.fields', fields);
        buildFields(app);
      });
      cell.append(select);
    }
    root.append(cell);
  });
  renderFields(app);
}
function renderFields(app) {
  const ctx = app.liveCtx();
  for (const cell of $$('[data-fields] .field')) {
    const v = fieldValue(cell.dataset.field, ctx);
    setText(cell.querySelector('.fv'), v.text);
    cell.dataset.ok = String(v.ok);
    setText(cell.querySelector('.field-note'), v.note);
  }
}

function chartBlock(host, ch) {
  const readout = el('span', {class: 'chart-readout'});
  const block = el(
    'div',
    {class: 'chart-block', data: {ch: ch.key}},
    el(
      'div',
      {class: 'chart-head'},
      el('i', {class: `key ${ch.keyClass}`, attrs: {'aria-hidden': 'true'}}),
      el('span', {class: 'chart-title', text: ch.label}),
      el('span', {class: 'chart-unit', text: ch.unit}),
      readout,
    ),
    el('div', {class: 'chart-host'}),
  );
  host.append(block);
  return {host: block.querySelector('.chart-host'), readout};
}
function buildCharts(_app) {
  const stack = $('[data-live-charts]');
  stack.replaceChildren();
  group = new ChartGroup({minSpanMs: 60000});
  for (const ch of CHANNELS) {
    const {host, readout} = chartBlock(stack, ch);
    charts[ch.key] = group.add(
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
        gapMs: 5000,
        readout,
        live: true,
        sticky: true,
        xMode: 'relative',
      }),
    );
  }
}
function drawCharts(app) {
  if (!group || !app.isVisible('ride')) return;
  const now = app.now(),
    pts = app.state.buffer,
    laps = app.state.analysis?.laps ?? app.state.active?.laps ?? [];
  charts.power.setFtp(app.ftp());
  for (const c of Object.values(charts)) c.setData(pts, {laps});
  group.setFull(now - windowMin * 60000, now);
}
function renderEnv(app) {
  const s = app.state.snap,
    c = s?.control,
    m = app.measurements();
  const root = $('#rideEnv');
  const sent = c?.lastCommand;
  const rows = [
    ['Raumtemperatur', isLive(m?.temperature) ? `${num(m.temperature.value, 1)} °C` : '—'],
    ['Luftfeuchte', isLive(m?.humidity) ? `${num(m.humidity.value)} %` : '—'],
    ['Lüftermodus', c?.mode ?? '—'],
    ['Automatik', c ? (c.autoArmed ? 'freigegeben' : 'aus') : '—'],
    [
      'Zuletzt gesendet',
      sent ? `${sent}${c.lastCommandTime ? ` · ${clockTime(Date.parse(c.lastCommandTime))}` : ''}` : '—',
    ],
  ];
  if (root.children.length !== rows.length) {
    root.replaceChildren(...rows.map(() => el('div', {}, el('dt'), el('dd'))));
  }
  rows.forEach(([k, v], i) => {
    const d = root.children[i];
    setText(d.firstChild, k);
    setText(d.lastChild, v);
  });
  root.lastChild.lastChild.title = 'Gesendet, vom Ventilator nicht bestätigt';
}
export function show(app) {
  drawCharts(app);
  renderFields(app);
  renderEnv(app);
}
export function render(app, reason) {
  renderFields(app);
  if (['telemetry', 'buffer', 'tick', 'analysis', 'athlete', 'route'].includes(reason)) drawCharts(app);
  if (reason === 'telemetry' || reason === 'route') renderEnv(app);
}
