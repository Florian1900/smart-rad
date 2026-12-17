// @ts-check
// Zentrale Konfiguration. Reihenfolge: Standardwerte < data/config.json < Umgebungsvariablen.
// Umgebungsvariablen gewinnen, damit .env und compose.yaml wie bisher funktionieren.
import {readFileSync} from 'node:fs';
import {check} from './schema.js';
import {SENSOR_ENTITIES, FAN_ENTITIES, DEFAULT_HARDWARE} from '../devices.js';
import {DEFAULT_LEVELS, DEFAULT_POWER_BUTTON} from '../control.js';
import {normalizeOrigin} from '../http/respond.js';

/** @typedef {import('./schema.js').Schema} Schema */

const str = (/** @type {string} */ def) =>
  /** @type {Schema} */ ({type: 'string', default: def, minLength: 1});
const optionalUrl = /** @type {Schema} */ ({
  type: 'string',
  nullable: true,
  default: null,
  pattern: /^(https?:\/\/)?[A-Za-z0-9.[\]:_-]+(:\d+)?\/?$/,
  hint: 'muss eine Adresse wie http://192.168.1.50 oder smart-rad-sensor.local sein',
});

/** @type {Schema} */
export const SCHEMA = {
  type: 'object',
  props: {
    server: {
      type: 'object',
      props: {
        port: {type: 'integer', min: 1024, max: 65535, default: 3000},
        bind: str('0.0.0.0'),
        publicOrigin: {
          type: 'string',
          nullable: true,
          default: null,
          pattern: /^https?:\/\/[^/\s]+\/?$/,
          hint: 'muss eine Herkunft wie https://rad.example.org sein (ohne Pfad)',
        },
        cookieSecure: {type: 'boolean', default: false},
        // Schutz gegen DNS-Rebinding: weitere erlaubte Host-Namen (IP-Adressen, localhost, der Rechnername und
        // der Host aus publicOrigin sind immer erlaubt). „*.example.org“ erlaubt alle Unternamen, „*“ alles.
        allowedHosts: {
          type: 'array',
          default: [],
          maxItems: 50,
          items: {
            type: 'string',
            pattern:
              /^(\*|(\*\.)?[A-Za-z0-9_]([A-Za-z0-9_-]*[A-Za-z0-9_])?(\.[A-Za-z0-9_]([A-Za-z0-9_-]*[A-Za-z0-9_])?)*\.?)$/,
            hint: 'muss ein Host-Name wie debian, rad.example.org oder *.example.org sein (ohne http:// und Port)',
          },
        },
        // Hinter einem Reverse-Proxy (alle Anfragen von 127.0.0.1): Adresse für die Begrenzung der
        // PIN-Fehlversuche aus dem letzten Eintrag von X-Forwarded-For.
        trustProxy: {type: 'boolean', default: false},
      },
    },
    paths: {
      type: 'object',
      props: {
        db: str('/app/data/workouts.sqlite'),
        control: str('/app/data/control.json'),
        sessions: str('/app/data/sessions.json'),
        pinHash: str('/run/secrets/pin_hash'),
        espPassword: str('/run/secrets/esp_password'),
        // Ohne Angabe: Ordner „backups“ neben der Datenbank.
        backups: {type: 'string', nullable: true, default: null, minLength: 1},
        // Zuletzt per mDNS gefundene Adressen; ohne Angabe discovery.json neben der Datenbank.
        discovery: {type: 'string', nullable: true, default: null, minLength: 1},
      },
    },
    backup: {
      type: 'object',
      props: {
        time: {
          type: 'string',
          default: '03:30',
          pattern: /^([01]?\d|2[0-3]):[0-5]\d$/,
          hint: 'muss eine Uhrzeit wie 03:30 sein',
        },
        keepDays: {type: 'integer', min: 1, max: 365, default: 14},
      },
    },
    esp: {
      type: 'object',
      props: {
        user: str('smart-rad'),
        // Ohne ein einziges Ereignis (auch kein Ping) so lange gilt die Verbindung als tot.
        watchdogSeconds: {type: 'integer', min: 5, max: 120, default: 25},
        // Kommen nur noch Pings, aber so lange keine Messwerte, wird neu verbunden (0 = aus). Mindestens
        // 60 s: die Funkstation sendet ihre Werte (WLAN-Signal, Laufzeit) nur jede Minute.
        stateWatchdogSeconds: {type: 'integer', min: 60, max: 900, default: 120, orZero: true},
      },
    },
    sensor: {
      type: 'object',
      props: {
        // mDNS-Name aus dem ESPHome-YAML (esphome: name). Ohne url wird die Adresse damit gesucht.
        host: hostName('smart-rad-sensor'),
        url: optionalUrl,
        entities: entityNames(SENSOR_ENTITIES),
      },
    },
    fan: {
      type: 'object',
      props: {
        host: hostName('smart-rad-fan'),
        url: optionalUrl,
        levels: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          default: DEFAULT_LEVELS,
          items: {
            type: 'object',
            props: {
              label: {type: 'string', minLength: 1, maxLength: 30},
              button: {type: 'string', minLength: 1, maxLength: 60},
            },
          },
        },
        powerButton: {
          type: 'string',
          nullable: true,
          default: DEFAULT_POWER_BUTTON,
          minLength: 1,
          maxLength: 60,
        },
        entities: entityNames(FAN_ENTITIES),
      },
    },
    devices: {
      type: 'object',
      props: {
        trainer: device(DEFAULT_HARDWARE.trainer.name),
        heartRate: device(DEFAULT_HARDWARE.heartRate.name),
        room: device(DEFAULT_HARDWARE.room.name),
        fan: device(DEFAULT_HARDWARE.fan.name),
      },
    },
    rule: {
      type: 'object',
      props: {
        // Eingänge der Lüfterregel; ohne Angabe alle vorhandenen (Trainer → power, Puls → hr, Raum → temp).
        signals: {
          type: 'array',
          nullable: true,
          default: null,
          minItems: 1,
          items: {type: 'string', pattern: /^(power|hr|temp)$/, hint: 'muss power, hr oder temp sein'},
        },
      },
    },
  },
};

