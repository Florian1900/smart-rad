// @ts-check
// SMART RAD - direct link to one ESPHome device via its web_server component.
// Reads the Server-Sent-Events stream /events (every published state arrives with our own
// receive time, so liveness is measured here, not trusted from elsewhere) and presses buttons
// via the REST API. Supports HTTP Digest (ESPHome "type: digest") and Basic auth.
import {createHash, randomBytes} from 'node:crypto';

export function parseChallenge(header) {
  const m = /^\s*([A-Za-z]+)\s*(.*)$/s.exec(header ?? '');
  if (!m) return null;
  /** @type {Record<string, string>} */
  const params = {};
  const re = /([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
  let x;
  while ((x = re.exec(m[2])))
    params[x[1].toLowerCase()] = x[2] !== undefined ? x[2].replace(/\\(.)/g, '$1') : x[3];
  return {scheme: m[1].toLowerCase(), params};
}

/** Value of an RFC 7616 Digest Authorization header (MD5, SHA-256, *-sess; qop=auth or none). */
export function digestAuthorization({username, password, method, uri, challenge, nc, cnonce}) {
  const p = challenge.params;
  const algorithm = (p.algorithm ?? 'MD5').toUpperCase();
  const H = s =>
    createHash(algorithm.startsWith('SHA-256') ? 'sha256' : 'md5')
      .update(s)
      .digest('hex');
  let ha1 = H(`${username}:${p.realm ?? ''}:${password}`);
  if (algorithm.endsWith('-SESS')) ha1 = H(`${ha1}:${p.nonce}:${cnonce}`);
  const ha2 = H(`${method}:${uri}`);
  const qop = p.qop
    ? p.qop
        .split(',')
        .map(s => s.trim().toLowerCase())
        .includes('auth')
      ? 'auth'
      : null
    : null;
  const ncHex = nc.toString(16).padStart(8, '0');
  const response = qop
    ? H(`${ha1}:${p.nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`)
    : H(`${ha1}:${p.nonce}:${ha2}`);
  const q = v => `"${String(v).replace(/(["\\])/g, '\\$1')}"`;
  const parts = [
    `username=${q(username)}`,
    `realm=${q(p.realm ?? '')}`,
    `nonce=${q(p.nonce ?? '')}`,
    `uri=${q(uri)}`,
    `algorithm=${p.algorithm ?? 'MD5'}`,
    `response=${q(response)}`,
  ];
  if (qop) parts.push(`qop=${qop}`, `nc=${ncHex}`, `cnonce=${q(cnonce)}`);
  if (p.opaque !== undefined) parts.push(`opaque=${q(p.opaque)}`);
  return `Digest ${parts.join(', ')}`;
}

/** Incremental text/event-stream parser (WHATWG rules: \r\n, \r or \n line ends; comments; multi-line data). */
export class SseParser {
  constructor(onEvent, maxBuffer = 64 * 1024) {
    this.onEvent = onEvent;
    this.maxBuffer = maxBuffer;
    this.event = '';
    /** @type {string[]} */
    this.data = [];
    this.pending = '';
  }
  reset() {
    this.event = '';
    this.data = [];
  }
  push(text) {
    this.pending += text;
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.pending);
      if (!m) break;
      if (m[0] === '\r' && m.index === this.pending.length - 1) break; // maybe the first half of \r\n
      const line = this.pending.slice(0, m.index);
      this.pending = this.pending.slice(m.index + m[0].length);
      this.line(line);
    }
    if (this.pending.length > this.maxBuffer) throw new Error('Ereignis zu groß');
  }
  line(l) {
    if (l === '') {
      if (this.data.length || this.event) this.onEvent(this.event || 'message', this.data.join('\n'));
      this.reset();
      return;
    }
    if (l[0] === ':') return;
    const i = l.indexOf(':');
    const field = i < 0 ? l : l.slice(0, i);
    const value = i < 0 ? '' : l.slice(i + 1).replace(/^ /, '');
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }
}

/** ESPHome may print NaN/inf for unavailable floats; JSON cannot carry them. */
export function parseStatePayload(text) {
  try {
    return JSON.parse(text);
  } catch {
    // Kein gültiges JSON: unten mit NaN/inf-Ersatz erneut versuchen.
  }
  try {
    return JSON.parse(text.replace(/(?<=[:,[]\s*)-?(?:nan|inf(?:inity)?)(?=\s*[,}\]])/gi, 'null'));
  } catch {
    return null;
  }
}

/** Abbruchgrund des Messwert-Wächters: der ESP pingt, schickt aber keine Werte (hängt, nicht WLAN). */
export const STALE_ERROR = 'Keine Messwerte mehr (nur noch Pings) – Verbindung neu aufgebaut';

