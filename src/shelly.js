// @ts-check
// 4.3: Shelly Gen2+ (z. B. Plug S Gen3) über HTTP-RPC. Gerät erkennen (/shelly, ohne Anmeldung), Zustand
// lesen (Switch.GetStatus) und schalten (Switch.Set mit Rückfall-Timer toggle_after). Ist im Shelly die
// Anmeldung an, antwortet er mit 401 und einer Digest-Aufforderung (SHA-256, Benutzer „admin“, Realm =
// Geräte-ID); dann wird die Anfrage einmal mit Anmeldung wiederholt.
//
// Sicherheit: Dieses Modul schaltet nur, was der Aufrufer verlangt. Welche Steckdose geschaltet werden darf,
// prüft heater.js über die Geräte-ID (verifyDevice) – nie allein über die IP-Adresse.
import {randomBytes} from 'node:crypto';
import {parseChallenge, digestAuthorization} from './esphome.js';

export const SHELLY_USER = 'admin';
const TIMEOUT_MS = 4000;
/** Host: IPv4, Name oder Name.local, optional mit Port – nichts, was die URL verbiegen könnte. */
const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$/i;
/** Geräte-ID wie „shellyplugsg3-aabbccddeeff“. */
export const DEVICE_ID_RE = /^shelly[a-z0-9]+-[a-f0-9]{6,16}$/;

export class ShellyError extends Error {
  /**
   * @param {string} message
   * @param {'unreachable' | 'auth' | 'rpc' | 'invalid'} code
   */
  constructor(message, code) {
    super(message);
    this.name = 'ShellyError';
    this.code = code;
  }
}

/** @param {unknown} host */
export const validHost = host => typeof host === 'string' && HOST_RE.test(host);

/**
 * @typedef {object} ShellyInfo
 * @property {string} id Geräte-ID (eindeutig, steht auf dem Gerät)
 * @property {string | null} model z. B. S3PL-00112EU
 * @property {number | null} gen
 * @property {string | null} app z. B. PlugSG3
 * @property {string | null} name in der Shelly-App vergebener Name
 * @property {string | null} ver Firmware
 * @property {boolean} authEnabled
 *
 * @typedef {object} SwitchStatus
 * @property {boolean} output
 * @property {number | null} apower W
 * @property {number | null} voltage V
 * @property {number | null} energyWh Zählerstand
 * @property {number | null} tempC Temperatur im Stecker
 * @property {string[]} errors z. B. overtemp, overpower
 * @property {number | null} timerStartedAt s (Unix), wenn ein Rückfall-Timer läuft
 * @property {number | null} timerDuration s
 */

/** @param {unknown} v */
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Antwort von Switch.GetStatus vereinheitlichen.
 * @param {any} r
 * @returns {SwitchStatus}
 */
export function switchStatus(r) {
  if (!r || typeof r.output !== 'boolean')
    throw new ShellyError('Unerwartete Antwort der Steckdose', 'invalid');
  return {
    output: r.output,
    apower: num(r.apower),
    voltage: num(r.voltage),
    energyWh: num(r.aenergy?.total),
    tempC: num(r.temperature?.tC),
    errors: Array.isArray(r.errors)
      ? r.errors.filter((/** @type {unknown} */ e) => typeof e === 'string')
      : [],
    timerStartedAt: num(r.timer_started_at),
    timerDuration: num(r.timer_duration),
  };
}

export class ShellyClient {
  /**
   * @param {{host: string, password?: string | null, expectId?: string | null, fetch?: typeof fetch,
   *   timeoutMs?: number}} options expectId: Geräte-ID, die antworten muss (RPC-Antwort „src“, Digest-Realm)
   */
  constructor({host, password = null, expectId = null, fetch: f = globalThis.fetch, timeoutMs = TIMEOUT_MS}) {
    if (!validHost(host)) throw new ShellyError('Ungültige Adresse der Steckdose', 'invalid');
    this.host = host;
    this.password = password || null;
    this.expectId = expectId;
    this.fetch = f;
    this.timeoutMs = timeoutMs;
    this.nc = 0;
    this.rpcId = 0;
  }

