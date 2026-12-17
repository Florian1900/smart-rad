// 4.0: Verlauf – reine Rechen- und Anzeige-Funktionen (src/public/js/history-model.js), ohne DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERIODS,
  periodOf,
  listItems,
  filterItems,
  timeParts,
  periodTotals,
  volumeShape,
  volumeView,
  zoneRows,
  ZONE_EMPTY,
  ZONE_EMPTY_TITLE,
  hrZoneView,
  zoneStrip,
  bestRows,
  periodBests,
  profileView,
  workoutRow,
  listEmpty,
  dateOnly,
  detailHead,
  runningHint,
  loadError,
  metricTiles,
  lapView,
  climateRows,
  replaySegments,
  replayLanes,
  replayLevelName,
  segmentAt,
  fanEvents,
  cursorValues,
  scrubToTime,
  timeToScrub,
  rangeText,
  effortZoom,
  notesCount,
  titleError,
  exportLinks,
  deleteDialog,
} from '../src/public/js/history-model.js';

// Donnerstag, 17. Dezember 2026, 18:00 Ortszeit
const NOW = new Date(2026, 11, 17, 18, 0, 0).getTime();
const at = (d, h = 18, m = 0) => new Date(2026, 11, 17 - d, h, m, 0).getTime();

/** Eintrag wie aus /api/training/overview. */
function item(id, daysAgo, over = {}) {
  const started = at(daysAgo);
  return {
    id,
    title: `Einheit ${id}`,
    started_at: started,
    ended_at: started + 3_600_000,
    stop_reason: 'Manuell beendet',
    sample_interval_ms: 1000,
    hasNotes: false,
    stats: {avgPower: 190, avgHeartRate: 130},
    analysis: {
      validPowerSeconds: 3600,
      avgPower: 200,
      workKj: 720,
      tss: 60,
      normalizedPower: 210,
      avgHeartRate: 135,
      zoneSeconds: [600, 1800, 1200, 0, 0, 0, 0],
    },
    bestEfforts: [
      {seconds: 5, watts: 600, startAt: started, endAt: started + 5000},
      {seconds: 60, watts: 400, startAt: started, endAt: started + 60000},
      {seconds: 300, watts: 280, startAt: started, endAt: started + 300000},
      {seconds: 1200, watts: 240, startAt: started, endAt: started + 1200000},
    ],
    ...over,
  };
}

test('Verlauf: Zeitraum aus prefs, ungültige Werte fallen auf 30 Tage', () => {
  assert.deepEqual([...PERIODS], [7, 30, 90, 365]);
  assert.equal(periodOf(7), 7);
  assert.equal(periodOf('90'), 90);
  assert.equal(periodOf(365), 365);
  assert.equal(periodOf(14), 30);
  assert.equal(periodOf(null), 30);
  assert.equal(periodOf('abc'), 30);
});

test('Verlauf: Liste ergänzt die laufende Einheit, blendet Gelöschte aus, neueste zuerst', () => {
  const items = [item(1, 10), item(3, 1), item(2, 5)];
  assert.deepEqual(
    listItems(items).map(w => w.id),
    [3, 2, 1],
  );
  const active = {id: 4, title: 'Läuft', started_at: NOW - 600_000, ended_at: null};
  const l = listItems(items, active, new Set([2]));
  assert.deepEqual(
    l.map(w => w.id),
    [4, 3, 1],
  );
  assert.equal(l[0].ended_at, null);
  assert.equal(l[0].analysis, null);
  // schon in der Übersicht: nicht doppelt
  assert.equal(listItems([...items, {...item(4, 0), ended_at: null}], active).length, 4);
  assert.deepEqual(listItems(null), []);
});

test('Verlauf: Filter nach Zeitraum und Titel (enthält, ohne Groß/Klein)', () => {
  const items = [
    item(1, 2, {title: 'Sweet Spot'}),
    item(2, 20, {title: 'Grundlage lang'}),
    item(3, 60, {title: 'SWEET spot 2'}),
  ];
  assert.deepEqual(
    filterItems(items, {period: 7, now: NOW}).map(w => w.id),
    [1],
  );
  assert.deepEqual(
    filterItems(items, {period: 90, query: '  sweet ', now: NOW}).map(w => w.id),
    [1, 3],
  );
  assert.deepEqual(filterItems(items, {period: 30, query: 'zwift', now: NOW}), []);
  assert.equal(listEmpty(''), 'Keine Einheiten');
  assert.equal(listEmpty('x'), 'Keine Treffer');
});

