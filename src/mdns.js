// @ts-check
// mDNS (Multicast-DNS, RFC 6762) mit Node-Bordmitteln: ESP32 im LAN über <name>.local finden, ohne feste IPs.
// Anfrage an 224.0.0.251:5353, Antworten werden von jedem Gerät per Multicast verteilt.
// Der Parser prüft jede Länge und jeden Kompressions-Zeiger: ein kaputtes Paket wird verworfen, nie geworfen.
import dgram from 'node:dgram';

export const MDNS_ADDRESS = '224.0.0.251';
export const MDNS_PORT = 5353;
const TYPE = {A: 1, PTR: 12, TXT: 16, SRV: 33};

/**
 * DNS-Name als Folge von Labels („smart-rad-sensor.local“ → 16 smart-rad-sensor 5 local 0).
 * @param {string} name
 */
function encodeName(name) {
  const parts = [];
  for (const label of name.replace(/\.$/, '').split('.')) {
    const bytes = Buffer.from(label, 'utf8');
    if (!bytes.length || bytes.length > 63) throw new Error(`Ungültiger DNS-Name: ${name}`);
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/**
 * mDNS-Anfrage (ID 0, eine Frage, Klasse IN).
 * @param {string} name
 * @param {'A' | 'PTR'} type
 */
export function encodeQuery(name, type) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // QDCOUNT
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(TYPE[type], 0);
  tail.writeUInt16BE(1, 2); // IN
  return Buffer.concat([header, encodeName(name), tail]);
}

/**
 * Liest einen (ggf. komprimierten) Namen. Gibt null bei kaputten Daten oder Zeiger-Schleifen.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {{name: string, next: number} | null}
 */
function readName(buf, offset) {
  const labels = [];
  let pos = offset,
    next = -1,
    jumps = 0;
  for (;;) {
    if (pos >= buf.length) return null;
    const len = buf[pos];
    if (len === 0) {
      pos += 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length || ++jumps > 20) return null;
      const target = ((len & 0x3f) << 8) | buf[pos + 1];
      if (next < 0) next = pos + 2;
      if (target >= buf.length) return null;
      pos = target;
      continue;
    }
    if (len > 63 || pos + 1 + len > buf.length) return null;
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return {name: labels.join('.'), next: next < 0 ? pos : next};
}

/**
 * @typedef {{name: string, type: number, ttl: number, address?: string, target?: string, port?: number}} Answer
 */
/**
 * Antworten und Zusatzeinträge eines mDNS-Pakets (A, PTR, SRV). Unbekannte Typen werden übersprungen.
 * @param {Buffer} buf
 * @returns {Answer[] | null} null bei kaputtem Paket
 */
export function parsePacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const qd = buf.readUInt16BE(4),
    count = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let pos = 12;
  for (let i = 0; i < qd; i++) {
    const q = readName(buf, pos);
    if (!q || q.next + 4 > buf.length) return null;
    pos = q.next + 4;
  }
  /** @type {Answer[]} */
  const out = [];
  for (let i = 0; i < count; i++) {
    const r = readName(buf, pos);
    if (!r || r.next + 10 > buf.length) return null;
    const type = buf.readUInt16BE(r.next),
      ttl = buf.readUInt32BE(r.next + 4),
      len = buf.readUInt16BE(r.next + 8),
      data = r.next + 10;
    if (data + len > buf.length) return null;
    const name = r.name.toLowerCase();
    if (type === TYPE.A && len === 4)
      out.push({name, type, ttl, address: [...buf.subarray(data, data + 4)].join('.')});
    else if (type === TYPE.PTR) {
      const t = readName(buf, data);
      if (t) out.push({name, type, ttl, target: t.name});
    } else if (type === TYPE.SRV && len >= 7) {
      const t = readName(buf, data + 6);
      if (t) out.push({name, type, ttl, port: buf.readUInt16BE(data + 4), target: t.name.toLowerCase()});
    }
    pos = data + len;
  }
  return out;
}

/**
 * @typedef {object} MdnsSocket
 * @property {(msg: Buffer, port: number, address: string) => void} send
 * @property {(event: 'message', fn: (msg: Buffer) => void) => void} on
 * @property {() => void} close
 * @property {() => number} [port] gebundener Port (5353 oder Ausweich-Port)
 */

