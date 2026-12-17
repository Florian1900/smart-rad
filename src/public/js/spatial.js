// @ts-check
// 4.0: Steuerkreuz-Navigation (Fire TV und jede Tastatur im TV-Profil). Pfeiltaste → das nächste
// bedienbare Element in dieser Richtung, aber nur im Richtungskegel und nur, was im Bild liegt (oder mit
// einem Scrollschritt hineinkommt). Liegt dort nichts, scrollt die Taste selbst um 60 % der Höhe – so
// bleibt auch Text unter dem letzten Knopf erreichbar. Enter klickt (Browser-Standard); Kästchen,
// Schalter, Auswahlknöpfe und <summary> schaltet Enter selbst um, <select> öffnet es. Escape/Zurück
// schließt. Die Rechnung (nextIndex, inReach, plan) ist rein und in node getestet.

/** @typedef {{x: number, y: number, w: number, h: number}} Box */
/** @typedef {'left' | 'right' | 'up' | 'down'} Dir */
/** @typedef {{focus: number} | {scroll: number} | null} Plan */

/** Anteil der sichtbaren Höhe (bzw. Breite), um den ohne Ziel gescrollt wird. */
export const SCROLL_SHARE = 0.6;

/** @param {Dir} dir */
const vertical = dir => dir === 'up' || dir === 'down';

/**
 * Bestes Ziel in Pfeilrichtung: die Mitte muss in der Richtung liegen; gewertet wird der Abstand in
 * Laufrichtung plus doppelt der seitliche Versatz (bleibt in der Zeile/Spalte, wenn möglich).
 * Richtungskegel: der seitliche Abstand der Kanten darf höchstens halb so groß sein wie der Abstand in
 * Laufrichtung (≈ 27°) – sonst springt „links“ aus der Seitenmitte bis aufs Logo.
 * @param {Box} from
 * @param {Box[]} boxes
 * @param {Dir} dir
 * @param {{cone?: boolean}} [opts] cone: false = ganze Halbebene (Rückfall am Seitenende für hoch/runter)
 * @returns {number} Index oder -1
 */
