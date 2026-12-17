// @ts-check
// SMART RAD - which ESPHome entities SMART RAD reads and which buttons it may press.
// Names are the entity names from the ESPHome YAML files (web_server event id "domain/Name").

export const SENSOR_ENTITIES = Object.freeze({
  power: {domain: 'sensor', name: 'KICKR BLE Leistung'},
  cadence: {domain: 'sensor', name: 'KICKR BLE Kadenz'},
  speed: {domain: 'sensor', name: 'KICKR BLE Geschwindigkeit'},
  packets: {domain: 'sensor', name: 'KICKR BLE Pakete'},
  bleLink: {domain: 'binary_sensor', name: 'KICKR BLE verbunden'},
  bleRssi: {domain: 'sensor', name: 'KICKR BLE Signal'},
  heartRate: {domain: 'sensor', name: 'SMART RAD Puls'},
  pulsePresent: {domain: 'binary_sensor', name: 'SMART RAD Pulssignal'},
  activeCoros: {domain: 'text_sensor', name: 'Aktiver Pulsgurt'},
  // Bluetooth-Geräte in der Nähe (JSON-Liste) und die beiden Geräte-Slots der Sensorstation.
  nearby: {domain: 'text_sensor', name: 'BLE Geräte in der Nähe'},
  hrAddress: {domain: 'text', name: 'Puls Adresse'},
  trainerAddress: {domain: 'text', name: 'Trainer Adresse'},
  // 2.2: Verbindungsstatus der Bluetooth-Slots (verbunden, verbinde, sucht, nicht_gefunden, abgelehnt:N).
  trainerStatus: {domain: 'text_sensor', name: 'Trainer Status'},
  hrStatus: {domain: 'text_sensor', name: 'Puls Status'},
  temperature: {domain: 'sensor', name: 'Hüttentemperatur'},
  humidity: {domain: 'sensor', name: 'Luftfeuchtigkeit'},
  sensorWifi: {domain: 'sensor', name: 'WLAN Signal'},
  sensorUptime: {domain: 'sensor', name: 'Laufzeit'},
  sensorHeap: {domain: 'sensor', name: 'Freier Speicher'},
  // 2.3: Grund des letzten Neustarts (ESPHome debug: reset_reason), z. B. „Brownout“ oder „Task Watchdog“.
  resetReason: {domain: 'text_sensor', name: 'Neustartgrund'},
  // 3.0: Eigenwärme-Korrektur. „Hüttentemperatur“/„Luftfeuchtigkeit“ sind ab Firmware 3.0 korrigiert,
  // die Rohwerte, die Eigenwärme und drei getrennte Zustände stehen daneben.
  firmware: {domain: 'text_sensor', name: 'Firmware'},
  temperatureRaw: {domain: 'sensor', name: 'Hüttentemperatur roh'},
  humidityRaw: {domain: 'sensor', name: 'Luftfeuchtigkeit roh'},
  selfHeat: {domain: 'sensor', name: 'Eigenwärme'},
  tempCalibration: {domain: 'text_sensor', name: 'Temperatur Kalibrierung'},
  tempOperation: {domain: 'text_sensor', name: 'Temperatur Betriebszustand'},
  tempQuality: {domain: 'text_sensor', name: 'Temperatur Messqualität'},
  heatEnd: {domain: 'number', name: 'Eigenwärme Endwert'},
  heatTau: {domain: 'number', name: 'Eigenwärme Zeitkonstante'},
  tempOffset: {domain: 'number', name: 'Temperatur Offset'},
  airflowFactor: {domain: 'number', name: 'Luftstrom-Faktor'},
  tempReference: {domain: 'number', name: 'Referenztemperatur'},
  heatCorrection: {domain: 'switch', name: 'Eigenwärme-Korrektur'},
  airflowCorrection: {domain: 'switch', name: 'Luftstrom-Korrektur'},
  calibrationConfirmed: {domain: 'switch', name: 'Kalibrierung bestätigt'},
});

