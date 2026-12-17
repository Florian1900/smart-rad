// @ts-check
// 4.0: kleine DOM-Bausteine ohne innerHTML. h('div.klasse', {…}, kinder) baut, swap() ersetzt Kinder,
// text() setzt Text nur bei Änderung (Fire TV: jede DOM-Schreibung kostet).
import {el} from './ui.js';

/**
 * h('button.btn.primary', {type: 'button', onclick}, 'Start'). Klassen per Punkt im Tag-Namen; sonst wie el().
 * @param {string} tag
 * @param {Record<string, any> | null} [props]
 * @param {...any} children
 * @returns {HTMLElement}
 */
export function h(tag, props = null, ...children) {
  const [name, ...classes] = tag.split('.');
  const p = {...(props ?? {})};
  if (classes.length) p.class = [classes.join(' '), p.class].filter(Boolean).join(' ');
  return el(name || 'div', p, ...children);
}

/**
 * Kinder eines Knotens ersetzen.
 * @param {Element | null} node
 * @param {...any} children
 */
export function swap(node, ...children) {
  if (!node) return;
  node.replaceChildren(
    ...children
      .flat()
      .filter(c => c !== null && c !== undefined && c !== false)
      .map(c => (c instanceof Node ? c : document.createTextNode(String(c)))),
  );
}

/**
 * Text nur schreiben, wenn er sich ändert.
 * @param {Element | null} node
 * @param {string} value
 */
export function text(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
}

/**
 * data-Attribut nur bei Änderung setzen (null entfernt es).
 * @param {HTMLElement | null} node
 * @param {string} key
 * @param {string | number | boolean | null} value
 */
export function data(node, key, value) {
  if (!node) return;
  if (value === null) {
    if (key in node.dataset) delete node.dataset[key];
  } else if (node.dataset[key] !== String(value)) node.dataset[key] = String(value);
}

/**
 * Sichtbarkeit umschalten (hidden-Attribut), nur bei Änderung.
 * @param {HTMLElement | null} node
 * @param {boolean} visible
 */
export function show(node, visible) {
  if (node && node.hidden === visible) node.hidden = !visible;
}

/**
 * Inhalt nur neu bauen, wenn sich der Schlüssel ändert. Der Fokus bleibt auf dem Element mit gleichem
 * data-k (Steuerkreuz am Fire TV: sonst springt der Fokus bei jedem neuen Stand an den Seitenanfang).
 * @param {HTMLElement | null} host
 * @param {string} key
 * @param {() => any} build liefert die neuen Kinder
 * @returns {boolean} true, wenn neu gebaut wurde
 */
export function rebuild(host, key, build) {
  if (!host || host.dataset.key === key) return false;
  host.dataset.key = key;
  const active = document.activeElement;
  const k = active instanceof HTMLElement && host.contains(active) ? active.dataset.k : undefined;
  swap(host, build());
  if (k !== undefined) {
    const again = /** @type {HTMLElement | null} */ (host.querySelector(`[data-k="${CSS.escape(k)}"]`));
    (again ?? host.closest('[tabindex]') ?? null)?.focus?.({preventScroll: true});
  }
  return true;
}

/**
 * Zahl + leise Einheit: „245 W“.
 * @param {string} value
 * @param {string} [unit]
 */
export const vu = (value, unit) => [value, unit ? h('small.unit', null, unit) : null];
