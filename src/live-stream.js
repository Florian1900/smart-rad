// @ts-check
// 4.0: schlanker Live-Strom für die Oberfläche. Statt bei jeder Messwertänderung das ganze Bild (~8 KB) zu
// senden, geht 1×/s ein kompaktes „live“ (Messwerte, Lüfterstand) und das volle „state“ nur, wenn sich
// etwas Bleibendes ändert (Verbindungen, Modus, Einstellungen, Probleme) – oder spätestens alle 15 s.
// Wichtig für schwache Fire-TV-Sticks, die sonst bis zu 5× pro Sekunde 8 KB JSON verarbeiten.

/** Mindestabstand zwischen zwei „live“-Ereignissen je Browser. */
export const LIVE_MS = 1000;
/** Toleranz für den Takt der Live-Schleife (ms). */
export const LIVE_SLACK_MS = 100;
/** Volles Bild spätestens nach dieser Zeit, auch ohne Änderung (Uhren, Laufzeiten, Klimawerte). */
export const STATE_MS = 15_000;
/** Mindestabstand zwischen zwei „state“-Ereignissen, wenn sich etwas ändert. */
export const STATE_MIN_MS = 2000;

/** Lüfterfelder, die sich während der Fahrt laufend ändern. */
const CONTROL_LIVE = [
  'mode',
  'autoArmed',
  'phase',
  'reason',
  'dataStatus',
  'requestedLevel',
  'recordLevel',
  'sentLevel',
  'simLevel',
  'shadowLevel',
  'lastCommand',
  'lastCommandTime',
  'lastCommandOk',
  'algorithm',
  'demand',
];
const SMART_LIVE = [
  'level',
  'demand',
  'load',
  'room',
  'heat',
  'drift',
  'learned',
  'feel',
  'outlook',
  'askFan',
  'warmFloor',
  'phase',
  'reason',
  'next',
  'warmupLeftSeconds',
  'boostLeftSeconds',
  'recommendation',
  'comfort',
  'fanPower',
  'autoStarted',
  // Power-Automatik: der Lüfter kann sich während der Fahrt selbst ein- und ausschalten.
  'fanPowerSource',
  'fanPowerAt',
  'powerBusy',
  'autoSuppressed',
];

/**
 * Messwerte, die sich während der Fahrt laufend ändern. Die übrigen (Rohwerte, Funkstärke, Eigenwärme)
 * kommen mit dem vollen Bild – höchstens 15 s alt, für Einstellungen und Diagnose genau genug.
 */
const MEASUREMENTS_LIVE = [
  'power',
  'cadence',
  'speed',
  'heartRate',
  'temperature',
  'humidity',
  'avg3',
  'avg15',
  'avg30',
  'rulePower',
];

/** @param {Record<string, any>} obj @param {string[]} keys */
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => k in obj).map(k => [k, obj[k]]));

/**
 * Kompakter Live-Teil eines Telemetriebilds. Messwerte nur mit Wert, Status und Alter; die Oberfläche
 * ergänzt Einheit und Quelle aus dem letzten vollen Bild.
 * @param {any} snap Ergebnis von store.snapshot() mit control
 */
export function liveOf(snap) {
  /** @type {Record<string, {value: any, status: string, ageSeconds: number | null}>} */
  const measurements = {};
  for (const k of MEASUREMENTS_LIVE) {
    const m = snap.measurements?.[k];
    if (!m) continue;
    const age = typeof m.ageSeconds === 'number' ? Math.round(m.ageSeconds * 10) / 10 : null;
    measurements[k] = {value: m.value ?? null, status: m.status, ageSeconds: age};
  }
  const c = snap.control;
  return {
    timestamp: snap.timestamp,
    measurements,
    control: c ? {...pick(c, CONTROL_LIVE), smart: c.smart ? pick(c.smart, SMART_LIVE) : null} : null,
    // 4.2: FTP-Test (Phase, Restzeit), 4.3: Heizung – klein, daher jede Sekunde vollständig.
    training: snap.training ?? null,
  };
}

/**
 * Nur Wahrheitswerte und Texte – Zahlen (Alter, Laufzeiten, Funkstärke) lösen kein neues Bild aus. Auch
 * Zahlen in Texten nicht: Zeitstempel („…T16:17:20.002Z“) und Sätze wie „Puls 146 bpm“ ändern sich jede
 * Sekunde; ohne Maske ginge sonst alle 2 s das volle Bild (~8 KB) raus.
 * @param {unknown} v
 * @returns {unknown}
 */
export function discrete(v) {
  if (Array.isArray(v)) return v.map(discrete);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => typeof x !== 'number')
        .map(([k, x]) => [k, discrete(x)]),
    );
  if (typeof v === 'string') return v.replace(/\d+(?:[.,]\d+)?/g, '#');
  return v;
}

/**
 * Fingerabdruck der bleibenden Teile: ändert er sich, braucht die Oberfläche ein volles Bild.
 * @param {any} snap
 */
