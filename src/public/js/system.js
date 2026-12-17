// @ts-check
// System: athlete profile, display preferences, device diagnostics, data quality, access, events.
import {
  hardwareOf,
  num,
  zoneRanges,
  hrZoneRanges,
  ageLabel,
  clockTime,
  STATUS_TEXT,
  isLive,
  wifiBars,
  WIFI_TEXT,
} from './core.js';
import {$, $$, el, api, feedback, prefs, setText, confirmDialog} from './ui.js';
import {fieldsSummary} from './ride.js';
import {wifiNode} from './overview.js';
import {renderProblems} from './diagnosis.js';
import * as climate from './climate.js';

/** @type {[key: string, label: string, unit: string, decimals: number][]} */
const CHANNELS = [
  ['power', 'Leistung', 'W', 0],
  ['avg3', 'Leistung 3 s Ø', 'W', 0],
  ['avg15', 'Leistung 15 s Ø', 'W', 0],
  ['avg30', 'Leistung 30 s Ø', 'W', 0],
  ['rulePower', 'Regelwatt (Lüfter)', 'W', 0],
  ['heartRate', 'Puls', 'bpm', 0],
  ['cadence', 'Kadenz', 'rpm', 0],
  ['speed', 'Trainer-Speed', 'km/h', 1],
  ['temperature', 'Raumtemperatur', '°C', 1],
  ['humidity', 'Luftfeuchte', '%', 0],
  ['sensorWifi', 'WLAN Sensorstation', 'dBm', 0],
  ['fanWifi', 'WLAN Funkstation', 'dBm', 0],
];

/** 3.6: Einstellungen als Datei sichern und zurückspielen. */
function initSettingsIo() {
  $('#sExport').addEventListener('click', async () => {
    try {
      const data = await api.get('/api/settings/export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
      const a = el('a', {
        attrs: {href: url, download: `smart-rad-einstellungen-${data.exportedAt.slice(0, 10)}.json`},
      });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      feedback($('#sIoFeedback'), 'Exportiert.', 'ok');
    } catch (e) {
      feedback($('#sIoFeedback'), e.message, 'crit');
    }
  });
  const input = /** @type {HTMLInputElement} */ ($('#sImport'));
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      if (file.size > 200_000) throw new Error('Datei zu groß');
      const data = JSON.parse(await file.text());
      const ok = await confirmDialog({
        title: 'Einstellungen importieren?',
        tone: 'warn',
        confirmLabel: 'Importieren',
        body: [
          `Datei vom ${String(data.exportedAt ?? '?').slice(0, 10)} (SMART RAD ${data.version ?? '?'}).`,
          'Überschreibt Regelwerte, Profil und Athletenprofil. Smart-Auto-Änderungen lassen sich unter Kühlung rückgängig machen.',
        ],
      });
      if (!ok) return;
      const r = await api.post('/api/settings/import', {data, confirm: 'IMPORT'});
      feedback(
        $('#sIoFeedback'),
        `Übernommen: ${r.done.join(', ') || 'nichts'}${r.skipped.length ? ` · übersprungen: ${r.skipped.join(', ')}` : ''}`,
        r.skipped.length ? 'warn' : 'ok',
      );
    } catch (e) {
      feedback($('#sIoFeedback'), e instanceof SyntaxError ? 'Keine gültige JSON-Datei' : e.message, 'crit');
    }
  });
}

