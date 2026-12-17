// 3.5: Profile und lernende Vorschläge – Zustimmung, Grenzen, Rückgängig, fehlende Rückmeldung ≠ zufrieden.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {suggest, parseComfort, MIN_RIDES, BIAS_STEP} from '../src/learn.js';
import {createSmartAuto, warmupMinutes} from '../src/demand.js';
import {TelemetryStore} from '../src/store.js';
import {FanController, loadSmart} from '../src/control.js';

const warm = 'Komfort: zu warm: 200 W (80 % FTP) · Raum 22,0 °C · Kühlbedarf 55 % · Kühlen · Stufe I';
const cold = 'Komfort: zu kalt: 150 W (60 % FTP) · Raum 18,0 °C · Kühlbedarf 35 % · Kühlen · Stufe II';
const warmUp = 'Komfort: zu warm: 180 W · Raum 21,0 °C · Kühlbedarf 40 % · Aufwärmen ohne Wind · Stufe Aus';
const ride = (id, details, algorithm = 'smart') => ({
  id,
  algorithm,
  events: details.map((detail, i) => ({at: i, detail})),
});

test('parseComfort liest Bewertung und Phase', () => {
  assert.deepEqual(parseComfort(warm), {label: 'zu warm', warmup: false});
  assert.deepEqual(parseComfort(warmUp), {label: 'zu warm', warmup: true});
  assert.equal(parseComfort('luefter: Stufe II'), null);
});

test('Vorschlag erst nach mehreren gleichgerichteten Fahrten; Fahrten ohne Rückmeldung zählen nicht', () => {
  const two = [ride(5, [warm]), ride(4, []), ride(3, []), ride(2, [warm])];
  assert.deepEqual(
    suggest(two, {personalBias: 0}),
    [],
    'zwei reichen nicht, leere Fahrten sind kein „passt“',
  );
  const three = [ride(6, [warm, warm]), ...two];
  const s = suggest(three, {personalBias: 0});
  assert.equal(s.length, 1);
  assert.deepEqual([s[0].key, s[0].from, s[0].to], ['personalBias', 0, BIAS_STEP]);
  assert.match(s[0].why, /3 von 3 Fahrten/);
  assert.equal(MIN_RIDES, 3);
});

test('Widersprüche und Klassisch-Fahrten bremsen; Grenzen halten', () => {
  const mixed = [ride(6, [warm]), ride(5, [cold]), ride(4, [warm]), ride(3, [cold]), ride(2, [warm])];
  assert.deepEqual(suggest(mixed, {personalBias: 0}), []);
  const classic = [1, 2, 3, 4].map(i => ride(i, [warm], 'klassisch'));
  assert.deepEqual(suggest(classic, {personalBias: 0}), [], 'nur Fahrten mit Smart Auto');
  const many = [1, 2, 3].map(i => ride(i, [warm]));
  assert.deepEqual(suggest(many, {personalBias: 20}), [], 'am Anschlag kein Vorschlag');
  assert.equal(suggest(many, {personalBias: 18})[0].to, 20);
});

test('Zu warm beim Aufwärmen → kürzer aufwärmen (Faktor wirkt in Smart Auto)', () => {
  const s = suggest(
    [1, 2, 3].map(i => ride(i, [warmUp])),
    {personalBias: 0, warmupScale: 1},
  );
  assert.equal(s.length, 1);
  assert.deepEqual([s[0].key, s[0].to], ['warmupScale', 0.85]);
  const run = scale => {
    const a = createSmartAuto({ftp: 250, settings: {warmupScale: scale}});
    let st;
    for (let t = 0; t < 30; t++) st = a.step(t * 1000, {power: 150, power3m: 150, hr: null, temp: 15});
    return st.warmupLeftSeconds;
  };
  assert.ok(run(0.85) < run(1));
  assert.ok(warmupMinutes(15) > 0);
});

test('Profil, Übernahme mit Zustimmung und Rückgängig – gespeichert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'learn-'));
  try {
    const file = join(dir, 's.json');
    const store = new TelemetryStore({clock: () => 0});
    const c = new FanController({
      store,
      fan: {press: async () => true},
      clock: () => Date.parse('2026-12-17T18:00:00Z'),
      settingsFile: file,
    });
    assert.equal(c.setProfile('gibtsnicht').code, 400);
    assert.equal(c.setProfile('sanft').code, 202);
    assert.equal(c.effectiveSmart().personalBias, -8);
    assert.equal(c.applyLearned({key: 'personalBias', from: 0, to: 99, title: 'x'}).code, 400, 'Grenzen');
    assert.equal(c.applyLearned({key: 'personalBias', from: 3, to: 4, title: 'x'}).code, 409, 'veraltet');
    assert.equal(
      c.applyLearned({key: 'personalBias', from: 0, to: -4, title: 'Etwas weniger Wind'}).code,
      202,
    );
    assert.equal(c.smartConf.profile, 'sanft', 'Profil bleibt – gelernte Werte wirken zusätzlich');
    assert.equal(c.effectiveSmart().personalBias, -12, 'weniger Wind heißt wirklich weniger (−8 − 4)');
    assert.equal(c.effectiveSmart().riseTau, 60, 'Profilwerte bleiben');
    assert.equal(loadSmart(file).personalBias, -4);
    assert.equal(c.undoSmart().code, 202, 'ein Rückgängig nimmt den Vorschlag ganz zurück');
    assert.equal(c.smartConf.personalBias, 0);
    assert.equal(c.effectiveSmart().personalBias, -8);
    assert.equal(c.undoSmart().code, 202);
    assert.equal(c.smartConf.profile, 'smart');
    assert.equal(c.undoSmart().code, 409);
    assert.equal(loadSmart(file).history.length, 0);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
