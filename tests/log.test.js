import test from 'node:test';
import assert from 'node:assert/strict';
import {createLogger} from '../src/log.js';

test('Logs: eine JSON-Zeile je Ereignis, Ebenen-Filter, Text-Format, Fehler mit Stack', () => {
  const lines = [];
  const write = (line, level) => lines.push({line, level});
  const log = createLogger({
    module: 'test',
    level: 'info',
    write,
    clock: () => Date.parse('2026-11-03T18:00:00Z'),
  });
  log.info('Sensorstation verbunden', {host: 'smart-rad-sensor'});
  log.debug('nicht sichtbar');
  log.child('esp').error('Fehler', {err: new Error('kaputt')});
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0].line), {
    time: '2026-11-03T18:00:00.000Z',
    level: 'info',
    module: 'test',
    msg: 'Sensorstation verbunden',
    host: 'smart-rad-sensor',
  });
  const err = JSON.parse(lines[1].line);
  assert.equal(err.module, 'esp');
  assert.match(err.err, /Error: kaputt\n\s+at /);
  assert.equal(lines[1].level, 'error');

  const text = [];
  createLogger({format: 'text', level: 'debug', write: l => text.push(l), clock: () => 0}).debug('Hallo', {
    n: 1,
  });
  assert.equal(text[0], '1970-01-01T00:00:00.000Z DEBUG [smart-rad] Hallo n=1');
});
