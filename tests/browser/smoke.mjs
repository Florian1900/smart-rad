// @ts-check
// Browser-Smoke-Test 4.0 (Playwright, Chromium): Simulator mit Beispiel-Historie starten und die Oberfläche
// in vier Geräteprofilen bedienen – Handy, Tablet, Fernseher (nur Steuerkreuz), PC – dazu Aufzeichnung,
// Tastenkürzel, Geräteauswahl, KICKR-Ausfall, andere Lüfter-Hardware und eine Leistungsmessung
// (4-fache CPU-Drosselung: Arbeit je Live-Bild, lange Aufgaben, Datenmenge des Live-Stroms).
// Fehlschlag bei jedem Konsolen- oder Seitenfehler, kaputter Ansicht oder zu viel Last.
// Aufruf über ./dev.sh smoke (läuft im Playwright-Image). Screenshots: tests/browser/screenshots/.
import {spawn} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const shots = join(root, 'tests/browser/screenshots');
mkdirSync(shots, {recursive: true});
const PIN = '135790';
const BASE = 'http://127.0.0.1:3100';
const MOCK = 'http://127.0.0.1:3101/mock';
const sleep = (/** @type {number} */ ms) => new Promise(r => setTimeout(r, ms));

// Grenzen der Leistungsmessung (bei 4-facher CPU-Drosselung)
const MAX_WORK_PER_FRAME_MS = 16; // Ø Haupt-Thread-Arbeit je Live-Bild (1 Hz) inkl. Kurven
const MAX_LONG_TASK_MS = 100; // keine einzelne Aufgabe darüber
const MAX_STREAM_BYTES_PER_S = 1536; // Live-Strom höchstens 1,5 KB/s

/** @type {{name: string, device: string, options: import('playwright').BrowserContextOptions}[]} */
const PROFILES = [
  {
    name: 'handy',
    device: 'phone',
    options: {viewport: {width: 390, height: 844}, deviceScaleFactor: 2, isMobile: true, hasTouch: true},
  },
  {
    name: 'tablet',
    device: 'tablet',
    options: {viewport: {width: 1180, height: 820}, isMobile: true, hasTouch: true},
  },
  {
    name: 'tv',
    device: 'tv',
    options: {
      viewport: {width: 960, height: 540},
      // Fire TV Silk meldet ein „AFT…“-Modell
      userAgent:
        'Mozilla/5.0 (Linux; Android 9; AFTKA Build/PS7633) AppleWebKit/537.36 (KHTML, like Gecko) Silk/120.1 like Chrome/120.0 Safari/537.36',
    },
  },
  {name: 'pc', device: 'desktop', options: {viewport: {width: 1440, height: 900}}},
];

let mockLog = '';
/** @param {object | null} config */
function startMock(config) {
  const proc = spawn(process.execPath, ['scripts/dev-mock.mjs', '--history=8'], {
    cwd: root,
    env: {...process.env, PORT: '3100', MOCK_CONFIG: config ? JSON.stringify(config) : ''},
  });
  proc.stdout.on('data', d => (mockLog += d));
  proc.stderr.on('data', d => (mockLog += d));
  return proc;
}
/** @param {import('node:child_process').ChildProcess} proc */
const stopMock = proc =>
  new Promise(r => {
    if (proc.exitCode !== null) return r(null);
    proc.once('exit', r);
    proc.kill('SIGTERM');
  });
let mock = startMock(null);

/** @type {string[]} */
const problems = [];
/** @type {string[]} */
const report = [];
let where = '';
const fail = (/** @type {string} */ msg) => problems.push(where ? `[${where}] ${msg}` : msg);

async function waitForServer() {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return;
    } catch {
      // Server startet noch.
    }
    await sleep(250);
  }
  throw new Error(`Simulator startet nicht:\n${mockLog}`);
}

/** Seite mit Fehler-Sammlern. @param {import('playwright').BrowserContext} context */
async function openPage(context) {
  const page = await context.newPage();
  page.on('console', msg => {
    if (msg.type() !== 'error') return;
    // Der 401 vor der Anmeldung und nach der falschen PIN ist erwartet.
    if (/status of 401/.test(msg.text())) return;
    fail(`Konsole (${page.url()}): ${msg.text()}`);
  });
  page.on('pageerror', err => fail(`Seitenfehler (${page.url()}): ${err.message}`));
  page.on('requestfailed', req => {
    // Beim Seitenwechsel bricht der Browser laufende Anfragen ab (ERR_ABORTED): kein Fehler der App.
    const error = req.failure()?.errorText ?? '';
    if (!error.includes('ERR_ABORTED')) fail(`Anfrage fehlgeschlagen: ${req.url()} ${error}`);
  });
  return page;
}

/** @param {import('playwright').Page} page @param {string} name */
const shot = (page, name) => page.screenshot({path: join(shots, `${where}-${name}.png`)});

/** Hash der Seite. @param {import('playwright').Page} page */
const hash = page => page.evaluate(() => location.hash);

