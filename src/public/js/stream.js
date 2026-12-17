// @ts-check
// 4.0: Live-Strom (SSE, ?v=2). „state“ bringt das volle Bild, „live“ 1×/s Messwerte und geänderte Lüfterfelder;
// beides wird hier zu einem Bild zusammengeführt (state.snap) – die Ansichten sehen keinen Unterschied.
// Wächter: kommt 10 s nichts, wird neu verbunden (Fire TV im Standby, schwaches WLAN).
import {api} from './ui.js';

/** Ohne neue Daten gilt ein Bild nach 7 s als veraltet. */
export const STALE_MS = 7000;
const RECONNECT_MS = 10000;
const BUFFER_MS = 15.5 * 60_000;

/**
 * Live-Teil in das letzte volle Bild einsetzen (reine Funktion, getestet).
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
  return {
    ...base,
    timestamp: live.timestamp ?? base.timestamp,
    measurements,
    control: c && lc ? {...c, ...lc, smart: c.smart && lc.smart ? {...c.smart, ...lc.smart} : c.smart} : c,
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
 * @param {{log: (text: string, tone?: string) => void}} deps
 */
export function createStream(store, {log}) {
  const st = /** @type {any} */ (store.state);
  /** @type {EventSource | null} */
  let source = null;
  let lastAt = 0,
    openedAt = 0;
  /** @type {any} letztes volles Bild */
  let base = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retry;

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
        lastAt = Date.now();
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
      api.get('/api/me').catch(() => {});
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
    const last = st.buffer.at(-1);
    if (last && at - last.at < 800) return;
    const m = s.measurements ?? {};
    st.buffer.push(
      toPoint(at, k => (m[k]?.status === 'valid' && Number.isFinite(m[k].value) ? m[k].value : null)),
    );
    const cut = at - BUFFER_MS;
    let i = 0;
    while (i < st.buffer.length && st.buffer[i].at < cut) i++;
    if (i) st.buffer.splice(0, i);
  }
  async function loadHistory() {
    try {
      const d = await api.get('/api/history?minutes=15');
      const pts = (d?.points ?? [])
        .map((/** @type {any} */ p) => toPoint(Date.parse(p.at), k => (Number.isFinite(p[k]) ? p[k] : null)))
        .filter((/** @type {any} */ p) => Number.isFinite(p.at));
      const merged = new Map();
      for (const p of [...pts, ...st.buffer]) merged.set(p.at, p);
      st.buffer = [...merged.values()].sort((a, b) => a.at - b.at);
      store.emit('buffer');
    } catch {
      // Verlauf ist Komfort: ohne ihn füllt der Strom den Puffer.
    }
  }
  return {connect, watch, loadHistory};
}
