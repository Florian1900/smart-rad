// @ts-check
// DEVELOPMENT/TEST ONLY: a small stand-in for an ESPHome device with web_server (v3).
// Serves /events (Server-Sent Events like ESPHome 2026.x) and POST /button/<name>/press,
// optionally behind HTTP Digest (MD5, qop=auth) or Basic auth.
import http from 'node:http';
import {createHash, randomBytes} from 'node:crypto';

const md5 = s => createHash('md5').update(s).digest('hex');
function parseAuth(header) {
  const m = /^Digest\s+(.*)$/s.exec(header ?? '');
  if (!m) return null;
  const out = {};
  for (const x of m[1].matchAll(/(\w+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g)) out[x[1]] = x[2] ?? x[3];
  return out;
}

/**
 * @typedef {object} FakeEsphomeOptions
 * @property {'digest' | 'basic' | null} [auth]
 * @property {string} [username]
 * @property {string} [password]
 * @property {string} [realm]
 * @property {string[]} [buttons]
 * @property {string[]} [texts] Text-Entitäten, die per /text/<Name>/set gesetzt werden dürfen
 * @property {Record<string, number>} [numbers] Zahl-Entitäten (3.0), per /number/<Name>/set setzbar
 * @property {Record<string, boolean>} [switches] Schalter (3.0), per /switch/<Name>/turn_on|turn_off
 * @property {number} [pingMs]
 * @property {'null' | 'raw'} [nanStyle] 'raw' sendet NaN wie ein echter ESP
 */
export class FakeEsphome {
  /** @param {FakeEsphomeOptions} [options] */
  constructor({
    auth = null,
    username = 'smart-rad',
    password = 'geheim',
    realm = 'Login Required',
    buttons = [],
    texts = [],
    numbers = {},
    switches = {},
    pingMs = 10000,
    nanStyle = 'null',
  } = {}) {
    this.auth = auth;
    this.username = username;
    this.password = password;
    this.realm = realm;
    this.pingMs = pingMs;
    this.nanStyle = nanStyle;
    this.buttons = new Set(buttons);
    /** @type {Map<string, string>} Text-Entitäten (Name → Wert) */
    this.texts = new Map(texts.map(n => [n, 'auto']));
    /** @type {Map<string, number>} */
    this.numbers = new Map(Object.entries(numbers));
    /** @type {Map<string, boolean>} */
    this.switches = new Map(Object.entries(switches));
    /** @type {[string, string | number | boolean][]} geschriebene Werte (für Tests) */
    this.writes = [];
    this.states = new Map(); // id -> payload
    this.clients = new Set();
    this.presses = [];
    this.silent = false; // keep sockets open but send nothing (tests the watchdog)
    this.failPress = null; // HTTP status to answer presses with
    this.nonce = randomBytes(8).toString('hex');
    this.requests = 0;
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.timer = setInterval(() => {
      if (!this.silent) for (const c of this.clients) c.write(`event: ping\ndata: {}\n\n`);
    }, pingMs);
    this.timer.unref?.();
    // Wie ESPHome: Zahlen und Schalter haben von Anfang an einen Zustand.
    for (const [name, v] of this.numbers) this.publish('number', name, v);
    for (const [name, v] of this.switches) this.publish('switch', name, v);
  }
  /**
   * @param {number} [port] 0 = freier Port
   * @returns {Promise<string>} Basis-URL des Fake-ESP
   */
  listen(port = 0) {
    return new Promise(r =>
      this.server.listen(port, '127.0.0.1', () => {
        const address = /** @type {import('node:net').AddressInfo} */ (this.server.address());
        this.port = address.port;
        r(`http://127.0.0.1:${address.port}`);
      }),
    );
  }
  /** ESP ganz weg (Strom aus, WLAN weg): Verbindungen trennen, Port schließen. */
  offline() {
    this.drop();
    return /** @type {Promise<void>} */ (new Promise(r => this.server.close(() => r())));
  }
  /** ESP wieder da, unter derselben Adresse. */
  online() {
    return this.listen(this.port);
  }
  /**
   * Neustart des ESP: Verbindungen brechen ab, die Laufzeit beginnt bei 0.
   * @param {string} uptimeName Name des Laufzeit-Sensors
   */
  reboot(uptimeName) {
    this.drop();
    this.publish('sensor', uptimeName, 1, 's');
  }
  close() {
    clearInterval(this.timer);
    for (const c of this.clients) c.destroy();
    this.clients.clear();
    return /** @type {Promise<void>} */ (new Promise(r => this.server.close(() => r())));
  }
  drop() {
    for (const c of this.clients) c.destroy();
    this.clients.clear();
  }

  authorized(req) {
    if (!this.auth) return true;
    const h = req.headers.authorization;
    if (this.auth === 'basic')
      return h === `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`;
    const a = parseAuth(h);
    if (!a || a.username !== this.username || a.nonce !== this.nonce || a.uri !== req.url) return false;
    const ha1 = md5(`${this.username}:${this.realm}:${this.password}`),
      ha2 = md5(`${req.method}:${a.uri}`);
    return a.response === md5(`${ha1}:${a.nonce}:${a.nc}:${a.cnonce}:${a.qop}:${ha2}`);
  }
  challenge(res) {
    const header =
      this.auth === 'basic'
        ? `Basic realm="${this.realm}"`
        : `Digest realm="${this.realm}", qop="auth", nonce="${this.nonce}", opaque="${md5('o')}"`; // exactly what ESPHome 2026.10 sends
    res.writeHead(401, {'WWW-Authenticate': header, 'Content-Type': 'text/plain'});
    res.end('401 Unauthorized');
  }
  payload(p) {
    let text = JSON.stringify(p);
    if (this.nanStyle === 'raw') text = text.replace('"value":null', '"value":NaN');
    return text;
  }
  handle(req, res) {
    this.requests++;
    if (!this.authorized(req)) return this.challenge(res);
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`retry: 30000\nid: 1\nevent: ping\ndata: {"title":"fake"}\r\n\r\n`);
      for (const p of this.states.values()) res.write(`event: state\ndata: ${this.payload(p)}\n\n`);
      this.clients.add(res);
      req.on('close', () => this.clients.delete(res));
      return;
    }
    const g = /^\/(sensor|binary_sensor|text_sensor)\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && g) {
      const p = this.states.get(`${g[1]}/${decodeURIComponent(g[2])}`);
      if (!p) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(this.payload(p));
      return;
    }
    const t = /^\/text\/(.+)\/set$/.exec(url.pathname);
    if (req.method === 'POST' && t && req.headers['content-length'] !== undefined) {
      const name = decodeURIComponent(t[1]);
      if (!this.texts.has(name)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const value = url.searchParams.get('value') ?? '';
      this.texts.set(name, value);
      this.publish('text', name, value);
      res.writeHead(200);
      res.end();
      return;
    }
    const n = /^\/number\/(.+)\/set$/.exec(url.pathname);
    const sw = /^\/switch\/(.+)\/(turn_on|turn_off)$/.exec(url.pathname);
    const hit = n ?? sw;
    if (req.method === 'POST' && hit && req.headers['content-length'] !== undefined) {
      const name = decodeURIComponent(hit[1]);
      if (n ? !this.numbers.has(name) : !this.switches.has(name)) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (n) {
        const v = Number(url.searchParams.get('value'));
        if (!Number.isFinite(v)) {
          res.writeHead(400);
          res.end();
          return;
        }
        this.numbers.set(name, v);
        this.writes.push([name, v]);
        this.publish('number', name, v);
      } else {
        const on = hit[2] === 'turn_on';
        this.switches.set(name, on);
        this.writes.push([name, on]);
        this.publish('switch', name, on);
      }
      res.writeHead(200);
      res.end();
      return;
    }
    const m = /^\/button\/(.+)\/press$/.exec(url.pathname);
    // Like ESPHome's ESP-IDF server: POST without Content-Length -> 411.
    if (req.method === 'POST' && req.headers['content-length'] === undefined) {
      res.writeHead(411);
      res.end();
      return;
    }
    if (req.method === 'POST' && m) {
      const name = decodeURIComponent(m[1]);
      if (!this.buttons.has(name)) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (this.failPress) {
        res.writeHead(this.failPress);
        res.end();
        return;
      }
      this.presses.push(name);
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  }
  /** Publish like ESPHome: every publish is sent, even with an unchanged value. */
  publish(domain, name, value, unit = '') {
    const id = `${domain}/${name}`;
    let state;
    if (domain === 'binary_sensor' || domain === 'switch') state = value ? 'ON' : 'OFF';
    else if (domain === 'text_sensor' || domain === 'text') state = value;
    else state = value === null ? 'NA' : `${value}${unit ? ` ${unit}` : ''}`;
    const p = {id, value, state};
    this.states.set(id, p);
    if (!this.silent) for (const c of this.clients) c.write(`event: state\ndata: ${this.payload(p)}\n\n`);
  }
}