test('Verlauf: Summen – Ø Leistung zeitgewichtet, TSS „aus X von Y“', () => {
  const list = [
    item(1, 1, {analysis: {validPowerSeconds: 3600, avgPower: 200, workKj: 720, tss: 60}}),
    item(2, 2, {analysis: {validPowerSeconds: 1800, avgPower: 100, workKj: 180, tss: null}}),
  ];
  const t = periodTotals(list, NOW);
  assert.equal(t.count, 2);
  assert.equal(t.durationMs, 2 * 3_600_000);
  assert.equal(t.kj, 900);
  assert.equal(Math.round(t.avgPower), 167); // (200·3600 + 100·1800) / 5400
  assert.equal(t.tss, 60);
  const byKey = Object.fromEntries(t.tiles.map(x => [x.key, x]));
  assert.equal(byKey.count.value, '2');
  assert.deepEqual([byKey.time.value, byKey.time.unit], ['2:00', 'h']);
  assert.equal(byKey.kj.value, '900');
  assert.equal(byKey.power.value, '167');
  assert.equal(byKey.power.note, '');
  assert.match(byKey.power.title, /zeitgewichtet/);
  assert.equal(byKey.tss.note, 'aus 1 von 2');
  // ohne TSS überhaupt: „—“
  const none = periodTotals([item(1, 1, {analysis: {tss: null}})], NOW);
  assert.equal(none.tiles.find(x => x.key === 'tss').value, '—');
  assert.equal(none.tiles.find(x => x.key === 'power').value, '—');
  // leer
  const empty = periodTotals([], NOW);
  assert.equal(empty.tiles.find(x => x.key === 'tss').note, '');
  assert.deepEqual(timeParts(45 * 60000), {value: '45', unit: 'min'});
  assert.deepEqual(timeParts(135 * 60000), {value: '2:15', unit: 'h'});
});

test('Verlauf: Trainingsvolumen – Wochen bis 90 Tage, sonst Monate; Hinweis bei TSS-Lücken', () => {
  assert.deepEqual(volumeShape(7), {unit: 'week', count: 2});
  assert.deepEqual(volumeShape(30), {unit: 'week', count: 6});
  assert.deepEqual(volumeShape(90), {unit: 'week', count: 14});
  assert.deepEqual(volumeShape(365), {unit: 'month', count: 12});
  const list = [item(1, 0), item(2, 1, {analysis: {workKj: 100, tss: null}})];
  const v = volumeView(list, {period: 30, metric: 'hours', now: NOW});
  assert.equal(v.bars.length, 6);
  assert.match(v.bars.at(-1).label, /^KW \d+$/);
  assert.equal(v.bars.at(-1).value, 2);
  assert.equal(v.bars.at(-1).text, '2,0 h');
  assert.match(v.bars.at(-1).title, /^Woche ab .+ · 2 Einheiten$/);
  assert.equal(v.hint, 'je Woche');
  assert.deepEqual(
    v.bars.map(b => b.current),
    [false, false, false, false, false, true],
    'nur die laufende Woche im Akzent',
  );
  assert.equal(v.title, 'Kalenderwochen · letzte 30 Tage');
  const tss = volumeView(list, {period: 30, metric: 'tss', now: NOW});
  assert.equal(tss.bars.at(-1).text, '60 TSS');
  assert.equal(tss.hint, 'je Woche · 1 ohne TSS');
  assert.match(tss.title, /^1 Einheit ohne TSS .* nicht enthalten$/);
  const kj = volumeView(list, {period: 365, metric: 'kj', now: NOW});
  assert.equal(kj.unit, 'month');
  assert.equal(kj.bars.length, 12);
  assert.equal(kj.bars.at(-1).text, '820 kJ');
  assert.equal(kj.hint, 'je Monat');
  assert.equal(kj.title, 'Kalendermonate · letzte 12 Monate');
  assert.equal(volumeView(list, {period: 30, metric: 'unsinn', now: NOW}).metric, 'hours');
});

test('Verlauf: Zeit in Zonen mit Anteil, Balkenbreite und Watt-Bereich', () => {
  assert.equal(zoneRows([0, 0, 0, 0, 0, 0, 0]), null);
  assert.equal(zoneRows(null), null);
  assert.equal(ZONE_EMPTY, 'Keine Zonendaten');
  assert.match(ZONE_EMPTY_TITLE, /FTP-Snapshot/);
  const rows = zoneRows([600, 1800, 1200, 0, 0, 0, 0], 200);
  assert.equal(rows.length, 7);
  assert.equal(rows[1].label, 'Z2 Ausdauer');
  assert.equal(rows[1].time, '30 min');
  assert.equal(rows[1].pct, '50 %');
  assert.equal(rows[1].w, 100);
  assert.equal(rows[0].w, 33.3);
  assert.equal(rows[0].range, '0–109 W');
  assert.equal(rows[6].range, '300+ W');
  assert.equal(zoneRows([60, 0, 0, 0, 0, 0, 0])[0].range, '');
});

