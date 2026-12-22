// @ts-check
// 4.0: reine Anzeige-Funktionen für Fahren, Vollbild und das Kühlung-Blatt. Ohne DOM, damit der Node-Test sie
// prüfen kann (tests/ui-model.test.js). Die Ansichten unter js/views/ zeichnen nur, was hier berechnet wird.
import {
  FIELDS,
  PRESETS,
  ZONES,
  HR_ZONES,
  STATUS_TEXT,
  zoneOf,
  hrZoneOf,
  liveValue,
  isLive,
  num,
  duration,
  dayLabel,
  minutesLabel,
  hardwareOf,
  shortLevel,
  fanStage,
  smartPanelView,
  fanStateText,
} from './core.js';

/** Nach dem letzten Tritt bleibt „Unterwegs“ so lange stehen (kurze Pausen kippen die Ansicht nicht). */
export const MOVE_HOLD_MS = 60_000;

/**
 * Wird gerade getreten? Leistung oder Kadenz über 0.
 * @param {any} m Messwerte (effectiveMeasurements)
 */
export function moving(m) {
  return (liveValue(m?.power) ?? 0) > 0 || (liveValue(m?.cadence) ?? 0) > 0;
}

/**
 * „Unterwegs“ statt „Bereit“: Aufzeichnung läuft, Automatik oder Simulation läuft, oder vor Kurzem getreten.
 * @param {{active: any, control: any, lastMoveAt: number | null, now: number}} s
 */
export function isRiding({active, control, lastMoveAt, now}) {
  if (active) return true;
  if (control?.mode && control.mode !== 'Manuell') return true;
  return typeof lastMoveAt === 'number' && now - lastMoveAt < MOVE_HOLD_MS;
}

/**
 * Großer Messwert mit Status.
 * @param {any} m Messwerte
 * @param {string} key
 * @param {number} [decimals]
 */
export function valueView(m, key, decimals = 0) {
  const v = liveValue(m?.[key]);
  return {
    text: v === null ? '—' : num(v, decimals),
    ok: v !== null,
    note: isLive(m?.[key]) ? '' : (STATUS_TEXT[m?.[key]?.status] ?? ''),
  };
}

/**
 * Leistung mit Zone, FTP-Anteil und Position auf dem Zonenlineal (0…1, Lineal reicht bis 160 % FTP).
 * @param {any} m
 * @param {number | null} ftp
 */
export function powerView(m, ftp) {
  const base = valueView(m, 'power');
  const p = liveValue(m?.power);
  const z = zoneOf(p, ftp);
  const f = ftp && ftp > 0 ? ftp : null;
  return {
    ...base,
    zone: z,
    zoneText: z ? `Z${z} ${ZONES[z - 1].name}` : '',
    pct: p !== null && f ? `${num((p / f) * 100)} % FTP` : '',
    ruler: z && f && p !== null ? Math.max(0, Math.min(1, p / f / 1.6)) : null,
  };
}

/**
 * Puls mit Zone. Ohne Pulsgurt ein kurzer Hinweis; ohne HFmax keine Zone (Hinweis steht im Athletenprofil).
 * @param {any} m
 * @param {number | null} hrMax
 * @param {boolean} [present] Pulsgurt eingerichtet
 */
export function hrView(m, hrMax, present = true) {
  const base = valueView(m, 'heartRate');
  const h = liveValue(m?.heartRate);
  const z = hrZoneOf(h, hrMax);
  return {
    ...base,
    zone: z,
    zoneText: !present ? 'kein Pulsgurt' : z ? `Z${z} ${HR_ZONES[z - 1].name}` : '',
    pct: h !== null && hrMax ? `${num((h / hrMax) * 100)} % HFmax` : '',
    ruler: z && hrMax && h !== null ? Math.max(0, Math.min(1, (h / hrMax - 0.5) / 0.5)) : null,
  };
}

/**
 * Aufzeichnung: Zeit, aktuelle Runde und der Vergleich mit der vorigen Runde.
 * @param {{active: any, analysis: any, now: number}} s
 */
