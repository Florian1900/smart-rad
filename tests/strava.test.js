// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Strava,
  STRAVA,
  parseStrava,
  cleanStravaError,
  duplicateOf,
  callbackFor,
  validClientId,
  validSecret,
} from '../src/strava.js';
import {WorkoutStore} from '../src/workouts.js';
import {FakeStrava} from '../scripts/fake-strava.mjs';
import {seedHistory} from '../scripts/mock-history.mjs';

const SECRET = 'f'.repeat(40);
const ORIGIN = 'https://rad.example.ts.net:10000';

/**
 * @param {{rides?: number, wrap?: (fake: FakeStrava) => typeof fetch}} [options] wrap: fetch umhüllen (Antworten verzögern/ändern)
 */
function rig({rides = 2, wrap} = {}) {
  const clock = {now: Date.parse('2026-12-18T17:00:00Z')};
  const store = new WorkoutStore(':memory:', {clock: () => clock.now});
  store.setAthlete({ftp: 200, weightKg: 75, hrMax: 188});
  const ids = seedHistory(store, {now: clock.now, rides, clock});
  clock.now = Date.parse('2026-12-18T17:00:00Z');
  const fake = new FakeStrava({clock: () => clock.now});
  const strava = new Strava({
    db: store.db,
    workouts: store,
    clock: () => clock.now,
    fetch: wrap ? wrap(fake) : fake.fetch,
    sleep: async ms => {
      clock.now += ms;
    },
    base: 'https://strava.test',
  });
  return {clock, store, ids, fake, strava};
}

/** Browser-Ablauf: Strava-Seite öffnen, zustimmen, Rücksprung-Adresse zurück. */
async function consent(/** @type {FakeStrava} */ fake, /** @type {string} */ url) {
  const res = await fake.fetch(url);
  assert.equal(res.status, 302);
  return new URL(/** @type {string} */ (res.headers.get('location')));
}
async function connect(/** @type {ReturnType<typeof rig>} */ r) {
  assert.equal(r.strava.setApp({clientId: '12345', clientSecret: SECRET}).ok, true);
  const a = r.strava.authorize({origin: ORIGIN});
  assert.equal(a.ok, true);
  const back = await consent(r.fake, /** @type {string} */ (a.url));
  const q = Object.fromEntries(back.searchParams);
  const res = await r.strava.exchange(q);
  assert.equal(res.ok, true, res.error);
  return back;
}

test('4.4: reine Helfer – große IDs, Fehlertexte, Duplikat, Rücksprung, Eingaben', () => {
  const j = parseStrava('{"id":9007199254740993,"id_str":"9007199254740993","activity_id":12,"n":2.5}');
  assert.equal(j.id, '9007199254740993', 'keine verlorenen Stellen');
  assert.equal(j.activity_id, '12');
  assert.equal(j.n, 2.5);
  assert.equal(cleanStravaError('a <b>x</b> &amp; y\n z'), 'a x & y z');
  assert.equal(
    duplicateOf("f.tcx duplicate of <a href='/activities/123456' target='_blank'>Ride</a>"),
    '123456',
  );
  assert.equal(duplicateOf('Test_Walk.gpx duplicate of activity 21234316'), '21234316');
  assert.equal(duplicateOf('Improperly formatted data.'), null);
  assert.equal(callbackFor('https://x.ts.net:10000'), 'https://x.ts.net:10000/api/strava/callback');
  assert.equal(callbackFor('http://192.168.1.201:3000'), 'http://192.168.1.201:3000/api/strava/callback');
  for (const bad of ['javascript:alert(1)', 'https://a/b', 'https://u@evil', null, 'ftp://a', 'https://a?x'])
    assert.equal(callbackFor(bad), null, String(bad));
  assert.ok(validClientId('12345') && validClientId(12345) && !validClientId('12a') && !validClientId(''));
  assert.ok(validSecret(SECRET) && !validSecret('kurz') && !validSecret(`${SECRET}!`));
});