export function init(app) {
  initSettingsIo();
  climate.init(app);
  $('#sProfile').addEventListener('submit', e => {
    e.preventDefault();
    saveProfile(app);
  });
  const win = prefs.get('srad.window', 5);
  for (const b of $$('[data-default-window] button')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.min) === win));
    b.addEventListener('click', () => {
      prefs.set('srad.window', Number(b.dataset.min));
      for (const x of $$('[data-default-window] button')) x.setAttribute('aria-pressed', String(x === b));
      for (const x of $$('[data-window] button')) if (x.dataset.min === b.dataset.min) x.click();
    });
  }
  const wake = $('#sWake'),
    supported = 'wakeLock' in navigator && window.isSecureContext;
  wake.checked = Boolean(prefs.get('srad.wake', false));
  wake.disabled = !supported;
  setText(
    $('#sWakeNote'),
    supported
      ? 'Gilt für die Fahrt-Ansicht und laufende Aufzeichnungen. Race und TV halten den Bildschirm immer wach.'
      : 'In diesem Browser nicht verfügbar (benötigt HTTPS oder localhost, z. B. über den SSH-Tunnel).',
  );
  wake.addEventListener('change', () => {
    prefs.set('srad.wake', wake.checked);
    app.updateWakeLock?.();
  });
}
export function show(app) {
  app.refreshAthlete();
  app.refreshActivity();
  render(app, 'route');
}
export function render(app, reason) {
  if (['athlete', 'route', 'workouts'].includes(reason))
    renderProfile(app, reason === 'route' || reason === 'athlete');
  if (['telemetry', 'tick', 'route', 'workouts'].includes(reason)) {
    renderDevices(app);
    renderNearby(app);
    renderQuality(app);
    climate.render(app, reason);
  }
  if (['events', 'route'].includes(reason)) renderEvents(app);
  if (reason === 'route') setText($('#sFieldsSummary'), fieldsSummary());
}

function renderProfile(app, fill) {
  const a = app.state.athlete;
  if (!a) return;
  const ftp = $('#sFtp'),
    w = $('#sWeight'),
    hr = $('#sHrMax');
  if (fill && ![ftp, w, hr].includes(document.activeElement)) {
    ftp.value = String(a.ftp);
    w.value = String(a.weightKg);
    hr.value = a.hrMax ? String(a.hrMax) : '';
  }
  const HR_COLOR = [1, 2, 3, 5, 6];
  $('#sHrZonesTable').hidden = !a.hrMax;
  setText(
    $('#sHrNote'),
    a.hrMax
      ? 'Herzfrequenzzonen als Anteil der maximalen Herzfrequenz (5-Zonen-Modell).'
      : 'Mit maximaler Herzfrequenz zeigt SMART RAD Herzfrequenzzonen live im Cockpit und in jeder Einheit. Am besten den höchsten Wert aus einem harten Test oder Rennen nehmen, keine Faustformel.',
  );
  if (a.hrMax)
    $('#sHrZones').replaceChildren(
      ...hrZoneRanges(a.hrMax).map((z, i) =>
        el(
          'tr',
          {},
          el('td', {}, el('span', {class: 'zone-tag', data: {z: HR_COLOR[i]}, text: `Z${z.n}`})),
          el('td', {text: z.name}),
          el('td', {
            class: 'r',
            text: z.max === null ? `ab ${z.min}` : z.n === 1 ? `bis ${z.max}` : `${z.min}–${z.max}`,
          }),
          el('td', {class: 'r', text: ['unter 60 %', '60–70 %', '70–80 %', '80–90 %', 'ab 90 %'][i]}),
        ),
      ),
    );
  $('#sZones').replaceChildren(
    ...zoneRanges(a.ftp).map(z =>
      el(
        'tr',
        {},
        el('td', {}, el('span', {class: 'zone-tag', data: {z: z.n}, text: `Z${z.n}`})),
        el('td', {text: z.name}),
        el('td', {
          class: 'r',
          text: z.max === null ? `ab ${z.min} W` : z.n === 1 ? `bis ${z.max} W` : `${z.min}–${z.max} W`,
        }),
        el('td', {
          class: 'r',
          text:
            z.max === null
              ? `ab ${num(z.min / a.weightKg, 2)}`
              : `${num(z.min / a.weightKg, 2)}–${num(z.max / a.weightKg, 2)}`,
        }),
      ),
    ),
  );
}
async function saveProfile(app) {
  const ftp = Number($('#sFtp').value),
    weightKg = Number($('#sWeight').value),
    out = $('#sProfileFeedback');
  const hrRaw = $('#sHrMax').value.trim(),
    hrMax = hrRaw === '' ? null : Number(hrRaw);
  const bad = [];
  if (hrMax !== null && (!Number.isInteger(hrMax) || hrMax < 120 || hrMax > 230))
    bad.push(['#sHrMax', 'Max. Herzfrequenz: 120 bis 230 bpm oder leer']);
  $('#sHrMax').setAttribute('aria-invalid', String(bad.length > 0));
  if (!Number.isInteger(ftp) || ftp < 70 || ftp > 600)
    bad.push(['#sFtp', 'FTP: ganze Zahl von 70 bis 600 W']);
  if (!Number.isFinite(weightKg) || weightKg < 30 || weightKg > 250)
    bad.push(['#sWeight', 'Gewicht: 30 bis 250 kg']);
  $('#sFtp').setAttribute('aria-invalid', String(bad.some(b => b[0] === '#sFtp')));
  $('#sWeight').setAttribute('aria-invalid', String(bad.some(b => b[0] === '#sWeight')));
  if (bad.length) {
    feedback(out, bad.map(b => b[1]).join(' · '), 'crit');
    $(bad[0][0]).focus();
    return;
  }
  try {
    const r = await api.post('/api/athlete', {ftp, weightKg: Math.round(weightKg * 10) / 10, hrMax});
    app.state.athlete = r.athlete;
    feedback(
      out,
      app.state.active
        ? 'Gespeichert. Die laufende Einheit behält ihren FTP-Snapshot; neue Einheiten nutzen das neue Profil.'
        : 'Profil gespeichert.',
      'ok',
    );
    app.logEvent(
      `Athletenprofil: FTP ${r.athlete.ftp} W, ${num(r.athlete.weightKg, 1)} kg${r.athlete.hrMax ? `, HFmax ${r.athlete.hrMax} bpm` : ''}`,
      'ok',
    );
    app.emit('athlete');
  } catch (e) {
    feedback(out, e.message, 'crit');
  }
}