export function sessionView({active, analysis, now}) {
  if (!active) return {recording: false, time: '', lap: 0, lapTime: '', lapPower: '—', compare: ''};
  const laps = analysis?.laps ?? active.laps ?? [];
  const cur = laps.at(-1) ?? null,
    prev = laps.at(-2) ?? null;
  let compare = '';
  if (cur && prev && Number.isFinite(cur.metrics?.avgPower) && Number.isFinite(prev.metrics?.avgPower)) {
    const d = Math.round(cur.metrics.avgPower - prev.metrics.avgPower);
    compare = `${d > 0 ? '+' : d < 0 ? '−' : '±'}${Math.abs(d)} W zu Runde ${prev.number}`;
  }
  return {
    recording: true,
    time: duration(now - active.started_at, {hours: true}),
    lap: cur?.number ?? 1,
    lapTime: duration(now - (cur?.started_at ?? active.started_at)),
    lapPower: num(cur?.metrics?.avgPower ?? NaN),
    compare,
  };
}

/**
 * Geräte-Ampel als eine Zeile: Trainer, Puls, Raum, Lüfter (nur eingerichtete Geräte).
 * @param {any} snap
 * @param {boolean} stale Strom veraltet
 * @param {any} m Messwerte
 * @returns {{key: string, label: string, tone: 'ok' | 'warn' | 'crit', state: string}[]}
 */
export function deviceChips(snap, stale, m) {
  const hw = hardwareOf(snap);
  const d = snap?.devices ?? {},
    k = d.kickr ?? {},
    l = snap?.links ?? {};
  const dead = !snap || stale;
  /** @type {{key: string, label: string, tone: 'ok' | 'warn' | 'crit', state: string}[]} */
  const out = [];
  if (hw.trainer.present)
    out.push({
      key: 'trainer',
      label: hw.trainer.name,
      ...(dead
        ? {tone: 'crit', state: 'keine Daten'}
        : k.fresh
          ? {tone: 'ok', state: k.source === 'ble' ? 'Bluetooth' : 'verbunden'}
          : k.connected
            ? {tone: 'warn', state: 'schläft'}
            : {tone: 'warn', state: 'nicht verbunden'}),
    });
  if (hw.heartRate.present)
    out.push({
      key: 'hr',
      label: 'Puls',
      ...(dead
        ? {tone: 'crit', state: 'keine Daten'}
        : isLive(m?.heartRate)
          ? {tone: 'ok', state: 'Signal'}
          : {tone: 'warn', state: 'kein Signal'}),
    });
  if (hw.room.present)
    out.push({
      key: 'room',
      label: 'Raum',
      ...(dead
        ? {tone: 'crit', state: 'keine Daten'}
        : isLive(m?.temperature)
          ? {tone: 'ok', state: 'misst'}
          : {tone: 'warn', state: 'kein Wert'}),
    });
  if (hw.fan.present)
    out.push({
      key: 'fan',
      label: 'Lüfter',
      ...(dead
        ? {tone: 'crit', state: 'keine Daten'}
        : l.fan?.connected
          ? {tone: 'ok', state: 'steuerbar'}
          : {tone: 'warn', state: 'Funkstation fehlt'}),
    });
  return out;
}

/**
 * Ein Satz zur Kühlung für „Bereit“.
 * @param {any} snap
 * @returns {{tone: 'ok' | 'info' | 'warn' | 'idle', text: string} | null}
 */
export function fanLine(snap) {
  const c = snap?.control;
  if (!c || !hardwareOf(snap).fan.present) return null;
  if (!snap.links?.fan?.connected) return {tone: 'warn', text: 'Funkstation offline'};
  const name = c.algorithm === 'smart' && c.smart?.available ? 'Smart Auto' : 'Automatik';
  if (c.mode === 'Automatik') {
    const level = c.algorithm === 'smart' ? c.smart?.level : c.sentLevel;
    return {tone: 'ok', text: `${name} regelt${level ? ` · ${level}` : ''}`};
  }
  if (c.mode === 'Simulation') return {tone: 'info', text: 'Simulation (sendet nichts)'};
  if (c.smart?.autoArm) return {tone: 'ok', text: `${name} startet beim Losfahren`};
  return {tone: 'idle', text: 'Automatik aus'};
}