/**
 * Wartet, bis eine Bedingung im Browser gilt; false statt Ausnahme.
 * @param {import('playwright').Page} page
 * @param {Function | string} fn
 * @param {any} [arg]
 */
const until = (page, fn, arg, timeout = 10000) =>
  page
    .waitForFunction(/** @type {any} */ (fn), arg, {timeout})
    .then(() => true)
    .catch(() => false);

// ---------- Anmeldung ----------
const KEYPAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'ok'];
/**
 * Fernbedienung: Pfeile bewegen den Fokus im 3×4-Block, Enter drückt. Der erste Pfeil fokussiert die „5“.
 * @param {import('playwright').Page} page
 * @param {string} pin
 */
async function loginDpad(page, pin) {
  await page.keyboard.press('ArrowDown');
  let at = KEYPAD.indexOf('5');
  for (const key of [...pin, 'ok']) {
    const to = KEYPAD.indexOf(key);
    while (Math.floor(at / 3) !== Math.floor(to / 3)) {
      const down = Math.floor(to / 3) > Math.floor(at / 3);
      await page.keyboard.press(down ? 'ArrowDown' : 'ArrowUp');
      at += down ? 3 : -3;
    }
    while (at !== to) {
      await page.keyboard.press(to > at ? 'ArrowRight' : 'ArrowLeft');
      at += to > at ? 1 : -1;
    }
    const focused = await page.evaluate(
      () => /** @type {HTMLElement} */ (document.activeElement)?.dataset?.key ?? document.activeElement?.id,
    );
    const expected = key === 'ok' ? 'loginButton' : key;
    if (focused !== expected) fail(`Ziffernblock: Fokus auf ${focused} statt ${expected}`);
    await page.keyboard.press('Enter');
  }
}

/**
 * PIN-Feld: keine Platzhalter (verraten keine Länge), ein Punkt je Ziffer, feste Breite auch über 6 Ziffern.
 * @param {import('playwright').Page} page
 */
async function checkPinField(page) {
  const field = page.locator('#pinField');
  const count = () => page.locator('#dots > i').count();
  const width = async () => (await field.boundingBox())?.width ?? 0;
  if ((await count()) !== 0) fail(`PIN-Feld: ${await count()} Punkte vor der Eingabe`);
  const before = await width();
  await page.keyboard.type('1234567');
  if ((await count()) !== 7) fail(`PIN-Feld: ${await count()} Punkte nach 7 Ziffern`);
  if (Math.abs((await width()) - before) > 0.5)
    fail(`PIN-Feld wächst beim Tippen: ${before} → ${await width()} px`);
  if (!(await field.evaluate(el => el.classList.contains('ready'))))
    fail('PIN-Feld: ab 6 Ziffern nicht „bereit“');
  await sleep(400); // Übergänge abwarten
  await shot(page, 'pin');
  for (let i = 0; i < 7; i++) await page.keyboard.press('Backspace');
  if ((await count()) !== 0) fail(`PIN-Feld: ${await count()} Punkte nach dem Löschen`);
}

/**
 * @param {import('playwright').Page} page
 * @param {string} device
 */
