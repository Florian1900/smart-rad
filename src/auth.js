// @ts-check
import {createHash, randomBytes, scrypt, scryptSync, timingSafeEqual} from 'node:crypto';
import {readFileSync, writeFileSync, renameSync} from 'node:fs';
import {log as rootLog} from './log.js';

const log = rootLog.child('auth');

// 30 days: the Fire TV cockpit must not ask for the PIN every evening. Sessions survive restarts (data/sessions.json, hashes only).
const TTL = 30 * 24 * 60 * 60 * 1000;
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
 * @property {string | null} [sessionFile]
 */
export class PinAuth {
  /** @param {PinAuthOptions} options */
  constructor({pinHash, clock = () => Date.now(), sessionMs = TTL, sessionFile = null}) {
    if (typeof pinHash !== 'string' || !HASH_PATTERN.test(pinHash.trim()))
      throw new Error('PIN-Hash ungültig oder fehlt');
    this.pinHash = pinHash.trim();
    this.clock = clock;
    this.sessionMs = sessionMs;
    this.sessionFile = sessionFile;
    this.sessions = new Map();
    this.fails = new Map();
    this.globalFails = [];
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
  fingerprint(req) {
    return createHash('sha256')
      .update(String(req.socket.remoteAddress || 'unknown'))
      .digest('hex');
  }
  check(req) {
    const token = cookie(req, 'sr_session');
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return false;
    const key = createHash('sha256').update(token).digest('hex');
    const until = this.sessions.get(key);
    if (!until) return false;
    if (until <= this.clock()) {
      this.sessions.delete(key);
      return false;
    }
    return true;
  }
  async login(pin, req) {
    const now = this.clock(),
      key = this.fingerprint(req);
    this.prune();
    const rate = this.fails.get(key) || {count: 0, until: 0};
    if (now < rate.until || this.globalFails.length >= 30 || this.pending >= 2)
      return {ok: false, limited: true};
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
      if (rate.count >= 5) {
        rate.until = now + 5 * 60_000;
        rate.count = 0;
      }
      rate.lastAt = now;
      this.fails.set(key, rate);
      return {ok: false, limited: rate.until > now};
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
    this.globalFails = this.globalFails.filter(at => at > now - 5 * 60_000);
    for (const [key, rate] of this.fails)
      if (rate.until <= now && rate.lastAt <= now - 5 * 60_000) this.fails.delete(key);
  }
}
