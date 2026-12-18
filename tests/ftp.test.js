// 4.2: FTP-Schätzung, Vorschlag, Verlauf und geführter 20-min-Test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateFtp,
  latestTest,
  ftpProposal,
  ftpStale,
  ftpStatus,
  plausibleRide,
  FTP_SECONDS,
} from '../src/ftp.js';
import {FtpTest, FTP_TEST_PHASES, phaseAt, windowPower} from '../src/ftp-test.js';
import {WorkoutStore} from '../src/workouts.js';
import {rideInsight, INSIGHT_VERSION} from '../src/insights.js';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 17, 18);
/** Einheit mit Bestwerten (W je Dauer in s). */
const ride = (id, daysAgo, watts, extra = {}) => ({
  id,
  startedAt: NOW - daysAgo * DAY,
  bestEfforts: [
    {seconds: 5, watts: watts[5] ?? 600},
    {seconds: 1200, watts: watts[1200] ?? null},
  ],
  ftpEfforts: FTP_SECONDS.map(seconds => ({seconds, watts: watts[seconds] ?? null})),
  ...extra,
});
const since = NOW - 42 * DAY;

test('4.2: Schätzung – höchste der drei Umrechnungen, mit Quelle', () => {
  const rides = [ride(1, 3, {1200: 276, 480: 300, 3600: 250}), ride(2, 10, {1200: 260, 480: 310})];
  const e = estimateFtp(rides, {since});
  // 276 × 0,95 = 262,2 · 310 × 0,90 = 279 · 300 × 0,9 = 270 · 250
  assert.equal(e?.watts, 279);
  assert.equal(e?.seconds, 480);
  assert.equal(e?.rideId, 2);
  assert.equal(e?.effortWatts, 310);
  assert.equal(estimateFtp([ride(1, 3, {1200: 276})], {since})?.watts, 262);
  assert.equal(estimateFtp([ride(1, 3, {3600: 255})], {since})?.watts, 255);
});

test('4.2: Schätzung – alte Fahrten, Ausreißer und Unsinn zählen nicht', () => {
  assert.equal(estimateFtp([ride(1, 50, {1200: 300})], {since}), null, 'älter als 42 Tage');
  const spike = ride(2, 2, {5: 2400, 1200: 290});
  assert.equal(plausibleRide(spike), false);
  assert.equal(estimateFtp([spike], {since}), null, '5 s über 2000 W: Messfehler');
  assert.equal(estimateFtp([ride(3, 2, {1200: 650})], {since}), null, '20 min über 600 W');
  assert.equal(estimateFtp([ride(4, 2, {1200: 40})], {since}), null, 'unter 70 W keine Schätzung');
  assert.equal(estimateFtp([], {since}), null);
});

test('4.2: Test – jüngster gültiger Test, 95 %', () => {
  const rides = [ride(1, 20, {}, {ftpTest: 280}), ride(2, 5, {}, {ftpTest: 250}), ride(3, 1, {})];
  const t = latestTest(rides, {since});
  assert.deepEqual(t, {watts: 238, testWatts: 250, rideId: 2, at: NOW - 5 * DAY});
  assert.equal(latestTest([ride(1, 60, {}, {ftpTest: 280})], {since}), null);
});

test('4.2: Vorschlag – erhöhen ab max(5 W, 2 %), senken nur nach Test, Jüngeres gewinnt', () => {
  const est = w => ({
    watts: w,
    exact: w,
    seconds: 1200,
    label: '20 min',
    effortWatts: w,
    factor: 1,
    rideId: 1,
    rideAt: NOW - DAY,
    at: NOW - DAY,
  });
  assert.equal(ftpProposal({ftp: 250, estimate: est(254), test: null}), null, '< 5 W');
  assert.equal(ftpProposal({ftp: 400, estimate: est(407), test: null}), null, '< 2 % bei 400 W');
  const up = ftpProposal({ftp: 250, estimate: est(262), test: null});
  assert.equal(up?.kind, 'raise');
  assert.equal(up?.source, 'estimate');
  assert.equal(up?.watts, 262);
  assert.equal(ftpProposal({ftp: 250, estimate: est(230), test: null}), null, 'Schätzung senkt nie');
  const test1 = {watts: 238, testWatts: 250, rideId: 2, at: NOW};
  const down = ftpProposal({ftp: 250, estimate: est(240), test: test1});
  assert.equal(down?.kind, 'lower');
  assert.equal(down?.source, 'test');
  // Härtere Fahrt NACH dem Test gewinnt.
  const later = ftpProposal({
    ftp: 250,
    estimate: {...est(270), rideId: 3, rideAt: NOW + DAY, at: NOW + DAY},
    test: test1,
  });
  assert.equal(later?.source, 'estimate');
  assert.equal(later?.watts, 270);
  // „Nicht jetzt“: erst ab 5 W Abstand wieder.
  assert.equal(ftpProposal({ftp: 250, estimate: est(262), test: null, dismissed: 262}), null);
  assert.equal(ftpProposal({ftp: 250, estimate: est(266), test: null, dismissed: 262}), null);
  assert.equal(ftpProposal({ftp: 250, estimate: est(267), test: null, dismissed: 262})?.watts, 267);
});