async function login(page, device) {
  await page.goto(BASE + '/');
  if (!page.url().endsWith('/login')) fail(`Ohne Anmeldung keine Umleitung auf /login (${page.url()})`);
  if (device === 'tv') await loginDpad(page, PIN);
  else if (device === 'phone' || device === 'tablet') {
    for (const d of PIN) await page.tap(`[data-key="${d}"]`);
    await page.tap('#loginButton');
  } else {
    await checkPinField(page);
    await page.keyboard.type(PIN);
    await page.keyboard.press('Enter');
  }
  // Nach der Anmeldung: Startseite „Fahren“ (/ oder /#/)
  await page.waitForURL(/:3100\/(#\/)?$/, {timeout: 10000});
  const live = await until(
    page,
    () => document.querySelector('[data-top-status]')?.textContent?.includes('Live'),
    null,
    20000,
  );
  if (!live) fail('Keine Live-Daten nach der Anmeldung');
  const got = await page.evaluate(() => document.documentElement.dataset.device);
  if (got !== device) fail(`Geräteprofil erkannt: ${got} statt ${device}`);
}

// ---------- Ansichten je Profil ----------
/** @param {import('playwright').Page} page */
async function checkRide(page) {
  await page.goto(`${BASE}/#/`);
  const ok = await until(page, () => /\d/.test(document.querySelector('.power-value')?.textContent ?? ''));
  if (!ok) fail('Fahren zeigt keine Live-Leistung');
  await shot(page, 'fahren');
}

/** @param {import('playwright').Page} page */
async function checkHistory(page) {
  await page.goto(`${BASE}/#/history`);
  const rows = await until(page, () => document.querySelectorAll('a[href^="#/history/"]').length >= 8);
  if (!rows) fail('Verlauf: Liste der Beispiel-Einheiten fehlt');
  const bars = await page.locator('.vbar').count();
  if (!bars) fail('Verlauf: Trainingsvolumen ohne Balken');
  // 4.2: FTP-Karte unter Fitness & Form (aus /api/athlete/ftp-estimate)
  const ftp = await until(page, () => {
    const c = document.querySelector('.hist-fitness .ftp-card');
    return Boolean(c && !c.hidden && /\d/.test(c.querySelector('.ftp-head b')?.textContent ?? ''));
  });
  if (!ftp) fail('Verlauf: FTP-Karte fehlt');
  await shot(page, 'verlauf');
  const first = /** @type {string} */ (
    await page.locator('a[href^="#/history/"]').first().getAttribute('href')
  );
  await page.goto(`${BASE}/${first}`);
  await checkWorkout(page);
}

/** Detail einer Einheit: Titel, Kennzahlen, Kurven, Leistungskurve. @param {import('playwright').Page} page */
async function checkWorkout(page) {
  // geladen = Kurven und Leistungskurve gezeichnet
  const loaded = await until(page, () => document.querySelectorAll('main canvas').length >= 3, null, 12000);
  const title = (await page.locator('main h1').first().textContent()) ?? '';
  if (!loaded || !title || /Lädt|nicht/.test(title))
    fail(`Einheit lädt nicht: ${title} (${await page.locator('main canvas').count()} Diagramme)`);
  await shot(page, 'einheit');
}

/** Jede Einstellungsseite öffnen. @param {import('playwright').Page} page */
async function checkSettings(page) {
  await page.goto(`${BASE}/#/settings`);
  await sleep(800);
  const links = await page
    .locator('a[href^="#/settings/"]')
    .evaluateAll(as => as.map(a => a.getAttribute('href')));
  if (links.length < 8) fail(`Einstellungen: nur ${links.length} Seiten verlinkt`);
  await shot(page, 'einstellungen');
  for (const href of links) {
    await page.goto(`${BASE}/${href}`);
    await sleep(700);
    const broken = await page.locator('.view-error, [data-view-error]').count();
    if (broken) fail(`Einstellungsseite ${href} zeigt einen Fehler`);
  }
}

/** @param {import('playwright').Page} page */
async function checkFull(page) {
  await page.goto(`${BASE}/#/`);
  await sleep(500);
  await page.goto(`${BASE}/#/full`);
  const ok = await until(page, () => /\d/.test(document.querySelector('main')?.textContent ?? ''));
  if (!ok) fail('Vollbild zeigt keine Werte');
  await shot(page, 'vollbild');
}

/**
 * 4.5: Handy im Vollbild – „Zu warm“ ist ohne Bedienleiste direkt antippbar und wird bestätigt.
 * @param {import('playwright').Page} page
 */
async function checkWarmth(page) {
  // Die Automatik startet 30 s nach dem Losfahren von selbst; die Leiste ist dann längst ausgeblendet.
  const ready = await until(
    page,
    () =>
      !document.querySelector('.full')?.hasAttribute('data-bar') &&
      /** @type {HTMLElement | null} */ (document.querySelector('[data-k="full-comfort_warm"]'))
        ?.offsetParent,
    null,
    45000,
  );
  if (!ready) return fail('Vollbild: „Zu warm“ erscheint nicht');
  await page.locator('[data-k="full-comfort_warm"]').tap();
  const said = await until(page, () =>
    /Gemeldet\s*zu warm/.test(document.querySelector('.full-warmth')?.textContent ?? ''),
  );
  if (!said) fail('Vollbild: „Zu warm“ wird nicht bestätigt');
  if (await page.locator('.full .full-lap:visible').count()) fail('Vollbild: Runde sichtbar, obwohl aus');
  await shot(page, 'vollbild-warm');
}

/**
 * 4.5: Handy ohne HTTPS (kein Wake Lock) – das stumme Video läuft und füllt die Fläche, sonst hält Chrome den
 * Bildschirm nicht wach. Verliert die Seite das echte Vollbild, holt der nächste Tipp es zurück.
 * @param {import('playwright').BrowserContext} context
 */
async function checkAwake(context, webm = false) {
  const page = await openPage(context);
  await page.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, 'wakeLock');
  });
  // wie ein Chromium ohne H.264
  if (webm)
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.canPlayType = type => (type.includes('webm') ? 'probably' : '');
    });
  await page.goto(`${BASE}/#/full`);
  await until(page, () => /\d/.test(document.querySelector('main')?.textContent ?? ''));
  const inFull = () => until(page, () => Boolean(document.fullscreenElement));
  await page.locator('main').tap({position: {x: 40, y: 200}});
  if (!(await inFull())) fail('Vollbild: Tippen schaltet nicht auf echtes Vollbild');
  await page.evaluate(() => document.exitFullscreen());
  await until(page, () => !document.fullscreenElement);
  await page.locator('main').tap({position: {x: 40, y: 200}});
  if (!(await inFull())) fail('Vollbild: Tippen holt das echte Vollbild nicht zurück');
  const covers = await until(page, () => {
    const v = /** @type {HTMLVideoElement | null} */ (document.querySelector('.awake-video'));
    if (!v || v.paused || !v.muted) return false;
    const r = v.getBoundingClientRect();
    return r.width >= innerWidth && r.height >= innerHeight;
  });
  if (!covers) fail('Vollbild ohne HTTPS: Das Video zum Wachhalten läuft nicht oder füllt die Fläche nicht');
  if (await page.locator('.full-wake:visible').count())
    fail('Vollbild: „Display kann ausgehen“, obwohl es gehalten wird');
  await page.close();
}