  /**
   * @param {string} path
   * @param {RequestInit} [init]
   */
  async request(path, init = {}) {
    try {
      return await this.fetch(`http://${this.host}${path}`, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (e) {
      throw new ShellyError(
        `Steckdose nicht erreichbar (${this.host}): ${/** @type {Error} */ (e)?.name === 'TimeoutError' ? 'keine Antwort' : 'keine Verbindung'}`,
        'unreachable',
      );
    }
  }

  /** Geräte-Steckbrief (ohne Anmeldung). @returns {Promise<ShellyInfo>} */
  async info() {
    const res = await this.request('/shelly');
    if (!res.ok) throw new ShellyError(`Steckdose antwortet mit ${res.status}`, 'invalid');
    /** @type {any} */
    let j;
    try {
      j = await res.json();
    } catch {
      throw new ShellyError('Kein Shelly unter dieser Adresse', 'invalid');
    }
    if (typeof j?.id !== 'string' || !DEVICE_ID_RE.test(j.id))
      throw new ShellyError('Kein Shelly Gen2+ unter dieser Adresse', 'invalid');
    return {
      id: j.id,
      model: typeof j.model === 'string' ? j.model : null,
      gen: num(j.gen),
      app: typeof j.app === 'string' ? j.app : null,
      name: typeof j.name === 'string' && j.name ? j.name.slice(0, 64) : null,
      ver: typeof j.ver === 'string' ? j.ver : null,
      authEnabled: j.auth_en === true,
    };
  }

  /**
   * JSON-RPC über POST /rpc; bei 401 einmal mit Digest-Anmeldung.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   */
  async rpc(method, params = {}) {
    const body = JSON.stringify({id: ++this.rpcId, method, params});
    const headers = {'Content-Type': 'application/json'};
    let res = await this.request('/rpc', {method: 'POST', headers, body});
    if (res.status === 401) {
      if (!this.password)
        throw new ShellyError('Steckdose verlangt ein Passwort (in den Einstellungen eintragen)', 'auth');
      const challenge = parseChallenge(res.headers.get('www-authenticate'));
      if (!challenge || challenge.scheme !== 'digest')
        throw new ShellyError('Steckdose verlangt eine unbekannte Anmeldung', 'auth');
      // Shelly Gen2+: immer SHA-256 mit qop=auth, Realm = Geräte-ID. Nichts anderes beantworten – kein
      // schwächerer Hash (MD5) des Passworts an ein Gerät, das sich nicht als die eigene Steckdose ausweist.
      const p = challenge.params;
      if (
        (p.algorithm ?? '').toUpperCase() !== 'SHA-256' ||
        !String(p.qop ?? '')
          .split(/\s*,\s*/)
          .includes('auth')
      )
        throw new ShellyError('Steckdose verlangt eine unbekannte Anmeldung (nicht SHA-256)', 'auth');
      if (this.expectId && p.realm !== this.expectId)
        throw new ShellyError(
          `Unter ${this.host} antwortet ein anderes Gerät (${String(p.realm).slice(0, 40)})`,
          'unreachable',
        );
      await res.body?.cancel().catch(() => {});
      const authorization = digestAuthorization({
        username: SHELLY_USER,
        password: this.password,
        method: 'POST',
        uri: '/rpc',
        challenge,
        nc: ++this.nc,
        cnonce: randomBytes(8).toString('hex'),
      });
      res = await this.request('/rpc', {
        method: 'POST',
        headers: {...headers, Authorization: authorization},
        body,
      });
      if (res.status === 401) throw new ShellyError('Passwort der Steckdose falsch', 'auth');
    }
    /** @type {any} */
    let j = null;
    try {
      j = await res.json();
    } catch {
      // unten gemeldet
    }
    // Antwort eines anderen Geräts (neue IP per DHCP): nie als Zustand der eigenen Steckdose nehmen
    if (this.expectId && typeof j?.src === 'string' && j.src !== this.expectId)
      throw new ShellyError(
        `Unter ${this.host} antwortet ein anderes Gerät (${j.src.slice(0, 40)})`,
        'unreachable',
      );
    if (j?.error)
      throw new ShellyError(
        `Steckdose meldet: ${String(j.error.message ?? j.error.code).slice(0, 120)}`,
        'rpc',
      );
    if (!res.ok || !j || !('result' in j))
      throw new ShellyError(`Steckdose antwortet mit ${res.status}`, 'rpc');
    return j.result;
  }

  /** @returns {Promise<SwitchStatus>} */
  async status() {
    return switchStatus(await this.rpc('Switch.GetStatus', {id: 0}));
  }

  /**
   * Schalten. Mit toggleAfter (s) schaltet der Shelly nach Ablauf selbst um – beim Einschalten ist das der
   * Rückfall, falls SMART RAD, Server oder WLAN ausfallen.
   * @param {boolean} on
   * @param {number | null} [toggleAfter]
   */
  async set(on, toggleAfter = null) {
    /** @type {Record<string, unknown>} */
    const params = {id: 0, on};
    if (toggleAfter !== null) params.toggle_after = toggleAfter;
    const r = await this.rpc('Switch.Set', params);
    return {wasOn: r?.was_on === true};
  }

  async getConfig() {
    return this.rpc('Switch.GetConfig', {id: 0});
  }

  /** @param {Record<string, unknown>} config */
  async setConfig(config) {
    return this.rpc('Switch.SetConfig', {id: 0, config});
  }
}
