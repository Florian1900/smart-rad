// ESP32 per mDNS finden: Paket-Parser (auch mit kaputten Paketen), Auflösung, Rückfall auf die zuletzt
// bekannte Adresse und neue Auflösung nach jedem Verbindungsabbruch.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encodeQuery, parsePacket, resolveHost, browseEsphome} from '../src/mdns.js';
import {AddressBook, mdnsLocator} from '../src/discovery.js';
import {EsphomeDevice} from '../src/esphome.js';
import {FakeEsphome} from '../scripts/fake-esphome.mjs';

/** DNS-Name als Labels. */
const name = n =>
  Buffer.concat([
    ...n.split('.').map(l => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])),
    Buffer.from([0]),
  ]);
const u16 = v => Buffer.from([v >> 8, v & 255]);
const u32 = v => Buffer.from([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
/** Ressourceneintrag: Name (Buffer), Typ, Daten. */
const rr = (owner, type, data) =>
  Buffer.concat([owner, u16(type), u16(0x8001), u32(120), u16(data.length), data]);
/** Antwortpaket mit n Einträgen (alle als Answer gezählt). */
const response = records =>
  Buffer.concat([Buffer.from([0, 0, 0x84, 0, 0, 0]), u16(records.length), u16(0), u16(0), ...records]);
const ip = s => Buffer.from(s.split('.').map(Number));

test('Parser: A-Antwort, Kompressions-Zeiger, PTR/SRV für die Gerätesuche', () => {
  const q = encodeQuery('smart-rad-sensor.local', 'A');
  assert.equal(q.readUInt16BE(4), 1, 'eine Frage');
  assert.deepEqual(q.subarray(12, 12 + 18), name('smart-rad-sensor.local').subarray(0, 18));

  // Antwort: Name voll, dann eine zweite A-Antwort mit Zeiger auf „local“ (Offset 12 + 17).
  const first = rr(name('smart-rad-sensor.local'), 1, ip('192.168.1.50'));
  const pointer = Buffer.concat([Buffer.from([3]), Buffer.from('fan'), Buffer.from([0xc0, 12 + 17])]);
  const packet = response([first, rr(pointer, 1, ip('192.168.1.51'))]);
  assert.deepEqual(
    parsePacket(packet)?.map(a => [a.name, a.address]),
    [
      ['smart-rad-sensor.local', '192.168.1.50'],
      ['fan.local', '192.168.1.51'],
    ],
  );

  const ptr = rr(name('_esphomelib._tcp.local'), 12, name('smart-rad-sensor._esphomelib._tcp.local'));
  const srv = rr(
    name('smart-rad-sensor._esphomelib._tcp.local'),
    33,
    Buffer.concat([u16(0), u16(0), u16(6053), name('smart-rad-sensor.local')]),
  );
  const a = rr(name('smart-rad-sensor.local'), 1, ip('192.168.1.50'));
  const parsed = parsePacket(response([ptr, srv, a])) ?? [];
  assert.equal(parsed[0].target, 'smart-rad-sensor._esphomelib._tcp.local');
  assert.deepEqual([parsed[1].target, parsed[1].port], ['smart-rad-sensor.local', 6053]);
});

test('Parser: kaputte Pakete werden verworfen, nie geworfen (auch 2000 Zufallspakete)', () => {
  const good = response([rr(name('x.local'), 1, ip('10.0.0.1'))]);
  assert.equal(parsePacket(good.subarray(0, good.length - 2)), null, 'abgeschnitten');
  const loop = Buffer.concat([Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from([0xc0, 12])]);
  assert.equal(parsePacket(loop), null, 'Zeiger auf sich selbst');
  assert.equal(parsePacket(Buffer.from([1, 2, 3])), null);
  // @ts-expect-error absichtlich falscher Typ
  assert.equal(parsePacket('kein Buffer'), null);
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 255;
  for (let i = 0; i < 2000; i++) {
    const buf = Buffer.from(Array.from({length: 12 + (i % 200)}, rnd));
    assert.doesNotThrow(() => parsePacket(buf));
  }
});

/** Fake-Socket: antwortet erst auf die n-te Anfrage. */
function fakeSocket({answerOn = 1, address = '192.168.1.77', host = 'smart-rad-sensor.local'} = {}) {
  const sent = [];
  /** @type {(msg: Buffer) => void} */
  let onMessage = () => {};
  let closed = false;
  const socket = {
    send(msg) {
      sent.push(msg);
      if (sent.length === answerOn) setImmediate(() => onMessage(response([rr(name(host), 1, ip(address))])));
      // Fremdes Gerät antwortet immer mit – darf nicht stören.
      setImmediate(() => onMessage(response([rr(name('drucker.local'), 1, ip('192.168.1.9'))])));
    },
    on(_e, fn) {
      onMessage = fn;
    },
    close() {
      closed = true;
    },
  };
  return {factory: async () => socket, sent, isClosed: () => closed};
}

test('Auflösung: mehrere Versuche, richtige Antwort, Socket wird geschlossen', async () => {
  const s = fakeSocket({answerOn: 2});
  assert.equal(await resolveHost('smart-rad-sensor', {timeoutMs: 20, socket: s.factory}), '192.168.1.77');
  assert.equal(s.sent.length, 2);
  assert.equal(s.isClosed(), true);
  const never = fakeSocket({answerOn: 99});
  assert.equal(
    await resolveHost('smart-rad-sensor', {timeoutMs: 10, attempts: 3, socket: never.factory}),
    null,
  );
  assert.equal(never.sent.length, 3);
  const ptr = fakeSocket();
  const devices = await browseEsphome({timeoutMs: 20, socket: ptr.factory});
  assert.deepEqual(devices, [], 'ohne PTR-Antwort keine Geräte');
});

test('Rückfall: zuletzt bekannte Adresse aus data/discovery.json, klare Meldung ohne jede Adresse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'srad-mdns-'));
  try {
    const file = join(dir, 'discovery.json');
    let answer = '192.168.1.80';
    const book = new AddressBook(file);
    const locate = mdnsLocator({host: 'smart-rad-fan', book, resolve: async () => answer});
    assert.deepEqual(await locate(), {url: 'http://192.168.1.80', source: 'mDNS'});
    assert.equal(JSON.parse(readFileSync(file, 'utf8'))['smart-rad-fan'].address, '192.168.1.80');
    answer = null;
    const again = mdnsLocator({
      host: 'smart-rad-fan',
      book: new AddressBook(file),
      resolve: async () => answer,
    });
    assert.deepEqual(await again(), {url: 'http://192.168.1.80', source: 'zuletzt bekannt'});
    const unknown = mdnsLocator({host: 'neu', book, resolve: async () => null});
    await assert.rejects(unknown(), /neu\.local nicht gefunden – ESP an und im selben Netz\?/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('nach einem Verbindungsabbruch wird neu aufgelöst: neue IP des ESP wird übernommen', async () => {
  const a = new FakeEsphome({pingMs: 100}),
    b = new FakeEsphome({pingMs: 100});
  const [urlA, urlB] = [await a.listen(), await b.listen()];
  let current = urlA;
  const links = [];
  const dev = new EsphomeDevice({
    label: 'Sensorstation',
    name: 'smart-rad-sensor.local',
    locate: async () => ({url: current, source: 'mDNS'}),
    retryMaxMs: 100,
    onLink: (connected, status) => links.push([connected, status.host]),
  });
  assert.equal(dev.status().host, 'smart-rad-sensor.local', 'Name, solange noch nicht gefunden');
  dev.start();
  try {
    const wait = async cond => {
      for (let i = 0; i < 100 && !cond(); i++) await new Promise(r => setTimeout(r, 20));
      assert.ok(cond());
    };
    await wait(() => dev.connected);
    assert.equal(dev.status().addressSource, 'mDNS');
    assert.equal(dev.host, new URL(urlA).host);
    current = urlB; // DHCP vergibt eine neue Adresse …
    await a.offline(); // … und der ESP startet neu
    await wait(() => dev.connected && dev.host === new URL(urlB).host);
    assert.deepEqual(links.at(-1), [true, new URL(urlB).host]);
  } finally {
    await dev.stop();
    await Promise.all([a.close().catch(() => {}), b.close()]);
  }
});

test('echte UDP-Strecke: Multicast-Anfrage und -Antwort über 224.0.0.251:5353', async () => {
  const dgram = await import('node:dgram');
  const responder = dgram.createSocket({type: 'udp4', reuseAddr: true});
  await new Promise(r => responder.bind(5353, () => r(undefined)));
  responder.addMembership('224.0.0.251');
  responder.on('message', msg => {
    if (msg.includes(Buffer.from('srad-test-esp')))
      responder.send(response([rr(name('srad-test-esp.local'), 1, ip('10.1.2.3'))]), 5353, '224.0.0.251');
  });
  try {
    assert.equal(await resolveHost('srad-test-esp', {timeoutMs: 300}), '10.1.2.3');
  } finally {
    responder.close();
  }
});