/**
 * Fernseher: nur Steuerkreuz. Von „Fahren“ über die Navigation in den Verlauf, eine Einheit öffnen,
 * mit Zurück wieder hinaus.
 * @param {import('playwright').Page} page
 */
async function checkDpad(page) {
  await page.goto(`${BASE}/#/`);
  await sleep(1000);
  const inNav = () =>
    page.evaluate(() => Boolean(document.activeElement?.closest('nav, [data-nav], header')));
  let reached = false;
  for (let i = 0; i < 12 && !reached; i++) {
    await page.keyboard.press('ArrowUp');
    reached = await inNav();
  }
  if (!reached) return fail('Steuerkreuz: Navigation oben nicht erreichbar');
  let onHistory = false;
  for (let i = 0; i < 6 && !onHistory; i++) {
    onHistory = await page.evaluate(() => document.activeElement?.getAttribute('href') === '#/history');
    if (!onHistory) await page.keyboard.press('ArrowRight');
  }
  if (!onHistory) return fail('Steuerkreuz: „Verlauf“ nicht erreichbar');
  await page.keyboard.press('Enter');
  await sleep(1200);
  if ((await hash(page)) !== '#/history')
    fail(`Steuerkreuz: Enter auf „Verlauf“ führt zu ${await hash(page)}`);
  let onRow = false;
  /** @type {string[]} */
  const path = [];
  for (let i = 0; i < 40 && !onRow; i++) {
    // schnell hintereinander wie eine gehaltene Taste: muss trotzdem vorankommen
    await page.keyboard.press('ArrowDown');
    const at = await page.evaluate(() => {
      const a = document.activeElement;
      return {
        href: a?.getAttribute('href') ?? '',
        k: /** @type {HTMLElement} */ (a)?.dataset?.k ?? a?.tagName ?? '',
        y: Math.round(window.scrollY),
      };
    });
    path.push(`${at.k || at.href}@${at.y}`);
    onRow = /^#\/history\/\d+$/.test(at.href);
  }
  if (!onRow)
    return fail(`Steuerkreuz: keine Einheit in der Liste erreichbar (${path.slice(-8).join(' → ')})`);
  const focusVisible = await page.evaluate(() => {
    const el = /** @type {HTMLElement} */ (document.activeElement);
    const s = getComputedStyle(el);
    return s.outlineStyle !== 'none' || s.boxShadow !== 'none';
  });
  if (!focusVisible) fail('Steuerkreuz: Fokus ist nicht sichtbar');
  await shot(page, 'fokus-liste');
  await page.keyboard.press('Enter');
  await sleep(1500);
  if (!/^#\/history\/\d+$/.test(await hash(page)))
    fail(`Steuerkreuz: Einheit nicht geöffnet (${await hash(page)})`);
  await page.keyboard.press('Escape');
  await sleep(800);
  if ((await hash(page)) !== '#/history') fail(`Steuerkreuz: Zurück führt zu ${await hash(page)}`);
}

// ---------- PC: Aufzeichnung, Tastenkürzel, Geräte, Leistung ----------
/** @param {import('playwright').Page} page */
async function checkRecording(page) {
  await page.goto(`${BASE}/#/`);
  await page.locator('[data-k="start"]:visible').first().click();
  const started = await until(page, () => document.querySelector('[data-k="rec"]') !== null, null, 8000);
  if (!started) return fail('Training startet nicht');
  // 4.5: Runden sind aus, bis man sie einschaltet – keine Anzeige, keine Taste, L tut nichts.
  const lapUi = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.ride-lap, [data-k="lap"]')].some(
        el => /** @type {HTMLElement} */ (el).offsetParent !== null,
      ),
    );
  if (await lapUi()) fail('Runden sind aus, aber auf „Fahren“ zu sehen');
  await page.goto(`${BASE}/#/settings/display`);
  await page.locator('[data-k="laps"]').first().click();
  await page.goto(`${BASE}/#/`);
  await sleep(3000);
  if (!(await lapUi())) fail('Runden eingeschaltet, aber auf „Fahren“ nicht zu sehen');
  const before = await page.evaluate(() => document.querySelector('.ride-lap')?.textContent ?? '');
  await page.keyboard.press('l');
  const lapped = await until(
    page,
    b =>
      (document.querySelector('.ride-lap')?.textContent ?? '') !== b &&
      /Runde 2/.test(document.querySelector('.ride-lap')?.textContent ?? ''),
    before,
    6000,
  );
  if (!lapped) fail('Taste L: keine neue Runde');
  await shot(page, 'aufzeichnung');
  await page.locator('[data-k="stop"]:visible').first().click();
  await page.locator('#dialogOk').click();
  await page
    .waitForURL(/#\/history\/\d+$/, {timeout: 10000})
    .catch(() => fail('Nach dem Beenden keine Einheit'));
  await checkWorkout(page);
}

