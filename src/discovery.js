// @ts-check
// Adressen der ESP32: per mDNS gefunden, zuletzt bekannte IP als Rückfall in data/discovery.json.
import {readFileSync, writeFileSync, renameSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {resolveHost} from './mdns.js';
import {log as rootLog} from './log.js';

const log = rootLog.child('mdns');

/** Zuletzt bekannte IP je mDNS-Name; atomar gespeichert, damit ein Absturz die Datei nie halb schreibt. */
export class AddressBook {
  /** @param {string | null} file */
  constructor(file) {
    this.file = file;
    /** @type {Record<string, {address: string, at: string}>} */
    this.entries = {};
    if (!file) return;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      for (const [name, e] of Object.entries(data ?? {}))
        if (typeof e?.address === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(e.address))
          this.entries[name] = e;
    } catch {
      // Noch keine Datei: leer starten.
    }
  }
  /** @param {string} name */
  get(name) {
    return this.entries[name]?.address ?? null;
  }
  /**
   * @param {string} name
   * @param {string} address
   */
  set(name, address) {
    if (this.entries[name]?.address === address) return;
    this.entries[name] = {address, at: new Date().toISOString()};
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), {recursive: true});
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.entries, null, 2) + '\n', {mode: 0o600});
      renameSync(tmp, this.file);
    } catch (e) {
      log.warn('Adresse nicht gespeichert', {err: e.message});
    }
  }
}

/**
 * Findet einen ESP über seinen mDNS-Namen; sonst die zuletzt bekannte Adresse.
 * @param {object} options
 * @param {string} options.host mDNS-Name ohne .local, z. B. „smart-rad-sensor“
 * @param {AddressBook} options.book
 * @param {(host: string) => Promise<string | null>} [options.resolve]
 * @returns {() => Promise<{url: string, source: string}>}
 */
export function mdnsLocator({host, book, resolve = h => resolveHost(h)}) {
  return async () => {
    const ip = await resolve(host);
    if (ip) {
      if (book.get(host) !== ip) log.info('ESP gefunden', {host: `${host}.local`, address: ip});
      book.set(host, ip);
      return {url: `http://${ip}`, source: 'mDNS'};
    }
    const last = book.get(host);
    if (last) return {url: `http://${last}`, source: 'zuletzt bekannt'};
    throw new Error(`${host}.local nicht gefunden – ESP an und im selben Netz?`);
  };
}
