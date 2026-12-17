// @ts-check
// Lüftersteuerung. Der Lüfter meldet keinen Zustand: alles Angezeigte ist „gesendet“ oder „simuliert“, nie „ist“.
// Sicherheitsentscheidungen liegen beim Server (Freigabeliste, Bestätigungen, Frische); die Oberfläche
// erklärt und fragt nur. Stufentasten, Schwellen-Tabelle und Messbalken entstehen aus der Konfiguration
// (control.levels, control.signals): 1–N Stufen, nur vorhandene Eingänge.
import {num, clockTime, isLive, orderSettingWrites, fanStage, shortLevel, smartPanelView} from './core.js';
import {buildSettings, SIGNALS, thresholdKeys, defaultLevelLabels} from '../shared/settings.js';
import {$, $$, el, api, feedback, confirmDialog, setText} from './ui.js';

/** @type {Record<string, import('../shared/settings.js').SettingSpec>} Grenzen und Beschriftung der Felder */
export let PARAMS = buildSettings(defaultLevelLabels(3)).specs;
/** @type {string[][]} */
let CHAINS = buildSettings(defaultLevelLabels(3)).chains;
/** @type {string[]} */
let LEVELS = defaultLevelLabels(3);
let layoutKey = '';
const ACTION_LABELS = {
  toggle_power: 'Power-Taste gesendet',
  auto_start: 'Automatik freigegeben',
  auto_stop: 'Automatik gestoppt',
  simulation_start: 'Simulation gestartet',
  auto_start_off: 'Smart Auto freigegeben (Lüfter aus)',
  algorithm_smart: 'Smart Auto gewählt',
  algorithm_classic: 'Klassisch gewählt',
  fan_power_on: 'Lüfter eingeschaltet (Klick)',
  fan_power_off: 'Lüfter ausgeschaltet (Klick)',
  boost_start: 'Boost',
  boost_stop: 'Boost abgebrochen',
  comfort_cold: 'Komfort: zu kalt',
  comfort_ok: 'Komfort: passt',
  comfort_warm: 'Komfort: zu warm',
};
const actionLabel = (/** @type {string} */ a) => {
  const m = /^manual_(\d+)$/.exec(a);
  return m ? `${LEVELS[Number(m[1]) - 1] ?? `Stufe ${m[1]}`} gesendet` : (ACTION_LABELS[a] ?? a);
};
const dirty = new Map();
let busy = false;
const stageText = t => t ?? '—';

