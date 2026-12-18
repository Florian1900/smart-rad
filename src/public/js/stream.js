// @ts-check
// 4.0: Live-Strom (SSE, ?v=2). „state“ bringt das volle Bild, „live“ 1×/s Messwerte und geänderte Lüfterfelder;
// beides wird hier zu einem Bild zusammengeführt (state.snap) – die Ansichten sehen keinen Unterschied.
// Wächter: kommt 10 s nichts, wird neu verbunden (Fire TV im Standby, schwaches WLAN). Kommt nach mehr als
// 20 s Stille wieder etwas, wird der 15-min-Verlauf vom Server nachgeladen und eingefügt (sonst Loch).
// Gerätewechsel (Trainer, Sensorstation, Funkstation, Puls) gehen entprellt ins Ereignisprotokoll.
import {api} from './ui.js';
import {hardwareOf} from './core.js';

/** Ohne neue Daten gilt ein Bild nach 7 s als veraltet. */
export const STALE_MS = 7000;
const RECONNECT_MS = 10000;
export const BUFFER_MS = 15.5 * 60_000;
/** Nach so langer Stille den Verlauf nachladen. */
export const HISTORY_GAP_MS = 20_000;
/** Mindestabstand zweier Punkte im Puffer. */
const MIN_GAP_MS = 800;
/** Springt die Server-Uhr weiter zurück, beginnt der Puffer neu. */
const CLOCK_BACK_MS = 5000;

/**
 * Live-Teil in das letzte volle Bild einsetzen (reine Funktion, getestet). Lüfterfelder kommen nur bei
 * Änderung; null heißt „entfernt“ (Feld, smart oder die ganze Lüftersteuerung). Fehlt im Grundbild control
 * bzw. smart, bleibt es dabei – die Felder kommen mit dem nächsten vollen Bild (der Server rechnet so).
 * @param {any} base letztes volles Bild
 * @param {any} live
 */
export function mergeLive(base, live) {
  if (!base) return null;
  /** @type {Record<string, any>} */
  const measurements = {...base.measurements};
  for (const [k, m] of Object.entries(live.measurements ?? {})) measurements[k] = {...measurements[k], ...m};
  const c = base.control;
  const lc = live.control;
  let control = c;
  if (lc === null) control = null;
  else if (c && lc) {
    const {smart, ...rest} = lc;
    control = {...c, ...rest};
    if (smart === null) control.smart = null;
    else if (smart && c.smart) control.smart = {...c.smart, ...smart};
  }
  return {
    ...base,
    timestamp: live.timestamp ?? base.timestamp,
    measurements,
    control,
    training: 'training' in live ? live.training : (base.training ?? null),
  };
}

/**
 * Punkt an den Puffer hängen (ändert ihn): höchstens einer je 800 ms, älter als 15,5 min fällt heraus.
 * Springt die Server-Uhr zurück (Zeit gestellt), beginnt der Puffer neu – sonst würde jeder weitere
 * Punkt als „zu früh“ abgelehnt.
 * @param {any[]} buf
 * @param {{at: number}} p
 * @returns {boolean} übernommen
 */
export function pushPoint(buf, p) {
  if (!Number.isFinite(p.at)) return false;
  const last = buf.at(-1);
  if (last) {
    if (p.at < last.at - CLOCK_BACK_MS) buf.length = 0;
    else if (p.at - last.at < MIN_GAP_MS) return false;
  }
  buf.push(p);
  const cut = p.at - BUFFER_MS;
  let i = 0;
  while (i < buf.length && buf[i].at < cut) i++;
  if (i) buf.splice(0, i);
  return true;
}

/**
 * Verlauf vom Server und Puffer zusammenführen: sortiert, je 800 ms ein Punkt, höchstens 15,5 min.
 * @param {Array<{at: number}>} history
 * @param {Array<{at: number}>} buffer
 */
