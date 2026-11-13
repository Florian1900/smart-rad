// @ts-check
// Lauschen mit Geduld beim Systemstart: Mit network_mode: host bindet SMART RAD an die LAN-Adresse. Startet
// Docker den Container, bevor das Netz die Adresse per DHCP hat, schlägt listen() mit EADDRNOTAVAIL fehl.
// Statt abzustürzen (und von Docker im Sekundentakt neu gestartet zu werden) wird es erneut versucht.

/** Fehler, bei denen sich Warten lohnt: Adresse (noch) nicht da. */
const TRANSIENT = new Set(['EADDRNOTAVAIL']);

/**
 * @param {import('node:net').Server} server
 * @param {number} port
 * @param {string} host
 * @param {object} [options]
 * @param {number} [options.delayMs] Wartezeit zwischen Versuchen
 * @param {number} [options.attempts] Höchstzahl der Versuche (danach wird der Fehler weitergereicht)
 * @param {(attempt: number, err: NodeJS.ErrnoException) => void} [options.onRetry]
 * @returns {Promise<void>} erfüllt, sobald der Server lauscht
 */
export function listenWithRetry(server, port, host, {delayMs = 2000, attempts = 60, onRetry} = {}) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryListen = () => {
      attempt++;
      /** @param {NodeJS.ErrnoException} err */
      const onError = err => {
        server.off('listening', onListening);
        if (TRANSIENT.has(String(err.code)) && attempt < attempts) {
          onRetry?.(attempt, err);
          setTimeout(tryListen, delayMs);
        } else reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    };
    tryListen();
  });
}
