// @ts-check
// Verbindungsdiagnose: Was gerade nicht stimmt, die wahrscheinliche Ursache und was man tun kann.
// Grundlage sind nur Werte, die SMART RAD wirklich hat (Verbindungen, WLAN-Signal, Abbrüche, Neustarts,
// Status der Bluetooth-Slots, Geräte in der Nähe). Die Texte stehen so in der Oberfläche.

/** Ab hier gehen im WLAN Pakete verloren (dBm). */
export const WEAK_WIFI_DBM = -80;
/** So viele Abbrüche in 30 min gelten als instabil. */
export const DROPS_UNSTABLE = 3;
/** So viele ESP-Neustarts in 3 h gelten als auffällig. */
export const RESTARTS_UNSTABLE = 2;

/**
 * @typedef {object} Problem
 * @property {string} id stabiler Schlüssel (für die Oberfläche)
 * @property {'crit' | 'warn' | 'info'} tone crit = Funktion fehlt, warn = gestört, info = Hinweis
 * @property {'trainer' | 'heartRate' | 'sensor' | 'fan'} device
 * @property {string} title
 * @property {string} detail Ursache in einem Satz
 * @property {string[]} fixes Was man tun kann, wichtigstes zuerst
 */

/**
 * „abgelehnt:3“ → {code: 'abgelehnt', fails: 3}. Unbekanntes → null.
 * @param {unknown} text
 */
export function parseBleStatus(text) {
  if (typeof text !== 'string') return null;
  const m = /^(verbunden|verbinde|sucht|nicht_gefunden|abgelehnt)(?::(\d+))?$/.exec(text.trim());
  return m ? {code: m[1], fails: m[2] ? Number(m[2]) : 0} : null;
}

const WIFI_FIXES = [
  'ESP32 näher an den WLAN-Router oder einen Repeater stellen – frei, nicht hinter Metall oder am Boden',
  'Einen WLAN-Repeater oder Mesh-Knoten in die Hütte stellen',
  'Am Router den 2,4-GHz-Kanal fest auf 1, 6 oder 11 stellen (weniger Störungen durch Nachbarnetze)',
];
const API_FIX =
  'Andere Programme trennen, die zusätzlich mit dem ESP verbunden sind (Home Assistant, Live-Logs im ESPHome-Dashboard) – sie kosten Speicher und Funkzeit';
const TRAINER_FIXES = [
  'In Zwift den Trainer per WLAN verbinden („Direct Connect“), nicht per Bluetooth – dann bleibt Bluetooth für SMART RAD frei',
  'Bietet Zwift kein WLAN an: Prüfen, ob schon etwas anderes per WLAN mit dem Trainer verbunden ist (z. B. die Wahoo-Integration in Home Assistant). Der Trainer nimmt meist nur eine WLAN-Verbindung an',
  'Trainer 10 s stromlos machen, warten bis SMART RAD ihn verbunden meldet, dann erst Zwift starten',
];
const HR_FIXES = [
  'Gurt anlegen und die Elektroden anfeuchten – er funkt erst mit Hautkontakt',
  'Ist der Gurt schon mit Uhr, Handy oder Zwift per Bluetooth verbunden, funkt er für weitere Geräte nicht: dort trennen oder per ANT+ koppeln',
];

/**
 * @param {import('./store.js').TelemetryStore} store
 * @param {number} [now] Wanduhr
 * @returns {Problem[]} wichtigstes zuerst
 */