function row(label, ...cells) {
  return el('tr', {}, el('th', {attrs: {scope: 'row'}, text: label}), ...cells.map(c => el('td', {}, c)));
}
function renderDevices(app) {
  const s = app.state.snap,
    d = s?.devices ?? {},
    links = s?.links ?? {},
    m = s?.measurements ?? {},
    stale = app.streamStale;
  renderProblems($('[data-diagnosis-all]'), stale ? [] : (s?.diagnosis ?? []), {
    open: true,
    empty: stale ? 'Keine aktuellen Daten – Live-Stream unterbrochen.' : 'Keine Probleme erkannt.',
  });
  const since = iso => {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? ageLabel((Date.now() + app.state.offset - t) / 1000) : '—';
  };
  const wifi = k =>
    isLive(m[k])
      ? [wifiNode(m[k].value), `${num(m[k].value)} dBm · ${WIFI_TEXT[wifiBars(m[k].value)]}`]
      : ['unbekannt'];
  const pre = stale && s ? 'Stand vor Unterbrechung: ' : '';
  const hw = hardwareOf(s);
  const rows = [
    row(
      'Live-Stream',
      `${stale ? 'Unterbrochen' : 'Verbunden'} · letzte Daten ${app.state.snapAt ? clockTime(app.state.snapAt, {seconds: true}) : '—'}`,
    ),
    ...['sensor', ...(hw.fan.present ? ['fan'] : [])].map(k => {
      const l = links[k] ?? {},
        dev = k === 'sensor' ? d.sensorstation : d.funkstation;
      return row(
        `Verbindung ${l.label ?? k}`,
        `${pre}${l.connected ? 'Verbunden' : 'Getrennt'}${l.host ? ` · ${l.host}${l.addressSource ? ` (${l.addressSource})` : ''}` : ''}${l.connected && l.since ? ` · seit ${clockTime(Date.parse(l.since))}` : ''}${l.lastEventAt ? ` · letztes Ereignis ${since(l.lastEventAt)}` : ''}${!l.connected && l.error ? ` · ${l.error}` : ''}${dev?.restarts ? ` · ${dev.restarts}× neu gestartet` : ''}${dev?.resetReason ? ` · letzter Neustartgrund: ${dev.resetReason}` : ''}`,
      );
    }),
    hw.trainer.present &&
      row(
        hw.trainer.name,
        `${pre}${d.kickr?.fresh ? 'Frische Daten' : d.kickr?.connected ? 'Verbunden, keine frischen Daten' : 'Nicht verbunden'} · Bluetooth über die Sensorstation`,
      ),
    hw.trainer.present &&
      row(
        `${hw.trainer.name} über Bluetooth`,
        !d.kickr?.ble?.configured
          ? 'Nicht eingerichtet (ESPHome-Paket esphome/packages/trainer_ble.yaml)'
          : `${pre}${d.kickr.ble.fresh ? 'Daten fließen' : d.kickr.ble.link ? 'Verbunden, keine Daten' : 'Nicht verbunden'}${Number.isFinite(d.kickr.ble.ageSeconds) ? ` · letztes Paket ${ageLabel(d.kickr.ble.ageSeconds)}` : ''}${Number.isFinite(d.kickr.ble.rssi) ? ` · Signal ${num(d.kickr.ble.rssi)} dBm` : ''}`,
      ),
    hw.heartRate.present &&
      row(
        `${hw.heartRate.name} / Puls`,
        `${pre}${d.pulsePresent ? 'Signal vorhanden' : 'Kein Signal'}${d.activeCoros ? ` · aktiver Sensor ${d.activeCoros}` : ''}`,
      ),
    row(
      'ESP32 Sensorstation',
      el(
        'span',
        {},
        `${pre}${d.sensorstation?.online ? 'Online' : 'Offline'} · `,
        ...wifi('sensorWifi'),
        Number.isFinite(d.sensorstation?.freeHeap)
          ? ` · freier Speicher ${num(d.sensorstation.freeHeap / 1024)} kB`
          : '',
      ),
    ),
    hw.fan.present &&
      row(
        'ESP32 Funkstation',
        el('span', {}, `${pre}${d.funkstation?.online ? 'Online' : 'Offline'} · `, ...wifi('fanWifi')),
      ),
    row(
      'Trainingsaufzeichnung',
      app.state.recording.error
        ? `Fehler: ${app.state.recording.error}`
        : `Server speichert ${num(1000 / (app.state.recording.sampleIntervalMs || 1000))} Messpunkt/s, unabhängig vom Browser`,
    ),
  ];
  $('#sDevices').replaceChildren(...rows.filter(Boolean));
  setText($('#sVersion'), s?.version ? `Backend ${s.version}` : '');
}
// ---------- Geräte in der Nähe (Bluetooth-Slots der Sensorstation) ----------
let nearbyKey = '',
  nearbyBusy = false;
