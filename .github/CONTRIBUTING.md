# Mitmachen

Danke für dein Interesse! SMART RAD ist ein kleines Projekt mit klaren Regeln – sie halten es zuverlässig.

## Grundsätze

- **Keine Laufzeit-Abhängigkeiten.** Der Server nutzt nur Node.js (ab 22.13, im Container 24) und seine
  eingebauten Module (`node:sqlite`, `node:dgram`, …). Werkzeuge für die Entwicklung (Prettier, ESLint,
  TypeScript, Playwright) sind `devDependencies` und laufen über Docker.
- **Keine Verhaltensänderung ohne Test.** Bei einer Fehlerbehebung zuerst einen Test schreiben, der den Fehler
  zeigt, dann beheben.
- **Sicherheit des Lüfters:** Die Automatik schaltet Power nur von einem bekannten Zustand (an/aus) aus,
  entprellt und nie wiederholt; bei „unbekannt“ nie. Ob Daten frisch genug sind, entscheidet nur
  `store.readiness()`.
- **Ehrliche Daten:** Fehlende Werte bleiben fehlend. Nichts wird interpoliert, aufgefüllt oder geschätzt, ohne
  dass es in der Oberfläche klar steht.
- **Sprache:** Oberfläche, Fehlermeldungen, Doku und Commit-Nachrichten auf Deutsch.

## Ablauf

```bash
./dev.sh test     # alle Tests (Node-Testrunner)
./dev.sh lint     # Prettier, ESLint, ShellCheck
./dev.sh check    # Typprüfung: tsc --checkJs mit JSDoc, Server mit strictNullChecks
./dev.sh firmware # C++-Tests der ESP-Firmware (esphome/tests, g++ aus dem ESPHome-Image)
./dev.sh all      # lint + check + test + firmware
./dev.sh smoke    # Browser-Test (Playwright) gegen den Simulator
./dev.sh mock     # Simulator zum Ausprobieren: http://127.0.0.1:3100, PIN 135790
```

Vor einem Pull Request muss `./dev.sh all` grün sein. Die GitHub Actions prüfen dasselbe (Prettier, ESLint,
ShellCheck, Typprüfung, Node-Tests, Firmware-Tests mit dem g++ des Ubuntu-Runners) und zusätzlich, ob das
Docker-Image baut und seine Module lädt, sowie den Browser-Test (Playwright).

- Reine Formatierung immer als eigener Commit.
- Änderungen an der API: der Vertragstest `tests/http-contract.test.js` vergleicht alle Routen mit einer
  Referenz. Gewollte Änderungen mit `UPDATE_CONTRACT=1 ./dev.sh test tests/http-contract.test.js` übernehmen
  und den Unterschied im Pull Request erklären.
- Datenbank: Migrationen nur ergänzend (neue Tabellen oder Spalten), nie Daten verändern oder löschen.
  Bestehende Trainings müssen immer erhalten bleiben.

## Aufbau

Siehe [docs/ARCHITEKTUR.md](../docs/ARCHITEKTUR.md).
