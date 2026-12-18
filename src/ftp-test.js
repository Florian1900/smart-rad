// @ts-check
// 4.2: geführter 20-min-FTP-Test. Läuft auf dem Server im 1-Hz-Takt (nicht im Browser): Phasen, Runden
// und Ergebnis stimmen auch, wenn das Handy schläft oder der Fernseher die Seite neu lädt. Nach einem
// Server-Neustart setzt er sich aus den Ereignissen der fortgesetzten Einheit wieder zusammen.

import {TEST_FACTOR} from './ftp.js';
import {log as rootLog} from './log.js';

const log = rootLog.child('ftp-test');

/**
 * Ereignis-Art in workout_events. Details: 'start', 'abgebrochen' (vor dem Ergebnis), 'geschlossen' (Anzeige
 * nach dem Ergebnis weggeklickt), 'ergebnis <W>', 'ungültig <Grund>'.
 */
export const FTP_TEST_EVENT = 'ftp_test';
/** Fehler im Takt (Datenbank) höchstens so oft ins Log und erneut versuchen. */
const RETRY_MS = 30_000;
/** Beginnt der Test so kurz nach dem Start der Fahrt, wird Runde 1 zur ersten Phase (sonst neue Runde). */
const FRESH_RIDE_MS = 60_000;
/** Mindestens so viel der 20 min mit Leistung, sonst ist das Ergebnis ungültig. */
export const MIN_COVERAGE = 0.9;
/** Größte Lücke zwischen zwei Messpunkten, die noch als durchgehend zählt (s). */
const MAX_GAP_S = 3;

/** @typedef {{key: string, label: string, seconds: number | null, hint: string}} Phase */

/** Ablauf: 10 min einfahren, 3 × 1 min zügig (je 1 min locker dazwischen), 5 min locker, 20 min Test, ausfahren. */
export const FTP_TEST_PHASES = /** @type {readonly Phase[]} */ (
  Object.freeze([
    Object.freeze({key: 'warmup', label: 'Einfahren', seconds: 600, hint: 'Locker einrollen, Kadenz hoch'}),
    Object.freeze({
      key: 'openers',
      label: '3 × 1 min zügig',
      seconds: 360,
      hint: 'Jede volle Minute zügig, die nächste locker',
    }),
    Object.freeze({key: 'easy', label: 'Locker', seconds: 300, hint: 'Erholen – gleich beginnt der Test'}),
    Object.freeze({
      key: 'test',
      label: '20-min-Test',
      seconds: 1200,
      hint: 'So hart, wie du 20 min gleichmäßig halten kannst',
    }),
    Object.freeze({
      key: 'cooldown',
      label: 'Ausfahren',
      seconds: null,
      hint: 'Locker ausfahren, dann beenden',
    }),
  ])
);

/** Beginn jeder Phase in Sekunden ab Teststart. */
const STARTS = FTP_TEST_PHASES.reduce(
  (acc, p, i) => [...acc, i === 0 ? 0 : acc[i - 1] + /** @type {number} */ (FTP_TEST_PHASES[i - 1].seconds)],
  /** @type {number[]} */ ([]),
);
const TEST_INDEX = FTP_TEST_PHASES.findIndex(p => p.key === 'test');
const TEST_START_S = STARTS[TEST_INDEX];
const TEST_END_S = TEST_START_S + /** @type {number} */ (FTP_TEST_PHASES[TEST_INDEX].seconds);

/**
 * Zeitgewichteter Schnitt der Leistung in [from, to) und Anteil der Zeit mit Leistung.
 * @param {{at: number, power: number | null}[]} points nach Zeit geordnet
 * @param {number} from
 * @param {number} to
 */
export function windowPower(points, from, to) {
  let energy = 0,
    covered = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i],
      b = points[i + 1];
    const t0 = Math.max(a.at, from),
      t1 = Math.min(b.at, to);
    if (t1 <= t0) continue;
    if ((b.at - a.at) / 1000 > MAX_GAP_S) continue;
    if (!(typeof a.power === 'number' && Number.isFinite(a.power) && a.power >= 0)) continue;
    const pb = typeof b.power === 'number' && Number.isFinite(b.power) && b.power >= 0 ? b.power : a.power;
    // linear zwischen a und b
    const pa0 = a.power + ((pb - a.power) * (t0 - a.at)) / (b.at - a.at);
    const pa1 = a.power + ((pb - a.power) * (t1 - a.at)) / (b.at - a.at);
    energy += ((pa0 + pa1) / 2) * ((t1 - t0) / 1000);
    covered += (t1 - t0) / 1000;
  }
  const span = Math.max(0, (to - from) / 1000);
  return {avg: covered > 0 ? energy / covered : null, coverage: span > 0 ? covered / span : 0};
}

