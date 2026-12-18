// @ts-check
// 4.2: FTP aus der eigenen Leistungskurve schätzen und daraus einen Vorschlag machen (reine Funktionen).
//
// Schätzwert = das Höchste aus drei bewährten Umrechnungen der Bestwerte der letzten 42 Tage:
//   20 min × 0,95 · 8 min × 0,90 · 60 min × 1,00
// War eine Anstrengung nicht maximal, unterschätzt ihre Umrechnung die FTP nur – das Maximum ist deshalb
// richtig. Eine SENKUNG schlägt SMART RAD nur nach einem FTP-Test vor: lockeres Fahren drückt nie die FTP.

/** Zeitraum der Schätzung. */
export const FTP_WINDOW_DAYS = 42;
/** Ohne harte Anstrengung so lange → Hinweis „FTP ungeprüft“. */
export const STALE_DAYS = 42;
/** Umrechnungen der Bestwerte (Reihenfolge = Vorrang bei gleichem Ergebnis). */
export const FTP_CONVERSIONS = Object.freeze([
  Object.freeze({seconds: 1200, factor: 0.95, label: '20 min'}),
  Object.freeze({seconds: 480, factor: 0.9, label: '8 min'}),
  Object.freeze({seconds: 3600, factor: 1, label: '60 min'}),
]);
/** Dauern, die je Einheit gespeichert werden (aufsteigend). */
export const FTP_SECONDS = Object.freeze([480, 1200, 3600]);
/** 20-min-Test: FTP = 95 % des Testschnitts. */
export const TEST_FACTOR = 0.95;
/** Unplausibel (Messfehler, Sprung im Trainer): solche Einheiten zählen nicht. */
export const MAX_5S_W = 2000;
export const MAX_8MIN_W = 700;
export const MAX_20MIN_W = 600;
/** Vorschlag erst ab dieser Abweichung: max(5 W, 2 %). */
export const MIN_CHANGE_W = 5;
export const MIN_CHANGE_SHARE = 0.02;
/** „Nicht jetzt“: erst wieder vorschlagen, wenn der Wert um so viel abweicht. */
export const RESUGGEST_W = 5;
/** Grenzen wie im Athletenprofil. */
export const FTP_MIN = 70;
export const FTP_MAX = 600;
/** Harte Anstrengung (für „ungeprüft“): Umrechnung erreicht so viel der FTP. */
export const CONFIRM_SHARE = 0.95;

const DAY = 86_400_000;

/**
 * @typedef {{seconds: number, watts: number | null, startAt?: number | null}} Effort
 * @typedef {{
 *   id: number, startedAt: number, endedAt?: number | null,
 *   bestEfforts?: Effort[] | null, ftpEfforts?: Effort[] | null,
 *   ftpTest?: number | null,
 * }} RideEfforts
 * @typedef {{
 *   watts: number, exact: number, seconds: number, label: string, effortWatts: number, factor: number,
 *   rideId: number, rideAt: number, at: number,
 * }} FtpEstimate at: Beginn der Anstrengung, rideAt: Beginn der Fahrt (für „was ist jünger“)
 * @typedef {{watts: number, testWatts: number, rideId: number, at: number}} FtpTestResult at: Beginn der Fahrt
 * @typedef {{kind: 'raise' | 'lower', source: 'estimate' | 'test', watts: number, from: number,
 *   estimate: FtpEstimate | null, test: FtpTestResult | null}} FtpProposal
 */

/** @param {unknown} v @returns {v is number} */
const finite = v => typeof v === 'number' && Number.isFinite(v);

/**
 * Bestwert einer Dauer aus den gespeicherten Werten einer Einheit.
 * @param {RideEfforts} ride
 * @param {number} seconds
 * @returns {Effort | null}
 */
export function effortOf(ride, seconds) {
  for (const list of [ride.ftpEfforts, ride.bestEfforts])
    for (const e of list ?? []) if (e?.seconds === seconds && finite(e.watts) && e.watts > 0) return e;
  return null;
}