/**
 * Letzte Einheit als kleine Zeile.
 * @param {any[]} items neueste zuerst
 * @param {number} [now]
 */
export function lastRide(items, now = Date.now()) {
  const w = (items ?? []).find(x => x.ended_at);
  if (!w) return null;
  const parts = [dayLabel(w.started_at, now), minutesLabel((w.ended_at - w.started_at) / 1000)];
  if (Number.isFinite(w.stats?.avgPower)) parts.push(`Ø ${num(w.stats.avgPower)} W`);
  return {id: w.id, title: w.title, text: parts.join(' · ')};
}

/**
 * Inhalt des Kühlung-Blatts: Stufen, Power, Automatik, Algorithmus, Selbststart.
 * @param {any} snap
 */
export function coolSheetView(snap) {
  const c = snap?.control;
  if (!c) return null;
  const levels = Array.isArray(c.levels) ? c.levels : [];
  const sent = fanStage(c.lastCommand, levels);
  const fanOnline = Boolean(snap.links?.fan?.connected);
  const running = c.mode !== 'Manuell';
  const smart = smartPanelView(c);
  const smartOk = Boolean(c.smart?.available);
  const power = c.smart?.fanPower;
  const known = power === 'an' || power === 'aus';
  const autoPower = Boolean(c.powerButton) && c.smart?.autoPower !== false;
  // 4.5: Eine Stufentaste schaltet den Lüfter ein – dann gibt es „Aus“ statt Power, und der Zustand ist egal.
  const levelStarts = Boolean(c.smart?.levelStarts);
  // Start mit ausgeschaltetem Lüfter: Smart Auto wärmt ohne Wind auf, oder die Automatik schaltet selbst ein.
  const offOk = (c.algorithm === 'smart' && smartOk) || autoPower;
  const canStart = !running && Boolean(c.canArm?.ok);
  /** @type {{action: string, label: string, primary: boolean}[]} */
  const starts = !canStart
    ? []
    : autoPower && (levelStarts || (known && (power === 'an' || offOk)))
      ? // Zustand bekannt und Smart Auto schaltet selbst: ein Knopf genügt.
        [
          {
            action: levelStarts ? 'auto_start_any' : power === 'an' ? 'auto_start_on' : 'auto_start_off',
            label: 'Automatik starten',
            primary: true,
          },
        ]
      : [
          {action: 'auto_start_on', label: 'Starten – Lüfter ist an', primary: true},
          ...(offOk ? [{action: 'auto_start_off', label: 'Starten – Lüfter ist aus', primary: false}] : []),
        ];
  return {
    online: fanOnline,
    mode: c.mode,
    running,
    status: running
      ? c.mode === 'Simulation'
        ? 'Simulation (sendet nichts)'
        : `${c.algorithm === 'smart' && smartOk ? 'Smart Auto' : 'Automatik'} regelt${c.phase ? ` · ${c.phase}` : ''}`
      : 'Manuell',
    levels: levels.map((label, i) => ({
      action: `manual_${i + 1}`,
      short: shortLevel(label),
      label,
      sent: sent === i + 1 && !(levelStarts && power === 'aus'),
    })),
    lastCommand: c.lastCommand ?? null,
    power: c.powerButton
      ? {
          state: power ?? 'unbekannt',
          text: fanStateText(c.smart),
          known,
          busy: Boolean(c.smart?.powerBusy),
        }
      : null,
    autoPower: c.powerButton && c.smart ? autoPower : null,
    levelStarts: c.powerButton && c.smart ? levelStarts : null,
    // Stufe von Hand hält Smart Auto nicht an, „Klassisch“ schon (Server: control.js chooseLevel).
    handStops: !(c.mode === 'Automatik' && c.algorithm === 'smart' && c.smart?.autoPower !== false),
    starts,
    suppressed: Boolean(c.smart?.autoSuppressed),
    recommendation: smart?.recommendation ?? null,
    canStart,
    startBlocked: !running && !c.canArm?.ok ? (c.canArm?.reason ?? 'Nicht bereit') : null,
    canStartOff: canStart && offOk,
    algorithm: smartOk
      ? {
          smart: c.algorithm === 'smart',
          canChoose: Boolean(smart?.canChoose),
          released: Boolean(c.smart?.released),
        }
      : null,
    autoArm: c.smart ? Boolean(c.smart.autoArm) : null,
    demand: smart?.demand ?? null,
    bar: smart?.bar ?? null,
    reason: (c.algorithm === 'smart' ? c.smart?.reason : c.reason) ?? '',
    hint: smart?.hint ?? '',
    boostLeft: c.smart?.boostLeftSeconds ?? 0,
  };
}

