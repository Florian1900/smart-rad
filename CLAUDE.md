# SMART RAD – Regeln für Claude Code

- Läuft in Docker auf diesem Server. Node ist NICHT installiert, alles über Docker.
- Tests: `./dev.sh test` (oder `docker run --rm -v "$PWD:/app" -w /app node:24-alpine node --test tests/*.test.js`); außerdem `./dev.sh lint` und `./dev.sh check`
- Neu bauen/starten: `./dev.sh deploy` bzw. `docker compose up -d --build backend` · Logs: `docker compose logs --tail=50 backend`
- Vor dem Neustart fragen (es könnte gerade ein Training laufen).
- secrets/, data/ und .env nie lesen, ändern oder committen.
- Keine npm-Abhängigkeiten hinzufügen. Jede Änderung mit Test; Tests müssen grün sein.
- Lüfter: Die Automatik schaltet Power nur von einem bekannten Zustand (an/aus) aus, entprellt und nie wiederholt; bei „unbekannt“ nie. Frische-Prüfung nur über store.readiness().
- Nach jeder fertigen Aufgabe: git commit mit kurzer deutscher Nachricht.
