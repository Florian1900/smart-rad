// @ts-check
// DEVELOPMENT ONLY – simulierte Shelly-Steckdose (Gen2+ RPC) mit Heizung dahinter, für Tests und den Mock.
//   GET /shelly, POST /rpc (Switch.GetStatus, Switch.Set mit toggle_after, Switch.GetConfig, Switch.SetConfig)
//   Optional mit Digest-Anmeldung (SHA-256, Benutzer admin, Realm = Geräte-ID) wie das echte Gerät.
//   client() liefert dieselbe Schnittstelle wie ShellyClient ohne HTTP (für Zustandsmaschinen-Tests).
import http from 'node:http';
import {createHash, randomBytes} from 'node:crypto';
import {ShellyError, switchStatus} from '../src/shelly.js';
import {parseChallenge} from '../src/esphome.js';

export class FakeShelly {
  /**
   * @param {{id?: string, name?: string, heaterW?: number, password?: string | null, clock?: () => number}} [o]
   */
  constructor({
    id = 'shellyplugsg3-aabbccddeeff',
    name = 'Heizung Hütte',
    heaterW = 1500,
    password = null,
    clock = () => Date.now(),
  } = {}) {
    this.id = id;
    this.name = name;
    /** Leistung der Heizung, wenn Strom kommt (0: Schalter am Heizgerät aus). */
    this.heaterW = heaterW;
    this.password = password;
    this.clock = clock;
    this.output = false;
    /** @type {{startedAt: number, duration: number} | null} s */
    this.timer = null;
    /** @type {Record<string, unknown>} */
    this.config = {id: 0, name: null, initial_state: 'restore_last', auto_off: false, power_limit: 2500};
    /** @type {string[]} */
    this.errors = [];
    this.tempC = 32;
    this.energyWh = 0;
    this.lastAt = clock();
    /** true: antwortet nicht (WLAN weg) */
    this.down = false;
    /** Alle Switch.Set-Aufrufe (für Tests). @type {{on: boolean, toggle_after?: number, at: number}[]} */
    this.sets = [];
    /** Alle Switch.SetConfig-Aufrufe. @type {Record<string, unknown>[]} */
    this.configs = [];
    /** true: Switch.SetConfig scheitert (z. B. ältere Firmware) */
    this.configError = false;
  }

  /** Zeit fortschreiben: Rückfall-Timer, Zähler. */
  advance() {
    const now = this.clock();
    const s = now / 1000;
    if (this.timer && s >= this.timer.startedAt + this.timer.duration) {
      this.output = !this.output;
      this.timer = null;
    }
    this.energyWh += (this.power() * Math.max(0, now - this.lastAt)) / 3_600_000;
    this.lastAt = now;
  }
  power() {
    return this.output ? this.heaterW : 0;
  }
  info() {
    return {
      name: this.name,
      id: this.id,
      mac: this.id.split('-')[1].toUpperCase(),
      model: 'S3PL-00112EU',
      gen: 3,
      fw_id: '20250101-000000/1.4.4-g0000000',
      ver: '1.4.4',
      app: 'PlugSG3',
      auth_en: Boolean(this.password),
      auth_domain: this.password ? this.id : null,
    };
  }
  /**
   * @param {string} method
   * @param {any} params
   */
  rpc(method, params = {}) {
    this.advance();
    switch (method) {
      case 'Switch.GetStatus':
        return {
          id: 0,
          source: 'http',
          output: this.output,
          apower: this.power(),
          voltage: 231.2,
          current: this.power() / 231.2,
          aenergy: {total: Math.round(this.energyWh * 1000) / 1000},
          temperature: {tC: this.tempC, tF: (this.tempC * 9) / 5 + 32},
          ...(this.errors.length ? {errors: [...this.errors]} : {}),
          ...(this.timer
            ? {timer_started_at: this.timer.startedAt, timer_duration: this.timer.duration}
            : {}),
        };
      case 'Switch.Set': {
        if (typeof params.on !== 'boolean') throw Object.assign(new Error('Missing on'), {rpcCode: -103});
        const wasOn = this.output;
        this.output = params.on;
        this.timer =
          typeof params.toggle_after === 'number'
            ? {startedAt: this.clock() / 1000, duration: params.toggle_after}
            : null;
        this.sets.push({on: params.on, toggle_after: params.toggle_after, at: this.clock()});
        return {was_on: wasOn};
      }
      case 'Switch.GetConfig':
        return {...this.config};
      case 'Switch.SetConfig':
        if (this.configError) throw Object.assign(new Error('Invalid argument'), {rpcCode: -103});
        this.configs.push({...params.config});
        Object.assign(this.config, params.config ?? {});
        return {restart_required: false};
      default:
        throw Object.assign(new Error(`No handler for ${method}`), {rpcCode: 404});
    }
  }