test('4.4: App-Daten – Secret nur schreibbar, andere Client-ID trennt', async () => {
  const r = rig();
  assert.equal(r.strava.setApp({clientId: 'x', clientSecret: SECRET}).code, 400);
  assert.equal(r.strava.setApp({clientId: '12345'}).code, 400, 'ohne Secret beim ersten Mal');
  assert.equal(r.strava.setApp({clientId: '12345', clientSecret: 'zu-kurz'}).code, 400);
  await connect(r);
  const info = r.strava.info();
  assert.equal(info.connected, true);
  assert.equal(info.canUpload, true);
  assert.equal(info.athlete, 'Test F.');
  const text = JSON.stringify(info);
  assert.ok(
    !text.includes(SECRET) && !text.includes(/** @type {any} */ (r.fake.grant).access),
    'kein Secret, kein Token',
  );
  // Gleiche Client-ID ohne Secret: bleibt verbunden, Secret bleibt
  assert.equal(r.strava.setApp({clientId: '12345'}).connected, true);
  // Andere App nur nach dem Trennen (die Tokens werden dabei bei Strava widerrufen)
  assert.equal(r.strava.setApp({clientId: '999', clientSecret: SECRET}).code, 409);
  await r.strava.disconnect();
  const other = r.strava.setApp({clientId: '999', clientSecret: SECRET});
  assert.equal(other.connected, false);
  assert.equal(other.clientId, '999');
});

test('4.4: Verbinden – state einmalig und 10 min gültig, Ablehnung, fehlende Freigabe, Ausweichweg', async () => {
  const r = rig();
  assert.equal(r.strava.authorize({origin: ORIGIN}).code, 409, 'ohne App-Daten');
  r.strava.setApp({clientId: '12345', clientSecret: SECRET});
  assert.equal(r.strava.authorize({origin: 'https://evil/x'}).code, 400);
  const a = r.strava.authorize({origin: ORIGIN});
  const url = new URL(/** @type {string} */ (a.url));
  assert.equal(url.origin + url.pathname, 'https://strava.test/oauth/authorize');
  assert.equal(url.searchParams.get('redirect_uri'), `${ORIGIN}/api/strava/callback`);
  assert.equal(url.searchParams.get('scope'), 'activity:write');
  assert.ok((url.searchParams.get('state') ?? '').length >= 32);
  const back = Object.fromEntries((await consent(r.fake, url.href)).searchParams);
  assert.equal((await r.strava.exchange({...back, state: 'falsch'})).code, 400);
  assert.equal((await r.strava.exchange({...back, state: undefined})).code, 400);
  assert.equal((await r.strava.exchange(back)).ok, true, 'fremder state verbraucht den echten nicht');
  assert.equal((await r.strava.exchange(back)).code, 400, 'einmalig');
  assert.equal(
    r.strava.info().lastConnect?.text,
    'Mit Strava verbunden',
    'fremder/alter state ändert die Anzeige nicht',
  );
  r.clock.now += STRAVA.stateMs + 1;
  assert.equal(r.strava.info().lastConnect, null, 'Ergebnis nur kurz sichtbar');
  // Abgelaufen
  const a3 = r.strava.authorize({origin: ORIGIN});
  const b3 = Object.fromEntries((await consent(r.fake, /** @type {string} */ (a3.url))).searchParams);
  r.clock.now += STRAVA.stateMs + 1;
  assert.equal((await r.strava.exchange(b3)).code, 400);
  // Abgelehnt
  r.fake.deny = true;
  const a4 = r.strava.authorize({origin: ORIGIN});
  const b4 = Object.fromEntries((await consent(r.fake, /** @type {string} */ (a4.url))).searchParams);
  assert.equal((await r.strava.exchange(b4)).error, 'Bei Strava abgelehnt');
  // Freigabe „Hochladen“ abgewählt
  r.fake.deny = false;
  r.fake.scope = 'read';
  await r.strava.disconnect();
  const a5 = r.strava.authorize({origin: ORIGIN});
  const b5 = Object.fromEntries((await consent(r.fake, /** @type {string} */ (a5.url))).searchParams);
  assert.match(/** @type {string} */ ((await r.strava.exchange(b5)).error), /Aktivitäten hochladen/);
  assert.equal(r.strava.info().connected, false);
  // Ausweichweg: localhost-Rücksprung, Adresse einfügen
  r.fake.scope = 'read,activity:write';
  const p = r.strava.authorize({paste: true});
  assert.equal(p.redirectUri, STRAVA.pasteRedirect);
  const pasted = await consent(r.fake, /** @type {string} */ (p.url));
  assert.equal(pasted.origin, 'http://localhost');
  assert.equal((await r.strava.exchangeUrl('kein link')).code, 400);
  assert.equal((await r.strava.exchangeUrl(pasted.href)).ok, true);
  assert.equal(r.strava.info().connected, true);
});