test('Verlauf: Herzfrequenzzonen – ohne HFmax kurzer Leerzustand (Erklärung als title), ohne Pulswerte ein anderer', () => {
  const noMax = hrZoneView([1, 2, 3, 4, 5], null);
  assert.equal(noMax.empty, 'HFmax fehlt');
  assert.match(noMax.title, /Athletenprofil eintragen/);
  const none = hrZoneView([0, 0, 0, 0, 0], 190);
  assert.equal(none.empty, 'Keine Pulsdaten');
  assert.equal(none.meta, 'HFmax 190');
  const v = hrZoneView([0, 600, 1200, 600, 0], 190);
  assert.equal(v.empty, '');
  assert.equal(v.rows.length, 5);
  assert.equal(v.rows[2].label, 'Z3 Aerob');
  assert.equal(v.rows[2].pct, '50 %');
  assert.match(v.rows[4].range, /\+ bpm$/);
});

test('Verlauf: Zonenstreifen mit Anteilen und Satz für Screenreader', () => {
  assert.deepEqual(zoneStrip(null), {parts: [], label: 'Keine Zonendaten'});
  const s = zoneStrip([300, 0, 900, 0, 0, 0, 0]);
  assert.deepEqual(s.parts, [
    {z: 1, w: 25},
    {z: 3, w: 75},
  ]);
  assert.equal(s.label, 'Z1 25 %, Z3 75 %');
});

test('Verlauf: Bestwerte im Zeitraum verlinken die Einheit; Altdaten und Leertext', () => {
  const list = [item(1, 1), item(2, 3, {bestEfforts: [{seconds: 5, watts: 700, startAt: 1, endAt: 2}]})];
  const b = periodBests(list);
  assert.equal(b.length, 4);
  assert.equal(b[0].label, '5 s');
  assert.equal(b[0].value, '700');
  assert.equal(b[0].workoutId, 2);
  assert.match(b[0].meta, /^Einheit 2 · \d+\. Dez\.?$/);
  assert.equal(b[3].label, '20 min');
  assert.equal(b[3].workoutId, 1);
  assert.equal(b[0].wkg, '', 'ohne Gewicht kein W/kg');
  assert.equal(periodBests(list, 70)[0].wkg, '10,0 W/kg');
  const empty = periodBests([]);
  assert.equal(empty[0].has, false);
  assert.equal(empty[0].value, '—');
  assert.equal(empty[0].meta, 'keine Daten');
  const sparse = bestRows([{seconds: 5, watts: null, reason: 'sparse-sampling'}]);
  assert.equal(sparse[0].meta, 'Altdaten');
  assert.equal(sparse[0].watts, 0);
  const wkg = bestRows([{seconds: 60, watts: 450, startAt: 10, endAt: 60010}], {weightKg: 75});
  assert.equal(wkg[0].wkg, '6,0 W/kg');
  assert.equal(wkg[0].watts, 450);
  assert.equal(wkg[0].workoutId, null);
  assert.equal(wkg[0].startAt, 10);
  assert.match(wkg[0].aria, /^Bestwert 1 min: 450 Watt$/);
});

test('Verlauf: Leistungsprofil – FTP, W/kg, Umfang 7/30 Tage (Bestwerte nur in der eigenen Karte)', () => {
  const items = [item(1, 2), item(2, 20), item(3, 100, {bestEfforts: [{seconds: 5, watts: 999}]})];
  const p = profileView({ftp: 250, weightKg: 75}, items, NOW);
  assert.deepEqual(
    p.facts.map(f => f.value),
    ['250', '3,33', '75,0'],
  );
  assert.deepEqual(
    p.volume.map(v => [v.label, v.value, v.unit, v.note]),
    [
      ['7 Tage', '1:00', 'h', '1 Einheit · 720 kJ'],
      ['30 Tage', '2:00', 'h', '2 Einheiten · 1440 kJ'],
    ],
  );
  assert.equal('bests' in p, false, 'keine doppelte Bestwert-Liste');
  const none = profileView(null, [], NOW);
  assert.deepEqual(
    none.facts.map(f => f.value),
    ['—', '—', '—'],
  );
});

test('Verlauf: Zeile einer Einheit – Kennzeichen, fehlende Werte, laufende Dauer', () => {
  const r = workoutRow(item(7, 1, {hasNotes: true}), NOW);
  assert.equal(r.href, '#/history/7');
  assert.equal(r.flag, 'mit Notiz');
  assert.equal(r.running, false);
  assert.match(r.date, /^Gestern, 18:00$/);
  assert.equal(r.duration, '1:00 h');
  assert.equal(r.power, '200');
  assert.equal(r.np, '210');
  assert.equal(r.hr, '135');
  assert.equal(r.kj, '720');
  assert.equal(r.tss, '60');
  assert.equal(r.zones.parts.length, 3);
  assert.match(r.aria, /Einheit 7, Gestern, 18:00, mit Notiz, Dauer 1:00 h, Ø 200 Watt/);
  const run = workoutRow({id: 8, title: 'Jetzt', started_at: NOW - 90_000, ended_at: null}, NOW);
  assert.equal(run.flag, 'läuft gerade');
  assert.equal(run.running, true);
  assert.equal(run.duration, '2 min');
  assert.deepEqual([run.power, run.np, run.hr, run.kj, run.tss], ['—', '—', '—', '—', '—']);
  // Altaufzeichnung ohne Analyse: Ø Leistung aus stats
  assert.equal(workoutRow(item(9, 3, {analysis: null}), NOW).power, '190');
});