const SLOT_TITLE = {heartRate: 'Pulsgurt', trainer: 'Trainer'};
/** @param {any} app */
function renderNearby(app) {
  const s = app.state.snap,
    n = s?.nearby,
    hw = hardwareOf(s);
  const panel = $('[data-nearby-panel]');
  const slots = /** @type {('heartRate' | 'trainer')[]} */ (['heartRate', 'trainer']).filter(
    k => hw[k].present,
  );
  panel.hidden = !slots.length;
  const key = JSON.stringify([n, slots, nearbyBusy, app.streamStale]);
  if (key === nearbyKey) return;
  nearbyKey = key;
  setText(
    $('#sNearbyMeta'),
    !n?.available ? 'Sensorstation ohne Gerätesuche' : `${n.devices.length} gefunden`,
  );
  if (!n?.available) {
    $('#sNearby').replaceChildren(
      el('p', {
        class: 'empty',
        text: s?.links?.sensor?.connected
          ? 'Die Sensorstation meldet keine Bluetooth-Geräte. Neue Firmware aus esphome/sensorstation.yaml flashen.'
          : 'Sensorstation nicht erreichbar.',
      }),
    );
    return;
  }
  $('#sNearby').replaceChildren(
    ...slots.map(slot => {
      const state = n[slot],
        devices = n.devices.filter(d => d.kind === slot);
      const chosen = state.selected;
      const known = devices.find(d => d.mac === chosen);
      const status = state.auto
        ? 'Automatisch'
        : `Fest: ${known?.name || chosen}${known ? '' : ' (gerade nicht in Reichweite)'}`;
      return el(
        'div',
        {class: 'nearby-slot'},
        el(
          'div',
          {class: 'nearby-head'},
          el('h3', {class: 'sub-head', text: `${hw[slot].name} (${SLOT_TITLE[slot]})`}),
          el('span', {class: 'nearby-status', text: status}),
          el('button', {
            type: 'button',
            class: 'btn btn-quiet',
            text: 'Automatisch',
            disabled: nearbyBusy || state.auto || app.streamStale,
            attrs: {'aria-pressed': String(state.auto)},
            onclick: () => choose(app, slot, 'auto'),
          }),
        ),
        devices.length
          ? el(
              'ul',
              {class: 'nearby-list'},
              ...devices.map(d =>
                el(
                  'li',
                  {class: 'nearby-device', data: {selected: String(d.mac === chosen)}},
                  el('span', {class: 'nearby-name', text: d.name || 'Ohne Namen'}),
                  el('span', {class: 'nearby-mac', text: d.mac}),
                  el(
                    'span',
                    {class: 'nearby-signal'},
                    d.rssi !== null ? wifiNode(d.rssi) : null,
                    d.rssi !== null ? `${num(d.rssi)} dBm` : '—',
                  ),
                  el('button', {
                    type: 'button',
                    class: 'btn btn-secondary',
                    text: d.mac === chosen ? 'Gewählt' : 'Wählen',
                    disabled: nearbyBusy || d.mac === chosen || app.streamStale,
                    attrs: {'aria-label': `${d.name || d.mac} als ${SLOT_TITLE[slot]} wählen`},
                    onclick: () => choose(app, slot, d.mac),
                  }),
                ),
              ),
            )
          : el('p', {class: 'empty', text: 'Kein Gerät in Reichweite. Gerät einschalten und kurz warten.'}),
      );
    }),
  );
}
/**
 * @param {any} app
 * @param {'heartRate' | 'trainer'} slot
 * @param {string} address
 */