export function mergePoints(history, buffer) {
  const all = [...history, ...buffer].filter(p => Number.isFinite(p.at)).sort((a, b) => a.at - b.at);
  /** @type {any[]} */
  const out = [];
  for (const p of all) {
    const last = out.at(-1);
    if (!last || p.at - last.at >= MIN_GAP_MS) out.push(p);
  }
  const cut = (out.at(-1)?.at ?? 0) - BUFFER_MS;
  return out.filter(p => p.at >= cut);
}

/** Ein Gerätewechsel kommt erst ins Protokoll, wenn er so lange anhält (kurze Aussetzer nicht). */
export const DEVICE_HOLD_MS = 5000;

/**
 * Zustand der Geräte in einem Bild. null: nicht eingerichtet oder gerade nicht beurteilbar – Trainer und Puls
 * kommen über die Sensorstation; ist sie weg, zählt nur „Sensorstation offline“ (sonst drei Meldungen).
 * @param {any} s
 * @returns {Record<'sensor' | 'trainer' | 'pulse' | 'fan', boolean | null>}
 */
export function deviceStates(s) {
  const hw = hardwareOf(s);
  const l = s?.links ?? {},
    d = s?.devices ?? {};
  const sensor = Boolean(l.sensor?.connected);
  return {
    sensor,
    trainer: hw.trainer.present && sensor ? Boolean(d.kickr?.fresh) : null,
    pulse: hw.heartRate.present && sensor ? Boolean(d.pulsePresent) : null,
    fan: hw.fan.present ? Boolean(l.fan?.connected) : null,
  };
}

/**
 * Meldungen je Gerät: [an, aus, Ton bei aus].
 * @param {string} trainer Name des Trainers
 * @returns {Record<string, [string, string, string]>}
 */
const deviceTexts = trainer => ({
  sensor: ['Sensorstation online', 'Sensorstation offline', 'crit'],
  trainer: [`${trainer} liefert Daten`, `${trainer}: keine frischen Daten`, 'warn'],
  pulse: ['Pulssignal da', 'Pulssignal weg', 'warn'],
  fan: ['Funkstation online', 'Funkstation offline', 'warn'],
});

/**
 * Gerätewechsel fürs Protokoll: nur bei Zustandswechsel, entprellt (hold), nichts beim ersten Bild.
 * Kehrt ein Gerät vor Ablauf zum alten Zustand zurück, wird nichts gemeldet.
 * @param {number} [hold]
 * @returns {{next(s: any, now: number): {text: string, tone: string}[]}}
 */
export function createDeviceWatch(hold = DEVICE_HOLD_MS) {
  /** @type {Map<string, {on: boolean, next: boolean, since: number}>} on: zuletzt gemeldet bzw. erstes Bild */
  const seen = new Map();
  return {
    next(s, now) {
      /** @type {{text: string, tone: string}[]} */
      const out = [];
      const texts = deviceTexts(hardwareOf(s).trainer.name ?? 'Trainer');
      for (const [key, value] of Object.entries(deviceStates(s))) {
        const k = seen.get(key);
        if (value === null) {
          if (k) k.next = k.on; // nicht beurteilbar: angefangenen Wechsel verwerfen
          continue;
        }
        if (!k) {
          seen.set(key, {on: value, next: value, since: now});
          continue;
        }
        if (value === k.on) {
          k.next = value;
          continue;
        }
        if (value !== k.next) {
          k.next = value;
          k.since = now;
        }
        if (now - k.since < hold) continue;
        k.on = value;
        const [on, off, tone] = texts[key];
        out.push(value ? {text: on, tone: 'ok'} : {text: off, tone});
      }
      return out;
    },
  };
}

/**
 * @param {number} at
 * @param {(key: string) => number | null} get
 */
function toPoint(at, get) {
  return {
    at,
    power: get('power'),
    heartRate: get('heartRate'),
    cadence: get('cadence'),
    temperature: get('temperature'),
    speed: get('speed'),
    avg3: get('avg3'),
  };
}

/**
 * @param {ReturnType<typeof import('./store.js').createStore>} store
 * @param {{log: (text: string, tone?: string) => void, api?: {get: (path: string) => Promise<any>}}} deps
 *   api: im Test ersetzbar
 */
