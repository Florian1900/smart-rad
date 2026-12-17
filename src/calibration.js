// @ts-check
// 3.1: Kalibrierung der Eigenwärme-Korrektur. Ablauf: kalte Box einschalten → Sitzung starten → SMART RAD
// zeichnet alle 10 s Rohwert, korrigierten Wert und Eigenwärme auf → der Nutzer trägt ab und zu die Temperatur
// eines Thermometers daneben ein → Auswertung (Fit + Qualitätsbewertung) → Vorschau → Übernahme schreibt die
// Modellwerte auf die Sensorstation und liest sie zurück → Rückgängig stellt die vorigen Werte wieder her.
//
// Modell (wie die Firmware): Δ(t) = Δ∞·(1 − e^(−t/τ)) ab kaltem Start, roh = Raum + Δ + Offset.
// Der Raum ist zwischen zwei Referenzen linear interpoliert, so zählt jede 10-s-Messung, nicht nur die Referenzen.

/** Zahl mit deutschem Komma für Texte. @param {number} v @param {number} d */
const de = (v, d) => v.toFixed(d).replace('.', ',');

/** Aufzeichnungsabstand. */
export const RECORD_EVERY_MS = 10_000;
/** Spätestens dann endet eine vergessene Sitzung von selbst. */
export const MAX_SESSION_MS = 10 * 3600_000;
/** Raster der Zeitkonstante in Minuten (Firmware erlaubt 5–240). */
const TAU_MIN = 10,
  TAU_MAX = 180;
/** Grenzen der Firmware-Entitäten (number). */
export const LIMITS = Object.freeze({
  end: {min: 0, max: 10, step: 0.05},
  tau: {min: 5, max: 240, step: 1},
  offset: {min: -3, max: 3, step: 0.05},
});
/** Eine Referenz gehört zu einem Messpunkt, wenn er höchstens so weit entfernt liegt. */
const MATCH_MS = 90_000;
/** Lücke in der Aufzeichnung, die in der Bewertung auffällt. */
const GAP_MS = 5 * 60_000;

/**
 * @param {number} v
 * @param {{min: number, max: number, step: number}} lim
 */
export function snap(v, lim) {
  const s = Math.round(v / lim.step) * lim.step;
  return Math.min(lim.max, Math.max(lim.min, Number(s.toFixed(4))));
}

/**
 * @typedef {{at: number, raw: number | null, corrected?: number | null, selfHeat?: number | null,
 *   uptime?: number | null}} CalPoint
 * @typedef {{at: number, value: number}} CalRef
 * @typedef {{level: 'gut' | 'mittel' | 'schwach', text: string}} QualityItem
 * @typedef {object} FitResult
 * @property {boolean} ok
 * @property {string} [error]
 * @property {number} [end] Δ∞ in K
 * @property {number} [tau] τ in min
 * @property {number} [offset] Offset in K
 * @property {boolean} [offsetFitted] Offset aus den Daten (sonst 0 festgehalten)
 * @property {number} [rmse] Fehler an den Referenzen in K
 * @property {number} [rmseSeries] Fehler über alle Messpunkte zwischen den Referenzen
 * @property {number} [references] verwendete Referenzen
 * @property {number} [points] verwendete Messpunkte
 * @property {number} [durationMin]
 * @property {number} [settled] erreichter Anteil des Endwerts (0–1)
 * @property {{grade: 'gut' | 'brauchbar' | 'unzureichend', items: QualityItem[]}} [quality]
 */

/**
 * Rohwert zu einem Zeitpunkt: lineare Interpolation zwischen den nächsten Messpunkten (höchstens MATCH_MS weg).
 * @param {CalPoint[]} points nach Zeit sortiert, raw != null
 * @param {number} at
 */
