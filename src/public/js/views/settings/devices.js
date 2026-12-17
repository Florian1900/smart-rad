// @ts-check
// 4.0: Geräte und Verbindungen – Live-Stream, Sensor-/Funkstation, Trainer, Pulsgurt, ESP32-WLAN und
// Aufzeichnung; Bluetooth-Auswahl je Platz (Pulsgurt, Trainer); Datenqualität aller Kanäle.
// Aufbau nur bei Änderung neu (rebuild mit data-k), Werte an Ort und Stelle (text/data) – der volle Stand
// kommt etwa jede Sekunde, am Fire TV darf der Fokus dabei nicht springen.
import {h, text, data, show, rebuild} from '../../dom.js';
import {api, icon} from '../../ui.js';
import {
  connectionRows,
  connectionMeta,
  nearbyView,
  qualityRows,
  problemLink,
  SLOT_ROLE,
} from '../../settings-devices-model.js';
import {section, status} from './kit.js';

/** @param {unknown} e */
const message = e => (e instanceof Error ? e.message : String(e));

/** Signalbalken (4 Striche; Stärke über data-bars 0–4). */
const bars = () => h('span.dev-wifi', {attrs: {'aria-hidden': 'true'}}, h('i'), h('i'), h('i'), h('i'));

/**
 * @param {HTMLElement} host
 * @param {import('../../../app.js').Ctx} ctx
 */