test('4.2: ungeprüft – nur bei alter FTP, genug Fahrten und keiner harten Anstrengung', () => {
  const easy = [1, 5, 9, 14].map(d => ride(d, d, {1200: 180, 480: 200}));
  assert.equal(ftpStale({ftp: 260, rides: easy, now: NOW, lastChangeAt: NOW - 90 * DAY}), true);
  assert.equal(
    ftpStale({ftp: 260, rides: easy, now: NOW, lastChangeAt: NOW - 10 * DAY}),
    false,
    'frisch gesetzt',
  );
  assert.equal(
    ftpStale({ftp: 260, rides: easy.slice(0, 2), now: NOW, lastChangeAt: null}),
    false,
    '< 3 Fahrten',
  );
  const hard = [...easy, ride(20, 20, {1200: 262})];
  assert.equal(ftpStale({ftp: 260, rides: hard, now: NOW, lastChangeAt: null}), false, '262 × 0,95 ≥ 95 %');
});

test('4.2: Status – nach übernommenem Test zählen nur spätere Anstrengungen', () => {
  const rides = [ride(1, 20, {1200: 290}), ride(2, 2, {}, {ftpTest: 250})];
  const before = ftpStatus({ftp: 250, rides, now: NOW});
  assert.equal(before.proposal?.source, 'test', 'Test ist jünger als die harte Fahrt');
  const after = ftpStatus({ftp: 238, rides, now: NOW, lastTestAcceptedAt: NOW - DAY});
  assert.equal(after.proposal, null, 'die ältere, härtere Fahrt schlägt nicht sofort wieder 276 vor');
});

test('4.2: Insights speichern 8/20/60-min-Bestwerte (Rechenstand 2)', () => {
  assert.equal(INSIGHT_VERSION, 2);
  const t0 = NOW;
  const points = Array.from({length: 3700}, (_, i) => ({at: t0 + i * 1000, power: i < 600 ? 300 : 200}));
  const ins = rideInsight(null, points, true);
  const w = Object.fromEntries(ins.ftpEfforts.map(e => [e.seconds, e.watts]));
  assert.equal(w[480], 300);
  assert.equal(w[1200], 250); // 600 s × 300 + 600 s × 200
  // 600 s × 300 + 3000 s × 200 über 3600 s
  assert.equal(w[3600], 217);
});

test('4.2: Athletenprofil – Verlauf mit Quelle, „Nicht jetzt“ fällt mit neuer FTP', () => {
  let now = NOW;
  const w = new WorkoutStore(':memory:', {clock: () => now});
  try {
    // Startzeile mit dem Profil beim ersten Öffnen (bestehende Installationen)
    assert.deepEqual(
      w.athleteHistory().map(r => [r.ftp, r.source]),
      [[200, 'Start']],
    );
    assert.equal(w.setAthlete({ftp: 250, weightKg: 75}).ok, true);
    now += DAY;
    w.setFtpDismissed(262);
    assert.equal(w.ftpDismissed(), 262);
    w.setAthlete({ftp: 250, weightKg: 75}); // nichts geändert → keine Zeile
    assert.equal(w.athleteHistory().length, 2);
    assert.equal(w.ftpDismissed(), 262, 'gleiche FTP: Ablehnung bleibt');
    now += DAY;
    w.setAthlete({ftp: 262, weightKg: 75}, {source: 'Schätzung'});
    assert.equal(w.ftpDismissed(), null, 'neue FTP: Ablehnung fällt');
    now += DAY;
    w.setAthlete({ftp: 262, weightKg: 74}); // nur Gewicht
    now += DAY;
    w.setAthlete({ftp: 240, weightKg: 74}, {source: 'Test'});
    const h = w.athleteHistory();
    assert.deepEqual(
      h.map(r => [r.ftp, r.weightKg, r.source]),
      [
        [200, 75, 'Start'],
        [250, 75, 'manuell'],
        [262, 75, 'Schätzung'],
        [262, 74, 'manuell'],
        [240, 74, 'Test'],
      ],
    );
    assert.equal(w.lastFtpChangeAt(), NOW + 4 * DAY);
    assert.equal(w.lastFtpChangeAt('Schätzung'), NOW + 2 * DAY);
    assert.equal(w.lastFtpChangeAt('Test'), NOW + 4 * DAY);
    assert.equal(w.setAthlete({ftp: 50, weightKg: 75}).ok, false);
    assert.equal(w.athleteHistory().length, 5, 'ungültige Eingabe schreibt nichts');
  } finally {
    w.close();
  }
});