export function rawAt(points, at) {
  let lo = 0,
    hi = points.length - 1;
  if (hi < 0) return null;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].at < at) lo = mid + 1;
    else hi = mid;
  }
  const b = points[lo];
  const a = lo > 0 ? points[lo - 1] : b;
  const ra = /** @type {number} */ (a.raw),
    rb = /** @type {number} */ (b.raw);
  if (a !== b && a.at <= at && b.at >= at && b.at - a.at <= 2 * MATCH_MS)
    return b.at === a.at ? ra : ra + ((at - a.at) / (b.at - a.at)) * (rb - ra);
  const da = Math.abs(a.at - at),
    db = Math.abs(b.at - at);
  if (Math.min(da, db) > MATCH_MS) return null;
  return da < db ? ra : rb;
}

/**
 * Raumtemperatur zwischen zwei Referenzen linear (außerhalb: nichts).
 * @param {CalRef[]} refs sortiert
 * @param {number} at
 */
function roomAt(refs, at) {
  for (let i = 1; i < refs.length; i++) {
    const a = refs[i - 1],
      b = refs[i];
    if (at >= a.at && at <= b.at)
      return b.at === a.at ? a.value : a.value + ((at - a.at) / (b.at - a.at)) * (b.value - a.value);
  }
  return null;
}

/**
 * Kleinste Quadrate für y = A·g + B (mit Offset) oder y = A·g (Offset 0).
 * @param {{g: number, y: number, w: number}[]} rows
 * @param {boolean} withOffset
 */
function solve(rows, withOffset) {
  let sw = 0,
    sg = 0,
    sy = 0,
    sgg = 0,
    sgy = 0;
  for (const {g, y, w} of rows) {
    sw += w;
    sg += w * g;
    sy += w * y;
    sgg += w * g * g;
    sgy += w * g * y;
  }
  if (!withOffset) return sgg > 0 ? {A: sgy / sgg, B: 0} : null;
  const det = sw * sgg - sg * sg;
  if (Math.abs(det) < 1e-9) return null;
  return {A: (sw * sgy - sg * sy) / det, B: (sgg * sy - sg * sgy) / det};
}

/**
 * Fit der Eigenwärme. startAt = Einschalten der kalten Box.
 * @param {{startAt: number, points: CalPoint[], refs: CalRef[], previous?: {end: number | null} | null}} input
 * @returns {FitResult}
 */
export function fitSelfHeat({startAt, points, refs, previous = null}) {
  const pts = points
    .filter(p => typeof p.raw === 'number' && Number.isFinite(p.raw) && p.at >= startAt)
    .sort((a, b) => a.at - b.at);
  const sorted = [...refs]
    .filter(r => Number.isFinite(r.value) && r.at >= startAt)
    .sort((a, b) => a.at - b.at);
  const usable = sorted.map(r => ({...r, raw: rawAt(pts, r.at)})).filter(r => r.raw !== null);
  if (pts.length < 6) return {ok: false, error: 'Zu wenige Messpunkte – Aufzeichnung läuft zu kurz'};
  if (usable.length < 2)
    return {
      ok: false,
      error: 'Mindestens zwei Thermometerwerte nötig (am besten zu Beginn und nach 1–2 Stunden)',
    };
  // Zeilen: Referenzen doppelt gewichtet, dazu jeder Messpunkt zwischen erster und letzter Referenz.
  const minutes = (/** @type {number} */ at) => (at - startAt) / 60_000;
  const refRows = usable.map(r => ({t: minutes(r.at), y: /** @type {number} */ (r.raw) - r.value, w: 4}));
  const seriesRows = [];
  for (const p of pts) {
    const room = roomAt(sorted, p.at);
    if (room !== null) seriesRows.push({t: minutes(p.at), y: /** @type {number} */ (p.raw) - room, w: 1});
  }
  const rows = [...refRows, ...seriesRows];
  // Offset nur schätzen, wenn eine Referenz nahe am kalten Start liegt (sonst ist er von Δ∞ nicht trennbar).
  const firstT = refRows[0].t;
  let best = null;
  for (let tau = TAU_MIN; tau <= TAU_MAX; tau++) {
    const withG = rows.map(r => ({...r, g: 1 - Math.exp(-r.t / tau)}));
    const offsetFitted = firstT <= 0.25 * tau && usable.length >= 3;
    const sol = solve(withG, offsetFitted);
    if (!sol) continue;
    const A = Math.min(LIMITS.end.max, Math.max(LIMITS.end.min, sol.A));
    const B = Math.min(LIMITS.offset.max, Math.max(LIMITS.offset.min, sol.B));
    let se = 0,
      sw = 0;
    for (const r of withG) {
      const e = r.y - (A * r.g + B);
      se += r.w * e * e;
      sw += r.w;
    }
    const score = Math.sqrt(se / sw);
    if (!best || score < best.score) best = {tau, A, B, score, offsetFitted};
  }
  if (!best) return {ok: false, error: 'Keine Lösung – Messwerte widersprüchlich'};
  const model = (/** @type {number} */ t) => best.A * (1 - Math.exp(-t / best.tau)) + best.B;
  const rmse = Math.sqrt(refRows.reduce((s, r) => s + (r.y - model(r.t)) ** 2, 0) / refRows.length);
  const rmseSeries = seriesRows.length
    ? Math.sqrt(seriesRows.reduce((s, r) => s + (r.y - model(r.t)) ** 2, 0) / seriesRows.length)
    : null;
  const durationMin = minutes(pts.at(-1)?.at ?? startAt);
  const settled = 1 - Math.exp(-durationMin / best.tau);
  /** @type {FitResult} */
  const result = {
    ok: true,
    end: snap(best.A, LIMITS.end),
    tau: snap(best.tau, LIMITS.tau),
    offset: snap(best.B, LIMITS.offset),
    offsetFitted: best.offsetFitted,
    rmse: Number(rmse.toFixed(3)),
    rmseSeries: rmseSeries === null ? undefined : Number(rmseSeries.toFixed(3)),
    references: usable.length,
    points: seriesRows.length,
    durationMin: Math.round(durationMin),
    settled: Number(settled.toFixed(2)),
  };
  result.quality = assessQuality({
    fit: result,
    points: pts,
    refs: usable,
    startAt,
    previous,
    firstY: refRows[0],
  });
  return result;
}

