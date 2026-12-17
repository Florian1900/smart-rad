// @ts-check
// 4.0: reine Logik der Einstellungsseiten „Raumklima“ und „Geräte und Verbindungen“ (ohne DOM, in
// tests/ui-settings-devices.test.js geprüft): Prüfungen, Texte, Zeilenmodelle und die Skalierung des
// Kalibrierungsdiagramms.
import {
  num,
  ageLabel,
  clockTime,
  dayLabel,
  STATUS_TEXT,
  isLive,
  wifiBars,
  WIFI_TEXT,
  hardwareOf,
  climateView,
  niceScale,
  extent,
} from './core.js';

/** @typedef {'ok' | 'warn' | 'crit' | 'info' | 'idle'} Tone */

// ---------- Thermometerwerte ----------

/** Zulässiger Bereich eines Thermometerwerts (wie der Server). */
export const TEMP_RANGE = Object.freeze({min: -20, max: 50});
export const TEMP_ERROR = 'Temperatur −20…50 °C eingeben';

/**
 * Thermometerwert aus einem Eingabefeld prüfen. Ein leeres Feld ist ein Fehler – früher ging es beim
 * Kalibrieren als 0 °C an den Server.
 * @param {unknown} raw Text des Feldes (Komma oder Punkt, auch „−“)
 * @returns {{ok: boolean, value: number | null, error: string}} value auf 0,1 °C gerundet
 */