test('4.4: Zugang erneuern – nur kurz vor Ablauf, einmal zugleich, neuer Refresh-Token zuerst gespeichert', async () => {
  const r = rig();
  await connect(r);
  const first = await r.strava.token();
  assert.equal(r.fake.refreshes, 0, 'frischer Zugang: keine Erneuerung');
  r.clock.now += 5.5 * 3600_000; // läuft in 30 min ab
  const [a, b] = await Promise.all([r.strava.token(), r.strava.token()]);
  assert.equal(r.fake.refreshes, 1, 'nur eine Erneuerung');
  assert.equal(a, b);
  assert.notEqual(a, first);
  assert.equal(r.strava.load().refreshToken, r.fake.grant?.refresh, 'neuer Refresh-Token gespeichert');
  // Refresh-Token bei Strava ungültig → getrennt, klare Meldung
  /** @type {any} */ (r.fake.grant).refresh = 'widerrufen';
  r.clock.now += 6 * 3600_000;
  await assert.rejects(r.strava.token(), /neu verbinden/);
  assert.equal(r.strava.info().connected, false);
  assert.equal(r.strava.info().configured, true, 'App-Daten bleiben');
});

test('4.4: Hochladen – TCX gzip, Art, Trainer, external_id; 64-Bit-ID; zweiter Klick lädt nicht doppelt', async () => {
  const r = rig();
  await connect(r);
  const id = r.ids[0];
  const [one, two] = await Promise.all([
    r.strava.upload(id, {
      name: 'Abendrunde',
      description: 'Hütte 16 °C · Smart Auto',
      sportType: 'VirtualRide',
    }),
    r.strava.upload(id, {name: 'Abendrunde', sportType: 'VirtualRide'}),
  ]);
  assert.equal(one, two, 'Doppelklick: dasselbe Ergebnis');
  assert.equal(one.ok, true, one.error);
  assert.equal(one.upload.status, 'done');
  assert.match(one.upload.activityId, /^\d{16,}$/);
  assert.equal(BigInt(one.upload.activityId) > 2n ** 53n, true, 'ID ohne Rundung');
  assert.equal(one.upload.url, `https://www.strava.com/activities/${one.upload.activityId}`);
  assert.equal(r.fake.uploads.size, 1);
  const sent = [...r.fake.uploads.values()][0];
  assert.equal(sent.form.sport_type, 'VirtualRide');
  assert.equal(sent.form.trainer, '1');
  assert.equal(sent.form.name, 'Abendrunde');
  assert.equal(sent.form.description, 'Hütte 16 °C · Smart Auto');
  assert.equal(sent.form.external_id, `smart-rad-${r.store.get(id)?.started_at}`);
  assert.match(sent.tcx, /<ns3:Watts>\d+<\/ns3:Watts>/);
  const again = await r.strava.upload(id, {name: 'Abendrunde'});
  assert.equal(again.already, true);
  assert.equal(r.fake.uploads.size, 1, 'kein zweiter Upload');
  assert.deepEqual(r.strava.uploadView(id), one.upload);
});