function describe(error) {
  const code = error?.cause?.code ?? error?.code;
  const message = String(error?.message ?? '');
  if (message === 'state-watchdog' || error?.cause?.message === 'state-watchdog') return STALE_ERROR;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || /watchdog/i.test(message))
    return 'Keine Antwort (Zeitüberschreitung)';
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return 'Verbindung unterbrochen (WLAN?)';
  if (code === 'ECONNREFUSED') return 'Verbindung abgelehnt – web_server im ESP aktiv?';
  if (['EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code))
    return 'Nicht erreichbar – ESP an und im WLAN?';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Adresse unbekannt';
  const msg =
    error?.message === 'fetch failed' && error?.cause?.message
      ? `Verbindungsfehler: ${error.cause.message}`
      : error?.message;
  return String(msg ?? error ?? 'unbekannt').slice(0, 160);
}

/**
 * @typedef {object} EsphomeDeviceOptions
 * @property {string} [label]
 * @property {string | null} [url] Feste Adresse des ESP (mit oder ohne http://)
 * @property {string} [name] Anzeigename der Adresse, solange sie noch nicht gefunden ist (z. B. mDNS-Name)
 * @property {(() => Promise<{url: string, source: string}>) | null} [locate] Findet die Adresse vor jedem
 *   Verbindungsaufbau neu (mDNS); dann ist url nicht nötig
 * @property {string} [username]
 * @property {string | null} [password]
 * @property {typeof fetch} [fetchImpl]
 * @property {import('./types.js').Clock} [clock] Wanduhr für Zeitstempel
 * @property {import('./types.js').Clock} [mono] Monotone Uhr für den Messwert-Wächter (NTP-Sprünge
 *   verfälschen sonst die Wartezeit); Standard performance.now
 * @property {(event: import('./types.js').EsphomeStateEvent, at: number) => void} [onState]
 * @property {(connected: boolean, status: import('./types.js').LinkStatus) => void} [onLink]
 * @property {(at: number, status: import('./types.js').LinkStatus) => void} [onActivity] Jedes Ereignis (auch
 *   Ping) mit dem aktuellen Status – so bleiben „letztes Ereignis“ und „letzter Messwert“ im Store aktuell
 * @property {number} [watchdogMs] So lange darf gar nichts kommen (auch kein Ping)
 * @property {number} [stateWatchdogMs] So lange dürfen keine Messwerte kommen, solange Pings kommen
 *   (0 = aus). ESPHome pingt alle 10 s; ein ESP, der nur noch pingt, hängt – neu verbinden, dann schickt
 *   er alle Werte neu.
 * @property {number} [retryMaxMs]
 * @property {number} [requestTimeoutMs]
 */

/**
 * @param {string} url
 * @param {string | undefined} label
 */
function toBase(url, label) {
  const base = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`);
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error(`${label}: nur http(s) erlaubt`);
  return base;
}

export class EsphomeDevice {
  /** @param {EsphomeDeviceOptions} options */
  constructor({
    label,
    url = null,
    name,
    locate = null,
    username = 'smart-rad',
    password = null,
    fetchImpl = (input, init) => fetch(input, init),
    clock = () => Date.now(),
    mono = () => performance.now(),
    onState = () => {},
    onLink = () => {},
    onActivity = () => {},
    watchdogMs = 25000,
    stateWatchdogMs = 120000,
    retryMaxMs = 30000,
    requestTimeoutMs = 6000,
  }) {
    if (!url && !locate) throw new Error(`${label ?? 'ESPHome'}: Adresse fehlt`);
    /** @type {URL | null} Aktuelle Adresse; mit locate erst nach dem ersten Auffinden gesetzt */
    this.base = url ? toBase(url, label) : null;
    this.locate = locate;
    this.name = name ?? (url ? null : 'ESP');
    /** Woher die Adresse stammt: „fest konfiguriert“, „mDNS“ oder „zuletzt bekannt“ */
    this.addressSource = url ? 'fest konfiguriert' : null;
    this.label = label ?? 'ESPHome';
    this.username = username;
    this.password = password;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.mono = mono;
    this.onState = onState;
    this.onLink = onLink;
    this.onActivity = onActivity;
    this.watchdogMs = watchdogMs;
    this.stateWatchdogMs = stateWatchdogMs;
    this.retryMaxMs = retryMaxMs;
    this.requestTimeoutMs = requestTimeoutMs;
    /** @type {{scheme: string, params: Record<string, string>} | null} */
    this.challenge = null;
    this.nc = 0;
    this.stopped = true;
    this.attempt = 0;
    /** @type {AbortController | null} */
    this.abort = null;
    /** @type {(() => void) | null} */
    this.wake = null;
    /** @type {Promise<void> | null} */
    this.loop = null;
    this.connected = false;
    /** @type {string | null} */
    this.since = null;
    /** @type {string | null} */
    this.lastEventAt = null;
    /** @type {string | null} letzter Messwert (state-Ereignis) */
    this.lastStateAt = null;
    /** @type {string | null} */
    this.error = null;
    this.events = 0;
  }
  get host() {
    return this.base?.host ?? /** @type {string} */ (this.name);
  }
  status() {
    return {
      label: this.label,
      host: this.host,
      connected: this.connected,
      since: this.since,
      lastEventAt: this.lastEventAt,
      lastStateAt: this.lastStateAt,
      error: this.error,
      addressSource: this.addressSource,
    };
  }
  authorization(method, uri) {
    if (!this.challenge || this.password === null) return null;
    if (this.challenge.scheme === 'basic')
      return `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`;
    this.nc += 1;
    return digestAuthorization({
      username: this.username,
      password: this.password,
      method,
      uri,
      challenge: this.challenge,
      nc: this.nc,
      cnonce: randomBytes(8).toString('hex'),
    });
  }
  /**
   * One request with at most one authentication round-trip (also handles stale nonces).
   * @param {string} method
   * @param {string} path
   * @param {{signal?: AbortSignal, headers?: Record<string, string>}} [options]
   * @returns {Promise<Response>}
   */
  async request(method, path, {signal, headers = {}} = {}) {
    if (!this.base) throw new Error(`${this.label} noch nicht gefunden`);
    const url = new URL(path, this.base);
    const uri = url.pathname + url.search;
    for (let attempt = 0; ; attempt++) {
      /** @type {Record<string, string>} */
      const h = {...headers};
      const auth = this.authorization(method, uri);
      if (auth) h.Authorization = auth;
      const res = await this.fetchImpl(url, {method, headers: h, signal, redirect: 'error'});
      if (res.status !== 401 || attempt > 0 || this.password === null) return res;
      const challenge = parseChallenge(res.headers.get('www-authenticate'));
      await res.body?.cancel?.().catch(() => {});
      if (!challenge || !['digest', 'basic'].includes(challenge.scheme)) return res;
      this.challenge = challenge;
      this.nc = 0;
    }
  }
  /**
   * Anfrage mit Zeitlimit; Netzwerkfehler werden lesbar und als „wiederholbar“ markiert (retryable),
   * HTTP-Antworten (Passwort falsch, Taste fehlt) nicht.
   * @param {string} method
   * @param {string} path
   */
  async command(method, path) {
    if (!this.base) throw Object.assign(new Error(`${this.label} noch nicht gefunden`), {retryable: true});
    try {
      return await this.request(method, path, {signal: AbortSignal.timeout(this.requestTimeoutMs)});
    } catch (e) {
      throw Object.assign(new Error(describe(e)), {retryable: true, cause: e});
    }
  }
  async press(name) {
    const res = await this.command('POST', `/button/${encodeURIComponent(name)}/press`);
    await res.body?.cancel?.().catch(() => {});
    if (res.status === 401)
      throw new Error(this.password === null ? 'Passwort fehlt (secrets/esp_password)' : 'Passwort falsch');
    if (res.status === 404) throw new Error(`Taste „${name}“ gibt es auf dem ESP nicht`);
    if (!res.ok) throw new Error(`ESP antwortet mit HTTP ${res.status}`);
    return true;
  }

  /**
   * Schreibender Aufruf an eine Entität; Fehler lesbar (Passwort, Firmware zu alt, HTTP).
   * @param {string} path z. B. /text/Name/set?value=…
   * @param {string} name Entität für die Fehlermeldung
   */
  async write(path, name) {
    const res = await this.command('POST', path);
    await res.body?.cancel?.().catch(() => {});
    if (res.status === 401)
      throw new Error(this.password === null ? 'Passwort fehlt (secrets/esp_password)' : 'Passwort falsch');
    if (res.status === 404) throw new Error(`„${name}“ gibt es auf dem ESP nicht – Firmware aktualisieren`);
    if (!res.ok) throw new Error(`ESP antwortet mit HTTP ${res.status}`);
    return true;
  }

  /**
   * Setzt eine Text-Entität (ESPHome „text“), z. B. die Adresse eines Bluetooth-Slots.
   * @param {string} name
   * @param {string} value
   */
  async setText(name, value) {
    return this.write(`/text/${encodeURIComponent(name)}/set?value=${encodeURIComponent(value)}`, name);
  }

  /**
   * Setzt eine Zahl-Entität (ESPHome „number“), z. B. die Modellwerte der Eigenwärme (3.0).
   * @param {string} name
   * @param {number} value
   */
  async setNumber(name, value) {
    if (!Number.isFinite(value)) throw new Error(`„${name}“: kein gültiger Zahlenwert`);
    return this.write(
      `/number/${encodeURIComponent(name)}/set?value=${encodeURIComponent(String(value))}`,
      name,
    );
  }

  /**
   * Schaltet eine Schalter-Entität (ESPHome „switch“).
   * @param {string} name
   * @param {boolean} on
   */
  async setSwitch(name, on) {
    return this.write(`/switch/${encodeURIComponent(name)}/${on ? 'turn_on' : 'turn_off'}`, name);
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.loop = this.run();
  }
  async stop() {
    this.stopped = true;
    this.abort?.abort(new Error('stop'));
    this.wake?.();
    await this.loop?.catch(() => {});
    this.setLink(false, null);
  }
  setLink(connected, error) {
    const changed = connected !== this.connected || (!connected && error && error !== this.error);
    this.connected = connected;
    if (connected) {
      this.since = new Date(this.clock()).toISOString();
      this.error = null;
    } else if (error) this.error = error;
    if (changed) this.onLink(connected, this.status());
  }
  /** @param {number} ms */
  sleep(ms) {
    return /** @type {Promise<void>} */ (
      new Promise(resolve => {
        const t = setTimeout(resolve, ms);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      })
    );
  }
  async run() {
    while (!this.stopped) {
      // Monotone Uhr: ein Uhrzeitsprung (NTP) darf den Back-off nicht zurücksetzen oder verlängern.
      const started = this.mono();
      try {
        // Ohne feste Adresse vor jedem Verbindungsaufbau neu suchen (die IP kann sich ändern).
        if (this.locate) {
          const found = await this.locate();
          // stop() während der Suche: keinen Strom mehr öffnen (sonst wartet stop() bis zum Wächter).
          if (this.stopped) break;
          this.base = toBase(found.url, this.label);
          this.addressSource = found.source;
        }
        await this.stream();
        if (!this.stopped) this.setLink(false, 'Verbindung vom ESP beendet');
      } catch (e) {
        if (!this.stopped) this.setLink(false, describe(e));
      }
      if (this.stopped) break;
      if (this.mono() - started > 60000) this.attempt = 0; // a healthy session resets the back-off
      await this.sleep(Math.min(this.retryMaxMs, 1000 * 2 ** Math.min(this.attempt++, 5)));
    }
  }
  async stream() {
    const ac = new AbortController();
    this.abort = ac;
    /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
    let reader = null;
    // Den Strom beim Abbruch selbst schließen: fetch() hält sein Abbruchsignal nach dem Antwortkopf nur noch
    // schwach. Räumt Node den Speicher auf, bricht ac.abort() das Lesen nicht mehr ab – ein verstummter ESP
    // bliebe für immer „verbunden“, ohne Puls und Watt.
    ac.signal.addEventListener('abort', () => void reader?.cancel(ac.signal.reason).catch(() => {}), {
      once: true,
    });
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ac.abort(new Error('watchdog')), this.watchdogMs);
    };
    arm();
    // Zweiter Wächter: Pings allein halten die Verbindung nicht am Leben, es müssen auch Messwerte kommen.
    let lastState = this.mono();
    const stateTimer =
      this.stateWatchdogMs > 0
        ? setInterval(
            () => {
              if (this.connected && this.mono() - lastState > this.stateWatchdogMs)
                ac.abort(new Error('state-watchdog'));
            },
            Math.min(5000, this.stateWatchdogMs),
          )
        : null;
    try {
      const res = await this.request('GET', '/events', {
        signal: ac.signal,
        headers: {Accept: 'text/event-stream'},
      });
      if (res.status === 401) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(this.password === null ? 'Passwort fehlt (secrets/esp_password)' : 'Passwort falsch');
      }
      if (res.status === 404) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error('Kein web_server auf dem ESP (/events fehlt)');
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`ESP antwortet mit HTTP ${res.status}`);
      }
      const parser = new SseParser((name, data) => {
        const at = this.clock();
        this.lastEventAt = new Date(at).toISOString();
        if (!this.connected) this.setLink(true, null);
        if (name === 'state') {
          const event = parseStatePayload(data);
          if (event && typeof event === 'object') {
            this.events++;
            lastState = this.mono();
            this.lastStateAt = this.lastEventAt;
            this.onState(event, at);
          }
        }
        this.onActivity(at, this.status());
      });
      const decoder = new TextDecoder();
      reader = res.body.getReader();
      while (!this.stopped) {
        const {done, value} = await reader.read();
        if (ac.signal.aborted) throw ac.signal.reason;
        if (done) break;
        arm();
        parser.push(decoder.decode(value, {stream: true}));
      }
    } finally {
      clearTimeout(timer);
      if (stateTimer) clearInterval(stateTimer);
      if (this.abort === ac) this.abort = null;
      ac.abort(new Error('done'));
    }
  }
}
