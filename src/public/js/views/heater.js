// @ts-check
// 4.3: Karte „Hütte vorheizen“ (Fahren, bereit) und kurze Zeile in der Kühlleiste während der Fahrt.
// Entscheidungen und Sicherheitsnetz liegen beim Server (src/heater.js); hier wird nur angezeigt und bedient.
import {heaterView, nextClockTime, num} from '../core.js';
import {icon, prefs} from '../ui.js';
import {h, text, data, show} from '../dom.js';

/** @typedef {import('../../app.js').Ctx} Ctx */

const STEP = 0.5;
const MIN_C = 8;
const MAX_C = 22;

/**
 * @param {Ctx} ctx
 */
export function heaterCard(ctx) {
  const state = h('span.pill.heat-state');
  const line = h('p.heat-line.num');
  const when = h('p.heat-when');
  const energy = h('p.heat-energy.faint');
  const last = h('p.heat-last');
  const err = h('p.heat-err');
  const value = h('output.heat-target.num', {attrs: {'aria-live': 'polite'}});
  /** Vom Nutzer gewähltes Ziel, solange nicht vorgeheizt wird (sonst gilt das Ziel des Servers). */
  let chosen = /** @type {number | null} */ (null);
  /** Neues Ziel während des Vorheizens, bis der Server es bestätigt. */
  let pending = /** @type {number | null} */ (null);
  let serverTarget = 15;
  const shown = () => pending ?? (active ? serverTarget : (chosen ?? serverTarget));
  const minus = /** @type {HTMLButtonElement} */ (
    h(
      'button.btn.icon-btn',
      {type: 'button', data: {k: 'heat-minus'}, attrs: {'aria-label': 'Ziel kälter'}},
      icon('minus'),
    )
  );
  const plus = /** @type {HTMLButtonElement} */ (
    h(
      'button.btn.icon-btn',
      {type: 'button', data: {k: 'heat-plus'}, attrs: {'aria-label': 'Ziel wärmer'}},
      icon('plus'),
    )
  );
  const stepper = h(
    'div.heat-stepper',
    {attrs: {role: 'group', 'aria-label': 'Zieltemperatur'}},
    minus,
    value,
    plus,
  );
  const startBtn = /** @type {HTMLButtonElement} */ (
    h(
      'button.btn.primary',
      {type: 'button', data: {k: 'heat-start'}},
      icon('warm'),
      h('span', null, 'Jetzt vorheizen'),
    )
  );
  const time = /** @type {HTMLInputElement} */ (
    h('input.input.heat-time', {
      type: 'time',
      value: prefs.get('srad.heatTime', '18:00'),
      data: {k: 'heat-time'},
      attrs: {id: 'heatTime', 'aria-label': 'Warm um'},
    })
  );
  const planBtn = /** @type {HTMLButtonElement} */ (
    h('button.btn', {type: 'button', data: {k: 'heat-plan'}}, h('span', null, 'Planen'))
  );
  const plan = h('div.heat-plan', null, h('label', {attrs: {for: 'heatTime'}}, 'Warm um'), time, planBtn);
  const stopBtn = /** @type {HTMLButtonElement} */ (
    h('button.btn.danger', {type: 'button', data: {k: 'heat-stop'}}, icon('stop'), h('span', null, 'Beenden'))
  );
  const controls = h('div.heat-controls', null, stepper, startBtn, plan, stopBtn);
  const node = h(
    'section.heat-card',
    {attrs: {'aria-label': 'Hütte vorheizen'}},
    h('p.heat-top', null, h('span.metric-label', null, 'Hütte vorheizen'), state),
    line,
    when,
    energy,
    last,
    err,
    controls,
  );
  let active = false;
  let busy = false;

  /** @param {() => Promise<unknown>} fn */
  async function act(fn) {
    if (busy) return;
    busy = true;
    for (const b of [minus, plus, startBtn, planBtn, stopBtn]) b.disabled = true;
    try {
      await fn();
    } finally {
      busy = false;
      for (const b of [minus, plus, startBtn, planBtn, stopBtn]) b.disabled = false;
      render();
    }
  }
  /** @param {number} delta */
  function nudge(delta) {
    const base = shown();
    const next = Math.min(MAX_C, Math.max(MIN_C, Math.round((base + delta) / STEP) * STEP));
    if (next === base) return;
    text(value, `${num(next, 1)} °C`);
    if (!active) {
      chosen = next;
      return;
    }
    // Läuft das Vorheizen schon, gilt das neue Ziel sofort
    pending = next;
    act(async () => {
      try {
        await ctx.session.heaterStart({targetC: next});
      } finally {
        pending = null;
      }
    });
  }
  minus.addEventListener('click', () => nudge(-STEP));
  plus.addEventListener('click', () => nudge(STEP));
  /** @param {number | null} readyAt null = sofort (auch aus einem Plan heraus) */
  const begin = readyAt =>
    act(async () => {
      if (await ctx.session.heaterStart({targetC: chosen ?? undefined, readyAt})) chosen = null;
    });
  startBtn.addEventListener('click', () => begin(null));
  planBtn.addEventListener('click', () => {
    const at = nextClockTime(time.value, Date.now());
    if (at === null) {
      time.focus();
      return;
    }
    prefs.set('srad.heatTime', time.value);
    begin(at);
  });
  stopBtn.addEventListener('click', () => act(() => ctx.session.heaterStop()));

  let key = '';
  function render() {
    const v = heaterView(ctx.st.snap?.training?.heater);
    show(node, v !== null);
    if (!v) return;
    const k = JSON.stringify([v, busy]);
    if (k === key) return;
    key = k;
    active = v.active;
    serverTarget = v.target;
    text(value, `${num(shown(), 1)} °C`);
    data(node, 'tone', v.tone);
    data(node, 'phase', v.phase);
    text(state, v.state);
    data(state, 'tone', v.tone);
    text(line, v.line);
    show(when, v.when !== null);
    text(when, v.when ?? '');
    show(energy, v.energy !== null);
    text(energy, v.energy ?? '');
    show(last, v.last !== null);
    text(last, v.last?.text ?? '');
    data(last, 'tone', v.last?.tone ?? null);
    show(err, v.error !== null);
    text(err, v.error ?? '');
    show(startBtn, v.phase === 'off' || v.phase === 'planned');
    text(
      /** @type {Element} */ (startBtn.lastChild),
      v.phase === 'planned' ? 'Sofort starten' : 'Jetzt vorheizen',
    );
    show(plan, v.phase === 'off');
    show(stopBtn, v.active);
  }
  return {node, render};
}

/**
 * Kurze Zeile in der Kühlleiste, solange vorgeheizt wird (mit Beenden).
 * @param {Ctx} ctx
 */
export function heaterLine(ctx) {
  const textEl = h('span.heat-mini-text');
  const stop = h(
    'button.btn.icon-btn.ghost',
    {
      type: 'button',
      data: {k: 'heat-stop'},
      attrs: {'aria-label': 'Vorheizen beenden', title: 'Vorheizen beenden'},
      onclick: () => ctx.session.heaterStop(),
    },
    icon('close'),
  );
  const node = h('p.heat-mini', {attrs: {'aria-live': 'polite'}}, icon('warm'), textEl, stop);
  function render() {
    const v = heaterView(ctx.st.snap?.training?.heater);
    show(node, Boolean(v?.active));
    if (!v?.active) return;
    data(node, 'tone', v.tone);
    text(textEl, `Heizung: ${v.state} · ${v.line}`);
  }
  return {node, render};
}