test('4.2: Phasen des Tests und Leistung im Fenster', () => {
  assert.equal(phaseAt(0).phase.key, 'warmup');
  assert.equal(phaseAt(599).leftSeconds, 1);
  assert.equal(phaseAt(600).phase.key, 'openers');
  assert.equal(phaseAt(600).sub, 'zügig 1/3');
  assert.equal(phaseAt(660).sub, 'locker');
  assert.equal(phaseAt(720).sub, 'zügig 2/3');
  assert.equal(phaseAt(960).phase.key, 'easy');
  assert.equal(phaseAt(1260).phase.key, 'test');
  assert.equal(phaseAt(1260).leftSeconds, 1200);
  assert.equal(phaseAt(2460).phase.key, 'cooldown');
  assert.equal(phaseAt(9999).leftSeconds, null);
  const pts = Array.from({length: 61}, (_, i) => ({at: i * 1000, power: i < 30 ? 200 : 300}));
  const r = windowPower(pts, 0, 60_000);
  assert.ok(Math.abs(/** @type {number} */ (r.avg) - 250) < 5);
  assert.equal(r.coverage, 1);
  const gap = [...pts.slice(0, 10), ...pts.slice(40)];
  assert.ok(windowPower(gap, 0, 60_000).coverage < 0.75, 'Lücke über 3 s zählt nicht');
});

/** Fährt einen ganzen Test im 1-Hz-Takt. */
function rideTest({watts = s => (s >= 1260 && s < 2460 ? 280 : 150), seconds = 2600, restartAt = null} = {}) {
  let now = NOW;
  const clock = () => now;
  const w = new WorkoutStore(':memory:', {clock, mono: clock});
  const snap = p => ({
    measurements: {
      power: {status: p === null ? 'missing' : 'valid', value: p},
      heartRate: {status: 'valid', value: 150},
      cadence: {status: 'valid', value: 90},
    },
  });
  w.start('FTP-Test', snap(100));
  let t = new FtpTest({workouts: w, snapshot: () => snap(150)});
  assert.equal(t.start().ok, true);
  assert.equal(t.start().ok, false, 'läuft schon');
  for (let s = 1; s <= seconds; s++) {
    now = NOW + s * 1000;
    if (restartAt === s) {
      // Server-Neustart: neuer Runner, gleiche Datenbank und laufende Einheit
      t = new FtpTest({workouts: w, snapshot: () => snap(150)});
    }
    w.sample(snap(watts(s)));
    t.tick();
  }
  return {w, t, now};
}

test('4.2: FTP-Test – Phasen als Runden, Ergebnis aus den 20 min', () => {
  const {w, t} = rideTest();
  try {
    const id = /** @type {number} */ (w.activeId);
    const labels = w.laps(id).map(l => l.label);
    assert.deepEqual(
      labels,
      FTP_TEST_PHASES.map(p => p.label),
    );
    const v = t.view();
    assert.equal(v?.key, 'cooldown');
    assert.deepEqual(v?.result, {testWatts: 280, ftp: 266});
    assert.ok(Math.abs(/** @type {number} */ (w.get(id)?.ftp_test) - 280) < 0.5);
    assert.ok(w.events(id).some(e => e.kind === 'ftp_test' && e.detail === 'ergebnis 280'));
    // Stopp: kein Test mehr in der Ansicht
    w.stop();
    t.tick();
    assert.equal(t.view(), null);
    assert.equal(Math.round(/** @type {number} */ (w.listSince(0)[0].ftp_test)), 280);
  } finally {
    w.close();
  }
});