/** Zusatzfelder unter den großen Werten (Fahren und Vollbild), unter Einstellungen → Anzeige wählbar. */
export const RIDE_FIELDS = ['avg3', 'avgPower', 'recordKj', 'normalizedPower'];
export const RIDE_FIELD_COUNT = 4;

/**
 * 4.5: Runden sind auf „Fahren“ und im Vollbild aus, bis sie unter Einstellungen → Anzeige eingeschaltet werden
 * (je Browser). Der FTP-Test setzt seine Runden unabhängig davon.
 */
export const LAPS_PREF = 'srad.laps';
/** @param {{get: (key: string, fallback?: any) => any}} p prefs */
export const lapsOn = p => p.get(LAPS_PREF, false) === true;
/** Zusatzfeld, das nur mit Runden etwas sagt. @param {string} key */
export const isLapField = key => key.startsWith('lap');

/**
 * Gespeicherte Auswahl prüfen und auffüllen (unbekannte Felder fallen weg, keine doppelten).
 * @param {unknown} saved
 * @param {{laps?: boolean}} [o] laps: false = Rundenfelder auslassen (die gespeicherte Auswahl bleibt)
 * @returns {string[]}
 */
export function rideFields(saved, {laps = true} = {}) {
  const out = [];
  for (const k of Array.isArray(saved) ? saved : [])
    if (
      typeof k === 'string' &&
      Object.hasOwn(FIELDS, k) &&
      (laps || !isLapField(k)) &&
      !out.includes(k) &&
      out.length < RIDE_FIELD_COUNT
    )
      out.push(k);
  for (const k of RIDE_FIELDS) if (out.length < RIDE_FIELD_COUNT && !out.includes(k)) out.push(k);
  return out;
}

/** Stehen auf „Fahren“ schon groß – als Zusatzfeld nur doppelt. */
export const RIDE_BIG = ['power', 'heartRate', 'cadence', 'speed'];

/**
 * Zusatzfelder einer Voreinstellung (core.js PRESETS): die ersten vier, ohne die großen Werte.
 * @param {string} key race, endurance, intervals, recovery
 * @param {{laps?: boolean}} [o]
 */
export function presetRideFields(key, o) {
  const p = Object.hasOwn(PRESETS, key) ? PRESETS[/** @type {keyof typeof PRESETS} */ (key)] : null;
  return rideFields(p ? p.fields.filter(k => !RIDE_BIG.includes(k)) : null, o);
}

/**
 * Welche Voreinstellung entspricht den Feldern? '' = eigene Auswahl.
 * @param {string[]} keys
 * @param {{laps?: boolean}} [o]
 */
export const ridePreset = (keys, o) =>
  Object.keys(PRESETS).find(k => presetRideFields(k, o).join() === keys.join()) ?? '';

/**
 * Alte Auswahl einmalig übernehmen, solange 'srad.fields4' fehlt: 3.x 'srad.fields' (sechs Felder),
 * 1.2 'srad_widgets'. Große Werte fallen weg, aufgefüllt wie rideFields. „Standard“ speichert null –
 * das zählt als gewählt, danach wird nichts mehr übernommen.
 * @param {{get: (key: string, fallback?: any) => any, set: (key: string, value: any) => void}} p prefs
 * @returns {string[] | null} übernommene Felder
 */
export function migrateRideFields(p) {
  const missing = {};
  if (p.get('srad.fields4', missing) !== missing) return null;
  const old = [p.get('srad.fields', null), p.get('srad_widgets', null)].find(Array.isArray);
  if (!old) return null;
  const keys = rideFields(old.filter(k => !RIDE_BIG.includes(k)));
  p.set('srad.fields4', keys);
  return keys;
}

