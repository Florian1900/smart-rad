// @ts-check
import {createHash, randomBytes, scrypt, scryptSync, timingSafeEqual} from 'node:crypto';
import {readFileSync, writeFileSync, renameSync} from 'node:fs';
import {log as rootLog} from './log.js';

const log = rootLog.child('auth');

// 30 days: the Fire TV cockpit must not ask for the PIN every evening. Sessions survive restarts (data/sessions.json, hashes only).
const TTL = 30 * 24 * 60 * 60 * 1000;
// Gleitende Sitzung: wer SMART RAD nutzt, bekommt höchstens einmal am Tag wieder volle 30 Tage (und ein neues
// Cookie). So fliegt der Fire TV nicht nach genau 30 Tagen mitten in der Fahrt raus.
const RENEW_MS = 24 * 60 * 60 * 1000;
// Fehlversuche je Adresse: nach 5 Fehlversuchen 5 min gesperrt.
const ADDRESS_LIMIT = 5;
const ADDRESS_LOCK_MS = 5 * 60_000;
// Fehlversuche über alle Adressen: ab 30 in 5 min wird nur noch gebremst (höchstens eine PIN-Prüfung je 2 s),
// nie gesperrt. Eine harte globale Sperre ließe sich von außen dauerhaft halten und sperrte dann auch die
// richtige PIN aus; die Bremse begrenzt Raten über viele Adressen trotzdem auf 150 Versuche je 5 min.
const GLOBAL_WINDOW_MS = 5 * 60_000;
const GLOBAL_SLOW_AFTER = 30;
const GLOBAL_SPACING_MS = 2000;
const PIN_PATTERN = /^[0-9]{6,12}$/;
const HASH_PATTERN = /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/;
/**
 * scrypt als Promise (promisify verliert bei scrypt die Typen der Optionen).
 * @param {string} pin
 * @param {Buffer} salt
 * @param {number} length
 * @param {import('node:crypto').ScryptOptions} options
 * @returns {Promise<Buffer>}
 */
const derive = (pin, salt, length, options) =>
  new Promise((resolve, reject) =>
    scrypt(pin, salt, length, options, (error, key) => (error ? reject(error) : resolve(key))),
  );
export function hashPin(pin, salt = randomBytes(16)) {
  if (!PIN_PATTERN.test(pin)) throw new Error('PIN muss 6 bis 12 Ziffern enthalten');
  const saltBuffer = Buffer.isBuffer(salt) ? salt : Buffer.from(salt, 'hex');
  return `scrypt$${saltBuffer.toString('hex')}$${scryptSync(pin, saltBuffer, 64, {N: 16384, r: 8, p: 1}).toString('hex')}`;
}
async function verify(pin, hash) {
  if (typeof pin !== 'string' || !PIN_PATTERN.test(pin)) return false;
  const parts = hash.split('$');
  if (
    parts.length !== 3 ||
    parts[0] !== 'scrypt' ||
    !/^[a-f0-9]{32}$/.test(parts[1]) ||
    !/^[a-f0-9]{128}$/.test(parts[2])
  )
    throw new Error('PIN-Hash ungültig');
  const actual = await derive(pin, Buffer.from(parts[1], 'hex'), 64, {N: 16384, r: 8, p: 1});
  return timingSafeEqual(actual, Buffer.from(parts[2], 'hex'));
}
function cookie(req, name) {
  const found = String(req.headers.cookie || '')
    .split(';')
    .map(x => x.trim())
    .find(x => x.startsWith(name + '='));
  return found?.slice(name.length + 1) || null;
}
/**
 * @typedef {object} PinAuthOptions
 * @property {string} pinHash scrypt-Hash aus secrets/pin_hash
 * @property {import('./types.js').Clock} [clock]
 * @property {number} [sessionMs]
 * @property {number} [renewMs] Sitzung frühestens nach dieser Zeit wieder verlängern (Standard 1 Tag)
 * @property {string | null} [sessionFile]
 * @property {boolean} [trustProxy] hinter einem Reverse-Proxy: Adresse aus dem letzten X-Forwarded-For-Eintrag
 * @property {import('./log.js').Logger} [logger]
 */
/** @typedef {{count: number, until: number, lastAt: number}} FailRate */
/**
 * @typedef {{ok: true, token: string} | {ok: false, limited: boolean, retryAfterMs?: number}} LoginResult
 */
