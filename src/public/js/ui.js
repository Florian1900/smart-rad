// @ts-check
// DOM toolkit: element builder, API client, confirmation dialog, feedback, preferences.
import {appHash} from './nav.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// el('div',{class:'x',text:'y',attrs:{role:'img'},data:{z:3},style:{'--w':40}},child...)
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'attrs')
      for (const [a, b] of Object.entries(v)) {
        if (b !== undefined && b !== null && b !== false) node.setAttribute(a, b === true ? '' : String(b));
      }
    else if (k === 'data')
      for (const [a, b] of Object.entries(v)) {
        if (b !== undefined && b !== null) node.dataset[a] = String(b);
      }
    else if (k === 'style') for (const [a, b] of Object.entries(v)) node.style.setProperty(a, String(b));
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node[k] = v;
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}
const SVG = 'http://www.w3.org/2000/svg';
export function icon(name, {solid = false} = {}) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', solid ? 'icon solid' : 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}
// Value with unit as separate, quieter text node.
export const valueUnit = (text, unit) => [text, unit ? el('small', {text: unit}) : null];
export function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

// ---------- API ----------
export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
const COMMAND_HEADERS = {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1'};
/**
 * @param {string} path
 * @param {{method?: string, body?: unknown, signal?: AbortSignal}} [options]
 */
async function request(path, {method = 'GET', body, signal} = {}) {
  let r;
  try {
    r = await fetch(path, {
      method,
      cache: 'no-store',
      credentials: 'same-origin',
      signal,
      headers: method === 'GET' ? undefined : COMMAND_HEADERS,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new ApiError('Server nicht erreichbar', 0);
  }
  if (r.status === 401) {
    // Ziel merken (TV-Lesezeichen auf #/full): die Anmeldeseite kehrt nach dem Entsperren dorthin zurück.
    location.assign(`/login${appHash(location.hash)}`);
    throw new ApiError('PIN-Anmeldung erforderlich', 401);
  }
  let data = null;
  try {
    data = await r.json();
  } catch {
    // Antwort ohne JSON-Inhalt: Fehlertext aus dem Statuscode.
  }
  if (!r.ok) throw new ApiError(data?.error || `Fehler ${r.status}`, r.status);
  return data;
}
export const api = {
  get: (path, opts) => request(path, opts),
  post: (path, body = {}) => request(path, {method: 'POST', body}),
  del: path => request(path, {method: 'DELETE'}),
};

// ---------- Feedback ----------
export function feedback(node, msg, tone = '') {
  if (!node) return;
  node.textContent = msg || '';
  if (tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
}

// ---------- Confirmation dialog ----------
/** @type {((onBack: () => void) => {close: () => void}) | null} */
let dialogHistory = null;
/**
 * Hülle (app.js): eigener Verlaufseintrag für den offenen Dialog – Zurück am TV (history.back) bricht ab,
 * statt die Seite darunter zu wechseln.
 * @param {(onBack: () => void) => {close: () => void}} fn
 */
export function setDialogHistory(fn) {
  dialogHistory = fn;
}
// Promise<boolean>. Danger/warn dialogs focus "Abbrechen" first; `acknowledge` requires a checkbox.
export function confirmDialog({
  title,
  body = [],
  confirmLabel = 'Bestätigen',
  cancelLabel = 'Abbrechen',
  tone = 'default',
  acknowledge = null,
}) {
  const d = $('#dialog');
  if (!d || typeof d.showModal !== 'function')
    return Promise.resolve(
      window.confirm(
        `${title}\n\n${[]
          .concat(body)
          .filter(x => typeof x === 'string')
          .join('\n')}`,
      ),
    );
  if (d.open) d.close('cancel');
  $('#dialogTitle').textContent = title;
  const text = $('#dialogText');
  text.replaceChildren();
  for (const part of [].concat(body)) {
    if (Array.isArray(part))
      text.append(
        el(
          'ul',
          {},
          part.map(li => el('li', {text: li})),
        ),
      );
    else text.append(el('p', {text: part}));
  }
  const ok = $('#dialogOk'),
    cancel = $('#dialogCancel'),
    ackWrap = $('#dialogAckWrap'),
    ack = $('#dialogAck');
  ok.textContent = confirmLabel;
  cancel.textContent = cancelLabel;
  d.dataset.tone = tone;
  ackWrap.hidden = !acknowledge;
  ack.checked = false;
  $('#dialogAckText').textContent = acknowledge || '';
  ok.disabled = Boolean(acknowledge);
  return new Promise(resolve => {
    const done = v => {
      cleanup();
      if (d.open) d.close();
      resolve(v);
    };
    const onOk = () => done(true),
      onCancel = () => done(false),
      onAck = () => {
        ok.disabled = !ack.checked;
      };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        done(false);
      }
    };
    /** @type {{close: () => void} | null} */
    let entry = null;
    function cleanup() {
      entry?.close();
      entry = null;
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      ack.removeEventListener('change', onAck);
      d.removeEventListener('close', onClose);
      d.removeEventListener('keydown', onKey);
    }
    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
    ack.addEventListener('change', onAck);
    d.addEventListener('close', onClose);
    d.addEventListener('keydown', onKey);
    d.showModal();
    entry = dialogHistory?.(() => d.open && d.close('cancel')) ?? null;
    (tone === 'default' && !acknowledge ? ok : acknowledge ? ack : cancel).focus();
  });
}

// ---------- Preferences (per browser; storage may be unavailable) ----------
export const prefs = {
  get(key, fallback = null) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Speicher nicht verfügbar (privater Modus): Einstellung gilt nur für diese Sitzung.
    }
  },
};