export function init(app) {
  $('#cParams').addEventListener('submit', e => {
    e.preventDefault();
    saveParams(app);
  });
  $('#cParamsReset').addEventListener('click', () => {
    dirty.clear();
    renderParams(app, true);
  });
  // Ein Klick-Handler für alle Aktionstasten, auch die später erzeugten Stufentasten.
  $('#view-cooling').addEventListener('click', e => {
    const b = /** @type {HTMLElement} */ (e.target).closest('[data-action]');
    if (b instanceof HTMLButtonElement && !b.disabled) perform(app, /** @type {string} */ (b.dataset.action));
  });
  $('#cSmartRecoBtn').addEventListener('click', e => {
    const a = /** @type {HTMLButtonElement} */ (e.currentTarget).dataset.reco;
    if (a) perform(app, a);
  });
  const bias = /** @type {HTMLInputElement} */ ($('#cSmartBiasInput'));
  bias.addEventListener('input', () => {
    biasDirty = true;
    setText($('#cSmartBiasOut'), signed(Number(bias.value)));
  });
  $('#cSmartBias').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api.post('/api/control/smart', {personalBias: Number(bias.value)});
      biasDirty = false;
      feedback($('#cFeedback'), `Persönlicher Regler gespeichert: ${signed(Number(bias.value))}`, 'ok');
    } catch (err) {
      feedback($('#cFeedback'), err.message, 'crit');
    }
  });
  $('#cSmartProfiles').addEventListener('click', async e => {
    const b = /** @type {HTMLElement} */ (e.target).closest('[data-profile]');
    if (!(b instanceof HTMLButtonElement)) return;
    await smartPost(
      app,
      '/api/smart/profile',
      {profile: b.dataset.profile},
      `Profil ${b.textContent} gewählt`,
    );
  });
  $('#cSmartSuggestions').addEventListener('click', async e => {
    const b = /** @type {HTMLElement} */ (e.target).closest('[data-suggestion]');
    if (!(b instanceof HTMLButtonElement)) return;
    const s = learn?.suggestions.find(x => x.id === b.dataset.suggestion);
    if (!s) return;
    const ok = await confirmDialog({
      title: `Vorschlag übernehmen: ${s.title}?`,
      confirmLabel: 'Übernehmen',
      body: [s.why, 'Wirkt ab sofort. Mit „Letzte Änderung rückgängig“ kommst du jederzeit zurück.'],
    });
    if (ok) await smartPost(app, '/api/smart/suggestion', {id: s.id}, `Übernommen: ${s.title}`);
  });
  $('#cSmartUndo').addEventListener('click', () =>
    smartPost(app, '/api/smart/undo', {}, 'Rückgängig gemacht'),
  );
  const autoArm = /** @type {HTMLInputElement} */ ($('#cAutoArm'));
  autoArm.addEventListener('change', async () => {
    try {
      await api.post('/api/control/smart', {autoArm: autoArm.checked});
      feedback(
        $('#cFeedback'),
        autoArm.checked ? 'Automatik startet beim Losfahren von selbst.' : 'Automatik nur noch per Freigabe.',
        'ok',
      );
    } catch (e) {
      autoArm.checked = !autoArm.checked;
      feedback($('#cFeedback'), e.message, 'crit');
    }
  });
  buildLayout(app);
}
/** @type {any} Stand von /api/smart */
let learn = null;
let learnAt = 0;
/** @param {any} app */
async function loadLearn(app, force = false) {
  if (!force && Date.now() - learnAt < 30_000) return;
  learnAt = Date.now();
  try {
    learn = await api.get('/api/smart');
    renderLearn();
  } catch {
    // ohne Steuerung bleibt der Bereich leer
  }
  void app;
}
/**
 * @param {any} app
 * @param {string} path
 * @param {object} body
 * @param {string} done
 */
async function smartPost(app, path, body, done) {
  try {
    const r = await api.post(path, body);
    feedback($('#cFeedback'), r.message ?? done, 'ok');
  } catch (e) {
    feedback($('#cFeedback'), e.message, 'crit');
  }
  await loadLearn(app, true);
}
function renderLearn() {
  if (!learn) return;
  $('#cSmartProfiles').replaceChildren(
    ...learn.profiles.map(p =>
      el('button', {
        type: 'button',
        class: `btn btn-secondary${p.id === learn.profile ? ' is-sent' : ''}`,
        data: {profile: p.id},
        attrs: {'aria-pressed': String(p.id === learn.profile)},
        text: p.label,
      }),
    ),
  );
  setText($('#cSmartProfileText'), learn.profiles.find(p => p.id === learn.profile)?.text ?? '');
  $('#cSmartSuggestions').replaceChildren(
    ...(learn.suggestions.length
      ? learn.suggestions.map(s =>
          el(
            'li',
            {},
            el('div', {}, el('strong', {text: s.title}), el('p', {class: 'hint', text: s.why})),
            el('button', {
              type: 'button',
              class: 'btn btn-primary',
              data: {suggestion: s.id},
              text: 'Ansehen …',
            }),
          ),
        )
      : [
          el('li', {
            class: 'empty',
            text: 'Noch keine – Vorschläge kommen erst nach mehreren Fahrten mit gleicher Rückmeldung.',
          }),
        ]),
  );
  /** @type {HTMLButtonElement} */ ($('#cSmartUndo')).disabled = !learn.history.length;
  $('#cSmartHistory').replaceChildren(
    ...learn.history.map(h =>
      el(
        'li',
        {},
        el('time', {text: new Date(h.at).toLocaleString('de-DE')}),
        ` ${h.reason}: ${h.from} → ${h.to}`,
      ),
    ),
  );
}
let biasDirty = false;
const signed = (/** @type {number} */ v) => (v > 0 ? `+${v}` : String(v));