test('Einheit: Kopf mit Unterzeile, Stoppgrund, Messabstand, Lückengrenze', () => {
  const w = {
    id: 3,
    title: 'Intervalle',
    started_at: at(0, 17, 5),
    ended_at: at(0, 18, 10),
    stop_reason: 'Keine Leistung seit 10 min',
    sample_interval_ms: 1000,
  };
  const hd = detailHead(w, [], NOW);
  assert.equal(hd.sub, 'Heute · 17:05–18:10 · Keine Leistung seit 10 min');
  assert.equal(hd.gapMs, 3000);
  assert.equal(hd.minSpanMs, 20000);
  assert.equal(hd.end, w.ended_at);
  const old = detailHead(
    {...w, stop_reason: 'Manuell beendet', sample_interval_ms: 5000, started_at: at(1, 9)},
    [],
    NOW,
  );
  assert.equal(old.sub, 'Gestern · 09:00–18:10 · Altaufzeichnung');
  assert.equal(old.gapMs, 12000);
  const run = detailHead({...w, ended_at: null}, [{at: w.started_at + 5000}], NOW);
  assert.equal(run.running, true);
  assert.equal(run.end, w.started_at + 5000);
  assert.match(run.sub, /17:05–läuft/);
  assert.equal(runningHint(at(0, 18, 0)), 'Läuft · Stand 18:00:00');
  assert.match(dateOnly(at(3), NOW), /^Mo\., 14\. Dez\.?$/);
  assert.deepEqual(loadError({status: 404, message: 'Training nicht gefunden'}), {
    title: 'Einheit nicht gefunden',
    sub: 'Training nicht gefunden',
  });
  assert.equal(
    loadError({status: 0, message: 'Server nicht erreichbar'}).title,
    'Einheit konnte nicht geladen werden',
  );
});

test('Einheit: sechs große Kennzahlen, IF als Notiz zu TSS, Erklärungen nur als title', () => {
  const w = {started_at: 0, stats: {maxHeartRate: 171}};
  const a = {
    ftp: 250,
    weightKg: 75,
    avgPower: 201.4,
    normalizedPower: 215,
    normalizedPowerReliable: false,
    intensityFactor: 0.861,
    tss: 44.2,
    coveragePercent: 96,
    workKj: 725,
    avgHeartRate: 141,
    avgCadence: 88,
    distanceKm: 31.25,
    avgWkg: 2.69,
    validPowerSeconds: 3456,
    maxPower: 612,
    trainingMetricsStatus: 'short-duration',
  };
  const list = metricTiles(w, a, 3_600_000);
  assert.deepEqual(
    list.filter(x => x.primary).map(x => x.key),
    ['dur', 'power', 'np', 'tss', 'hr', 'kj'],
  );
  const t = Object.fromEntries(list.map(x => [x.key, x]));
  assert.equal(t.dur.value, '1:00:00');
  assert.equal(t.power.value, '201');
  assert.equal(t.np.note, 'eingeschränkt');
  assert.match(t.np.title, /^Normalisierte Leistung · NP\/IF\/TSS: Kurz/);
  assert.equal(t.tss.value, '44');
  assert.equal(t.tss.note, 'IF 0,86');
  assert.match(t.tss.title, /Teilabschätzung/);
  assert.equal(t.hr.note, 'max 171');
  assert.equal(t.kj.value, '725');
  assert.equal(t.max.value, '612');
  assert.equal(t.ftp.value, '250');
  assert.equal(t.dist.value, '31,3');
  assert.equal(t.dist.note, '');
  assert.equal(t.wkg.title, 'bei 75,0 kg');
  assert.match(t.cov.title, /58 min mit Leistung/);
  // Notizen bleiben kurz (höchstens zwei Wörter)
  assert.ok(list.every(x => x.note.split(' ').length <= 2));
  // ohne FTP: TSS-Erklärung nennt den fehlenden Snapshot
  assert.match(Object.fromEntries(metricTiles(w, {}, 0).map(x => [x.key, x])).tss.title, /ohne FTP-Snapshot/);
  // ohne Analyse: alles „—“, nichts wirft
  assert.ok(metricTiles(w, null, 1000).every(x => typeof x.value === 'string'));
});

