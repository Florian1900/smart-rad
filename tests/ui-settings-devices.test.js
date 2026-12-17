// 4.0: reine Logik der Seiten „Raumklima“ und „Geräte und Verbindungen“ (src/public/js/settings-devices-model.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTemperature,
  TEMP_ERROR,
  sensorState,
  climatePage,
  paramsText,
  calibStatus,
  calibResult,
  calibActions,
  calibChart,
  CHART_SIZE,
  connectionRows,
  connectionMeta,
  nearbyView,
  qualityRows,
  CHANNELS,
  problemLink,
} from '../src/public/js/settings-devices-model.js';
import {clockTime} from '../src/public/js/core.js';

const v = (value, status = 'valid', extra = {}) => ({value, status, ...extra});
const HW = {
  trainer: {present: true, name: 'KICKR CORE 2'},
  heartRate: {present: true, name: 'COROS'},
  room: {present: true, name: 'SHT31'},
  fan: {present: true, name: 'Vacmaster'},
};
/** Bild wie vom Server (store.snapshot), nur die Felder dieser Seiten. */
const snap = (over = {}) => ({
  hardware: HW,
  links: {
    sensor: {
      label: 'Sensorstation',
      host: '192.168.1.20',
      addressSource: 'mDNS',
      connected: true,
      since: '2026-12-17T08:00:00.000Z',
      lastEventAt: '2026-12-17T09:59:57.000Z',
      error: null,
    },
    fan: {
      label: 'Funkstation',
      host: '192.168.1.21',
      connected: false,
      since: null,
      lastEventAt: null,
      error: 'Zeitüberschreitung',
    },
  },
  devices: {
    kickr: {
      fresh: true,
      connected: true,
      ble: {configured: true, fresh: true, link: true, ageSeconds: 0.4, rssi: -71},
    },
    sensorstation: {
      online: true,
      freeHeap: 61234,
      restarts: 2,
      resetReason: 'Power On Reset',
      firmware: '3.0.0',
    },
    funkstation: {online: false, restarts: 0, resetReason: null, firmware: null},
    pulsePresent: true,
    activeCoros: 'COROS HRM 4F1A',
  },
  measurements: {
    power: v(245, 'valid', {ageSeconds: 0.5, entityId: 'sensor/KICKR BLE Leistung'}),
    heartRate: v(140, 'valid', {ageSeconds: 1}),
    temperature: v(21.4, 'valid', {ageSeconds: 3}),
    humidity: v(48, 'valid', {ageSeconds: 3}),
    sensorWifi: v(-63, 'valid', {ageSeconds: 4}),
    fanWifi: v(null, 'disconnected', {ageSeconds: null}),
    cadence: v(null, 'stale', {ageSeconds: 9}),
  },
  climate: {
    firmware: '3.0.0',
    corrected: true,
    room: v(21.44),
    raw: v(24.1),
    selfHeat: v(2.66),
    humidity: v(48),
    operation: 'Stabil',
    quality: 'eingeschränkt',
    calibration: 'vorläufig',
  },
  nearby: {
    available: true,
    devices: [
      {kind: 'heartRate', mac: 'C4:2A:11:00:00:01', name: 'COROS HRM 4F1A', rssi: -58, ageSeconds: 1},
      {kind: 'heartRate', mac: 'C4:2A:11:00:00:02', name: '', rssi: -79, ageSeconds: 2},
      {kind: 'trainer', mac: 'C0:FF:EE:00:00:10', name: 'KICKR CORE 2 1A2B', rssi: null, ageSeconds: 0},
    ],
    heartRate: {selected: 'C4:2A:11:00:00:01', auto: false},
    trainer: {selected: null, auto: true},
  },
  readiness: {kickr: {ok: true, reason: 'KICKR CORE 2 liefert Daten per Bluetooth'}},
  ...over,
});