export function diagnose(store, now = store.clock()) {
  /** @type {Problem[]} */
  const out = [];
  const hw = store.hardware;
  const window30 = 30 * 60_000,
    window3h = 3 * 3600_000;
  /** @param {'sensor' | 'fan'} device */
  const esp = device => {
    const link = store.links[device];
    const label = device === 'sensor' ? 'Sensorstation' : 'Funkstation';
    const wifiRec = store.raw(device === 'sensor' ? 'sensorWifi' : 'fanWifi');
    const wifi = typeof wifiRec?.value === 'number' ? wifiRec.value : null;
    const weak = wifi !== null && wifi <= WEAK_WIFI_DBM;
    const drops = store.recent(store.drops[device], window30, now);
    const restarts = store.recent(store.restartTimes[device], window3h, now);
    if (!link.connected)
      out.push({
        id: `${device}-offline`,
        tone: device === 'sensor' ? 'crit' : 'warn',
        device,
        title: `${label} nicht erreichbar`,
        detail: `${link.error ?? 'Keine Verbindung'}${weak ? ` – WLAN zuletzt ${wifi} dBm (schwach)` : ''}.`,
        fixes: [
          `Strom der ${label} prüfen (USB-Netzteil, Kabel)`,
          ...(weak || drops >= DROPS_UNSTABLE ? WIFI_FIXES.slice(0, 2) : []),
          `Im Router nachsehen, ob ${device === 'sensor' ? 'smart-rad-sensor' : 'smart-rad-fan'} im WLAN ist`,
          `${label} kurz stromlos machen`,
        ],
      });
    else if (drops >= DROPS_UNSTABLE)
      out.push({
        id: `${device}-unstable`,
        tone: 'warn',
        device,
        title: `${label}: Verbindung ${drops}× in 30 min abgerissen`,
        detail: weak
          ? `Das WLAN-Signal ist mit ${wifi} dBm zu schwach – Werte fehlen, solange die Verbindung weg ist.`
          : `Der ESP antwortet zeitweise nicht${wifi !== null ? ` (WLAN ${wifi} dBm)` : ''} – meist WLAN-Störungen oder ein überlasteter ESP.`,
        fixes: weak ? [...WIFI_FIXES, API_FIX] : [API_FIX, ...WIFI_FIXES],
      });
    else if (weak)
      out.push({
        id: `${device}-wifi`,
        tone: 'warn',
        device,
        title: `WLAN der ${label} schwach (${wifi} dBm)`,
        detail: 'Ab etwa −80 dBm gehen Pakete verloren; dann reißt die Verbindung ab und Werte fehlen.',
        fixes: WIFI_FIXES,
      });
    if (restarts >= RESTARTS_UNSTABLE) {
      const heap = device === 'sensor' ? store.raw('sensorHeap')?.value : null;
      out.push({
        id: `${device}-restarts`,
        tone: 'warn',
        device,
        title: `${label} ${restarts}× in 3 h neu gestartet`,
        detail: `Der ESP32 ist abgestürzt oder wurde vom Strom getrennt${typeof heap === 'number' ? ` (freier Speicher zuletzt ${Math.round(heap / 1024)} kB)` : ''}.`,
        fixes: [
          ...(device === 'sensor'
            ? ['Firmware ab SMART RAD 2.2 flashen: bricht hängende Bluetooth-Versuche ab und spart Speicher']
            : []),
          API_FIX,
          'Stabiles 5-V-Netzteil mit mindestens 1 A und kurzes USB-Kabel verwenden',
        ],
      });
    }
  };
  esp('sensor');
  if (hw.fan.present) esp('fan');

  const sensorUp = store.links.sensor.connected;
  const hrValid = store.measurement('heartRate', now).status === 'valid';
  const riding = store.kickrFresh(now) || hrValid;
  const nearby = store.nearby();
  const seenKind = (/** @type {'trainer' | 'heartRate'} */ kind) =>
    nearby.devices.some(d => d.kind === kind && (d.ageSeconds ?? 99) < 15);

  if (hw.trainer.present && sensorUp && !store.kickrFresh(now)) {
    const name = hw.trainer.name;
    const st = parseBleStatus(store.raw('trainerStatus')?.value);
    const bleLink = store.raw('bleLink')?.value === true;
    if (st?.code === 'abgelehnt' || (st?.code === 'verbinde' && seenKind('trainer') && riding))
      out.push({
        id: 'trainer-refused',
        tone: 'warn',
        device: 'trainer',
        title:
          st.code === 'abgelehnt'
            ? `${name} lehnt die Bluetooth-Verbindung ab (${st.fails} Versuche)`
            : `Verbinde mit ${name} …`,
        detail:
          'Der Trainer funkt, nimmt aber keine weitere Verbindung an – meist ist schon eine App (z. B. Zwift) per Bluetooth verbunden.',
        fixes: TRAINER_FIXES,
      });
    else if (st?.code === 'verbunden' || (!st && bleLink))
      out.push({
        id: 'trainer-silent',
        tone: riding ? 'warn' : 'info',
        device: 'trainer',
        title: `${name} verbunden, sendet aber keine Daten`,
        detail: 'Der Trainer schläft nach einigen Minuten ohne Treten ein.',
        fixes: ['Kurz treten', ...TRAINER_FIXES.slice(2)],
      });
    else if (st?.code === 'sucht' || st?.code === 'nicht_gefunden' || !st)
      out.push({
        id: 'trainer-missing',
        // Ohne Fahrt ist das der Normalfall (Trainer aus) – erst mit Puls (= jemand fährt) ein Problem.
        tone: riding ? 'warn' : 'info',
        device: 'trainer',
        title: `${name} nicht gefunden`,
        detail: riding
          ? 'Kein Bluetooth-Signal vom Trainer, obwohl gefahren wird: Er ist vermutlich schon mit Zwift oder einer anderen App per Bluetooth verbunden und funkt deshalb nicht mehr für weitere Geräte.'
          : 'Kein Bluetooth-Signal vom Trainer. Normal, wenn er aus ist oder schläft.',
        fixes: [
          ...(riding ? [] : ['Kurz treten weckt den Trainer']),
          ...TRAINER_FIXES,
          ...(st ? [] : ['Sensorstation-Firmware ab SMART RAD 2.2 flashen – sie meldet die Ursache genauer']),
        ],
      });
  }

  if (hw.heartRate.present && sensorUp && !hrValid) {
    const name = hw.heartRate.name;
    const st = parseBleStatus(store.raw('hrStatus')?.value);
    const pedalling = store.kickrFresh(now);
    if (st?.code === 'abgelehnt')
      out.push({
        id: 'hr-refused',
        tone: 'warn',
        device: 'heartRate',
        title: `${name} lehnt die Bluetooth-Verbindung ab (${st.fails} Versuche)`,
        detail: 'Viele Pulsgurte erlauben nur eine Bluetooth-Verbindung gleichzeitig.',
        fixes: [HR_FIXES[1], 'Gurt kurz ablegen, dann wieder anlegen'],
      });
    else if (st?.code !== 'verbinde')
      out.push({
        id: 'hr-missing',
        tone: pedalling ? 'warn' : 'info',
        device: 'heartRate',
        title: `${name}: kein Pulssignal`,
        detail: seenKind('heartRate')
          ? 'Ein Gurt funkt, liefert aber noch keinen Puls.'
          : 'Kein Pulsgurt in Reichweite.',
        fixes: HR_FIXES,
      });
  }
  const order = {crit: 0, warn: 1, info: 2};
  return out.sort((a, b) => order[a.tone] - order[b.tone]);
}