/**
 * 4.2: FTP-Test starten (startet die Aufzeichnung), Phase sehen, im Vollbild prüfen, abbrechen, beenden.
 * @param {import('playwright').Page} page
 */
async function checkFtpTest(page) {
  await page.goto(`${BASE}/#/`);
  await page.locator('[data-k="ftp-test"]:visible').first().click();
  await page.locator('#dialogOk').click();
  const shown = await until(
    page,
    () => {
      const b = document.querySelector('.ftp-test');
      return Boolean(
        b && !b.hidden && /Einfahren/.test(b.textContent ?? '') && /\d:\d\d/.test(b.textContent ?? ''),
      );
    },
    null,
    8000,
  );
  if (!shown) return fail('FTP-Test: keine Phasenanzeige');
  await shot(page, 'ftp-test');
  await page.goto(`${BASE}/#/full`);
  const full = await until(page, () =>
    /Einfahren/.test(document.querySelector('.full-lap')?.textContent ?? ''),
  );
  if (!full) fail('FTP-Test: Vollbild zeigt die Phase nicht');
  await page.goto(`${BASE}/#/`);
  await page.locator('[data-k="ftp-test-cancel"]:visible').first().click();
  await page.locator('#dialogOk').click();
  const gone = await until(page, () => document.querySelector('.ftp-test')?.hidden === true, null, 6000);
  if (!gone) fail('FTP-Test: Abbrechen blendet die Anzeige nicht aus');
  if (!(await page.locator('[data-k="rec"]').count()))
    fail('FTP-Test: Abbrechen hat die Aufzeichnung beendet');
  await page.locator('[data-k="stop"]:visible').first().click();
  await page.locator('#dialogOk').click();
  await page
    .waitForURL(/#\/history\/\d+$/, {timeout: 10000})
    .catch(() => fail('FTP-Test: nach dem Beenden keine Einheit'));
}

/** Zustand der simulierten Heizungs-Steckdose (Szenario-Server des Mocks). */
async function mockHeater() {
  const r = await fetch(MOCK).then(x => x.json());
  return r.heater ?? {on: null, sets: 0};
}
/**
 * 4.3: Heizung über die Seite einrichten (simulierte Steckdose), auf „Fahren“ vorheizen und beenden.
 * @param {import('playwright').Page} page
 */
async function checkHeater(page) {
  await page.goto(`${BASE}/#/settings/heater`);
  const ready = await until(page, () => Boolean(document.getElementById('heatHost')?.offsetParent));
  if (!ready) return fail('Heizung: Einrichtung nicht sichtbar');
  await page.fill('#heatHost', '127.0.0.1:3102');
  await page.fill('[data-k="heat-watts"]', '1500');
  await page.locator('[data-k="heat-probe"]').click();
  const found = await until(page, () =>
    /Heizung Hütte/.test(document.querySelector('.heat-devs')?.textContent ?? ''),
  );
  if (!found) return fail('Heizung: „Prüfen“ findet die Steckdose nicht');
  await page.locator('[data-k="heat-take"]').click();
  await page.locator('#dialogOk').click();
  const done = await until(page, () => /shellyplugsg3-aabbccddeeff/.test(document.body.textContent ?? ''));
  if (!done) return fail('Heizung: Übernehmen ohne Ergebnis');
  await shot(page, 'heizung-einrichtung');
  // Die Karte steht in „Fahren → Bereit“: nicht treten, Automatik aus, 60 s nach der letzten Bewegung
  await fetch(`${MOCK}?ride=off`);
  await page.goto(`${BASE}/#/`);
  await page.evaluate(() =>
    fetch('/api/action', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1'},
      body: JSON.stringify({action: 'auto_stop'}),
    }),
  );
  const card = await until(
    page,
    () =>
      /** @type {HTMLElement | null} */ (document.querySelector('.ride'))?.dataset.state === 'ready' &&
      document.querySelector('.heat-card')?.hidden === false,
    null,
    90000,
  );
  if (!card) {
    await fetch(`${MOCK}?ride=on`);
    return fail('Heizung: Karte „Hütte vorheizen“ fehlt');
  }
  // Ziel über die Raumtemperatur des Mocks (≈ 19–21 °C) heben, damit wirklich geheizt wird
  for (let i = 0; i < 14; i++) await page.locator('[data-k="heat-plus"]').click();
  await page.locator('[data-k="heat-start"]').click();
  let on = false;
  for (let i = 0; i < 20 && !on; i++) {
    await sleep(500);
    on = (await mockHeater()).on === true;
  }
  if (!on) return fail('Heizung: Steckdose nach „Jetzt vorheizen“ nicht an');
  const heating = await until(page, () =>
    /Heizt/.test(document.querySelector('.heat-card')?.textContent ?? ''),
  );
  if (!heating) fail('Heizung: Karte zeigt nicht „Heizt“');
  await shot(page, 'heizung-karte');
  // Losfahren: die Heizung steht als Zeile in der Kühlleiste und lässt sich dort beenden
  await fetch(`${MOCK}?ride=on`);
  const mini = await until(page, () => document.querySelector('.heat-mini')?.hidden === false, null, 20000);
  if (!mini) fail('Heizung: Zeile in der Kühlleiste fehlt während der Fahrt');
  else await shot(page, 'heizung-fahrt');
  await page.locator('[data-k="heat-stop"]:visible').first().click();
  let off = false;
  for (let i = 0; i < 20 && !off; i++) {
    await sleep(500);
    off = (await mockHeater()).on === false;
  }
  if (!off) fail('Heizung: Steckdose nach „Beenden“ nicht aus');
  const gone = await until(page, () => document.querySelector('.heat-mini')?.hidden === true);
  if (!gone) fail('Heizung: Zeile bleibt nach „Beenden“ stehen');
  const last = await page.evaluate(() =>
    fetch('/api/heater')
      .then(r => r.json())
      .then(j => j.view?.last?.message ?? ''),
  );
  if (!/Vorheizen beendet/.test(last)) fail(`Heizung: Ergebnis „${last}“`);
}