/**
 * Wie belastbar ist die Kalibrierung? Jeder Punkt einzeln, daraus die Gesamtnote.
 * @param {{fit: FitResult, points: CalPoint[], refs: CalRef[], startAt: number, previous: {end: number | null} | null,
 *   firstY: {t: number, y: number}}} input
 * @returns {{grade: 'gut' | 'brauchbar' | 'unzureichend', items: QualityItem[]}}
 */
export function assessQuality({fit, points, refs, startAt, previous, firstY}) {
  /** @type {QualityItem[]} */
  const items = [];
  const settled = fit.settled ?? 0;
  items.push(
    settled >= 0.9
      ? {level: 'gut', text: `Endwert erreicht (${Math.round(settled * 100)} % von Δ∞)`}
      : settled >= 0.7
        ? {
            level: 'mittel',
            text: `Endwert erst zu ${Math.round(settled * 100)} % erreicht – Δ∞ ist teils hochgerechnet`,
          }
        : {
            level: 'schwach',
            text: `Endwert nur zu ${Math.round(settled * 100)} % erreicht – länger messen (≥ ${Math.round(2.3 * (fit.tau ?? 60))} min)`,
          },
  );
  items.push(
    refs.length >= 4
      ? {level: 'gut', text: `${refs.length} Thermometerwerte`}
      : refs.length >= 3
        ? {level: 'mittel', text: `${refs.length} Thermometerwerte – 4 oder mehr sind sicherer`}
        : {level: 'schwach', text: `Nur ${refs.length} Thermometerwerte – Zeitkonstante kaum bestimmbar`},
  );
  const rmse = fit.rmse ?? Infinity;
  items.push(
    rmse <= 0.15
      ? {level: 'gut', text: `Abweichung an den Referenzen ${de(rmse, 2)} K`}
      : rmse <= 0.3
        ? {level: 'mittel', text: `Abweichung an den Referenzen ${de(rmse, 2)} K`}
        : {
            level: 'schwach',
            text: `Abweichung an den Referenzen ${de(rmse, 2)} K – Raum schwankte oder Thermometer zu weit weg?`,
          },
  );
  // Kalter Start: erste Referenz früh und Rohwert ≈ Thermometer.
  // Sensor-Offsets liegen beim SHT3x unter ~0,3 K: ein großer „Offset“ ist fast immer Restwärme beim Start.
  const coldOk = firstY.t <= 10 && Math.abs(firstY.y) <= 0.8 && Math.abs(fit.offset ?? 0) <= 0.6;
  items.push(
    coldOk
      ? {level: 'gut', text: 'Start mit kalter Box bestätigt'}
      : firstY.t > 10
        ? {
            level: 'mittel',
            text:
              'Erster Thermometerwert erst nach ' + Math.round(firstY.t) + ' min – Start kalt nicht belegt',
          }
        : {
            level: 'schwach',
            text: `Box war beim Start vermutlich schon warm (${de(firstY.y, 1)} K über dem Thermometer)`,
          },
  );
  let gaps = 0,
    restarts = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i].at - points[i - 1].at > GAP_MS) gaps++;
    const u0 = points[i - 1].uptime,
      u1 = points[i].uptime;
    if (typeof u0 === 'number' && typeof u1 === 'number' && u1 + 5 < u0) restarts++;
  }
  if (points.length && points[0].at - startAt > GAP_MS) gaps++;
  items.push(
    gaps === 0 && restarts === 0
      ? {level: 'gut', text: 'Aufzeichnung ohne Lücken und Neustarts'}
      : {
          level: 'mittel',
          text: `${gaps} Lücke(n), ${restarts} Neustart(s) der Sensorstation während der Messung`,
        },
  );
  if (typeof previous?.end === 'number' && previous.end > 0 && fit.end !== undefined) {
    const diff = Math.abs(fit.end - previous.end);
    items.push(
      diff <= 0.3
        ? {level: 'gut', text: `Passt zur bisherigen Kalibrierung (Δ∞ ${de(previous.end, 2)} K)`}
        : {
            level: 'mittel',
            text: `Weicht von der bisherigen Kalibrierung ab (Δ∞ ${de(previous.end, 2)} → ${de(fit.end, 2)} K)`,
          },
    );
  }
  const weak = items.filter(i => i.level === 'schwach').length,
    mid = items.filter(i => i.level === 'mittel').length;
  const grade = weak >= 2 || rmse > 0.5 ? 'unzureichend' : weak === 0 && mid === 0 ? 'gut' : 'brauchbar';
  return {grade, items};
}