/** 3.3: Smart-Auto-Panel. @param {any} app */
function renderSmart(app) {
  const v = smartPanelView(app.state.snap?.control);
  $('#cSmart').hidden = !v;
  if (!v) return;
  const badge = $('#cSmartBadge');
  badge.dataset.tone = v.badge.tone;
  setText(badge, v.badge.text);
  setText($('#cSmartDemand'), v.demand);
  $('#cSmartBar').dataset.pct = String(Math.round(v.bar / 5) * 5);
  setText($('#cSmartReason'), v.reason);
  $('#cSmartReco').hidden = !v.recommendation;
  if (v.recommendation) {
    setText($('#cSmartRecoText'), v.recommendation.text);
    const b = $('#cSmartRecoBtn');
    setText(b, v.recommendation.label);
    b.dataset.reco = v.recommendation.action;
  }
  const root = $('#cSmartFacts');
  root.replaceChildren(
    ...v.facts.map(([k, val]) => el('div', {}, el('dt', {text: k}), el('dd', {text: val}))),
  );
  $('#cBoost').hidden = v.boostLeft > 0;
  $('#cBoostStop').hidden = v.boostLeft === 0;
  if (v.boostLeft > 0) setText($('#cBoostStop'), `Boost abbrechen (${v.boostLeft} s)`);
  const bias = /** @type {HTMLInputElement} */ ($('#cSmartBiasInput'));
  if (!biasDirty && document.activeElement !== bias) {
    bias.value = String(v.bias);
    setText($('#cSmartBiasOut'), signed(v.bias));
  }
  $('#cAutoOff').hidden = !v.canStartOff;
  const autoArm = /** @type {HTMLInputElement} */ ($('#cAutoArm'));
  if (document.activeElement !== autoArm) autoArm.checked = Boolean(app.state.snap?.control?.smart?.autoArm);
  for (const b of $$('#cSmart [data-action^="algorithm_"]')) {
    const mine = (b.dataset.action === 'algorithm_smart') === v.active;
    b.classList.toggle('is-sent', mine);
    b.setAttribute('aria-pressed', String(mine));
  }
  setText($('#cSmartHint'), v.hint);
}

/**
 * Baut Stufentasten, Schwellen-Tabelle und Eingabefelder neu, wenn sich Stufen oder Eingänge ändern.
 * @param {any} app
 */
function buildLayout(app) {
  const c = app.state.snap?.control;
  const levels = c?.levels ?? defaultLevelLabels(3);
  const signals = c?.signals ?? ['power', 'hr', 'temp'];
  const key = JSON.stringify([levels, signals, c?.powerButton ?? true]);
  if (key === layoutKey) return;
  layoutKey = key;
  LEVELS = levels;
  ({specs: PARAMS, chains: CHAINS} = buildSettings(levels, signals));
  dirty.clear();

  $('[data-stage-buttons]').replaceChildren(
    ...levels.map((label, i) =>
      el(
        'button',
        {type: 'button', class: 'stage-btn', data: {action: `manual_${i + 1}`}},
        el('span', {class: 'stage-num', text: shortLevel(label)}),
        el('span', {class: 'stage-sub', text: 'senden'}),
      ),
    ),
  );
  $('[data-power-section]').hidden = c ? !c.powerButton : false;

  const upper = levels.slice(1);
  $('#cParamsHead').replaceChildren(
    el(
      'tr',
      {},
      el('th', {attrs: {scope: 'col'}, text: 'Eingang'}),
      ...upper.map(l => el('th', {attrs: {scope: 'col'}, text: `${l} ab`})),
      upper.length ? el('th', {attrs: {scope: 'col'}, text: 'Hysterese'}) : null,
    ),
  );
  $('#cParamsBody').replaceChildren(
    ...(upper.length
      ? signals.map(k => {
          const sig = SIGNALS[k];
          return el(
            'tr',
            {},
            el(
              'th',
              {attrs: {scope: 'row'}},
              `${k === 'temp' ? 'Raumtemperatur' : sig.label} `,
              el('small', {text: sig.unit}),
            ),
            ...thresholdKeys(sig, levels.length).map(t => el('td', {data: {param: t}})),
            el('td', {data: {param: sig.hysteresis.key}}),
          );
        })
      : [el('tr', {}, el('td', {class: 'empty', text: 'Nur eine Stufe eingerichtet: keine Schwellen.'}))]),
  );
  for (const cell of $$('#cParams [data-param]')) {
    cell.replaceChildren();
    const k = /** @type {string} */ (cell.dataset.param),
      p = PARAMS[k],
      id = `param-${k}`;
    if (!p) continue;
    const input = el('input', {
      class: 'input num',
      type: 'number',
      id,
      min: p.min,
      max: p.max,
      step: p.step,
      inputMode: 'decimal',
      attrs: {'aria-describedby': `${id}-range`},
    });
    input.addEventListener('input', () => onEdit(app, k, input));
    const range = el('span', {
      class: 'param-range',
      id: `${id}-range`,
      text: `${num(p.min, p.step < 1 ? 1 : 0)}–${num(p.max, p.step < 1 ? 1 : 0)} ${p.unit}, Schritt ${num(p.step, p.step < 1 ? 1 : 0)}`,
    });
    if (cell.classList.contains('param-field'))
      cell.append(el('label', {attrs: {for: id}, text: `${p.label} (${p.unit})`}), input, range);
    else {
      input.setAttribute('aria-label', `${p.label} in ${p.unit}`);
      cell.append(el('div', {class: 'param-cell'}, input, range));
    }
  }
  // Anpassung (Aufwärmen, Raumtemperatur) nur, wenn es dafür Signale gibt.
  const adapt = $('[data-params-adapt]');
  adapt.hidden = !$$('[data-param]', adapt).some(cell => PARAMS[/** @type {string} */ (cell.dataset.param)]);
  renderParams(app, true);
}
export function show(app) {
  app.refreshActivity();
  render(app, 'route');
}
export function render(app, reason) {
  if (['telemetry', 'tick', 'route'].includes(reason)) {
    buildLayout(app);
    renderState(app);
    renderSmart(app);
    if (reason === 'route') loadLearn(app, true);
    renderChain(app);
    renderParams(app);
  }
  if (['activity', 'route'].includes(reason)) renderLog(app);
}