test('Thermometerwert: leeres Feld ist ein Fehler (nicht 0 °C), Grenzen −20…50, Komma erlaubt', () => {
  assert.deepEqual(parseTemperature(''), {ok: false, value: null, error: TEMP_ERROR});
  assert.equal(parseTemperature('   ').ok, false);
  assert.equal(parseTemperature(undefined).ok, false);
  assert.equal(parseTemperature(null).ok, false);
  assert.equal(parseTemperature('abc').ok, false);
  assert.equal(parseTemperature('1e1').ok, false, 'keine Exponentschreibweise');
  assert.equal(parseTemperature('-20.1').ok, false);
  assert.equal(parseTemperature('50.1').ok, false);
  assert.deepEqual(parseTemperature('21,46'), {ok: true, value: 21.5, error: ''});
  assert.equal(parseTemperature('0').value, 0, 'echte 0 °C bleibt möglich');
  assert.equal(parseTemperature('−5').value, -5, 'typografisches Minus');
  assert.equal(parseTemperature('-20').value, -20);
  assert.equal(parseTemperature('50').value, 50);
  assert.equal(parseTemperature('.5').value, 0.5);
  assert.equal(parseTemperature(22.25).value, 22.3);
});

test('Raumklima: Zustand der Sensorstation sperrt Abgleich mit kurzem Grund', () => {
  assert.equal(sensorState(null, false), 'nodata');
  assert.equal(sensorState(snap(), true), 'nodata');
  const off = snap();
  off.links.sensor.connected = false;
  assert.equal(sensorState(off, false), 'offline');
  assert.equal(sensorState(snap({climate: {firmware: null}}), false), 'old');
  assert.equal(sensorState(snap(), false), 'ready');

  const p = climatePage(snap(), false);
  assert.equal(p.ready, true);
  assert.equal(p.meta, 'Firmware 3.0.0');
  assert.equal(p.lock, '');
  assert.deepEqual(
    p.facts.map(f => [f.k, f.value, f.unit]),
    [
      ['room', '21,4', '°C'],
      ['raw', '24,1', '°C'],
      ['selfHeat', '2,66', 'K'],
      ['humidity', '48', '%'],
    ],
  );
  assert.equal(p.facts[0].note, 'korrigiert');
  assert.deepEqual(
    p.states.map(s => [s.label, s.value, s.tone]),
    [
      ['Betrieb', 'Stabil', 'ok'],
      ['Messqualität', 'eingeschränkt', 'warn'],
      ['Kalibrierung', 'vorläufig', 'warn'],
    ],
  );
  const stale = climatePage(snap(), true);
  assert.equal(stale.ready, false);
  assert.ok(
    stale.facts.every(f => f.value === '—' && f.note === ''),
    'veraltetes Bild zeigt keine Werte',
  );
  assert.deepEqual(stale.states, []);
  assert.equal(stale.lock, 'Keine Live-Daten');
  const old = climatePage(snap({climate: {firmware: null, room: v(23.9), corrected: false}}), false);
  assert.equal(old.meta, 'Firmware vor 3.0');
  assert.equal(old.lock, 'Braucht Firmware 3.0');
  assert.equal(old.facts[0].note, 'ohne Korrektur');
  for (const x of [p, stale, old]) assert.ok(x.lock.split(' ').length <= 3, 'Sperrgrund bleibt knapp');
});

test('Kalibrierung: Modellwerte, Kopfzeile und Status', () => {
  assert.equal(paramsText(null), 'unbekannt');
  assert.equal(paramsText({end: null, tau: 60, offset: 0}), 'unbekannt');
  assert.equal(
    paramsText({end: 4.3, tau: 60, offset: -0.15}),
    'Endwert 4,30 K · Zeitkonstante 60 min · Offset -0,15 K',
  );
  const now = Date.parse('2026-12-17T10:00:00Z');
  const none = calibStatus({session: null, current: {end: 4.3, tau: 60, offset: 0}}, now);
  assert.equal(none.title, 'Noch keine Kalibrierung');
  assert.equal(none.line, '');
  assert.match(none.current, /^Endwert 4,30 K/);
  const startedAt = now - 35 * 60_000;
  const running = calibStatus(
    {
      session: {id: 3, startedAt, endedAt: null, status: 'running'},
      refs: [{at: startedAt, value: 20}],
      current: null,
    },
    now,
  );
  assert.equal(running.title, 'Sitzung läuft');
  assert.equal(running.line, `seit ${clockTime(startedAt)} · 35 min · 1 Thermometerwert`);
  assert.equal(running.current, 'unbekannt');
  const done = calibStatus(
    {
      session: {id: 3, startedAt, endedAt: startedAt + 95 * 60_000, status: 'writing'},
      refs: [{}, {}],
      current: null,
    },
    now,
  );
  assert.equal(done.title, 'Sitzung gesendet, nicht bestätigt');
  assert.match(done.line, /· 95 min · 2 Thermometerwerte$/);
});

