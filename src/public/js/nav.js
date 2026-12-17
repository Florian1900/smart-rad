// @ts-check
// 4.0: drei Bereiche plus Vollbild. Alte Adressen (Lesezeichen am Fire TV) leiten um.
//   #/                  Fahren
//   #/full              Vollbild-Cockpit (früher Race und TV)
//   #/history[/<id>]    Verlauf, Einheit
//   #/settings[/<page>] Einstellungen, Unterseite
// Hashes ohne „#/“ (Sprungmarke #main) sind keine Adressen: die Route bleibt.
//
// Verlauf: jeder Eintrag der App trägt in history.state.srad {i, back, overlay?}. i zählt die Einträge
// (Richtung bei Zurück/Vor), back ist die Adresse des vorigen App-Eintrags (null: davor liegt eine fremde
// Seite), overlay markiert den Eintrag eines offenen Blatts oder Dialogs. So schließt Zurück (Silk und
// Android rufen history.back auf) erst das Blatt, verlässt dann das Vollbild und erst danach die App.

/** @typedef {{area: 'ride' | 'full' | 'history' | 'settings', param: string | null}} Route */
/** @typedef {{i: number, back: string | null, overlay?: string}} Entry */
/** @typedef {{close: () => void}} Overlay */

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
 * Adresse der App („#/…“, nur Buchstaben, Ziffern, „-“, „_“, „/“) – sonst ''. Für die Rückkehr nach der
 * Anmeldung: nur ein Hash, nie eine andere Seite (keine offene Weiterleitung).
 * @param {string} hash
 */
export const appHash = hash => (/^#\/[\w/-]*$/.test(hash) ? hash : '');

/**
 * @param {{onRoute: (route: Route, prev: Route | null) => void, win?: any}} opts win: Fenster (Test: Attrappe)
 */
export function createNav({onRoute, win = globalThis}) {
  const loc = win.location,
    hist = win.history;
  /** @type {Route | null} */
  let current = null;
  /** Adresse der aktuellen Route (nach Umleitung). */
  let currentHash = '#/';
  let lastNormal = '#/';
  /** i des aktuellen Eintrags (null: noch keiner gesehen). */
  /** @type {number | null} */
  let index = null;
  /** Offene Blätter/Dialoge mit eigenem Eintrag, in Öffnungsreihenfolge. */
  /** @type {Map<string, {i: number, close: () => void}>} */
  const overlays = new Map();
  let seq = 0;
  /** Eintrag, der gerade übersprungen wird (Zurück/Vor über ein schon geschlossenes Blatt). */
  /** @type {number | null} */
  let skipping = null;

  /** @returns {Entry | undefined} */
  const entry = () => hist.state?.srad;
  const hashNow = () => loc.hash || '#/';
  /** @param {Entry} e */
  const stamped = e => ({...(hist.state && typeof hist.state === 'object' ? hist.state : {}), srad: e});

  function route() {
    const raw = loc.hash;
    if (current && raw && raw !== '#' && !raw.startsWith('#/')) {
      // Sprungmarke (#main) o. Ä.: Route behalten, Adresse zurücksetzen.
      hist.replaceState(hist.state, '', currentHash);
      return;
    }
    const r = parseRoute(raw);
    if (r.redirect !== null && r.redirect !== raw) hist.replaceState(hist.state, '', r.redirect);
    const next = {area: r.area, param: r.param};
    const prev = current;
    current = next;
    currentHash = hashNow();
    if (next.area !== 'full') lastNormal = currentHash;
    onRoute(next, prev);
  }

  /** popstate und hashchange (beide können für denselben Schritt kommen): stempeln, Blätter schließen, Route. */
  function sync() {
    let e = entry();
    if (!e) {
      // Neuer Eintrag (Link, location.hash) oder erster Aufruf.
      e = {i: index === null ? 0 : index + 1, back: index === null ? null : currentHash};
      hist.replaceState(stamped(e), '');
    }
    const dir = index === null ? 0 : Math.sign(e.i - index);
    index = e.i;
    // Zurück über ein Blatt hinweg: alles schließen, was über diesem Eintrag lag.
    for (const [id, o] of [...overlays].reverse())
      if (o.i > e.i || (o.i === e.i && e.overlay !== id)) {
        overlays.delete(id);
        o.close();
      }
    // Eintrag eines schon geschlossenen Blatts: überspringen (beim Neuladen zu einem gewöhnlichen machen).
    if (e.overlay && !overlays.has(e.overlay)) {
      if (skipping === e.i) return;
      if (dir !== 0) {
        skipping = e.i;
        if (dir < 0) hist.back();
        else hist.forward();
        return;
      }
      hist.replaceState(stamped({i: e.i, back: e.back}), '');
    }
    skipping = null;
    if (!current || hashNow() !== currentHash) route();
  }

  /** @param {string} hash */
  function go(hash) {
    if (loc.hash !== hash) loc.hash = hash;
    else route();
  }

  /**
   * Aktuellen Eintrag ersetzen (kein neuer Eintrag im Verlauf).
   * @param {string} hash
   */
  function replace(hash) {
    hist.replaceState(hist.state, '', hash);
    route();
  }

  return {
    route,
    go,
    replace,
    get current() {
      return current;
    },
    /** Zurück aus dem Vollbild: über den Verlauf, wenn der vorige Eintrag aus der App stammt, sonst ersetzen. */
    leaveFull() {
      const e = entry();
      if (e && !e.overlay && e.back && !e.back.startsWith('#/full')) hist.back();
      else replace(lastNormal.startsWith('#/full') ? '#/' : lastNormal);
    },
    /**
     * Zur übergeordneten Seite (Einheit → Verlauf, Unterseite → Einstellungen): über den Verlauf, wenn sie
     * der vorige Eintrag ist, sonst ersetzen – so legt „zurück zur Liste“ keinen neuen Eintrag an.
     * @param {string} hash
     */
    up(hash) {
      const e = entry();
      if (e && !e.overlay && e.back === hash) hist.back();
      else replace(hash);
    },
    /**
     * Eigener Verlaufseintrag für ein Blatt oder einen Dialog: Zurück ruft onClose. close() nimmt den
     * Eintrag wieder heraus – erst nach dem laufenden Ereignis, denn ein Link im Blatt navigiert gleich
     * weiter (dann bleibt der Eintrag und wird später übersprungen).
     * @param {() => void} onClose
     * @returns {Overlay}
     */
    overlay(onClose) {
      const id = `o${++seq}`;
      const e = entry();
      let i;
      if (e?.overlay && !overlays.has(e.overlay)) {
        // Eintrag eines eben geschlossenen Blatts: wiederverwenden statt einen weiteren anzulegen.
        i = e.i;
        hist.replaceState(stamped({...e, overlay: id}), '');
      } else {
        i = (index ?? 0) + 1;
        hist.pushState({srad: {i, back: currentHash, overlay: id}}, '');
        index = i;
      }
      overlays.set(id, {i, close: onClose});
      return {
        close() {
          if (!overlays.delete(id)) return;
          win.setTimeout(() => {
            if (entry()?.overlay === id) hist.back();
          }, 0);
        },
      };
    },
    install() {
      win.addEventListener('popstate', sync);
      win.addEventListener('hashchange', sync);
      sync();
    },
  };
}