export function fingerprint(snap) {
  const c = snap.control;
  return JSON.stringify({
    links: discrete(snap.links),
    devices: discrete(snap.devices),
    hardware: snap.hardware,
    nearby: discrete(snap.nearby),
    readiness: discrete(snap.readiness),
    diagnosis: discrete(snap.diagnosis),
    climate: discrete(snap.climate),
    control: c
      ? {
          .../** @type {object} */ (
            discrete(
              pick(c, ['mode', 'algorithm', 'autoArmed', 'canArm', 'levels', 'signals', 'powerButton']),
            )
          ),
          settings: c.settings,
          commandsEnabled: c.commandsEnabled,
          smart: c.smart
            ? pick(c.smart, [
                'available',
                'released',
                'autoArm',
                'profile',
                'personalBias',
                'warmupScale',
                'canUndo',
                'autoPower',
                'levelStarts',
                'learn',
              ])
            : null,
        }
      : null,
  });
}

/**
 * Nur die Felder, die sich seit dem letzten Senden geändert haben (merkt sich den gesendeten Stand).
 * Verschwundene Felder werden als null gemeldet – sonst behielte die Oberfläche den alten Wert.
 * @param {Record<string, any>} obj
 * @param {Map<string, string>} sent
 */
function changedOnly(obj, sent) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const j = JSON.stringify(v);
    if (sent.get(k) !== j) {
      out[k] = v;
      sent.set(k, j);
    }
  }
  for (const k of [...sent.keys()])
    if (!(k in obj)) {
      out[k] = null;
      sent.delete(k);
    }
  return out;
}

/**
 * Entscheidet je Browser, was gesendet wird. Lüfterfelder im „live“ nur, wenn sie sich seit dem letzten
 * Ereignis geändert haben – die Oberfläche führt sie fort (js/stream.js mergeLive). Der Streamer rechnet
 * mit dem Stand der Oberfläche: Hat sie keine Lüftersteuerung (bzw. kein smart) im letzten vollen Bild,
 * kann sie Teile nicht einsetzen – dann wird nichts gesendet und nichts als gesendet gemerkt; das nächste
 * „state“ bringt alles (der Fingerabdruck ändert sich, wenn control/smart auftaucht). Verschwindet
 * control oder smart, geht null raus. Nach jedem „state“ beginnt der Vergleich neu, ein Neuverbinden
 * bekommt einen neuen Streamer und zuerst ein volles Bild.
 * @returns {{next(snap: any, now: number): Array<['live' | 'state', any]>}}
 */
export function createStreamer() {
  let lastLive = -Infinity,
    lastState = -Infinity;
  /** @type {string | null} */
  let lastPrint = null;
  /** @type {Map<string, string>} */
  const sentControl = new Map(),
    sentSmart = new Map();
  /** Was die Oberfläche gerade hat: Lüftersteuerung bzw. smart im fortgeschriebenen Bild. */
  let hasControl = false,
    hasSmart = false;
  /** Die Oberfläche weicht vom letzten vollen Bild ab (control/smart als null gemeldet): bald neues. */
  let diverged = false;
  return {
    next(snap, now) {
      /** @type {Array<['live' | 'state', any]>} */
      const out = [];
      const print = fingerprint(snap);
      const changed = print !== lastPrint;
      if (
        lastPrint === null ||
        now - lastState >= STATE_MS ||
        ((changed || diverged) && now - lastState >= STATE_MIN_MS)
      ) {
        out.push(['state', snap]);
        lastState = lastLive = now;
        lastPrint = print;
        diverged = false;
        sentControl.clear();
        sentSmart.clear();
        const c = snap.control;
        hasControl = Boolean(c);
        hasSmart = Boolean(c?.smart);
        if (c) {
          changedOnly(pick(c, CONTROL_LIVE), sentControl);
          if (c.smart) changedOnly(pick(c.smart, SMART_LIVE), sentSmart);
        }
        return out;
      }
      // Kleine Toleranz: die 1-Hz-Schleife schwankt (SQLite, Regel), sonst fällt ab und zu ein „live“ aus.
      if (now - lastLive >= LIVE_MS - LIVE_SLACK_MS) {
        /** @type {Record<string, any>} */
        const live = liveOf(snap);
        if (!hasControl) delete live.control;
        else if (!live.control) {
          // Lüftersteuerung weg: melden, danach wartet die Oberfläche aufs nächste volle Bild.
          live.control = null;
          hasControl = hasSmart = false;
          diverged = true;
          sentControl.clear();
          sentSmart.clear();
        } else {
          const {smart, ...rest} = live.control;
          /** @type {Record<string, any>} */
          const control = changedOnly(rest, sentControl);
          if (hasSmart && !smart) {
            control.smart = null;
            hasSmart = false;
            diverged = true;
            sentSmart.clear();
          } else if (hasSmart) {
            const s = changedOnly(smart, sentSmart);
            if (Object.keys(s).length) control.smart = s;
          }
          if (Object.keys(control).length) live.control = control;
          else delete live.control;
        }
        out.push(['live', live]);
        lastLive = now;
      }
      return out;
    },
  };
}
