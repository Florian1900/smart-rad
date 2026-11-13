// @ts-check
// Probleme und Abhilfe: zeigt die Verbindungsdiagnose des Servers (snapshot.diagnosis).
import {el} from './ui.js';

const TONE_TEXT = {crit: 'Fehler', warn: 'Störung', info: 'Hinweis'};

/**
 * @typedef {{id: string, tone: 'crit' | 'warn' | 'info', device: string, title: string, detail: string,
 *   fixes: string[]}} Problem
 */

/**
 * Probleme als Liste. Jede Zeile: Titel, Ursache und – aufklappbar – was man tun kann.
 * @param {Problem[]} problems
 * @param {{open?: boolean}} [options] open: Abhilfe gleich aufgeklappt
 */
export function problemNodes(problems, {open = false} = {}) {
  return problems.map(p =>
    el(
      'article',
      {class: 'diag-item', data: {tone: p.tone, id: p.id}},
      el(
        'div',
        {class: 'diag-head'},
        el('span', {class: 'dot', attrs: {'aria-hidden': 'true'}}),
        el('span', {class: 'diag-tone', text: TONE_TEXT[p.tone] ?? ''}),
        el('strong', {class: 'diag-title', text: p.title}),
      ),
      el('p', {class: 'diag-detail', text: p.detail}),
      p.fixes?.length
        ? el(
            'details',
            {class: 'diag-fixes', attrs: open ? {open: ''} : {}},
            el('summary', {text: 'Was tun?'}),
            el('ol', {}, ...p.fixes.map(f => el('li', {text: f}))),
          )
        : null,
    ),
  );
}

/**
 * Füllt einen Container; die aufgeklappten Abhilfen bleiben beim Aktualisieren offen.
 * @param {HTMLElement} root
 * @param {Problem[]} problems
 * @param {{open?: boolean, empty?: string}} [options]
 */
export function renderProblems(root, problems, {open = false, empty = ''} = {}) {
  const key = JSON.stringify(problems.map(p => [p.id, p.tone, p.title, p.detail]));
  if (root.dataset.key === key) return;
  const opened = new Set(
    [...root.querySelectorAll('.diag-item')]
      .filter(n => n.querySelector('details')?.open)
      .map(n => /** @type {HTMLElement} */ (n).dataset.id),
  );
  root.dataset.key = key;
  const nodes = problemNodes(problems, {open});
  for (const n of nodes) {
    const d = n.querySelector('details');
    if (d && opened.has(n.dataset.id)) d.open = true;
  }
  root.replaceChildren(
    ...(nodes.length ? nodes : empty ? [el('p', {class: 'diag-empty', text: empty})] : []),
  );
  root.hidden = !nodes.length && !empty;
}
