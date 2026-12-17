// @ts-check
// 4.0: Steuerkreuz-Navigation (Fire TV und jede Tastatur im TV-Profil). Pfeiltaste → das nächste
// bedienbare Element in dieser Richtung; Enter klickt (Browser-Standard); Escape/Zurück schließt.

/** @typedef {{x: number, y: number, w: number, h: number}} Box */

/**
 * Bestes Ziel in Pfeilrichtung: muss in der Richtung liegen; gewertet wird der Abstand in
 * Laufrichtung plus doppelt der seitliche Versatz (bleibt in der Zeile/Spalte, wenn möglich).
 * @param {Box} from
 * @param {Box[]} boxes
 * @param {'left' | 'right' | 'up' | 'down'} dir
 * @returns {number} Index oder -1
 */
export function nextIndex(from, boxes, dir) {
  const fc = {x: from.x + from.w / 2, y: from.y + from.h / 2};
  let best = -1,
    bestScore = Infinity;
  boxes.forEach((b, i) => {
    const c = {x: b.x + b.w / 2, y: b.y + b.h / 2};
    let main, side;
    if (dir === 'right' || dir === 'left') {
      main = dir === 'right' ? b.x - (from.x + from.w) : from.x - (b.x + b.w);
      if ((dir === 'right' ? c.x - fc.x : fc.x - c.x) <= 1) return;
      const overlap = Math.min(from.y + from.h, b.y + b.h) - Math.max(from.y, b.y);
      side = overlap > 0 ? 0 : Math.abs(c.y - fc.y);
    } else {
      main = dir === 'down' ? b.y - (from.y + from.h) : from.y - (b.y + b.h);
      if ((dir === 'down' ? c.y - fc.y : fc.y - c.y) <= 1) return;
      const overlap = Math.min(from.x + from.w, b.x + b.w) - Math.max(from.x, b.x);
      side = overlap > 0 ? 0 : Math.abs(c.x - fc.x);
    }
    const score = Math.max(0, main) + 2 * side;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const DIRS = /** @type {const} */ ({
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
});

/** @param {Element} e */
const visible = e => {
  const r = e.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && !e.closest('[hidden],[inert]');
};

/**
 * Bereich, in dem gesucht wird: offener Dialog, offenes Blatt oder die ganze Seite.
 * @returns {ParentNode}
 */
function scope() {
  const dialog = /** @type {HTMLDialogElement | null} */ (document.querySelector('dialog[open]'));
  return dialog ?? document.querySelector('[data-sheet][data-open="true"]') ?? document;
}

/**
 * @param {{active: () => boolean, back: () => boolean}} opts active: Steuerkreuz aktiv (TV-Profil);
 *   back: Escape/Zurück behandeln (true = erledigt)
 */
export function installSpatial({active, back}) {
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if ((e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack') && back()) {
      e.preventDefault();
      return;
    }
    const dir = DIRS[/** @type {keyof typeof DIRS} */ (e.key)];
    if (!dir || !active()) return;
    const cur = /** @type {HTMLElement | null} */ (document.activeElement);
    // In Textfeldern bleiben links/rechts beim Cursor; hoch/runter verlässt das Feld.
    if (
      cur?.matches('input:not([type=checkbox]):not([type=radio]):not([type=range]),textarea') &&
      (dir === 'left' || dir === 'right')
    )
      return;
    if (cur?.matches('input[type=range]') && (dir === 'left' || dir === 'right')) return;
    if (cur?.matches('select') && (dir === 'up' || dir === 'down')) return;
    const items = /** @type {HTMLElement[]} */ ([...scope().querySelectorAll(FOCUSABLE)]).filter(visible);
    if (!items.length) return;
    e.preventDefault();
    const inside = cur && items.includes(cur);
    if (!inside) {
      (items.find(i => i.closest('main')) ?? items[0]).focus();
      return;
    }
    const box = (/** @type {Element} */ n) => {
      const r = n.getBoundingClientRect();
      return {x: r.left, y: r.top, w: r.width, h: r.height};
    };
    const others = items.filter(i => i !== cur);
    const i = nextIndex(box(cur), others.map(box), dir);
    if (i >= 0) {
      others[i].focus();
      others[i].scrollIntoView({block: 'nearest', inline: 'nearest'});
    }
  });
}