test('4.4: Duplikat zählt als erledigt; Fehler klar; Zeitüberschreitung → später prüfen', async () => {
  const r = rig();
  await connect(r);
  const [a, b] = r.ids;
  const first = await r.strava.upload(a, {name: 'A'});
  // Gleiche Fahrt nach Löschen des Stands nochmal → Strava meldet Duplikat
  r.store.db.prepare('DELETE FROM uploads').run();
  const dup = await r.strava.upload(a, {name: 'A'});
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.upload.activityId, first.upload.activityId);
  // Eingaben
  assert.equal((await r.strava.upload(b, {name: ''})).code, 400);
  assert.equal((await r.strava.upload(b, {name: 'x', sportType: 'Run'})).code, 400);
  assert.equal((await r.strava.upload(b, {name: 'x'.repeat(121)})).code, 400);
  assert.equal((await r.strava.upload(9999, {name: 'x'})).code, 404);
  // Limit
  r.fake.failNext = 429;
  const limited = await r.strava.upload(b, {name: 'B'});
  assert.equal(limited.code, 429);
  assert.match(limited.error, /Limit/);
  assert.equal(r.strava.uploadView(b)?.status, 'failed');
  // Strava langsam: nach 60 s „verarbeitet noch“, später „Status prüfen“
  r.fake.processPolls = 1000;
  const slow = await r.strava.upload(b, {name: 'B'});
  assert.equal(slow.ok, true);
  assert.equal(slow.pending, true);
  assert.equal(slow.upload.status, 'processing');
  r.fake.processPolls = 0;
  const checked = await r.strava.check(b);
  assert.equal(checked.upload.status, 'done');
  // Kein Internet
  r.store.db.prepare('DELETE FROM uploads').run();
  r.fake.down = true;
  const offline = await r.strava.upload(b, {name: 'B'});
  assert.equal(offline.ok, false);
  assert.match(offline.error, /nicht erreichbar/);
});

test('4.4: laufende Fahrt nicht; Zugang bei Strava widerrufen → getrennt', async () => {
  const r = rig();
  await connect(r);
  const running = r.store.start('Läuft');
  assert.equal((await r.strava.upload(running.id ?? r.store.activeId, {name: 'x'})).code, 409);
  // Strava hat den Zugang entzogen (z. B. unter strava.com/settings/apps)
  r.fake.grant = null;
  const res = await r.strava.upload(r.ids[0], {name: 'A'});
  assert.equal(res.ok, false);
  assert.match(res.error, /neu verbinden/);
  assert.equal(r.strava.info().connected, false);
  assert.equal(
    r.strava.uploadView(r.ids[0]),
    null,
    'kein „fehlgeschlagen“ an der Fahrt – Sache der Einstellungen',
  );
  // Nicht verbunden: kein Upload-Stand
  const res2 = await r.strava.upload(r.ids[1], {name: 'B'});
  assert.equal(res2.code, 409);
  assert.equal(r.strava.uploadView(r.ids[1]), null);
});

test('4.4: Trennen widerruft bei Strava (Basic-Auth) und löscht die Tokens; Entfernen löscht alles', async () => {
  const r = rig();
  await connect(r);
  const d = await r.strava.disconnect();
  assert.equal(d.warning, null);
  assert.equal(r.fake.revoked, 1);
  assert.equal(r.fake.grant, null, 'bei Strava widerrufen');
  assert.equal(r.strava.info().connected, false);
  assert.equal(r.strava.info().configured, true);
  await connect(r);
  r.fake.down = true;
  const offline = await r.strava.disconnect();
  assert.match(/** @type {string} */ (offline.warning), /strava\.com\/settings\/apps/);
  assert.equal(r.strava.info().connected, false, 'lokal trotzdem getrennt');
  const gone = await r.strava.remove();
  assert.equal(gone.configured, false);
  assert.equal(r.store.db.prepare('SELECT COUNT(*) AS n FROM integrations').get()?.n, 0);
});