test('Kalibrierung: Ergebnis mit Qualität, Fehlermeldung und Vorschau', () => {
  assert.equal(calibResult(null, true), null);
  const failed = calibResult({ok: false, error: 'Mindestens zwei Thermometerwerte nötig'}, true);
  assert.deepEqual(
    [failed.ok, failed.tone, failed.params],
    [false, 'info', 'Mindestens zwei Thermometerwerte nötig'],
  );
  assert.equal(calibResult({ok: false, error: 'x'}, false).tone, 'warn');
  const fit = {
    ok: true,
    end: 2.8,
    tau: 45,
    offset: 0,
    offsetFitted: false,
    quality: {
      grade: 'brauchbar',
      items: [
        {level: 'gut', text: '4 Thermometerwerte'},
        {level: 'mittel', text: 'Endwert erst zu 80 % erreicht'},
        {level: 'schwach', text: 'Box war warm'},
      ],
    },
  };
  const r = calibResult(fit, true);
  assert.equal(r.title, 'Vorschau: Qualität brauchbar');
  assert.equal(r.tone, 'warn');
  assert.equal(r.params, 'Endwert 2,80 K · Zeitkonstante 45 min · Offset 0,00 K (nicht bestimmbar, 0)');
  assert.deepEqual(
    r.items.map(i => i.tone),
    ['ok', 'warn', 'crit'],
  );
  const done = calibResult({...fit, offsetFitted: true, quality: {grade: 'gut', items: []}}, false);
  assert.equal(done.title, 'Ergebnis: Qualität gut');
  assert.equal(done.tone, 'ok');
  assert.doesNotMatch(done.params, /nicht bestimmbar/);
});

test('Kalibrierung: Knöpfe je Zustand, Sperren nur für Schreibzugriffe auf die Sensorstation', () => {
  const evaluated = {
    session: {id: 4, status: 'evaluated'},
    running: false,
    preview: {ok: true, quality: {grade: 'gut'}},
    refs: [{}, {}],
    canUndo: true,
  };
  let a = calibActions(evaluated, 'ready');
  assert.deepEqual(
    [a.running, a.canStart, a.showApply, a.showUndo, a.locked, a.reason],
    [false, true, true, true, false, ''],
  );
  assert.equal(
    calibActions({...evaluated, preview: {ok: true, quality: {grade: 'unzureichend'}}}, 'ready').showApply,
    false,
  );
  assert.equal(calibActions({...evaluated, session: {id: 4, status: 'applied'}}, 'ready').showApply, false);
  a = calibActions(evaluated, 'old');
  assert.deepEqual([a.canStart, a.locked, a.reason], [false, true, 'Braucht Firmware 3.0']);
  a = calibActions(evaluated, 'offline');
  assert.deepEqual([a.canStart, a.locked, a.reason], [false, true, 'Sensorstation getrennt']);
  // Laufende Messung: weiter bedienbar, auch wenn die Sensorstation gerade fehlt.
  a = calibActions({session: {id: 5, status: 'running'}, running: true, refs: [], preview: null}, 'offline');
  assert.deepEqual([a.running, a.refs, a.showApply, a.showUndo, a.reason], [true, 0, false, false, '']);
  a = calibActions(null, 'ready');
  assert.deepEqual([a.available, a.canStart], [false, false]);
  assert.match(a.reason, /keine Datenbank/);
});

