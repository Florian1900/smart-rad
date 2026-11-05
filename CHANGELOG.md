# Änderungen

Format nach [Keep a Changelog](https://keepachangelog.com/de/1.1.0/), Versionen nach [SemVer](https://semver.org/lang/de/).

## [2.1.0] – 2026-11

Umbau für Robustheit, Anpassbarkeit und Veröffentlichung. Datenbank, Einstellungen (`control.json`) und
Sitzungen aus 2.0 bleiben gültig; die API ist abwärtskompatibel (nur neue Felder).

### Neu

- **Anpassbare Hardware** über `data/config.json` (Vorlage `config.example.json`): Gerätenamen, ESPHome-Namen,
  **1–8 Lüfterstufen** mit eigener Beschriftung und Funktaste, Power-Taste optional, Regel-Eingänge wählbar.
- **Optionale Geräte:** ohne Lüfter, Pulsgurt, Trainer oder Temperatursensor läuft der Rest; fehlende Teile werden
  ausgeblendet statt als Fehler gemeldet.
- **ESP32 per mDNS finden** (`smart-rad-sensor.local`, `smart-rad-fan.local`), neu nach jedem Abbruch, zuletzt
  bekannte Adresse als Rückfall – keine festen IPs mehr nötig.
- **Bluetooth-Geräte automatisch:** neue Sensorstation-Firmware mit Puls- und Trainer-Slot (Adresse zur Laufzeit,
  im Flash gemerkt), Gerätesuche, Auswahl in SMART RAD unter _System → Geräte in der Nähe_.
- **ESPHome-Dateien im Projekt** (`esphome/`): Sensorstation, Funkstation, Funkcodes lernen, Secrets-Vorlage.
- **Training überlebt einen Neustart** des Servers (Lücke unter 10 min): Update oder Absturz beenden keine Einheit.
- **Nächtliche Sicherung** der Datenbank (03:30, 14 Tage), **Integritätsprüfung** beim Start.
- **`/health` mit Details** zu beiden ESP-Verbindungen, Datenbank und laufender Aufzeichnung.
- **Strukturierte Logs** (JSON, wahlweise Text), sauberes Herunterfahren.
- **`install.sh`** für die Ersteinrichtung, **`update.sh`** mit Tests, Sicherung, Health-Check und automatischem
  Rollback.
- **Entwicklung über `./dev.sh`:** Tests, Lint, Typprüfung, Simulator, Browser-Test – alles in Docker.
- GitHub Actions, MIT-Lizenz, Nachbau-Anleitung, Architektur- und Betriebsdoku.

### Behoben

- Sprang die Systemuhr zurück (NTP, Neustart ohne Echtzeituhr), galten alte Werte bis zu einer Stunde als live
  und die Lüfterregel arbeitete mit eingefrorenen Werten; zugleich wurden Messpunkte verworfen. Alter, Frische,
  Wartezeiten und Aufzeichnungszeit laufen jetzt über eine monotone Uhr.
- Ein fehlgeschlagener Funkbefehl wurde als „zuletzt gesendet“ angezeigt und als Lüfterstufe aufgezeichnet.
- Ein Neustart des Backends beendete das laufende Training.
- Erfolgreiche Anmeldungen zählten zur globalen Fehlversuch-Sperre (ab 30 Anmeldungen in 5 min war gesperrt).
- Gleichzeitige Tastendrücke konnten parallel zur Funkstation gehen; Funkbefehle laufen jetzt nacheinander.
- Unerwartete Fehler beendeten den Prozess ohne geordnetes Herunterfahren.
- Die Trainingsübersicht zeigte höchstens 200 Einheiten, auch bei „365 Tage“.
- Datenbank-Schreibfehler verloren Messpunkte; jetzt wird gepuffert und nachgeschrieben.
- Der TCX-Export meldete fest Version 1.3.
- Widersprüchlicher Hinweis „Keine aktuellen Trainingsdaten: … liefert Daten“, solange das Regelwatt-Mittel
  anläuft.

### Geändert

- `compose.yaml` nutzt `network_mode: host` (für mDNS); SMART RAD bindet selbst an `SMART_RAD_BIND`.
- Feste Node-Version im Image (24.22.1, Alpine 3.24), Container ohne Root.
- Neue Datenbanken starten mit einem neutralen Athletenprofil (200 W, 75 kg).
- Code durchgehend formatiert (Prettier), geprüft (ESLint) und typgeprüft (`tsc --checkJs`, Server mit
  `strictNullChecks`); `http.js`, `workouts.js` und `app.js` in kleinere Module aufgeteilt.
- `scripts/setup-pin.py` ersetzt durch `./install.sh --pin` (kein Python nötig).

### Entfernt

- Veraltete Dokumente aus 1.x (Prüfbericht, UI-Anbindung, Backend-Update-Anleitung, Benchmark).

## 2.0.0 – 2026-11 (nicht öffentlich)

- SMART RAD liest beide ESP32 direkt über den ESPHome-Webserver; Home Assistant ist nicht mehr im Datenweg.
- Lüfterregel in SMART RAD: Regelwatt (15-s-Mittel), Puls, Raumtemperatur, Hysterese, Wartezeiten, Simulation.
- Eine Prüfung für alles: `store.readiness()`.

[2.1.0]: https://github.com/Florian1900/smart-rad/releases/tag/v2.1.0