/** Senden sofort über die Funkstation (Stufen, Power, Boost) – ohne Verbindung gesperrt. */
const RADIO_ACTIONS = new Set(['boost_start', 'toggle_power', 'fan_off', 'fan_power_on', 'fan_power_off']);

/**
 * Geht die Lüfter-Aktion gerade nicht, weil die Funkstation getrennt ist?
 * @param {string | undefined} action
 * @param {any} snap
 */
export function radioBlocked(action, snap) {
  const a = String(action ?? '');
  return (RADIO_ACTIONS.has(a) || /^manual_\d+$/.test(a)) && !snap?.links?.fan?.connected;
}
/** Hinweis an gesperrten Knöpfen. */
export const RADIO_OFF = 'Funkstation nicht erreichbar';

/**
 * Rückfrage vor einer Lüfter-Aktion (für alle Ansichten gleich). null = ohne Rückfrage senden.
 * @param {string} action
 * @param {any} c control aus dem Snapshot
 * @returns {{confirm: string, dialog: {title: string, body: any[], confirmLabel: string, tone?: string} | null}}
 */
export function fanAsk(action, c) {
  switch (action) {
    case 'fan_power_on':
    case 'fan_power_off':
      // Klick auf eine Empfehlung: Zustand ist bekannt, der Klick selbst ist die Bestätigung.
      return {confirm: 'POWER_TOGGLE', dialog: null};
    case 'toggle_power':
      return {
        confirm: 'POWER_TOGGLE',
        dialog: {
          title: 'Power-Taste senden?',
          tone: 'warn',
          confirmLabel: 'Power senden',
          body: [
            c?.smart?.fanPower === 'an'
              ? 'Der Lüfter ist laut SMART RAD an – Power schaltet ihn aus.'
              : c?.smart?.fanPower === 'aus'
                ? 'Der Lüfter ist laut SMART RAD aus – Power schaltet ihn ein.'
                : 'Ein- oder Ausschalten: der Lüfter meldet seinen Zustand nicht zurück.',
            'SMART RAD merkt sich danach den neuen Zustand. Stimmt er nicht, im Kühlung-Blatt „Lüfter ist an/aus“ wählen.',
          ],
        },
      };
    case 'fan_state_on':
    case 'fan_state_off':
      // Nur eine Angabe für SMART RAD – es wird nichts gesendet.
      return {confirm: '', dialog: null};
    case 'boost_start':
      // Lüfter an, oder bekannt aus und Smart Auto schaltet selbst ein: ohne Rückfrage.
      return c?.smart?.fanPower === 'an' ||
        c?.smart?.levelStarts ||
        (c?.smart?.fanPower === 'aus' && c?.powerButton && c?.smart?.autoPower !== false)
        ? {confirm: '', dialog: null}
        : {
            confirm: 'BOOST',
            dialog: {
              title: 'Boost senden?',
              tone: 'warn',
              confirmLabel: 'Boost',
              body: ['Der Lüfter ist laut SMART RAD nicht sicher an. Boost sendet die höchste Stufe.'],
            },
          };
    case 'algorithm_smart':
      return c?.smart?.released
        ? {confirm: '', dialog: null}
        : {
            confirm: 'SMART_AUTO',
            dialog: {
              title: 'Smart Auto freigeben?',
              confirmLabel: 'Smart Auto freigeben',
              body: [
                'Smart Auto hat im Schatten mitgerechnet. Ab jetzt regelt es den Lüfter, „Klassisch“ rechnet im Schatten mit.',
                'Zurück geht es jederzeit mit „Klassisch“.',
              ],
            },
          };
    case 'auto_start_on':
      return {confirm: 'FAN_ON', dialog: null};
    case 'auto_start_off':
      return {confirm: 'FAN_OFF', dialog: null};
    case 'auto_start_any':
      return {confirm: 'FAN_ANY', dialog: null};
    default:
      return {confirm: '', dialog: null};
  }
}

/** Server-Aktion zu einer Oberflächen-Aktion (zwei Startknöpfe, eine Server-Aktion). @param {string} a */
export const serverAction = a => (/^auto_start_(on|off|any)$/.test(a) ? 'auto_start' : a);
