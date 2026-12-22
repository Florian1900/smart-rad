// @ts-check
// 4.0: Bildschirm wach halten, solange gefahren wird. Mit HTTPS über die Wake-Lock-Schnittstelle; ohne
// (SMART RAD im LAN über http) über ein stummes, durchsichtiges Schleifenvideo – das hält den Fire-TV-
// Bildschirmschoner und das Handy-Sperren ab. Startet das Video nicht von selbst (Autoplay-Regeln),
// läuft es ab dem nächsten Tippen oder Tastendruck.
// 4.5: Das Video muss die Fläche füllen (.awake-video). Chrome hält den Bildschirm bei einem stummen Video
// nur wach, wenn es einen guten Teil des Fensters bedeckt; das 1×1-Pixel-Video von 4.0 lief, hielt aber
// nichts (an der Sperre gemessen, die Chrome beim System anmeldet). Ton wäre die Alternative, unterbräche
// am Handy aber die Musik.
// Zustandsautomat: höchstens eine Anfrage gleichzeitig; ändert sich der Wunsch, während sie läuft, wird
// danach neu entschieden (eine inzwischen ungewollte Sperre sofort freigegeben). Gibt das System die
// Sperre bei sichtbarer Seite frei (Energiesparen), wird sie neu angefordert – kam die letzte Anfrage
// gerade erst, übernimmt das Video. „video“ meldet mode erst, wenn das Video wirklich läuft. Hält nichts,
// obwohl es soll, versucht want() es alle 10 s neu, und missing meldet es (Hinweis im Vollbild).
// Wahl unter Einstellungen → Anzeige (prefs 'srad.wake', nur dieser Browser): Automatisch, Immer auf
// „Fahren“ (und im Vollbild), Nie. stayAwake() liest sie selbst – app.js fragt jede Sekunde neu.
import {prefs} from './ui.js';

/** Ohne Leistung und ohne Aufzeichnung gibt das Vollbild den Bildschirm nach 15 min frei. */
export const IDLE_MS = 15 * 60_000;
/** Gibt das System eine frische Sperre schneller wieder frei, nicht erneut anfragen, sondern Video. */
export const RETRY_MS = 10_000;
/** So lange darf das Anfordern dauern, bevor missing „wird nicht gehalten“ meldet. */
export const MISSING_MS = 4_000;
export const WAKE_PREF = 'srad.wake';
/** @typedef {'auto' | 'ride' | 'never'} WakeMode */

/**
 * Gespeicherte Wahl prüfen. 3.x speicherte true/false („auf der Fahrt-Ansicht wach halten“): true → ride.
 * @param {unknown} v
 * @returns {WakeMode}
 */
export const wakeMode = v => (v === 'ride' || v === true ? 'ride' : v === 'never' ? 'never' : 'auto');

/**
 * Soll der Bildschirm wach bleiben? Automatisch – Vollbild: bei Aufzeichnung oder bis 15 min ohne
 * Treten/Bedienung; Fahren: während einer Aufzeichnung oder wenn die Lüfter-Automatik läuft.
 * „ride“: auf Fahren und im Vollbild immer, sonst wie automatisch. „never“: nie.
 * @param {{area: string, recording: boolean, automatic: boolean, idleMs: number, mode?: WakeMode}} s
 *   mode: ohne Angabe die gespeicherte Wahl
 */
export function stayAwake({area, recording, automatic, idleMs, mode = wakeMode(prefs.get(WAKE_PREF, null))}) {
  if (mode === 'never') return false;
  if (mode === 'ride' && (area === 'ride' || area === 'full')) return true;
  if (area === 'full') return recording || idleMs < IDLE_MS;
  if (area === 'ride') return recording || automatic;
  return false;
}

/**
 * @typedef {{play: () => Promise<void>, pause: () => void, addEventListener: (type: string, fn: () => void) => void}} AwakeVideo
 * @typedef {{
 *   visible: () => boolean,
 *   wakeLock: {request: (type: 'screen') => Promise<any>} | null,
 *   video: () => AwakeVideo,
 *   onGesture: (fn: () => void) => void,
 *   now: () => number,
 * }} AwakeEnv
 */