/**
 * @typedef {{id: number, startedAt: number, endedAt: number | null, status: string, note: string,
 *   fit: FitResult | null, appliedAt: number | null, previous: CalParams | null}} CalSession
 * @typedef {{end: number | null, tau: number | null, offset: number | null, confirmed?: boolean | null}} CalParams
 * @typedef {{setNumber(name: string, value: number): Promise<boolean>,
 *   setSwitch(name: string, on: boolean): Promise<boolean>}} SensorWriter
 */

/** Sitzungen, Messpunkte und Referenzen in der Trainingsdatenbank (additive Tabellen, siehe workouts/db.js). */
export class Calibration {
  /**
   * @param {object} options
   * @param {import('node:sqlite').DatabaseSync} options.db
   * @param {import('./store.js').TelemetryStore} options.store
   * @param {SensorWriter | null} [options.sensor]
   * @param {import('./types.js').Clock} [options.clock] Wanduhr (Zeitstempel in der Datenbank)
   * @param {import('./types.js').Clock} [options.mono] Monotone Uhr für Takt und Höchstdauer (Standard:
   *   performance.now; mit eigener clock und ohne mono läuft alles über clock – für Tests)
   * @param {(ms: number) => Promise<void>} [options.sleep]
   */
  constructor({db, store, sensor = null, clock, mono, sleep = ms => new Promise(r => setTimeout(r, ms))}) {
    this.db = db;
    this.store = store;
    this.sensor = sensor;
    this.clock = clock ?? (() => Date.now());
    this.mono = mono ?? clock ?? (() => performance.now());
    this.sleep = sleep;
    /** @type {number | null} monoton: letzter Messpunkt */
    this.lastRecordAt = null;
    /** @type {{id: number, mono: number, elapsed: number} | null} Laufzeit der Sitzung, monoton fortgeschrieben */
    this.sessionClock = null;
    /** Übernahme läuft gerade (keine zweite parallel). */
    this.busy = false;
  }