test('4.2: FTP-Test – setzt sich nach einem Neustart fort, keine doppelten Runden', () => {
  const {w, t} = rideTest({restartAt: 1500});
  try {
    const id = /** @type {number} */ (w.activeId);
    assert.equal(w.laps(id).length, FTP_TEST_PHASES.length);
    assert.deepEqual(t.view()?.result, {testWatts: 280, ftp: 266});
  } finally {
    w.close();
  }
});

test('4.2: FTP-Test – zu wenig Leistungsdaten → ungültig, kein Testwert', () => {
  const {w, t} = rideTest({watts: s => (s >= 1300 && s < 1700 ? null : 250)});
  try {
    const r = t.view()?.result;
    assert.ok(r && 'invalid' in r, 'ungültig');
    assert.equal(w.get(/** @type {number} */ (w.activeId))?.ftp_test, null);
  } finally {
    w.close();
  }
});

test('4.2: FTP-Test – abbrechen lässt die Fahrt weiterlaufen', () => {
  const {w, t} = rideTest({seconds: 100});
  try {
    assert.equal(t.cancel().ok, true);
    assert.equal(t.view(), null);
    assert.equal(t.cancel().ok, false);
    assert.notEqual(w.activeId, null);
    assert.ok(w.events(/** @type {number} */ (w.activeId)).some(e => e.detail === 'abgebrochen'));
  } finally {
    w.close();
  }
});