// ---------- State and actions ----------
function gate(app) {
  const s = app.state.snap,
    c = s?.control,
    stale = app.streamStale;
  if (!s || stale) return {all: 'Keine aktuellen Live-Daten – Steuerung gesperrt.'};
  if (!c) return {all: 'Lüftersteuerung nicht bereit.'};
  const fan = s.links?.fan ?? {};
  const rf = fan.connected ? null : `Funkstation nicht erreichbar${fan.error ? ` (${fan.error})` : ''}.`;
  // The server decides; the browser only shows its answer (one check, no second opinion).
  const auto = c.canArm?.ok ? null : (c.canArm?.reason ?? 'Nicht bereit');
  return {all: null, rf, auto};
}
function renderState(app) {
  const c = app.state.snap?.control,
    g = gate(app);
  const badge = $('#cModeBadge');
  if (c && !g.all) {
    badge.dataset.tone = c.autoArmed ? 'ok' : c.mode === 'Simulation' ? 'info' : 'idle';
    setText(
      badge,
      c.autoArmed
        ? `Automatik läuft${c.phase && c.phase !== 'Stabil' ? ` · ${c.phase}` : ''}`
        : c.mode === 'Simulation'
          ? 'Simulation läuft'
          : 'Manuell',
    );
  } else {
    badge.dataset.tone = 'warn';
    setText(badge, 'Keine Steuerdaten');
  }
  const facts = [
    ['Modus', c?.mode ?? '—'],
    ['Automatik', c ? (c.autoArmed ? 'freigegeben' : 'aus') : '—'],
    ['Regel', c?.phase ?? '—'],
    ['Datenstatus', c?.dataStatus ?? '—'],
    ['Funkstation', app.state.snap?.links?.fan?.connected ? 'erreichbar' : 'nicht erreichbar'],
  ];
  const root = $('#cState');
  if (root.children.length !== facts.length)
    root.replaceChildren(...facts.map(() => el('div', {}, el('dt'), el('dd'))));
  facts.forEach(([k, v], i) => {
    setText(root.children[i].firstChild, k);
    setText(root.children[i].lastChild, v);
  });
  const sent = fanStage(c?.lastCommand, LEVELS);
  for (const b of $$('#view-cooling .stage-btn')) {
    const n = Number(/** @type {string} */ (b.dataset.action).slice('manual_'.length));
    b.classList.toggle('is-sent', sent === n);
    setText(b.querySelector('.stage-sub'), sent === n ? 'zuletzt gesendet' : 'senden');
    b.setAttribute(
      'aria-label',
      `${LEVELS[n - 1]} senden${sent === n ? ', zuletzt gesendet (nicht bestätigt)' : ''}`,
    );
  }
  for (const b of $$('#view-cooling [data-action]')) {
    const a = b.dataset.action;
    b.disabled =
      busy ||
      Boolean(g.all) ||
      ((a.startsWith('manual_') || a === 'toggle_power' || a === 'boost_start') && Boolean(g.rf)) ||
      ((a === 'auto_start' || a === 'auto_start_off') && Boolean(g.auto));
  }
  setText(
    $('#cAutoHint'),
    g.all ??
      (c?.autoArmed
        ? 'Automatik aktiv. Stoppen schaltet zurück auf manuell; der Lüfter bleibt in seiner letzten Stufe.'
        : g.auto
          ? `Freigabe nicht möglich: ${g.auto}`
          : c?.smart?.autoArm
            ? 'Startet von selbst, sobald du 30 s fährst – oder jetzt freigeben.'
            : 'Bereit zur Freigabe. Die erste Stufe wird sofort gesendet.'),
  );
}
async function perform(app, action) {
  if (busy) return;
  let confirm = '';
  if (action === 'auto_start_off') {
    const ok = await confirmDialog({
      title: 'Smart Auto mit ausgeschaltetem Lüfter freigeben?',
      tone: 'warn',
      confirmLabel: 'Freigeben',
      body: [
        'Smart Auto wärmt dich ohne Wind auf. Wird Kühlung nötig, erscheint eine Empfehlung – erst dein Klick sendet die Power-Taste.',
        ['Der Lüfter ist jetzt aus.', 'Du trainierst gerade und beaufsichtigst den Lüfter.'],
      ],
      acknowledge: 'Der Ventilator ist aus und ich bin anwesend.',
    });
    if (!ok) return;
    action = 'auto_start';
    confirm = 'FAN_OFF';
  }
  if (action === 'algorithm_smart' && !app.state.snap?.control?.smart?.released) {
    const ok = await confirmDialog({
      title: 'Smart Auto freigeben?',
      confirmLabel: 'Smart Auto freigeben',
      body: [
        'Smart Auto hat im Schatten mitgerechnet. Ab jetzt sendet es die Stufen, „Klassisch“ rechnet im Schatten mit.',
        'Zurück geht es jederzeit mit „Klassisch“.',
      ],
    });
    if (!ok) return;
    confirm = 'SMART_AUTO';
  }
  if (action === 'fan_power_on' || action === 'fan_power_off') {
    const ok = await confirmDialog({
      title: action === 'fan_power_on' ? 'Lüfter einschalten?' : 'Lüfter ausschalten?',
      tone: 'warn',
      confirmLabel: 'Power-Taste senden',
      body: ['Sendet einmal die Power-Taste. Prüfe am Lüfter, ob er wirklich umgeschaltet hat.'],
    });
    if (!ok) return;
    confirm = 'POWER_TOGGLE';
  }
  if (action === 'boost_start' && app.state.snap?.control?.smart?.fanPower !== 'an') {
    const ok = await confirmDialog({
      title: 'Boost senden?',
      tone: 'warn',
      confirmLabel: 'Boost',
      body: [
        'Der Lüfter ist laut SMART RAD nicht sicher an. Boost sendet die höchste Stufe, aber nie Power.',
      ],
    });
    if (!ok) return;
    confirm = 'BOOST';
  }
  if (action === 'auto_start' && !confirm) {
    const ok = await confirmDialog({
      title: 'Lüfterautomatik freigeben?',
      tone: 'warn',
      confirmLabel: 'Automatik freigeben',
      body: [
        'Die Automatik kann nach kurzer Stabilisierung selbstständig Stufen senden.',
        [
          `${app.state.snap?.hardware?.fan?.name ?? 'Der Lüfter'} ist bereits eingeschaltet.`,
          'Die Funkstation ist online.',
          'Du trainierst gerade und beaufsichtigst den Lüfter.',
        ],
      ],
      acknowledge: 'Der Ventilator ist eingeschaltet und ich bin anwesend.',
    });
    if (!ok) return;
    confirm = 'FAN_ON';
  }
  if (action === 'toggle_power') {
    const ok = await confirmDialog({
      title: 'Power-Taste senden?',
      tone: 'warn',
      confirmLabel: 'Power-Taste senden',
      body: [
        'Das ist ein Umschaltsignal. Der aktuelle Zustand des Ventilators ist unbekannt – er kann dadurch ein- ODER ausgeschaltet werden.',
        'Prüfe das Ergebnis direkt am Gerät.',
      ],
      acknowledge: 'Ich prüfe den Ventilator direkt am Gerät.',
    });
    if (!ok) return;
    confirm = 'POWER_TOGGLE';
  }
  busy = true;
  renderState(app);
  feedback(
    $('#cFeedback'),
    action.startsWith('manual') || action === 'toggle_power' ? 'Sende an die Funkstation …' : 'Übernehme …',
  );
  try {
    const r = await api.post('/api/action', {action, confirm});
    feedback($('#cFeedback'), `${actionLabel(action)}: ${r.message ?? 'angenommen'}`, 'ok');
    app.logEvent(`${actionLabel(action)} (unbestätigt)`);
  } catch (e) {
    feedback($('#cFeedback'), e.message, 'crit');
  } finally {
    busy = false;
    renderState(app);
    app.refreshActivity();
  }
}