test('Einheit: Runden – erst ab zwei, Abweichung zum Mittel mit Vorzeichen, NP-Fußnote', () => {
  const one = lapView([{number: 1, started_at: 0, ended_at: 100, metrics: {avgPower: 200}}], 100);
  assert.equal(one.rows.length, 0);
  assert.equal(one.empty, 'Keine Runden');
  const laps = [
    {
      number: 1,
      label: 'Runde 1',
      started_at: 0,
      ended_at: 300_000,
      metrics: {
        elapsedSeconds: 300,
        avgPower: 200,
        normalizedPower: 205,
        normalizedPowerReliable: true,
        avgPctFtp: 80,
        avgHeartRate: 130,
        avgCadence: 90,
        workKj: 60,
      },
    },
    {
      number: 2,
      label: 'Runde 2',
      started_at: 300_000,
      ended_at: null,
      metrics: {elapsedSeconds: 60, avgPower: 300, normalizedPower: 310, normalizedPowerReliable: false},
    },
    {
      number: 3,
      label: 'Runde 3',
      started_at: 360_000,
      ended_at: 400_000,
      metrics: {elapsedSeconds: 40, avgPower: 250},
    },
  ];
  const v = lapView(laps, 999_000);
  assert.equal(v.rows.length, 3);
  assert.equal(v.meta, '3 Runden');
  assert.equal(v.rows[0].delta, '−50');
  assert.equal(v.rows[1].delta, '+50');
  assert.equal(v.rows[2].delta, '±0');
  assert.equal(v.rows[1].to, 999_000); // laufende letzte Runde endet mit der Einheit
  assert.equal(v.rows[1].np, '310 *');
  assert.equal(v.rows[0].np, '205');
  assert.equal(v.rows[1].bar, 100);
  assert.equal(v.rows[0].duration, '5:00');
  assert.match(v.footnote, /^\* NP unter 10 min/);
  assert.match(v.rows[0].aria, /Runde 1, 5:00, Ø 200 Watt, minus 50 Watt zum Mittel/);
});

test('Einheit: Kühlung und Raumklima – Temperaturverlauf, Stufen mit Zeit, Ø W, Ø bpm', () => {
  const labels = ['Stufe I', 'Stufe II', 'Stufe III'];
  const pts = [];
  for (let i = 0; i < 20; i++)
    pts.push({
      at: i * 1000,
      temperature: 21 + i * 0.1,
      humidity: 50,
      power: i < 10 ? 150 : 250,
      heartRate: i < 10 ? 120 : 150,
      fanLevel: i < 10 ? 'Stufe I' : 'Stufe II',
    });
  const rows = climateRows(pts, 3000, labels);
  const by = Object.fromEntries(rows.map(r => [r.label, r]));
  assert.equal(by['Raumtemperatur Start → Ende'].value, '21,0 → 22,9 °C');
  assert.equal(by['Raumtemperatur Start → Ende'].note, '+1,9 °C');
  assert.equal(by['Höchste Raumtemperatur'].value, '22,9 °C');
  assert.equal(by['Ø Luftfeuchte'].value, '50 %');
  assert.equal(by['Stufenwechsel'].value, '1');
  assert.equal(by['Stufe I'].value, '10 s');
  assert.equal(by['Stufe I'].note, 'Ø 150 W · Ø 120 bpm');
  assert.equal(by['Stufe II'].note, 'Ø 250 W · Ø 150 bpm');
  const bare = climateRows([{at: 0}, {at: 1000}], 3000, labels);
  assert.equal(bare[0].value, '—');
  assert.equal(bare[3].value, 'keine Lüfterdaten');
});

test('Einheit: Lüfter-Wiedergabe als Spuren (0 = Aus), Ereignisse', () => {
  assert.deepEqual(
    replaySegments([
      {at: 0, level: 0},
      {at: 1000, level: 1},
      {at: 2000, level: 1},
      {at: 3000, level: null},
      {at: 4000, level: 2},
      {at: 5000, level: 2},
    ]),
    [
      {from: 0, to: 1000, value: 0},
      {from: 1000, to: 3000, value: 1},
      {from: 4000, to: 5000, value: 2},
    ],
  );
  const lanes = replayLanes({
    replay: {
      klassisch: {
        series: [
          {at: 0, level: 1},
          {at: 1000, level: 2},
        ],
      },
      smart: {series: []},
    },
  });
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].label, 'Klassisch (Wiedergabe)');
  assert.deepEqual(replayLanes({}), []);
  assert.equal(replayLevelName(0, null), 'Aus');
  assert.equal(replayLevelName(2, ['Leise', 'Mittel', 'Laut']), 'Mittel');
  const segs = [
    {from: 0, to: 10, value: 1},
    {from: 20, to: 30, value: 2},
  ];
  assert.equal(segmentAt(segs, 5).value, 1);
  assert.equal(segmentAt(segs, 15), null);
  assert.equal(segmentAt(segs, 30).value, 2);
  const ev = fanEvents([
    {at: new Date(2026, 11, 17, 18, 1, 2).getTime(), kind: 'start', detail: 'Automatik an'},
  ]);
  assert.deepEqual(ev, [{time: '18:01:02', text: 'Automatik an'}]);
});

