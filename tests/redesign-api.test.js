import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bestEfforts, TrainingInsights} from '../src/insights.js';
import {hashPin, PinAuth} from '../src/auth.js';
import {TelemetryStore} from '../src/store.js';
import {WorkoutStore} from '../src/workouts.js';
import {createAppServer, MODULES, SHARED} from '../src/http.js';
const pub = join(dirname(fileURLToPath(import.meta.url)), '../src/public');
const series = (n, step, fn, offset = 0) =>
  Array.from({length: n}, (_, i) => ({at: offset + i * step * 1000, power: fn(i)}));
const watts = list => list.map(x => x.watts);

test('best efforts: time-weighted windows, 5 s only for 1 Hz data, gaps never bridged', () => {
  assert.deepEqual(watts(bestEfforts(series(1300, 1, () => 200))), [200, 200, 200, 200]);
  const legacy = bestEfforts(
    series(300, 5, () => 200),
    {dense: false},
  );
  assert.deepEqual(watts(legacy), [null, 200, 200, 200]);
  assert.equal(legacy[0].reason, 'sparse-sampling');
  const block = bestEfforts(series(1300, 1, i => (i >= 500 && i <= 560 ? 400 : 150)));
  assert.equal(block[0].watts, 400);
  assert.equal(block[1].watts, 400);
  assert.equal(block[1].startAt, 500000);
  assert.ok(block[2].watts < 400 && block[2].watts > 150);
  // a 4 s outage splits 1 Hz data; legacy data splits above 12 s
  const dense = bestEfforts([...series(200, 1, () => 300), ...series(200, 1, () => 300, 204000)]);
  assert.equal(dense[1].watts, 300);
  assert.equal(dense[2].watts, null);
  assert.equal(dense[2].reason, 'insufficient-data');
  const sparse = [...series(150, 5, () => 250), ...series(150, 5, () => 250, 780000)];
  assert.deepEqual(watts(bestEfforts(sparse, {dense: false})), [null, 250, 250, null]);
  // missing power splits as well; 0 W is valid data
  assert.equal(bestEfforts(series(130, 1, i => (i === 10 ? null : 0)))[1].watts, 0);
  assert.deepEqual(watts(bestEfforts([])), [null, null, null, null]);
});