/**
 * Eigene ESPHome-Namen je bekanntem Eintrag (unbekannte Schlüssel sind Tippfehler).
 * @param {Record<string, {name: string}>} defaults
 * @returns {Schema}
 */
function entityNames(defaults) {
  return {
    type: 'object',
    props: Object.fromEntries(
      Object.keys(defaults).map(k => [
        k,
        {type: 'string', nullable: true, default: null, minLength: 1, maxLength: 100},
      ]),
    ),
  };
}
/**
 * @param {string} def
 * @returns {Schema}
 */
function hostName(def) {
  return {
    type: 'string',
    default: def,
    pattern: /^[a-z0-9][a-z0-9-]{0,62}$/,
    hint: 'muss ein ESPHome-Name wie smart-rad-sensor sein (Kleinbuchstaben, Ziffern, Bindestrich, ohne .local)',
  };
}
/**
 * @param {string} name
 * @returns {Schema}
 */
function device(name) {
  return {
    type: 'object',
    props: {
      enabled: {type: 'boolean', default: true},
      name: {type: 'string', default: name, minLength: 1, maxLength: 40},
    },
  };
}

/**
 * @typedef {object} Config
 * @property {{port: number, bind: string, publicOrigin: string | null, cookieSecure: boolean,
 *   allowedHosts: string[], trustProxy: boolean}} server
 * @property {{db: string, control: string, sessions: string, pinHash: string, espPassword: string,
 *   backups: string | null, discovery: string | null}} paths
 * @property {{time: string, keepDays: number}} backup
 * @property {{user: string, watchdogSeconds: number, stateWatchdogSeconds: number}} esp
 * @property {{host: string, url: string | null, entities: Record<string, string | null>}} sensor
 * @property {{host: string, url: string | null, levels: {label: string, button: string}[], powerButton: string | null,
 *   entities: Record<string, string | null>}} fan
 * @property {Record<'trainer' | 'heartRate' | 'room' | 'fan', {enabled: boolean, name: string}>} devices
 * @property {{signals: ('power' | 'hr' | 'temp')[] | null}} rule
 */

export class ConfigError extends Error {
  /** @param {string[]} errors */
  constructor(errors) {
    super(`Konfiguration fehlerhaft:\n${errors.map(e => `  – ${e}`).join('\n')}`);
    this.errors = errors;
  }
}

