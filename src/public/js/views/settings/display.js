// @ts-check
// 4.0: Anzeige – Zusatzfelder unter den großen Werten, Zeitfenster der Verlaufskurven, Geräteprofil,
// Wachhalten, Tastenkürzel. Alles gilt nur für diesen Browser (localStorage).
import {h, text} from '../../dom.js';
import {prefs, icon} from '../../ui.js';
import {FIELDS} from '../../core.js';
import {rideFields, RIDE_FIELD_COUNT} from '../../model.js';
import {PROFILE_LABELS, profilePref, setProfilePref, currentProfile} from '../../device.js';
import {placeField, SHORTCUTS} from '../../settings-model.js';
import {section, segmented, kv, button} from './kit.js';

const WINDOWS = [1, 5, 15];

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  // ---------- Zusatzfelder ----------
  const fieldsSec = section('Zusatzfelder', {meta: `${RIDE_FIELD_COUNT} unter den großen Werten`});
  const list = h('div.list');
  fieldsSec.body.append(list);
  function renderFields() {
    const keys = rideFields(prefs.get('srad.fields4', null));
    list.replaceChildren(
      ...keys.map((k, i) =>
        h(
          'button.row.set-link',
          {type: 'button', data: {k: `field-${i}`}, onclick: () => pick(i, keys)},
          h('span.set-slot.num', null, String(i + 1)),
          h(
            'span.row-main',
            null,
            h('span.row-title', null, FIELDS[k].label),
            h('span.row-sub', null, FIELDS[k].unit || ' '),
          ),
          h('span.chev', null, icon('chevron')),
        ),
      ),
    );
  }
  /**
   * Feld für Platz i wählen: Blatt mit allen Feldern (am TV per Steuerkreuz).
   * @param {number} i
   * @param {string[]} keys
   */
  function pick(i, keys) {
    ctx.sheet.open(`Feld ${i + 1} wählen`, body => {
      const grid = h('div.set-pick');
      for (const [k, f] of Object.entries(FIELDS)) {
        grid.append(
          h(
            'button.btn.set-pick-btn',
            {
              type: 'button',
              data: {k: `pick-${k}`},
              attrs: {'aria-pressed': String(keys[i] === k)},
              onclick: () => {
                prefs.set('srad.fields4', placeField(keys, i, k));
                ctx.sheet.close();
                renderFields();
                ctx.session.log(`Zusatzfeld ${i + 1}: ${f.label}`);
              },
            },
            h('span', null, f.label),
            f.unit ? h('small', null, f.unit) : null,
          ),
        );
      }
      body.append(grid);
      // Fokus auf das gewählte Feld statt auf das erste.
      queueMicrotask(() =>
        /** @type {HTMLElement | null} */ (grid.querySelector('[aria-pressed="true"]'))?.focus(),
      );
    });
  }
  const resetFields = button('Standard', {
    cls: '.ghost',
    k: 'fields-reset',
    onclick: () => {
      prefs.set('srad.fields4', null);
      renderFields();
    },
  });
  fieldsSec.body.append(h('div.btn-row', null, resetFields));
  renderFields();

  // ---------- Zeitfenster ----------
  const winSec = section('Kurven beim Fahren');
  const saved = prefs.get('srad.window', 5);
  const win = segmented(
    'Zeitfenster',
    WINDOWS.map(m => ({value: String(m), label: `${m} min`})),
    {
      value: String(WINDOWS.includes(saved) ? saved : 5),
      k: 'win',
      onChange: v => {
        prefs.set('srad.window', Number(v));
        win.set(v);
      },
    },
  );
  winSec.body.append(win.node);

  // ---------- Gerät ----------
  const devSec = section('Gerät');
  const detected = h('span');
  const dev = segmented(
    'Geräteprofil',
    Object.entries(PROFILE_LABELS).map(([value, label]) => ({value, label})),
    {
      value: profilePref(),
      k: 'device',
      onChange: v => {
        setProfilePref(/** @type {any} */ (v));
        dev.set(v);
        renderDevice();
      },
    },
  );
  devSec.body.append(dev.node, kv([['Aktiv', detected]]));
  function renderDevice() {
    const p = currentProfile();
    text(detected, `${PROFILE_LABELS[p]}${profilePref() === 'auto' ? ' (erkannt)' : ' (festgelegt)'}`);
  }
  renderDevice();

  // ---------- Bildschirm ----------
  const wakeSec = section('Bildschirm');
  const wakeMode = h('span');
  wakeSec.body.append(
    kv([['Wach halten', wakeMode]]),
    h(
      'div.btn-row',
      null,
      h('a.btn', {href: '#/full', data: {k: 'full'}}, icon('tv'), h('span', null, 'Vollbild öffnen')),
    ),
  );
  const renderWake = () =>
    text(
      wakeMode,
      ctx.awake.mode === 'lock'
        ? 'aktiv (Wake Lock)'
        : ctx.awake.mode === 'video'
          ? 'aktiv (Video)'
          : 'beim Fahren',
    );
  renderWake();

  // ---------- Tasten ----------
  const keysSec = section('Tastenkürzel');
  const keyList = h('dl.kv.set-keys');
  function renderKeys() {
    const p = currentProfile();
    const rows = p === 'tv' ? SHORTCUTS.tv : p === 'desktop' ? SHORTCUTS.desktop : SHORTCUTS.touch;
    keyList.replaceChildren(
      ...rows.flatMap(([k, v]) => [h('dt', null, h('kbd', null, k)), h('dd', null, v)]),
    );
  }
  renderKeys();
  keysSec.body.append(keyList);

  const off = ctx.store.on(['route', 'state'], () => {
    renderWake();
    renderDevice();
    renderKeys();
  });
  host.append(fieldsSec.node, winSec.node, devSec.node, wakeSec.node, keysSec.node);
  return {unmount: off};
}
