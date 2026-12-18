// @ts-check
// 4.3: Hütte vorheizen mit einer Shelly-Steckdose (Heizung läuft an, sobald Strom kommt).
//
// Zustände: aus → geplant → heizt → warm (hält) → aus. Startet eine Fahrt, heizt die App weiter bis zum Ziel
// und schaltet für den Rest der Fahrt aus, sobald Smart Auto Wind anfordert (oder ein Lüfterbefehl gesendet
// wird) oder der Raum Ziel + 1 K erreicht. Nach der Fahrt bleibt die Heizung aus.
//
// Sicherheitsnetz (jede Regel schaltet sofort aus und beendet das Vorheizen):
//   - eingeschaltet wird nur mit Rückfall-Timer im Shelly (toggle_after 600 s, alle 120 s erneuert): fallen
//     App, Server oder WLAN aus, schaltet die Steckdose selbst ab;
//   - Raumtemperatur unbekannt oder unzuverlässig: sofort aus, nach 5 min ohne Werte Ende;
//   - Raum ≥ Grenze (Standard 26 °C), Laufzeit über 3 h, Fehlermeldung der Steckdose, Stecker über 70 °C,
//     Heizung zieht keinen Strom (unter 50 W für 2 min) oder zu viel (über Heizleistung × 1,3).
// Geschaltet wird nur die eingerichtete Steckdose: vor jedem Schalten wird ihre Geräte-ID geprüft – nie
// allein die IP-Adresse (DHCP kann sie einem anderen Gerät geben). Eingeschaltet wird nur aus einem frisch
// gelesenen Zustand; aus ist immer erlaubt (Switch.Set ist kein Umschalter).
import {ShellyClient, ShellyError, validHost} from './shelly.js';
import {resolveHost, browseShelly} from './mdns.js';
import {log as rootLog} from './log.js';

const log = rootLog.child('heizung');
const MIN = 60_000;

export const HEATER = Object.freeze({
  /** Thermostat beim Halten: ein unter Ziel − 0,5 K, aus ab Ziel + 0,3 K. */
  hystOn: 0.5,
  hystOff: 0.3,
  /** Mindestabstand zwischen zwei Thermostat-Schaltungen (Sicherheitsabschaltungen sofort). */
  minSwitchMs: 3 * MIN,
  /** Rückfall-Timer im Shelly und wie oft er erneuert wird. */
  toggleAfterS: 600,
  renewMs: 2 * MIN,
  maxRunMs: 180 * MIN,
  plugMaxC: 70,
  minDrawW: 50,
  noDrawMs: 2 * MIN,
  overFactor: 1.3,
  /** power_limit im Shelly: Heizleistung × 1,2, höchstens 2500 W (Grenze des Plug S). */
  limitFactor: 1.2,
  plugLimitW: 2500,
  leadMinMin: 10,
  leadMaxMin: 120,
  /** Vorsichtige Aufheizrate, bis gelernt ist (K/min). */
  defaultRate: 0.25,
  /** Vertrauen der Lüfterregel in die Raumtemperatur (store.climate().trust), darunter kein Heizen. */
  minTrust: 0.5,
  roomWaitMs: 5 * MIN,
  unreachableMs: 3 * MIN,
  /** In der Fahrt aus ab Ziel + 1 K. */
  rideOffAbove: 1,
  pollActiveMs: 5000,
  pollPlannedMs: 15_000,
  pollIdleMs: 30_000,
  statusFreshMs: 15_000,
  /** Wie lange eine geplante Zeit in der Zukunft liegen darf. */
  // 25 h: „16:30“ am Tag der Herbst-Zeitumstellung liegt 24,5 h entfernt
  planMaxMs: 25 * 60 * MIN,
  testMs: 12_000,
  testMinW: 100,
  testToggleS: 30,
});

/** Einstellbare Werte mit Grenzen und Standard. */
export const HEATER_SETTINGS = Object.freeze({
  targetC: {min: 8, max: 22, step: 0.5, def: 15},
  holdMinutes: {min: 10, max: 120, step: 5, def: 45},
  maxRoomC: {min: 20, max: 28, step: 0.5, def: 26},
  priceEurKwh: {min: 0, max: 2, step: 0.01, def: 0.35},
  watts: {min: 100, max: 2500, step: 1, def: null},
});

/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/** @param {number} v */
const fmt1 = v => (Math.round(v * 10) / 10).toFixed(1).replace('.', ',');

/**
 * Soll die Heizung an sein? Beim Aufheizen durchheizen bis Ziel + 0,3 K, danach halten mit Hysterese.
 * @param {{room: number, target: number, on: boolean, reached: boolean}} p
 */
export function wantHeat({room, target, on, reached}) {
  if (room >= target + HEATER.hystOff) return false;
  if (!reached) return true;
  if (room <= target - HEATER.hystOn) return true;
  return on;
}

/** @param {number[]} xs */
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Gelernte Aufheizrate (K/min): Median der letzten 5 Male mit ähnlicher Starttemperatur (± 3 K), sonst der
 * letzten 5 überhaupt; ohne Daten vorsichtig 0,25 K/min.
 * @param {{startC: number, riseK: number, minutes: number}[]} runs neueste zuerst
 * @param {number | null} startC
 */
export function heatRate(runs, startC) {
  const rates = runs
    .filter(r => r.minutes >= 5 && r.riseK >= 1)
    .map(r => ({startC: r.startC, rate: r.riseK / r.minutes}));
  const near = startC === null ? [] : rates.filter(r => Math.abs(r.startC - startC) <= 3);
  const pick = (near.length ? near : rates).slice(0, 5).map(r => r.rate);
  if (!pick.length) return {rate: HEATER.defaultRate, learned: 0};
  return {rate: clamp(median(pick), 0.02, 2), learned: pick.length};
}

/**
 * Vorlauf bis „warm“ in Minuten (10…120).
 * @param {number | null} room
 * @param {number} target
 * @param {number} rate K/min
 */
export function leadMinutes(room, target, rate) {
  const need = room === null ? HEATER.leadMaxMin : Math.max(0, target - room) / rate;
  return clamp(Math.ceil(need), HEATER.leadMinMin, HEATER.leadMaxMin);
}

/**
 * Raumtemperatur aus dem Schnappschuss – nur gültig, frisch (store.readiness) und vertrauenswürdig.
 * @param {any} snap
 * @returns {{value: number | null, ok: boolean}}
 */
export function roomOf(snap) {
  const m = snap?.measurements?.temperature;
  const value = m && m.status === 'valid' && typeof m.value === 'number' ? m.value : null;
  const ok =
    value !== null &&
    snap?.links?.sensor?.connected === true &&
    snap?.readiness?.room?.ok === true &&
    (typeof snap?.climate?.trust === 'number' ? snap.climate.trust : 1) >= HEATER.minTrust;
  return {value, ok};
}