  /** @returns {CalSession | null} */
  row(/** @type {any} */ r) {
    if (!r) return null;
    return {
      id: r.id,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      status: r.status,
      note: r.note,
      fit: r.fit ? JSON.parse(r.fit) : null,
      appliedAt: r.applied_at,
      previous: r.previous ? JSON.parse(r.previous) : null,
    };
  }
  active() {
    return this.row(
      this.db
        .prepare("SELECT * FROM calibration_sessions WHERE status='running' ORDER BY id DESC LIMIT 1")
        .get(),
    );
  }
  latest() {
    return this.row(this.db.prepare('SELECT * FROM calibration_sessions ORDER BY id DESC LIMIT 1').get());
  }
  /** @param {number} id */
  get(id) {
    return this.row(this.db.prepare('SELECT * FROM calibration_sessions WHERE id=?').get(id));
  }
  /** Zuletzt übernommene Kalibrierung (für den Vergleich mit einer zweiten Messreihe). */
  lastApplied() {
    return this.row(
      this.db
        // 'writing' = gesendet, aber nicht zurückgemeldet: die Werte können schon auf dem ESP stehen.
        .prepare(
          "SELECT * FROM calibration_sessions WHERE status IN ('applied','writing') ORDER BY applied_at DESC LIMIT 1",
        )
        .get(),
    );
  }

  /**
   * @param {{note?: string, startedAt?: number}} [opts] startedAt: Einschaltzeit der Box, falls vor dem Start
   * @returns {{ok: true, session: CalSession} | {ok: false, error: string}}
   */
  start({note = '', startedAt} = {}) {
    if (this.active()) return {ok: false, error: 'Es läuft schon eine Kalibrierung'};
    if (!this.store.links.sensor.connected) return {ok: false, error: 'Sensorstation nicht erreichbar'};
    if (this.store.climate().firmware === null)
      return {ok: false, error: 'Sensorstation braucht Firmware 3.0 (Rohwerte fehlen)'};
    const now = this.clock();
    const at =
      typeof startedAt === 'number' && startedAt <= now && now - startedAt <= 3600_000 ? startedAt : now;
    const id = Number(
      this.db
        .prepare("INSERT INTO calibration_sessions(started_at,status,note) VALUES(?, 'running', ?)")
        .run(at, String(note).slice(0, 200)).lastInsertRowid,
    );
    this.lastRecordAt = null;
    this.record(now);
    return {ok: true, session: /** @type {CalSession} */ (this.get(id))};
  }

  /**
   * Sekundentakt aus der Live-Schleife: alle 10 s ein Messpunkt, nach MAX_SESSION_MS automatisch auswerten.
   * @param {number} now
   */
  tick(now) {
    const s = this.active();
    if (!s) return;
    // Laufzeit: beim ersten Sehen der Sitzung aus der Wanduhr (Start steht in der Datenbank, auch über einen
    // Neustart), danach monoton – ein Uhrzeitsprung beendet die Sitzung weder zu früh noch zu spät.
    if (this.sessionClock?.id !== s.id)
      this.sessionClock = {id: s.id, mono: this.mono(), elapsed: Math.max(0, now - s.startedAt)};
    if (this.sessionClock.elapsed + (this.mono() - this.sessionClock.mono) > MAX_SESSION_MS) {
      this.stop();
      return;
    }
    if (this.lastRecordAt === null || this.mono() - this.lastRecordAt >= RECORD_EVERY_MS) this.record(now);
  }
  /** @param {number} now */
  record(now) {
    const s = this.active();
    if (!s) return;
    const c = this.store.climate(now);
    const up = this.store.raw('sensorUptime')?.value;
    this.lastRecordAt = this.mono();
    if (c.raw.value === null) return; // Lücke statt falscher Werte
    this.db
      .prepare(
        'INSERT INTO calibration_points(session_id,at,raw,corrected,self_heat,uptime) VALUES(?,?,?,?,?,?)',
      )
      .run(s.id, now, c.raw.value, c.room.value, c.selfHeat.value, typeof up === 'number' ? up : null);
  }

