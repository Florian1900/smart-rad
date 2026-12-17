// @ts-check
// 4.0: Bausteine der Einstellungsseiten. Jede Seite baut aus diesen Teilen, damit alle gleich aussehen und
// am Fire TV gleich bedienbar sind (Segment-Knöpfe statt <select>, Schalter mit Enter, data-k für den Fokus).
import {h, text, data} from '../../dom.js';
import {icon} from '../../ui.js';

/**
 * Abschnitt mit kleiner Überschrift, optionaler Meta-Zeile rechts und Inhalt.
 * @param {string} title
 * @param {{meta?: string, k?: string}} [opts]
 */
export function section(title, {meta = '', k} = {}) {
  const metaNode = h('span.set-meta', null, meta);
  const body = h('div.set-body');
  const node = h(
    'section.set-sec',
    {data: k ? {sec: k} : {}},
    h('header.section-head', null, h('h2', null, title), metaNode),
    body,
  );
  return {node, body, meta: (/** @type {string} */ m) => text(metaNode, m)};
}

/**
 * Rückmeldezeile (role=status). Erfolg verschwindet nach 6 s, Fehler bleiben stehen.
 */
export function status() {
  const node = h('p.feedback', {attrs: {role: 'status', 'aria-live': 'polite'}});
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  return {
    node,
    /** @param {string} msg @param {'' | 'ok' | 'warn' | 'crit'} [tone] */
    set(msg, tone = '') {
      clearTimeout(timer);
      text(node, msg);
      data(node, 'tone', tone || null);
      if (tone === 'ok')
        timer = setTimeout(() => {
          text(node, '');
          data(node, 'tone', null);
        }, 6000);
    },
  };
}

/**
 * Knopf mit Symbol und Text.
 * @param {string} label
 * @param {{icon?: string, cls?: string, k?: string, onclick?: () => void, disabled?: boolean}} [opts]
 */
export function button(label, {icon: ic, cls = '', k, onclick, disabled = false} = {}) {
  return /** @type {HTMLButtonElement} */ (
    h(
      `button.btn${cls}`,
      {type: 'button', disabled, data: k ? {k} : {}, onclick},
      ic ? icon(ic) : null,
      h('span', null, label),
    )
  );
}

/** @param {Event} e Klicks auf gesperrte Knöpfe schlucken (vor dem eigenen Handler, auch Absenden). */
function swallowLocked(e) {
  if (/** @type {HTMLElement} */ (e.currentTarget).getAttribute('aria-disabled') === 'true') {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}
const guarded = new WeakSet();

/**
 * Knopf sperren, ohne ihn aus der Fokusreihenfolge zu nehmen (aria-disabled statt disabled): Am Fire TV
 * bliebe der Fokus sonst nirgends stehen. Klicks auf den gesperrten Knopf werden geschluckt.
 * @param {HTMLElement} btn
 * @param {boolean} on
 */
export function lock(btn, on) {
  if (!guarded.has(btn)) {
    btn.addEventListener('click', swallowLocked, true);
    guarded.add(btn);
  }
  if (on) btn.setAttribute('aria-disabled', 'true');
  else btn.removeAttribute('aria-disabled');
}
/** @param {HTMLElement} btn */
export const isLocked = btn => btn.getAttribute('aria-disabled') === 'true';

/**
 * Führt eine asynchrone Aktion aus, sperrt dabei die Knöpfe (fokussierbar, siehe lock) und meldet Fehler
 * in der Statuszeile.
 * @template T
 * @param {HTMLElement[]} buttons
 * @param {{set: (msg: string, tone?: any) => void} | null} st
 * @param {() => Promise<T>} fn
 * @returns {Promise<T | undefined>}
 */
export async function run(buttons, st, fn) {
  const was = buttons.map(isLocked);
  for (const b of buttons) lock(b, true);
  try {
    return await fn();
  } catch (e) {
    st?.set(e instanceof Error ? e.message : String(e), 'crit');
    return undefined;
  } finally {
    buttons.forEach((b, i) => lock(b, was[i]));
  }
}

/**
 * Umschalter mit 2–6 Möglichkeiten als Knöpfe (am TV per Pfeil und OK bedienbar, kein <select>).
 * Kurze Beschriftung; Erklärung gern als title. value '' = keine Möglichkeit gewählt.
 * @param {string} label für Screenreader
 * @param {{value: string, label: string, title?: string}[]} options
 * @param {{value: string, k: string, onChange: (v: string) => void | Promise<void>}} opts
 */
export function segmented(label, options, {value, k, onChange}) {
  let current = value;
  const node = h('div.seg', {attrs: {role: 'group', 'aria-label': label}});
  const buttons = options.map(
    o =>
      /** @type {HTMLButtonElement} */ (
        h(
          'button',
          {
            type: 'button',
            data: {k: `${k}-${o.value}`, v: o.value},
            attrs: {'aria-pressed': String(o.value === current), title: o.title},
            onclick: () => {
              if (o.value !== current) void onChange(o.value);
            },
          },
          o.label,
        )
      ),
  );
  node.append(...buttons);
  return {
    node,
    /** @param {string} v */
    set(v) {
      current = v;
      for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.v === v));
    },
    /** @param {boolean} off */
    disable(off) {
      for (const b of buttons) b.disabled = off;
    },
  };
}

