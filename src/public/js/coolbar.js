// @ts-check
// 3.4: Kühlleiste für Fahrbildschirm und Race/TV-Cockpit – Stufe, Kühlbedarf, Erklärsatz, Countdown,
// Aufwärmen mit „Jetzt Kühlung anfordern“, Empfehlung (Power nur per Klick), Komfort, Boost, Schnellstart.
// Entscheidungen trifft der Server; hier wird nur angezeigt und nachgefragt.
import {coolbarView} from './core.js';
import {$$, el, api, confirmDialog, setText, feedback} from './ui.js';

let busy = false;

/** @param {any} app */
export function init(app) {
  for (const host of $$('[data-coolbar]')) build(host);
  document.addEventListener('click', e => {
    const b = /** @type {HTMLElement} */ (e.target).closest('[data-cool],[data-quick]');
    if (!(b instanceof HTMLButtonElement) || b.disabled) return;
    if (b.dataset.quick) quickStart(app, b.dataset.quick === 'on');
    else perform(app, /** @type {string} */ (b.dataset.cool));
  });
}

/** @param {HTMLElement} host */
function build(host) {
  const btn = (/** @type {string} */ action, /** @type {string} */ text, cls = 'btn-secondary') =>
    el('button', {type: 'button', class: `btn ${cls}`, data: {cool: action}, text});
  host.replaceChildren(
    el(
      'div',
      {class: 'cb-main'},
      el(
        'div',
        {class: 'cb-stage'},
        el('span', {class: 'cb-stage-num', data: {cb: 'stage'}}),
        el('small', {data: {cb: 'note'}}),
      ),
      el(
        'div',
        {class: 'cb-text'},
        el('div', {class: 'cb-bar', attrs: {'aria-hidden': 'true'}}, el('span', {data: {cb: 'bar'}})),
        el('p', {class: 'cb-reason', data: {cb: 'reason'}}),
        el('p', {class: 'cb-meta', data: {cb: 'meta'}}),
      ),
    ),
    el(
      'div',
      {class: 'cb-reco', data: {cb: 'reco'}, attrs: {role: 'status'}},
      el('strong', {data: {cb: 'recoText'}}),
      el('button', {type: 'button', class: 'btn btn-primary btn-lg', data: {cb: 'recoBtn', cool: ''}}),
    ),
    el(
      'div',
      {class: 'cb-actions', attrs: {role: 'group', 'aria-label': 'Kühlung'}},
      btn('cooling_now', 'Jetzt Kühlung anfordern', 'btn-primary'),
      btn('comfort_cold', 'Zu kalt'),
      btn('comfort_ok', 'Passt'),
      btn('comfort_warm', 'Zu warm'),
      btn('boost_start', 'Boost', 'btn-warn'),
      btn('boost_stop', 'Boost abbrechen'),
    ),
  );
}

/** @param {any} app */
export function render(app) {
  const v = coolbarView(app.state.snap?.control, app.state.snap?.hardware?.fan?.present !== false);
  for (const host of $$('[data-coolbar]')) {
    host.hidden = !v;
    if (!v) continue;
    const q = (/** @type {string} */ k) =>
      /** @type {HTMLElement} */ (host.querySelector(`[data-cb="${k}"]`));
    host.dataset.tone = v.tone;
    setText(q('stage'), v.stage);
    setText(q('note'), v.note);
    q('bar').style.setProperty('--w', `${v.bar}%`);
    q('bar').parentElement.hidden = v.bar === null;
    setText(q('reason'), v.reason);
    setText(q('meta'), v.meta);
    q('reco').hidden = !v.recommendation;
    if (v.recommendation) {
      setText(q('recoText'), v.recommendation.text);
      setText(q('recoBtn'), v.recommendation.label);
      q('recoBtn').dataset.cool = v.recommendation.action;
    }
    for (const b of host.querySelectorAll('[data-cool]')) {
      const a = /** @type {HTMLElement} */ (b).dataset.cool ?? '';
      if (b === q('recoBtn')) continue;
      /** @type {HTMLElement} */ (b).hidden = !v.show.includes(a);
      /** @type {HTMLButtonElement} */ (b).disabled = busy;
    }
    const stop = host.querySelector('[data-cool="boost_stop"]');
    if (stop && v.boostLeft > 0) setText(stop, `Boost abbrechen (${v.boostLeft} s)`);
  }
  const quick = $$('[data-quick-start]');
  const canQuick = Boolean(app.state.snap?.control?.canArm?.ok) && !app.state.active;
  for (const q of quick) q.hidden = !canQuick;
}

/**
 * @param {any} app
 * @param {string} action
 */
async function perform(app, action) {
  if (busy || !action) return;
  const c = app.state.snap?.control;
  let confirm = '';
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
  if (action === 'boost_start' && c?.smart?.fanPower !== 'an') {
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
  busy = true;
  render(app);
  try {
    const r = await api.post('/api/action', {action, confirm});
    app.logEvent(r.message ?? action, 'ok');
  } catch (e) {
    app.logEvent(e.message, 'crit');
  } finally {
    busy = false;
    render(app);
  }
}

/**
 * Schnellstart: Aufzeichnung starten und die Automatik bewusst freigeben (eine Bestätigung für beides).
 * @param {any} app
 * @param {boolean} fanOn
 */
async function quickStart(app, fanOn) {
  if (busy) return;
  const smart = app.state.snap?.control?.algorithm === 'smart';
  if (!fanOn && !smart) {
    app.logEvent('Mit ausgeschaltetem Lüfter startet nur Smart Auto – bitte Lüfter einschalten.', 'warn');
    return;
  }
  const ok = await confirmDialog({
    title: 'Schnellstart?',
    tone: 'warn',
    confirmLabel: 'Training und Automatik starten',
    body: [
      `Startet die Aufzeichnung und gibt ${smart ? 'Smart Auto' : 'die Automatik'} frei.`,
      [
        fanOn
          ? 'Der Lüfter ist eingeschaltet.'
          : 'Der Lüfter ist aus – Aufwärmen ohne Wind, Einschalten nur per Klick.',
        'Du trainierst gerade und beaufsichtigst den Lüfter.',
      ],
    ],
    acknowledge: 'Ich bin anwesend und habe den Lüfter im Blick.',
  });
  if (!ok) return;
  busy = true;
  const say = (/** @type {string} */ text, /** @type {string} */ tone) => {
    for (const n of $$('[data-feedback="session"]')) feedback(n, text, tone);
    app.logEvent(text, tone);
  };
  let armed = false;
  try {
    await api.post('/api/action', {action: 'auto_start', confirm: fanOn ? 'FAN_ON' : 'FAN_OFF'});
    armed = true;
    const r = await api.post('/api/workouts/start', {title: 'Indoor Cycling'});
    app.state.active = r.workout;
    say(`Schnellstart: ${r.workout.title} · ${smart ? 'Smart Auto' : 'Automatik'} läuft`, 'ok');
    await app.refreshWorkouts();
  } catch (e) {
    // Halb gestartet: Automatik wieder stoppen, damit nichts ohne Aufzeichnung regelt.
    if (armed) await api.post('/api/action', {action: 'auto_stop'}).catch(() => {});
    say(`Schnellstart fehlgeschlagen: ${e.message}${armed ? ' – Automatik wieder gestoppt' : ''}`, 'crit');
  } finally {
    busy = false;
    render(app);
  }
}
