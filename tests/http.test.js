import test from 'node:test';
import assert from 'node:assert/strict';
import {TelemetryStore} from '../src/store.js';
import {createAppServer} from '../src/http.js';

test('health, telemetry, history and read-only route behavior', async () => {
  const store = new TelemetryStore();
  const server = createAppServer(store, {
    auth: {check: () => true, login: () => ({ok: false}), prune: () => {}},
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port,
    base = `http://127.0.0.1:${port}`;
  try {
    let r = await fetch(base + '/health');
    assert.equal(r.status, 200);
    assert.equal((await r.json()).status, 'degraded');
    r = await fetch(base + '/api/telemetry');
    assert.equal(r.status, 200);
    const result = await r.json();
    assert.equal(result.control, null);
    assert.equal(result.links.sensor.connected, false);
    assert.equal(result.measurements.power.status, 'disconnected');
    r = await fetch(base + '/api/history?minutes=400');
    assert.equal(r.status, 400);
    r = await fetch(base + '/api/history?minutes=15');
    assert.equal(r.status, 200);
    // Unbekannter Pfad: 404 – auch per POST. 405 nur, wenn es den Pfad mit einer anderen Methode gibt.
    r = await fetch(base + '/api/fan/level', {method: 'POST'});
    assert.equal(r.status, 404);
    r = await fetch(base + '/api/telemetry', {method: 'POST'});
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('allow'), 'GET');
    r = await fetch(base + '/');
    assert.equal(r.status, 200);
    assert.match(await r.text(), /SMART/);
    r = await fetch(base + '/not-existing');
    assert.equal(r.status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
