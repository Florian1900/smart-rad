// @ts-check
// 4.0: ein Zustand, Themen statt „alles neu zeichnen“. Ansichten melden sich für Themen an (live, state,
// workouts, athlete, analysis, overview, smart, route, tick, events) und zeichnen nur, was sie betrifft.
// Mehrere Meldungen im selben Bild werden gebündelt (requestAnimationFrame, im Test sofort).

/**
 * @template {object} S
 * @param {S} state
 * @param {{schedule?: (fn: () => void) => void}} [opts]
 */
export function createStore(state, {schedule} = {}) {
  /** @type {Map<string, Set<(topics: Set<string>) => void>>} */
  const subs = new Map();
  /** @type {Set<string>} */
  let pending = new Set();
  let queued = false;
  const later =
    schedule ??
    (typeof requestAnimationFrame === 'function'
      ? (/** @type {() => void} */ fn) => requestAnimationFrame(() => fn())
      : (/** @type {() => void} */ fn) => queueMicrotask(fn));

  function flush() {
    queued = false;
    const topics = pending;
    pending = new Set();
    /** @type {Set<(topics: Set<string>) => void>} */
    const called = new Set();
    for (const t of topics)
      for (const fn of subs.get(t) ?? [])
        if (!called.has(fn)) {
          called.add(fn);
          try {
            fn(topics);
          } catch (e) {
            console.error(e);
          }
        }
  }
  return {
    state,
    /**
     * Zustand ändern und Themen melden.
     * @param {Partial<S>} patch
     * @param {...string} topics
     */
    set(patch, ...topics) {
      Object.assign(state, patch);
      this.emit(...topics);
    },
    /** @param {...string} topics */
    emit(...topics) {
      for (const t of topics) pending.add(t);
      if (!queued && pending.size) {
        queued = true;
        later(flush);
      }
    },
    /**
     * @param {string[]} topics
     * @param {(topics: Set<string>) => void} fn
     * @returns {() => void} abmelden
     */
    on(topics, fn) {
      for (const t of topics) {
        if (!subs.has(t)) subs.set(t, new Set());
        subs.get(t)?.add(fn);
      }
      return () => {
        for (const t of topics) subs.get(t)?.delete(fn);
      };
    },
    flush,
  };
}
