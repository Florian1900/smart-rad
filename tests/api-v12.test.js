import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hashPin, PinAuth} from '../src/auth.js';
import {TelemetryStore} from '../src/store.js';
import {WorkoutStore} from '../src/workouts.js';
import {createAppServer} from '../src/http.js';

test('v1.2 athlete, lap, analysis and training totals remain protected by PIN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'srad-v12-api-'));
  const store = new TelemetryStore();
  let clockTime = 1_760_000_000_000;
  const workouts = new WorkoutStore(join(dir, 'workouts.sqlite'), {clock: () => clockTime});
  const auth = new PinAuth({pinHash: hashPin('67324587')});
  const server = createAppServer(store, {auth, workouts});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1', Origin: base};
  const post = (path, data, cookie, origin = base) =>
    fetch(base + path, {
      method: 'POST',
      headers: {...headers, Origin: origin, ...(cookie ? {Cookie: cookie} : {})},
      body: JSON.stringify(data),
    });
  try {
    let r = await fetch(base + '/api/athlete');
    assert.equal(r.status, 401);
    r = await post('/api/athlete', {ftp: 280, weightKg: 80});
    assert.equal(r.status, 401);
    r = await post('/api/login', {pin: '67324587'});
    assert.equal(r.status, 200);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    r = await fetch(base + '/api/athlete', {headers: {Cookie: cookie}});
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ftp, 200, 'neutraler Standard für neue Datenbanken');
    r = await post('/api/athlete', {ftp: 300, weightKg: 79.5}, cookie, 'https://evil.example');
    assert.equal(r.status, 403);
    r = await post('/api/athlete', {ftp: 300.3, weightKg: 79.5}, cookie);
    assert.equal(r.status, 400);
    r = await post('/api/athlete', {ftp: 300, weightKg: 79.5}, cookie);
    assert.equal(r.status, 200);
    r = await post('/api/workouts/start', {title: 'Zwift test'}, cookie);
    assert.equal(r.status, 200);
    const id = (await r.json()).workout.id;
    r = await post('/api/workouts/lap', {}, cookie);
    assert.equal(r.status, 409); // too soon
    clockTime += 5000;
    r = await post('/api/workouts/lap', {}, cookie);
    assert.equal(r.status, 200);
    r = await fetch(base + '/api/workouts/' + id, {headers: {Cookie: cookie}});
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.analysis.stats.ftp, 300);
    assert.equal(body.analysis.laps.length, 2);
    r = await fetch(base + '/api/training/totals?days=7', {headers: {Cookie: cookie}});
    assert.equal(r.status, 200);
    assert.equal((await r.json()).workouts, 1);
    r = await post('/api/workouts/stop', {}, cookie);
    assert.equal(r.status, 200);
    r = await post('/api/workouts/lap', {}, cookie);
    assert.equal(r.status, 409);
    r = await fetch(base + '/api/training/totals?days=400', {headers: {Cookie: cookie}});
    assert.equal(r.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    workouts.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