test('Kalibrierung: Diagramm skaliert roh, korrigiert, Thermometer und Modell ins Raster', () => {
  assert.equal(calibChart([{at: 0, raw: 20}], [], null, 0), null, 'ein Punkt reicht nicht');
  const t0 = Date.parse('2026-12-17T08:00:00Z');
  const points = [];
  for (let i = 0; i <= 12; i++)
    points.push({
      at: t0 + i * 600_000,
      raw: 20 + 2.8 * (1 - Math.exp((-i * 10) / 45)),
      corrected: i === 6 ? null : 20.1,
    });
  const refs = [
    {at: t0, value: 20},
    {at: t0 + 3_600_000, value: 20.2},
  ];
  const fit = {ok: true, end: 2.8, tau: 45, offset: 0};
  const c = calibChart(points, refs, fit, t0);
  assert.ok(c);
  assert.equal(c.minutes, 120);
  assert.equal(c.start, t0);
  assert.match(c.raw, /^M0,[\d.]+(L[\d.]+,[\d.]+){12}$/);
  assert.equal((c.corrected.match(/M/g) ?? []).length, 2, 'fehlender Wert unterbricht die Linie');
  assert.ok(c.model.startsWith('M0,'));
  assert.equal(c.refs.length, 2);
  assert.equal(c.refs[0].x, 0);
  assert.equal(c.refs[1].x, CHART_SIZE / 2);
  // Skala: schöne Teilung, alle Werte im Raster, Beschriftung mit Komma.
  for (const t of c.ticks) {
    assert.ok(t.y >= 0 && t.y <= CHART_SIZE);
    assert.equal(t.pct, Math.round((t.y / CHART_SIZE) * 1000) / 10);
  }
  assert.equal(c.ticks[0].pct, 100, 'unterste Teilung unten');
  assert.equal(c.ticks.at(-1).pct, 0, 'oberste Teilung oben');
  const ys = [...c.raw.matchAll(/[ML][\d.]+,([\d.]+)/g)].map(m => Number(m[1]));
  assert.ok(ys.every(y => y >= 0 && y <= CHART_SIZE));
  // Flacher Verlauf: mindestens 1 K Spanne, kein Teilen durch 0.
  const flat = calibChart(
    [
      {at: t0, raw: 21, corrected: 21},
      {at: t0 + 60_000, raw: 21, corrected: 21},
    ],
    [],
    null,
    t0,
  );
  assert.ok(flat);
  assert.equal(flat.model, '');
  assert.ok(flat.ticks.length >= 2);
  assert.ok(
    flat.ticks.some(t => t.label.includes(',')),
    'Nachkommastelle bei feiner Teilung',
  );
  assert.ok(!/NaN|Infinity/.test(JSON.stringify(flat)));
  // Ohne Thermometerwerte kein Modell.
  assert.equal(calibChart(points, [], fit, t0)?.model, '');
});

test('Verbindungen: alle Zeilen mit Zustand, Host, Neustarts, WLAN-Balken und Aufzeichnung', () => {
  const now = Date.parse('2026-12-17T10:00:00Z');
  const rows = connectionRows(snap(), {
    stale: false,
    snapAt: now,
    now,
    recordingError: null,
    recording: true,
  });
  assert.deepEqual(
    rows.map(r => r.k),
    [
      'stream',
      'link-sensor',
      'link-fan',
      'trainer',
      'trainer-ble',
      'hr',
      'esp-sensor',
      'esp-fan',
      'recording',
    ],
  );
  const by = Object.fromEntries(rows.map(r => [r.k, r]));
  assert.equal(by.stream.value, 'Verbunden');
  assert.equal(by.stream.tone, 'ok');
  assert.equal(by['link-sensor'].title, 'Sensorstation');
  assert.match(
    by['link-sensor'].detail,
    /^192\.168\.1\.20 \(mDNS\) · seit \d\d:\d\d · letztes Ereignis vor 3 s · 2× neu gestartet · letzter Neustartgrund: Power On Reset$/,
  );
  assert.equal(by['link-fan'].value, 'Getrennt');
  assert.equal(by['link-fan'].tone, 'warn');
  assert.match(by['link-fan'].detail, /Zeitüberschreitung/);
  assert.equal(by.trainer.title, 'KICKR CORE 2');
  assert.equal(by.trainer.value, 'Frische Daten');
  assert.equal(by['trainer-ble'].title, 'KICKR CORE 2 über Bluetooth');
  assert.equal(by['trainer-ble'].detail, 'letztes Paket gerade eben · Signal -71 dBm');
  assert.equal(by.hr.detail, 'Pulsgurt · aktiver Sensor COROS HRM 4F1A');
  assert.deepEqual(by['esp-sensor'].wifi, {bars: 3, text: 'WLAN gut'});
  assert.equal(by['esp-sensor'].detail, 'WLAN -63 dBm (gut) · freier Speicher 60 kB · Firmware 3.0.0');
  assert.equal(by['esp-fan'].value, 'Offline');
  assert.equal(by['esp-fan'].wifi, null);
  assert.equal(by.recording.value, 'Läuft');
  assert.equal(by.recording.detail, '1 Messpunkt/s, auf dem Server');
  for (const r of rows) assert.ok(r.value.split(' ').length <= 3, `knapper Zustand: ${r.value}`);
});

