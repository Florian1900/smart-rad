// @ts-check
// Strukturierte Logs: eine JSON-Zeile pro Ereignis (für `docker compose logs`, Auswertung, Fehlersuche).
// LOG_FORMAT=text gibt lesbare Zeilen aus, LOG_LEVEL=debug|info|warn|error|silent filtert.

/** @typedef {'debug' | 'info' | 'warn' | 'error'} Level */
const RANK = {debug: 10, info: 20, warn: 30, error: 40, silent: 100};

/**
 * @typedef {object} Logger
 * @property {(msg: string, fields?: Record<string, unknown>) => void} debug
 * @property {(msg: string, fields?: Record<string, unknown>) => void} info
 * @property {(msg: string, fields?: Record<string, unknown>) => void} warn
 * @property {(msg: string, fields?: Record<string, unknown>) => void} error
 * @property {(module: string) => Logger} child
 */

/**
 * @param {object} [options]
 * @param {string} [options.module]
 * @param {string} [options.format] 'json' (Standard) oder 'text'
 * @param {string} [options.level] Mindest-Ebene (Standard info)
 * @param {(line: string, level: Level) => void} [options.write]
 * @param {() => number} [options.clock]
 * @returns {Logger}
 */
export function createLogger({
  module = 'smart-rad',
  format = process.env.LOG_FORMAT ?? 'json',
  level = process.env.LOG_LEVEL ?? 'info',
  write = (line, lvl) => (lvl === 'error' ? process.stderr : process.stdout).write(line + '\n'),
  clock = () => Date.now(),
} = {}) {
  const min = RANK[/** @type {Level} */ (level)] ?? RANK.info;
  /** @param {Level} lvl */
  const emit =
    lvl =>
    (/** @type {string} */ msg, /** @type {Record<string, unknown>} */ fields = {}) => {
      if (RANK[lvl] < min) return;
      const time = new Date(clock()).toISOString();
      const extra = Object.fromEntries(
        Object.entries(fields).map(([k, v]) => [k, v instanceof Error ? (v.stack ?? v.message) : v]),
      );
      if (format === 'text') {
        const kv = Object.entries(extra)
          .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' ');
        write(`${time} ${lvl.toUpperCase().padEnd(5)} [${module}] ${msg}${kv ? ` ${kv}` : ''}`, lvl);
      } else write(JSON.stringify({time, level: lvl, module, msg, ...extra}), lvl);
    };
  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    child: name => createLogger({module: name, format, level, write, clock}),
  };
}

/** Logger des Prozesses; Module holen sich mit log.child('name') einen eigenen. */
export const log = createLogger();
