// @ts-check
// Ansichten (#/overview …), Race- und TV-Cockpit, Vollbild und Bildschirm-Wachhalten.
import {$, $$, prefs} from './ui.js';

const TITLES = {
  overview: 'Übersicht',
  ride: 'Fahrt',
  training: 'Training',
  cooling: 'Kühlung',
  system: 'System',
  race: 'Race',
  tv: 'TV',
};

/**
 * @param {any} app
 * @param {{views: Record<string, any>, hud: any, frame: (reason: string) => void, schedule: () => void}} deps
 */
export function createRouter(app, {views, hud, frame, schedule}) {
  const {state} = app;
  let lastStandardHash = '#/ride';
  /** @type {any} */
  let wakeLock = null;

  function parseHash() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    const head = parts[0] ?? 'overview';
    if (head === 'race' || head === 'tv') return {view: 'ride', param: null, mode: head};
    return {view: views[head] ? head : 'overview', param: parts[1] ?? null, mode: 'standard'};
  }
  function route() {
    const next = parseHash(),
      prev = state.route;
    state.route = next;
    document.body.classList.toggle('mode-standard', next.mode === 'standard');
    document.body.classList.toggle('mode-race', next.mode === 'race');
    document.body.classList.toggle('mode-tv', next.mode === 'tv');
    $('#cockpit').hidden = next.mode === 'standard';
    if (next.mode === 'standard') {
      lastStandardHash = location.hash || '#/overview';
      for (const v of $$('[data-view]')) v.hidden = v.dataset.view !== next.view;
      for (const a of $$('[data-nav]')) {
        if (a.dataset.nav === next.view) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      }
      if (document.fullscreenElement && prev.mode !== 'standard') document.exitFullscreen?.().catch(() => {});
    } else {
      hud.showCockpit(app, next.mode);
      tryFullscreen();
    }
    document.title = `${TITLES[next.mode === 'standard' ? next.view : next.mode]} · SMART RAD`;
    if (next.mode === 'standard') {
      views[next.view].show?.(app, next.param, prev);
      if (prev.view !== next.view || prev.mode !== next.mode) {
        window.scrollTo(0, 0);
        $('#main').focus({preventScroll: true});
      }
    }
    updateWakeLock();
    schedule();
    frame('route');
  }
  function navigate(hash) {
    if (location.hash !== hash) location.hash = hash;
    else route();
  }
  function tryFullscreen() {
    if (document.fullscreenElement || !document.documentElement.requestFullscreen) return;
    document.documentElement.requestFullscreen({navigationUI: 'hide'}).catch(() => {}); // needs a user gesture; TV bookmarks may not get one
  }
  function exitMode() {
    navigate(
      lastStandardHash.startsWith('#/race') || lastStandardHash.startsWith('#/tv')
        ? '#/ride'
        : lastStandardHash,
    );
  }
  /** Zwischen Standardansicht und Race/TV umschalten (Tasten F und T). */
  function toggleMode(mode) {
    navigate(state.route.mode === mode ? lastStandardHash : `#/${mode}`);
    tryFullscreen();
  }
  // Keep the display awake while riding (secure contexts only).
  async function updateWakeLock() {
    const want =
      state.route.mode !== 'standard' ||
      (prefs.get('srad.wake', false) && (state.route.view === 'ride' || Boolean(state.active)));
    // 3.4: Ohne sicheren Kontext (HTTP im LAN) gibt es kein Wake Lock – dann einen Hinweis zeigen.
    app.state.wakeLockMissing = want && !('wakeLock' in navigator);
    try {
      if (want && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => {
          wakeLock = null;
        });
      } else if (!want && wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch {
      wakeLock = null;
    }
  }
  return {route, navigate, tryFullscreen, exitMode, toggleMode, updateWakeLock};
}