/**
 * Phase zum Zeitpunkt (Sekunden ab Teststart).
 * @param {number} elapsedS
 */
export function phaseAt(elapsedS) {
  let index = 0;
  for (let i = 0; i < STARTS.length; i++) if (elapsedS >= STARTS[i]) index = i;
  const phase = FTP_TEST_PHASES[index];
  const left =
    phase.seconds === null ? null : Math.max(0, Math.ceil(STARTS[index] + phase.seconds - elapsedS));
  // In den 3 × 1 min: gerade Minute zügig, ungerade locker.
  let sub = null;
  if (phase.key === 'openers') {
    const m = Math.floor((elapsedS - STARTS[index]) / 60);
    sub = m % 2 === 0 ? `zügig ${m / 2 + 1}/3` : 'locker';
  }
  return {index, phase, leftSeconds: left, sub};
}

/**
 * @typedef {{
 *   workoutId: number, startedAt: number, lapsDone: number,
 *   result: {testWatts: number, ftp: number} | {invalid: string} | null,
 * }} TestState
 */

export class FtpTest {
  /**
   * @param {{
   *   workouts: import('./workouts.js').WorkoutStore,
   *   snapshot?: () => any,
   * }} deps snapshot: aktuelles Telemetriebild für den Messpunkt beim Rundenwechsel
   */
  constructor({workouts, snapshot = () => null}) {
    this.workouts = workouts;
    this.snapshot = snapshot;
    /** @type {TestState | null} */
    this.state = null;
    /** Für welche Einheit schon nach einem fortzusetzenden Test gesucht wurde. */
    this.checkedId = /** @type {number | null} */ (null);
    /** Nächster Versuch nach einem Fehler (Wiederherstellen, Runde, Ergebnis) und wann zuletzt geloggt. */
    this.retryAt = 0;
  }

  /**
   * Test in der laufenden Einheit beginnen. Gleich nach dem Start wird Runde 1 zur ersten Phase, in einer
   * schon länger laufenden Fahrt beginnt eine neue Runde.
   */
  start() {
    const w = this.workouts;
    if (w.activeId === null) return {ok: false, code: 409, error: 'Kein aktives Training'};
    if (this.state && this.state.workoutId === w.activeId)
      return {ok: false, code: 409, error: 'FTP-Test läuft schon'};
    const id = w.activeId;
    const at = w.recordingNow();
    if (!w.event(FTP_TEST_EVENT, 'start'))
      return {ok: false, code: 500, error: 'FTP-Test konnte nicht gespeichert werden: Datenbankfehler'};
    this.state = {workoutId: id, startedAt: at, lapsDone: 0, result: null};
    this.checkedId = id;
    try {
      const laps = w.laps(id);
      const first = laps[0];
      if (laps.length === 1 && first && at - first.started_at < FRESH_RIDE_MS)
        w.renameFirstLap(FTP_TEST_PHASES[0].label);
      else w.lap(this.snapshot(), {label: FTP_TEST_PHASES[0].label});
    } catch (e) {
      // Der Test läuft trotzdem; nur der Rundenname fehlt.
      log.warn('Erste Runde des FTP-Tests nicht benannt', {err: e});
    }
    return {ok: true, test: this.view(at)};
  }

  /**
   * Test abbrechen (vor dem Ergebnis) oder die Ergebnis-Anzeige schließen. Die Fahrt läuft normal weiter;
   * ein schon gespeichertes Ergebnis bleibt.
   */
  cancel() {
    if (!this.state || this.state.workoutId !== this.workouts.activeId)
      return {ok: false, code: 409, error: 'Kein FTP-Test aktiv'};
    this.workouts.event(FTP_TEST_EVENT, this.state.result ? 'geschlossen' : 'abgebrochen');
    this.state = null;
    return {ok: true};
  }