test('Verbindungen: veralteter Strom, fehlender Trainer-BLE, Aufzeichnungsfehler, ohne Lüfter', () => {
  const now = Date.parse('2026-12-17T10:00:00Z');
  const s = snap({hardware: {...HW, fan: {present: false, name: 'Lüfter'}}});
  s.devices.kickr = {fresh: false, connected: false, ble: {configured: false}};
  s.devices.activeCoros = 'Keiner';
  s.readiness = {kickr: {ok: false, reason: 'KICKR CORE 2 lehnt Bluetooth ab'}};
  const rows = connectionRows(s, {stale: true, snapAt: now - 20_000, now, recordingError: 'Datenbank voll'});
  const by = Object.fromEntries(rows.map(r => [r.k, r]));
  assert.ok(!by['link-fan'] && !by['esp-fan'], 'Funkstation nur mit Lüfter');
  assert.equal(by.stream.value, 'Unterbrochen');
  assert.equal(by.stream.tone, 'crit');
  assert.match(by['link-sensor'].detail, /^Stand vor Unterbrechung: /);
  assert.equal(by['link-sensor'].tone, 'idle', 'alte Zustände grau');
  assert.equal(by.trainer.value, 'Nicht verbunden');
  assert.match(by.trainer.detail, /lehnt Bluetooth ab/);
  assert.equal(by['trainer-ble'].value, 'Nicht eingerichtet');
  assert.match(by['trainer-ble'].detail, /trainer_ble\.yaml/);
  assert.equal(by.hr.detail, 'Stand vor Unterbrechung: Pulsgurt', '„Keiner“ ist kein aktiver Sensor');
  assert.equal(by.recording.value, 'Fehler');
  assert.equal(by.recording.tone, 'crit');
  assert.equal(by.recording.detail, 'Fehler: Datenbank voll');
  // Kein Bild: nur Strom und Aufzeichnung.
  assert.deepEqual(
    connectionRows(null, {stale: true, snapAt: 0, now}).map(r => [r.k, r.value]),
    [
      ['stream', 'Keine Daten'],
      ['recording', 'Bereit'],
    ],
  );
  assert.equal(connectionMeta(null, true, 0), 'keine Daten');
  assert.equal(connectionMeta(s, false, now), 'live');
  assert.match(connectionMeta(s, true, now), /^Stand \d\d:\d\d:\d\d$/);
});

test('Bluetooth: Plätze, fest gewähltes Gerät, Sperren und Leerzustände', () => {
  const n = nearbyView(snap());
  assert.equal(n.visible, true);
  assert.equal(n.meta, '3 gefunden');
  assert.equal(n.empty, null);
  const [hr, tr] = n.slots;
  assert.equal(hr.title, 'COROS (Pulsgurt)');
  assert.equal(hr.status, 'Fest: COROS HRM 4F1A');
  assert.deepEqual([hr.auto, hr.autoLocked], [false, false]);
  assert.deepEqual(
    hr.devices.map(d => [d.name, d.selected, d.locked, d.label, d.signal, d.bars]),
    [
      ['COROS HRM 4F1A', true, true, 'Gewählt', '-58 dBm', 3],
      ['Ohne Namen', false, false, 'Wählen', '-79 dBm', 1],
    ],
  );
  assert.equal(tr.status, 'Automatisch');
  assert.deepEqual([tr.auto, tr.autoLocked], [true, true], '„Automatisch“ läuft schon');
  assert.equal(tr.devices[0].signal, '—');
  assert.equal(tr.devices[0].bars, null);
  // Während einer Auswahl und bei veraltetem Strom alles gesperrt.
  for (const o of [{busy: true}, {stale: true}]) {
    const x = nearbyView(snap(), o);
    assert.ok(x.locked);
    assert.ok(x.slots.every(s => s.autoLocked && s.devices.every(d => d.locked)));
    assert.equal(x.key, n.key, 'Sperren ändern den Aufbau nicht');
  }
  assert.equal(nearbyView(snap(), {stale: true}).meta, 'gesperrt');
  // Gewähltes Gerät nicht in Reichweite.
  const away = snap();
  away.nearby.heartRate = {selected: 'AA:BB:CC:DD:EE:FF', auto: false};
  assert.equal(nearbyView(away).slots[0].status, 'Fest: AA:BB:CC:DD:EE:FF (gerade nicht in Reichweite)');
  // Nach einem Neustart der Sensorstation: Wahl unbekannt, nicht „Automatisch“
  const lost = snap();
  lost.nearby.trainer = {selected: null, auto: false, unknown: true};
  const lt = nearbyView(lost).slots[1];
  assert.match(lt.status, /^Wahl unbekannt/);
  assert.deepEqual([lt.auto, lt.autoLocked], [false, false], '„Automatisch“ bleibt wählbar');
  // Leerzustände.
  const noScan = snap();
  noScan.nearby = {available: false, devices: [], heartRate: {auto: true}, trainer: {auto: true}};
  let e = nearbyView(noScan);
  assert.equal(e.empty, 'Firmware ohne Gerätesuche');
  assert.match(e.emptyHint, /esphome\/sensorstation\.yaml/);
  noScan.links.sensor.connected = false;
  e = nearbyView(noScan);
  assert.equal(e.empty, 'Sensorstation getrennt');
  assert.equal(e.meta, 'Sensorstation getrennt');
  const none = snap();
  none.nearby.devices = [];
  assert.deepEqual(
    nearbyView(none).slots.map(s => s.empty),
    ['Kein Gerät in Reichweite', 'Kein Gerät in Reichweite'],
  );
  assert.equal(nearbyView(null).empty, 'Keine Live-Daten');
  // Ohne Trainer und Pulsgurt kein Abschnitt; nur eingerichtete Plätze.
  assert.equal(
    nearbyView(snap({hardware: {...HW, trainer: {present: false}, heartRate: {present: false}}})).visible,
    false,
  );
  assert.deepEqual(
    nearbyView(snap({hardware: {...HW, heartRate: {present: false}}})).slots.map(s => s.slot),
    ['trainer'],
  );
});

