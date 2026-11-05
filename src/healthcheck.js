// @ts-check
// Docker-Healthcheck: fragt /health an der Adresse, an die der Server gebunden ist (Host-Netz: nicht
// unbedingt 127.0.0.1). Exit 0 = gesund, 1 = ungesund (Datenbankfehler oder keine Antwort).
const bind = process.env.SMART_RAD_BIND || '127.0.0.1';
const host = bind === '0.0.0.0' ? '127.0.0.1' : bind;
const port = process.env.PORT || '3000';
fetch(`http://${host.includes(':') ? `[${host}]` : host}:${port}/health`, {signal: AbortSignal.timeout(4000)})
  .then(r => process.exit(r.ok ? 0 : 1))
  .catch(() => process.exit(1));
