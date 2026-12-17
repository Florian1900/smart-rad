// @ts-check
// Kleine Bausteine für HTTP-Antworten: JSON, statische Seiten, Server-Sent Events, CSRF-Prüfung, Body.
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {isIP} from 'node:net';
import {hostname as osHostname} from 'node:os';

/** @typedef {import('node:http').IncomingMessage} Req */
/** @typedef {import('node:http').ServerResponse} Res */
/** @typedef {{type: string, file: string, bytes?: Buffer}} StaticFile */

export const CSP =
  "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/**
 * @param {Res} res
 * @param {number} code
 * @param {unknown} data
 */
export function json(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

/**
 * @param {Res} res
 * @param {string} location
 */
export function redirect(res, location) {
  res.writeHead(302, {Location: location});
  res.end();
}

/**
 * HTML, Skripte und Stylesheets: einmal von der Platte gelesen, danach aus dem Speicher.
 * @param {Res} res
 * @param {StaticFile} file
 */
export function page(res, file) {
  res.writeHead(200, {
    'Content-Type': file.type,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CSP,
  });
  file.bytes ??= readFileSync(file.file);
  res.end(file.bytes);
}

/**
 * Schriftdateien dürfen eine Woche im Browser bleiben.
 * @param {Res} res
 * @param {StaticFile} file
 */
export function font(res, file) {
  file.bytes ??= readFileSync(file.file);
  res.writeHead(200, {'Content-Type': file.type, 'Cache-Control': 'private, max-age=604800'});
  res.end(file.bytes);
}

/**
 * Medien (4.0: Wachhalte-Video) mit Byte-Bereichen – Safari und manche TV-Browser spielen Videos nur so.
 * @param {import('node:http').IncomingMessage} req
 * @param {Res} res
 * @param {StaticFile} file
 */
export function media(req, res, file) {
  file.bytes ??= readFileSync(file.file);
  const bytes = /** @type {Buffer} */ (file.bytes);
  const head = {
    'Content-Type': file.type,
    'Cache-Control': 'private, max-age=604800',
    'Accept-Ranges': 'bytes',
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (!m || (m[1] === '' && m[2] === '')) {
    res.writeHead(200, {...head, 'Content-Length': bytes.length});
    return res.end(bytes);
  }
  let start = m[1] === '' ? bytes.length - Number(m[2]) : Number(m[1]);
  let end = m[1] === '' || m[2] === '' ? bytes.length - 1 : Number(m[2]);
  start = Math.max(0, start);
  end = Math.min(end, bytes.length - 1);
  if (start > end) {
    res.writeHead(416, {'Content-Range': `bytes */${bytes.length}`});
    return res.end();
  }
  res.writeHead(206, {
    ...head,
    'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
    'Content-Length': end - start + 1,
  });
  res.end(bytes.subarray(start, end + 1));
}

/**
 * Ein SSE-Ereignis. Ein Browser, der nichts mehr abholt (Puffer > 256 kB), wird getrennt.
 * @param {Res} res
 * @param {string} name
 * @param {unknown} data
 */
export function sendEvent(res, name, data) {
  if (res.destroyed || res.writableEnded) return;
  if (res.writableLength > 256 * 1024) {
    res.destroy();
    return;
  }
  res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Normalisiert eine Herkunft so, wie der Browser sie im Origin-Header schickt: Schema + Host + Port,
 * kleingeschrieben, ohne Standardport und ohne Schrägstrich (https://Rad.Example.org:443/ → https://rad.example.org).
 * @param {string | null | undefined} value
 * @returns {string | null} null, wenn es keine http(s)-Adresse ist
 */
export function normalizeOrigin(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Host-Name aus einem Host-Header: ohne Port, kleingeschrieben, IPv6 ohne Klammern, ohne Schlusspunkt.
 * @param {string | undefined} header
 * @returns {string | null} null bei einem ungültigen Header
 */
export function hostOf(header) {
  if (typeof header !== 'string' || !/^[A-Za-z0-9._\-[\]:]+$/.test(header)) return null;
  try {
    return new URL(`http://${header}`).hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Schutz gegen DNS-Rebinding: Eine fremde Webseite, deren Name kurzzeitig auf die Adresse von SMART RAD zeigt,
 * schickt ihren eigenen Namen im Host-Header. Erlaubt sind nur bekannte Namen:
 * - IP-Adressen (v4/v6) – über eine IP-Adresse gibt es kein Rebinding –, localhost und *.localhost,
 * - der Rechnername (z. B. „debian“, auch „debian.local“), eine Bind-Adresse mit Namen,
 * - der Host aus PUBLIC_ORIGIN (z. B. der Tailscale-Name rad.tailnet.ts.net – *.ts.net nur so, nie pauschal),
 * - zusätzliche Namen aus ALLOWED_HOSTS: „name“, „*.example.org“ (alle Unternamen) oder „*“ (keine Prüfung).
 * Ohne Host-Header (HTTP/1.0, Werkzeuge) gibt es keinen Browser und damit kein Rebinding: erlaubt.
 * @param {{publicOrigin?: string | null, bind?: string | null, allowed?: readonly string[] | null,
 *   hostname?: string}} [options]
 * @returns {(header: string | undefined) => boolean}
 */
export function hostCheck({publicOrigin = null, bind = null, allowed = null, hostname = osHostname()} = {}) {
  const exact = new Set(['localhost']);
  const suffixes = ['.localhost'];
  let any = false;
  const own = String(hostname ?? '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (own) {
    const short = own.split('.')[0];
    for (const name of [own, short, `${short}.local`]) exact.add(name);
  }
  const origin = normalizeOrigin(publicOrigin);
  if (origin) exact.add(/** @type {string} */ (hostOf(new URL(origin).host)));
  if (bind && !isIP(bind)) exact.add(bind.toLowerCase());
  for (const entry of allowed ?? []) {
    const name = String(entry).trim().toLowerCase().replace(/\.$/, '');
    if (name === '*') any = true;
    else if (name.startsWith('*.')) suffixes.push(name.slice(1));
    else if (name) exact.add(name);
  }
  return header => {
    if (any || header === undefined || header === '') return true;
    const host = hostOf(header);
    if (host === null) return false;
    return isIP(host) !== 0 || exact.has(host) || suffixes.some(s => host.endsWith(s));
  };
}

/**
 * Schutz gegen Cross-Site-Anfragen: gleiche Herkunft (oder PUBLIC_ORIGIN), eigener Header und JSON.
 * @param {Req} req
 * @param {string | null} [publicOrigin]
 */
export function originAllowed(req, publicOrigin = null) {
  const origin = req.headers.origin;
  const allowedOrigin = normalizeOrigin(publicOrigin);
  try {
    const url = new URL(String(origin));
    return (
      ((allowedOrigin && url.origin === allowedOrigin) || req.headers.host === url.host) &&
      ['http:', 'https:'].includes(url.protocol) &&
      req.headers['x-smart-rad-command'] === '1' &&
      String(req.headers['content-type'] || '').startsWith('application/json')
    );
  } catch {
    return false;
  }
}

/**
 * Liest einen JSON-Body mit Größenlimit. Fehler: 'too-large' (413) oder 'bad-json' (400).
 * @param {Req} req
 * @param {number} [max]
 * @returns {Promise<any>}
 */
export async function jsonBody(req, max = 4096) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > max) throw new Error('too-large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('bad-json');
  }
}

/**
 * Schreibt Teile einer Antwort mit Gegendruck: wartet, bis der Browser den Puffer abgeholt hat.
 * @param {Res} res
 * @param {Iterable<string>} chunks
 * @returns {Promise<boolean>} false, wenn die Verbindung unterwegs abbrach
 */
export async function streamChunks(res, chunks) {
  for (const chunk of chunks) {
    if (res.destroyed) return false;
    if (!res.write(chunk)) await once(res, 'drain', {signal: AbortSignal.timeout(30000)});
  }
  res.end();
  return true;
}