export function createStream(store, {log, api: http = api}) {
  const st = /** @type {any} */ (store.state);
  /** @type {EventSource | null} */
  let source = null;
  let lastAt = 0,
    openedAt = 0;
  /** @type {any} letztes volles Bild */
  let base = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retry;
  const devices = createDeviceWatch();

  function connect() {
    clearTimeout(retry);
    retry = undefined;
    source?.close();
    openedAt = Date.now();
    const es = (source = new EventSource('/api/events?v=2'));
    /** @param {string} name @param {(d: any) => void} fn */
    const listen = (name, fn) =>
      es.addEventListener(name, e => {
        if (es !== source) return;
        const now = Date.now();
        // Wieder Daten nach langer Stille (Standby, Funkloch): Lücke im Verlauf füllen.
        if (lastAt && now - lastAt > HISTORY_GAP_MS) loadHistory();
        lastAt = now;
        try {
          fn(JSON.parse(/** @type {MessageEvent} */ (e).data));
        } catch {
          // kaputtes Ereignis: überspringen, das nächste kommt in 1 s
        }
      });
    listen('state', s => {
      base = s;
      accept(s, 'state');
    });
    // Live-Teile bringen Lüfterfelder nur bei Änderung: deshalb fortschreiben statt nur einsetzen.
    listen('live', l => {
      const s = mergeLive(base, l);
      if (!s) return;
      base = s;
      accept(s, 'live');
    });
    listen('telemetry', s => {
      base = s;
      accept(s, 'state');
    });
    es.onopen = () => es === source && setStream('open');
    es.onerror = () => {
      if (es !== source) return;
      setStream('error');
      http.get('/api/me').catch(() => {});
      if (es.readyState === EventSource.CLOSED && !retry) retry = setTimeout(connect, 5000);
    };
  }
  /** @param {any} s @param {'state' | 'live'} kind */
  function accept(s, kind) {
    st.snap = s;
    st.snapAt = Date.now();
    const ts = Date.parse(s.timestamp);
    if (Number.isFinite(ts)) st.offset = ts - Date.now();
    pushBuffer(s, ts);
    for (const e of devices.next(s, Date.now())) log(e.text, e.tone);
    store.emit('live', ...(kind === 'state' ? ['state'] : []));
  }
  /** @param {boolean} [force] */
  function watch(force = false) {
    if (document.visibilityState !== 'visible') return;
    const silent = Date.now() - Math.max(lastAt, openedAt);
    if (silent > RECONNECT_MS || (force && silent > STALE_MS)) {
      setStream('error');
      connect();
    }
  }
  /** @param {'open' | 'error' | 'connecting'} v */
  function setStream(v) {
    if (st.stream === v) return;
    const before = st.stream;
    st.stream = v;
    if (v === 'open' && before === 'error') log('Live-Verbindung wieder da', 'ok');
    if (v === 'error' && before === 'open') log('Live-Verbindung unterbrochen – verbinde neu', 'crit');
    store.emit('live');
  }
  /** @param {any} s @param {number} at */
  function pushBuffer(s, at) {
    if (!Number.isFinite(at)) return;
    const m = s.measurements ?? {};
    pushPoint(
      st.buffer,
      toPoint(at, k => (m[k]?.status === 'valid' && Number.isFinite(m[k].value) ? m[k].value : null)),
    );
  }
  let historyBusy = false;
  async function loadHistory() {
    if (historyBusy) return;
    historyBusy = true;
    try {
      const d = await http.get('/api/history?minutes=15');
      const pts = (d?.points ?? [])
        .map((/** @type {any} */ p) => toPoint(Date.parse(p.at), k => (Number.isFinite(p[k]) ? p[k] : null)))
        .filter((/** @type {any} */ p) => Number.isFinite(p.at));
      st.buffer = mergePoints(pts, st.buffer);
      store.emit('buffer');
    } catch {
      // Verlauf ist Komfort: ohne ihn füllt der Strom den Puffer.
    } finally {
      historyBusy = false;
    }
  }
  return {connect, watch, loadHistory};
}