test('Datenqualität: zwölf Kanäle mit Status, Wert und Alter; veraltet heißt nie live', () => {
  assert.equal(CHANNELS.length, 12);
  const snapAt = 1_000_000;
  const rows = qualityRows(snap(), {stale: false, snapAt, now: snapAt + 2000});
  assert.equal(rows.length, 12);
  const by = Object.fromEntries(rows.map(r => [r.k, r]));
  assert.deepEqual(
    [by.power.statusText, by.power.tone, by.power.value, by.power.age, by.power.entityId],
    ['Live', 'ok', '245 W', 'vor 3 s', 'sensor/KICKR BLE Leistung'],
  );
  assert.equal(by.temperature.value, '21,4 °C');
  assert.deepEqual([by.cadence.statusText, by.cadence.tone, by.cadence.value], ['Veraltet', 'warn', '—']);
  assert.deepEqual([by.fanWifi.statusText, by.fanWifi.tone, by.fanWifi.age], ['Getrennt', 'crit', '—']);
  assert.deepEqual([by.avg30.statusText, by.avg30.tone], ['Keine Daten', 'idle']);
  const stale = qualityRows(snap(), {stale: true, snapAt, now: snapAt + 60_000});
  assert.ok(stale.every(r => r.status === 'stream' && r.value === '—'));
  assert.equal(stale.find(r => r.k === 'power').age, 'vor 61 s', 'Alter zählt seit dem letzten Bild weiter');
  // Nur eingerichtete Geräte.
  const keys = qualityRows(snap({hardware: {...HW, fan: {present: false}, trainer: {present: false}}}), {
    stale: false,
    snapAt,
    now: snapAt,
  }).map(r => r.k);
  assert.deepEqual(keys, ['heartRate', 'temperature', 'humidity', 'sensorWifi']);
});

test('Hinweis auf Probleme: nur Störungen und Fehler, schlimmster zuerst', () => {
  assert.equal(problemLink([]), null);
  assert.equal(problemLink([{level: 'info', text: 'Funkstation nicht erreichbar'}]), null);
  assert.deepEqual(problemLink([{level: 'warn', text: 'Kein gültiges Pulssignal'}]), {
    tone: 'warn',
    title: '1 Problem erkannt',
    text: 'Kein gültiges Pulssignal',
  });
  assert.deepEqual(
    problemLink([
      {level: 'warn', text: 'Kein gültiges Pulssignal'},
      {level: 'crit', text: 'Sensorstation nicht erreichbar'},
      {level: 'info', text: 'x'},
    ]),
    {tone: 'crit', title: '2 Probleme erkannt', text: 'Sensorstation nicht erreichbar (+1)'},
  );
});