// ---------- Rule chain ----------
/**
 * Messbalken eines Eingangs mit den Schwellen aller Stufen.
 * @param {string} label
 * @param {string} unit
 * @param {any} m Messwert
 * @param {number} lo
 * @param {number} hi
 * @param {number[]} thresholds Schwellen für Stufe 2…N
 */
function meter(label, unit, m, lo, hi, thresholds, decimals = 0) {
  const ok = isLive(m),
    v = ok ? m.value : null;
  const t = thresholds.filter(Number.isFinite);
  const min = Math.min(lo, ...[v, t[0]].filter(Number.isFinite)),
    max = Math.max(hi, ...[v, t.at(-1)].filter(Number.isFinite));
  const pos = x => (((x - min) / Math.max(1e-9, max - min)) * 100).toFixed(2);
  const track = el('div', {class: 'meter-track', attrs: {'aria-hidden': 'true'}});
  t.forEach((x, i) => {
    const next = t[i + 1];
    track.append(
      el('span', {
        class: `meter-zone s${Math.min(3, i + 2)}`,
        style: {
          '--from': pos(x),
          '--w': ((next === undefined ? 100 : Number(pos(next))) - Number(pos(x))).toFixed(2),
        },
      }),
      el('span', {
        class: 'meter-tick',
        text: `${shortLevel(LEVELS[i + 1])} ${num(x, decimals)}`,
        style: {'--at': pos(x)},
      }),
    );
  });
  if (ok)
    track.append(el('span', {class: 'meter-mark', style: {'--at': pos(Math.min(max, Math.max(min, v)))}}));
  let stage = '';
  if (ok && t.length) {
    const reached = t.filter(x => v >= x).length;
    stage = reached ? `über ${LEVELS[reached]}` : `unter ${LEVELS[1]}`;
  }
  return el(
    'div',
    {
      class: 'meter',
      data: {ok: String(ok)},
      attrs: {
        role: 'group',
        'aria-label': `${label}: ${ok ? `${num(v, decimals)} ${unit}${stage ? `, ${stage}` : ''}` : 'kein gültiger Wert'}`,
      },
    },
    el(
      'div',
      {class: 'meter-head'},
      el('span', {text: label}),
      el('b', {text: ok ? `${num(v, decimals)} ${unit}` : '—'}),
    ),
    track,
  );
}
function renderChain(app) {
  const s = app.state.snap,
    c = s?.control,
    m = app.measurements() ?? {},
    st = c?.settings ?? {},
    signals = c?.signals ?? ['power', 'hr', 'temp'];
  // Wirksame Schwellen (nach Raumtemperatur verschoben), sonst die eingestellten.
  const eff = c?.effectiveThresholds ?? {};
  const ts = (/** @type {'power' | 'hr' | 'temp'} */ k) =>
    thresholdKeys(SIGNALS[k], LEVELS.length).map(t => (Number.isFinite(eff[t]) ? eff[t] : st[t]));
  const top = (/** @type {'power' | 'hr' | 'temp'} */ k, d) => ts(k).at(-1) ?? d;
  const meters = {
    power: () => meter('Regelwatt', 'W', m.rulePower, 0, Math.max(150, top('power', 250) * 1.3), ts('power')),
    hr: () => meter('Puls', 'bpm', m.heartRate, 80, Math.max(170, top('hr', 170) + 15), ts('hr')),
    temp: () =>
      meter(
        'Raumtemperatur',
        '°C',
        m.temperature,
        Math.min(16, (ts('temp')[0] ?? 20) - 4),
        Math.max(26, top('temp', 26) + 3),
        ts('temp'),
        1,
      ),
  };
  $('#cMeters').replaceChildren(...signals.map(k => meters[k]()));
  const fresh = c && !app.streamStale;
  setText($('#cRequested'), fresh ? stageText(c.requestedLevel) : '—');
  setText($('#cHysteresis'), fresh ? stageText(c.hysteresisTarget) : '—');
  setText($('#cTarget'), fresh ? stageText(c.simulatedLevel) : '—');
  setText($('#cLast'), fresh ? stageText(c.lastCommand) : '—');
  setText($('#cLastTime'), fresh ? lastCommandText(c) : '');
  setText($('#cSource'), fresh && c.ruleSource ? `Regelquelle: ${c.ruleSource}` : '');
  const rows = [
    ['Regelgrund', fresh ? (c.reason ?? '—') : '—'],
    ['Anpassung', fresh ? adaptText(c) : '—'],
    ['Zustand', fresh ? (c.phase ?? '—') : '—'],
    ['Simulation', fresh ? (c.dryRunStatus ?? '—') : '—'],
  ];
  const root = $('#cReason');
  if (root.children.length !== rows.length)
    root.replaceChildren(...rows.map(() => el('div', {}, el('dt'), el('dd'))));
  rows.forEach(([k, v], i) => {
    setText(root.children[i].firstChild, k);
    setText(root.children[i].lastChild, v);
  });
}