test('4.2: API – Schätzung abrufen, übernehmen, ablehnen, Test starten und abbrechen', async () => {
  const {hashPin, PinAuth} = await import('../src/auth.js');
  const {TelemetryStore} = await import('../src/store.js');
  const {createAppServer} = await import('../src/http.js');
  let now = NOW - 3 * DAY;
  const workouts = new WorkoutStore(':memory:', {clock: () => now});
  workouts.setAthlete({ftp: 250, weightKg: 75});
  const snap = p => ({
    measurements: {power: {status: 'valid', value: p}, heartRate: {status: 'valid', value: 150}},
  });
  // 21 min mit 290 W → 20-min-Bestwert 290 → Schätzung 276
  workouts.start('Schwelle', snap(290));
  for (let i = 0; i < 1260; i++) {
    now += 1000;
    workouts.sample(snap(290));
  }
  workouts.stop(snap(290));
  now = NOW;
  const auth = new PinAuth({pinHash: hashPin('48151623')});
  const server = createAppServer(new TelemetryStore(), {auth, workouts, clock: () => now});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const post = (path, body, cookie) =>
    fetch(base + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Smart-Rad-Command': '1',
        Origin: base,
        ...(cookie ? {Cookie: cookie} : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
  try {
    let r = await fetch(base + '/api/athlete/ftp-estimate');
    assert.equal(r.status, 401, 'nur mit Anmeldung');
    r = await post('/api/login', {pin: '48151623'});
    const cookie = /** @type {string} */ (r.headers.get('set-cookie')).split(';')[0];
    r = await fetch(base + '/api/athlete/ftp-estimate', {headers: {Cookie: cookie}});
    assert.equal(r.status, 200);
    let body = await r.json();
    assert.equal(body.estimate.watts, 276);
    assert.equal(body.proposal.kind, 'raise');
    assert.equal(body.proposal.watts, 276);
    // Ablehnen → kein Vorschlag mehr
    r = await post('/api/athlete/ftp-estimate/dismiss', {watts: 276}, cookie);
    assert.equal(r.status, 200);
    body = await (await fetch(base + '/api/athlete/ftp-estimate', {headers: {Cookie: cookie}})).json();
    assert.equal(body.proposal, null);
    assert.equal(body.dismissed, 276);
    // Übernehmen nur mit dem aktuellen Vorschlag
    workouts.setFtpDismissed(null);
    r = await post('/api/athlete/ftp-estimate/accept', {watts: 280}, cookie);
    assert.equal(r.status, 409);
    r = await post('/api/athlete/ftp-estimate/accept', {watts: 276}, cookie);
    assert.equal(r.status, 200);
    assert.equal(workouts.athlete().ftp, 276);
    assert.equal(workouts.athleteHistory().at(-1)?.source, 'Schätzung');
    body = await (await fetch(base + '/api/athlete/ftp-estimate', {headers: {Cookie: cookie}})).json();
    assert.equal(body.proposal, null);
    assert.deepEqual(
      body.history.map(h => [h.ftp, h.source]),
      [
        [200, 'Start'],
        [250, 'manuell'],
        [276, 'Schätzung'],
      ],
    );
    // FTP-Test starten (neue Einheit) und abbrechen
    r = await post('/api/ftp-test/start', {}, cookie);
    assert.equal(r.status, 200);
    body = await r.json();
    assert.equal(body.test.key, 'warmup');
    assert.equal(body.workout.title, 'FTP-Test');
    r = await post('/api/ftp-test/start', {}, cookie);
    assert.equal(r.status, 409, 'läuft schon');
    r = await post('/api/ftp-test/cancel', {}, cookie);
    assert.equal(r.status, 200);
    r = await post('/api/ftp-test/cancel', {}, cookie);
    assert.equal(r.status, 409);
    r = await post('/api/athlete/ftp-estimate/dismiss', {watts: 'x'}, cookie);
    assert.equal(r.status, 400);
  } finally {
    server.close();
    workouts.close();
  }
});

test('4.2: Oberfläche – FTP-Karte zeigt Schätzung mit Quelle, Vorschlag und Verlauf', async () => {
  const {ftpCardView} = await import('../src/public/js/core.js');
  assert.equal(ftpCardView(null), null);
  const at = new Date(2026, 11, 14, 18).getTime();
  const v = ftpCardView({
    ftp: 250,
    estimate: {watts: 276, label: '20 min', effortWatts: 290, factor: 0.95, at},
    proposal: {kind: 'raise', source: 'estimate', watts: 276, from: 250},
    stale: false,
    history: [
      {at: new Date(2026, 10, 1).getTime(), ftp: 240, source: 'manuell'},
      {at: new Date(2026, 11, 1).getTime(), ftp: 250, source: 'Test'},
    ],
  });
  assert.equal(v?.estimate, 'geschätzt 276 W');
  assert.equal(v?.source, 'aus 290 W über 20 min am 14.12. (× 0,95)');
  assert.equal(v?.proposal?.text, 'Deine FTP liegt wohl bei 276 W statt 250 W');
  assert.equal(v?.proposal?.accept, 'Auf 276 W setzen');
  assert.deepEqual(
    v?.history.map(h => h.watts),
    ['250 W', '240 W'],
    'neueste zuerst',
  );
  const lower = ftpCardView({
    ftp: 280,
    estimate: null,
    proposal: {kind: 'lower', source: 'test', watts: 266, from: 280, test: {testWatts: 280, at}},
    stale: false,
  });
  assert.equal(lower?.proposal?.text, 'Der Test ergibt 266 W statt 280 W');
  assert.equal(lower?.proposal?.why, 'FTP-Test am 14.12.: Ø 280 W × 0,95');
  assert.equal(
    ftpCardView({ftp: 250, estimate: null, proposal: null, stale: true})?.stale,
    'FTP seit 6 Wochen ungeprüft – Test fahren?',
  );
});

test('4.2: Oberfläche – Testanzeige mit Phase, Restzeit, Ergebnis; Live-Strom führt sie mit', async () => {
  const {ftpTestView} = await import('../src/public/js/core.js');
  const {mergeLive} = await import('../src/public/js/stream.js');
  const {liveOf} = await import('../src/live-stream.js');
  assert.equal(ftpTestView(null), null);
  const v = ftpTestView({
    key: 'test',
    label: '20-min-Test',
    hint: 'gleichmäßig',
    leftSeconds: 754,
    index: 3,
    count: 5,
    next: 'Ausfahren',
    result: null,
  });
  assert.equal(v?.left, '12:34');
  assert.equal(v?.step, '4/5');
  assert.equal(v?.tone, 'hot');
  assert.equal(v?.next, 'Danach: Ausfahren');
  const done = ftpTestView({
    key: 'cooldown',
    label: 'Ausfahren',
    hint: '',
    leftSeconds: null,
    index: 4,
    count: 5,
    next: null,
    result: {testWatts: 280, ftp: 266},
  });
  assert.equal(done?.result, 'Test: Ø 280 W → FTP ≈ 266 W');
  assert.equal(done?.left, '');
  const bad = ftpTestView({
    key: 'cooldown',
    label: 'Ausfahren',
    hint: '',
    index: 4,
    count: 5,
    result: {invalid: 'zu wenig Leistungsdaten'},
  });
  assert.equal(bad?.tone, 'warn');
  // Live: training jede Sekunde vollständig, null beendet die Anzeige
  const t = {ftpTest: {key: 'warmup', label: 'Einfahren', leftSeconds: 500}};
  const live = liveOf({timestamp: 'x', measurements: {}, control: null, training: t});
  assert.deepEqual(live.training, t);
  let base = mergeLive({timestamp: 'a', measurements: {}, control: null, training: null}, live);
  assert.deepEqual(base?.training, t);
  base = mergeLive(base, {measurements: {}});
  assert.deepEqual(base?.training, t, 'ohne Feld: bleibt');
  base = mergeLive(base, {measurements: {}, training: null});
  assert.equal(base?.training, null);
});

test('4.2 Review: erst das Jüngere, dann die Schwelle – kein Hin und Her', () => {
  /** @param {number} w @param {number} rideId @param {number} rideAt */
  const est = (w, rideId, rideAt) => ({
    watts: w,
    exact: w,
    seconds: 1200,
    label: '20 min',
    effortWatts: w,
    factor: 1,
    rideId,
    rideAt,
    at: rideAt + 600_000,
  });
  // A: alter Test sagt „senken“, neuere harte Fahrt bestätigt die (inzwischen erhöhte) FTP → nichts
  const oldTest = {watts: 266, testWatts: 280, rideId: 1, at: NOW - 10 * DAY};
  assert.equal(ftpProposal({ftp: 297, estimate: est(297, 2, NOW - 3 * DAY), test: oldTest}), null);
  // B: Test von gestern bestätigt die FTP → eine 20 Tage alte, höhere Schätzung zählt nicht
  const fresh = {watts: 281, testWatts: 296, rideId: 5, at: NOW - DAY};
  assert.equal(ftpProposal({ftp: 280, estimate: est(302, 2, NOW - 20 * DAY), test: fresh}), null);
  // Dieselbe Fahrt: der Test gilt, auch wenn ein 8-min-Wert derselben Fahrt höher umrechnet
  const broken = {watts: 257, testWatts: 270, rideId: 7, at: NOW - DAY};
  const same = ftpProposal({
    ftp: 280,
    estimate: {...est(288, 7, NOW - DAY), seconds: 480, label: '8 min'},
    test: broken,
  });
  assert.equal(same?.source, 'test');
  assert.equal(same?.kind, 'lower');
  assert.equal(same?.watts, 257);
  // Erhöhen per Test kommt als Test (nicht als Schätzung derselben Fahrt)
  const up = ftpProposal({
    ftp: 250,
    estimate: est(290, 8, NOW - DAY),
    test: {watts: 276, testWatts: 290, rideId: 8, at: NOW - DAY},
  });
  assert.equal(up?.source, 'test');
  assert.equal(up?.watts, 276);
});

test('4.2 Review: Tests vor der letzten FTP-Änderung sind erledigt; Fenster nach Zeitpunkt der Anstrengung', () => {
  const r = {...ride(1, 10, {}, {ftpTest: 250}), endedAt: NOW - 10 * DAY + 3_600_000};
  assert.equal(latestTest([r], {since, after: NOW - 5 * DAY}), null, 'danach von Hand gesetzt');
  assert.equal(latestTest([r], {since, after: NOW - 11 * DAY})?.watts, 238);
  // Fahrt begann vor dem übernommenen Test, die Anstrengung danach → zählt
  const t = NOW - 2 * DAY;
  const late = ride(2, 2.1, {});
  late.ftpEfforts = [{seconds: 1200, watts: 300, startAt: t + 1_800_000}];
  assert.equal(estimateFtp([late], {since: t})?.watts, 285);
  late.ftpEfforts = [{seconds: 1200, watts: 300, startAt: t - 1_800_000}];
  assert.equal(estimateFtp([late], {since: t}), null);
});

test('4.2 Review: 8-min-Messfehler zählt nicht; „ungeprüft“ nur mit Leistungsdaten', () => {
  const spike = ride(1, 2, {480: 1200, 1200: 560});
  assert.equal(plausibleRide(spike), false);
  assert.equal(estimateFtp([spike], {since}), null);
  // Nur Puls, keine Leistung: kein Hinweis „ungeprüft“
  const hrOnly = [1, 5, 9, 14].map(d => ({id: d, startedAt: NOW - d * DAY, bestEfforts: [], ftpEfforts: []}));
  assert.equal(ftpStale({ftp: 260, rides: hrOnly, now: NOW, lastChangeAt: NOW - 90 * DAY}), false);
  const withPower = [1, 5, 9, 14].map(d => ride(d, d, {1200: 180, 480: 200}));
  for (const r of withPower) r.bestEfforts.push({seconds: 300, watts: 210});
  assert.equal(ftpStale({ftp: 260, rides: withPower, now: NOW, lastChangeAt: NOW - 90 * DAY}), true);
});

test('4.2 Review: Test in laufender Fahrt, Anzeige schließen, Neustart zählt nur eigene Runden', () => {
  let now = NOW;
  const clock = () => now;
  const w = new WorkoutStore(':memory:', {clock, mono: clock});
  const snap = () => ({measurements: {power: {status: 'valid', value: 200}}});
  try {
    w.start('Grundlage', snap());
    for (let s = 1; s <= 300; s++) {
      now = NOW + s * 1000;
      w.sample(snap());
    }
    // Ältere Fahrt: Runde 1 bleibt, der Test bekommt eine eigene Runde
    let t = new FtpTest({workouts: w, snapshot: snap});
    assert.equal(t.start().ok, true);
    const id = /** @type {number} */ (w.activeId);
    assert.deepEqual(
      w.laps(id).map(l => l.label),
      ['Runde 1', 'Einfahren'],
    );
    // Abbrechen, neu starten (eine Runde später), Neustart des Servers mitten im Einfahren
    now += 2000;
    assert.equal(t.cancel().ok, true);
    now += 2000;
    w.lap(snap(), {label: 'Locker'}); // eine fremde Runde mit Phasen-Namen VOR dem zweiten Test
    now += 2000;
    assert.equal(t.start().ok, true);
    now += 5000;
    t = new FtpTest({workouts: w, snapshot: snap});
    t.tick(now);
    assert.equal(t.state?.lapsDone, 0, 'die Runde „Locker“ vor dem Start zählt nicht');
    assert.equal(t.view(now)?.key, 'warmup');
  } finally {
    w.close();
  }
});

test('4.2 Review: nach dem Ergebnis schließt × nur die Anzeige; Datenbankfehler → später erneut', () => {
  let now = NOW;
  const clock = () => now;
  const w = new WorkoutStore(':memory:', {clock, mono: clock});
  const snap = p => ({measurements: {power: {status: 'valid', value: p}}});
  try {
    w.start('FTP-Test', snap(100));
    let t = new FtpTest({workouts: w, snapshot: () => snap(150)});
    t.start();
    const id = /** @type {number} */ (w.activeId);
    const real = w.setFtpTest.bind(w);
    let fail = true;
    w.setFtpTest = (i, v) => {
      if (fail) throw new Error('Platte voll');
      return real(i, v);
    };
    for (let s = 1; s <= 2470; s++) {
      now = NOW + s * 1000;
      w.sample(snap(s >= 1260 && s < 2460 ? 280 : 150));
      t.tick();
    }
    assert.equal(t.view()?.result, null, 'nicht gespeichert → kein Ergebnis angezeigt');
    fail = false;
    now += 31_000;
    t.tick();
    assert.deepEqual(t.view()?.result, {testWatts: 280, ftp: 266}, 'zweiter Versuch nach 30 s');
    assert.equal(Math.round(/** @type {number} */ (w.get(id)?.ftp_test)), 280);
    // Anzeige schließen: Ergebnis bleibt gespeichert, nach Neustart kein Banner mehr, neuer Test möglich
    assert.equal(t.cancel().ok, true);
    assert.ok(w.events(id).some(e => e.detail === 'geschlossen'));
    t = new FtpTest({workouts: w, snapshot: () => snap(150)});
    t.tick();
    assert.equal(t.view(), null);
    assert.equal(Math.round(/** @type {number} */ (w.get(id)?.ftp_test)), 280);
    assert.equal(t.start().ok, true);
  } finally {
    w.close();
  }
});