test('4.4: HTTP – nur angemeldet; Rücksprung öffentlich, aber nur einmal; Secret und Tokens nie in Antworten oder Export', async () => {
  const {hashPin, PinAuth} = await import('../src/auth.js');
  const {TelemetryStore} = await import('../src/store.js');
  const {createAppServer} = await import('../src/http.js');
  const r = rig();
  const server = createAppServer(new TelemetryStore(), {
    auth: new PinAuth({pinHash: hashPin('48151623')}),
    workouts: r.store,
    heater: null,
    strava: r.strava,
    clock: () => r.clock.now,
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const post = (/** @type {string} */ path, /** @type {any} */ body, cookie = '', extra = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Smart-Rad-Command': '1',
        Origin: base,
        Cookie: cookie,
        ...extra,
      },
      body: JSON.stringify(body ?? {}),
    });
  const get = (/** @type {string} */ path, cookie = '') => fetch(base + path, {headers: {Cookie: cookie}});
  try {
    assert.equal((await get('/api/strava')).status, 401);
    const login = await post('/api/login', {pin: '48151623'});
    const cookie = String(login.headers.get('set-cookie')).split(';')[0];
    let res = await post('/api/strava/app', {clientId: '12345', clientSecret: SECRET}, cookie);
    assert.equal(res.status, 200);
    assert.ok(!(await res.text()).includes(SECRET), 'Secret nie zurück');
    res = await post('/api/strava/connect', {}, cookie);
    const {url, redirectUri} = await res.json();
    assert.equal(
      redirectUri,
      `${base}/api/strava/callback`,
      'Rücksprung an die Adresse der geöffneten Seite',
    );
    const back = await consent(r.fake, url);
    assert.equal(back.origin + back.pathname, redirectUri);
    // Rücksprung von strava.com: ohne Sitzungs-Cookie (SameSite=Strict)
    res = await fetch(back);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(await res.text(), /Mit Strava verbunden/);
    res = await fetch(back);
    assert.equal(res.status, 400, 'derselbe Rücksprung nur einmal');
    const cfg = r.strava.load();
    const secrets = [SECRET, cfg.accessToken, cfg.refreshToken].filter(Boolean);
    assert.equal(secrets.length, 3);
    for (const path of ['/api/strava', '/api/settings/export']) {
      const text = await (await get(path, cookie)).text();
      for (const x of secrets)
        assert.ok(!text.includes(/** @type {string} */ (x)), `${path} ohne Secret/Token`);
    }
    assert.equal((await (await get('/api/strava', cookie)).json()).connected, true);
    const id = r.ids[0];
    res = await post(`/api/workouts/${id}/strava`, {name: 'Rolle', sportType: 'VirtualRide'}, cookie, {
      'X-Smart-Rad-Command': '',
    });
    assert.equal(res.status, 403, 'ohne X-Smart-Rad-Command nichts hochladen');
    res = await post(`/api/workouts/${id}/strava`, {name: 'Rolle', sportType: 'VirtualRide'}, cookie);
    const up = await res.json();
    assert.equal(res.status, 200, JSON.stringify(up));
    assert.equal(up.upload.status, 'done');
    assert.match(up.upload.url, /^https:\/\/www\.strava\.com\/activities\/\d+$/);
    assert.equal([...r.fake.uploads.values()].at(-1).form.sport_type, 'VirtualRide');
    const st = await (await get(`/api/workouts/${id}/strava`, cookie)).json();
    assert.equal(st.upload.status, 'done');
  } finally {
    await new Promise(ok => server.close(ok));
  }
});