/**
 * 4.4: Strava (nachgebaut) einrichten, verbinden (Sprung zu „Strava“ und zurück) und eine Fahrt hochladen.
 * @param {import('playwright').Page} page
 */
async function checkStrava(page) {
  await page.goto(`${BASE}/#/settings/connections`);
  const ready = await until(page, () => Boolean(document.getElementById('stravaId')?.offsetParent));
  if (!ready) return fail('Strava: Einrichtung nicht sichtbar');
  await page.fill('#stravaId', '12345');
  await page.fill('#stravaSecret', 'f'.repeat(40));
  await page.locator('[data-k="strava-save"]').click();
  const saved = await until(page, () =>
    Boolean(
      /** @type {HTMLElement | null} */ (document.querySelector('[data-k="strava-connect"]'))?.offsetParent,
    ),
  );
  if (!saved) return fail('Strava: nach „Speichern“ kein „Mit Strava verbinden“');
  await page.locator('[data-k="strava-connect"]').click();
  const back = await until(
    page,
    () =>
      location.hash === '#/settings/connections' &&
      Boolean(
        /** @type {HTMLElement | null} */ (document.querySelector('[data-k="strava-disconnect"]'))
          ?.offsetParent,
      ),
    null,
    20000,
  );
  if (!back) return fail(`Strava: nach dem Verbinden nicht zurück (${page.url()})`);
  await shot(page, 'strava-verbunden');
  // Älteste Beispielfahrt (beendet) hochladen
  await page.goto(`${BASE}/#/history`);
  await until(page, () => document.querySelectorAll('a[href^="#/history/"]').length > 0);
  const href = await page.locator('a[href^="#/history/"]').last().getAttribute('href');
  await page.goto(`${BASE}/${href}`);
  const form = await until(page, () =>
    Boolean(
      /** @type {HTMLElement | null} */ (document.querySelector('[data-k="strava-upload"]'))?.offsetParent,
    ),
  );
  if (!form) return fail('Strava: Knopf „Zu Strava hochladen“ fehlt an der Fahrt');
  const desc = await page.inputValue('#stravaDesc');
  if (!/🌡️ \d+,\d °C/.test(desc) || !/Gefahren mit SMART RAD/.test(desc))
    fail(`Strava: Beschreibung ohne Raumklima/Signatur („${desc}“)`);
  const proposed = await page.inputValue('#stravaName');
  if (!proposed.trim()) fail('Strava: kein Name vorgeschlagen');
  await page.locator('[data-k="strava-sport-VirtualRide"]').click();
  await page.locator('.wo-strava').scrollIntoViewIfNeeded();
  await shot(page, 'strava-formular');
  await page.locator('[data-k="strava-upload"]').click();
  const link = await until(
    page,
    () =>
      /^https:\/\/www\.strava\.com\/activities\/\d+$/.test(
        document.querySelector('[data-k="strava-open"]')?.getAttribute('href') ?? '',
      ),
    null,
    20000,
  );
  if (!link) return fail('Strava: nach dem Hochladen kein Link „Auf Strava ansehen“');
  if (!(await page.locator('[data-k="strava-unlink"]').isVisible()))
    fail('Strava: „Verknüpfung lösen“ fehlt');
  // Bild für Strava: PNG wird erzeugt und heruntergeladen (ohne HTTPS kein Teilen-Menü)
  const [dl] = await Promise.all([
    page.waitForEvent('download', {timeout: 15000}).catch(() => null),
    page.locator('[data-k="strava-image"]').click(),
  ]);
  if (!dl || !/^smart-rad-\d{4}-\d{2}-\d{2}\.png$/.test(dl.suggestedFilename()))
    fail('Strava: „Bild für Strava“ lädt kein PNG');
  else await dl.saveAs(join(shots, `${page.viewportSize()?.width ?? 0}-strava-bild.png`));
  await page.locator('.wo-strava').scrollIntoViewIfNeeded();
  await shot(page, 'strava-hochgeladen');
}

