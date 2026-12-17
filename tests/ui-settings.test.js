// 4.0: reine Logik der Einstellungsseiten (src/public/js/settings-model.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  athleteErrors,
  powerZoneRows,
  hrZoneRows,
  exportFileName,
  parseImport,
  importResult,
  eventRows,
  placeField,
  problemList,
  blockFeedback,
  SHORTCUTS,
} from '../src/public/js/settings-model.js';
import {zoneRanges, hrZoneRanges} from '../src/public/js/core.js';

test('Athletenprofil: Grenzen wie auf dem Server, HFmax darf leer sein', () => {
  assert.deepEqual(athleteErrors({ftp: 250, weightKg: 72.5, hrMax: null}), {});
  assert.deepEqual(athleteErrors({ftp: 250, weightKg: 72.5, hrMax: 185}), {});
  const bad = athleteErrors({ftp: 69, weightKg: 251, hrMax: 119});
  assert.deepEqual(Object.keys(bad), ['ftp', 'weightKg', 'hrMax']);
  assert.ok(athleteErrors({ftp: 250.5, weightKg: 70, hrMax: null}).ftp, 'FTP nur ganzzahlig');
  assert.ok(athleteErrors({ftp: NaN, weightKg: 70, hrMax: null}).ftp, 'leeres Pflichtfeld');
  assert.ok(athleteErrors({ftp: 250, weightKg: NaN, hrMax: null}).weightKg);
  assert.ok(athleteErrors({ftp: 250, weightKg: 70, hrMax: NaN}).hrMax, 'ungültige Eingabe ist nicht „leer“');
});

test('Zonentabellen: Watt, W/kg und HF-Anteile', () => {
  const rows = powerZoneRows(zoneRanges(250), 70);
  assert.equal(rows.length, 7);
  assert.equal(rows[0].z, 1);
  assert.match(rows[0].cells[1], /^bis \d+$/);
  assert.match(rows[3].cells[1], /^\d+–\d+$/);
  assert.match(rows[6].cells[1], /^ab \d+$/);
  assert.match(rows[6].cells[2], /^ab \d+,\d\d$/, 'W/kg mit Komma');
  const hr = hrZoneRows(hrZoneRanges(190));
  assert.equal(hr.length, 5);
  assert.deepEqual(
    hr.map(r => r.z),
    [1, 2, 3, 5, 6],
  );
  assert.equal(hr[4].cells[2], 'ab 90 %');
});

test('Export: Dateiname aus dem Exportdatum, sonst heute', () => {
  assert.equal(exportFileName('2026-12-17T10:00:00Z'), 'smart-rad-einstellungen-2026-12-17.json');
  assert.equal(
    exportFileName(undefined, Date.parse('2026-01-02T12:00:00Z')),
    'smart-rad-einstellungen-2026-01-02.json',
  );
  assert.equal(
    exportFileName('Quatsch', Date.parse('2026-01-02T12:00:00Z')),
    'smart-rad-einstellungen-2026-01-02.json',
  );
});

test('Import: Größe, JSON und Objekt prüfen; Ergebnis als Satz', () => {
  assert.deepEqual(parseImport('{}', 300_000), {ok: false, error: 'Datei zu groß'});
  assert.deepEqual(parseImport('{kaputt', 10), {ok: false, error: 'Keine gültige JSON-Datei'});
  assert.equal(parseImport('[1,2]', 5).ok, false);
  const ok = parseImport('{"exportedAt":"2026-12-01T08:00:00Z","version":"4.0.0"}', 60);
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.summary, 'Datei vom 2026-12-01 (SMART RAD 4.0.0).');
  assert.deepEqual(importResult({done: ['Regelwerte', 'Athletenprofil'], skipped: []}), {
    text: 'Übernommen: Regelwerte, Athletenprofil',
    tone: 'ok',
  });
  assert.deepEqual(importResult({done: [], skipped: ['Regelwerte'], note: 'Erst die Automatik stoppen'}), {
    text: 'Übernommen: nichts · übersprungen: Regelwerte · Erst die Automatik stoppen',
    tone: 'warn',
  });
});

test('Ereignisse: Zeit mit Sekunden, nur bekannte Töne', () => {
  const at = new Date(2026, 11, 17, 18, 5, 9).getTime();
  assert.deepEqual(
    eventRows([
      {at, text: 'Start', tone: 'ok'},
      {at, text: 'x', tone: 'seltsam'},
    ]),
    [
      {time: '18:05:09', text: 'Start', tone: 'ok'},
      {time: '18:05:09', text: 'x', tone: ''},
    ],
  );
  assert.deepEqual(eventRows(undefined), []);
});

test('Zusatzfelder: setzen und bei Doppelung tauschen', () => {
  const f = ['avg3', 'avgPower', 'recordKj', 'normalizedPower'];
  assert.deepEqual(placeField(f, 0, 'cadence'), ['cadence', 'avgPower', 'recordKj', 'normalizedPower']);
  assert.deepEqual(placeField(f, 0, 'recordKj'), ['recordKj', 'avgPower', 'avg3', 'normalizedPower']);
  assert.deepEqual(placeField(f, 1, 'avgPower'), f);
  assert.notEqual(placeField(f, 1, 'avgPower'), f, 'neue Liste, keine Änderung am Original');
});