/**
 * Zeile mit Titel, Unterzeile und Schalter. onChange liefert true bei Erfolg, sonst springt der Schalter zurück.
 * @param {{title: string, sub?: string, k: string, checked: boolean, onChange: (on: boolean) => Promise<boolean> | boolean}} opts
 */
export function toggle({title, sub = '', k, checked, onChange}) {
  const input = /** @type {HTMLInputElement} */ (h('input.switch', {type: 'checkbox', checked, data: {k}}));
  const subNode = h('span.row-sub', null, sub);
  input.addEventListener('change', async () => {
    input.disabled = true;
    const ok = await onChange(input.checked);
    if (!ok) input.checked = !input.checked;
    input.disabled = false;
  });
  const node = h(
    'label.row.setting',
    null,
    h('span.row-main', null, h('span.row-title', null, title), subNode),
    input,
  );
  return {
    node,
    input,
    /** @param {boolean} on @param {boolean} [disabled] */
    set(on, disabled = false) {
      if (document.activeElement !== input && input.checked !== on) input.checked = on;
      if (!input.matches(':focus') || disabled) input.disabled = disabled;
    },
    /** @param {string} s */
    sub: s => text(subNode, s),
  };
}

/**
 * Zahlenfeld mit Grenzen. value() liefert die Zahl, null bei leerem Feld oder NaN bei ungültiger Eingabe.
 * @param {{label: string, unit?: string, min?: number, max?: number, step?: number, value?: number | null, hint?: string, k: string, optional?: boolean}} opts
 */
export function numberField({
  label,
  unit = '',
  min,
  max,
  step = 1,
  value = null,
  hint = '',
  k,
  optional = false,
}) {
  const input = /** @type {HTMLInputElement} */ (
    h('input.input.num', {
      type: 'number',
      min,
      max,
      step,
      value: value ?? '',
      data: {k},
      attrs: {id: `f-${k}`, inputmode: step < 1 ? 'decimal' : 'numeric'},
    })
  );
  const err = h('small.field-err', {attrs: {id: `e-${k}`}});
  input.setAttribute('aria-describedby', `e-${k}`);
  const node = h(
    'label.field',
    {attrs: {for: `f-${k}`}},
    h('span', null, label, unit ? h('small', null, ` (${unit})`) : null),
    input,
    hint ? h('small', null, hint) : null,
    err,
  );
  return {
    node,
    input,
    value() {
      const raw = input.value.trim().replace(',', '.');
      if (raw === '') return optional ? null : NaN;
      const n = Number(raw);
      if (!Number.isFinite(n)) return NaN;
      if ((min !== undefined && n < min) || (max !== undefined && n > max)) return NaN;
      if (step >= 1 && !Number.isInteger(n)) return NaN;
      return n;
    },
    /** Fehlertext setzen (null: gültig). @param {string | null} msg */
    invalid(msg) {
      text(err, msg ?? '');
      if (msg) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    },
    /** Wert setzen, aber nicht während der Nutzer tippt. @param {number | null} v */
    set(v) {
      if (document.activeElement !== input) input.value = v === null || v === undefined ? '' : String(v);
    },
  };
}

/**
 * Schlüssel-Wert-Liste („Modus: Automatik“).
 * @param {Array<[string, any]>} rows
 */
export const kv = rows =>
  h(
    'dl.kv',
    null,
    rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v ?? '—')]),
  );

/**
 * Hinweis mit Ton.
 * @param {string | Node | Array<string | Node>} content
 * @param {'' | 'info' | 'ok' | 'warn' | 'crit'} [tone]
 */
export const note = (content, tone = '') =>
  h(
    'div.note',
    {data: tone ? {tone} : {}},
    tone === 'warn' || tone === 'crit' ? icon('alert') : null,
    h('div', null, content),
  );