export function mount(host, ctx) {
  const st = ctx.st;
  let dead = false;
  let busy = false;
  let shownStale = ctx.stale;

  // ---------- Hinweis auf Probleme ----------
  const probHost = h('div.dev-problems');

  // ---------- Verbindungen ----------
  const conn = section('Verbindungen');
  const connList = h('div.list.dev-list');
  conn.body.append(connList);
  /** @type {Map<string, {row: HTMLElement, title: HTMLElement, sub: HTMLElement, value: HTMLElement, wifi: HTMLElement}>} */
  const connRefs = new Map();

  // ---------- Bluetooth ----------
  const ble = section('Bluetooth in der Nähe');
  const bleHost = h('div.dev-ble');
  const bleOut = status();
  ble.body.append(bleHost, bleOut.node);
  /** @type {Map<string, {status?: HTMLElement, auto?: HTMLElement, btn?: HTMLElement, sig?: HTMLElement, bars?: HTMLElement, pick?: HTMLElement, state: {locked: boolean, selected: boolean}}>} */
  const bleRefs = new Map();

  // ---------- Datenqualität ----------
  const quality = section('Datenqualität');
  const qBody = h('tbody');
  /** @type {Map<string, {pill: HTMLElement, label: HTMLElement, value: HTMLElement, age: HTMLElement}>} */
  const qRefs = new Map();
  const entList = h('ul.dev-entity-list');
  const entities = h(
    'details.more.dev-entities',
    null,
    h('summary', {data: {k: 'entities'}}, icon('chevron'), 'ESPHome-Namen'),
    entList,
  );
  quality.body.append(
    h(
      'div.table-wrap',
      null,
      h(
        'table.table.dev-quality',
        null,
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            ['Kanal', 'Status', 'Wert', 'Gemeldet'].map(t => h('th', {attrs: {scope: 'col'}}, t)),
          ),
        ),
        qBody,
      ),
    ),
    entities,
  );

  // ---------- Bluetooth wählen ----------
  /**
   * @param {'heartRate' | 'trainer'} slot
   * @param {string} address MAC oder 'auto'
   * @param {string} name für das Protokoll
   */
  async function choose(slot, address, name) {
    if (busy || ctx.stale) return;
    busy = true;
    renderBle();
    try {
      await api.post('/api/devices/select', {slot, address});
      if (dead) return;
      bleOut.set(
        address === 'auto' ? `${SLOT_ROLE[slot]}: automatisch` : `${SLOT_ROLE[slot]}: ${name}`,
        'ok',
      );
      ctx.session.log(
        `${SLOT_ROLE[slot]}: ${address === 'auto' ? 'automatische Auswahl' : `fest ${name} (${address})`}`,
        'ok',
      );
    } catch (e) {
      if (!dead) bleOut.set(message(e), 'crit');
    } finally {
      busy = false;
      if (!dead) renderBle();
    }
  }

  // ---------- Zeichnen ----------
  function renderProblems() {
    const p = problemLink(ctx.issues());
    rebuild(probHost, p ? `${p.tone}|${p.title}|${p.text}` : '', () =>
      p
        ? h(
            'div.list',
            null,
            h(
              'a.row.set-link',
              {href: '#/settings/problems', data: {k: 'problems', tone: p.tone}},
              icon('alert'),
              h('span.row-main', null, h('span.row-title', null, p.title), h('span.row-sub', null, p.text)),
              h('span.chev', null, icon('chevron')),
            ),
          )
        : null,
    );
  }

  function renderConn() {
    const rows = connectionRows(st.snap, {
      stale: ctx.stale,
      snapAt: st.snapAt,
      now: ctx.now(),
      recordingError: st.recording.error,
      recording: Boolean(st.active),
      sampleIntervalMs: st.recording.sampleIntervalMs ?? 1000,
    });
    conn.meta(connectionMeta(st.snap, ctx.stale, st.snapAt));
    rebuild(connList, rows.map(r => r.k).join('|'), () => {
      connRefs.clear();
      return rows.map(r => {
        const title = h('span.row-title');
        const sub = h('span.row-sub');
        const value = h('span.dev-value');
        const wifi = bars();
        const row = h(
          'div.row.dev-row',
          null,
          h('i.dot', {attrs: {'aria-hidden': 'true'}}),
          h('span.row-main', null, title, sub),
          h('span.row-end.dev-end', null, wifi, value),
        );
        connRefs.set(r.k, {row, title, sub, value, wifi});
        return row;
      });
    });
    for (const r of rows) {
      const n = connRefs.get(r.k);
      if (!n) continue;
      data(n.row, 'tone', r.tone);
      text(n.title, r.title);
      text(n.sub, r.detail);
      text(n.value, r.value);
      show(n.wifi, Boolean(r.wifi));
      data(n.wifi, 'bars', r.wifi ? r.wifi.bars : null);
      if (r.wifi && n.wifi.title !== r.wifi.text) n.wifi.title = r.wifi.text;
    }
  }

  function renderBle() {
    const v = nearbyView(st.snap, {stale: ctx.stale, busy});
    show(ble.node, v.visible);
    if (!v.visible) return;
    ble.meta(v.meta);
    rebuild(bleHost, v.key, () => {
      bleRefs.clear();
      if (v.empty) return h('p.dev-none', {attrs: v.emptyHint ? {title: v.emptyHint} : {}}, v.empty);
      return v.slots.map(s => {
        const ref = {status: h('span.row-sub'), state: {locked: true, selected: false}};
        const auto = h(
          'button.btn.dev-auto',
          {
            type: 'button',
            title: 'Die Sensorstation wählt selbst',
            data: {k: `ble-${s.slot}-auto`},
            onclick: () => {
              if (!ref.state.locked) void choose(s.slot, 'auto', 'Automatisch');
            },
          },
          h('span', null, 'Automatisch'),
        );
        bleRefs.set(`slot-${s.slot}`, {...ref, auto});
        const list = s.devices.length
          ? h(
              'div.list',
              null,
              s.devices.map(d => {
                const state = {locked: true, selected: false};
                const sig = h('span.dev-signal.num');
                const wifi = bars();
                const pick = h('span.dev-pick');
                const btn = h(
                  'button.row.dev-device',
                  {
                    type: 'button',
                    data: {k: `ble-${d.key}`},
                    onclick: () => {
                      if (!state.locked && !state.selected) void choose(s.slot, d.mac, d.name);
                    },
                  },
                  h(
                    'span.row-main',
                    null,
                    h('span.row-title', null, d.name),
                    h('span.row-sub.num', null, d.mac),
                  ),
                  h('span.row-end.dev-end', null, wifi, sig, pick),
                );
                bleRefs.set(d.key, {btn, sig, bars: wifi, pick, state});
                return btn;
              }),
            )
          : h('p.dev-none', {attrs: {title: 'Gerät einschalten und kurz warten'}}, s.empty);
        return h(
          'div.dev-slot',
          null,
          h(
            'div.dev-slot-head',
            null,
            h('span.row-main', null, h('h3.row-title', null, s.title), ref.status),
            auto,
          ),
          list,
        );
      });
    });
    // Zustand, Sperren und Signal an Ort und Stelle.
    for (const s of v.slots) {
      const slotRef = bleRefs.get(`slot-${s.slot}`);
      if (slotRef?.status && slotRef.auto) {
        text(slotRef.status, s.status);
        slotRef.state.locked = s.autoLocked;
        pressed(slotRef.auto, s.auto);
        lockBtn(slotRef.auto, s.autoLocked && !s.auto);
      }
      for (const d of s.devices) {
        const r = bleRefs.get(d.key);
        if (!r?.btn || !r.sig || !r.bars || !r.pick) continue;
        r.state.locked = d.locked;
        r.state.selected = d.selected;
        pressed(r.btn, d.selected);
        lockBtn(r.btn, d.locked && !d.selected);
        text(r.sig, d.signal);
        data(r.bars, 'bars', d.bars);
        text(r.pick, d.label);
      }
    }
  }

  function renderQuality() {
    const rows = qualityRows(st.snap, {stale: ctx.stale, snapAt: st.snapAt, now: Date.now()});
    quality.meta(`${rows.length} Kanäle`);
    rebuild(qBody, rows.map(r => r.k).join('|'), () => {
      qRefs.clear();
      return rows.map(r => {
        const label = h('td');
        const pill = h('span.pill.dev-tag');
        const value = h('td.num');
        const age = h('td');
        qRefs.set(r.k, {label, pill, value, age});
        return h('tr', null, label, h('td', null, pill), value, age);
      });
    });
    for (const r of rows) {
      const n = qRefs.get(r.k);
      if (!n) continue;
      text(n.label, r.label);
      text(n.pill, r.statusText);
      data(n.pill, 'tone', r.tone);
      text(n.value, r.value);
      text(n.age, r.age);
    }
    const named = rows.filter(r => r.entityId);
    show(entities, named.length > 0);
    rebuild(entList, named.map(r => `${r.k}=${r.entityId}`).join('|'), () =>
      named.map(r => h('li', null, h('span', null, r.label), h('code', null, r.entityId))),
    );
  }

  function render() {
    shownStale = ctx.stale;
    renderProblems();
    renderConn();
    renderBle();
    renderQuality();
  }

  render();
  const off = ctx.store.on(['state', 'workouts'], render);
  // Der Strom bricht ab, ohne dass noch ein „state“ kommt: den Wechsel über den Sekundentakt bemerken.
  const offTick = ctx.store.on(['tick'], () => {
    if (ctx.stale !== shownStale) render();
  });
  host.append(probHost, conn.node, ble.node, quality.node);
  return {
    unmount() {
      dead = true;
      off();
      offTick();
    },
  };
}

/**
 * Gesperrt über aria-disabled statt disabled: der Knopf bleibt fokussierbar (Steuerkreuz).
 * @param {HTMLElement} btn
 * @param {boolean} on
 */
function lockBtn(btn, on) {
  if (on === btn.hasAttribute('aria-disabled')) return;
  if (on) btn.setAttribute('aria-disabled', 'true');
  else btn.removeAttribute('aria-disabled');
}

/**
 * aria-pressed nur bei Änderung setzen.
 * @param {HTMLElement} btn
 * @param {boolean} on
 */
function pressed(btn, on) {
  if (btn.getAttribute('aria-pressed') !== String(on)) btn.setAttribute('aria-pressed', String(on));
}