test('4.4: Anzeige – Einrichtung, Abschnitt an der Fahrt, Vorschlag für Name und Beschreibung', async () => {
  const {stravaSetupView, stravaUploadView, stravaDefaults} = await import('../src/public/js/core.js');
  assert.deepEqual(stravaSetupView(null, 'x').facts, []);
  assert.equal(stravaSetupView(null, 'x').meta, 'nicht eingerichtet');
  let v = stravaSetupView({configured: true, clientId: '12345', connected: false}, '192.168.1.201');
  assert.equal(v.meta, 'nicht verbunden');
  assert.deepEqual(v.facts[1], ['Callback-Domain', '192.168.1.201']);
  v = stravaSetupView(
    {configured: true, clientId: '1', connected: true, athlete: 'Max M.', canUpload: false},
    'h',
  );
  assert.equal(v.meta, 'verbunden');
  assert.equal(v.canUpload, false);
  assert.deepEqual(v.facts.at(-1), ['Berechtigung', 'Hochladen fehlt – neu verbinden']);
  const on = {configured: true, connected: true, canUpload: true};
  assert.equal(stravaUploadView({info: on, upload: null, running: true}).mode, 'running');
  assert.equal(stravaUploadView({info: {configured: true}, upload: null, running: false}).mode, 'setup');
  assert.equal(
    stravaUploadView({info: {...on, canUpload: false}, upload: null, running: false}).tone,
    'warn',
  );
  assert.equal(stravaUploadView({info: on, upload: null, running: false}).mode, 'form');
  assert.equal(
    stravaUploadView({info: on, upload: {status: 'processing'}, running: false}).mode,
    'processing',
  );
  const failed = stravaUploadView({
    info: on,
    upload: {status: 'failed', error: 'Datei leer'},
    running: false,
  });
  assert.equal(failed.mode, 'form');
  assert.equal(failed.text, 'Letzter Versuch: Datei leer');
  const done = stravaUploadView({
    info: null,
    upload: {status: 'done', url: 'https://www.strava.com/activities/9007199254740993'},
    running: false,
  });
  assert.equal(done.mode, 'done', 'Link bleibt auch nach dem Trennen');
  assert.equal(done.url, 'https://www.strava.com/activities/9007199254740993');
  assert.equal(
    stravaUploadView({info: on, upload: {status: 'done', url: 'https://evil.example/x'}, running: false}).url,
    null,
  );
  const climate = [{temperature: 16.1, humidity: 44}, {temperature: 16.4, humidity: 47}, {temperature: null}];
  const stats = {
    normalizedPower: 238.4,
    intensityFactor: 0.864,
    tss: 74.2,
    normalizedPowerReliable: true,
    avgPower: 212,
  };
  const at = (/** @type {number} */ hour) => new Date(2026, 11, 18, hour, 5).getTime();
  const full = {...stats, elapsedSeconds: 3725, avgHeartRate: 147.6, avgCadence: 88.2, workKj: 760.4};
  // Eigener Titel bleibt; Beschreibung: Notizen, dann normale Werte zu je drei, Signatur
  const d = stravaDefaults(
    {title: ' Sweet Spot 3×10 ', notes: 'Beine gut', started_at: at(19)},
    climate,
    full,
  );
  assert.equal(d.name, 'Sweet Spot 3×10');
  assert.equal(
    d.description,
    'Beine gut\n\n⏱️ 1:02 h · ⚡ Ø 212 W · ❤️ Ø 148 bpm\n🔄 Ø 88 rpm · 🔥 760 kcal · 🌡️ 16,3 °C\nGefahren mit SMART RAD 🚴',
  );
  // Standardtitel: Tageszeit und Intensität
  assert.equal(
    stravaDefaults({title: 'Indoor Cycling', started_at: at(19)}, [], stats).name,
    '🔥 Abendrunde · Sweet Spot',
  );
  assert.equal(
    stravaDefaults({title: 'Indoor Cycling', started_at: at(7)}, [], {...stats, intensityFactor: 0.55}).name,
    '🌿 Morgenrunde · Locker',
  );
  assert.equal(
    stravaDefaults({title: '', started_at: at(12)}, [], {...stats, intensityFactor: 1.1}).name,
    '💥 Mittagsrunde · Vollgas',
  );
  // Ohne verlässliche NP (kurz): kein Intensitätswort, Ø-Leistung statt NP/IF/TSS
  const short = stravaDefaults({title: 'Indoor Cycling', started_at: at(15)}, [], {
    ...stats,
    normalizedPowerReliable: false,
  });
  assert.equal(short.name, '🚴 Nachmittagsrunde auf der Rolle');
  assert.equal(short.description, '⚡ Ø 212 W\nGefahren mit SMART RAD 🚴');
  assert.equal(
    stravaDefaults({}, [], {elapsedSeconds: 1500}).description,
    '⏱️ 25 min\nGefahren mit SMART RAD 🚴',
  );
  // FTP-Test: Ergebnis im Namen und in der Beschreibung
  const ftp = stravaDefaults({title: 'Indoor Cycling', started_at: at(18), ftp_test: 263.4}, [], stats);
  assert.equal(ftp.name, '🏁 FTP-Test · 250 W FTP');
  assert.match(ftp.description, /^🏁 FTP-Test: 20 min mit 263 W → FTP 250 W\n⚡ Ø 212 W\nGefahren/);
  // Bild: Titel, Datum, Werte (höchstens sechs), Leistungsverlauf gemittelt, Lücken bleiben Lücken
  const {stravaCardModel} = await import('../src/public/js/core.js');
  const pts = Array.from({length: 600}, (_, i) => ({
    power: i >= 200 && i < 300 ? null : 100 + (i % 2) * 100,
    temperature: 16,
  }));
  const card = stravaCardModel({started_at: at(19)}, pts, full, '🔥 Abendrunde · Sweet Spot');
  assert.equal(card.title, '🔥 Abendrunde · Sweet Spot');
  assert.match(card.date, /18\.12\.2026 · 19:05$/);
  assert.equal(card.fileName, 'smart-rad-2026-12-18.png');
  assert.deepEqual(
    card.tiles.map(t => t.key),
    ['time', 'power', 'hr', 'cadence', 'kcal', 'temp'],
  );
  assert.deepEqual(card.tiles[0], {
    key: 'time',
    emoji: '⏱️',
    label: 'Zeit',
    prefix: '',
    value: '1:02',
    unit: 'h',
  });
  assert.equal(card.series.length, 120);
  assert.deepEqual(card.series.slice(0, 2), [140, 160], 'je 5 Punkte gemittelt');
  assert.equal(card.series[45], null, 'Lücke ohne Leistung');
  assert.equal(card.max, 160);
  assert.deepEqual(stravaCardModel({}, [], null, '').series, []);
  assert.equal(stravaCardModel({}, [], null, '').title, 'Indoor-Fahrt');
  // Nichts bekannt: schlichter Name, leere Beschreibung; Grenzen
  assert.deepEqual(stravaDefaults({title: ''}, []), {name: '🚴 Indoor-Fahrt auf der Rolle', description: ''});
  assert.equal(stravaDefaults({title: 'x', notes: 'n'.repeat(2000)}, []).description.length, 1000);
});