test('Einheit: Werte am Cursor, Schieber und Zoombereich', () => {
  const start = at(0, 17, 0);
  const p = {
    at: start + 61_000,
    power: 240,
    heartRate: 150,
    cadence: 92,
    temperature: 21.46,
    fanLevel: 'Stufe II',
  };
  const lanes = [
    {key: 'smart', name: 'Smart Auto', segments: [{from: start, to: start + 120_000, value: 3}]},
  ];
  const v = Object.fromEntries(
    cursorValues({t: start + 60_000, start, point: p, gapMs: 3000, ftp: 250, labels: null, lanes}).map(i => [
      i.key,
      i,
    ]),
  );
  assert.equal(v.time.value, '0:01:00');
  assert.equal(v.clock.value, '17:01:00');
  assert.equal(v.power.value, '240');
  assert.equal(v.power.unit, 'W');
  assert.equal(v.zone.value, 'Z4');
  assert.equal(v.zone.z, 4);
  assert.equal(v.temp.value, '21,5');
  assert.equal(v.fan.value, 'Stufe II');
  assert.equal(v['replay-smart'].value, 'Stufe III');
  assert.equal(v['replay-smart'].label, 'Smart Auto (Wiedergabe)');
  // Punkt zu weit weg (Lücke): keine Werte
  const far = Object.fromEntries(
    cursorValues({t: start, start, point: p, gapMs: 3000, ftp: 250, labels: null}).map(i => [i.key, i]),
  );
  assert.equal(far.power.value, '—');
  assert.equal(far.power.unit, '');
  // ohne Cursor
  assert.ok(
    cursorValues({t: null, start, point: null, gapMs: 3000, ftp: null, labels: null}).every(
      i => i.value === '—',
    ),
  );
  assert.equal(scrubToTime(500, [1000, 3000]), 2000);
  assert.equal(scrubToTime(2000, [1000, 3000]), 3000);
  assert.equal(timeToScrub(2500, [1000, 3000]), 750);
  assert.equal(timeToScrub(0, [1000, 3000]), 0);
  assert.equal(rangeText(null, 0), 'Gesamte Einheit');
  assert.equal(rangeText([60_000, 300_000], 0), '1:00 – 5:00');
  assert.deepEqual(effortZoom({seconds: 300, startAt: 1_000_000, endAt: 1_300_000}), {
    from: 850_000,
    to: 1_450_000,
  });
  assert.deepEqual(effortZoom({seconds: 5, startAt: 100_000, endAt: 105_000}), {from: 85_000, to: 120_000});
});

test('Einheit: Titel prüfen wie beim Start, Notiz-Zähler, Export und Löschen', () => {
  assert.equal(titleError('Sweet Spot'), null);
  assert.equal(titleError('   '), 'Bitte einen Titel eingeben.');
  assert.equal(titleError(42), 'Bitte einen Titel eingeben.');
  assert.equal(titleError('x'.repeat(81)), 'Höchstens 80 Zeichen.');
  assert.equal(titleError(` ${'x'.repeat(80)} `), null); // wird getrimmt gesendet
  assert.equal(notesCount('Beine schwer'), '12 / 2000');
  const w = {id: 12, title: 'Grundlage', started_at: new Date(2026, 11, 5, 7, 30).getTime()};
  const [tcx, csv] = exportLinks(w);
  assert.equal(tcx.href, '/api/workouts/12/export.tcx');
  assert.equal(tcx.download, 'smart-rad-2026-12-05-12.tcx');
  assert.match(tcx.title, /Strava/);
  assert.equal(csv.href, '/api/workouts/12/export.csv');
  assert.equal(csv.download, 'smart-rad-training-12.csv');
  const d = deleteDialog(w, 3600);
  assert.equal(d.title, 'Einheit endgültig löschen?');
  assert.equal(d.tone, 'danger');
  assert.equal(d.confirmLabel, 'Endgültig löschen');
  assert.equal(d.acknowledge, 'Ich möchte diese Einheit endgültig löschen.');
  assert.match(d.body[0], /^„Grundlage“ vom .+ wird mit allen 3600 Messpunkten, Runden und der Notiz/);
  assert.match(d.body[1], /nicht rückgängig/);
});

test('Leistungskurve: Bestwert je Dauer bis zur Länge der Fahrt, fallend, mit Beschriftung', async () => {
  const {powerCurve, curveLabel} = await import('../src/public/js/history-model.js');
  const t0 = NOW - 3_600_000;
  // 20 min: 10 s Sprint 600 W, sonst 5 min bei 300 W, Rest 150 W
  const points = [];
  for (let s = 0; s <= 1200; s++) {
    const power = s >= 100 && s < 110 ? 600 : s >= 400 && s < 700 ? 300 : 150;
    points.push({at: t0 + s * 1000, power});
  }
  const c = powerCurve(points);
  assert.ok(c.length >= 10);
  assert.equal(c[0].seconds, 1);
  assert.equal(c.at(-1).seconds, 1200, 'nicht länger als die Fahrt');
  for (let i = 1; i < c.length; i++)
    assert.ok(c[i].watts <= c[i - 1].watts, 'Bestwerte fallen mit der Dauer');
  assert.equal(c.find(x => x.seconds === 5).watts, 600);
  assert.equal(c.find(x => x.seconds === 300).watts, 300);
  assert.deepEqual([1, 45, 60, 90, 300, 3600, 5400].map(curveLabel), [
    '1 s',
    '45 s',
    '1 min',
    '1:30 min',
    '5 min',
    '1 h',
    '1,5 h',
  ]);
  // alte ~5-s-Aufzeichnung: erst ab 1 min
  assert.ok(powerCurve(points, {dense: false}).every(x => x.seconds >= 60));
  assert.deepEqual(powerCurve([]), []);
});

