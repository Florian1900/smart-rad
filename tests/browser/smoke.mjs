// @ts-check
// Browser-Smoke-Test (Playwright, Chromium): Simulator starten, mit PIN anmelden, jede Ansicht öffnen.
// Fehlschlag bei jedem Konsolen- oder Seitenfehler, bei fehlenden Live-Daten oder einer kaputten Ansicht.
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

let mockLog = '';
/** @param {object | null} config */
function startMock(config) {
  const proc = spawn(process.execPath, ['scripts/dev-mock.mjs'], {
    cwd: root,
    env: {...process.env, PORT: '3100', MOCK_CONFIG: config ? JSON.stringify(config) : ''},
  });
  proc.stdout.on('data', d => (mockLog += d));
  proc.stderr.on('data', d => (mockLog += d));
  return proc;
}
let mock = startMock(null);

/** @type {string[]} */
const problems = [];
const fail = (/** @type {string} */ msg) => problems.push(msg);

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return;
    } catch {
      // Server startet noch.
    }
    await sleep(250);
  }
  throw new Error(`Simulator startet nicht:\n${mockLog}`);
}

const browser = await chromium.launch();
try {
  await waitForServer();
  const context = await browser.newContext({viewport: {width: 1600, height: 1000}, locale: 'de-DE'});
  const page = await context.newPage();
  page.on('console', msg => {
    if (msg.type() === 'error') fail(`Konsole (${page.url()}): ${msg.text()}`);
  });
  page.on('pageerror', err => fail(`Seitenfehler (${page.url()}): ${err.message}`));
  page.on('requestfailed', req => {
    // Beim Seitenwechsel bricht der Browser laufende Anfragen ab (ERR_ABORTED): kein Fehler der App.
    const error = req.failure()?.errorText ?? '';
    if (!error.includes('ERR_ABORTED')) fail(`Anfrage fehlgeschlagen: ${req.url()} ${error}`);
  });

  await page.goto(BASE + '/');
  if (!page.url().endsWith('/login')) fail(`Ohne Anmeldung keine Umleitung auf /login (${page.url()})`);
  await page.fill('#pin', '000000');
  await page.click('#loginButton');
  await page.waitForSelector('#message:not(:empty)');
  problems.length = 0; // der 401 der falschen PIN ist erwartet
  await page.fill('#pin', PIN);
  await page.click('#loginButton');
  await page.waitForURL(`${BASE}/#/overview`);

  // Warten, bis Live-Daten im Browser ankommen.
  await page.waitForFunction(
    () => document.querySelector('[data-link-text]')?.textContent?.startsWith('Live'),
    null,
    {
      timeout: 15000,
    },
  );

  for (const view of ['overview', 'ride', 'training', 'cooling', 'system']) {
    await page.goto(`${BASE}/#/${view}`);
    await sleep(2500);
    const visible = await page.locator(`[data-view="${view}"]`).isVisible();
    if (!visible) fail(`Ansicht ${view} ist nicht sichtbar`);
    await page.screenshot({path: join(shots, `${view}.png`)});
  }
  // Fahrt: Leistung kommt live an (Simulator fährt 140–310 W).
  await page.goto(`${BASE}/#/ride`);
  await sleep(2000);
  const fields = await page.locator('[data-fields] .field .fv').allTextContents();
  if (!fields.some(t => /\d/.test(t))) fail(`Fahrt zeigt keine Live-Werte: ${fields.join(' | ')}`);

  // Training aufzeichnen, Runde, beenden → Detailansicht.
  await page.goto(`${BASE}/#/ride`);
  await page.locator('[data-start-form] button[type="submit"]:visible').first().click();
  await sleep(3500);
  await page.keyboard.press('l');
  await sleep(2000);
  await page.locator('[data-cmd="stop"]:visible').first().click();
  await page.locator('#dialogOk').click();
  await page.waitForURL(/#\/training\/\d+$/, {timeout: 10000});
  await sleep(2000);
  const title = await page.locator('#dTitle').textContent();
  if (!title || title.startsWith('Lade') || title.includes('nicht'))
    fail(`Trainingsdetail lädt nicht: ${title}`);
  await page.screenshot({path: join(shots, 'training-detail.png')});

  // Geräte in der Nähe: Liste da, einen Pulsgurt fest wählen, dann wieder automatisch.
  await page.goto(`${BASE}/#/system`);
  await page.waitForSelector('.nearby-device', {timeout: 10000});
  const nearby = await page.locator('.nearby-device').count();
  if (nearby !== 3) fail(`Geräte in der Nähe: ${nearby} statt 3`);
  await page.locator('.nearby-device', {hasText: 'COROS HRM 77B0'}).locator('button').click();
  const fixed = await page
    .waitForFunction(
      () => /Fest: COROS HRM 77B0/.test(document.querySelector('#sNearby')?.textContent ?? ''),
      null,
      {
        timeout: 5000,
      },
    )
    .then(() => true)
    .catch(() => false);
  if (!fixed) fail('Feste Auswahl des Pulsgurts wird nicht angezeigt');
  await page.screenshot({path: join(shots, 'geraete-in-der-naehe.png')});
  await page
    .locator('.nearby-slot', {hasText: 'Pulsgurt'})
    .getByRole('button', {name: 'Automatisch'})
    .click();
  await sleep(1500);

  // Tastenkürzel: F → Race, Escape → zurück, T → TV, Escape → zurück.
  await page.goto(`${BASE}/#/overview`);
  await sleep(500);
  for (const [key, expected] of [
    ['f', '#/race'],
    ['Escape', '#/overview'],
    ['t', '#/tv'],
    ['Escape', '#/overview'],
  ]) {
    await page.keyboard.press(key);
    await sleep(400);
    const hash = await page.evaluate(() => location.hash);
    if (hash !== expected) fail(`Taste ${key}: erwartet ${expected}, ist ${hash}`);
  }

  // Race- und TV-Cockpit.
  for (const mode of ['race', 'tv']) {
    await page.goto(`${BASE}/#/${mode}`);
    await sleep(2500);
    if (!(await page.locator('#cockpit').isVisible())) fail(`Cockpit ${mode} nicht sichtbar`);
    await page.screenshot({path: join(shots, `cockpit-${mode}.png`)});
  }

  // Ausfall: KICKR aus → Hinweis im Cockpit innerhalb von 15 s.
  await fetch('http://127.0.0.1:3101/mock?kickr=off');
  await page.goto(`${BASE}/#/race`);
  const shown = await page
    .waitForFunction(() => /KICKR/.test(document.querySelector('[data-ck-alert]')?.textContent ?? ''), null, {
      timeout: 15000,
    })
    .then(() => true)
    .catch(() => false);
  if (!shown) fail('KICKR aus: kein Hinweis im Cockpit innerhalb von 15 s');
  await page.screenshot({path: join(shots, 'cockpit-kickr-aus.png')});
  await fetch('http://127.0.0.1:3101/mock?kickr=on');

  // Andere Hardware: 2 Stufen mit eigenen Namen, kein Pulsgurt, keine Power-Taste.
  await page.goto('about:blank'); // Seite schließen, bevor der Simulator wechselt
  await new Promise(r => {
    mock.once('exit', r);
    mock.kill('SIGTERM');
  });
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
  await page.goto(`${BASE}/login`);
  await page.fill('#pin', PIN);
  await page.click('#loginButton');
  await page.waitForURL(`${BASE}/#/overview`);
  await page.goto(`${BASE}/#/cooling`);
  await sleep(2500);
  const stages = await page.locator('[data-stage-buttons] .stage-num').allTextContents();
  if (stages.join('|') !== 'Leise|Sturm') fail(`Stufentasten: ${stages.join('|')}`);
  const head = await page.locator('#cParamsHead th').allTextContents();
  if (head.join('|') !== 'Eingang|Sturm ab|Hysterese') fail(`Schwellen-Tabelle: ${head.join('|')}`);
  const rows = await page.locator('#cParamsBody tr').count();
  if (rows !== 2) fail(`Schwellen-Zeilen ohne Pulsgurt: ${rows} statt 2 (Watt, Raum)`);
  if (await page.locator('[data-power-section]').isVisible())
    fail('Power-Taste sichtbar, obwohl keine eingerichtet');
  await page.screenshot({path: join(shots, 'cooling-2-stufen.png')});
  await page.goto(`${BASE}/#/overview`);
  await sleep(1500);
  const devices = await page.locator('[data-devices] .device-name').allTextContents();
  if (devices.some(d => d.includes('COROS'))) fail(`Pulsgurt in der Geräteliste: ${devices.join(', ')}`);
  if (!devices.some(d => d.includes('KICKR CORE 2'))) fail(`Trainername fehlt: ${devices.join(', ')}`);
  const issues = await page.locator('[data-issues]').allTextContents();
  if (issues.some(t => /Pulssignal/.test(t)))
    fail('Hinweis „Kein gültiges Pulssignal“ trotz fehlendem Pulsgurt');
} catch (e) {
  fail(`Abbruch: ${e.message}`);
} finally {
  await browser.close();
  mock.kill('SIGTERM');
}

if (problems.length) {
  console.error(`✖ Browser-Smoke-Test: ${problems.length} Problem(e)\n  – ${problems.join('\n  – ')}`);
  process.exit(1);
}
console.log(
  '✔ Browser-Smoke-Test: Anmeldung, alle Ansichten, Aufzeichnung, Cockpit, KICKR-Ausfall – ohne Fehler',
);