const deferred = () => {
  /** @type {(v?: unknown) => void} */
  let open = () => {};
  const p = new Promise(r => (open = r));
  return {p, open};
};

test('4.4: Strava-Fehler im Format {message, errors} → „fehlgeschlagen“ mit Grund, Formular bleibt', async () => {
  const r = rig({
    wrap:
      fake =>
      async (url, init = {}) => {
        if (String(url).endsWith('/api/v3/uploads') && init.method === 'POST')
          return new Response(
            JSON.stringify({
              message: 'Bad Request',
              errors: [{resource: 'Upload', field: 'file', code: 'empty'}],
            }),
            {
              status: 400,
              headers: {'Content-Type': 'application/json'},
            },
          );
        return fake.fetch(url, init);
      },
  });
  await connect(r);
  const res = await r.strava.upload(r.ids[0], {name: 'A'});
  assert.equal(res.ok, false);
  assert.equal(res.code, 422);
  assert.equal(res.error, 'Strava lehnt den Upload ab (file empty)');
  assert.equal(res.upload?.status, 'failed');
  const {stravaUploadView} = await import('../src/public/js/core.js');
  const v = stravaUploadView({info: r.strava.info(), upload: res.upload, running: false});
  assert.equal(v.mode, 'form', 'neuer Versuch möglich');
  // Antwort ohne Upload-ID und ohne Fehler: nie „verarbeitet“ ohne etwas zum Nachfragen
  assert.equal(r.strava.settle(r.ids[1], {status: 'Your activity is still being processed.'}).code, 502);
  assert.equal(r.strava.uploadView(r.ids[1])?.status, 'failed');
});

test('4.4: Upload bei Strava unbekannt (404) → neu hochladen; Verknüpfung lösen; hängendes „verarbeitet“ zurücksetzen', async () => {
  const r = rig();
  await connect(r);
  const id = r.ids[0];
  r.fake.processPolls = 1000;
  const slow = await r.strava.upload(id, {name: 'A'});
  assert.equal(slow.pending, true);
  assert.equal(r.strava.uploadView(id)?.status, 'processing');
  const {stravaUploadView} = await import('../src/public/js/core.js');
  const info = r.strava.info();
  const at = /** @type {number} */ (r.strava.uploadView(id)?.at);
  assert.equal(
    stravaUploadView({info, upload: r.strava.uploadView(id), running: false, now: at + 60_000}).stale,
    false,
  );
  assert.equal(
    stravaUploadView({info, upload: r.strava.uploadView(id), running: false, now: at + STRAVA.staleMs + 1})
      .stale,
    true,
  );
  r.fake.uploads.clear();
  const gone = await r.strava.check(id);
  assert.equal(gone.code, 404);
  assert.equal(gone.upload?.status, 'failed');
  r.fake.processPolls = 1;
  const again = await r.strava.upload(id, {name: 'A'});
  assert.equal(again.ok, true, again.error);
  assert.equal(again.upload.status, 'done');
  assert.equal(r.fake.uploads.size, 1, 'genau ein neuer Upload');
  // Verknüpfung lösen: Stand weg, Strava unberührt; danach erneut hochladen erlaubt (Strava meldet Duplikat → Link)
  assert.deepEqual(r.strava.reset(id), {ok: true, upload: null});
  assert.equal(r.strava.uploadView(id), null);
  const dup = await r.strava.upload(id, {name: 'A'});
  assert.equal(dup.ok, true);
  assert.equal(dup.upload.status, 'done');
  // Während des Hochladens nicht zurücksetzen
  const p = r.strava.upload(r.ids[1], {name: 'B'});
  assert.equal(r.strava.reset(r.ids[1]).code, 409);
  await p;
});