  /**
   * Thermometerwert eintragen (zur laufenden Sitzung).
   * @param {number} value
   */
  addReference(value) {
    const s = this.active();
    if (!s) return {ok: false, error: 'Keine laufende Kalibrierung'};
    if (!Number.isFinite(value) || value < -20 || value > 50)
      return {ok: false, error: 'Temperatur muss −20…50 °C sein'};
    const now = this.clock();
    this.record(now); // Messpunkt genau zur Referenz
    this.db
      .prepare('INSERT INTO calibration_refs(session_id,at,value) VALUES(?,?,?)')
      .run(s.id, now, Math.round(value * 100) / 100);
    return {ok: true, references: this.refs(s.id).length};
  }
  /** @param {number} id */
  removeLastReference(id) {
    const r = /** @type {any} */ (
      this.db
        .prepare('SELECT id FROM calibration_refs WHERE session_id=? ORDER BY at DESC, id DESC LIMIT 1')
        .get(id)
    );
    if (r) this.db.prepare('DELETE FROM calibration_refs WHERE id=?').run(r.id);
    return Boolean(r);
  }
  /** @param {number} id */
  refs(id) {
    return /** @type {CalRef[]} */ (
      this.db.prepare('SELECT at,value FROM calibration_refs WHERE session_id=? ORDER BY at').all(id)
    );
  }
  /** @param {number} id */
  points(id) {
    return /** @type {CalPoint[]} */ (
      this.db
        .prepare(
          'SELECT at,raw,corrected,self_heat AS selfHeat,uptime FROM calibration_points WHERE session_id=? ORDER BY at',
        )
        .all(id)
    );
  }
  /** Auswertung der laufenden oder einer beendeten Sitzung (ohne zu speichern). @param {CalSession} s */
  evaluate(s) {
    const prev = this.lastApplied();
    return fitSelfHeat({
      startAt: s.startedAt,
      points: this.points(s.id),
      refs: this.refs(s.id),
      previous: prev?.fit?.ok ? {end: prev.fit.end ?? null} : null,
    });
  }
  /** Sitzung beenden und auswerten. */
  stop() {
    const s = this.active();
    if (!s) return {ok: false, error: 'Keine laufende Kalibrierung'};
    this.record(this.clock());
    const fit = this.evaluate(s);
    this.db
      .prepare('UPDATE calibration_sessions SET ended_at=?, status=?, fit=? WHERE id=?')
      .run(this.clock(), fit.ok ? 'evaluated' : 'failed', JSON.stringify(fit), s.id);
    return {ok: true, session: this.get(s.id)};
  }
  cancel() {
    const s = this.active();
    if (!s) return {ok: false, error: 'Keine laufende Kalibrierung'};
    this.db
      .prepare("UPDATE calibration_sessions SET ended_at=?, status='cancelled' WHERE id=?")
      .run(this.clock(), s.id);
    return {ok: true};
  }

  /** Aktuelle Modellwerte der Sensorstation. @returns {CalParams} */
  current() {
    const p = this.store.climate().params;
    return {end: p.end, tau: p.tau, offset: p.offset, confirmed: p.confirmed ?? null};
  }

  /**
   * Werte schreiben und zurücklesen (die Sensorstation meldet sie per Ereignis zurück).
   * @param {CalParams} target
   * @param {{confirm: boolean}} opts
   */
  async write(target, {confirm}) {
    if (!this.sensor) throw new Error('Sensorstation nicht verfügbar');
    const names = this.store.entityMaps.sensor;
    const plan = /** @type {const} */ ([
      ['heatEnd', 'end'],
      ['heatTau', 'tau'],
      ['tempOffset', 'offset'],
    ]);
    for (const [key, field] of plan) {
      const v = target[field];
      if (typeof v === 'number') await this.sensor.setNumber(names[key].name, v);
    }
    await this.sensor.setSwitch(names.calibrationConfirmed.name, confirm);
    // Zurücklesen: bis zu 10 s auf die Ereignisse warten.
    for (let i = 0; i < 20; i++) {
      const now = this.current();
      const same = plan.every(
        ([, f]) =>
          typeof target[f] !== 'number' ||
          (typeof now[f] === 'number' &&
            Math.abs(/** @type {number} */ (now[f]) - /** @type {number} */ (target[f])) < 0.026),
      );
      if (same) return true;
      await this.sleep(500);
    }
    return false;
  }