export class PinAuth {
  /** @param {PinAuthOptions} options */
  constructor({
    pinHash,
    clock = () => Date.now(),
    sessionMs = TTL,
    renewMs = RENEW_MS,
    sessionFile = null,
    trustProxy = false,
    logger = log,
  }) {
    if (typeof pinHash !== 'string' || !HASH_PATTERN.test(pinHash.trim()))
      throw new Error('PIN-Hash ungültig oder fehlt');
    this.pinHash = pinHash.trim();
    this.clock = clock;
    this.sessionMs = sessionMs;
    this.renewMs = renewMs;
    this.sessionFile = sessionFile;
    this.trustProxy = trustProxy;
    this.log = logger;
    /** @type {Map<string, number>} Hash des Tokens → gültig bis */
    this.sessions = new Map();
    /** @type {Map<string, FailRate>} */
    this.fails = new Map();
    /** @type {number[]} Zeitpunkte der Fehlversuche (alle Adressen) im laufenden Fenster */
    this.globalFails = [];
    /** Nächste erlaubte PIN-Prüfung, solange global gebremst wird. */
    this.nextGlobalAt = 0;
    /** Bremse gerade aktiv (für eine einzige Warnung je Angriffswelle). */
    this.slowed = false;
    this.pending = 0;
    this.load();
  }
  load() {
    if (!this.sessionFile) return;
    try {
      const data = JSON.parse(readFileSync(this.sessionFile, 'utf8')),
        now = this.clock();
      // A changed PIN invalidates all stored sessions.
      if (data?.pin !== createHash('sha256').update(this.pinHash).digest('hex')) return;
      for (const [k, until] of data.sessions ?? [])
        if (
          /^[a-f0-9]{64}$/.test(k) &&
          Number.isFinite(until) &&
          until > now &&
          until <= now + this.sessionMs
        )
          this.sessions.set(k, until);
    } catch {
      // Keine oder unlesbare Sitzungsdatei: mit leerer Sitzungsliste starten.
    }
  }
  save() {
    if (!this.sessionFile) return;
    try {
      const tmp = this.sessionFile + '.tmp';
      writeFileSync(
        tmp,
        JSON.stringify({
          pin: createHash('sha256').update(this.pinHash).digest('hex'),
          sessions: [...this.sessions],
        }),
        {mode: 0o600},
      );
      renameSync(tmp, this.sessionFile);
    } catch (e) {
      log.error('Sitzungen nicht gespeichert', {err: e.message});
    }
  }
  /**
   * Adresse des Browsers für die Begrenzung der Fehlversuche. Hinter einem Reverse-Proxy (trustProxy) kommen
   * alle Anfragen von 127.0.0.1; dann zählt der letzte Eintrag von X-Forwarded-For – den hat der eigene Proxy
   * angehängt, alles davor kann der Browser selbst geschrieben haben.
   * @param {{headers: Record<string, string | string[] | undefined>, socket?: {remoteAddress?: string}}} req
   */
  address(req) {
    const socket = String(req.socket?.remoteAddress || 'unbekannt').replace(/^::ffff:/, '');
    if (!this.trustProxy) return socket;
    const header = req.headers['x-forwarded-for'];
    const last = String(Array.isArray(header) ? header.join(',') : (header ?? ''))
      .split(',')
      .map(x => x.trim())
      .filter(Boolean)
      .at(-1);
    return last && last.length <= 100 ? last.replace(/^::ffff:/, '') : socket;
  }
  /** @param {Parameters<PinAuth['address']>[0]} req */
  fingerprint(req) {
    return createHash('sha256').update(this.address(req)).digest('hex');
  }
  /**
   * Hash des Sitzungs-Tokens aus dem Cookie (oder null).
   * @param {{headers: Record<string, string | string[] | undefined>}} req
   */
  sessionKey(req) {
    const token = cookie(req, 'sr_session');
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    return {token, key: createHash('sha256').update(token).digest('hex')};
  }
  check(req) {
    const found = this.sessionKey(req);
    if (!found) return false;
    const until = this.sessions.get(found.key);
    if (!until) return false;
    if (until <= this.clock()) {
      this.sessions.delete(found.key);
      return false;
    }
    return true;
  }
  /**
   * Gleitende Sitzung: eine gültige Sitzung, die zuletzt vor mehr als renewMs (1 Tag) begonnen oder verlängert
   * wurde, gilt wieder volle sessionMs ab jetzt. Liefert dann das Token für ein neues Cookie, sonst null.
   * @param {{headers: Record<string, string | string[] | undefined>}} req
   * @returns {string | null}
   */
  renew(req) {
    const found = this.sessionKey(req);
    if (!found) return null;
    const until = this.sessions.get(found.key),
      now = this.clock();
    if (!until || until <= now || until - this.sessionMs > now - this.renewMs) return null;
    this.sessions.set(found.key, now + this.sessionMs);
    this.save();
    return found.token;
  }
  /**
   * @param {unknown} pin
   * @param {Parameters<PinAuth['address']>[0]} req
   * @returns {Promise<LoginResult>}
   */
  async login(pin, req) {
    const now = this.clock(),
      address = this.address(req),
      key = this.fingerprint(req);
    this.prune();
    const rate = this.fails.get(key) || {count: 0, until: 0, lastAt: 0};
    if (now < rate.until) return {ok: false, limited: true, retryAfterMs: rate.until - now};
    // Höchstens zwei scrypt-Prüfungen gleichzeitig (Rechenzeit).
    if (this.pending >= 2) return {ok: false, limited: true, retryAfterMs: 1000};
    // Viele Fehlversuche über alle Adressen: bremsen statt sperren (siehe GLOBAL_SLOW_AFTER).
    if (this.globalFails.length >= GLOBAL_SLOW_AFTER) {
      if (now < this.nextGlobalAt) return {ok: false, limited: true, retryAfterMs: this.nextGlobalAt - now};
      this.nextGlobalAt = now + GLOBAL_SPACING_MS;
      if (!this.slowed) {
        this.slowed = true;
        this.log.warn('Viele PIN-Fehlversuche von mehreren Adressen – Anmeldung wird gebremst', {
          fehlversuche: this.globalFails.length,
          minuten: GLOBAL_WINDOW_MS / 60_000,
        });
      }
    }
    // Reserve the attempt BEFORE awaiting, so concurrent requests cannot bypass limits.
    this.globalFails.push(now);
    this.pending++;
    this.fails.set(key, rate);
    let matches;
    try {
      matches = await verify(pin, this.pinHash);
    } finally {
      this.pending--;
    }
    if (!matches) {
      rate.count++;
      rate.lastAt = now;
      // Nie die PIN selbst loggen – nur Adresse und Zähler.
      if (rate.count >= ADDRESS_LIMIT) {
        rate.until = now + ADDRESS_LOCK_MS;
        rate.count = 0;
        this.log.warn('PIN-Anmeldung für diese Adresse gesperrt', {
          adresse: address,
          fehlversuche: ADDRESS_LIMIT,
          minuten: ADDRESS_LOCK_MS / 60_000,
        });
      } else this.log.warn('PIN-Fehlversuch', {adresse: address, fehlversuche: rate.count});
      this.fails.set(key, rate);
      return rate.until > now
        ? {ok: false, limited: true, retryAfterMs: rate.until - now}
        : {ok: false, limited: false};
    }
    this.fails.delete(key);
    // Richtige PIN: die vorab reservierte Stelle in der globalen Fehlerliste wieder freigeben.
    const reserved = this.globalFails.lastIndexOf(now);
    if (reserved >= 0) this.globalFails.splice(reserved, 1);
    const token = randomBytes(32).toString('hex');
    if (this.sessions.size >= 100) this.sessions.delete(this.sessions.keys().next().value);
    this.sessions.set(createHash('sha256').update(token).digest('hex'), this.clock() + this.sessionMs);
    this.save();
    return {ok: true, token};
  }
  logout(req) {
    const token = cookie(req, 'sr_session');
    if (token && this.sessions.delete(createHash('sha256').update(token).digest('hex'))) this.save();
  }
  cookieHeader(token, {secure = false} = {}) {
    return `sr_session=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.ceil(this.sessionMs / 1000)}${secure ? '; Secure' : ''}`;
  }
  clearCookie({secure = false} = {}) {
    return `sr_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
  }
  prune() {
    const now = this.clock();
    let gone = false;
    for (const [k, v] of this.sessions)
      if (v <= now) {
        this.sessions.delete(k);
        gone = true;
      }
    if (gone) this.save();
    this.globalFails = this.globalFails.filter(at => at > now - GLOBAL_WINDOW_MS);
    if (this.slowed && this.globalFails.length < GLOBAL_SLOW_AFTER) {
      this.slowed = false;
      this.log.info('PIN-Anmeldung wieder ungebremst');
    }
    for (const [key, rate] of this.fails)
      if (rate.until <= now && rate.lastAt <= now - ADDRESS_LOCK_MS) this.fails.delete(key);
  }
}