/**
 * Zählt die Einheit? Kein 5-s-Wert über 2000 W, kein 8-min-Wert über 700 W, kein 20-min-Wert über 600 W.
 * @param {RideEfforts} ride
 */
export function plausibleRide(ride) {
  const p5 = effortOf(ride, 5)?.watts ?? 0;
  const p8 = effortOf(ride, 480)?.watts ?? 0;
  const p20 = effortOf(ride, 1200)?.watts ?? 0;
  return p5 <= MAX_5S_W && p8 <= MAX_8MIN_W && p20 <= MAX_20MIN_W;
}

/**
 * Hat die Einheit Leistungsdaten (mindestens 5 min am Stück)? Nur solche zählen für „ungeprüft“.
 * @param {RideEfforts} ride
 */
const hasPower = ride => [300, ...FTP_SECONDS].some(seconds => effortOf(ride, seconds) !== null);

/**
 * Höchste Umrechnung über alle Anstrengungen seit `since` (inklusive; maßgeblich ist der Beginn der
 * Anstrengung, nicht der Fahrt – eine Fahrt, die vor einem übernommenen Test begann, zählt ab dann).
 * @param {RideEfforts[]} rides
 * @param {{since: number}} opts
 * @returns {FtpEstimate | null}
 */
export function estimateFtp(rides, {since}) {
  /** @type {FtpEstimate | null} */
  let best = null;
  for (const ride of rides ?? []) {
    if (!finite(ride?.startedAt) || !plausibleRide(ride)) continue;
    for (const c of FTP_CONVERSIONS) {
      const e = effortOf(ride, c.seconds);
      if (!e) continue;
      const at = finite(e.startAt) ? e.startAt : ride.startedAt;
      if (at < since) continue;
      const exact = /** @type {number} */ (e.watts) * c.factor;
      if (best && exact <= best.exact) continue;
      best = {
        watts: Math.round(exact),
        exact,
        seconds: c.seconds,
        label: c.label,
        effortWatts: /** @type {number} */ (e.watts),
        factor: c.factor,
        rideId: ride.id,
        rideAt: ride.startedAt,
        at,
      };
    }
  }
  if (!best || best.watts < FTP_MIN) return null;
  return {...best, watts: Math.min(FTP_MAX, best.watts)};
}

/**
 * Jüngster gültiger 20-min-Test seit `since`. Tests aus Fahrten, die vor der letzten FTP-Änderung (`after`)
 * endeten, sind erledigt: die FTP wurde danach bewusst gesetzt.
 * @param {RideEfforts[]} rides
 * @param {{since: number, after?: number | null}} opts
 * @returns {FtpTestResult | null}
 */
export function latestTest(rides, {since, after = null}) {
  /** @type {FtpTestResult | null} */
  let out = null;
  for (const ride of rides ?? []) {
    if (!finite(ride?.ftpTest) || ride.ftpTest <= 0 || !finite(ride.startedAt) || ride.startedAt < since)
      continue;
    const end = finite(ride.endedAt) ? ride.endedAt : ride.startedAt;
    if (finite(after) && end < after) continue;
    if (ride.ftpTest > MAX_20MIN_W) continue;
    if (out && ride.startedAt <= out.at) continue;
    const watts = Math.round(ride.ftpTest * TEST_FACTOR);
    if (watts < FTP_MIN) continue;
    out = {
      watts: Math.min(FTP_MAX, watts),
      testWatts: Math.round(ride.ftpTest),
      rideId: ride.id,
      at: ride.startedAt,
    };
  }
  return out;
}

/**
 * Ab welcher Abweichung ein Vorschlag kommt.
 * @param {number} ftp
 */
export const changeThreshold = ftp => Math.max(MIN_CHANGE_W, ftp * MIN_CHANGE_SHARE);