  /** @param {number} id */
  async apply(id) {
    if (this.busy) return {ok: false, error: 'Übernahme läuft schon'};
    const s = this.get(id);
    if (!s || !s.fit?.ok) return {ok: false, error: 'Keine gültige Auswertung'};
    if (s.fit.quality?.grade === 'unzureichend')
      return {
        ok: false,
        error: 'Qualität unzureichend – bitte länger oder mit mehr Thermometerwerten messen',
      };
    if (!this.store.links.sensor.connected) return {ok: false, error: 'Sensorstation nicht erreichbar'};
    this.busy = true;
    try {
      const previous = this.current();
      const target = {end: s.fit.end ?? null, tau: s.fit.tau ?? null, offset: s.fit.offset ?? null};
      // Alten Stand VOR dem Schreiben sichern: bricht das Schreiben halb ab, bleibt „Rückgängig“ möglich.
      this.db
        .prepare("UPDATE calibration_sessions SET status='writing', applied_at=?, previous=? WHERE id=?")
        .run(this.clock(), JSON.stringify(previous), id);
      const verified = await this.write(target, {confirm: s.fit.quality?.grade === 'gut'});
      if (!verified)
        return {
          ok: false,
          error:
            'Werte gesendet, aber die Sensorstation meldet sie nicht zurück – bitte prüfen (Rückgängig ist möglich)',
        };
      this.db.prepare("UPDATE calibration_sessions SET status='applied' WHERE id=?").run(id);
      return {ok: true, applied: target, previous};
    } catch (e) {
      return {
        ok: false,
        error: `Sensorstation: ${String(/** @type {any} */ (e)?.message ?? e).slice(0, 160)}`,
      };
    } finally {
      this.busy = false;
    }
  }

  /** Letzte Übernahme rückgängig machen. */
  async undo() {
    if (this.busy) return {ok: false, error: 'Übernahme läuft gerade'};
    const s = this.lastApplied();
    if (!s?.previous) return {ok: false, error: 'Nichts zum Rückgängigmachen'};
    this.busy = true;
    try {
      // Bestätigt-Schalter wie vorher (ältere Einträge kennen ihn nicht: dann aus = vorläufig).
      const verified = await this.write(s.previous, {confirm: s.previous.confirmed === true});
      if (!verified) return {ok: false, error: 'Werte gesendet, aber nicht zurückgemeldet – bitte prüfen'};
      this.db.prepare("UPDATE calibration_sessions SET status='reverted' WHERE id=?").run(s.id);
      return {ok: true, restored: s.previous};
    } catch (e) {
      return {
        ok: false,
        error: `Sensorstation: ${String(/** @type {any} */ (e)?.message ?? e).slice(0, 160)}`,
      };
    } finally {
      this.busy = false;
    }
  }

  /**
   * Stand für die Oberfläche: laufende/letzte Sitzung, Vorschau-Fit, Messreihe (höchstens 400 Punkte).
   */
  view() {
    const s = this.active() ?? this.latest();
    if (!s) return {session: null, canUndo: Boolean(this.lastApplied()?.previous), current: this.current()};
    const pts = this.points(s.id);
    const step = Math.max(1, Math.ceil(pts.length / 400));
    return {
      session: s,
      running: s.status === 'running',
      preview: s.status === 'running' ? this.evaluate(s) : s.fit,
      points: pts.filter((_, i) => i % step === 0 || i === pts.length - 1),
      refs: this.refs(s.id),
      current: this.current(),
      canUndo: Boolean(this.lastApplied()?.previous),
    };
  }
}