/** @returns {AwakeEnv} */
function browserEnv() {
  const nav = /** @type {any} */ (navigator);
  return {
    visible: () => document.visibilityState === 'visible',
    wakeLock: 'wakeLock' in nav && window.isSecureContext ? nav.wakeLock : null,
    video() {
      const v = document.createElement('video');
      v.className = 'awake-video';
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      v.setAttribute('playsinline', '');
      v.setAttribute('aria-hidden', 'true');
      v.tabIndex = -1;
      // kein Streamen-/Bild-in-Bild-Knopf über dem Cockpit
      v.disableRemotePlayback = true;
      v.disablePictureInPicture = true;
      // H.264 fehlt in freien Chromium-Fassungen (Linux): dort VP8.
      v.src = v.canPlayType('video/mp4; codecs="avc1.42E01E"') ? '/media/awake.mp4' : '/media/awake.webm';
      document.body.append(v);
      return v;
    },
    // Beim Tippen zählt für den Browser erst das Loslassen als Geste; beim Aufsetzen lehnte er weiter ab.
    onGesture(fn) {
      document.addEventListener('pointerup', fn, {once: true});
      document.addEventListener('keydown', fn, {once: true});
    },
    now: () => Date.now(),
  };
}

/**
 * @param {AwakeEnv} [env] im Test: Attrappe
 * @returns {{
 *   want(on: boolean): void,
 *   refresh(): Promise<void>,
 *   readonly mode: 'lock' | 'video' | 'off',
 *   readonly method: 'lock' | 'video',
 *   readonly missing: boolean,
 * }}
 */
export function createAwake(env = browserEnv()) {
  let wanted = false;
  /** @type {any} gehaltene Sperre */
  let lock = null;
  /** Anfrage läuft; again: währenddessen geändert, danach neu entscheiden. */
  let pending = false,
    again = false;
  let lastRequestAt = -Infinity;
  /** Letzter Versuch überhaupt, und seit wann gehalten werden soll. */
  let lastTryAt = -Infinity,
    wantedSince = 0,
    lastShownAt = 0;
  /** @type {AwakeVideo | null} */
  let video = null;
  let videoWanted = false,
    playing = false,
    gestureHooked = false;

  const active = () => wanted && env.visible();
  const held = () => Boolean(lock) || (videoWanted && playing);

  function videoOn() {
    if (!video) {
      const v = (video = env.video());
      v.addEventListener('playing', () => {
        playing = true;
      });
      v.addEventListener('pause', () => {
        playing = false;
      });
    }
    videoWanted = true;
    video.play().catch(() => {
      if (gestureHooked) return;
      gestureHooked = true;
      env.onGesture(() => {
        if (!gestureHooked) return; // zweites Ereignis derselben Geste
        gestureHooked = false;
        if (videoWanted && active() && !lock) video?.play().catch(() => {});
      });
    });
  }
  function videoOff() {
    videoWanted = false;
    if (video) {
      video.pause();
      playing = false;
    }
  }
  function releaseLock() {
    const l = lock;
    lock = null;
    l?.release().catch(() => {});
  }
  /** @param {any} l */
  function onSystemRelease(l) {
    if (lock !== l) return; // selbst freigegeben
    lock = null;
    if (!active()) return; // Seite verdeckt: beim Sichtbarwerden fordert refresh() neu an
    if (env.now() - lastRequestAt < RETRY_MS) videoOn();
    else apply();
  }

  async function apply() {
    if (pending) {
      again = true;
      return;
    }
    if (!active()) {
      releaseLock();
      videoOff();
      return;
    }
    if (lock) {
      videoOff();
      return;
    }
    lastTryAt = env.now();
    if (env.wakeLock) {
      pending = true;
      lastRequestAt = env.now();
      let l = null;
      try {
        l = await env.wakeLock.request('screen');
      } catch {
        // abgelehnt (z. B. Energiesparen): Video als Rückfall
      }
      pending = false;
      if (l) {
        if (active() && !lock) {
          lock = l;
          l.addEventListener('release', () => onSystemRelease(l));
          videoOff();
        } else l.release().catch(() => {}); // inzwischen nicht mehr gewollt
      }
      if (again) {
        again = false;
        return apply();
      }
      if (lock || !active()) return;
    }
    videoOn();
  }

  return {
    want(on) {
      if (on === wanted) {
        if (active() && !held() && !pending && env.now() - lastTryAt >= RETRY_MS) apply();
        return;
      }
      wanted = on;
      wantedSince = env.now();
      apply();
    },
    refresh() {
      lastShownAt = env.now(); // Seite gerade wieder sichtbar: Frist für „missing“ neu
      return apply();
    },
    get mode() {
      return lock ? 'lock' : held() ? 'video' : 'off';
    },
    get method() {
      return env.wakeLock ? 'lock' : 'video';
    },
    /** Soll wach bleiben, wird aber nicht gehalten (z. B. wartet das Video auf ein Tippen). */
    get missing() {
      return active() && !held() && env.now() - Math.max(wantedSince, lastShownAt) >= MISSING_MS;
    },
  };
}