/**
 * Wie Aufwärmen und Raumtemperatur die Regel gerade verändern, in einem Satz.
 * @param {any} c Steuerzustand aus dem Snapshot
 */
export function adaptText(c) {
  const a = c?.adaptation,
    st = c?.settings ?? {};
  if (!a) return '—';
  const parts = [];
  if (Number.isFinite(st.hrWarmupMinutes) && st.hrWarmupMinutes > 0)
    parts.push(
      a.hrCounts
        ? `Puls zählt (${Math.floor(a.activeSeconds / 60)} min gefahren)`
        : `Puls zählt ab Minute ${st.hrWarmupMinutes} – noch ${Math.ceil(a.warmupLeftSeconds / 60)} min`,
    );
  if (a.roomDelta !== null && Number.isFinite(st.tempRef)) {
    const shifts = [
      a.wattShift ? `${a.wattShift > 0 ? '+' : '−'}${Math.abs(a.wattShift)} W` : null,
      a.hrShift ? `${a.hrShift > 0 ? '+' : '−'}${Math.abs(a.hrShift)} bpm` : null,
    ].filter(Boolean);
    const room =
      a.roomDelta === 0
        ? `Raum wie Bezug (${num(st.tempRef, 1)} °C)`
        : `Raum ${num(Math.abs(a.roomDelta), 1)} °C ${a.roomDelta < 0 ? 'kälter' : 'wärmer'} als ${num(st.tempRef, 1)} °C`;
    parts.push(shifts.length ? `${room}: Schwellen ${shifts.join(' / ')}` : room);
  }
  return parts.length ? parts.join(' · ') : 'aus';
}

