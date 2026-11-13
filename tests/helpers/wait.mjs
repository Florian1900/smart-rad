// Gemeinsamer Test-Helfer: wartet, bis fn() wahr ist (alle 10 ms geprüft), sonst Fehler nach ms.

/**
 * @param {() => unknown} fn
 * @param {number} [ms]
 * @returns {Promise<void>}
 */
export const wait = (fn, ms = 3000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (fn()) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - t0 > ms) {
        clearInterval(iv);
        reject(new Error('timeout'));
      }
    }, 10);
  });