  /** Dieselbe Schnittstelle wie ShellyClient, ohne HTTP. */
  client() {
    const down = () => {
      if (this.down) throw new ShellyError('Steckdose nicht erreichbar (fake): keine Antwort', 'unreachable');
    };
    return {
      info: async () => {
        down();
        const i = this.info();
        return {
          id: i.id,
          model: i.model,
          gen: i.gen,
          app: i.app,
          name: i.name,
          ver: i.ver,
          authEnabled: i.auth_en,
        };
      },
      status: async () => {
        down();
        return switchStatus(this.rpc('Switch.GetStatus', {id: 0}));
      },
      /** @param {boolean} on @param {number | null} [toggleAfter] */
      set: async (on, toggleAfter = null) => {
        down();
        const r = this.rpc('Switch.Set', {
          id: 0,
          on,
          ...(toggleAfter !== null ? {toggle_after: toggleAfter} : {}),
        });
        return {wasOn: r.was_on};
      },
      getConfig: async () => {
        down();
        return this.rpc('Switch.GetConfig', {id: 0});
      },
      /** @param {Record<string, unknown>} config */
      setConfig: async config => {
        down();
        return this.rpc('Switch.SetConfig', {id: 0, config});
      },
    };
  }

  /**
   * Als HTTP-Gerät lauschen.
   * @param {number} port
   * @param {string} [host]
   * @returns {Promise<http.Server>}
   */
  listen(port, host = '127.0.0.1') {
    const nonces = new Set();
    const server = http.createServer((req, res) => {
      const send = (/** @type {number} */ code, /** @type {any} */ body, headers = {}) => {
        res.writeHead(code, {'Content-Type': 'application/json', ...headers});
        res.end(JSON.stringify(body));
      };
      if (this.down) {
        req.socket.destroy();
        return;
      }
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'GET' && url.pathname === '/shelly') return send(200, this.info());
      if (url.pathname !== '/rpc' || req.method !== 'POST')
        return send(404, {code: 404, message: 'Not found'});
      let raw = '';
      req.on('data', c => (raw += c));
      req.on('end', () => {
        if (this.password && !this.authorized(req, nonces)) {
          const nonce = randomBytes(8).toString('hex');
          nonces.add(nonce);
          return send(
            401,
            {code: 401, message: 'Unauthorized'},
            {
              'WWW-Authenticate': `Digest qop="auth", realm="${this.id}", nonce="${nonce}", algorithm=SHA-256`,
            },
          );
        }
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return send(400, {code: -103, message: 'Bad JSON'});
        }
        try {
          send(200, {id: msg.id, src: this.id, result: this.rpc(msg.method, msg.params)});
        } catch (e) {
          send(200, {id: msg.id, src: this.id, error: {code: e.rpcCode ?? -1, message: e.message}});
        }
      });
    });
    return new Promise(resolve => server.listen(port, host, () => resolve(server)));
  }

  /**
   * Digest SHA-256 prüfen (wie das echte Gerät, Benutzer admin).
   * @param {http.IncomingMessage} req
   * @param {Set<string>} nonces
   */
  authorized(req, nonces) {
    const c = parseChallenge(String(req.headers.authorization ?? ''));
    if (!c || c.scheme !== 'digest') return false;
    const p = c.params;
    if (p.username !== 'admin' || !nonces.has(p.nonce)) return false;
    const H = (/** @type {string} */ s) => createHash('sha256').update(s).digest('hex');
    const ha1 = H(`admin:${this.id}:${this.password}`);
    const ha2 = H(`${req.method}:${p.uri}`);
    return p.response === H(`${ha1}:${p.nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`);
  }
}