/**
 * Fordert Smart Auto Wind an, oder wurde seit `since` eine Lüfterstufe gesendet?
 * @param {any} control snapshot.control
 * @param {number} since ms
 */
export function windRequested(control, since) {
  if (!control) return false;
  if (control.autoArmed && control.requestedLevel) return true;
  const at = typeof control.lastCommandTime === 'string' ? Date.parse(control.lastCommandTime) : NaN;
  return Boolean(control.sentLevel && control.sentLevel !== 'Aus' && Number.isFinite(at) && at >= since);
}

const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
/** IPv4 ohne führende Nullen: „010.8.8.8“ läse der URL-Parser oktal als 8.8.8.8. */
const IPV4 = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

/**
 * Nur IPv4-Adressen im eigenen Netz (privat oder Loopback), optional mit Port – kein Abruf ins Internet.
 * Namen (auch .local) nicht: ihre Auflösung ließe sich nicht vorab prüfen.
 * @param {string} host mit optionalem Port
 */
export function privateHost(host) {
  if (!validHost(host)) return false;
  const m = IPV4.exec(host.replace(/:\d{1,5}$/, ''));
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * @typedef {object} HeaterConfig
 * @property {string} deviceId
 * @property {string} host letzte bekannte Adresse (IP oder Name, optional mit Port)
 * @property {string | null} name
 * @property {string | null} model
 * @property {string | null} password nur hier und in der Datenbank, nie in einer Antwort
 * @property {number | null} watts Heizleistung
 * @property {number} targetC
 * @property {number} holdMinutes
 * @property {number} maxRoomC
 * @property {number} priceEurKwh
 *
 * @typedef {object} Session
 * @property {number} id
 * @property {number} target
 * @property {number | null} readyAt gewünscht warm um (ms)
 * @property {number | null} plannedStart
 * @property {number | null} startedAt Heizbeginn
 * @property {number | null} startC
 * @property {number | null} reachedAt
 * @property {number | null} rideId
 * @property {number | null} rideSince
 * @property {number} wh
 * @property {number | null} lastSwitchAt
 * @property {number | null} lastRenewAt
 * @property {number | null} lowSince
 * @property {number | null} roomBadSince
 * @property {number} savedAt
 * @property {boolean | null} expectOn zuletzt von SMART RAD geschaltet (null: unbekannt)
 * @property {boolean} learned Aufheizrate aus diesem Vorgang schon gelernt
 */

/** Setzt einen Wert aus HEATER_SETTINGS; null, wenn ungültig. @param {keyof typeof HEATER_SETTINGS} key @param {unknown} v */
export function settingValue(key, v) {
  const s = HEATER_SETTINGS[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || v < s.min || v > s.max) return null;
  const steps = Math.round((v - s.min) / s.step);
  return Math.round((s.min + steps * s.step) * 100) / 100;
}

export class Heater {
  /**
   * @param {{
   *   db: import('node:sqlite').DatabaseSync,
   *   clock?: () => number,
   *   rideId?: () => number | null,
   *   event?: (kind: string, detail: string) => void,
   *   connect?: (host: string, password: string | null, expectId?: string | null) =>
   *     Pick<ShellyClient, 'info' | 'status' | 'set' | 'getConfig' | 'setConfig'>,
   *   resolve?: (deviceId: string) => Promise<string | null>,
   *   browse?: () => Promise<{instance: string, host: string, address: string | null, port: number | null}[]>,
   *   sleep?: (ms: number) => Promise<void>,
   * }} deps
   */
  constructor({
    db,
    clock = () => Date.now(),
    rideId = () => null,
    event = () => {},
    connect = (host, password, expectId = null) => new ShellyClient({host, password, expectId}),
    resolve = id => resolveHost(`${id}.local`),
    browse = () => browseShelly({timeoutMs: 2500}),
    sleep = ms => new Promise(r => setTimeout(r, ms)),
  }) {
    this.db = db;
    this.clock = clock;
    this.rideId = rideId;
    this.event = event;
    this.connect = connect;
    this.resolve = resolve;
    this.browse = browse;
    this.sleep = sleep;
    /** @type {any} */
    this.snap = null;
    this.dev = freshDev();
    /** @type {Session | null} */
    this.session = null;
    /** @type {{message: string, tone: string, at: number, wh: number, costEur: number | null, minutes: number | null} | null} */
    this.last = null;
    this.startChecked = false;
    this.stepping = false;
    /** @type {number | null} letzter Takt (Uhrsprung erkennen) */
    this.lastNow = null;
    /** @type {boolean | null} Antwort was_on des letzten Einschaltens */
    this.lastWasOn = null;
    /** @type {Promise<unknown>} */
    this.chain = Promise.resolve();
    /** @type {HeaterConfig | null} */
    this.config = this.loadConfig();
    this.runs = this.loadRuns();
    this.restore(clock());
  }

  // --- Speicher -----------------------------------------------------------------------------------
  /** @returns {HeaterConfig | null} */
  loadConfig() {
    const row = /** @type {{data: string} | undefined} */ (
      this.db.prepare('SELECT data FROM heater_config WHERE id=1').get()
    );
    if (!row) return null;
    try {
      const c = JSON.parse(row.data);
      if (typeof c?.deviceId !== 'string' || typeof c.host !== 'string') return null;
      const S = HEATER_SETTINGS;
      return {
        deviceId: c.deviceId,
        host: c.host,
        name: typeof c.name === 'string' ? c.name : null,
        model: typeof c.model === 'string' ? c.model : null,
        password: typeof c.password === 'string' && c.password ? c.password : null,
        watts: settingValue('watts', c.watts),
        targetC: settingValue('targetC', c.targetC) ?? S.targetC.def,
        holdMinutes: settingValue('holdMinutes', c.holdMinutes) ?? S.holdMinutes.def,
        maxRoomC: settingValue('maxRoomC', c.maxRoomC) ?? S.maxRoomC.def,
        priceEurKwh: settingValue('priceEurKwh', c.priceEurKwh) ?? S.priceEurKwh.def,
      };
    } catch {
      return null;
    }
  }
  saveConfig() {
    if (!this.config) {
      this.db.prepare('DELETE FROM heater_config WHERE id=1').run();
      return;
    }
    this.db
      .prepare(
        'INSERT INTO heater_config(id,data,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at',
      )
      .run(JSON.stringify(this.config), this.clock());
  }
  /** Abgeschlossene Aufheizvorgänge (neueste zuerst) für die Aufheizrate. */
  loadRuns() {
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(
          'SELECT start_c, reach_c, started_at, reached_at FROM heater_sessions WHERE reached_at IS NOT NULL AND started_at IS NOT NULL AND start_c IS NOT NULL AND reach_c IS NOT NULL ORDER BY id DESC LIMIT 30',
        )
        .all()
    );
    return rows.map(r => ({
      startC: r.start_c,
      riseK: r.reach_c - r.start_c,
      minutes: (r.reached_at - r.started_at) / MIN,
    }));
  }
  /** @param {Session} s */
  persist(s, now = this.clock()) {
    s.savedAt = now;
    this.db
      .prepare(
        'UPDATE heater_sessions SET target_c=?, ready_at=?, started_at=?, start_c=?, reached_at=?, workout_id=?, wh=? WHERE id=?',
      )
      .run(s.target, s.readyAt, s.startedAt, s.startC, s.reachedAt, s.rideId, s.wh, s.id);
  }
  /** Nach einem Neustart: offenes Vorheizen fortsetzen, wenn es noch gültig ist; sonst schließen. */
  restore(now = this.clock()) {
    const rows = /** @type {any[]} */ (
      this.db.prepare('SELECT * FROM heater_sessions WHERE ended_at IS NULL ORDER BY id DESC').all()
    );
    const close = this.db.prepare("UPDATE heater_sessions SET ended_at=?, outcome=?, tone='info' WHERE id=?");
    rows.forEach((r, i) => {
      const stale =
        i > 0 ||
        !this.config ||
        (r.started_at !== null ? now - r.started_at >= HEATER.maxRunMs : (r.ready_at ?? 0) < now - 60 * MIN);
      if (stale) {
        close.run(now, 'Neustart – Vorheizen beendet', r.id);
        return;
      }
      this.session = {
        id: r.id,
        target: r.target_c,
        readyAt: r.ready_at,
        plannedStart: null,
        startedAt: r.started_at,
        startC: r.start_c,
        reachedAt: r.reached_at,
        rideId: r.workout_id,
        rideSince: r.workout_id !== null ? now : null,
        wh: r.wh ?? 0,
        lastSwitchAt: null,
        lastRenewAt: null,
        lowSince: null,
        roomBadSince: null,
        savedAt: now,
        expectOn: null,
        learned: r.reach_c !== null,
      };
      log.info('Vorheizen nach Neustart fortgesetzt', {ziel: r.target_c});
    });
  }

  // --- Gerät --------------------------------------------------------------------------------------
  configured() {
    return this.config !== null;
  }
  client() {
    const c = /** @type {HeaterConfig} */ (this.config);
    return this.connect(c.host, c.password, c.deviceId);
  }
  /** Zustand gilt als bekannt, wenn er frisch gelesen ist. @returns {boolean | null} */
  isOn(now = this.clock()) {
    const d = this.dev;
    if (!d.status || d.at === null || now - d.at > HEATER.statusFreshMs) return null;
    return d.status.output;
  }
  /**
   * Zustand lesen – nur von der eingerichteten Steckdose: erst die Geräte-ID (/shelly, ohne Anmeldung), dann
   * Switch.GetStatus. Antwortet unter der Adresse ein anderes Gerät (neue IP per DHCP), gilt der Zustand als
   * unbekannt und die Steckdose wird per mDNS neu gesucht.
   */
  async poll(now = this.clock()) {
    this.dev.triedAt = now;
    const c = /** @type {HeaterConfig} */ (this.config);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const client = this.client();
        const info = await client.info();
        if (info.id !== c.deviceId) {
          this.dev.at = null;
          throw new ShellyError(`Unter ${c.host} antwortet ein anderes Gerät (${info.id})`, 'unreachable');
        }
        const status = await client.status();
        this.integrate(now);
        this.dev.status = status;
        this.dev.at = now;
        this.dev.error = null;
        this.dev.failSince = null;
        return status;
      } catch (e) {
        const err = /** @type {import('./shelly.js').ShellyError} */ (e);
        if (this.dev.error !== err.message) log.warn('Heizungs-Steckdose', {fehler: err.message});
        this.dev.error = err.message;
        this.dev.failSince ??= now;
        if (attempt === 0 && err.code === 'unreachable' && (await this.relocate(now))) continue;
        return null;
      }
    }
    return null;
  }
  /** Energie dieses Vorheizens: Leistung seit dem letzten Lesen (Lücken höchstens 30 s). */
  integrate(now = this.clock()) {
    const s = this.session,
      d = this.dev;
    if (!s || s.startedAt === null || !d.status || d.at === null) return;
    const w = d.status.output ? (d.status.apower ?? 0) : 0;
    s.wh += (w * Math.min(30_000, Math.max(0, now - d.at))) / 3_600_000;
  }
  /** Neue Adresse per mDNS (Name = Geräte-ID), höchstens einmal je Minute; nur bei passender Geräte-ID. */
  async relocate(now = this.clock()) {
    const c = this.config;
    if (!c || (this.dev.resolvedAt !== null && now - this.dev.resolvedAt < MIN)) return false;
    this.dev.resolvedAt = now;
    const ip = await this.resolve(c.deviceId).catch(() => null);
    if (!ip || ip === c.host || !privateHost(ip)) return false;
    try {
      const info = await this.connect(ip, c.password, c.deviceId).info();
      if (info.id !== c.deviceId) return false;
    } catch {
      return false;
    }
    log.info('Neue Adresse der Heizungs-Steckdose', {host: ip});
    c.host = ip;
    this.saveConfig();
    return true;
  }
  /** Antwortet unter der Adresse die eingerichtete Steckdose? Sonst neu suchen. */
  async verify(now = this.clock()) {
    const c = /** @type {HeaterConfig} */ (this.config);
    const check = async () => (await this.client().info()).id === c.deviceId;
    try {
      if (await check()) return true;
    } catch {
      // unten: neu suchen
    }
    this.dev.resolvedAt = null;
    if (await this.relocate(now)) {
      try {
        if (await check()) return true;
      } catch {
        // gemeldet unten
      }
    }
    const msg = `Unter ${c.host} antwortet nicht die Heizungs-Steckdose – es wird nicht geschaltet`;
    if (this.dev.error !== msg) log.warn(msg);
    this.dev.error = msg;
    return false;
  }
  /**
   * Aus, wenn an oder unbekannt (aus ist immer erlaubt). Nach einem gescheiterten Versuch frühestens nach 15 s
   * der nächste – dann aber immer wieder, bis es klappt.
   * @param {number} now
   */
  async ensureOff(now) {
    if (this.isOn(now) === false) return true;
    if (this.dev.offFailAt !== null && now - this.dev.offFailAt < HEATER.statusFreshMs) return false;
    const ok = await this.switchTo(false, now);
    this.dev.offFailAt = ok ? null : now;
    return ok;
  }
  /**
   * Schalten: Geräte-ID prüfen, ein nur aus frisch gelesenem Zustand und immer mit Rückfall-Timer.
   * @param {boolean} on
   * @param {number} [now]
   * @param {number} [toggleAfter]
   */
  async switchTo(on, now = this.clock(), toggleAfter = HEATER.toggleAfterS) {
    if (on && this.isOn(now) === null) {
      this.dev.error = 'Zustand der Steckdose unbekannt – es wird nicht eingeschaltet';
      return false;
    }
    if (!(await this.verify(now))) return false;
    try {
      const r = await this.client().set(on, on ? toggleAfter : null);
      this.lastWasOn = typeof r?.wasOn === 'boolean' ? r.wasOn : null;
    } catch (e) {
      this.dev.error = /** @type {Error} */ (e).message;
      log.warn('Schalten fehlgeschlagen', {an: on, fehler: this.dev.error});
      return false;
    }
    this.integrate(now);
    const st = this.dev.status;
    this.dev.status = st
      ? {...st, output: on, apower: on ? st.apower : 0}
      : {
          output: on,
          apower: null,
          voltage: null,
          energyWh: null,
          tempC: null,
          errors: [],
          timerStartedAt: null,
          timerDuration: null,
        };
    this.dev.at = now;
    this.dev.error = null;
    if (this.session) {
      this.session.lastRenewAt = on ? now : null;
      this.session.expectOn = on;
      if (!on) this.session.lowSince = null;
    }
    return true;
  }
  /**
   * Vor dem Heizbeginn: Steht im Shelly „nach Stromausfall aus“ und kein Auto-Ein? Sonst setzen; klappt das
   * nicht, wird nicht geheizt (sonst käme die Heizung nach einem Stromausfall ohne Timer wieder an).
   * @param {number} now
   * retry: Steckdose gerade nicht erreichbar (später nochmal), sonst ist das Ergebnis endgültig.
   * @returns {Promise<{ok: boolean, retry: boolean, text: string | null}>}
   */
  async safeConfig(now) {
    const retry = () => {
      this.dev.at = null; // Zustand unbekannt, bis sie wieder antwortet
      this.dev.failSince ??= now;
      return {ok: false, retry: true, text: this.dev.error};
    };
    if (!(await this.verify(now))) return retry();
    try {
      const conf = /** @type {any} */ (await this.client().getConfig());
      if (conf?.initial_state === 'off' && conf?.auto_on !== true)
        return {ok: true, retry: false, text: null};
    } catch (e) {
      if (/** @type {any} */ (e)?.code === 'unreachable') {
        this.dev.error = /** @type {Error} */ (e).message;
        return retry();
      }
      // sonst unten neu setzen
    }
    return {...(await this.applyDeviceConfig()), retry: false};
  }
  /**
   * Uhr zurückgesprungen (z. B. NTP-Korrektur): Zeitstempel aus der „Zukunft“ würden Abfragen, Erneuern und
   * Schalten blockieren. Sie werden auf jetzt gesetzt; der Zustand wird sofort neu gelesen.
   * @param {number} now
   */
  rewind(now) {
    const back = this.lastNow !== null && now < this.lastNow - 2000;
    this.lastNow = now;
    if (!back) return;
    log.warn('Uhr ist zurückgesprungen – Zeiten der Heizung neu gesetzt');
    const clamp = (/** @type {number | null} */ v) => (v !== null && v > now ? now : v);
    const d = this.dev;
    d.triedAt = null;
    d.at = null;
    d.offFailAt = null;
    d.resolvedAt = null;
    d.failSince = clamp(d.failSince);
    const s = this.session;
    if (!s) return;
    s.lastRenewAt = null;
    s.lastSwitchAt = clamp(s.lastSwitchAt);
    s.lowSince = clamp(s.lowSince);
    s.roomBadSince = clamp(s.roomBadSince);
    s.startedAt = clamp(s.startedAt);
    s.reachedAt = clamp(s.reachedAt);
    s.rideSince = clamp(s.rideSince);
    s.savedAt = now;
  }

  // --- Takt ---------------------------------------------------------------------------------------
  /**
   * Aus der 1-Hz-Schleife: merkt sich den Schnappschuss und stößt einen Schritt an (nie zwei gleichzeitig).
   * @param {any} snap
   */
  tick(snap) {
    this.snap = snap;
    if (!this.config || this.stepping) return;
    this.stepping = true;
    this.exclusive(() => this.step())
      .catch(e => log.error('Heizung', {err: e}))
      .finally(() => {
        this.stepping = false;
      });
  }
  /**
   * Gerätezugriffe nacheinander (Takt und Bedienung greifen nie gleichzeitig zu).
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  exclusive(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }
  async step(now = this.clock()) {
    if (!this.config) return;
    this.rewind(now);
    const s = this.session;
    const every = !s ? HEATER.pollIdleMs : s.startedAt === null ? HEATER.pollPlannedMs : HEATER.pollActiveMs;
    if (this.dev.triedAt === null || now - this.dev.triedAt >= every) await this.poll(now);
    if (this.session) await this.run(now);
    else await this.guardIdle(now);
  }
  /**
   * Ohne Vorheizen läuft die Heizung nie: an (beim Start, von Hand per Taste oder Shelly-App, nach einem
   * Stromausfall) → aus, mit Wiederholung, bis es klappt.
   * @param {number} now
   */
  async guardIdle(now) {
    const on = this.isOn(now);
    if (on === null) return;
    const first = !this.startChecked;
    if (!on) {
      this.startChecked = true;
      return;
    }
    if (!(await this.ensureOff(now))) return; // nächster Versuch nach 15 s
    this.startChecked = true;
    this.note(
      now,
      first
        ? 'Heizung lief beim Start ohne Vorheizen – ausgeschaltet'
        : 'Heizung lief ohne Vorheizen (Taste, Shelly-App oder Stromausfall) – ausgeschaltet',
      'warn',
    );
  }

  /** @param {number} now */
  async run(now) {
    const s = /** @type {Session} */ (this.session);
    const cfg = /** @type {HeaterConfig} */ (this.config);
    const room = roomOf(this.snap);
    const rideId = this.rideId();
    if (rideId !== null && s.rideId === null) {
      s.rideId = rideId;
      s.rideSince = now;
      this.persist(s, now);
      this.event('heizung', `Fahrt läuft – heize bis ${fmt1(s.target)} °C`);
    } else if (s.rideId !== null && rideId !== s.rideId)
      return this.end(now, 'Fahrt beendet – Heizung aus', 'info');

    if (s.startedAt === null) {
      if (s.rideId === null) {
        const rate = heatRate(this.runs, room.value).rate;
        s.plannedStart = (s.readyAt ?? now) - leadMinutes(room.value, s.target, rate) * MIN;
        if (now < s.plannedStart) return;
      }
      // Vor dem ersten Einschalten: Zustand frisch gelesen (kurzer WLAN-Aussetzer: bis zu 3 min warten) …
      if (this.isOn(now) === null) {
        if (this.dev.triedAt === null || now - this.dev.triedAt >= HEATER.pollActiveMs) await this.poll(now);
        if (this.isOn(now) === null) {
          if (this.dev.failSince !== null && now - this.dev.failSince >= HEATER.unreachableMs)
            return this.end(
              now,
              `Vorheizen nicht gestartet: ${this.dev.error ?? 'Steckdose nicht erreichbar'}`,
              'crit',
            );
          return;
        }
      }
      // … und im Shelly „nach Stromausfall aus“, kein Auto-Ein
      const safe = await this.safeConfig(now);
      if (!safe.ok) {
        const late = this.dev.failSince !== null && now - this.dev.failSince >= HEATER.unreachableMs;
        if (safe.retry && !late) return;
        return this.end(
          now,
          `Vorheizen nicht gestartet: ${safe.text ?? 'Shelly-Einstellungen nicht prüfbar'}`,
          'crit',
        );
      }
      s.startedAt = now;
      s.startC = room.value;
      s.plannedStart = null;
      this.persist(s, now);
      log.info('Vorheizen beginnt', {raum: room.value, ziel: s.target});
    }

    const stop = this.safety(now, room);
    if (stop) return this.end(now, stop.message, stop.tone);

    if (!room.ok) {
      s.roomBadSince ??= now;
      if (now - s.roomBadSince >= HEATER.roomWaitMs)
        return this.end(now, 'Keine verlässliche Raumtemperatur – Vorheizen beendet', 'warn');
      // Pause zählt als Schaltung: ein flackernder Sensor schaltet die Heizung nicht im Sekundentakt
      if (this.isOn(now) !== false && (await this.ensureOff(now))) s.lastSwitchAt = now;
      return;
    }
    s.roomBadSince = null;
    const t = /** @type {number} */ (room.value);
    if (s.reachedAt === null && t >= s.target) {
      s.reachedAt = now;
      this.persist(s, now);
      if (!s.learned) this.recordReach(s, t);
      s.learned = true;
      this.event('heizung', `Warm: ${fmt1(t)} °C`);
    }
    if (s.rideId !== null) {
      if (windRequested(this.snap?.control, (s.rideSince ?? now) - 2000))
        return this.end(now, 'Lüfter läuft – Heizung für diese Fahrt aus', 'ok');
      if (t >= s.target + HEATER.rideOffAbove)
        return this.end(now, 'Warm genug – Heizung für diese Fahrt aus', 'ok');
    } else if (s.reachedAt !== null && now - s.reachedAt >= cfg.holdMinutes * MIN)
      return this.end(now, `${cfg.holdMinutes} min warm gehalten, keine Fahrt – Heizung aus`, 'info');

    const on = this.isOn(now);
    if (on === null) return; // Zustand unbekannt: nicht schalten
    if (this.switchedOffOutside(now, on))
      return this.end(
        now,
        'Steckdose wurde ausgeschaltet (Taste, Shelly-App oder Schutzabschaltung) – Vorheizen beendet',
        'warn',
      );
    const want = wantHeat({room: t, target: s.target, on, reached: s.reachedAt !== null});
    if (want !== on) {
      if (
        (s.lastSwitchAt === null || now - s.lastSwitchAt >= HEATER.minSwitchMs) &&
        (await this.switchTo(want, now))
      )
        s.lastSwitchAt = now;
    } else if (on && (s.lastRenewAt === null || now - s.lastRenewAt >= HEATER.renewMs)) {
      // Rückfall-Timer erneuern – vorher frisch lesen: hat jemand oder der Shelly selbst ausgeschaltet, nicht
      // wieder einschalten. War sie beim Erneuern doch schon aus (was_on), sofort aus und Ende.
      const st = this.dev.at === now ? this.dev.status : await this.poll(now);
      if (!st) return;
      const again = this.safety(now, room);
      if (again) return this.end(now, again.message, again.tone);
      if (this.switchedOffOutside(now, st.output))
        return this.end(
          now,
          'Steckdose wurde ausgeschaltet (Taste, Shelly-App oder Schutzabschaltung) – Vorheizen beendet',
          'warn',
        );
      if (!st.output) return;
      if ((await this.switchTo(true, now)) && this.lastWasOn === false)
        return this.end(
          now,
          'Steckdose wurde ausgeschaltet (Taste, Shelly-App oder Schutzabschaltung) – Vorheizen beendet',
          'warn',
        );
    }
    if (now - s.savedAt >= MIN) this.persist(s, now);
  }
  /**
   * Aus, obwohl SMART RAD zuletzt eingeschaltet hat und der Rückfall-Timer noch läuft: von außen ausgeschaltet.
   * (Lief der Timer ab – z. B. nach einem WLAN-Ausfall –, ist „aus“ erwartet und das Vorheizen geht weiter.)
   * @param {number} now
   * @param {boolean} on
   */
  switchedOffOutside(now, on) {
    const s = /** @type {Session} */ (this.session);
    return (
      !on &&
      s.expectOn === true &&
      s.lastRenewAt !== null &&
      now - s.lastRenewAt < HEATER.toggleAfterS * 1000 - 5000
    );
  }

  /**
   * Sicherheitsgrenzen; null = alles in Ordnung.
   * @param {number} now
   * @param {{value: number | null, ok: boolean}} room
   * @returns {{message: string, tone: string} | null}
   */
  safety(now, room) {
    const s = /** @type {Session} */ (this.session);
    const cfg = /** @type {HeaterConfig} */ (this.config);
    const crit = (/** @type {string} */ message) => ({message: `Sicherheit: ${message}`, tone: 'crit'});
    if (s.startedAt !== null && now - s.startedAt >= HEATER.maxRunMs)
      return crit(`höchstens ${HEATER.maxRunMs / MIN / 60} h je Vorheizen – Heizung aus`);
    if (this.dev.failSince !== null && now - this.dev.failSince >= HEATER.unreachableMs)
      return {
        message: 'Steckdose nicht erreichbar – sie schaltet nach spätestens 10 min selbst ab',
        tone: 'warn',
      };
    if (room.value !== null && room.value >= cfg.maxRoomC)
      return crit(`Raum ${fmt1(room.value)} °C (Grenze ${fmt1(cfg.maxRoomC)} °C) – Heizung aus`);
    const st = this.dev.status;
    if (!st || this.isOn(now) === null) return null;
    if (st.errors.length) return crit(`Steckdose meldet ${st.errors.join(', ')} – Heizung aus`);
    if (st.tempC !== null && st.tempC > HEATER.plugMaxC)
      return crit(`Stecker ${Math.round(st.tempC)} °C warm – Heizung aus`);
    if (st.output && cfg.watts && st.apower !== null && st.apower > cfg.watts * HEATER.overFactor)
      return crit(`Heizung zieht ${Math.round(st.apower)} W (eingestellt ${cfg.watts} W) – Heizung aus`);
    if (st.output && (st.apower ?? 0) < HEATER.minDrawW) {
      s.lowSince ??= now;
      if (now - s.lowSince >= HEATER.noDrawMs)
        return {
          message: 'Heizung zieht keinen Strom – Schalter oder Thermostat am Heizgerät auf höchste Stufe?',
          tone: 'warn',
        };
    } else s.lowSince = null;
    return null;
  }

  /** @param {Session} s @param {number} reachC */
  recordReach(s, reachC) {
    this.db.prepare('UPDATE heater_sessions SET reach_c=? WHERE id=?').run(reachC, s.id);
    if (s.startC !== null && s.startedAt !== null && s.reachedAt !== null)
      this.runs.unshift({
        startC: s.startC,
        riseK: reachC - s.startC,
        minutes: (s.reachedAt - s.startedAt) / MIN,
      });
    this.runs.length = Math.min(this.runs.length, 30);
  }

  /**
   * Vorheizen beenden: Heizung aus (wenn sie lief oder ihr Zustand unbekannt ist), Ergebnis festhalten.
   * @param {number} now
   * @param {string} message
   * @param {string} tone
   */
  async end(now, message, tone) {
    const s = /** @type {Session} */ (this.session);
    const cfg = /** @type {HeaterConfig} */ (this.config);
    let text = message;
    // Hat das Vorheizen begonnen, immer „aus“ senden (aus ist immer erlaubt) – nie dem zwischengespeicherten
    // Zustand vertrauen. Sonst nur, wenn sie nicht sicher aus ist.
    if (s.startedAt !== null || this.isOn(now) !== false) {
      if (!(await this.switchTo(false, now)))
        text += ' · Ausschalten gescheitert – die Steckdose schaltet nach spätestens 10 min selbst ab';
    }
    const room = roomOf(this.snap).value;
    this.db
      .prepare(
        'UPDATE heater_sessions SET ended_at=?, end_c=?, wh=?, outcome=?, tone=?, workout_id=? WHERE id=?',
      )
      .run(now, room, s.wh, text, tone, s.rideId, s.id);
    this.session = null;
    this.last = {
      message: text,
      tone,
      at: now,
      wh: Math.round(s.wh),
      costEur: Math.round((s.wh / 1000) * cfg.priceEurKwh * 100) / 100,
      minutes: s.startedAt !== null ? Math.round((now - s.startedAt) / MIN) : null,
    };
    (tone === 'crit' || tone === 'warn' ? log.warn : log.info)(text);
    this.event('heizung', text);
  }
  /** @param {number} now @param {string} message @param {string} tone */
  note(now, message, tone) {
    this.last = {message, tone, at: now, wh: 0, costEur: null, minutes: null};
    (tone === 'warn' ? log.warn : log.info)(message);
  }

  // --- Bedienung (über die API) ------------------------------------------------------------------
  /**
   * Jetzt vorheizen oder „warm um“ planen. Läuft schon eines, gelten das neue Ziel und die neue Zeit.
   * @param {{targetC?: unknown, readyAt?: unknown}} body
   */
  start({targetC, readyAt} = {}) {
    return this.exclusive(async () => {
      const now = this.clock();
      const cfg = this.config;
      if (!cfg) return {ok: false, code: 409, error: 'Keine Heizung eingerichtet'};
      const s = this.session;
      const target = targetC === undefined ? (s?.target ?? cfg.targetC) : settingValue('targetC', targetC);
      if (target === null) return {ok: false, code: 400, error: 'Ziel zwischen 8 und 22 °C'};
      // readyAt fehlt: Zeit unverändert (nur das Ziel ändert sich); null: sofort; Zahl: warm um
      let ready = readyAt === undefined && s && s.startedAt === null ? s.readyAt : null;
      if (readyAt !== undefined && readyAt !== null) {
        if (
          typeof readyAt !== 'number' ||
          !Number.isFinite(readyAt) ||
          readyAt <= now ||
          readyAt > now + HEATER.planMaxMs
        )
          return {ok: false, code: 400, error: 'Uhrzeit muss in den nächsten 24 Stunden liegen'};
        ready = Math.round(readyAt);
      }
      const room = roomOf(this.snap);
      if (ready === null && !room.ok && !(s && s.startedAt !== null))
        return {ok: false, code: 409, error: 'Keine verlässliche Raumtemperatur – Vorheizen nicht möglich'};
      if (s) {
        // Höheres Ziel nach „warm“: Haltezeit beginnt neu, sobald das neue Ziel erreicht ist
        if (s.reachedAt !== null && target > s.target && (room.value === null || room.value < target))
          s.reachedAt = null;
        s.target = target;
        if (s.startedAt === null) s.readyAt = ready;
        this.persist(s, now);
      } else {
        const status = await this.poll(now);
        if (ready === null && !status)
          return {ok: false, code: 503, error: this.dev.error ?? 'Steckdose nicht erreichbar'};
        const r = this.db
          .prepare('INSERT INTO heater_sessions(created_at, ready_at, target_c) VALUES(?,?,?)')
          .run(now, ready, target);
        this.session = {
          id: Number(r.lastInsertRowid),
          target,
          readyAt: ready,
          plannedStart: null,
          startedAt: null,
          startC: null,
          reachedAt: null,
          rideId: null,
          rideSince: null,
          wh: 0,
          lastSwitchAt: null,
          lastRenewAt: null,
          lowSince: null,
          roomBadSince: null,
          savedAt: now,
          expectOn: null,
          learned: false,
        };
        this.last = null;
        log.info(ready === null ? 'Vorheizen gestartet' : 'Vorheizen geplant', {ziel: target, warmUm: ready});
      }
      await this.run(now);
      // Gleich wieder beendet (z. B. Shelly-Einstellungen nicht setzbar): als Fehler melden
      if (!this.session)
        return {ok: false, code: 409, error: this.last?.message ?? 'Vorheizen beendet', heater: this.view()};
      return {ok: true, heater: this.view()};
    });
  }

  /** Vorheizen beenden (Heizung aus). */
  stop() {
    return this.exclusive(async () => {
      if (!this.session) return {ok: true, heater: this.view()};
      const now = this.clock();
      if (this.isOn(now) === null) await this.poll(now);
      await this.end(now, 'Vorheizen beendet', 'info');
      return {ok: true, heater: this.view()};
    });
  }

  /** Probe: kurz einschalten (mit 30-s-Rückfall), Leistung messen, wieder aus. */
  test() {
    return this.exclusive(async () => {
      if (!this.config) return {ok: false, code: 409, error: 'Keine Heizung eingerichtet'};
      if (this.session) return {ok: false, code: 409, error: 'Während des Vorheizens nicht möglich'};
      const t0 = this.clock();
      const status = await this.poll(t0);
      if (!status) return {ok: false, code: 503, error: this.dev.error ?? 'Steckdose nicht erreichbar'};
      if (!(await this.switchTo(true, t0, HEATER.testToggleS)))
        return {ok: false, code: 503, error: this.dev.error ?? 'Einschalten fehlgeschlagen'};
      let watts = 0;
      try {
        for (let waited = 0; waited < HEATER.testMs; waited += 2000) {
          await this.sleep(2000);
          const st = await this.poll();
          watts = Math.max(watts, st?.output ? (st.apower ?? 0) : 0);
          if (watts >= HEATER.testMinW && waited >= 4000) break;
        }
      } finally {
        if (!(await this.switchTo(false)))
          log.warn('Probe: Ausschalten fehlgeschlagen – Rückfall-Timer schaltet nach 30 s ab');
      }
      const ok = watts >= HEATER.testMinW;
      const w = Math.round(watts);
      log.info('Probe der Heizung', {watt: w});
      return {
        ok: true,
        result: {
          ok,
          watts: w,
          text: ok
            ? `Heizung zieht ${w} W – Steckdose und Heizung arbeiten zusammen`
            : `Nur ${w} W – Schalter oder Thermostat am Heizgerät auf an?`,
        },
      };
    });
  }

  /**
   * Gerät unter einer Adresse lesen (nur lesen, nie schalten).
   * @param {unknown} host
   * @param {string | null} [password]
   */
  async probe(host, password = null) {
    if (typeof host !== 'string' || !privateHost(host))
      return {ok: false, code: 400, error: 'Adresse im eigenen Netz angeben (z. B. 192.168.1.50)'};
    const pw = password ?? (this.config && this.config.host === host ? this.config.password : null);
    const c = this.connect(host, pw);
    try {
      const info = await c.info();
      /** @type {import('./shelly.js').SwitchStatus | null} */
      let status = null;
      let statusError = null;
      try {
        status = await c.status();
      } catch (e) {
        statusError = /** @type {Error} */ (e).message;
      }
      return {ok: true, device: deviceRow(host, info, status, statusError, this.config?.deviceId ?? null)};
    } catch (e) {
      return {ok: false, code: 502, error: /** @type {Error} */ (e).message};
    }
  }

  /** Shellys im Netz per mDNS (nur lesen). */
  async discover() {
    let found = [];
    try {
      found = await this.browse();
    } catch (e) {
      return {ok: false, code: 503, error: `Suche nicht möglich: ${/** @type {Error} */ (e).message}`};
    }
    const rows = await Promise.all(
      found
        .filter(f => f.address)
        .slice(0, 20)
        .map(async f => {
          const host = /** @type {string} */ (f.address) + (f.port && f.port !== 80 ? `:${f.port}` : '');
          const r = await this.probe(host);
          return r.ok ? r.device : null;
        }),
    );
    return {ok: true, devices: rows.filter(Boolean)};
  }

  /**
   * Steckdose als Heizung übernehmen. Nur ein ausgeschaltetes Gerät (schützt Steckdosen, die gerade etwas
   * versorgen); die Geräte-ID muss zur Auswahl passen.
   * @param {{host?: unknown, deviceId?: unknown, password?: unknown, watts?: unknown}} body
   */
  setup({host, deviceId, password, watts} = {}) {
    return this.exclusive(async () => {
      if (this.session) return {ok: false, code: 409, error: 'Während des Vorheizens nicht möglich'};
      if (typeof deviceId !== 'string') return {ok: false, code: 400, error: 'Gerät fehlt'};
      if (
        password !== undefined &&
        password !== null &&
        (typeof password !== 'string' || password.length > 100)
      )
        return {ok: false, code: 400, error: 'Ungültiges Passwort'};
      const w = watts === undefined || watts === null ? null : settingValue('watts', watts);
      if (watts !== undefined && watts !== null && w === null)
        return {ok: false, code: 400, error: 'Heizleistung zwischen 100 und 2500 W'};
      const prevPw = this.config?.deviceId === deviceId ? this.config.password : null;
      const pw = typeof password === 'string' && password ? password : prevPw;
      const p = await this.probe(host, pw);
      if (!p.ok) return p;
      const d = /** @type {ReturnType<typeof deviceRow>} */ (p.device);
      if (d.id !== deviceId)
        return {ok: false, code: 409, error: 'Unter dieser Adresse antwortet ein anderes Gerät'};
      if (d.statusError) return {ok: false, code: 409, error: d.statusError};
      if (d.on !== false)
        return {
          ok: false,
          code: 409,
          error: 'Die Steckdose ist gerade an. Bitte erst in der Shelly-App ausschalten, dann übernehmen.',
        };
      const prev = this.config;
      const S = HEATER_SETTINGS;
      this.config = {
        deviceId: d.id,
        host: /** @type {string} */ (host),
        name: d.name,
        model: d.model,
        password: pw,
        watts: w ?? (prev?.deviceId === d.id ? prev.watts : null),
        targetC: prev?.targetC ?? S.targetC.def,
        holdMinutes: prev?.holdMinutes ?? S.holdMinutes.def,
        maxRoomC: prev?.maxRoomC ?? S.maxRoomC.def,
        priceEurKwh: prev?.priceEurKwh ?? S.priceEurKwh.def,
      };
      this.saveConfig();
      this.dev = freshDev();
      this.startChecked = true; // eben ausgeschaltet vorgefunden
      const applied = await this.applyDeviceConfig();
      log.info('Heizungs-Steckdose eingerichtet', {geraet: d.id, host});
      if (!applied.ok)
        applied.text = `${applied.text} – Vorheizen startet erst, wenn „nach Stromausfall aus“ im Shelly gesetzt ist`;
      return {ok: true, applied, heater: this.info()};
    });
  }

  /**
   * Im Shelly: nach Stromausfall aus, kein Auto-Ein (sonst schaltete er nach dem Rückfall-Timer selbst wieder ein),
   * Leistungsgrenze passend zur Heizung (ohne Heizleistung: Standard des Shelly).
   * @returns {Promise<{ok: boolean, text: string | null}>}
   */
  async applyDeviceConfig() {
    const c = /** @type {HeaterConfig} */ (this.config);
    const limit = c.watts ? Math.min(HEATER.plugLimitW, Math.round(c.watts * HEATER.limitFactor)) : null;
    if (!(await this.verify())) return {ok: false, text: this.dev.error};
    try {
      await this.client().setConfig({initial_state: 'off', auto_on: false, power_limit: limit});
      return {
        ok: true,
        text: `Im Shelly gesetzt: nach Stromausfall aus${limit ? `, Leistungsgrenze ${limit} W` : ''}`,
      };
    } catch (e) {
      try {
        await this.client().setConfig({initial_state: 'off', auto_on: false});
        return {
          ok: true,
          text: 'Im Shelly gesetzt: nach Stromausfall aus (Leistungsgrenze nicht unterstützt)',
        };
      } catch {
        return {ok: false, text: `Shelly-Einstellungen nicht gesetzt: ${/** @type {Error} */ (e).message}`};
      }
    }
  }

  /**
   * Ziel, Haltezeit, Raumgrenze, Strompreis, Heizleistung, Passwort.
   * @param {Record<string, unknown>} body
   */
  updateSettings(body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
    return this.exclusive(async () => {
      const c = this.config;
      if (!c) return {ok: false, code: 409, error: 'Keine Heizung eingerichtet'};
      /** @type {Partial<HeaterConfig>} */
      const next = {};
      for (const key of /** @type {(keyof typeof HEATER_SETTINGS)[]} */ (Object.keys(HEATER_SETTINGS))) {
        if (!(key in body)) continue;
        const v = body[key];
        if (key === 'watts' && v === null) {
          next.watts = null;
          continue;
        }
        const ok = settingValue(key, v);
        if (ok === null) {
          const s = HEATER_SETTINGS[key];
          return {ok: false, code: 400, error: `${key}: zwischen ${s.min} und ${s.max}`};
        }
        next[key] = ok;
      }
      if ('password' in body) {
        const pw = body.password;
        if (pw !== null && (typeof pw !== 'string' || pw.length > 100))
          return {ok: false, code: 400, error: 'Ungültiges Passwort'};
        next.password = pw || null;
      }
      const wattsChanged = 'watts' in next && next.watts !== c.watts;
      Object.assign(c, next);
      this.saveConfig();
      const applied = wattsChanged ? await this.applyDeviceConfig() : null;
      return {ok: true, applied, heater: this.info()};
    });
  }

  /** Einrichtung entfernen (die Liste der bisherigen Vorheizvorgänge bleibt). */
  remove() {
    return this.exclusive(async () => {
      if (this.session) return {ok: false, code: 409, error: 'Erst das Vorheizen beenden'};
      this.config = null;
      this.saveConfig();
      this.dev = freshDev();
      this.last = null;
      log.info('Heizung entfernt');
      return {ok: true, heater: this.info()};
    });
  }

  // --- Anzeige ------------------------------------------------------------------------------------
  /** Kompakt für den Live-Strom (jede Sekunde). */
  view() {
    const c = this.config;
    if (!c) return {configured: false};
    const now = this.clock();
    const s = this.session;
    const on = this.isOn(now);
    const room = roomOf(this.snap).value;
    const rate = heatRate(this.runs, s?.startC ?? room).rate;
    const heating = s && s.startedAt !== null && s.reachedAt === null && s.rideId === null;
    return {
      configured: true,
      name: c.name ?? 'Heizung',
      phase: !s
        ? 'off'
        : s.startedAt === null
          ? 'planned'
          : s.rideId !== null
            ? 'ride'
            : s.reachedAt !== null
              ? 'warm'
              : 'heating',
      on,
      watts: on && this.dev.status ? (this.dev.status.apower ?? null) : on === false ? 0 : null,
      room,
      target: s ? s.target : c.targetC,
      readyAt: s?.readyAt ?? null,
      startAt: s && s.startedAt === null ? s.plannedStart : null,
      warmAt: heating && room !== null ? now + (Math.max(0, s.target - room) / rate) * MIN : null,
      holdUntil: s && s.reachedAt !== null && s.rideId === null ? s.reachedAt + c.holdMinutes * MIN : null,
      startedAt: s?.startedAt ?? null,
      wh: s ? Math.round(s.wh) : null,
      costEur: s ? Math.round((s.wh / 1000) * c.priceEurKwh * 100) / 100 : null,
      paused: Boolean(s && s.roomBadSince !== null),
      error: this.dev.error,
      last: this.last,
    };
  }

  /** Alles für die Einstellungsseite (ohne Passwort). */
  info() {
    const c = this.config;
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(
          'SELECT id, created_at, started_at, ended_at, target_c, start_c, end_c, reached_at, wh, outcome, tone FROM heater_sessions WHERE ended_at IS NOT NULL ORDER BY id DESC LIMIT 8',
        )
        .all()
    );
    const rate = heatRate(this.runs, null);
    return {
      config: c
        ? {
            deviceId: c.deviceId,
            host: c.host,
            name: c.name,
            model: c.model,
            hasPassword: Boolean(c.password),
            watts: c.watts,
            targetC: c.targetC,
            holdMinutes: c.holdMinutes,
            maxRoomC: c.maxRoomC,
            priceEurKwh: c.priceEurKwh,
          }
        : null,
      limits: HEATER_SETTINGS,
      rate: {kPerMin: Math.round(rate.rate * 1000) / 1000, learned: rate.learned},
      view: this.view(),
      sessions: rows.map(r => ({
        id: r.id,
        at: r.started_at ?? r.created_at,
        endedAt: r.ended_at,
        target: r.target_c,
        startC: r.start_c,
        endC: r.end_c,
        minutes: r.started_at !== null ? Math.round((r.ended_at - r.started_at) / MIN) : null,
        reachedMinutes:
          r.reached_at !== null && r.started_at !== null
            ? Math.round((r.reached_at - r.started_at) / MIN)
            : null,
        wh: Math.round(r.wh ?? 0),
        costEur: c ? Math.round(((r.wh ?? 0) / 1000) * c.priceEurKwh * 100) / 100 : null,
        outcome: r.outcome,
        tone: r.tone,
      })),
    };
  }
}

/**
 * Was über die Steckdose bekannt ist: letzter Zustand (mit Lesezeit), letzter Fehler, Versuche.
 * @returns {{status: import('./shelly.js').SwitchStatus | null, at: number | null, triedAt: number | null, offFailAt: number | null, error: string | null, failSince: number | null, resolvedAt: number | null}}
 */
function freshDev() {
  return {
    status: null,
    at: null,
    triedAt: null,
    offFailAt: null,
    error: null,
    failSince: null,
    resolvedAt: null,
  };
}

/**
 * Zeile der Geräteliste.
 * @param {string} host
 * @param {import('./shelly.js').ShellyInfo} info
 * @param {import('./shelly.js').SwitchStatus | null} status
 * @param {string | null} statusError
 * @param {string | null} configuredId
 */
function deviceRow(host, info, status, statusError, configuredId) {
  const watts = status?.apower ?? null;
  return {
    id: info.id,
    host,
    name: info.name,
    model: info.model,
    gen: info.gen,
    authEnabled: info.authEnabled,
    on: status ? status.output : null,
    watts: watts === null ? null : Math.round(watts),
    inUse: Boolean(status && (status.output || (watts ?? 0) > 5)),
    statusError,
    configured: info.id === configuredId,
  };
}