/** @param {import('playwright').Page} page */
async function checkKeys(page) {
  await page.goto(`${BASE}/#/`);
  await sleep(500);
  for (const [key, expected] of [
    ['f', '#/full'],
    ['Escape', '#/'],
    ['2', '#/history'],
    ['3', '#/settings'],
    ['1', '#/'],
  ]) {
    await page.keyboard.press(key);
    await sleep(500);
    const h = await hash(page);
    if (h !== expected) fail(`Taste ${key}: erwartet ${expected}, ist ${h}`);
  }
}

/** Geräte in der Nähe: einen Pulsgurt fest wählen, dann wieder automatisch. @param {import('playwright').Page} page */
async function checkBle(page) {
  await page.goto(`${BASE}/#/settings/devices`);
  const listed = await until(page, () => document.querySelectorAll('.dev-device').length >= 3);
  if (!listed) return fail(`Geräte in der Nähe: ${await page.locator('.dev-device').count()} statt 3`);
  await page.locator('.dev-device', {hasText: 'COROS HRM 77B0'}).click();
  const fixed = await until(
    page,
    () => /Fest: COROS HRM 77B0/.test(document.querySelector('.dev-ble')?.textContent ?? ''),
    null,
    6000,
  );
  if (!fixed) fail('Feste Auswahl des Pulsgurts wird nicht angezeigt');
  await shot(page, 'geraete');
  const slot = page.locator('.dev-slot', {hasText: 'COROS'});
  await slot.locator('.dev-auto').click();
  const auto = await until(
    page,
    () => !/Fest: COROS/.test(document.querySelector('.dev-ble')?.textContent ?? ''),
    null,
    6000,
  );
  if (!auto) fail('Zurück auf „Automatisch“ wird nicht übernommen');
}

/**
 * Leistung auf „Fahren“ mit offenen Kurven bei 4-facher CPU-Drosselung: Haupt-Thread-Arbeit je Live-Bild,
 * längste Aufgabe, Bytes des Live-Stroms.
 * @param {import('playwright').Page} page
 */
async function checkPerformance(page) {
  await page.goto(`${BASE}/#/`);
  await until(page, () => document.querySelectorAll('.chart-canvas').length >= 3, null, 8000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Network.enable');
  let streamBytes = 0;
  cdp.on('Network.eventSourceMessageReceived', e => {
    streamBytes += Buffer.byteLength(`event: ${e.eventName}\ndata: ${e.data}\n\n`);
  });
  await page.evaluate(() => {
    /** @type {any} */ (window).__long = [];
    new PerformanceObserver(l => {
      for (const e of l.getEntries()) /** @type {any} */ (window).__long.push(e.duration);
    }).observe({type: 'longtask', buffered: false});
  });
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: 4});
  await sleep(2000);
  const metric = async () => {
    const {metrics} = await cdp.send('Performance.getMetrics');
    const get = (/** @type {string} */ n) => metrics.find(m => m.name === n)?.value ?? 0;
    return (
      get('ScriptDuration') + get('LayoutDuration') + get('RecalcStyleDuration') + get('TaskDuration') * 0
    );
  };
  const t0 = Date.now(),
    w0 = await metric(),
    b0 = streamBytes;
  await sleep(10000);
  const seconds = (Date.now() - t0) / 1000,
    work = ((await metric()) - w0) * 1000,
    bytes = streamBytes - b0;
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: 1});
  const longs = /** @type {number[]} */ (await page.evaluate(() => /** @type {any} */ (window).__long));
  const perFrame = work / seconds; // 1 Live-Bild je Sekunde
  const longest = longs.length ? Math.max(...longs) : 0;
  const rate = bytes / seconds;
  report.push(
    `Leistung (4× gedrosselt, Fahren mit Kurven): Ø ${perFrame.toFixed(1)} ms Arbeit je Live-Bild, ` +
      `längste Aufgabe ${Math.round(longest)} ms (${longs.length} über 50 ms), Live-Strom ${Math.round(rate)} B/s`,
  );
  if (perFrame > MAX_WORK_PER_FRAME_MS)
    fail(`Zu viel Arbeit je Live-Bild: ${perFrame.toFixed(1)} ms (Grenze ${MAX_WORK_PER_FRAME_MS} ms)`);
  if (longest > MAX_LONG_TASK_MS)
    fail(`Lange Aufgabe: ${Math.round(longest)} ms (Grenze ${MAX_LONG_TASK_MS} ms)`);
  if (rate > MAX_STREAM_BYTES_PER_S) fail(`Live-Strom zu groß: ${Math.round(rate)} B/s`);
  if (!bytes) fail('Live-Strom: keine Daten gemessen');
  await cdp.detach();
}

