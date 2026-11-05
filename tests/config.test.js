// Zentrale Konfiguration: Standardwerte, config.json, Umgebungsvariablen und verständliche Fehler.
import test from 'node:test';
import assert from 'node:assert/strict';
import {loadConfig, ConfigError} from '../src/config/index.js';
import {check} from '../src/config/schema.js';

const BASE_ENV = {SENSOR_URL: 'http://192.0.2.10', FAN_URL: 'http://192.0.2.11'};
const noFile = () => {
  throw Object.assign(new Error('fehlt'), {code: 'ENOENT'});
};
const fileWith = text => () => text;

test('ohne config.json gelten die bisherigen Standardwerte; Umgebungsvariablen wirken wie bisher', () => {
  const c = loadConfig({env: BASE_ENV, file: '/x/config.json', readFile: noFile});
  assert.equal(c.server.port, 3000);
  assert.equal(c.server.bind, '0.0.0.0');
  assert.equal(c.server.cookieSecure, false);
  assert.equal(c.server.publicOrigin, null);
  assert.equal(c.esp.user, 'smart-rad');
  assert.equal(c.paths.db, '/app/data/workouts.sqlite');
  assert.equal(c.paths.pinHash, '/run/secrets/pin_hash');
  assert.equal(c.sensor.url, 'http://192.0.2.10');
  assert.ok(Object.isFrozen(c.server), 'Konfiguration ist unveränderlich');

  const env = {
    ...BASE_ENV,
    PORT: '3100',
    COOKIE_SECURE: '1',
    PUBLIC_ORIGIN: 'https://rad.example.org',
    ESP_USER: '',
    DB_FILE: '/tmp/w.sqlite',
  };
  const e = loadConfig({env, file: null});
  assert.equal(e.server.port, 3100);
  assert.equal(e.server.cookieSecure, true);
  assert.equal(e.server.publicOrigin, 'https://rad.example.org');
  assert.equal(e.esp.user, 'smart-rad', 'leere Variable = Standardwert');
  assert.equal(e.paths.db, '/tmp/w.sqlite');
});

test('config.json ergänzt die Standardwerte, Umgebungsvariablen haben Vorrang, Kommentare erlaubt', () => {
  const json = JSON.stringify({
    '//': 'Kommentar',
    server: {port: 3200, '// port': 'Kommentar zum Feld'},
    sensor: {url: 'smart-rad-sensor.local'},
    fan: {url: 'http://192.0.2.99'},
  });
  const c = loadConfig({env: {FAN_URL: 'http://192.0.2.11'}, file: 'c.json', readFile: fileWith(json)});
  assert.equal(c.server.port, 3200);
  assert.equal(c.sensor.url, 'smart-rad-sensor.local');
  assert.equal(c.fan.url, 'http://192.0.2.11');
});

test('Fehler werden gesammelt und mit Feldpfad auf Deutsch gemeldet', () => {
  const json = JSON.stringify({server: {port: 80, cookieSecure: 'ja', prot: 1}, paths: {db: ''}});
  try {
    loadConfig({env: {}, file: 'c.json', readFile: fileWith(json)});
    assert.fail('ConfigError erwartet');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    const text = e.errors.join('\n');
    assert.match(text, /„server\.port“ muss zwischen 1024 bis 65535 liegen, ist 80/);
    assert.match(text, /„server\.cookieSecure“ muss true oder false sein/);
    assert.match(text, /„server\.prot“ ist unbekannt \(Tippfehler\?\)/);
    assert.match(text, /„paths\.db“ braucht mindestens 1 Zeichen/);
    assert.doesNotMatch(text, /Adresse der Sensorstation fehlt/, 'ohne Adresse: Suche per mDNS');
    assert.match(e.message, /^Konfiguration fehlerhaft:\n {2}– /);
  }
  assert.throws(
    () => loadConfig({env: BASE_ENV, file: 'c.json', readFile: fileWith('{kaputt')}),
    /c\.json ist kein gültiges JSON/,
  );
  assert.throws(
    () => loadConfig({env: {...BASE_ENV, PORT: 'abc'}, file: null}),
    /„server\.port“ muss eine ganze Zahl/,
  );
  assert.throws(
    () => loadConfig({env: {...BASE_ENV, PUBLIC_ORIGIN: 'https://x.org/pfad'}, file: null}),
    /„server\.publicOrigin“ muss eine Herkunft/,
  );
});

test('Schema-Prüfer: Listen mit Pfadangabe, verschachtelte Standardwerte', () => {
  const schema = {
    type: 'object',
    props: {
      levels: {
        type: 'array',
        minItems: 1,
        items: {type: 'object', props: {label: {type: 'string'}, button: {type: 'string'}}},
      },
    },
  };
  const errors = [];
  check(/** @type {any} */ (schema), {levels: [{label: 'I', button: 'Stufe I'}, {label: 'II'}]}, '', errors);
  assert.deepEqual(errors, ['„levels[1].button“ fehlt']);
  const none = [];
  check(/** @type {any} */ (schema), {levels: []}, '', none);
  assert.deepEqual(none, ['„levels“ braucht mindestens 1 Einträge']);
});

test('Sicherung: Uhrzeit und Aufbewahrung prüfbar, Ordner standardmäßig neben der Datenbank', () => {
  const c = loadConfig({env: {...BASE_ENV, BACKUP_DIR: '/tmp/b'}, file: null});
  assert.equal(c.paths.backups, '/tmp/b');
  assert.deepEqual(c.backup, {time: '03:30', keepDays: 14});
  assert.equal(loadConfig({env: BASE_ENV, file: null}).paths.backups, null);
  assert.throws(
    () => loadConfig({env: BASE_ENV, file: 'c', readFile: () => JSON.stringify({backup: {time: '25:00'}})}),
    /„backup\.time“ muss eine Uhrzeit wie 03:30 sein/,
  );
});

test('config.example.json ist gültig und zeigt genau die Standardwerte', async () => {
  const {readFileSync} = await import('node:fs');
  const text = readFileSync(new URL('../config.example.json', import.meta.url), 'utf8');
  const example = loadConfig({env: {}, file: 'config.example.json', readFile: () => text});
  const defaults = loadConfig({env: {}, file: null});
  assert.deepEqual(example, defaults);
});

test('ohne feste Adresse: ESP32 per mDNS-Name (Standard smart-rad-sensor / smart-rad-fan)', () => {
  const c = loadConfig({env: {}, file: null});
  assert.equal(c.sensor.url, null);
  assert.equal(c.sensor.host, 'smart-rad-sensor');
  assert.equal(c.fan.host, 'smart-rad-fan');
  assert.throws(
    () => loadConfig({env: {}, file: 'c', readFile: () => JSON.stringify({sensor: {host: 'Sensor.local'}})}),
    /„sensor\.host“ muss ein ESPHome-Name/,
  );
});