test('Runden: Balken in der Zone des Rundenmittels', async () => {
  const {lapView} = await import('../src/public/js/history-model.js');
  const lap = (number, pct, start) => ({
    number,
    label: `Runde ${number}`,
    started_at: start,
    ended_at: start + 600_000,
    metrics: {avgPower: pct * 2, avgPctFtp: pct},
  });
  const v = lapView(
    [lap(1, 50, NOW), lap(2, 97, NOW + 600_000), lap(3, 130, NOW + 1_200_000)],
    NOW + 1_800_000,
  );
  assert.deepEqual(
    v.rows.map(r => r.zone),
    [1, 4, 6],
  );
});

test('Zonenglättung: gleitender Mittelwert über ein Zeitfenster', async () => {
  const {windowMeans} = await import('../src/public/js/charts.js');
  // abwechselnd 100/120 W im Sekundentakt → Fenster ±2 s um 3 s: 120+100+120+100+120 = 560 / 5
  const pos = [0, 1, 2, 3, 4, 5, 6],
    v = [100, 120, 100, 120, 100, 120, 100];
  const m = windowMeans(
    pos,
    v,
    v.map(() => 1),
    2,
  );
  assert.equal(m[3], 112);
  assert.equal(m[0], (100 + 120 + 100) / 3, 'am Rand nur vorhandene Werte');
  // Spalten mit Summe und Anzahl
  assert.deepEqual(windowMeans([0, 1], [300, 100], [3, 1], 5), [100, 100]);
  assert.deepEqual(windowMeans([], [], [], 1), []);
});

test('Fahren: diese Woche – Montag bis Sonntag, Minuten je Tag, Summen', async () => {
  const {weekView} = await import('../src/public/js/history-model.js');
  // Mittwoch, 16. Dezember 2026, 18:00 Ortszeit
  const now = new Date(2026, 11, 16, 18, 0).getTime();
  const at = (/** @type {number} */ day, /** @type {number} */ hour) =>
    new Date(2026, 11, day, hour).getTime();
  const ride = (start, min, extra = {}) => ({
    started_at: start,
    ended_at: start + min * 60000,
    analysis: {workKj: min * 10, tss: min, avgPower: 150, validPowerSeconds: min * 60},
    ...extra,
  });
  const items = [
    ride(at(13, 10), 90), // Sonntag der Vorwoche: zählt nicht
    ride(at(14, 18), 60), // Montag
    ride(at(16, 7), 30), // Mittwoch
    ride(at(16, 12), 15), // Mittwoch, zweite Einheit
  ];
  const v = weekView(items, now);
  assert.equal(v.count, 3);
  assert.deepEqual(
    v.days.map(d => d.minutes),
    [60, 0, 45, 0, 0, 0, 0],
  );
  assert.deepEqual(
    v.days.map(d => d.label),
    ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'],
  );
  assert.equal(v.days[2].today, true);
  assert.equal(v.days[3].future, true);
  assert.equal(v.days[0].h, 100, 'höchster Tag (mindestens 1 h) = volle Höhe');
  assert.equal(v.tiles.find(t => t.key === 'kj').value, '1050', 'de-DE gruppiert erst ab 5 Stellen');
  assert.equal(v.tiles.find(t => t.key === 'tss').value, '105');
  // leere Woche: keine NaN, Zeit 0 h
  const e = weekView([], now);
  assert.equal(e.count, 0);
  assert.equal(e.tiles[0].value, '0');
  assert.ok(e.days.every(d => d.h === 0));
  // laufende Einheit zählt bis jetzt
  const live = weekView([{started_at: now - 20 * 60000, ended_at: null, analysis: null}], now);
  assert.equal(live.days[2].minutes, 20);
});

test('Fahren: Zonen live – Streifen und die größten Anteile', async () => {
  const {liveZones} = await import('../src/public/js/history-model.js');
  const z = liveZones([60, 1200, 0, 600, 30, 0, 0]);
  assert.deepEqual(
    z.top.map(t => t.text),
    ['Z2 20 min', 'Z4 10 min', 'Z1 1 min'],
  );
  assert.equal(z.parts.length, 4);
  assert.deepEqual(liveZones(null).top, []);
});