/** Echte UDP-Socket: lauscht auf 5353 (geteilt mit Avahi), sonst auf einem freien Port. */
export async function openSocket() {
  /**
   * Neuer Socket, gebunden an port. Fehler beim Binden lehnen ab und schließen den Socket – ein
   * Socket, dessen bind() scheiterte, wird nie weiterverwendet.
   * @param {number} port
   * @returns {Promise<import('node:dgram').Socket>}
   */
  const bound = port =>
    new Promise((resolve, reject) => {
      const s = dgram.createSocket({type: 'udp4', reuseAddr: true});
      const fail = (/** @type {Error} */ e) => {
        try {
          s.close();
        } catch {
          // schon zu
        }
        reject(e);
      };
      s.once('error', fail);
      s.bind(port, () => {
        s.off('error', fail);
        resolve(s);
      });
    });
  let socket;
  try {
    socket = await bound(MDNS_PORT);
  } catch {
    // Port 5353 belegt und nicht teilbar: Anfrage von einem freien Port (Antwort kommt dann per Unicast).
    socket = await bound(0);
  }
  // Ab hier nie unbehandelt werfen: ein dgram-Fehler ohne Zuhörer würde den Prozess beenden.
  socket.on('error', () => {});
  try {
    socket.addMembership(MDNS_ADDRESS);
  } catch {
    // Ohne Multicast-Mitgliedschaft (z. B. kein Netz) kommen nur Unicast-Antworten an.
  }
  return /** @type {MdnsSocket} */ ({
    send: (msg, port, address) => socket.send(msg, port, address),
    on: (event, fn) => socket.on(event, fn),
    close: () => socket.close(),
    port: () => socket.address().port,
  });
}

/**
 * Löst <name>.local in eine IPv4-Adresse auf (mehrere Versuche).
 * @param {string} host z. B. „smart-rad-sensor“ oder „smart-rad-sensor.local“
 * @param {{timeoutMs?: number, attempts?: number, socket?: () => Promise<MdnsSocket>}} [options]
 * @returns {Promise<string | null>}
 */
export async function resolveHost(host, {timeoutMs = 1000, attempts = 3, socket = openSocket} = {}) {
  const name = (host.endsWith('.local') ? host : `${host}.local`).toLowerCase();
  let s;
  try {
    s = await socket();
  } catch {
    return null;
  }
  try {
    return await new Promise(resolve => {
      let tries = 0;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      const done = (/** @type {string | null} */ v) => {
        if (timer) clearTimeout(timer);
        resolve(v);
      };
      s.on('message', msg => {
        const hit = parsePacket(msg)?.find(a => a.type === TYPE.A && a.name === name);
        if (hit?.address) done(hit.address);
      });
      const ask = () => {
        if (tries++ >= attempts) return done(null);
        s.send(encodeQuery(name, 'A'), MDNS_PORT, MDNS_ADDRESS);
        timer = setTimeout(ask, timeoutMs);
      };
      ask();
    });
  } finally {
    s.close();
  }
}

/**
 * Sucht ESPHome-Geräte im LAN (_esphomelib._tcp) und liefert Name, Hostname und Adresse.
 * @param {{timeoutMs?: number, socket?: () => Promise<MdnsSocket>}} [options]
 * @returns {Promise<{instance: string, host: string, address: string | null, port: number | null}[]>}
 */
export function browseEsphome(options = {}) {
  return browseService('_esphomelib._tcp.local', options);
}

/**
 * 4.3: Shelly-Geräte (Gen2+) im LAN (_shelly._tcp). Nur lesen – geschaltet wird hier nichts.
 * @param {{timeoutMs?: number, socket?: () => Promise<MdnsSocket>}} [options]
 */
export function browseShelly(options = {}) {
  return browseService('_shelly._tcp.local', options);
}

/**
 * Sucht Instanzen eines DNS-SD-Dienstes und liefert Name, Hostname und Adresse.
 * @param {string} service z. B. „_esphomelib._tcp.local“
 * @param {{timeoutMs?: number, socket?: () => Promise<MdnsSocket>}} [options]
 * @returns {Promise<{instance: string, host: string, address: string | null, port: number | null}[]>}
 */
async function browseService(service, {timeoutMs = 2000, socket = openSocket} = {}) {
  const s = await socket();
  /** @type {Map<string, {instance: string, host: string, address: string | null, port: number | null}>} */
  const found = new Map();
  /** @type {Map<string, string>} */
  const addresses = new Map();
  s.on('message', msg => {
    for (const a of parsePacket(msg) ?? []) {
      if (a.type === TYPE.PTR && a.name === service && a.target) {
        const instance = a.target.toLowerCase();
        if (!found.has(instance)) found.set(instance, {instance, host: '', address: null, port: null});
      } else if (a.type === TYPE.SRV && a.target) {
        const entry = found.get(a.name) ?? {instance: a.name, host: '', address: null, port: null};
        entry.host = a.target;
        entry.port = a.port ?? null;
        found.set(a.name, entry);
      } else if (a.type === TYPE.A && a.address) addresses.set(a.name, a.address);
    }
  });
  s.send(encodeQuery(service, 'PTR'), MDNS_PORT, MDNS_ADDRESS);
  await new Promise(r => setTimeout(r, timeoutMs));
  s.close();
  return [...found.values()].map(e => ({...e, address: addresses.get(e.host) ?? null}));
}