test('training overview, list limit and frontend modules stay PIN protected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'srad-redesign-'));
  let now = 1_760_000_000_000;
  const workouts = new WorkoutStore(join(dir, 'w.sqlite'), {clock: () => now});
  const snap = p => ({
    measurements: {power: {status: 'valid', value: p}, heartRate: {status: 'valid', value: 150}},
    control: {lastCommand: 'Stufe II', mode: 'Manuell'},
  });
  workouts.setAthlete({ftp: 270, weightKg: 83}); // Zonen unten sind für FTP 270 gerechnet
  workouts.start('Sweet Spot', snap(240));
  for (let i = 0; i < 90; i++) {
    now += 1000;
    workouts.sample(snap(240));
  }
  workouts.stop(snap(240));
  workouts.setNotes(1, 'gut');
  const auth = new PinAuth({pinHash: hashPin('48151623')});
  const server = createAppServer(new TelemetryStore(), {auth, workouts});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let r = await fetch(base + '/api/training/overview?days=30');
    assert.equal(r.status, 401);
    for (const name of MODULES) {
      r = await fetch(`${base}/js/${name}.js`);
      assert.equal(r.status, 401, name);
    }
    r = await fetch(base + '/api/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base},
      body: JSON.stringify({pin: '48151623'}),
    });
    const cookie = r.headers.get('set-cookie').split(';')[0],
      h = {headers: {Cookie: cookie}};
    r = await fetch(base + '/api/training/overview?days=30', h);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.items.length, 1);
    const item = body.items[0];
    assert.equal(item.title, 'Sweet Spot');
    assert.equal(item.hasNotes, true);
    assert.equal(item.notes, undefined);
    assert.equal(item.lapCount, 1);
    assert.equal(item.sample_interval_ms, 1000);
    assert.equal(Math.round(item.analysis.zoneSeconds[2]), 90); // 240 W / FTP 270 = 89 % → Z3
    assert.equal(item.analysis.trainingMetricsStatus, 'short-duration');
    assert.deepEqual(watts(item.bestEfforts), [240, 240, null, null]);
    r = await fetch(base + '/api/training/overview?days=0', h);
    assert.equal(r.status, 400);
    r = await fetch(base + '/api/workouts?limit=201', h);
    assert.equal(r.status, 400);
    r = await fetch(base + '/api/workouts?limit=1', h);
    assert.equal((await r.json()).items.length, 1);
    r = await fetch(base + '/api/workouts/1', {
      method: 'DELETE',
      headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base, Cookie: cookie},
    });
    assert.equal(r.status, 200);
    r = await fetch(base + '/api/training/overview?days=30', h);
    assert.equal((await r.json()).items.length, 0);
    for (const name of MODULES) {
      r = await fetch(`${base}/js/${name}.js`, h);
      assert.equal(r.status, 200, name);
      assert.match(r.headers.get('content-type'), /text\/javascript/);
    }
    r = await fetch(base + '/js/../server.js', h);
    assert.equal(r.status, 404);
    r = await fetch(base + '/js/unknown.js', h);
    assert.equal(r.status, 404);
  } finally {
    await new Promise(r => server.close(r));
    workouts.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('frontend only references allowlisted, CSP-compatible assets', () => {
  const html = readFileSync(join(pub, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'inline style attributes are blocked by CSP');
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i, 'inline scripts are blocked by CSP');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'inline event handlers are blocked by CSP');
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:/i, 'no external resources');
  assert.deepEqual(
    readdirSync(join(pub, 'js'), {recursive: true})
      .map(f => String(f).replaceAll('\\', '/'))
      .filter(f => f.endsWith('.js'))
      .sort(),
    MODULES.map(m => `${m}.js`).sort(),
    'every module file is allowlisted',
  );
  assert.deepEqual(
    readdirSync(join(pub, 'shared')).sort(),
    SHARED.map(m => `${m}.js`).sort(),
    'every shared file is allowlisted',
  );
  for (const file of ['app.js', ...MODULES.map(m => `js/${m}.js`), ...SHARED.map(m => `shared/${m}.js`)]) {
    const src = readFileSync(join(pub, file), 'utf8');
    for (const [, spec] of src.matchAll(/^\s*(?:import|export)[^'"]*?from\s*['"]([^'"]+)['"]/gm)) {
      const target = new URL(spec, `http://x/${file}`).pathname;
      assert.ok(
        target === '/app.js' ||
          MODULES.some(m => target === `/js/${m}.js`) ||
          SHARED.some(m => target === `/shared/${m}.js`),
        `${file} imports ${spec}`,
      );
    }
    assert.doesNotMatch(src, /\.innerHTML\s*=|insertAdjacentHTML/, `${file}: use textContent/DOM APIs`);
    assert.doesNotMatch(src, /\beval\(|new Function\(/, `${file}: CSP forbids eval`);
    assert.doesNotMatch(
      src,
      /Math\.(max|min)\(\.\.\./,
      `${file}: spread over long point arrays can exceed the argument limit`,
    );
  }
});

test('FEHLER B7: die Übersicht über 365 Tage enthält alle Einheiten, nicht nur die letzten 200', async () => {
  const day = 86_400_000;
  let now = Date.parse('2026-11-03T18:00:00Z') - 300 * day;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  const snap = {measurements: {power: {status: 'valid', value: 200}}, control: null};
  for (let i = 0; i < 260; i++) {
    w.start(`Einheit ${i}`, snap);
    now += 60_000;
    w.stop(snap);
    // Zwei Einheiten pro Tag: nach jeder zweiten geht es zum nächsten Tag.
    now += i % 2 ? day - 120_000 : 0;
  }
  now = Date.parse('2026-11-03T18:00:00Z'); // heute: die letzte Einheit liegt rund 170 Tage zurück
  const insights = new TrainingInsights(w);
  const items = (await insights.overview(365)) ?? [];
  assert.equal(items.length, 260);
  assert.equal(new Set(items.map(x => x.id)).size, 260);
  assert.equal((await insights.overview(7))?.length, 0, 'die letzten 7 Tage waren frei');
  w.close();
});