test('Probleme: Server-Befund ersetzt die Browser-Meldung zum selben Gerät, schwerste zuerst', () => {
  const issues = [
    {level: 'warn', area: 'hr', text: 'Kein gültiges Pulssignal'},
    {level: 'crit', area: 'sensor', text: 'Sensorstation nicht erreichbar'},
    {level: 'info', area: 'fan', text: 'Funkstation nicht erreichbar'},
  ];
  const diagnosis = [
    {
      id: 'sensor-offline',
      tone: 'crit',
      device: 'sensor',
      title: 'Sensorstation offline',
      detail: 'seit 5 min',
      fixes: ['Strom prüfen'],
    },
    {
      id: 'hr-missing',
      tone: 'info',
      device: 'heartRate',
      title: 'Pulsgurt nicht gefunden',
      detail: '',
      fixes: [],
    },
  ];
  const list = problemList(issues, diagnosis);
  assert.deepEqual(
    list.map(p => p.id),
    ['sensor-offline', 'ui-fan-Funkstation nicht erreichbar', 'hr-missing'],
  );
  assert.deepEqual(list[0].fixes, ['Strom prüfen']);
  // Strom unterbrochen: Server-Befunde sind veraltet, nur die Browser-Sicht zählt.
  const stale = problemList(
    [{level: 'crit', area: 'stream', text: 'Live-Stream unterbrochen'}],
    diagnosis,
    true,
  );
  assert.equal(stale.length, 1);
  assert.equal(stale[0].tone, 'crit');
  assert.ok(stale[0].fixes.length > 0, 'Abhilfe für den Strom');
  assert.deepEqual(problemList([], []), []);
});

test('Tastenkürzel: je Gerät eine Liste', () => {
  for (const k of ['desktop', 'tv', 'touch']) assert.ok(SHORTCUTS[k].length > 0, k);
  assert.ok(SHORTCUTS.tv.some(([key]) => key === 'Zurück'));
});

test('Kühlung: Regler begrenzt, Vorzeichen, Komfort, Verlauf', async () => {
  const {clampBias, biasLabel, comfortAction, smartHistoryRows, BIAS_LIMIT} = await import(
    '../src/public/js/settings-model.js'
  );
  assert.equal(BIAS_LIMIT, 20);
  assert.equal(clampBias(25), 20);
  assert.equal(clampBias(-21), -20);
  assert.equal(clampBias(3.4), 3);
  assert.equal(clampBias(NaN), 0);
  assert.deepEqual([biasLabel(5), biasLabel(0), biasLabel(-7)], ['+5', '0', '−7']);
  assert.equal(comfortAction('zu kalt'), 'comfort_cold');
  assert.equal(comfortAction('zu warm'), 'comfort_warm');
  assert.equal(comfortAction('passt'), null);
  assert.equal(comfortAction(undefined), null);
  const at = new Date(2026, 11, 17, 18, 5).toISOString();
  assert.deepEqual(smartHistoryRows([{at, key: 'personalBias', from: 0, to: -4, reason: 'Vorschlag'}]), [
    {time: '17.12. 18:05', text: 'Vorschlag: Regler 0 → −4'},
  ]);
  assert.equal(
    smartHistoryRows([{at: 'kaputt', key: 'profile', from: 'smart', to: 'sanft', reason: 'Import'}])[0].text,
    'Import: Profil smart → sanft',
  );
});

test('Sperre per aria-disabled: bleibt fokussierbar, schluckt Klicks, run() stellt den alten Zustand her', async () => {
  const {lock, isLocked, run} = await import('../src/public/js/views/settings/kit.js');
  /** kleine Knopf-Attrappe mit Attributen und Klick-Abhörern */
  const fakeButton = () => {
    const attrs = new Map();
    const listeners = [];
    return {
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      addEventListener: (type, fn, capture) => listeners.push({type, fn, capture: Boolean(capture)}),
      click() {
        let stopped = false;
        let prevented = false;
        const e = {
          currentTarget: this,
          preventDefault: () => (prevented = true),
          stopImmediatePropagation: () => (stopped = true),
        };
        const ran = [];
        for (const l of [...listeners].sort((a, b) => Number(b.capture) - Number(a.capture))) {
          if (stopped) break;
          ran.push(l.capture ? 'guard' : 'handler');
          l.fn(e);
        }
        return {ran, prevented};
      },
    };
  };
  const b = fakeButton();
  let clicks = 0;
  b.addEventListener('click', () => clicks++);
  lock(b, true);
  assert.equal(isLocked(b), true);
  assert.equal(b.click().prevented, true);
  assert.equal(clicks, 0, 'gesperrt: Handler läuft nicht');
  lock(b, false);
  b.click();
  assert.equal(clicks, 1);
  // run(): während der Aktion gesperrt, danach wie vorher (ein vorher gesperrter Knopf bleibt gesperrt)
  const other = fakeButton();
  lock(other, true);
  let during = null;
  const errors = [];
  await run([b, other], {set: (m, t) => errors.push([m, t])}, async () => {
    during = [isLocked(b), isLocked(other)];
    throw new Error('Server sagt nein');
  });
  assert.deepEqual(during, [true, true]);
  assert.deepEqual([isLocked(b), isLocked(other)], [false, true]);
  assert.deepEqual(errors, [['Server sagt nein', 'crit']]);
});

test('Kühlung: Rückmeldung am Block – Erfolg als Toast, Fehler zusätzlich in der Zeile am Block', () => {
  assert.deepEqual(blockFeedback('Profil Sanft gewählt', 'ok'), {
    line: '',
    lineTone: '',
    toast: 'Profil Sanft gewählt',
    toastTone: 'ok',
  });
  assert.deepEqual(blockFeedback('Server nicht erreichbar', 'crit'), {
    line: 'Server nicht erreichbar',
    lineTone: 'crit',
    toast: 'Server nicht erreichbar',
    toastTone: 'crit',
  });
  assert.equal(blockFeedback('Achtung', 'warn').lineTone, 'warn');
  assert.equal(blockFeedback('Nur Info').line, '', 'ohne Ton: nur Toast');
});
