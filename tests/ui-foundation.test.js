// 4.0: Fundament der neuen Oberfläche – Router mit Umleitungen, Geräteprofil, Steuerkreuz, Store.
import test from 'node:test';
import assert from 'node:assert/strict';

const {parseRoute} = await import('../src/public/js/nav.js');
const {nextIndex} = await import('../src/public/js/spatial.js');
const {createStore} = await import('../src/public/js/store.js');

test('Router: neue Adressen und Umleitungen der alten (Lesezeichen am Fire TV)', () => {
  const r = h => {
    const x = parseRoute(h);
    return [x.area, x.param, x.redirect];
  };
  assert.deepEqual(r(''), ['ride', null, null]);
  assert.deepEqual(r('#/'), ['ride', null, null]);
  assert.deepEqual(r('#/full'), ['full', null, null]);
  assert.deepEqual(r('#/history'), ['history', null, null]);
  assert.deepEqual(r('#/history/42'), ['history', '42', null]);
  assert.deepEqual(r('#/history/abc'), ['history', null, null]);
  assert.deepEqual(r('#/settings/cooling'), ['settings', 'cooling', null]);
  assert.deepEqual(r('#/overview'), ['ride', null, '#/']);
  assert.deepEqual(r('#/ride'), ['ride', null, '#/']);
  assert.deepEqual(r('#/race'), ['full', null, '#/full']);
  assert.deepEqual(r('#/tv'), ['full', null, '#/full']);
  assert.deepEqual(r('#/training'), ['history', null, '#/history']);
  assert.deepEqual(r('#/training/7'), ['history', '7', '#/history/7']);
  assert.deepEqual(r('#/cooling'), ['settings', 'cooling', '#/settings/cooling']);
  assert.deepEqual(r('#/system'), ['settings', null, '#/settings']);
  assert.deepEqual(r('#/unsinn'), ['ride', null, '#/']);
});

test('Geräteprofil: Fire TV, Handy, Tablet, PC', async () => {
  globalThis.localStorage ??= {getItem: () => null, setItem() {}};
  const {detectProfile} = await import('../src/public/js/device.js');
  const fire =
    'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Silk/120.3.1 like Chrome/120.0 Mobile Safari/537.36';
  assert.equal(detectProfile({width: 960, height: 540, coarse: false, hover: true, ua: fire}), 'tv');
  const phone = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile';
  assert.equal(detectProfile({width: 390, height: 844, coarse: true, hover: false, ua: phone}), 'phone');
  assert.equal(
    detectProfile({width: 844, height: 390, coarse: true, hover: false, ua: phone}),
    'phone',
    'quer',
  );
  assert.equal(detectProfile({width: 1180, height: 820, coarse: true, hover: false, ua: 'iPad'}), 'tablet');
  assert.equal(
    detectProfile({width: 1440, height: 900, coarse: false, hover: true, ua: 'Windows'}),
    'desktop',
  );
  assert.equal(detectProfile({width: 500, height: 900, coarse: false, hover: true, ua: 'Windows'}), 'phone');
});

test('Steuerkreuz: nächstes Element in Pfeilrichtung, Zeile vor Diagonale', () => {
  // Raster: A B C (oben), D E (unten, E unter C)
  const A = {x: 0, y: 0, w: 100, h: 50},
    B = {x: 120, y: 0, w: 100, h: 50},
    C = {x: 240, y: 0, w: 100, h: 50},
    D = {x: 0, y: 100, w: 100, h: 50},
    E = {x: 240, y: 100, w: 100, h: 50};
  const all = [A, B, C, D, E];
  const go = (from, dir) => {
    const others = all.filter(b => b !== from);
    const i = nextIndex(from, others, dir);
    return i < 0 ? null : 'ABCDE'[all.indexOf(others[i])];
  };
  assert.equal(go(A, 'right'), 'B');
  assert.equal(go(B, 'right'), 'C');
  assert.equal(go(C, 'right'), null, 'am Rand bleibt der Fokus');
  assert.equal(go(A, 'down'), 'D');
  assert.equal(go(C, 'down'), 'E');
  assert.equal(go(B, 'down'), 'D', 'gleich weit: der nähere Rand gewinnt');
  assert.equal(go(E, 'up'), 'C');
  assert.equal(go(D, 'right'), 'E');
  assert.equal(go(D, 'up'), 'A');
});

test('Store: Themen werden gebündelt, jede Ansicht einmal je Bild', () => {
  const queue = [];
  const s = createStore({n: 0}, {schedule: fn => queue.push(fn)});
  const calls = [];
  const off = s.on(['live', 'state'], topics => calls.push([...topics].sort().join(',')));
  s.set({n: 1}, 'live');
  s.emit('state');
  s.emit('workouts');
  assert.equal(queue.length, 1, 'ein Bild');
  queue.shift()();
  assert.deepEqual(calls, ['live,state,workouts']);
  assert.equal(s.state.n, 1);
  off();
  s.emit('live');
  queue.shift()();
  assert.equal(calls.length, 1, 'abgemeldet');
});

test('Live-Strom im Browser: live-Teil wird in das letzte volle Bild eingesetzt', async () => {
  const {mergeLive} = await import('../src/public/js/stream.js');
  const base = {
    timestamp: 't0',
    measurements: {
      power: {value: 100, status: 'valid', ageSeconds: 0, source: 'kickr'},
      humidity: {value: 45},
    },
    control: {mode: 'Automatik', levels: ['Aus', 'Stufe 1'], smart: {level: 'Stufe 1', profile: 'normal'}},
    links: {kickr: true},
  };
  const live = {
    timestamp: 't1',
    measurements: {power: {value: 250, status: 'valid', ageSeconds: 1}},
    control: {mode: 'Automatik', sentLevel: 'Stufe 2', smart: {level: 'Stufe 2'}},
  };
  const s = mergeLive(base, live);
  assert.equal(s.timestamp, 't1');
  assert.deepEqual(s.measurements.power, {value: 250, status: 'valid', ageSeconds: 1, source: 'kickr'});
  assert.equal(s.measurements.humidity.value, 45, 'nicht gesendete Messwerte bleiben');
  assert.equal(s.control.sentLevel, 'Stufe 2');
  assert.deepEqual(s.control.levels, ['Aus', 'Stufe 1'], 'Zustandsteil bleibt');
  assert.deepEqual(s.control.smart, {level: 'Stufe 2', profile: 'normal'});
  assert.deepEqual(s.links, {kickr: true});
  assert.equal(base.measurements.power.value, 100, 'Grundbild unverändert');
  assert.equal(mergeLive(null, live), null, 'ohne volles Bild nichts');
});