test('Fitness und Form: CTL 42 Tage, ATL 7 Tage, TSB vom Vortag, Einheiten ohne TSS zählen nicht', async () => {
  const {fitnessView, formState, CTL_DAYS, ATL_DAYS} = await import('../src/public/js/history-model.js');
  const now = new Date(2026, 11, 17, 18, 0).getTime();
  const day = (/** @type {number} */ back) => new Date(2026, 11, 17 - back, 8, 0).getTime();
  // 60 Tage lang täglich 100 TSS, dazu eine Einheit ohne TSS
  const items = Array.from({length: 60}, (_, i) => ({started_at: day(59 - i), analysis: {tss: 100}}));
  items.push({started_at: day(3), analysis: {tss: null}});
  const v = fitnessView(items, now, {days: 30});
  assert.equal(v.has, true);
  assert.equal(v.series.length, 30);
  assert.equal(v.missing, 1);
  // geschlossene Form der Glättung nach 60 Tagen
  const expect = (/** @type {number} */ k) => Math.round(100 * (1 - (1 - 1 / k) ** 60));
  assert.equal(v.ctl, expect(CTL_DAYS));
  assert.equal(v.atl, expect(ATL_DAYS));
  assert.ok(v.tsb < 0, 'tägliche Last: Ermüdung über Fitness');
  assert.ok(v.ramp > 0);
  // Ruhetag heute: TSB = Stand von gestern
  const last = v.series.at(-1);
  assert.equal(Math.round(last.tsb), Math.round(v.series.at(-2).ctl - v.series.at(-2).atl));
  assert.deepEqual(fitnessView([], now), {
    has: false,
    series: [],
    ctl: null,
    atl: null,
    tsb: null,
    ramp: null,
    missing: 0,
  });
  assert.deepEqual(
    [30, 10, 0, -20, -40].map(t => formState(t).label),
    ['Sehr frisch', 'Frisch', 'Ausgeglichen', 'Aufbau', 'Sehr belastet'],
  );
});

test('Einheit: Effizienz, Variabilität und Pw:HR-Entkopplung', async () => {
  const {enduranceView} = await import('../src/public/js/history-model.js');
  const t0 = NOW - 3_600_000;
  // 40 min konstant 200 W; Puls 140 in der ersten, 147 in der zweiten Hälfte (Drift 5 %)
  const points = Array.from({length: 2401}, (_, s) => ({
    at: t0 + s * 1000,
    power: 200,
    heartRate: s < 1200 ? 140 : 147,
  }));
  const v = enduranceView(points, {normalizedPower: 210, avgPower: 200, avgHeartRate: 143});
  assert.equal(v.ef, 1.47);
  assert.equal(v.vi, 1.05);
  assert.equal(v.decoupling, 4.8);
  // unter 20 min oder ohne Puls: keine Entkopplung
  assert.equal(enduranceView(points.slice(0, 600), {}).decoupling, null);
  const noHr = enduranceView(
    points.map(p => ({...p, heartRate: null})),
    {avgPower: 200},
  );
  assert.deepEqual(noHr, {ef: null, vi: null, decoupling: null});
});

test('Einheit: Kacheln für EF, VI und Entkopplung nur mit Werten', async () => {
  const {enduranceTiles} = await import('../src/public/js/history-model.js');
  assert.deepEqual(
    enduranceTiles({ef: 1.47, vi: 1.05, decoupling: 4.8}).map(t => [t.label, t.value, t.unit, t.note]),
    [
      ['EF', '1,47', '', ''],
      ['VI', '1,05', '', ''],
      ['Entkopplung', '4,8', '%', 'stabil'],
    ],
  );
  assert.equal(enduranceTiles({ef: null, vi: null, decoupling: 7.2})[0].note, 'Drift');
  assert.deepEqual(enduranceTiles({ef: null, vi: null, decoupling: null}), []);
});

test('Diese Woche: Form-Zeile nur mit TSS-Daten', async () => {
  const {formLine} = await import('../src/public/js/history-model.js');
  assert.equal(
    formLine({has: false, series: [], ctl: null, atl: null, tsb: null, ramp: null, missing: 0}),
    null,
  );
  const l = formLine({has: true, series: [], ctl: 48, atl: 40, tsb: 8, ramp: 2, missing: 0});
  assert.deepEqual([l?.fitness, l?.form, l?.label, l?.tone], ['48', '+8', 'Frisch', 'ok']);
  assert.match(String(l?.title), /Ermüdung \(ATL\) 40/);
});

test('Zonenfläche: gleiche Zonen am Stück werden ein Lauf', async () => {
  const {zoneRuns} = await import('../src/public/js/charts.js');
  const zone = (/** @type {number} */ v) => (v < 100 ? 1 : v < 200 ? 2 : 3);
  assert.deepEqual(zoneRuns([50, 60, 150, 160, 170, 250, 90], zone), [
    [0, 1, 1],
    [2, 4, 2],
    [5, 5, 3],
    [6, 6, 1],
  ]);
  assert.deepEqual(zoneRuns([], zone), []);
});
