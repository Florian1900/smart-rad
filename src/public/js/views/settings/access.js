// @ts-check
// 4.0: Zugang – Sperren und Version. Auf breiten Bildschirmen auch der Überblick neben der Liste.
import {h, text} from '../../dom.js';
import {section, button, kv} from './kit.js';

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  const lock = section('Zugang');
  const lockBtn = button('Jetzt sperren', {
    icon: 'lock',
    cls: '.lg',
    k: 'lock',
    onclick: () => ctx.session.lock(),
  });
  lockBtn.title = 'Meldet diesen Browser ab (sonst bleibt die Anmeldung 30 Tage gültig)';
  lock.body.append(h('div.btn-row', null, lockBtn));

  const about = section('Über SMART RAD');
  const version = h('span.num');
  const live = h('span');
  about.body.append(
    kv([
      ['Version', version],
      ['Live-Daten', live],
    ]),
  );

  function render() {
    text(version, ctx.st.snap?.version ?? ctx.st.version ?? '—');
    text(live, !ctx.st.snap ? 'noch keine' : ctx.stale ? 'unterbrochen' : 'verbunden');
  }
  render();
  const off = ctx.store.on(['state'], render);
  host.append(lock.node, about.node);
  return {unmount: off};
}