  /** Nach einem Neustart: Test aus den Ereignissen der fortgesetzten Einheit wiederherstellen. */
  restore() {
    const w = this.workouts;
    const id = w.activeId;
    if (id === null) {
      this.checkedId = null;
      return;
    }
    /** @type {TestState | null} */
    let state = null;
    for (const e of w.events(id)) {
      if (e.kind !== FTP_TEST_EVENT) continue;
      if (e.detail === 'start') state = {workoutId: id, startedAt: e.at, lapsDone: 0, result: null};
      else if (e.detail === 'abgebrochen' || e.detail === 'geschlossen') state = null;
      else if (state && e.detail.startsWith('ergebnis ')) {
        const testWatts = Number(e.detail.slice(9));
        state.result = {testWatts, ftp: Math.round(testWatts * TEST_FACTOR)};
      } else if (state && e.detail.startsWith('ungültig'))
        state.result = {invalid: e.detail.slice(9) || 'ungültig'};
    }
    if (state) {
      // Schon gesetzte Phasen-Runden dieses Tests zählen (ab seinem Start; die erste Phase ist Runde 1 bzw.
      // die Runde beim Start).
      const startedAt = state.startedAt;
      const labels = w
        .laps(id)
        .filter(l => l.started_at > startedAt)
        .map(l => l.label);
      state.lapsDone = FTP_TEST_PHASES.slice(1).filter(p => labels.includes(p.label)).length;
      log.info('FTP-Test nach Neustart fortgesetzt', {workout: id});
    }
    this.state = state;
    // Erst nach Erfolg: wirft events()/laps(), wird im nächsten Versuch erneut gesucht.
    this.checkedId = id;
  }

  /**
   * Fehler im Takt: höchstens alle RETRY_MS loggen und erneut versuchen.
   * @param {string} what
   * @param {unknown} err
   * @param {number} now
   */
  failed(what, err, now) {
    this.retryAt = now + RETRY_MS;
    log.warn(what, {err});
  }

  /**
   * Im 1-Hz-Takt: Runden zu Phasenbeginn, Ergebnis nach dem Test.
   * @param {number} [now] Aufzeichnungszeit
   */
  tick(now = this.workouts.recordingNow()) {
    const w = this.workouts;
    if (w.activeId === null) {
      this.state = null;
      this.checkedId = null;
      return;
    }
    if (now < this.retryAt) return;
    if (this.checkedId !== w.activeId) {
      try {
        this.restore();
      } catch (e) {
        return this.failed('FTP-Test nicht wiederhergestellt', e, now);
      }
    }
    const s = this.state;
    if (!s || s.workoutId !== w.activeId) return;
    const elapsed = (now - s.startedAt) / 1000;
    const {index} = phaseAt(elapsed);
    while (s.lapsDone < index) {
      const next = FTP_TEST_PHASES[s.lapsDone + 1];
      try {
        const r = w.lap(this.snapshot(), {label: next.label});
        if (!r.ok) break; // z. B. < 1 s seit der letzten Runde: nächster Takt
      } catch (e) {
        return this.failed('Runde für den FTP-Test nicht gespeichert', e, now);
      }
      s.lapsDone++;
    }
    if (!s.result && elapsed >= TEST_END_S) {
      try {
        this.finish(s);
      } catch (e) {
        this.failed('FTP-Test nicht ausgewertet', e, now);
      }
    }
  }

  /**
   * Ergebnis rechnen und speichern. Erst speichern, dann anzeigen: wirft die Datenbank, bleibt der Test offen
   * und wird später erneut ausgewertet.
   * @param {TestState} s
   */
  finish(s) {
    const w = this.workouts;
    const from = s.startedAt + TEST_START_S * 1000,
      to = s.startedAt + TEST_END_S * 1000;
    const points = /** @type {{at: number, power: number | null}[]} */ (w.points(s.workoutId) ?? []).filter(
      p => p.at >= from - 5000 && p.at <= to + 5000,
    );
    const {avg, coverage} = windowPower(points, from, to);
    if (avg === null || coverage < MIN_COVERAGE) {
      const reason = `zu wenig Leistungsdaten (${Math.round(coverage * 100)} %)`;
      w.setFtpTest(s.workoutId, null);
      w.event(FTP_TEST_EVENT, `ungültig ${reason}`);
      s.result = {invalid: reason};
      return;
    }
    const testWatts = Math.round(avg);
    w.setFtpTest(s.workoutId, avg);
    w.event(FTP_TEST_EVENT, `ergebnis ${testWatts}`);
    s.result = {testWatts, ftp: Math.round(avg * TEST_FACTOR)};
    log.info('FTP-Test ausgewertet', {workout: s.workoutId, testWatts, ftp: s.result.ftp});
  }

  /**
   * Für Live-Strom und Oberfläche (null ohne Test).
   * @param {number} [now] Aufzeichnungszeit
   */
  view(now = this.workouts.recordingNow()) {
    const s = this.state;
    if (!s || s.workoutId !== this.workouts.activeId) return null;
    const elapsed = Math.max(0, (now - s.startedAt) / 1000);
    const {index, phase, leftSeconds, sub} = phaseAt(elapsed);
    const next = FTP_TEST_PHASES[index + 1] ?? null;
    return {
      key: phase.key,
      label: phase.label,
      hint: phase.hint,
      sub,
      index,
      count: FTP_TEST_PHASES.length,
      leftSeconds,
      next: next ? next.label : null,
      result: s.result,
    };
  }
}
