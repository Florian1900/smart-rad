// @ts-check
// 4.0: Ansicht „Fahren“ – Platzhalter im Fundament, wird in der nächsten Phase gebaut.
import {h} from '../dom.js';

/**
 * @param {HTMLElement} main
 * @param {any} _ctx
 * @param {import('../nav.js').Route} _route
 */
export function mount(main, _ctx, _route) {
  main.append(h('p.placeholder', null, 'Fahren – folgt'));
  return {unmount() {}};
}
