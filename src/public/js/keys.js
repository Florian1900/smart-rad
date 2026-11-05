// @ts-check
// Tastatur und Fire-TV-Fernbedienung. Im TV-Modus erscheinen die Knöpfe erst nach einem Tastendruck.
import {$, $$} from './ui.js';

const TV_IDLE_MS = 7000;

/**
 * @param {any} app
 * @param {{views: Record<string, any>, lap: () => void, exitMode: () => void,
 *   toggleMode: (mode: 'race' | 'tv') => void}} deps
 */
export function installKeys(app, {views, lap, exitMode, toggleMode}) {
  const {state} = app;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let tvTimer = null;

  const tvFocusables = () =>
    $$('#cockpit .ck-actions button, #cockpit .ck-top button').filter(
      b => !b.hidden && !b.closest('[hidden]') && b.offsetParent !== null,
    );
  function tvWake(focus = false) {
    if (state.route.mode !== 'tv') return;
    document.body.classList.add('tv-active');
    clearTimeout(tvTimer);
    tvTimer = setTimeout(() => {
      document.body.classList.remove('tv-active');
      /** @type {HTMLElement | null} */ (document.activeElement)?.blur?.();
    }, TV_IDLE_MS);
    if (focus && !$('#cockpit').contains(document.activeElement)) tvFocusables()[0]?.focus();
  }

  document.addEventListener('pointermove', () => tvWake(false), {passive: true});
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || $('#dialog').open) return;
    const typing = /** @type {HTMLElement} */ (e.target).closest?.(
      'input,textarea,select,[contenteditable="true"]',
    );
    const mode = state.route.mode;
    if (mode === 'tv') {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        const items = tvFocusables(),
          wasActive = document.body.classList.contains('tv-active');
        tvWake(true);
        if (wasActive && items.length) {
          const i = items.indexOf(document.activeElement),
            step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
          items[(i + step + items.length) % items.length].focus();
        }
        e.preventDefault();
        return;
      }
      if (e.key === 'Enter' && !document.body.classList.contains('tv-active')) {
        tvWake(true);
        e.preventDefault();
        return;
      }
      tvWake(false);
    }
    if (typing) return;
    if (e.key === 'MediaPlayPause' && mode !== 'standard' && state.active) {
      lap();
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape' && mode !== 'standard') {
      exitMode();
      e.preventDefault();
      return;
    }
    const k = e.key.toLowerCase();
    if (k === 'l' && state.active) {
      lap();
      e.preventDefault();
    } else if (k === 'f') toggleMode('race');
    else if (k === 't') toggleMode('tv');
    else if (mode === 'standard' && /^[1-5]$/.test(e.key))
      app.navigate(`#/${Object.keys(views)[Number(e.key) - 1]}`);
  });
}