async function choose(app, slot, address) {
  nearbyBusy = true;
  renderNearby(app);
  try {
    const r = await api.post('/api/devices/select', {slot, address});
    feedback($('#sNearbyFeedback'), r.message, 'ok');
    app.logEvent(
      `${SLOT_TITLE[slot]}: ${address === 'auto' ? 'automatische Auswahl' : `fest ${address}`}`,
      'ok',
    );
  } catch (e) {
    feedback($('#sNearbyFeedback'), e.message, 'crit');
  } finally {
    nearbyBusy = false;
    renderNearby(app);
  }
}
function renderQuality(app) {
  const m = app.state.snap?.measurements ?? {},
    stale = app.streamStale;
  $('#sQuality').replaceChildren(
    ...CHANNELS.map(([k, label, unit, d]) => {
      const v = m[k],
        status = stale ? 'stream' : (v?.status ?? 'missing'),
        ok = status === 'valid';
      return el(
        'tr',
        {},
        el('td', {text: label}),
        el(
          'td',
          {},
          el('span', {
            class: 'zone-tag',
            data: {z: ok ? '3' : status === 'stale' || status === 'unavailable' ? '4' : '6'},
            text: STATUS_TEXT[status] ?? status,
          }),
        ),
        el('td', {class: 'r', text: ok ? `${num(v.value, d)} ${unit}` : '—'}),
        el('td', {class: 'r', text: Number.isFinite(v?.ageSeconds) ? ageLabel(v.ageSeconds) : '—'}),
      );
    }),
  );
  const list = $('#sEntities');
  if (!list.children.length && Object.keys(m).length)
    list.replaceChildren(
      ...CHANNELS.filter(([k]) => m[k]?.entityId).map(([k, label]) =>
        el('li', {text: `${label}: ${m[k].entityId}`}),
      ),
    );
}
function renderEvents(app) {
  const items = app.state.events;
  $('#sEvents').replaceChildren(
    ...(items.length
      ? items.map(e =>
          el(
            'li',
            {data: {tone: e.tone === 'crit' ? 'crit' : ''}},
            el('time', {text: clockTime(e.at, {seconds: true})}),
            el('div', {text: e.text}),
          ),
        )
      : [el('li', {class: 'empty', text: 'Noch keine Ereignisse seit dem Laden der Seite.'})]),
  );
}
