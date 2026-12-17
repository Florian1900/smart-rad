// @ts-check
// 4.0: Geräteprofil. Bestimmt Grundgröße, Navigation und Steuerkreuz-Bedienung:
//   phone   – Handy (hoch oder quer), Touch, Tabs unten
//   tablet  – Touch ab 600 px kurzer Seite, Tabs unten (hoch) oder Seitenleiste (quer)
//   tv      – Fire TV / Smart-TV: 1,5-fach, Sicherheitsrand, Bedienung nur mit dem Steuerkreuz
//   desktop – Maus und Tastatur
// Unter Einstellungen → Anzeige lässt sich das Profil festlegen (falls die Erkennung danebenliegt).
import {prefs} from './ui.js';

export const PROFILES = /** @type {const} */ (['phone', 'tablet', 'tv', 'desktop']);
export const PROFILE_LABELS = {
  auto: 'Automatisch',
  phone: 'Handy',
  tablet: 'Tablet',
  tv: 'Fernseher',
  desktop: 'PC',
};
const PREF = 'srad.device';

/** Fire TV (Silk meldet „AFT…“-Modelle), Android TV und gängige Smart-TV-Browser. */
const TV_UA =
  /\bAFT[A-Z0-9]+|\bFire ?TV|Android TV|\bGoogleTV|SMART-TV|SmartTV|Tizen|Web0S|webOS|BRAVIA|\bCrKey/i;

/**
 * @param {{width: number, height: number, coarse: boolean, hover: boolean, ua: string}} env
 * @returns {'phone' | 'tablet' | 'tv' | 'desktop'}
 */
export function detectProfile({width, height, coarse, hover, ua}) {
  if (TV_UA.test(ua)) return 'tv';
  const short = Math.min(width, height);
  if (coarse && !hover) return short < 600 ? 'phone' : 'tablet';
  return width < 600 ? 'phone' : 'desktop';
}

/** Aktuelles Profil (Festlegung des Nutzers oder erkannt). */
export function currentProfile() {
  const fixed = prefs.get(PREF, 'auto');
  if (PROFILES.includes(fixed)) return fixed;
  return detectProfile({
    width: window.innerWidth,
    height: window.innerHeight,
    coarse: matchMedia('(pointer: coarse)').matches,
    hover: matchMedia('(hover: hover)').matches,
    ua: navigator.userAgent,
  });
}

/** @returns {'auto' | 'phone' | 'tablet' | 'tv' | 'desktop'} */
export const profilePref = () => {
  const v = prefs.get(PREF, 'auto');
  return v === 'auto' || PROFILES.includes(v) ? v : 'auto';
};

/** @param {'auto' | 'phone' | 'tablet' | 'tv' | 'desktop'} value */
export function setProfilePref(value) {
  prefs.set(PREF, value);
  applyProfile();
}

/** Profil und Ausrichtung an <html> setzen; bei Größenänderung neu. */
export function applyProfile() {
  const root = document.documentElement;
  const p = currentProfile();
  if (root.dataset.device !== p) root.dataset.device = p;
  const o = window.innerWidth >= window.innerHeight ? 'landscape' : 'portrait';
  if (root.dataset.orient !== o) root.dataset.orient = o;
  return p;
}

export function installProfile() {
  applyProfile();
  let t = 0;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = window.setTimeout(applyProfile, 120);
  });
}