export function parseTemperature(raw) {
  const bad = {ok: false, value: null, error: TEMP_ERROR};
  const s =
    typeof raw === 'number'
      ? String(raw)
      : typeof raw === 'string'
        ? raw.trim().replace(',', '.').replace('−', '-')
        : '';
  if (!/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return bad;
  const v = Number(s);
  if (!Number.isFinite(v) || v < TEMP_RANGE.min || v > TEMP_RANGE.max) return bad;
  return {ok: true, value: Math.round(v * 10) / 10, error: ''};
}

// ---------- Raumklima ----------

/**
 * Was die Sensorstation für Abgleich und Kalibrierung hergibt.
 *   nodata: kein oder veraltetes Bild · offline: Sensorstation getrennt · old: Firmware vor 3.0 · ready
 * @param {any} snap
 * @param {boolean} stale
 * @returns {'nodata' | 'offline' | 'old' | 'ready'}
 */
export function sensorState(snap, stale) {
  if (!snap || stale) return 'nodata';
  if (!snap.links?.sensor?.connected) return 'offline';
  return snap.climate?.firmware ? 'ready' : 'old';
}

/** Kurzer Grund, warum Abgleich und Kalibrierungsstart gesperrt sind (leer: nicht gesperrt). */
export const SENSOR_LOCK = {
  ready: '',
  nodata: 'Keine Live-Daten',
  offline: 'Sensorstation getrennt',
  old: 'Braucht Firmware 3.0',
};

/**
 * Kopf der Seite „Raumklima“: Werte, Zustände, Firmware und Sperrgrund. Ein veraltetes Bild zeigt keine Werte.
 * @param {any} snap
 * @param {boolean} stale
 */
export function climatePage(snap, stale) {
  const state = sensorState(snap, stale);
  const v = climateView(state === 'nodata' ? null : (snap?.climate ?? null));
  return {
    state,
    /** Schnellabgleich möglich */
    ready: state === 'ready',
    meta:
      state === 'ready'
        ? `Firmware ${v.firmware}`
        : state === 'old'
          ? 'Firmware vor 3.0'
          : SENSOR_LOCK[state],
    facts: [
      {
        k: 'room',
        label: 'Raum',
        unit: '°C',
        value: v.room,
        note: v.room === '—' ? '' : v.corrected ? 'korrigiert' : 'ohne Korrektur',
      },
      {k: 'raw', label: 'Sensor roh', unit: '°C', value: v.raw, note: ''},
      {k: 'selfHeat', label: 'Eigenwärme', unit: 'K', value: v.selfHeat, note: ''},
      {k: 'humidity', label: 'Luftfeuchte', unit: '%', value: v.humidity, note: ''},
    ],
    states: v.states,
    lock: SENSOR_LOCK[state],
  };
}

// ---------- Kalibrierungsassistent ----------

/** Status einer Kalibrierungssitzung (Server: calibration_sessions.status). */
export const CAL_STATUS = {
  running: 'läuft',
  evaluated: 'ausgewertet',
  failed: 'nicht auswertbar',
  writing: 'gesendet, nicht bestätigt',
  applied: 'übernommen',
  reverted: 'rückgängig gemacht',
  cancelled: 'abgebrochen',
};

/**
 * Modellwerte als Text.
 * @param {{end?: number | null, tau?: number | null, offset?: number | null} | null | undefined} p
 */
export function paramsText(p) {
  if (!p || typeof p.end !== 'number') return 'unbekannt';
  return `Endwert ${num(p.end, 2)} K · Zeitkonstante ${Number.isFinite(p.tau) ? num(p.tau) : '—'} min · Offset ${num(p.offset ?? 0, 2)} K`;
}

/**
 * Kopfzeile des Assistenten.
 * @param {any} calib calibration aus GET /api/climate (null: keine Datenbank)
 * @param {number} now Serverzeit (ms)
 * @returns {{title: string, line: string, current: string}} current: Modellwerte auf der Sensorstation
 */
export function calibStatus(calib, now) {
  const s = calib?.session ?? null;
  if (!s) return {title: 'Noch keine Kalibrierung', line: '', current: paramsText(calib?.current)};
  const running = s.status === 'running';
  const mins = Math.max(0, Math.round(((running ? now : (s.endedAt ?? now)) - s.startedAt) / 60_000));
  const refs = calib.refs?.length ?? 0;
  return {
    title: `Sitzung ${CAL_STATUS[s.status] ?? s.status}`,
    line: [
      running ? `seit ${clockTime(s.startedAt)}` : dayLabel(s.startedAt, now),
      `${mins} min`,
      `${refs} ${refs === 1 ? 'Thermometerwert' : 'Thermometerwerte'}`,
    ].join(' · '),
    current: paramsText(calib.current),
  };
}

const GRADE_TONE = {gut: 'ok', brauchbar: 'warn', unzureichend: 'crit'};
const LEVEL_TONE = {gut: 'ok', mittel: 'warn', schwach: 'crit'};

/**
 * Vorschau (laufende Messung) bzw. Ergebnis der Auswertung mit Qualitätspunkten.
 * @param {any} fit preview aus GET /api/climate
 * @param {boolean} running
 * @returns {{ok: boolean, tone: Tone, title: string, params: string, items: {tone: Tone, text: string}[]} | null}
 */
export function calibResult(fit, running) {
  if (!fit) return null;
  if (!fit.ok)
    return {
      ok: false,
      tone: running ? 'info' : 'warn',
      title: running ? 'Vorschau noch nicht möglich' : 'Nicht auswertbar',
      params: String(fit.error ?? 'Auswertung fehlgeschlagen'),
      items: [],
    };
  const grade = fit.quality?.grade ?? 'brauchbar';
  return {
    ok: true,
    tone: GRADE_TONE[grade] ?? 'warn',
    title: `${running ? 'Vorschau' : 'Ergebnis'}: Qualität ${grade}`,
    params: `${paramsText(fit)}${fit.offsetFitted ? '' : ' (nicht bestimmbar, 0)'}`,
    items: (fit.quality?.items ?? []).map((/** @type {any} */ i) => ({
      tone: LEVEL_TONE[i.level] ?? 'info',
      text: String(i.text),
    })),
  };
}

/**
 * Welche Knöpfe der Assistent zeigt und welche gesperrt sind. Eine laufende Messung lässt sich immer
 * fortführen (der Server braucht dafür die Sensorstation nicht); Start, Übernehmen und Rückgängig schreiben
 * auf die Sensorstation und brauchen Firmware 3.0 und eine Verbindung.
 * @param {any} calib
 * @param {'nodata' | 'offline' | 'old' | 'ready'} sensor
 */
export function calibActions(calib, sensor) {
  const s = calib?.session ?? null;
  const fit = calib?.preview ?? null;
  const running = Boolean(calib?.running);
  const blocked = sensor === 'old' || sensor === 'offline';
  return {
    /** Assistent verfügbar (null: Server ohne Datenbank) */
    available: calib !== null,
    running,
    refs: calib?.refs?.length ?? 0,
    canStart: !running && !blocked && calib !== null,
    showApply:
      !running && s?.status === 'evaluated' && Boolean(fit?.ok) && fit.quality?.grade !== 'unzureichend',
    showUndo: !running && Boolean(calib?.canUndo),
    /** Übernehmen/Rückgängig/Start gesperrt (Firmware oder Verbindung) */
    locked: blocked,
    /** kurzer Sperrgrund (leer: nichts gesperrt) */
    reason:
      calib === null ? 'Nicht verfügbar (keine Datenbank)' : running || !blocked ? '' : SENSOR_LOCK[sensor],
  };
}

/** Raster des Kalibrierungsdiagramms (SVG viewBox 0 0 1000 1000, preserveAspectRatio="none"). */
export const CHART_SIZE = 1000;
const r1 = (/** @type {number} */ v) => Math.round(v * 10) / 10;

/**
 * Diagramm der Kalibrierung: roh, korrigiert, Thermometerpunkte und das Modell der Auswertung
 * (Thermometer-Mittel + Δ∞·(1 − e^(−t/τ)) + Offset – zeigt, wie der Fit den Rohwert erklärt).
 * @param {{at: number, raw: number | null, corrected?: number | null}[]} points
 * @param {{at: number, value: number}[]} refs
 * @param {any} fit
 * @param {number} startAt Beginn der Sitzung (Modellzeit 0)
 * @returns {{raw: string, corrected: string, model: string, refs: {x: number, y: number}[],
 *   ticks: {y: number, pct: number, label: string}[], start: number, minutes: number} | null}
 */
export function calibChart(points, refs, fit, startAt) {
  const pts = (points ?? []).filter(p => Number.isFinite(p?.at));
  if (pts.length < 2) return null;
  const rs = (refs ?? []).filter(r => Number.isFinite(r?.at) && Number.isFinite(r?.value));
  let t0 = pts[0].at,
    t1 = pts[pts.length - 1].at;
  for (const r of rs) {
    if (r.at < t0) t0 = r.at;
    if (r.at > t1) t1 = r.at;
  }
  const room = rs.length ? rs.reduce((s, r) => s + r.value, 0) / rs.length : null;
  const model =
    fit?.ok && room !== null && Number.isFinite(fit.end) && fit.tau > 0
      ? (/** @type {number} */ t) =>
          room + fit.end * (1 - Math.exp(-Math.max(0, t - startAt) / 60_000 / fit.tau)) + (fit.offset ?? 0)
      : null;
  /** @type {(number | null | undefined)[]} */
  const values = rs.map(r => r.value);
  for (const p of pts) values.push(p.raw, p.corrected, model ? model(p.at) : null);
  const e = extent(values);
  if (!e) return null;
  let [lo, hi] = e;
  if (hi - lo < 1) {
    const mid = (lo + hi) / 2;
    lo = mid - 0.5;
    hi = mid + 0.5;
  }
  const sc = niceScale(lo, hi, 4);
  const span = Math.max(1, t1 - t0);
  const x = (/** @type {number} */ t) => r1(((t - t0) / span) * CHART_SIZE);
  const share = (/** @type {number} */ v) => 1 - (v - sc.min) / (sc.max - sc.min);
  const y = (/** @type {number} */ v) => r1(share(v) * CHART_SIZE);
  /** Linie mit Lücken: fehlende Werte unterbrechen sie, statt sie zu überbrücken. */
  const line = (/** @type {(p: any) => number | null | undefined} */ get) => {
    let d = '',
      pen = false;
    for (const p of pts) {
      const v = get(p);
      if (typeof v === 'number' && Number.isFinite(v)) {
        d += `${pen ? 'L' : 'M'}${x(p.at)},${y(v)}`;
        pen = true;
      } else pen = false;
    }
    return d;
  };
  const decimals = sc.step >= 1 ? 0 : Number.isInteger(r1(sc.step * 10)) ? 1 : 2;
  return {
    raw: line(p => p.raw),
    corrected: line(p => p.corrected),
    model: model ? line(p => model(p.at)) : '',
    refs: rs.map(r => ({x: x(r.at), y: y(r.value)})),
    ticks: sc.ticks.map(v => ({y: y(v), pct: r1(share(v) * 100), label: num(v, decimals)})),
    start: t0,
    minutes: Math.round((t1 - t0) / 60_000),
  };
}

// ---------- Geräte und Verbindungen ----------

/**
 * @typedef {object} ConnRow
 * @property {string} k fester Schlüssel
 * @property {string} title
 * @property {string} value kurzer Zustand
 * @property {string} detail
 * @property {Tone} tone
 * @property {{bars: number | null, text: string} | null} wifi Signalbalken
 */

const joinParts = (/** @type {(string | null | false | undefined)[]} */ parts) =>
  parts.filter(Boolean).join(' · ');

/**
 * Zeilen „Verbindungen“: Live-Stream, Sensor-/Funkstation, Trainer (auch die Bluetooth-Verbindung), Pulsgurt,
 * die beiden ESP32 mit WLAN und die Aufzeichnung. Bei veraltetem Strom steht „Stand vor Unterbrechung“ davor
 * und die Töne werden grau.
 * @param {any} snap letztes Bild (auch veraltet)
 * @param {{stale: boolean, snapAt: number, now: number, recordingError?: string | null, recording?: boolean,
 *   sampleIntervalMs?: number}} o snapAt: Browserzeit des Bilds; now: Serverzeit (ms) für „letztes Ereignis“
 * @returns {ConnRow[]}
 */
export function connectionRows(
  snap,
  {stale, snapAt, now, recordingError = null, recording = false, sampleIntervalMs = 1000},
) {
  /** @type {ConnRow[]} */
  const rows = [
    {
      k: 'stream',
      title: 'Live-Stream',
      value: !snap ? 'Keine Daten' : stale ? 'Unterbrochen' : 'Verbunden',
      detail: snapAt ? `letzte Daten ${clockTime(snapAt, {seconds: true})}` : 'Noch keine Daten empfangen',
      tone: snap && !stale ? 'ok' : 'crit',
      wifi: null,
    },
  ];
  if (snap) {
    const d = snap.devices ?? {},
      links = snap.links ?? {},
      m = snap.measurements ?? {},
      hw = hardwareOf(snap);
    const detail = (/** @type {(string | null | false | undefined)[]} */ parts) => {
      const body = joinParts(parts);
      return stale ? (body ? `Stand vor Unterbrechung: ${body}` : 'Stand vor Unterbrechung') : body;
    };
    const tone = (/** @type {Tone} */ t) => (stale ? 'idle' : t);
    const ago = (/** @type {unknown} */ iso) => {
      const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
      return Number.isFinite(t) ? ageLabel(Math.max(0, (now - t) / 1000)) : null;
    };
    for (const k of ['sensor', ...(hw.fan.present ? ['fan'] : [])]) {
      const l = links[k] ?? {},
        dev = k === 'sensor' ? d.sensorstation : d.funkstation;
      const since = l.connected && l.since ? Date.parse(l.since) : NaN;
      const last = ago(l.lastEventAt);
      rows.push({
        k: `link-${k}`,
        title: l.label ?? (k === 'sensor' ? 'Sensorstation' : 'Funkstation'),
        value: l.connected ? 'Verbunden' : 'Getrennt',
        detail: detail([
          l.host ? `${l.host}${l.addressSource ? ` (${l.addressSource})` : ''}` : null,
          Number.isFinite(since) && `seit ${clockTime(since)}`,
          last && `letztes Ereignis ${last}`,
          !l.connected && l.error,
          dev?.restarts ? `${dev.restarts}× neu gestartet` : null,
          dev?.resetReason ? `letzter Neustartgrund: ${dev.resetReason}` : null,
        ]),
        tone: tone(l.connected ? 'ok' : k === 'sensor' ? 'crit' : 'warn'),
        wifi: null,
      });
    }
    if (hw.trainer.present) {
      const kk = d.kickr ?? {},
        ble = kk.ble ?? {};
      const reason = snap.readiness?.kickr?.reason;
      rows.push({
        k: 'trainer',
        title: hw.trainer.name,
        value: kk.fresh ? 'Frische Daten' : kk.connected ? 'Verbunden, keine Daten' : 'Nicht verbunden',
        detail: detail(['über Sensorstation', !kk.fresh && typeof reason === 'string' && reason]),
        tone: tone(kk.fresh ? 'ok' : 'warn'),
        wifi: null,
      });
      rows.push(
        !ble.configured
          ? {
              k: 'trainer-ble',
              title: `${hw.trainer.name} über Bluetooth`,
              value: 'Nicht eingerichtet',
              detail: 'Paket trainer_ble.yaml fehlt',
              tone: 'idle',
              wifi: null,
            }
          : {
              k: 'trainer-ble',
              title: `${hw.trainer.name} über Bluetooth`,
              value: ble.fresh ? 'Daten fließen' : ble.link ? 'Verbunden, keine Daten' : 'Nicht verbunden',
              detail: detail([
                Number.isFinite(ble.ageSeconds) && `letztes Paket ${ageLabel(ble.ageSeconds)}`,
                Number.isFinite(ble.rssi) && `Signal ${num(ble.rssi)} dBm`,
              ]),
              tone: tone(ble.fresh ? 'ok' : 'warn'),
              wifi: null,
            },
      );
    }
    if (hw.heartRate.present) {
      const active =
        typeof d.activeCoros === 'string' && !/^keine[rn]?$/i.test(d.activeCoros.trim())
          ? d.activeCoros
          : null;
      rows.push({
        k: 'hr',
        title: hw.heartRate.name,
        value: d.pulsePresent ? 'Signal' : 'Kein Signal',
        detail: detail(['Pulsgurt', active && `aktiver Sensor ${active}`]),
        tone: tone(d.pulsePresent ? 'ok' : 'warn'),
        wifi: null,
      });
    }
    const esp = (
      /** @type {string} */ k,
      /** @type {string} */ title,
      /** @type {any} */ dev,
      /** @type {string} */ wifiKey,
      /** @type {(string | null | false | undefined)[]} */ extra,
    ) => {
      const w = m[wifiKey];
      const bars = isLive(w) ? wifiBars(w.value) : null;
      rows.push({
        k,
        title,
        value: dev?.online ? 'Online' : 'Offline',
        detail: detail([
          bars !== null ? `WLAN ${num(w.value)} dBm (${WIFI_TEXT[bars]})` : 'WLAN unbekannt',
          ...extra,
        ]),
        tone: tone(dev?.online ? (bars !== null && bars <= 1 ? 'warn' : 'ok') : 'crit'),
        wifi: bars !== null ? {bars, text: `WLAN ${WIFI_TEXT[bars]}`} : null,
      });
    };
    const ss = d.sensorstation;
    esp('esp-sensor', 'ESP32 Sensorstation', ss, 'sensorWifi', [
      Number.isFinite(ss?.freeHeap) && `freier Speicher ${num(ss.freeHeap / 1024)} kB`,
      typeof ss?.firmware === 'string' && ss.firmware && `Firmware ${ss.firmware}`,
    ]);
    if (hw.fan.present)
      esp('esp-fan', 'ESP32 Funkstation', d.funkstation, 'fanWifi', [
        typeof d.funkstation?.firmware === 'string' &&
          d.funkstation.firmware &&
          `Firmware ${d.funkstation.firmware}`,
      ]);
  }
  rows.push({
    k: 'recording',
    title: 'Trainingsaufzeichnung',
    value: recordingError ? 'Fehler' : recording ? 'Läuft' : 'Bereit',
    detail: recordingError
      ? `Fehler: ${recordingError}`
      : `${num(1000 / (sampleIntervalMs || 1000))} Messpunkt/s, auf dem Server`,
    tone: recordingError ? 'crit' : recording ? 'ok' : 'idle',
    wifi: null,
  });
  return rows;
}

/**
 * Meta-Zeile des Abschnitts „Verbindungen“.
 * @param {any} snap
 * @param {boolean} stale
 * @param {number} snapAt
 */
export const connectionMeta = (snap, stale, snapAt) =>
  !snap ? 'keine Daten' : stale ? `Stand ${clockTime(snapAt, {seconds: true})}` : 'live';

/** Plätze der Bluetooth-Auswahl. */
export const SLOT_ROLE = {heartRate: 'Pulsgurt', trainer: 'Trainer'};

/**
 * Bluetooth-Geräte in der Nähe je Platz (Pulsgurt, Trainer). Gesperrt, solange eine Auswahl läuft oder der
 * Strom veraltet ist; ein schon gewähltes Gerät (bzw. „Automatisch“, wenn aktiv) lässt sich nicht erneut wählen.
 * key ändert sich nur, wenn sich der Aufbau ändert (Signalstärken und Sperren werden an Ort und Stelle gesetzt).
 * @param {any} snap
 * @param {{stale?: boolean, busy?: boolean}} [o]
 */
export function nearbyView(snap, {stale = false, busy = false} = {}) {
  const hw = hardwareOf(snap);
  const slots = /** @type {('heartRate' | 'trainer')[]} */ (['heartRate', 'trainer']).filter(
    k => hw[k].present,
  );
  const n = snap?.nearby;
  const locked = busy || stale || !snap;
  const connected = Boolean(snap?.links?.sensor?.connected);
  /** @type {string | null} */
  let empty = null;
  /** Erklärung zum Leertext (title-Attribut) */
  let emptyHint = '';
  let meta = '';
  if (!snap) empty = 'Keine Live-Daten';
  else if (!n?.available) {
    meta = connected ? 'ohne Gerätesuche' : 'Sensorstation getrennt';
    empty = connected ? 'Firmware ohne Gerätesuche' : 'Sensorstation getrennt';
    if (connected) emptyHint = 'Neue Firmware aus esphome/sensorstation.yaml flashen.';
  } else meta = stale ? 'gesperrt' : `${n.devices?.length ?? 0} gefunden`;
  const list = empty ? [] : (n.devices ?? []);
  const view = slots.map(slot => {
    const state = n?.[slot] ?? {selected: null, auto: true, unknown: false};
    const chosen = state.auto ? null : state.selected;
    const devices = list.filter((/** @type {any} */ d) => d.kind === slot);
    const known = devices.find((/** @type {any} */ d) => d.mac === chosen);
    return {
      slot,
      title: `${hw[slot].name} (${SLOT_ROLE[slot]})`,
      status: state.unknown
        ? 'Wahl unbekannt (nach Neustart) – einmal neu wählen'
        : state.auto
          ? 'Automatisch'
          : `Fest: ${known?.name || chosen}${known ? '' : ' (gerade nicht in Reichweite)'}`,
      auto: Boolean(state.auto),
      autoLocked: locked || Boolean(state.auto),
      devices: devices.map((/** @type {any} */ d) => {
        const selected = d.mac === chosen;
        return {
          key: `${slot}-${d.mac}`,
          mac: d.mac,
          name: d.name || 'Ohne Namen',
          signal: Number.isFinite(d.rssi) ? `${num(d.rssi)} dBm` : '—',
          bars: Number.isFinite(d.rssi) ? wifiBars(d.rssi) : null,
          selected,
          locked: locked || selected,
          label: selected ? 'Gewählt' : 'Wählen',
        };
      }),
      empty: devices.length ? null : 'Kein Gerät in Reichweite',
    };
  });
  return {
    visible: slots.length > 0,
    meta,
    empty,
    emptyHint,
    locked,
    slots: view,
    key: JSON.stringify([empty, view.map(s => [s.slot, s.title, s.devices.map(d => [d.mac, d.name])])]),
  };
}

/**
 * Die zwölf Kanäle der Datenqualität. need: nur anzeigen, wenn dieses Gerät eingerichtet ist.
 * @type {{k: string, label: string, unit: string, d: number, need: 'trainer' | 'heartRate' | 'room' | 'fan' | null}[]}
 */
export const CHANNELS = [
  {k: 'power', label: 'Leistung', unit: 'W', d: 0, need: 'trainer'},
  {k: 'avg3', label: 'Leistung 3 s Ø', unit: 'W', d: 0, need: 'trainer'},
  {k: 'avg15', label: 'Leistung 15 s Ø', unit: 'W', d: 0, need: 'trainer'},
  {k: 'avg30', label: 'Leistung 30 s Ø', unit: 'W', d: 0, need: 'trainer'},
  {k: 'rulePower', label: 'Regelwatt (Lüfter)', unit: 'W', d: 0, need: 'trainer'},
  {k: 'heartRate', label: 'Puls', unit: 'bpm', d: 0, need: 'heartRate'},
  {k: 'cadence', label: 'Kadenz', unit: 'rpm', d: 0, need: 'trainer'},
  {k: 'speed', label: 'Trainer-Speed', unit: 'km/h', d: 1, need: 'trainer'},
  {k: 'temperature', label: 'Raumtemperatur', unit: '°C', d: 1, need: 'room'},
  {k: 'humidity', label: 'Luftfeuchte', unit: '%', d: 0, need: 'room'},
  {k: 'sensorWifi', label: 'WLAN Sensorstation', unit: 'dBm', d: 0, need: null},
  {k: 'fanWifi', label: 'WLAN Funkstation', unit: 'dBm', d: 0, need: 'fan'},
];

/** @type {Record<string, Tone>} */
const STATUS_TONE = {
  valid: 'ok',
  stale: 'warn',
  unavailable: 'warn',
  disconnected: 'crit',
  invalid: 'crit',
  stream: 'crit',
  missing: 'idle',
};

/**
 * Datenqualität: je Kanal Status, Wert und Alter. Bei veraltetem Strom gilt kein Wert als live; das Alter
 * zählt die Zeit seit dem letzten Bild mit.
 * @param {any} snap
 * @param {{stale: boolean, snapAt: number, now: number}} o snapAt und now: Browserzeit (ms)
 */
export function qualityRows(snap, {stale, snapAt, now}) {
  const m = snap?.measurements ?? {},
    hw = hardwareOf(snap);
  const since = snapAt ? Math.max(0, (now - snapAt) / 1000) : 0;
  return CHANNELS.filter(c => !c.need || hw[c.need].present).map(c => {
    const v = m[c.k];
    const status = !snap ? 'missing' : stale ? 'stream' : (v?.status ?? 'missing');
    return {
      k: c.k,
      label: c.label,
      status,
      statusText: STATUS_TEXT[status] ?? status,
      tone: STATUS_TONE[status] ?? 'idle',
      value: status === 'valid' && Number.isFinite(v?.value) ? `${num(v.value, c.d)} ${c.unit}` : '—',
      age: Number.isFinite(v?.ageSeconds) ? ageLabel(v.ageSeconds + since) : '—',
      entityId: typeof v?.entityId === 'string' ? v.entityId : '',
    };
  });
}

/**
 * Hinweis auf „Probleme und Abhilfe“, wenn der Browser Störungen sieht (reine Hinweise zählen nicht).
 * @param {{level: string, text: string}[]} issues aus ctx.issues()
 * @returns {{tone: 'warn' | 'crit', title: string, text: string} | null}
 */
export function problemLink(issues) {
  const list = (issues ?? []).filter(i => i.level === 'crit' || i.level === 'warn');
  if (!list.length) return null;
  const crit = list.filter(i => i.level === 'crit');
  const top = crit[0] ?? list[0];
  return {
    tone: crit.length ? 'crit' : 'warn',
    title: `${list.length} ${list.length === 1 ? 'Problem' : 'Probleme'} erkannt`,
    text: list.length > 1 ? `${top.text} (+${list.length - 1})` : top.text,
  };
}