/** Umgebungsvariable → Feld der Konfiguration (mit Umwandlung). */
const ENV = /** @type {const} */ ([
  ['SENSOR_URL', 'sensor.url', 'string'],
  ['FAN_URL', 'fan.url', 'string'],
  ['ESP_USER', 'esp.user', 'string'],
  ['ESP_WATCHDOG_SECONDS', 'esp.watchdogSeconds', 'integer'],
  ['ESP_STATE_WATCHDOG_SECONDS', 'esp.stateWatchdogSeconds', 'integer'],
  ['ESP_PASSWORD_FILE', 'paths.espPassword', 'string'],
  ['PIN_HASH_FILE', 'paths.pinHash', 'string'],
  ['DB_FILE', 'paths.db', 'string'],
  ['CONTROL_FILE', 'paths.control', 'string'],
  ['SESSION_FILE', 'paths.sessions', 'string'],
  ['BACKUP_DIR', 'paths.backups', 'string'],
  ['PORT', 'server.port', 'integer'],
  ['SMART_RAD_BIND', 'server.bind', 'string'],
  ['PUBLIC_ORIGIN', 'server.publicOrigin', 'string'],
  ['COOKIE_SECURE', 'server.cookieSecure', 'flag'],
  ['ALLOWED_HOSTS', 'server.allowedHosts', 'list'],
  ['TRUST_PROXY', 'server.trustProxy', 'flag'],
]);

/**
 * @param {Record<string, any>} target
 * @param {string} path
 * @param {unknown} value
 */
function setPath(target, path, value) {
  const keys = path.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) {
    if (typeof node[key] !== 'object' || node[key] === null || Array.isArray(node[key])) node[key] = {};
    node = node[key];
  }
  node[/** @type {string} */ (keys.at(-1))] = value;
}

/**
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string | null} [options.file] Pfad zu config.json; fehlt die Datei, gelten Standardwerte
 * @param {(path: string) => string} [options.readFile]
 * @returns {Config}
 */
export function loadConfig({
  env = process.env,
  file = env.CONFIG_FILE ?? '/app/data/config.json',
  readFile = path => readFileSync(path, 'utf8'),
} = {}) {
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<string, any>} */
  let raw = {};
  if (file) {
    let text = null;
    try {
      text = readFile(file);
    } catch (e) {
      if (e?.code !== 'ENOENT') errors.push(`${file} ist nicht lesbar: ${e.message}`);
    }
    if (text !== null) {
      try {
        raw = JSON.parse(text);
      } catch (e) {
        errors.push(`${file} ist kein gültiges JSON: ${e.message}`);
      }
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        errors.push(`${file} muss ein JSON-Objekt {...} enthalten`);
        raw = {};
      }
    }
  }
  for (const [name, path, kind] of ENV) {
    const value = env[name];
    if (value === undefined || value === '') continue;
    if (kind === 'integer') {
      const n = Number(value);
      setPath(raw, path, Number.isInteger(n) ? n : value);
    } else if (kind === 'flag') setPath(raw, path, value === '1' || value === 'true');
    else if (kind === 'list')
      setPath(
        raw,
        path,
        value
          .split(',')
          .map(x => x.trim())
          .filter(Boolean),
      );
    else setPath(raw, path, value);
  }
  const config = check(SCHEMA, raw, '', errors);
  // Eine Herkunft ist Schema + Host + Port, kleingeschrieben, ohne Standardport und Schrägstrich
  // (https://Rad.Example.org:443/ → https://rad.example.org) – so vergleicht sie auch der Browser.
  if (config.server.publicOrigin) {
    const origin = normalizeOrigin(config.server.publicOrigin);
    if (origin) config.server.publicOrigin = origin;
    else errors.push(`„server.publicOrigin“ ist keine gültige Adresse: ${config.server.publicOrigin}`);
  }
  // Ohne feste url sucht SMART RAD die ESP32 per mDNS (sensor.host / fan.host) – keine Pflichtangabe mehr.
  /** @type {Record<string, 'trainer' | 'heartRate' | 'room'>} */
  const present = {power: 'trainer', hr: 'heartRate', temp: 'room'};
  for (const sig of config.rule.signals ?? [])
    if (!config.devices[present[sig]]?.enabled)
      errors.push(`„rule.signals“ enthält ${sig}, aber „devices.${present[sig]}.enabled“ ist false`);
  const labels = config.fan.levels.map(l => l.label);
  if (new Set(labels).size !== labels.length)
    errors.push('„fan.levels“: jede Stufe braucht eine eigene Beschriftung');
  if (errors.length) throw new ConfigError(errors);
  return deepFreeze(config);
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}