/**
 * Zuletzt gesendet und – falls danach etwas schiefging – der fehlgeschlagene Versuch, getrennt.
 * @param {any} c Steuerzustand aus dem Snapshot
 */
export function lastCommandText(c) {
  const sent = c.lastCommandTime
    ? `${clockTime(Date.parse(c.lastCommandTime), {seconds: true})} · von der Funkstation gesendet, Lüfter meldet nichts zurück`
    : 'Noch nichts gesendet';
  const a = c.lastAttempt;
  if (!a || a.ok) return sent;
  return `${sent} · Letzter Versuch ${stageText(a.label)} um ${clockTime(Date.parse(a.at), {seconds: true})} fehlgeschlagen: ${a.error}`;
}

// ---------- Parameters ----------
function validate(key, raw) {
  const p = PARAMS[key],
    v = Number(raw);
  if (raw === '' || !Number.isFinite(v)) return 'Zahl eingeben';
  if (v < p.min || v > p.max)
    return `${num(p.min, p.step < 1 ? 1 : 0)}–${num(p.max, p.step < 1 ? 1 : 0)} ${p.unit}`;
  if (Math.abs(Math.round((v - p.min) / p.step) * p.step + p.min - v) > 1e-4)
    return `Schritt ${num(p.step, p.step < 1 ? 1 : 0)}`;
  return null;
}
function onEdit(app, key, input) {
  const current = app.state.snap?.control?.settings?.[key];
  const v = Number(input.value);
  if (input.value !== '' && Number.isFinite(v) && v === current) dirty.delete(key);
  else dirty.set(key, input.value);
  const err = validate(key, input.value);
  input.setAttribute('aria-invalid', String(Boolean(err) && dirty.has(key)));
  input.closest('.param-cell,.param-field').classList.toggle('is-dirty', dirty.has(key));
  updateParamButtons(app);
}
function updateParamButtons(app) {
  const invalid = [...dirty].some(([k, v]) => validate(k, v));
  $('#cParamsSave').disabled = busy || !dirty.size || invalid || Boolean(gate(app).all);
  $('#cParamsReset').disabled = !dirty.size;
}
function renderParams(app, force = false) {
  const c = app.state.snap?.control,
    st = c?.settings ?? {},
    g = gate(app);
  for (const [key] of Object.entries(PARAMS)) {
    const input = $(`#param-${key}`);
    if (!input) continue;
    input.disabled = Boolean(g.all);
    if (force || (!dirty.has(key) && document.activeElement !== input)) {
      input.value = Number.isFinite(st[key]) ? String(st[key]) : '';
      if (force) {
        input.removeAttribute('aria-invalid');
        input.closest('.param-cell,.param-field').classList.remove('is-dirty');
      }
    }
  }
  setText(
    $('#cParamsLock'),
    g.all
      ? 'Gesperrt: keine Steuerdaten'
      : 'Gespeichert in SMART RAD, gilt sofort – auch bei laufender Automatik',
  );
  updateParamButtons(app);
}
async function saveParams(app) {
  /** @type {Record<string, number>} */
  const current = app.state.snap?.control?.settings ?? {};
  /** @type {Record<string, number>} */
  const changes = {};
  for (const [k, v] of dirty) {
    const err = validate(k, v);
    if (err) {
      feedback($('#cParamsFeedback'), `${PARAMS[k].label}: ${err}`, 'crit');
      return;
    }
    changes[k] = Number(v);
  }
  const plan = orderSettingWrites(changes, current, CHAINS, LEVELS);
  if (plan.error) {
    feedback($('#cParamsFeedback'), plan.error, 'crit');
    return;
  }
  busy = true;
  updateParamButtons(app);
  const saved = [];
  try {
    for (const key of plan.order) {
      feedback($('#cParamsFeedback'), `Speichere ${PARAMS[key].label} …`);
      await api.post('/api/settings', {key, value: changes[key]});
      saved.push(key);
      dirty.delete(key);
    }
    feedback($('#cParamsFeedback'), `Gespeichert: ${saved.map(k => PARAMS[k].label).join(', ')}`, 'ok');
    app.logEvent(`Regelparameter geändert: ${saved.map(k => PARAMS[k].label).join(', ')}`);
  } catch (e) {
    feedback(
      $('#cParamsFeedback'),
      `${saved.length ? `Gespeichert: ${saved.map(k => PARAMS[k].label).join(', ')}. ` : ''}Fehler: ${e.message}`,
      'crit',
    );
  } finally {
    busy = false;
    for (const k of saved) {
      const i = $(`#param-${k}`);
      i?.closest('.param-cell,.param-field')?.classList.remove('is-dirty');
    }
    updateParamButtons(app);
    app.refreshActivity();
  }
}

// ---------- Log ----------
function renderLog(app) {
  const items = app.state.activity ?? [];
  $('#cLog').replaceChildren(
    ...(items.length
      ? items.slice(0, 30).map(i => {
          const label = i.action.startsWith('Einstellung ')
            ? `Parameter ${PARAMS[i.action.slice(12)]?.label ?? i.action.slice(12)}`
            : actionLabel(i.action);
          return el(
            'li',
            {data: {tone: /^Fehler/.test(i.status) ? 'crit' : ''}},
            el('time', {text: clockTime(Date.parse(i.at), {seconds: true})}),
            el('div', {}, el('div', {text: label}), el('div', {class: 'log-status', text: i.status})),
          );
        })
      : [el('li', {class: 'empty', text: 'Noch keine Steueraktionen seit dem Serverstart.'})]),
  );
}
