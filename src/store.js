// @ts-check
// SMART RAD - live values straight from the two ESP32s, timed by SMART RAD's own clock.
// One place decides what is fresh (measurement / readiness); UI, recorder and fan rule all ask here.
import {VERSION} from './version.js';
import {SENSOR_ENTITIES, FAN_ENTITIES, DEFAULT_HARDWARE, requiredEntities} from './devices.js';
import {diagnose, parseBleStatus, resetCause} from './diagnosis.js';
import {STALE_ERROR} from './esphome.js';

// maxAge: seconds a value stays valid after it arrived. kickr: also needs live Bluetooth packets.
const NUMERIC = {
  power: {unit: 'W', min: 0, max: 2200, maxAge: 5, device: 'sensor', kickr: true},
  cadence: {unit: 'rpm', min: 0, max: 250, maxAge: 5, device: 'sensor', kickr: true},
  speed: {unit: 'km/h', min: 0, max: 150, maxAge: 5, device: 'sensor', kickr: true},
  heartRate: {unit: 'bpm', min: 30, max: 230, maxAge: 6, device: 'sensor', pulse: true},
  temperature: {unit: '°C', min: -25, max: 65, maxAge: 30, device: 'sensor'},
  humidity: {unit: '%', min: 0, max: 100, maxAge: 30, device: 'sensor'},
  // 3.0: Rohwerte und Eigenwärme der Sensorstation (Diagnose, Klimaansicht, Kalibrierung).
  temperatureRaw: {unit: '°C', min: -25, max: 65, maxAge: 30, device: 'sensor'},
  humidityRaw: {unit: '%', min: 0, max: 100, maxAge: 30, device: 'sensor'},
  selfHeat: {unit: 'K', min: -1, max: 20, maxAge: 30, device: 'sensor'},
  sensorWifi: {unit: 'dBm', min: -120, max: 0, maxAge: 180, device: 'sensor'},
  fanWifi: {unit: 'dBm', min: -120, max: 0, maxAge: 180, device: 'fan'},
};
const AVERAGES = {avg3: 3, avg15: 15, avg30: 30};
export const RULE_POWER_SECONDS = 15; // "Regelwatt" = 15-s-Mittel der Leistung
export const KICKR_LIVE_S = 6; // ESP publishes power ~1/s and the packet counter every 2 s
const DEVICE_LABEL = {sensor: 'Sensorstation', fan: 'Funkstation'};
/** So lange merkt sich SMART RAD Abbrüche und Neustarts der ESP32 (für die Diagnose). */
const HISTORY_MS = 3 * 3600_000;
const WIFI_KEY = {sensor: 'sensorWifi', fan: 'fanWifi'};
/** Neustartgrund des ESP32 (ESPHome debug: reset_reason), ab Firmware 2.3. */
const REASON_KEY = {sensor: 'resetReason', fan: 'fanResetReason'};
/** So lange nach einem erkannten Neustart gehört ein eintreffender Neustartgrund noch dazu. */
const REASON_WINDOW_MS = 30_000;
/** Statuswechsel der Bluetooth-Slots, die ins Protokoll gehören (mit Ton). */
const BLE_SLOT = {trainerStatus: 'trainer', hrStatus: 'heartRate'};

/**
 * Wie sehr die Lüfterregel der Raumtemperatur trauen darf (0…1), aus den Zuständen der Firmware 3.0.
 * Ältere Firmware meldet keine Zustände: dann wie bisher voll (1).
 * @param {string | null} operation Betriebszustand
 * @param {string | null} quality Messqualität
 */
export function temperatureTrust(operation, quality) {
  if (operation === null && quality === null) return 1;
  if (operation === 'Fehler' || quality === 'unbekannt') return 0;
  if (operation === 'Restwärme unbekannt') return 0.25;
  if (quality === 'gut') return 1;
  return 0.6; // eingeschränkt: vorläufige Kalibrierung oder Korrektur aus
}

