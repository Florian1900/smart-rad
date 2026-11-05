// @ts-check
// Gemeinsam für Server (src/analytics.js) und Browser (/shared/zones.js): Leistungs- und Pulszonen.

/** Obergrenzen der Leistungszonen Z1–Z6 als Anteil der FTP (7-Zonen-Modell nach Coggan). */
export const BOUNDS = [0.55, 0.75, 0.9, 1.05, 1.2, 1.5];
/** Obergrenzen der Pulszonen Z1–Z4 als Anteil der maximalen Herzfrequenz (5-Zonen-Modell). */
export const HR_BOUNDS = [0.6, 0.7, 0.8, 0.9];

/**
 * @param {number | null | undefined} value
 * @param {number | null | undefined} reference
 * @param {number[]} bounds
 * @param {boolean} allowZero true: 0 ist gültig (0 W), false: nur Werte > 0 (Puls)
 * @returns {number | null} Zone ab 1
 */
function zone(value, reference, bounds, allowZero) {
  if (typeof value !== 'number' || typeof reference !== 'number') return null;
  if (!Number.isFinite(value) || !Number.isFinite(reference) || reference <= 0) return null;
  if (allowZero ? value < 0 : value <= 0) return null;
  let z = 1;
  for (const boundary of bounds) {
    if (value / reference >= boundary) z++;
    else break;
  }
  return z;
}

/**
 * Leistungszone 1–7; 0 W ist Zone 1.
 * @param {number | null | undefined} watts
 * @param {number | null | undefined} ftp
 */
export const powerZone = (watts, ftp) => zone(watts, ftp, BOUNDS, true);

/**
 * Pulszone 1–5.
 * @param {number | null | undefined} bpm
 * @param {number | null | undefined} hrMax
 */
export const hrZone = (bpm, hrMax) => zone(bpm, hrMax, HR_BOUNDS, false);