export const FAN_ENTITIES = Object.freeze({
  fanWifi: {domain: 'sensor', name: 'Funkstation WLAN Signal'},
  fanUptime: {domain: 'sensor', name: 'Funkstation Laufzeit'},
  fanResetReason: {domain: 'text_sensor', name: 'Funkstation Neustartgrund'},
  fanFirmware: {domain: 'text_sensor', name: 'Funkstation Firmware'},
});

// Standard-Tasten der Funkstation (ESPHome-Namen). Stufen und Power-Taste sind konfigurierbar (fan.levels).
export const FAN_BUTTONS = Object.freeze({
  1: 'Stufe I',
  2: 'Stufe II',
  3: 'Stufe III',
  power: 'Power umschalten',
});

/**
 * Welche Geräte es gibt und wie sie in der Oberfläche heißen. Fehlende Geräte werden nicht als Fehler
 * gemeldet, sondern ausgeblendet.
 * @typedef {{present: boolean, name: string}} DevicePart
 * @typedef {{trainer: DevicePart, heartRate: DevicePart, room: DevicePart, fan: DevicePart}} Hardware
 */
/** @type {Hardware} */
export const DEFAULT_HARDWARE = Object.freeze({
  trainer: {present: true, name: 'Smart-Trainer'},
  heartRate: {present: true, name: 'Pulsgurt'},
  room: {present: true, name: 'Raumsensor'},
  fan: {present: true, name: 'Lüfter'},
});

/**
 * Entitäten, die für die vorhandenen Geräte da sein müssen. Andere sind Diagnose.
 * @param {Hardware} hw
 */
export function requiredEntities(hw) {
  return {
    sensor: [
      ...(hw.trainer.present ? ['power', 'cadence', 'packets'] : []),
      ...(hw.heartRate.present ? ['heartRate'] : []),
      ...(hw.room.present ? ['temperature'] : []),
    ],
    fan: [],
  };
}
// Entities that must exist for SMART RAD to work (all devices present).
export const REQUIRED = Object.freeze(requiredEntities(DEFAULT_HARDWARE));

/**
 * Standard-Entitäten mit eigenen Namen überschreiben (Domäne bleibt).
 * @template {Record<string, {domain: string, name: string}>} M
 * @param {M} defaults
 * @param {Record<string, string | null> | null | undefined} names Schlüssel → ESPHome-Name (null = Standard)
 * @returns {M}
 */
export function withNames(defaults, names) {
  const out = /** @type {Record<string, {domain: string, name: string}>} */ ({});
  for (const [key, spec] of Object.entries(defaults)) out[key] = {...spec, name: names?.[key] ?? spec.name};
  return /** @type {M} */ (Object.freeze(out));
}

/** ESPHome's legacy object_id: snake_case, every byte outside [a-z0-9_-] becomes "_" (so "ü" -> "__"). */
export function legacyObjectId(name) {
  const bytes = Buffer.from(String(name).toLowerCase().replaceAll(' ', '_'), 'utf8');
  let out = '';
  for (const b of bytes) {
    const c = String.fromCharCode(b);
    out += /[a-z0-9_-]/.test(c) ? c : '_';
  }
  return out;
}

/**
 * Build a lookup from every id format ESPHome has used to our key:
 *   "sensor/KICKR BLE Leistung" (2026.8+), "sensor/<device>/<name>" (sub-devices), "sensor-kickr_ble_leistung" (legacy).
 */
export function entityIndex(map) {
  const byName = new Map(),
    byLegacy = new Map();
  for (const [key, {domain, name}] of Object.entries(map)) {
    byName.set(`${domain}/${name}`, key);
    byLegacy.set(`${domain}-${legacyObjectId(name)}`, key);
  }
  return function match(event) {
    for (const id of [event?.name_id, event?.id]) {
      if (typeof id !== 'string' || !id) continue;
      if (id.includes('/')) {
        if (byName.has(id)) return byName.get(id);
        const parts = id.split('/');
        if (parts.length === 3) {
          const hit = byName.get(`${parts[0]}/${parts[2]}`);
          if (hit) return hit;
        }
      } else if (byLegacy.has(id)) return byLegacy.get(id);
    }
    return null;
  };
}