export function nextIndex(from, boxes, dir, {cone = true} = {}) {
  const fc = {x: from.x + from.w / 2, y: from.y + from.h / 2};
  let best = -1,
    bestScore = Infinity;
  boxes.forEach((b, i) => {
    const c = {x: b.x + b.w / 2, y: b.y + b.h / 2};
    let main, side, overlap;
    if (dir === 'right' || dir === 'left') {
      main = dir === 'right' ? b.x - (from.x + from.w) : from.x - (b.x + b.w);
      if ((dir === 'right' ? c.x - fc.x : fc.x - c.x) <= 1) return;
      overlap = Math.min(from.y + from.h, b.y + b.h) - Math.max(from.y, b.y);
      side = overlap > 0 ? 0 : Math.abs(c.y - fc.y);
    } else {
      main = dir === 'down' ? b.y - (from.y + from.h) : from.y - (b.y + b.h);
      if ((dir === 'down' ? c.y - fc.y : fc.y - c.y) <= 1) return;
      overlap = Math.min(from.x + from.w, b.x + b.w) - Math.max(from.x, b.x);
      side = overlap > 0 ? 0 : Math.abs(c.x - fc.x);
    }
    if (cone && 2 * Math.max(0, -overlap) > Math.max(0, main)) return;
    const score = Math.max(0, main) + 2 * side;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}

/**
 * Erreichbar, ohne Inhalt zu überspringen: quer zur Laufrichtung sichtbar, in Laufrichtung im Bild oder
 * höchstens `reach` px dahinter (scrollIntoView holt es dann mit weniger als einer Bildhöhe ins Bild).
 * @param {Box} b
 * @param {Dir} dir
 * @param {Box} view sichtbarer Ausschnitt
 * @param {number} reach
 */
export function inReach(b, dir, view, reach) {
  const vx2 = view.x + view.w,
    vy2 = view.y + view.h;
  if (vertical(dir) ? !(b.x < vx2 && b.x + b.w > view.x) : !(b.y < vy2 && b.y + b.h > view.y)) return false;
  switch (dir) {
    case 'down':
      return b.y + b.h > view.y && (b.y < vy2 || b.y + b.h <= vy2 + reach);
    case 'up':
      return b.y < vy2 && (b.y + b.h > view.y || b.y >= view.y - reach);
    case 'right':
      return b.x + b.w > view.x && (b.x < vx2 || b.x + b.w <= vx2 + reach);
    default:
      return b.x < vx2 && (b.x + b.w > view.x || b.x >= view.x - reach);
  }
}

/**
 * Was eine Pfeiltaste tut: ein Ziel fokussieren oder selbst scrollen. Reihenfolge: Ziel im Kegel (im Bild
 * oder einen Scrollschritt dahinter); bei hoch/runter auch ein schräges Ziel, das schon im Bild ist (etwa
 * die Tabs); sonst um 60 % scrollen; am Ende nichts tun.
 * @param {Box} from Element mit Fokus
 * @param {Array<Box & {outer?: boolean}>} boxes Kandidaten; outer: liegt außerhalb des Scrollbereichs
 *   des Fokus (scrollt nicht mit) – zählt nur, wenn es auf dem Bildschirm liegt
 * @param {Dir} dir
 * @param {{view: Box, screen?: Box, room: number}} env view: sichtbarer Teil des Scrollbereichs;
 *   screen: Bildschirm; room: wie weit (px) sich der Bereich in Pfeilrichtung noch scrollen lässt
 * @returns {Plan} focus: Index in boxes; scroll: Betrag in px (negativ: hoch/links); null: nichts tun
 */
export function plan(from, boxes, dir, {view, screen = view, room}) {
  const size = vertical(dir) ? view.h : view.w;
  const step = room >= 1 ? Math.min(room, Math.round(size * SCROLL_SHARE)) : 0;
  /** @param {boolean} cone @param {number} reach */
  const pick = (cone, reach) => {
    const idx = boxes
      .map((b, i) => ((b.outer ? inReach(b, dir, screen, 0) : inReach(b, dir, view, reach)) ? i : -1))
      .filter(i => i >= 0);
    const j = nextIndex(
      from,
      idx.map(i => boxes[i]),
      dir,
      {cone},
    );
    return j < 0 ? -1 : idx[j];
  };
  const i = pick(true, step);
  if (i >= 0) return {focus: i};
  // Links/rechts nie aus dem Kegel (sonst Sprung aufs Logo); hoch/runter schräg, wenn es schon zu sehen ist.
  const j = vertical(dir) ? pick(false, 0) : -1;
  if (j >= 0) return {focus: j};
  if (step > 0) return {scroll: dir === 'up' || dir === 'left' ? -step : step};
  return null;
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';
const TEXT = 'input:not([type=checkbox]):not([type=radio]):not([type=range]),textarea';
const DIRS = /** @type {const} */ ({
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
});

/** @param {Element} n @returns {Box} */
const box = n => {
  const r = n.getBoundingClientRect();
  return {x: r.left, y: r.top, w: r.width, h: r.height};
};
/** @param {Box} a @param {Box} b */
const intersects = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const screenBox = () => ({x: 0, y: 0, w: window.innerWidth, h: window.innerHeight});

/**
 * Bedienbar und sichtbar: nicht leer, nicht versteckt/inert, nicht nur für Bildschirmleser (1 px),
 * nicht links/oberhalb der Seite geparkt (Sprunglink bei left:-999px), nicht unsichtbar/durchsichtig.
 * @param {Element} e
 */
function shown(e) {
  const r = e.getBoundingClientRect();
  if (r.width <= 1 || r.height <= 1 || e.closest('[hidden],[inert]')) return false;
  if (r.right + window.scrollX <= 0 || r.bottom + window.scrollY <= 0) return false;
  const check = /** @type {any} */ (e).checkVisibility;
  return typeof check !== 'function'
    ? true
    : check.call(e, {
        checkOpacity: true,
        checkVisibilityCSS: true,
        opacityProperty: true,
        visibilityProperty: true,
      });
}

/**
 * Bereich, in dem gesucht wird: offener Dialog, offenes Blatt oder die ganze Seite.
 * @returns {ParentNode}
 */
function scope() {
  const dialog = /** @type {HTMLDialogElement | null} */ (document.querySelector('dialog[open]'));
  return dialog ?? document.querySelector('[data-sheet][data-open="true"]') ?? document;
}

/**
 * Nächster Vorfahr, der sich in dieser Achse scrollen lässt; sonst die Seite. Innerhalb eines Blatts oder
 * Dialogs (stop) endet die Suche dort – die Seite dahinter scrollt nicht mit (null).
 * @param {Element} el
 * @param {boolean} vert
 * @param {Element | null} stop
 * @returns {Element | null}
 */
function scrollerOf(el, vert, stop) {
  for (
    let n = el.parentElement;
    n && n !== document.body && n !== document.documentElement;
    n = n.parentElement
  ) {
    const over = vert ? n.scrollHeight - n.clientHeight : n.scrollWidth - n.clientWidth;
    if (over > 1) {
      const o = getComputedStyle(n)[vert ? 'overflowY' : 'overflowX'];
      if (o === 'auto' || o === 'scroll') return n;
    }
    if (n === stop) return null;
  }
  return stop ? null : document.scrollingElement;
}

/**
 * Sichtbarer Ausschnitt und Scrollreserve eines Bereichs in Pfeilrichtung.
 * @param {Element | null} sc
 * @param {Dir} dir
 */
function frame(sc, dir) {
  const screen = screenBox();
  if (!sc) return {view: screen, screen, room: 0};
  let view = screen;
  if (sc !== document.scrollingElement) {
    const r = sc.getBoundingClientRect();
    const x = Math.max(0, r.left + sc.clientLeft),
      y = Math.max(0, r.top + sc.clientTop);
    view = {
      x,
      y,
      w: Math.max(0, Math.min(screen.w, r.left + sc.clientLeft + sc.clientWidth) - x),
      h: Math.max(0, Math.min(screen.h, r.top + sc.clientTop + sc.clientHeight) - y),
    };
  }
  const vert = vertical(dir);
  const pos = vert ? sc.scrollTop : sc.scrollLeft;
  const max = vert ? sc.scrollHeight - sc.clientHeight : sc.scrollWidth - sc.clientWidth;
  return {view, screen, room: Math.max(0, dir === 'up' || dir === 'left' ? pos : max - pos)};
}

/** Unter diesem Abstand zwischen zwei Pfeiltasten gilt die Taste als gehalten. */
export const REPEAT_MS = 250;

/**
 * Weich scrollen nur bei einzelnen Tasten: Hält man die Taste (Wiederholung alle ~30 ms), würde jedes
 * neue weiche Scrollen das vorige neu starten und die Seite käme kaum voran.
 * @param {{reduced: boolean, repeat: boolean, sinceLast: number}} k
 * @returns {ScrollBehavior}
 */
export const scrollBehavior = ({reduced, repeat, sinceLast}) =>
  reduced || repeat || sinceLast < REPEAT_MS ? 'auto' : 'smooth';

/** Verhalten der laufenden Taste (setzt der Tastengriff vor move()). */
let keyBehavior = /** @type {ScrollBehavior} */ ('smooth');
const behavior = () => keyBehavior;

/** @param {HTMLElement} el */
function focusTo(el) {
  el.focus({preventScroll: true});
  el.scrollIntoView({block: 'nearest', inline: 'nearest', behavior: behavior()});
}

/**
 * Enter im TV-Profil: Chromium schaltet Kästchen mit Enter nicht um, <select> öffnet nur Leertaste/Alt.
 * @param {HTMLElement} el
 * @returns {boolean} erledigt
 */
function press(el) {
  if (el.matches('input[type=checkbox],input[type=radio],summary')) {
    el.click();
    return true;
  }
  if (el instanceof HTMLSelectElement && typeof el.showPicker === 'function') {
    try {
      el.showPicker();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * @param {{active: () => boolean, back: () => boolean}} opts active: Steuerkreuz aktiv (TV-Profil);
 *   back: Escape/Zurück behandeln (true = erledigt)
 */
export function installSpatial({active, back}) {
  /** Bereich, den die letzte Taste selbst gescrollt hat (der Fokus ging dabei aus dem Bild). */
  /** @type {Element | null} */
  let adrift = null;
  let lastArrowAt = -Infinity;

  /**
   * @param {Element | null} sc
   * @param {Dir} dir
   * @param {number} px
   * @param {HTMLElement | null} cur
   * @param {Box} view
   */
  function scrollArea(sc, dir, px, cur, view) {
    if (!sc) return;
    const vert = vertical(dir);
    sc.scrollBy({[vert ? 'top' : 'left']: px, behavior: behavior()});
    // Fokus aus dem Bild gescrollt: abgeben, sonst löst OK unsichtbar einen Knopf aus.
    if (cur) {
      const b = box(cur);
      const after = vert ? {...b, y: b.y - px} : {...b, x: b.x - px};
      if (!intersects(after, view)) cur.blur();
    }
    adrift = sc;
  }

  /**
   * @param {HTMLElement | null} cur
   * @param {Dir} dir
   */
  function move(cur, dir) {
    const root = scope();
    const stop = root === document ? null : /** @type {Element} */ (root);
    const items = /** @type {HTMLElement[]} */ ([...root.querySelectorAll(FOCUSABLE)]).filter(shown);
    const vert = vertical(dir);
    const inside = Boolean(cur) && items.includes(/** @type {HTMLElement} */ (cur));
    if (!cur || !inside) {
      // Ohne Fokus (Start, Seitenwechsel, aus dem Bild gescrollt): das erste sichtbare Element, Inhalt zuerst;
      // ist nichts zu sehen, weiter scrollen.
      const sc =
        adrift?.isConnected && (!stop || stop.contains(adrift))
          ? adrift
          : stop
            ? null
            : document.scrollingElement;
      const {view, screen, room} = frame(sc, dir);
      const inner = (/** @type {Element} */ el) => !sc || sc === document.scrollingElement || sc.contains(el);
      const seen = items.filter(el => intersects(box(el), inner(el) ? view : screen));
      const first = seen.find(i => i.closest('main')) ?? seen[0];
      if (first) {
        adrift = null;
        focusTo(first);
      } else if (room >= 1) {
        const step = Math.min(room, Math.round((vert ? view.h : view.w) * SCROLL_SHARE));
        scrollArea(sc, dir, dir === 'up' || dir === 'left' ? -step : step, null, view);
      } else {
        const any = items.find(i => i.closest('main')) ?? items[0];
        if (any) focusTo(any);
      }
      return;
    }
    const sc = scrollerOf(cur, vert, stop);
    const {view, screen, room} = frame(sc, dir);
    const own = sc && sc !== document.scrollingElement ? sc : null;
    const others = items.filter(i => i !== cur);
    const boxes = others.map(el => ({...box(el), outer: own ? !own.contains(el) : false}));
    const p = plan(box(cur), boxes, dir, {view, screen, room});
    if (!p) return;
    if ('focus' in p) {
      adrift = null;
      focusTo(others[p.focus]);
    } else scrollArea(sc, dir, p.scroll, cur, view);
  }

  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if ((e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack') && back()) {
      e.preventDefault();
      return;
    }
    if (!active()) return;
    const cur = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (e.key === 'Enter') {
      if (cur && press(cur)) e.preventDefault();
      return;
    }
    const dir = DIRS[/** @type {keyof typeof DIRS} */ (e.key)];
    if (!dir) return;
    // In Textfeldern bleiben links/rechts beim Cursor, beim Schieberegler ändern sie den Wert; hoch/runter
    // verlässt das Feld. <select>: alle Pfeile navigieren (Chromium änderte sonst sofort den Wert),
    // die Liste öffnet Enter.
    if (cur?.matches(`${TEXT},input[type=range]`) && !vertical(dir)) return;
    e.preventDefault();
    const t = performance.now();
    keyBehavior = scrollBehavior({
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      repeat: e.repeat,
      sinceLast: t - lastArrowAt,
    });
    lastArrowAt = t;
    move(cur && cur !== document.body ? cur : null, dir);
  });
}
