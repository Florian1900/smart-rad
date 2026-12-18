// @ts-check
// 4.2: FTP-Karte (Schätzung, Vorschlag, Verlauf) und Anzeige des geführten FTP-Tests.
// Rechnung und Entscheidungen liegen beim Server (src/ftp.js, src/ftp-test.js); hier wird nur angezeigt.
import {ftpCardView, ftpTestView} from '../core.js';
import {icon} from '../ui.js';
import {h, text, data, show, swap} from '../dom.js';

/** @typedef {import('../../app.js').Ctx} Ctx */

/**
 * @param {Ctx} ctx
 * @param {{compact?: boolean}} [opts] compact: nur sichtbar, wenn es etwas zu entscheiden gibt (Fahren)
 */
export function ftpCard(ctx, {compact = false} = {}) {
  const value = h('b.num');
  const estimate = h('span.ftp-est');
  const head = h(
    'p.ftp-head',
    null,
    h('span.metric-label', null, 'FTP'),
    value,
    h('small.unit', null, 'W'),
    estimate,
  );
  // Quelle der Schätzung als eigene Zeile (Handy und Fernseher haben keinen Tooltip)
  const src = h('p.ftp-src.faint');
  const propText = h('p.ftp-prop-text');
  const propWhy = h('p.ftp-prop-why.faint');
  const accept = /** @type {HTMLButtonElement} */ (
    h('button.btn.primary', {type: 'button', data: {k: 'ftp-accept'}}, icon('check'), h('span'))
  );
  const later = /** @type {HTMLButtonElement} */ (
    h('button.btn.ghost', {type: 'button', data: {k: 'ftp-dismiss'}}, 'Nicht jetzt')
  );
  const prop = h('div.ftp-prop', null, propText, propWhy, h('div.btn-row', null, accept, later));
  const stale = h('p.ftp-stale');
  const hist = h('ol.ftp-hist', {attrs: {'aria-label': 'FTP-Verlauf'}});
  const node = h(
    'section.ftp-card',
    {attrs: {'aria-label': 'FTP'}},
    head,
    compact ? null : src,
    prop,
    stale,
    compact ? null : hist,
  );
  let watts = 0;
  let key = '';
  accept.addEventListener('click', () => decide('accept'));
  later.addEventListener('click', () => decide('dismiss'));
  async function decide(/** @type {'accept' | 'dismiss'} */ what) {
    accept.disabled = later.disabled = true;
    try {
      await ctx.session.ftpDecide(what, watts);
    } finally {
      accept.disabled = later.disabled = false;
    }
  }
  function render() {
    const v = ftpCardView(ctx.st.ftp);
    const k = JSON.stringify(v);
    if (k === key) return;
    key = k;
    show(node, Boolean(v) && (!compact || Boolean(v?.proposal || v?.stale)));
    if (!v) return;
    text(value, String(v.ftp));
    text(estimate, v.estimate ?? '');
    estimate.title = v.source ?? '';
    // Ohne Vorschlag steht die Quelle unter dem Wert; mit Vorschlag steht sie dort (why)
    show(src, Boolean(v.source) && v.proposal === null);
    text(src, v.source ?? '');
    show(prop, v.proposal !== null);
    if (v.proposal) {
      watts = v.proposal.watts;
      data(prop, 'kind', v.proposal.kind);
      text(propText, v.proposal.text);
      text(propWhy, v.proposal.why);
      text(/** @type {Element} */ (accept.lastChild), v.proposal.accept);
    }
    show(stale, v.stale !== null && v.proposal === null);
    text(stale, v.stale ?? '');
    show(hist, v.history.length > 1);
    swap(
      hist,
      v.history.map(r =>
        h(
          'li',
          null,
          h('span.faint', null, r.date),
          h('b.num', null, r.watts),
          h('span.faint', null, r.source),
        ),
      ),
    );
  }
  return {node, render};
}

/**
 * Laufender FTP-Test: Phase, Restzeit, Hinweis, Ergebnis; Abbrechen lässt die Fahrt weiterlaufen.
 * @param {Ctx} ctx
 */
export function ftpTestBanner(ctx) {
  const step = h('span.ftp-test-step.num');
  const label = h('b.ftp-test-label');
  const sub = h('span.ftp-test-sub');
  const left = h('span.ftp-test-left.num');
  const hint = h('p.ftp-test-hint');
  const next = h('p.ftp-test-next.faint');
  let done = false;
  const cancel = h(
    'button.btn.icon-btn.ghost',
    {
      type: 'button',
      data: {k: 'ftp-test-cancel'},
      attrs: {'aria-label': 'FTP-Test abbrechen', title: 'FTP-Test abbrechen'},
      onclick: () => ctx.session.ftpTestCancel(done),
    },
    icon('close'),
  );
  const node = h(
    'section.ftp-test',
    {attrs: {'aria-label': 'FTP-Test', 'aria-live': 'polite'}},
    h('p.ftp-test-top', null, h('span.metric-label', null, 'FTP-Test ', step), cancel),
    h('p.ftp-test-line', null, label, sub, left),
    hint,
    next,
  );
  function render() {
    const v = ftpTestView(ctx.st.snap?.training?.ftpTest);
    show(node, v !== null);
    if (!v) return;
    data(node, 'tone', v.tone);
    // Nach dem Ergebnis schließt × nur die Anzeige (ohne Rückfrage); vorher bricht es den Test ab.
    done = v.result !== null;
    const what = done ? 'Anzeige schließen' : 'FTP-Test abbrechen';
    if (cancel.title !== what) {
      cancel.title = what;
      cancel.setAttribute('aria-label', what);
    }
    text(step, v.step);
    text(label, v.label);
    text(sub, v.sub ?? '');
    text(left, v.left);
    text(hint, v.result ?? v.hint);
    text(next, v.result ? '' : (v.next ?? ''));
  }
  return {node, render};
}
