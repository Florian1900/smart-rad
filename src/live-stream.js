// @ts-check
// 4.0: schlanker Live-Strom für die Oberfläche. Statt bei jeder Messwertänderung das ganze Bild (~8 KB) zu
// senden, geht 1×/s ein kompaktes „live“ (Messwerte, Lüfterstand) und das volle „state“ nur, wenn sich
// etwas Bleibendes ändert (Verbindungen, Modus, Einstellungen, Probleme) – oder spätestens alle 15 s.
// Wichtig für schwache Fire-TV-Sticks, die sonst bis zu 5× pro Sekunde 8 KB JSON verarbeiten.

/** Mindestabstand zwischen zwei „live“-Ereignissen je Browser. */
export const LIVE_MS = 1000;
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
  'phase',
  'reason',
  'next',
  'warmupLeftSeconds',
  'boostLeftSeconds',
  'recommendation',
  'comfort',
  'fanPower',
  'autoStarted',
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
  for (const [k, m] of Object.entries(snap.measurements ?? {}))
    measurements[k] = {value: m?.value ?? null, status: m?.status, ageSeconds: m?.ageSeconds ?? null};
  const c = snap.control;
  return {
    timestamp: snap.timestamp,
    measurements,
    control: c ? {...pick(c, CONTROL_LIVE), smart: c.smart ? pick(c.smart, SMART_LIVE) : null} : null,
  };
}

/**
 * Nur Wahrheitswerte und Texte – Zahlen (Alter, Laufzeiten, Funkstärke) lösen kein neues Bild aus.
 * @param {unknown} v
 * @returns {unknown}
 */
function discrete(v) {
  if (Array.isArray(v)) return v.map(discrete);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => typeof x !== 'number')
        .map(([k, x]) => [k, discrete(x)]),
    );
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
              ])
            : null,
        }
      : null,
  });
}

/**
 * Entscheidet je Browser, was gesendet wird.
 * @returns {{next(snap: any, now: number): Array<['live' | 'state', any]>}}
 */
export function createStreamer() {
  let lastLive = -Infinity,
    lastState = -Infinity;
  /** @type {string | null} */
  let lastPrint = null;
  return {
    next(snap, now) {
      /** @type {Array<['live' | 'state', any]>} */
      const out = [];
      const print = fingerprint(snap);
      const changed = print !== lastPrint;
      if (lastPrint === null || now - lastState >= STATE_MS || (changed && now - lastState >= STATE_MIN_MS)) {
        out.push(['state', snap]);
        lastState = lastLive = now;
        lastPrint = print;
        return out;
      }
      if (now - lastLive >= LIVE_MS) {
        out.push(['live', liveOf(snap)]);
        lastLive = now;
      }
      return out;
    },
  };
}