test('4.4: Trennen/Entfernen während einer Token-Erneuerung – der neue Zugang wird widerrufen, nicht gespeichert', async () => {
  for (const action of ['disconnect', 'remove']) {
    const gate = deferred();
    let hold = false;
    const r = rig({
      wrap:
        fake =>
        async (url, init = {}) => {
          const res = await fake.fetch(url, init); // Strava hat schon neu ausgegeben …
          if (hold && String(url).endsWith('/oauth/token')) await gate.p; // … die Antwort kommt erst später an
          return res;
        },
    });
    await connect(r);
    r.clock.now += 5.5 * 3600_000; // Zugang läuft in < 1 h ab → Erneuerung
    hold = true;
    const t = r.strava.token();
    await new Promise(ok => setTimeout(ok, 10));
    const d = action === 'disconnect' ? r.strava.disconnect() : r.strava.remove();
    await new Promise(ok => setTimeout(ok, 10));
    gate.open();
    await t;
    const res = await d;
    assert.equal(res.connected, false, action);
    assert.equal(Strava.connected(r.strava.load()), false, `${action}: keine Tokens mehr gespeichert`);
    assert.equal(r.fake.grant, null, `${action}: bei Strava widerrufen`);
    assert.equal(res.warning, null, `${action}: Widerruf klappt mit dem neuen Refresh-Token`);
    if (action === 'remove') assert.deepEqual(r.strava.load(), {}, 'keine Zeile mit Tokens ohne App-Daten');
  }
  // Rücksprung, während getrennt wird: der eben getauschte Zugang wird nicht gespeichert
  const gate = deferred();
  const r = rig({
    wrap:
      fake =>
      async (url, init = {}) => {
        const res = await fake.fetch(url, init);
        if (String(url).endsWith('/oauth/token')) await gate.p;
        return res;
      },
  });
  r.strava.setApp({clientId: '12345', clientSecret: SECRET});
  const a = r.strava.authorize({origin: ORIGIN});
  const back = Object.fromEntries((await consent(r.fake, /** @type {string} */ (a.url))).searchParams);
  const x = r.strava.exchange(back);
  await new Promise(ok => setTimeout(ok, 10));
  await r.strava.disconnect();
  gate.open();
  assert.equal((await x).code, 409);
  await new Promise(ok => setTimeout(ok, 10));
  assert.equal(Strava.connected(r.strava.load()), false);
  assert.equal(r.fake.grant, null, 'bei Strava wieder zurückgegeben');
});

test('4.4: Fahrt während des Hochladens gelöscht – kein Serverfehler, kein Stand', async () => {
  const gate = deferred();
  const r = rig({
    wrap:
      fake =>
      async (url, init = {}) => {
        const res = await fake.fetch(url, init);
        if (String(url).endsWith('/api/v3/uploads') && init.method === 'POST') await gate.p;
        return res;
      },
  });
  await connect(r);
  const id = r.ids[0];
  const p = r.strava.upload(id, {name: 'A'});
  await new Promise(ok => setTimeout(ok, 10));
  assert.equal(r.store.delete(id).ok, true);
  gate.open();
  const res = await p;
  assert.equal(res.upload ?? null, null);
  assert.equal(r.strava.uploadRow(id), undefined);
});
