// @ts-check
// 4.0: drei Bereiche plus Vollbild. Alte Adressen (Lesezeichen am Fire TV) leiten um.
//   #/                  Fahren
//   #/full              Vollbild-Cockpit (früher Race und TV)
//   #/history[/<id>]    Verlauf, Einheit
//   #/settings[/<page>] Einstellungen, Unterseite

/** @typedef {{area: 'ride' | 'full' | 'history' | 'settings', param: string | null}} Route */

export const AREAS = /** @type {const} */ (['ride', 'history', 'settings']);
export const AREA_LABELS = {ride: 'Fahren', full: 'Vollbild', history: 'Verlauf', settings: 'Einstellungen'};

/**
 * Hash → Bereich. Liefert redirect, wenn die Adresse veraltet ist.
 * @param {string} hash
 * @returns {Route & {redirect: string | null}}
 */
export function parseRoute(hash) {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const [head = '', param = null] = parts;
  /** @param {string} to */
  const go = to => ({...parseRoute(to), redirect: to});
  switch (head) {
    case '':
      return {area: 'ride', param: null, redirect: null};
    case 'full':
      return {area: 'full', param: null, redirect: null};
    case 'history':
      return {area: 'history', param: param && /^\d+$/.test(param) ? param : null, redirect: null};
    case 'settings':
      return {area: 'settings', param: param && /^[a-z-]+$/.test(param) ? param : null, redirect: null};
    // Adressen aus 3.x
    case 'overview':
    case 'ride':
      return go('#/');
    case 'race':
    case 'tv':
      return go('#/full');
    case 'training':
      return go(param && /^\d+$/.test(param) ? `#/history/${param}` : '#/history');
    case 'cooling':
      return go('#/settings/cooling');
    case 'system':
      return go('#/settings');
    default:
      return go('#/');
  }
}

/**
 * @param {{onRoute: (route: Route, prev: Route | null) => void}} opts
 */
export function createNav({onRoute}) {
  /** @type {Route | null} */
  let current = null;
  let lastNormal = '#/';
  function route() {
    const r = parseRoute(location.hash);
    if (r.redirect !== null && r.redirect !== location.hash) {
      history.replaceState(null, '', r.redirect);
    }
    const next = {area: r.area, param: r.param};
    const prev = current;
    current = next;
    if (next.area !== 'full') lastNormal = location.hash || '#/';
    onRoute(next, prev);
  }
  /** @param {string} hash */
  function go(hash) {
    if (location.hash !== hash) location.hash = hash;
    else route();
  }
  return {
    route,
    go,
    get current() {
      return current;
    },
    /** Zurück aus dem Vollbild an die letzte normale Seite. */
    leaveFull() {
      go(lastNormal.startsWith('#/full') ? '#/' : lastNormal);
    },
    install() {
      window.addEventListener('hashchange', route);
      route();
    },
  };
}
