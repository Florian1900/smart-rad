// @ts-check
// 4.0: Probleme und Abhilfe. Oben, was der Browser sieht (Strom, Aufzeichnung, Geräte), darunter die
// Diagnose des Servers mit Ursache und „Was tun?“. Die Pille in der Statuszeile führt hierher.
import {h, rebuild} from '../../dom.js';
import {icon} from '../../ui.js';
import {problemList} from '../../settings-model.js';
import {section} from './kit.js';

const TONE_TEXT = {crit: 'Fehler', warn: 'Störung', info: 'Hinweis'};

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  const sec = section('Jetzt');
  const list = h('div.set-problems');
  sec.body.append(list);
  /** Aufgeklappte Abhilfen bleiben beim Aktualisieren offen. */
  const opened = new Set();

  function render() {
    const items = problemList(ctx.issues(), ctx.stale ? [] : (ctx.st.snap?.diagnosis ?? []), ctx.stale);
    const key = JSON.stringify(items.map(p => [p.id, p.tone, p.title, p.detail, p.fixes.length]));
    rebuild(list, key, () =>
      items.length
        ? items.map(p => {
            const fixes = p.fixes.length
              ? h(
                  'details.more.set-fixes',
                  {open: opened.has(p.id) || p.tone === 'crit' || items.length === 1},
                  h('summary', {data: {k: `fix-${p.id}`}}, icon('chevron'), 'Was tun?'),
                  h(
                    'ol',
                    null,
                    p.fixes.map(f => h('li', null, f)),
                  ),
                )
              : null;
            fixes?.addEventListener('toggle', () => {
              if (/** @type {HTMLDetailsElement} */ (fixes).open) opened.add(p.id);
              else opened.delete(p.id);
            });
            return h(
              'article.set-problem',
              {data: {tone: p.tone}},
              h(
                'header.set-problem-head',
                null,
                h('i.dot', {attrs: {'aria-hidden': 'true'}}),
                h('span.set-problem-tone', null, TONE_TEXT[p.tone] ?? ''),
                h('strong', null, p.title),
              ),
              p.detail ? h('p.set-text', null, p.detail) : null,
              fixes,
            );
          })
        : h('div.note', {data: {tone: 'ok'}}, icon('check'), h('div', null, 'Keine Probleme erkannt.')),
    );
  }
  render();
  const off = ctx.store.on(['state', 'workouts'], render);
  host.append(sec.node);
  return {unmount: off};
}
