// @ts-check
// 4.0: reine Bausteine der Hülle (app.js), in node getestet: Aufräum-Bereich für Ansichten, sicheres
// Einhängen und die Pille der Statuszeile.

/**
 * @typedef {{
 *   signal: AbortSignal,
 *   readonly disposed: boolean,
 *   on: (topics: string[], fn: (topics: Set<string>) => void) => () => void,
 *   listen: (target: EventTarget, type: string, fn: (e: any) => void, opts?: boolean | AddEventListenerOptions) => void,
 *   timer: (fn: () => void, ms: number, opts?: {repeat?: boolean}) => () => void,
 *   observe: <T extends {disconnect: () => void}>(observer: T) => T,
 *   add: (fn: () => void) => () => void,
 *   dispose: () => void,
 * }} Scope
 */

/**
 * Aufräum-Bereich einer Ansicht: alles, was hierüber angemeldet wird, räumt die Hülle beim Verlassen ab
 * (nach view.unmount()). Ansichten bekommen ihn als 4. Argument von mount(main, ctx, route, scope);
 * wer ihn nicht nutzt, räumt wie bisher selbst in unmount() auf.
 *   scope.on(['live'], fn)                   Thema abonnieren (wie ctx.store.on)
 *   scope.listen(window, 'keydown', fn, opt) addEventListener mit scope.signal
 *   scope.timer(fn, 1000, {repeat: true})    setTimeout/setInterval
 *   scope.observe(new ResizeObserver(fn))    disconnect() beim Verlassen
 *   scope.add(fn)                            beliebiges Aufräumen
 * @param {{on: (topics: string[], fn: (topics: Set<string>) => void) => () => void}} store
 * @returns {Scope}
 */
export function createScope(store) {
  const ac = new AbortController();
  /** @type {Array<() => void>} */
  const cleanups = [];
  let disposed = false;
  /** @param {() => void} fn */
  const add = fn => {
    if (disposed) fn();
    else cleanups.push(fn);
    return fn;
  };
  return {
    signal: ac.signal,
    get disposed() {
      return disposed;
    },
    on(topics, fn) {
      return add(store.on(topics, fn));
    },
    listen(target, type, fn, opts = {}) {
      if (disposed) return;
      const o = typeof opts === 'boolean' ? {capture: opts} : opts;
      target.addEventListener(type, fn, {...o, signal: ac.signal});
    },
    timer(fn, ms, {repeat = false} = {}) {
      if (disposed) return () => {};
      if (repeat) {
        const id = setInterval(fn, ms);
        return add(() => clearInterval(id));
      }
      const id = setTimeout(fn, ms);
      return add(() => clearTimeout(id));
    },
    observe(observer) {
      add(() => observer.disconnect());
      return observer;
    },
    add,
    dispose() {
      if (disposed) return;
      disposed = true;
      ac.abort();
      for (const fn of cleanups.splice(0).reverse())
        try {
          fn();
        } catch (e) {
          console.error(e);
        }
    },
  };
}

/** @typedef {{update?: (route: any) => void, unmount: () => void}} Mounted */

/**
 * Ansicht einhängen. Wirft mount(), bleibt nicht die alte Ansicht „eingehängt“ über einer leeren Seite:
 * der Bereich wird aufgeräumt und fail() zeigt eine Meldung.
 * @param {{mount: (main: HTMLElement, ctx: any, route: any, scope: Scope) => Mounted | void}} mod
 * @param {{main: HTMLElement, ctx: any, route: any, scope: Scope, fail: (main: HTMLElement, error: unknown) => void}} env
 * @returns {Mounted}
 */
export function mountView(mod, {main, ctx, route, scope, fail}) {
  try {
    const view = mod.mount(main, ctx, route, scope);
    return view && typeof view.unmount === 'function' ? view : {...(view ?? {}), unmount() {}};
  } catch (e) {
    scope.dispose();
    fail(main, e);
    return {unmount() {}};
  }
}

/**
 * Ansicht abhängen; Fehler beim Aufräumen dürfen den Seitenwechsel nicht verhindern.
 * @param {{view: Mounted, scope: Scope} | null} m
 */
export function unmountView(m) {
  if (!m) return;
  try {
    m.view.unmount();
  } catch (e) {
    console.error(e);
  }
  m.scope.dispose();
}

/**
 * Pille der Statuszeile: vor dem ersten Bild neutral „Verbinde …“ (keine rote Warnung beim Laden),
 * sonst das schwerste Problem (Link zu den Problemen) oder „Live“.
 * @param {{snap: any, stale: boolean, issues: Array<{level: string, text: string}>, level: string}} s
 * @returns {{kind: 'issue' | 'live' | 'connecting', tone: string, text: string, title?: string}}
 */
export function topPill({snap, stale, issues, level}) {
  if (!snap) return {kind: 'connecting', tone: 'idle', text: 'Verbinde …'};
  const top = issues.find(i => i.level === level && i.level !== 'info');
  if (top)
    return {
      kind: 'issue',
      tone: level,
      text: issues.length > 1 ? `${top.text} (+${issues.length - 1})` : top.text,
      title: top.text,
    };
  if (!stale) return {kind: 'live', tone: 'ok', text: 'Live'};
  return {kind: 'connecting', tone: 'idle', text: 'Verbinde …'};
}
