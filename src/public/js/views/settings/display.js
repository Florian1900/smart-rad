// @ts-check
// 4.0: Anzeige – Zusatzfelder unter den großen Werten, Zeitfenster der Verlaufskurven, Geräteprofil,
// Wachhalten, Tastenkürzel. Alles gilt nur für diesen Browser (localStorage).
import {h, text} from '../../dom.js';
import {prefs, icon} from '../../ui.js';
import {FIELDS, PRESETS} from '../../core.js';
import {
  rideFields,
  presetRideFields,
  ridePreset,
  migrateRideFields,
  isLapField,
  lapsOn,
  LAPS_PREF,
  RIDE_FIELD_COUNT,
} from '../../model.js';
import {PROFILE_LABELS, profilePref, setProfilePref, currentProfile} from '../../device.js';
import {WAKE_PREF, wakeMode} from '../../awake.js';
import {placeField, shortcutRows} from '../../settings-model.js';
import {section, segmented, kv, button} from './kit.js';

const WINDOWS = [1, 5, 15];

/** Wachhalten: kurze Beschriftung, Erklärung im title. */
const WAKE_OPTIONS = [
  {
    value: 'auto',
    label: 'Automatisch',
    title: 'Fahren: bei Aufzeichnung oder Automatik · Vollbild: bis 15 min ohne Treten',
  },
  {value: 'ride', label: 'Immer auf Fahren', title: 'Auf Fahren und im Vollbild immer wach'},
  {value: 'never', label: 'Nie', title: 'Bildschirm geht nach Gerätevorgabe aus'},
];

// Alte Feldauswahl (3.x/1.2) einmalig übernehmen. Läuft beim Laden der App (app.js → views/settings.js →
// hier), also bevor „Fahren“ die Felder liest.
migrateRideFields(prefs);

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  // ---------- Zusatzfelder ----------
  const fieldsSec = section('Zusatzfelder', {meta: `${RIDE_FIELD_COUNT} unter den großen Werten`});
  const list = h('div.list');
  // Schnellwahl: Voreinstellungen (core.js PRESETS) setzen alle vier Felder; welche, steht im title.
  // Ohne Runden (Schalter unten) fallen Rundenfelder überall weg.
  const names = (/** @type {string[]} */ keys) => keys.map(k => FIELDS[k].label).join(' · ');
  const chosen = () => rideFields(prefs.get('srad.fields4', null), {laps: lapsOn(prefs)});
  const presets = segmented(
    'Voreinstellung',
    Object.entries(PRESETS).map(([value, p]) => ({
      value,
      label: p.label,
      title: names(presetRideFields(value, {laps: lapsOn(prefs)})),
    })),
    {
      value: ridePreset(chosen(), {laps: lapsOn(prefs)}),
      k: 'preset',
      onChange: v => {
        prefs.set('srad.fields4', presetRideFields(v, {laps: lapsOn(prefs)}));
        renderFields();
        ctx.session.log(`Zusatzfelder: ${PRESETS[v]?.label ?? v}`);
      },
    },
  );
  fieldsSec.body.append(presets.node, list);
  function renderFields() {
    const keys = chosen();
    presets.set(ridePreset(keys, {laps: lapsOn(prefs)}));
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
        if (isLapField(k) && !lapsOn(prefs)) continue;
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

  // ---------- Runden ----------
  const lapSec = section('Runden');
  const lapSwitch = /** @type {HTMLInputElement} */ (
    h('input.switch', {type: 'checkbox', checked: lapsOn(prefs), data: {k: 'laps'}})
  );
  lapSwitch.addEventListener('change', () => {
    prefs.set(LAPS_PREF, lapSwitch.checked);
    renderFields();
    renderKeys();
    ctx.session.log(`Runden: ${lapSwitch.checked ? 'an' : 'aus'}`);
  });
  lapSec.body.append(
    h(
      'label.row.setting',
      null,
      h(
        'span.row-main',
        null,
        h('span.row-title', null, 'Runden anzeigen'),
        h('span.row-sub', null, 'Knopf, Rundenzeit und Taste – der FTP-Test braucht es nicht'),
      ),
      lapSwitch,
    ),
  );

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
  // Wahl gilt ab der nächsten Sekunde (app.js fragt stayAwake() im Takt, awake.js liest die Wahl).
  const wakeSec = section('Bildschirm wach halten');
  const wake = segmented('Bildschirm wach halten', WAKE_OPTIONS, {
    value: wakeMode(prefs.get(WAKE_PREF, null)),
    k: 'wake',
    onChange: v => {
      prefs.set(WAKE_PREF, v);
      wake.set(v);
      ctx.session.log(`Wach halten: ${WAKE_OPTIONS.find(o => o.value === v)?.label ?? v}`);
    },
  });
  const wakeNow = h('span');
  const wakeHint = h('p.faint');
  wakeSec.body.append(
    wake.node,
    kv([['Verfahren', wakeNow]]),
    wakeHint,
    h(
      'div.btn-row',
      null,
      h('a.btn', {href: '#/full', data: {k: 'full'}}, icon('tv'), h('span', null, 'Vollbild öffnen')),
    ),
  );
  // Gehalten wird nur auf „Fahren“ und im Vollbild, nie auf dieser Seite – hier steht deshalb das Verfahren.
  const lockApi = ctx.awake.method === 'lock';
  text(wakeNow, lockApi ? 'Wake Lock des Browsers (HTTPS)' : 'unsichtbares Video (ohne HTTPS)');
  text(
    wakeHint,
    lockApi
      ? 'Wirkt auf „Fahren“ und im Vollbild.'
      : 'Wirkt auf „Fahren“ und im Vollbild. Am zuverlässigsten ist es über eine https-Adresse (z. B. Tailscale).',
  );

  // ---------- Tasten ----------
  const keysSec = section('Tastenkürzel');
  const keyList = h('dl.kv.set-keys');
  function renderKeys() {
    const rows = shortcutRows(currentProfile(), {laps: lapsOn(prefs)});
    keyList.replaceChildren(
      ...rows.flatMap(([k, v]) => [h('dt', null, h('kbd', null, k)), h('dd', null, v)]),
    );
  }
  renderKeys();
  keysSec.body.append(keyList);

  const offs = [
    ctx.store.on(['route', 'state'], () => {
      renderDevice();
      renderKeys();
    }),
    // Sperre bzw. Video kommen nach der Wahl verzögert (nächster Takt, Anfrage beim System).
  ];
  host.append(fieldsSec.node, lapSec.node, winSec.node, devSec.node, wakeSec.node, keysSec.node);
  return {
    unmount() {
      for (const off of offs) off();
    },
  };
}
