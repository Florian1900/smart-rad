// @ts-check
// 4.0: Protokoll – Ereignisse dieses Browsers seit dem Laden der Seite (Verbindung, Aufzeichnung, Kühlung,
// Einstellungen). Das Steuerprotokoll des Servers steht unter Regelung.
import {h, rebuild} from '../../dom.js';
import {eventRows} from '../../settings-model.js';
import {section} from './kit.js';

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  const sec = section('Ereignisse', {meta: 'nur dieser Browser'});
  const list = h('ol.set-events');
  sec.body.append(list);
  function render() {
    const rows = eventRows(ctx.st.events);
    rebuild(list, `${rows.length}|${rows[0]?.time ?? ''}|${rows[0]?.text ?? ''}`, () =>
      rows.length
        ? rows.map(r =>
            h(
              'li',
              {data: r.tone ? {tone: r.tone} : {}},
              h('time.num', null, r.time),
              h('span', null, r.text),
            ),
          )
        : h('li.empty', null, 'Noch keine Ereignisse seit dem Laden der Seite.'),
    );
  }
  render();
  const off = ctx.store.on(['events'], render);
  host.append(sec.node);
  return {unmount: off};
}