/** KICKR aus → Hinweis oben innerhalb von 15 s. @param {import('playwright').Page} page */
async function checkKickrOff(page) {
  await page.goto(`${BASE}/#/`);
  await fetch(`${MOCK}?kickr=off`);
  const shown = await until(
    page,
    () => /KICKR/.test(document.querySelector('[data-top-status]')?.textContent ?? ''),
    null,
    15000,
  );
  if (!shown) fail('KICKR aus: kein Hinweis oben innerhalb von 15 s');
  await shot(page, 'kickr-aus');
  await fetch(`${MOCK}?kickr=on`);
}

const browser = await chromium.launch();
try {
  await waitForServer();
  // SMOKE_ONLY=tv,pc: nur diese Profile (zum Nachprüfen eines Fehlers)
  const only = (process.env.SMOKE_ONLY ?? '').split(',').filter(Boolean);
  for (const profile of PROFILES.filter(x => !only.length || only.includes(x.name))) {
    where = profile.name;
    const context = await browser.newContext({locale: 'de-DE', ...profile.options});
    const page = await openPage(context);
    if (profile.device === 'desktop') {
      // Falsche PIN: Meldung, kein Zugang
      await page.goto(`${BASE}/login`);
      await page.keyboard.type('000000');
      await page.keyboard.press('Enter');
      const msg = await until(page, () => (document.getElementById('message')?.textContent ?? '') !== '');
      if (!msg) fail('Falsche PIN ohne Meldung');
    }
    await login(page, profile.device);
    await checkRide(page);
    await checkHistory(page);
    await checkSettings(page);
    await checkFull(page);
    if (profile.device === 'phone') {
      await checkWarmth(page);
      await checkAwake(context);
      await checkAwake(context, true);
    }
    if (profile.device === 'tv') await checkDpad(page);
    if (profile.device === 'desktop') {
      await checkKeys(page);
      await checkRecording(page);
      await checkFtpTest(page);
      await checkHeater(page);
      await checkStrava(page);
      await checkBle(page);
      await checkPerformance(page);
      await checkKickrOff(page);
    }
    await context.close();
  }

  // Andere Hardware: 2 Stufen mit eigenen Namen, kein Pulsgurt, keine Power-Taste.
  where = 'hardware';
  await stopMock(mock);
  mock = startMock({
    fan: {
      levels: [
        {label: 'Leise', button: 'Taste leise'},
        {label: 'Sturm', button: 'Taste Sturm'},
      ],
      powerButton: null,
    },
    devices: {heartRate: {enabled: false}},
  });
  await waitForServer();
  await fetch(`${MOCK}?ride=off`);
  const context = await browser.newContext({locale: 'de-DE', viewport: {width: 1440, height: 900}});
  const page = await openPage(context);
  await login(page, 'desktop');
  await page.goto(`${BASE}/#/settings/cooling`);
  await sleep(2000);
  const stages = await page.locator('.stage-grid .stage[data-k] .num').allTextContents();
  if (stages.join('|') !== 'Leise|Sturm') fail(`Stufentasten: ${stages.join('|')}`);
  if (await page.locator('[data-k="power"], [data-k="state-on"], [data-k="autopower"]').count())
    fail('Power-Bedienung sichtbar, obwohl keine Power-Taste eingerichtet');
  await shot(page, 'kuehlung-2-stufen');
  await page.goto(`${BASE}/#/settings/control`);
  await sleep(2000);
  const head = await page.locator('.ctl-phead span').allTextContents();
  if (!head.length || head[0] !== 'Eingang' || !head.some(h => /Sturm/.test(h)))
    fail(`Schwellen-Kopf: ${head.join('|')}`);
  const rows = await page.locator('.ctl-sig').count();
  if (rows !== 2) fail(`Schwellen-Zeilen ohne Pulsgurt: ${rows} statt 2 (Watt, Raum)`);
  await shot(page, 'regelung-2-stufen');
  await page.goto(`${BASE}/#/`);
  await sleep(2000);
  const text = (await page.locator('main').textContent()) ?? '';
  if (/COROS/.test(text)) fail('Pulsgurt auf „Fahren“, obwohl keiner eingerichtet');
  if (!/KICKR CORE 2/.test(text)) fail('Trainername fehlt auf „Fahren“');
  const top = (await page.locator('[data-top-status]').textContent()) ?? '';
  if (/Puls/.test(top)) fail(`Puls-Hinweis trotz fehlendem Pulsgurt: ${top}`);
  await context.close();
} catch (e) {
  fail(`Abbruch: ${/** @type {Error} */ (e).message}`);
} finally {
  await browser.close();
  await stopMock(mock);
}

for (const line of report) console.log(`  ${line}`);
if (problems.length) {
  console.error(`✖ Browser-Smoke-Test: ${problems.length} Problem(e)\n  – ${problems.join('\n  – ')}`);
  process.exit(1);
}
console.log(
  '✔ Browser-Smoke-Test: Handy, Tablet, Fernseher (Steuerkreuz), PC – Anmeldung, alle Ansichten, Aufzeichnung, ' +
    'FTP-Test, Heizung, Strava, Tastenkürzel, Geräteauswahl, Leistung, KICKR-Ausfall, andere Hardware – ohne Fehler',
);