function readValue(domain, event) {
  if (domain === 'binary_sensor' || domain === 'switch') {
    if (typeof event.value === 'boolean') return event.value;
    const s = String(event.state ?? '').toUpperCase();
    return s === 'ON' ? true : s === 'OFF' ? false : null;
  }
  if (domain === 'text_sensor' || domain === 'text') {
    const s = event.state ?? event.value;
    // Die Geräteliste ist JSON und länger als ein Anzeigetext; 2000 Zeichen reichen für 8 Einträge.
    return typeof s === 'string' && s.trim() !== '' ? s.slice(0, 2000) : null;
  }
  const v = typeof event.value === 'number' ? event.value : Number.parseFloat(String(event.state ?? ''));
  return Number.isFinite(v) ? v : null;
}

/** So lange ohne Puls beim Treten gilt als Ausfall (kürzere Aussetzer sind normal). */
const PULSE_GAP_MS = 30_000;

export class TelemetryStore {
  /**
   * @param {object} [options]
   * @param {import('./types.js').Clock} [options.clock] Wanduhr: nur für Zeitstempel in der Anzeige
   * @param {import('./types.js').Clock} [options.mono] Monotone Uhr für Alter und Frische (im Betrieb
   *   performance.now). Ohne Angabe gilt die Wanduhr – so steuern Tests beide mit einer Uhr.
   * @param {{sensor: Record<string, {domain: string, name: string}>, fan: Record<string, {domain: string,
   *   name: string}>}} [options.entities] ESPHome-Namen (Standard aus devices.js)
   * @param {import('./devices.js').Hardware} [options.hardware] vorhandene Geräte und ihre Namen
   */
  constructor({
    clock = () => Date.now(),
    mono = clock,
    entities = {sensor: SENSOR_ENTITIES, fan: FAN_ENTITIES},
    hardware = DEFAULT_HARDWARE,
  } = {}) {
    this.clock = clock;
    this.mono = mono;
    this.entityMaps = entities;
    this.hardware = hardware;
    this.required = requiredEntities(hardware);
    /** Monotoner Zeitpunkt des letzten Verbindungsaufbaus je ESP. */
    this.linkT = {sensor: 0, fan: 0};
    this.values = new Map();
    this.seen = {sensor: new Set(), fan: new Set()};
    /** @type {{sensor: import('./types.js').LinkStatus, fan: import('./types.js').LinkStatus}} */
    this.links = {
      sensor: {
        label: 'Sensorstation',
        host: null,
        connected: false,
        since: null,
        lastEventAt: null,
        error: null,
      },
      fan: {label: 'Funkstation', host: null, connected: false, since: null, lastEventAt: null, error: null},
    };
    this.restarts = {sensor: 0, fan: 0};
    /** @type {{sensor: number[], fan: number[]}} monotone Zeitpunkte der Verbindungsabbrüche */
    this.drops = {sensor: [], fan: []};
    /** @type {{sensor: number[], fan: number[]}} monotone Zeitpunkte der ESP-Neustarts */
    this.restartTimes = {sensor: [], fan: []};
    /** @type {{sensor: number[], fan: number[]}} Neuaufbau durch den Messwert-Wächter (ESP hing) */
    this.hangs = {sensor: [], fan: []};
    /** @type {{sensor: number | null, fan: number | null}} Neustart erkannt, Grund noch nicht gemeldet */
    this.restartPending = {sensor: null, fan: null};
    /** @type {number | null} Monotoner Zeitpunkt des letzten KICKR-Lebenszeichens. */
    this.lastKickrT = null;
    this.lastPackets = null;
    /** 4.5: letzter gültiger Puls (monoton) und Beginn der laufenden Pulslücke. @type {number | null} */
    this.lastPulseT = null;
    /** @type {number | null} */
    this.pulseGapT = null;
    /** @type {{at: number, t: number, value: number}[]} 1-Hz-Leistung für die Rollmittel (t monoton). */
    this.powerRing = [];
    this.listeners = new Set();
    this.eventListeners = new Set();
    /** @type {((now: number) => import('./types.js').ControlView) | null} Wird vom FanController gesetzt. */
    this.controlView = null;
    /** @type {(() => any) | null} 4.2: Trainingszustand (FTP-Test) für Schnappschuss und Live-Strom */
    this.trainingView = null;
  }
  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }
  emit() {
    for (const fn of this.listeners) fn();
  }
  note(text, tone = 'info') {
    for (const fn of this.eventListeners) fn({at: new Date(this.clock()).toISOString(), text, tone});
  }

  /**
   * Monotone Zeit zu einem Wanduhr-Zeitpunkt „now“. now kommt im Betrieb direkt aus clock(), der
   * Unterschied ist also 0; Tests dürfen so auch einen Zeitpunkt in der Zukunft abfragen.
   * @param {number} now
   */
  elapsedAt(now) {
    return this.mono() + (now - this.clock());
  }

  setLink(device, status) {
    const before = this.links[device].connected;
    if (status.connected && !before) this.linkT[device] = this.mono();
    this.links[device] = {...this.links[device], ...status, label: DEVICE_LABEL[device]};
    if (!status.connected && device === 'sensor') this.lastPackets = null; // next counter value is a new baseline
    // Ein ESP, der nur noch pingt, hängt – das ist kein WLAN-Abbruch und zählt getrennt.
    const hung = !status.connected && status.error === STALE_ERROR;
    if (before && !status.connected) this.remember(hung ? this.hangs[device] : this.drops[device]);
    if (before !== status.connected) {
      // Beim Abbruch das letzte WLAN-Signal und die Häufung mitschreiben: Das Log soll die Ursache zeigen.
      const wifi = this.raw(WIFI_KEY[device])?.value;
      const context =
        status.connected || hung
          ? ''
          : [
              typeof wifi === 'number' ? `WLAN zuletzt ${wifi} dBm` : null,
              this.recent(this.drops[device], 30 * 60_000) > 1
                ? `${this.recent(this.drops[device], 30 * 60_000)}× in 30 min`
                : null,
            ]
              .filter(Boolean)
              .join(', ');
      this.note(
        `${DEVICE_LABEL[device]} ${status.connected ? 'verbunden' : `getrennt${status.error ? `: ${status.error}` : ''}`}${context ? ` (${context})` : ''}`,
        status.connected ? 'ok' : 'warn',
      );
    }
    this.emit();
  }
  /** @param {number[]} list */
  remember(list) {
    const t = this.mono();
    list.push(t);
    while (list.length && list[0] < t - HISTORY_MS) list.shift();
  }
  /**
   * Wie oft im Zeitfenster?
   * @param {number[]} list
   * @param {number} windowMs
   * @param {number} [now] Wanduhr
   */
  recent(list, windowMs, now = this.clock()) {
    const t = this.elapsedAt(now);
    return list.filter(x => x >= t - windowMs).length;
  }
  /** One state event from an ESP; `key` from devices.js matching. */
  ingest(device, key, event, at = this.clock()) {
    const spec = this.entityMaps[device]?.[key];
    if (!spec) return;
    const value = readValue(spec.domain, event);
    const previous = this.values.get(key);
    const t = this.elapsedAt(at);
    this.values.set(key, {
      value,
      text: typeof event.state === 'string' ? event.state.slice(0, 80) : null,
      at,
      t,
    });
    this.seen[device].add(key);
    if ((key === 'power' || key === 'cadence' || key === 'speed') && value !== null) this.lastKickrT = t;
    if (key === 'packets' && value !== null) {
      if (this.lastPackets !== null && value !== this.lastPackets) this.lastKickrT = t; // counter moved = packets flow
      this.lastPackets = value;
    }
    if (
      (key === 'sensorUptime' || key === 'fanUptime') &&
      value !== null &&
      previous?.value !== null &&
      previous?.value !== undefined &&
      value + 5 < previous.value
    ) {
      this.restarts[device]++;
      this.remember(this.restartTimes[device]);
      const heap = this.raw('sensorHeap')?.value;
      // Kam der Grund schon (eigener Wert nach dem Neustart), gleich mitschreiben; sonst nachreichen.
      const reason = this.raw(REASON_KEY[device]);
      const fresh = reason && typeof reason.value === 'string' && t - reason.t < REASON_WINDOW_MS;
      this.restartPending[device] = fresh ? null : t;
      this.note(
        `${DEVICE_LABEL[device]} wurde neu gestartet${fresh ? ` – Grund: ${reason.value}` : ''}${device === 'sensor' && typeof heap === 'number' ? ` (freier Speicher zuvor ${Math.round(heap / 1024)} kB)` : ''}`,
        'warn',
      );
    }
    if (key === REASON_KEY[device] && typeof value === 'string') {
      const pending = this.restartPending[device];
      if (pending !== null && t - pending < REASON_WINDOW_MS) {
        this.restartPending[device] = null;
        const cause = resetCause(value);
        this.note(
          `${DEVICE_LABEL[device]}: Neustartgrund ${value}${cause ? ` – ${cause.short}` : ''}`,
          'warn',
        );
      }
    }
    if (Object.hasOwn(BLE_SLOT, key) && previous?.value !== value) this.noteSlot(key, previous?.value, value);
    this.emit();
  }
  /**
   * Statuswechsel eines Bluetooth-Slots ins Protokoll – nur die, die etwas bedeuten.
   * @param {string} key
   * @param {unknown} before
   * @param {unknown} after
   */
  noteSlot(key, before, after) {
    const name = this.hardware[BLE_SLOT[key]].name;
    const a = parseBleStatus(after),
      b = parseBleStatus(before);
    if (!a) return;
    if (a.code === 'verbunden') this.note(`${name} per Bluetooth verbunden`, 'ok');
    else if (a.code === 'abgelehnt' && b?.code !== 'abgelehnt')
      this.note(`${name} lehnt die Bluetooth-Verbindung ab (${a.fails} Versuche)`, 'warn');
    else if (b?.code === 'verbunden')
      // Jede Trennung gehört ins Log – auch wenn die Sensorstation sofort neu verbindet.
      this.note(
        `${name} getrennt – ${a.code === 'verbinde' ? 'verbinde neu' : 'sendet kein Bluetooth-Signal mehr'}`,
        'warn',
      );
  }
  raw(key) {
    return this.values.get(key) ?? null;
  }
  /**
   * 4.5: Wann die Funkstation zuletzt frisch Strom bekam (Wanduhr), null = letzter Start war ein anderer
   * Neustart (WLAN, Update, Absturz) oder unbekannt. Hängt der Lüfter an derselben Leitung, war er dann auch aus.
   * @param {number} [now]
   * @returns {number | null}
   */
  fanPoweredUpAt(now = this.clock()) {
    const up = this.raw('fanUptime');
    if (!this.links.fan.connected || typeof up?.value !== 'number') return null;
    if (resetCause(this.raw('fanResetReason')?.value)?.kind !== 'manual') return null;
    return now - (this.elapsedAt(now) - up.t) - up.value * 1000;
  }
  /**
   * Lebenszeichen eines ESP (jedes Ereignis, auch Ping) mit dessen aktuellem Status: „letztes Ereignis“,
   * „letzter Messwert“ und Adresse bleiben aktuell. Vorher kam der Status nur bei Verbinden/Trennen an,
   * dort stand dann die Zeit des Verbindungsaufbaus. Verbunden/getrennt ändert nur setLink (mit Zählung).
   * @param {'sensor' | 'fan'} device
   * @param {Partial<import('./types.js').LinkStatus>} status
   */
  touch(device, status) {
    const {connected: _connected, ...rest} = status;
    Object.assign(this.links[device], rest, {label: DEVICE_LABEL[device]});
  }
  age(key, now = this.clock()) {
    const r = this.values.get(key);
    return r ? Math.max(0, (this.elapsedAt(now) - r.t) / 1000) : null;
  }

  kickrFresh(now = this.clock()) {
    return (
      this.links.sensor.connected &&
      this.lastKickrT !== null &&
      this.elapsedAt(now) - this.lastKickrT <= KICKR_LIVE_S * 1000
    );
  }
  kickrAge(now = this.clock()) {
    return this.lastKickrT === null ? null : Math.max(0, (this.elapsedAt(now) - this.lastKickrT) / 1000);
  }

  // Rolling means from SMART RAD's own 1 Hz samples (tick() is called once per second).
  tick(now = this.clock()) {
    const m = this.measurement('power', now);
    const t = this.elapsedAt(now);
    if (m.status === 'valid' && m.value !== null) this.powerRing.push({at: now, t, value: m.value});
    const cut = t - 35_000;
    while (this.powerRing.length && this.powerRing[0].t < cut) this.powerRing.shift();
    this.watchPulse(now, t);
  }
  /**
   * 4.5: Fällt der Puls mitten im Treten aus, steht das im Protokoll und in der Fahrt – mit Grund und Dauer.
   * @param {number} now
   * @param {number} t monoton
   */
  watchPulse(now, t) {
    if (!this.hardware.heartRate.present) return;
    const name = this.hardware.heartRate.name;
    if (this.measurement('heartRate', now).status === 'valid') {
      const gap = this.pulseGapT === null ? null : t - this.pulseGapT;
      this.pulseGapT = null;
      this.lastPulseT = t;
      if (gap !== null && gap < 2 * 3600_000)
        this.note(
          `${name}: Puls wieder da nach ${gap < 90_000 ? `${Math.round(gap / 1000)} s` : `${Math.round(gap / 60_000)} min`}`,
          'ok',
        );
      return;
    }
    if (this.lastPulseT === null || this.pulseGapT !== null || !this.kickrFresh(now)) return;
    const silent = t - this.lastPulseT;
    if (silent < PULSE_GAP_MS) return;
    // Lange her: eine frühere Fahrt, keine Lücke in dieser.
    if (silent > 10 * 60_000) {
      this.lastPulseT = null;
      return;
    }
    this.pulseGapT = this.lastPulseT;
    const connected = parseBleStatus(this.raw('hrStatus')?.value)?.code === 'verbunden';
    this.note(`${name} liefert keinen Puls mehr${connected ? ' – verbunden, aber stumm' : ''}`, 'warn');
  }
  computedAverage(seconds, now = this.clock()) {
    const t = this.elapsedAt(now);
    const last = this.powerRing.at(-1);
    if (!last || t - last.t > 2500) return null;
    const from = t - seconds * 1000 + 500; // the last N one-second samples
    let sum = 0,
      count = 0;
    for (const p of this.powerRing)
      if (p.t >= from && p.t <= t) {
        sum += p.value;
        count++;
      }
    return count >= Math.max(2, Math.ceil(seconds * 0.6)) ? Math.round(sum / count) : null;
  }

  /**
   * @param {string} key
   * @param {number} [now]
   * @returns {import('./types.js').Measurement}
   */
  measurement(key, now = this.clock()) {
    if (key === 'rulePower' || Object.hasOwn(AVERAGES, key)) {
      const seconds = key === 'rulePower' ? RULE_POWER_SECONDS : AVERAGES[key];
      // Sensorstation getrennt: sofort ungültig, nicht erst, wenn die Mittelwerte auslaufen (bis 2,5 s).
      const connected = this.links.sensor.connected;
      const value = connected ? this.computedAverage(seconds, now) : null;
      const last = this.powerRing.at(-1);
      return {
        value,
        unit: 'W',
        status: value !== null ? 'valid' : !connected ? 'disconnected' : 'stale',
        source: 'smart-rad',
        updatedAt: last ? new Date(last.at).toISOString() : null,
        ageSeconds: last ? Math.max(0, (this.elapsedAt(now) - last.t) / 1000) : null,
        entityId: `${seconds}-s-Mittel der Leistung`,
      };
    }
    const spec = NUMERIC[key];
    if (!spec) throw new Error(`Unknown metric: ${key}`);
    const record = this.values.get(key);
    const ageSeconds = record ? Math.max(0, (this.elapsedAt(now) - record.t) / 1000) : null;
    /** @type {import('./types.js').MeasurementStatus} */
    let status = 'valid';
    let value = record?.value ?? null;
    if (!this.links[spec.device].connected) status = 'disconnected';
    else if (!record) status = 'unavailable';
    else if (spec.kickr && !this.kickrFresh(now)) status = 'stale';
    else if (value === null) status = 'unavailable';
    else if (typeof value !== 'number' || value < spec.min || value > spec.max) status = 'invalid';
    else if ((ageSeconds ?? Infinity) > spec.maxAge) status = 'stale';
    else if (spec.pulse && this.raw('pulsePresent')?.value === false) status = 'unavailable';
    if (status !== 'valid') value = null;
    const map = this.entityMaps[spec.device][key];
    return {
      value,
      unit: spec.unit,
      status,
      source: spec.kickr ? 'ble' : 'esp',
      updatedAt: record ? new Date(record.at).toISOString() : null,
      ageSeconds,
      entityId: `${map.domain}/${map.name}`,
    };
  }

  /**
   * Klima der Sensorstation (3.0): korrigierte und Rohwerte, Eigenwärme, die drei getrennten Zustände
   * (Kalibrierung, Betriebszustand, Messqualität), Modellwerte und wie sehr die Regel der Temperatur traut.
   * @param {number} [now]
   */
  climate(now = this.clock()) {
    const on = this.links.sensor.connected;
    const text = (/** @type {string} */ k) => {
      const v = on ? this.raw(k)?.value : null;
      return typeof v === 'string' ? v : null;
    };
    const num = (/** @type {string} */ k) => {
      const v = on ? this.raw(k)?.value : null;
      return typeof v === 'number' ? v : null;
    };
    const flag = (/** @type {string} */ k) => {
      const v = on ? this.raw(k)?.value : null;
      return typeof v === 'boolean' ? v : null;
    };
    const operation = text('tempOperation');
    const quality = text('tempQuality');
    return {
      firmware: text('firmware'),
      /** Firmware rechnet die Eigenwärme heraus (ab 3.0, Schalter an). */
      corrected: text('firmware') !== null && flag('heatCorrection') !== false,
      room: this.measurement('temperature', now),
      humidity: this.measurement('humidity', now),
      raw: this.measurement('temperatureRaw', now),
      humidityRaw: this.measurement('humidityRaw', now),
      selfHeat: this.measurement('selfHeat', now),
      calibration: text('tempCalibration'),
      operation,
      quality,
      trust: temperatureTrust(operation, quality),
      params: {
        end: num('heatEnd'),
        tau: num('heatTau'),
        offset: num('tempOffset'),
        airflow: num('airflowFactor'),
        correction: flag('heatCorrection'),
        airflowCorrection: flag('airflowCorrection'),
        confirmed: flag('calibrationConfirmed'),
      },
    };
  }

  /** The single answer to "can we trust the data?" - used by the fan rule, its arming check and the UI. */
  readiness(now = this.clock()) {
    const s = this.links.sensor,
      f = this.links.fan,
      hw = this.hardware;
    /** Nicht eingerichtete Geräte sind kein Fehler: ok=false, absent=true. */
    const absent = (/** @type {string} */ name) => ({
      ok: false,
      absent: true,
      reason: `${name}: nicht eingerichtet`,
    });
    const trainer = hw.trainer.name;
    const bleLink = this.raw('bleLink')?.value;
    const slot = parseBleStatus(this.raw('trainerStatus')?.value);
    const kickr = !hw.trainer.present
      ? absent(trainer)
      : !s.connected
        ? {ok: false, reason: `Sensorstation nicht erreichbar${s.error ? ` (${s.error})` : ''}`}
        : this.kickrFresh(now)
          ? {ok: true, reason: `${trainer} liefert Daten per Bluetooth`}
          : slot?.code === 'abgelehnt'
            ? {
                ok: false,
                reason: `${trainer} lehnt Bluetooth ab – vermutlich schon mit Zwift verbunden (Zwift per WLAN verbinden)`,
              }
            : slot?.code === 'sucht' || slot?.code === 'nicht_gefunden'
              ? {
                  ok: false,
                  reason: `${trainer} nicht gefunden (aus, schläft oder schon per Bluetooth mit einer App verbunden)`,
                }
              : slot?.code === 'verbinde'
                ? {ok: false, reason: `Verbinde mit ${trainer} …`}
                : bleLink === false
                  ? {ok: false, reason: `${trainer} nicht per Bluetooth mit der Sensorstation verbunden`}
                  : {ok: false, reason: `${trainer} sendet keine Daten (Pause, Schlafmodus oder aus)`};
    const hr = this.measurement('heartRate', now);
    const heartRate = !hw.heartRate.present
      ? absent(hw.heartRate.name)
      : hr.status === 'valid'
        ? {ok: true, reason: `Puls ${hr.value} bpm`}
        : !s.connected
          ? {ok: false, reason: 'Sensorstation nicht erreichbar'}
          : {ok: false, reason: 'Kein gültiges Pulssignal'};
    const t = this.measurement('temperature', now);
    const room = !hw.room.present
      ? absent(hw.room.name)
      : t.status === 'valid'
        ? {ok: true, reason: `Raum ${t.value} °C`}
        : s.connected && this.raw('tempOperation')?.value === 'Fehler'
          ? {ok: false, reason: 'Temperatursensor meldet keine gültigen Werte (Sensorfehler)'}
          : {ok: false, reason: 'Keine aktuelle Raumtemperatur'};
    const fan = !hw.fan.present
      ? absent(hw.fan.name)
      : f.connected
        ? {ok: true, reason: 'Funkstation erreichbar'}
        : {ok: false, reason: `Funkstation nicht erreichbar${f.error ? ` (${f.error})` : ''}`};
    const rulePower = this.measurement('rulePower', now);
    const effort = hw.trainer.present || hw.heartRate.present;
    // Ohne Trainer und Pulsgurt regelt die Automatik nur nach der Raumtemperatur.
    const rule = !effort
      ? room.ok
        ? {ok: true, reason: 'Raumtemperatur aktuell'}
        : {ok: false, reason: room.reason}
      : (hw.trainer.present && rulePower.status === 'valid') || heartRate.ok
        ? {ok: true, reason: 'Leistung oder Puls aktuell'}
        : {
            ok: false,
            reason: `Keine aktuellen Trainingsdaten: ${[
              // Trainer liefert, aber das 15-s-Mittel braucht noch einige Sekunden.
              hw.trainer.present ? (kickr.ok ? 'Regelwatt (15-s-Mittel) läuft noch an' : kickr.reason) : null,
              hw.heartRate.present ? heartRate.reason : null,
            ]
              .filter(Boolean)
              .join('; ')}`,
          };
    return {kickr, heartRate, room, fan, rule};
  }

  missing(device, now = this.clock()) {
    const link = this.links[device];
    if (!link.connected || this.elapsedAt(now) - this.linkT[device] < 10_000) return [];
    return this.required[device]
      .filter(k => !this.seen[device].has(k))
      .map(k => this.entityMaps[device][k].name);
  }
  /**
   * Bluetooth-Geräte, die die Sensorstation sieht, und die Auswahl je Slot (Puls, Trainer).
   * available=false: ältere Sensorstation-Firmware ohne Gerätesuche.
   */
  nearby() {
    const raw = this.raw('nearby')?.value;
    /** @type {{kind: 'heartRate' | 'trainer', mac: string, name: string, rssi: number | null, ageSeconds: number | null}[]} */
    const devices = [];
    if (typeof raw === 'string')
      try {
        for (const d of JSON.parse(raw)) {
          if (!d || typeof d.m !== 'string' || !/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/i.test(d.m)) continue;
          devices.push({
            kind: d.k === 't' ? 'trainer' : 'heartRate',
            mac: d.m.toUpperCase(),
            name: typeof d.n === 'string' ? d.n.slice(0, 40) : '',
            rssi: Number.isFinite(d.r) ? d.r : null,
            ageSeconds: Number.isFinite(d.a) ? d.a : null,
          });
        }
      } catch {
        // Kaputte Liste: wie keine Geräte behandeln.
      }
    // Leerer Text = unbekannt: Nach einem Neustart meldet die Sensorstation den Text leer, nutzt aber weiter
    // das fest gewählte Gerät aus ihrem Speicher – „auto“ anzuzeigen wäre dann falsch.
    const slot = (/** @type {string} */ key) => {
      const v = this.raw(key)?.value;
      const text = typeof v === 'string' ? v.trim() : '';
      return {
        selected: text && text !== 'auto' ? text.toUpperCase() : null,
        auto: text === 'auto',
        unknown: !text,
      };
    };
    return {
      available: this.links.sensor.connected && this.seen.sensor.has('nearby'),
      devices,
      heartRate: slot('hrAddress'),
      trainer: slot('trainerAddress'),
    };
  }
  kickrStatus(now = this.clock()) {
    const linkRec = this.raw('bleLink'),
      rssi = this.raw('bleRssi')?.value;
    const configured = this.seen.sensor.has('packets') || this.seen.sensor.has('power');
    const fresh = this.kickrFresh(now),
      age = this.kickrAge(now);
    const link = linkRec ? linkRec.value === true : fresh;
    const ble = {
      configured,
      available: configured,
      link,
      fresh,
      ageSeconds: age,
      rssi: Number.isFinite(rssi) ? rssi : null,
    };
    return {
      source: 'ble',
      mode: 'ble',
      connected: this.links.sensor.connected && link,
      available: configured,
      fresh,
      ageSeconds: age,
      ble,
    };
  }
  snapshot(now = this.clock()) {
    /** @type {Record<string, import('./types.js').Measurement>} */
    const measurements = {};
    for (const key of [...Object.keys(NUMERIC), 'avg3', 'avg15', 'avg30', 'rulePower'])
      measurements[key] = this.measurement(key, now);
    const num = k => {
      const v = this.raw(k)?.value;
      return typeof v === 'number' ? v : null;
    };
    return {
      version: VERSION,
      timestamp: new Date(now).toISOString(),
      links: {sensor: {...this.links.sensor}, fan: {...this.links.fan}},
      devices: {
        kickr: this.kickrStatus(now),
        sensorstation: {
          online: this.links.sensor.connected,
          uptime: num('sensorUptime'),
          freeHeap: num('sensorHeap'),
          restarts: this.restarts.sensor,
          missing: this.missing('sensor', now),
          drops30m: this.recent(this.drops.sensor, 30 * 60_000, now),
          restarts3h: this.recent(this.restartTimes.sensor, HISTORY_MS, now),
          hangs3h: this.recent(this.hangs.sensor, HISTORY_MS, now),
          trainerStatus: this.links.sensor.connected ? (this.raw('trainerStatus')?.value ?? null) : null,
          resetReason: this.links.sensor.connected ? (this.raw('resetReason')?.value ?? null) : null,
          hrStatus: this.links.sensor.connected ? (this.raw('hrStatus')?.value ?? null) : null,
          firmware: this.links.sensor.connected ? (this.raw('firmware')?.value ?? null) : null,
        },
        funkstation: {
          online: this.links.fan.connected,
          uptime: num('fanUptime'),
          restarts: this.restarts.fan,
          drops30m: this.recent(this.drops.fan, 30 * 60_000, now),
          restarts3h: this.recent(this.restartTimes.fan, HISTORY_MS, now),
          hangs3h: this.recent(this.hangs.fan, HISTORY_MS, now),
          resetReason: this.links.fan.connected ? (this.raw('fanResetReason')?.value ?? null) : null,
          firmware: this.links.fan.connected ? (this.raw('fanFirmware')?.value ?? null) : null,
        },
        pulsePresent:
          this.links.sensor.connected &&
          this.raw('pulsePresent')?.value === true &&
          measurements.heartRate.status === 'valid',
        activeCoros: this.links.sensor.connected ? (this.raw('activeCoros')?.value ?? null) : null,
      },
      measurements,
      climate: this.climate(now),
      hardware: this.hardware,
      nearby: this.nearby(),
      readiness: this.readiness(now),
      diagnosis: diagnose(this, now),
      control: this.controlView ? this.controlView(now) : null,
      training: this.trainingView ? this.trainingView() : null,
    };
  }
}
