// @ts-check
// 4.5: Echtes Vollbild (ohne Leisten des Browsers) für das Cockpit. Der Browser erlaubt es nur auf eine Geste
// hin und nimmt es am Handy leicht wieder weg (Wischen vom Rand, Lesezeichen, Neuladen). Solange das Cockpit
// offen ist, holt deshalb das nächste Tippen es zurück. Nur Tippen: Am PC bleibt Esc eine bewusste Wahl.

/**
 * @typedef {{
 *   enabled: () => boolean,
 *   active: () => boolean,
 *   request: () => Promise<void>,
 *   exit: () => Promise<void>,
 *   onTap: (fn: () => void) => void,
 * }} FullscreenEnv
 */

/** @returns {FullscreenEnv} */
function browserEnv() {
  const el = document.documentElement;
  return {
    enabled: () => Boolean(document.fullscreenEnabled),
    active: () => Boolean(document.fullscreenElement),
    request: () => el.requestFullscreen({navigationUI: 'hide'}),
    exit: () => document.exitFullscreen(),
    // „click“ statt „pointerup“: Der Knopf unter dem Finger hat dann schon reagiert, bevor sich das Bild
    // verschiebt. „Verlassen“ soll nicht noch einmal aufs Vollbild springen.
    onTap(fn) {
      document.addEventListener('click', e => {
        const touch = /** @type {PointerEvent} */ (e).pointerType === 'touch';
        const target = /** @type {Element | null} */ (e.target);
        if (touch && !target?.closest?.('[data-k="exit"]')) fn();
      });
    },
  };
}

/**
 * @param {FullscreenEnv} [env] im Test: Attrappe
 * @returns {{want(on: boolean): void, enter(): Promise<void>}}
 */
export function createFullscreen(env = browserEnv()) {
  let wanted = false,
    pending = false;
  const leave = () => {
    if (env.active()) env.exit().catch(() => {});
  };
  async function enter() {
    if (!wanted || pending || env.active() || !env.enabled()) return;
    pending = true;
    try {
      await env.request();
    } catch {
      // ohne Geste abgelehnt: beim nächsten Tippen
    }
    pending = false;
    if (!wanted) leave(); // inzwischen verlassen
  }
  env.onTap(enter);
  return {
    want(on) {
      if (on === wanted) return;
      wanted = on;
      if (on) enter();
      else leave();
    },
    enter,
  };
}