/**
 * Vorschlag aus Schätzung und Test. Erhöhen dürfen beide, senken nur ein Test. Zuerst zählt, was jünger ist
 * (nach Beginn der Fahrt; aus derselben Fahrt der Test – ihre Bestwerte liegen immer über dem Testschnitt),
 * erst danach die Schwelle: eine ältere Fahrt überstimmt nie eine neuere, die die FTP bestätigt.
 * „Nicht jetzt“ (dismissed) unterdrückt Werte, die weniger als 5 W davon abweichen.
 * @param {{ftp: number, estimate: FtpEstimate | null, test: FtpTestResult | null, dismissed?: number | null}} input
 * @returns {FtpProposal | null}
 */
export function ftpProposal({ftp, estimate, test, dismissed = null}) {
  if (!finite(ftp)) return null;
  const threshold = changeThreshold(ftp);
  const useTest =
    test !== null && (estimate === null || estimate.rideId === test.rideId || test.at >= estimate.rideAt);
  /** @type {FtpProposal | null} */
  let pick = null;
  if (useTest && test) {
    if (Math.abs(test.watts - ftp) >= threshold)
      pick = {
        kind: test.watts > ftp ? 'raise' : 'lower',
        source: 'test',
        watts: test.watts,
        from: ftp,
        estimate,
        test,
      };
  } else if (estimate && estimate.watts - ftp >= threshold)
    pick = {kind: 'raise', source: 'estimate', watts: estimate.watts, from: ftp, estimate, test};
  if (!pick) return null;
  if (finite(dismissed) && Math.abs(pick.watts - dismissed) < RESUGGEST_W) return null;
  return pick;
}

/**
 * „FTP ungeprüft“: seit STALE_DAYS keine Anstrengung, die die FTP bestätigt (Umrechnung ≥ 95 %), obwohl
 * gefahren wurde (mindestens drei Einheiten) – und die FTP ist selbst älter als STALE_DAYS.
 * @param {{ftp: number, rides: RideEfforts[], now: number, lastChangeAt: number | null}} input
 */
export function ftpStale({ftp, rides, now, lastChangeAt}) {
  const since = now - STALE_DAYS * DAY;
  if (finite(lastChangeAt) && lastChangeAt >= since) return false;
  // Nur Fahrten mit Leistung: wer ohne Wattmessung fährt, bekommt keinen Hinweis.
  const recent = (rides ?? []).filter(r => finite(r?.startedAt) && r.startedAt >= since && hasPower(r));
  if (recent.length < 3) return false;
  const best = estimateFtp(recent, {since});
  const test = latestTest(recent, {since});
  const confirm = Math.max(best?.exact ?? 0, test?.watts ?? 0);
  return confirm < ftp * CONFIRM_SHARE;
}

/**
 * Alles für die Oberfläche: Schätzung, letzter Test, Vorschlag, „ungeprüft“.
 * @param {{ftp: number, rides: RideEfforts[], now: number, dismissed?: number | null,
 *   lastTestAcceptedAt?: number | null, lastChangeAt?: number | null}} input
 */
export function ftpStatus({
  ftp,
  rides,
  now,
  dismissed = null,
  lastTestAcceptedAt = null,
  lastChangeAt = null,
}) {
  // Nach einem übernommenen Test zählen nur Anstrengungen danach – sonst schlüge eine ältere, härtere Fahrt
  // sofort wieder das Gegenteil vor.
  const windowStart = now - FTP_WINDOW_DAYS * DAY;
  const since = finite(lastTestAcceptedAt) ? Math.max(windowStart, lastTestAcceptedAt) : windowStart;
  const estimate = estimateFtp(rides, {since});
  const test = latestTest(rides, {since, after: lastChangeAt});
  return {
    ftp,
    estimate,
    test,
    proposal: ftpProposal({ftp, estimate, test, dismissed}),
    stale: ftpStale({ftp, rides, now, lastChangeAt}),
    windowDays: FTP_WINDOW_DAYS,
  };
}
