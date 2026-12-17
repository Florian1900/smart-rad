// @ts-check
// Kleine Bausteine für HTTP-Antworten: JSON, statische Seiten, Server-Sent Events, CSRF-Prüfung, Body.
import {readFileSync} from 'node:fs';
import {once} from 'node:events';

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
 * Schutz gegen Cross-Site-Anfragen: gleiche Herkunft (oder PUBLIC_ORIGIN), eigener Header und JSON.
 * @param {Req} req
 * @param {string | null} [publicOrigin]
 */
export function originAllowed(req, publicOrigin = null) {
  const origin = req.headers.origin;
  try {
    const url = new URL(String(origin));
    return (
      ((publicOrigin && url.origin === publicOrigin) || req.headers.host === url.host) &&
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
