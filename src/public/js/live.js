// @ts-check
// Live-Strom (Server-Sent Events) mit Frische-Wächter, 15-min-Puffer für die Diagramme und Ereignisprotokoll.
import {api} from './ui.js';

/** Ohne neue Daten gilt ein Bild nach 7 s als veraltet (der Server sendet etwa alle 2 s). */
export const STALE_MS = 7000;
/** Nach 10 s Stille wird der Strom neu aufgebaut. */
const RECONNECT_MS = 10000;
const BUFFER_MS = 15.5 * 60_000;

/** @param {any} app */
export function createLive(app) {
  const {state} = app;
  /** @type {EventSource | null} */
  let source = null;
  let lastSseAt = 0,
    openedAt = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null;

  function connect() {
    clearTimeout(retryTimer);
    retryTimer = null;
    source?.close();
    openedAt = Date.now();
    const es = (source = new EventSource('/api/events'));
    es.addEventListener('telemetry', e => {
      if (es !== source) return;
      lastSseAt = Date.now();
      let s;
      try {
        s = JSON.parse(e.data);
      } catch {
        return;
      }
      onSnapshot(s);
    });
    es.onopen = () => {
      if (es === source) setStream('open');
    };
    es.onerror = () => {
      if (es !== source) return;
      setStream('error');
      api.get('/api/me').catch(() => {});
      if (es.readyState === EventSource.CLOSED && !retryTimer) retryTimer = setTimeout(connect, 5000);
    };
  }
  // A silently dead connection (weak hut Wi-Fi, phone or Fire TV asleep) never fires onerror, so the
  // EventSource would stay "open" without data forever. The server sends telemetry about every 2 s,
  // so a longer silence means the stream is dead: rebuild it instead of waiting for a page reload.
  function watchStream(force = false) {
    if (document.visibilityState !== 'visible') return;
    const silent = Date.now() - Math.max(lastSseAt, openedAt);
    if (silent > RECONNECT_MS || (force && silent > STALE_MS)) {
      setStream('error');
      connect();
    }
  }
  function setStream(value) {
    if (state.stream === value) return;
    const before = state.stream;
    state.stream = value;
    if (value === 'open' && before === 'error') app.logEvent('Live-Stream wieder verbunden', 'ok');
    if (value === 'error' && before === 'open')
      app.logEvent('Live-Stream unterbrochen – Browser verbindet neu', 'crit');
  }
  /** @type {Record<string, boolean>} */
  const flags = {};
  function track(key, value, on, off, tone = 'warn') {
    if (flags[key] !== undefined && flags[key] !== value) app.logEvent(value ? on : off, value ? 'ok' : tone);
    flags[key] = value;
  }
  function onSnapshot(s) {
    state.snap = s;
    state.snapAt = Date.now();
    const ts = Date.parse(s.timestamp);
    if (Number.isFinite(ts)) state.offset = ts - Date.now();
    pushBuffer(s, ts);
    const d = s.devices ?? {};
    track(
      'kickr',
      Boolean(d.kickr?.fresh),
      'KICKR liefert frische Daten',
      'KICKR-Daten veraltet oder getrennt',
    );
    track('sensor', Boolean(d.sensorstation?.online), 'Sensorstation online', 'Sensorstation offline');
    track('fan', Boolean(d.funkstation?.online), 'Funkstation online', 'Funkstation offline');
    track('pulse', Boolean(d.pulsePresent), 'Pulssignal vorhanden', 'Pulssignal fehlt');
    app.emit('telemetry');
  }
  function pushBuffer(s, at) {
    if (!Number.isFinite(at)) return;
    const last = state.buffer.at(-1);
    if (last && at - last.at < 800) return; // ~1 Hz is enough for display
    const m = s.measurements ?? {};
    state.buffer.push(
      toPoint(at, k => (m[k]?.status === 'valid' && Number.isFinite(m[k].value) ? m[k].value : null)),
    );
    const cut = at - BUFFER_MS;
    let i = 0;
    while (i < state.buffer.length && state.buffer[i].at < cut) i++;
    if (i) state.buffer.splice(0, i);
  }
  async function loadHistory() {
    try {
      const data = await api.get('/api/history?minutes=15');
      const pts = (data?.points ?? [])
        .map(p => toPoint(Date.parse(p.at), k => (Number.isFinite(p[k]) ? p[k] : null)))
        .filter(p => Number.isFinite(p.at));
      const merged = new Map();
      for (const p of [...pts, ...state.buffer]) merged.set(p.at, p);
      state.buffer = [...merged.values()].sort((a, b) => a.at - b.at);
      app.emit('buffer');
    } catch {
      // Verlauf ist nur Komfort: ohne ihn füllt der Live-Stream den Puffer.
    }
  }
  return {connect, watchStream, loadHistory};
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
