# SMART RAD

[![CI](https://github.com/Florian1900/smart-rad/actions/workflows/ci.yml/badge.svg)](https://github.com/Florian1900/smart-rad/actions/workflows/ci.yml)
[![Lizenz: MIT](https://img.shields.io/badge/Lizenz-MIT-blue.svg)](LICENSE)
![Node.js 24](https://img.shields.io/badge/Node.js-24-339933?logo=node.js&logoColor=white)
![ESPHome](https://img.shields.io/badge/ESPHome-2026.10-000000?logo=esphome&logoColor=white)

Trainings-Cockpit und automatische Lüftersteuerung für das Indoor-Cycling – selbst gebaut aus zwei ESP32,
einem Smart-Trainer, einem Pulsgurt und einem Standventilator mit Funkfernbedienung.

SMART RAD liest Leistung, Kadenz, Puls und Raumtemperatur direkt von den ESP32 (ESPHome), zeigt alles live im
Browser und auf dem Fernseher, zeichnet jede Einheit sekundengenau auf und regelt den Lüfter nach
Leistung, Puls und Raumtemperatur. Kein Home Assistant, keine Cloud, keine Laufzeit-Abhängigkeiten.

![Übersicht](docs/bilder/overview.png)

## Funktionen

- **Live-Cockpit** für Browser, Tablet und Fernseher (Fire TV): Leistung mit Zonen, Puls, Kadenz, Rundenvergleich,
  Verlauf der letzten 10 Minuten. Race- und TV-Modus, bedienbar mit der Fernbedienung.
- **Aufzeichnung mit 1 Hz** auf dem Server, unabhängig vom Browser. Runden, Notizen, Export als CSV und TCX
  (Strava, intervals.icu, TrainingPeaks). Ein Neustart des Servers beendet kein Training.
- **Auswertung:** NP, IF, TSS, Zonenzeiten (Leistung und Puls), Bestwerte 5 s – 20 min, Wochen- und Monatsumfang.
  Lücken bleiben Lücken – nichts wird erfunden.
- **Lüfterautomatik** mit 1 bis 8 Stufen nach Regelwatt (15-s-Mittel), Puls und Raumtemperatur, mit Hysterese,
  Wartezeiten und Simulation. Die Automatik drückt nie die Ein/Aus-Taste.
- **Ehrliche Daten:** Jeder Wert hat einen Status (live, veraltet, getrennt). Fällt ein Gerät aus, sieht man es
  sofort – im Cockpit innerhalb von Sekunden.
- **Selbstfindend:** Die ESP32 werden per mDNS gefunden, Pulsgurte und Trainer per Bluetooth – ohne feste IP- oder
  MAC-Adressen. Auswahl bequem in der Oberfläche.
- **Anpassbar:** Eigene Gerätenamen, Lüfterstufen, Funktasten; ohne Lüfter, Pulsgurt oder Temperatursensor läuft
  der Rest weiter.
- **Robust:** monotone Uhr gegen Zeitsprünge, Puffer bei Datenbankfehlern, Integritätsprüfung, nächtliche
  Sicherung, Update mit automatischem Rollback.

| Fahrt                          | Cockpit (Race/TV)                        | Kühlung                             |
| ------------------------------ | ---------------------------------------- | ----------------------------------- |
| ![Fahrt](docs/bilder/ride.png) | ![Cockpit](docs/bilder/cockpit-race.png) | ![Kühlung](docs/bilder/cooling.png) |

## Was du brauchst

|                   |                                                                                |
| ----------------- | ------------------------------------------------------------------------------ |
| **Trainer**       | Smart-Trainer mit Bluetooth-FTMS (z. B. Wahoo KICKR, Tacx, Elite)              |
| **Puls**          | Bluetooth-Pulsgurt mit Heart-Rate-Profil (z. B. COROS, Polar, Garmin HRM-Dual) |
| **Sensorstation** | ESP32 + SHT31 (Temperatur/Feuchte) – liest Trainer und Pulsgurt per Bluetooth  |
| **Funkstation**   | ESP32 + 433-MHz-Sender FS1000A – drückt die Tasten der Lüfter-Fernbedienung    |
| **Lüfter**        | Standventilator mit 433-MHz-Funkfernbedienung                                  |
| **Server**        | Linux mit Docker (Raspberry Pi 4/5, Mini-PC, NAS)                              |

Materialkosten ohne Trainer, Gurt und Lüfter: etwa 30 €. Alles Weitere in [docs/NACHBAU.md](docs/NACHBAU.md).
Trainer, Pulsgurt, Temperatursensor und Lüfter sind einzeln optional.

## So funktioniert es

```
Trainer   ──Bluetooth──┐
Pulsgurt  ──Bluetooth──┤ Sensorstation (ESP32, ESPHome) ──Server-Sent Events──┐
SHT31     ──I²C────────┘                                                      ├─► SMART RAD (Docker) ─► Browser / TV
Lüfter    ◄──433 MHz──── Funkstation (ESP32, ESPHome)  ◄──Tastendruck (HTTP)──┘
```

Mehr dazu in [docs/ARCHITEKTUR.md](docs/ARCHITEKTUR.md).

## Schnellstart

Voraussetzungen: ein Linux-Server mit Docker (z. B. ein Raspberry Pi 4 oder ein kleiner PC) und zwei
geflashte ESP32. Wie man die Hardware baut und flasht, steht Schritt für Schritt in
[docs/NACHBAU.md](docs/NACHBAU.md).

```bash
git clone https://github.com/Florian1900/smart-rad.git
cd smart-rad
./install.sh        # fragt Adresse, ESP-Passwort und PIN ab und startet SMART RAD
```

Danach im Browser `http://<server-adresse>:3000` öffnen und mit der PIN anmelden.

| Aufgabe                        | Befehl / Datei                                    |
| ------------------------------ | ------------------------------------------------- |
| Einstellungen (Geräte, Stufen) | `data/config.json`, Vorlage `config.example.json` |
| PIN ändern                     | `./install.sh --pin`                              |
| Update (mit Rollback)          | `./update.sh`                                     |
| Zurück zum vorherigen Stand    | `./update.sh --rollback`                          |
| Logs                           | `docker compose logs --tail=100 backend`          |

Betrieb, Sicherung und Wiederherstellung: [docs/BETRIEB.md](docs/BETRIEB.md).

## Ohne Hardware ausprobieren

```bash
./dev.sh mock       # http://127.0.0.1:3100, PIN 135790 – zwei simulierte ESP32
```

Szenarien während des Laufs, z. B. `http://127.0.0.1:3101/mock?kickr=off` (Trainer aus) oder `?fan=drop`.

## Entwickeln

Alles läuft über Docker, Node.js muss nicht installiert sein:

```bash
./dev.sh test       # alle Tests
./dev.sh lint       # Prettier, ESLint, ShellCheck
./dev.sh check      # Typprüfung (tsc --checkJs)
./dev.sh smoke      # Browser-Test mit Playwright
```

Hinweise für Beiträge: [CONTRIBUTING.md](CONTRIBUTING.md). Änderungen: [CHANGELOG.md](CHANGELOG.md).

## Projektstatus

SMART RAD läuft täglich in einer Trainingshütte (Wahoo KICKR CORE 2, COROS-Pulsgurte, Vacmaster-Lüfter).
Andere Trainer, Gurte und Lüfter sollten funktionieren, solange sie die Standards unterstützen
(Bluetooth FTMS, Heart Rate Profile, 433-MHz-RC-Switch) – Erfahrungsberichte und Pull Requests sind willkommen.
Fehler bitte als [Issue](https://github.com/Florian1900/smart-rad/issues) melden, Sicherheitslücken nach
[SECURITY.md](SECURITY.md).

## Lizenz

[MIT](LICENSE). Die Schrift Barlow Semi Condensed steht unter der SIL Open Font License
(`src/public/fonts/OFL-Barlow.txt`).

SMART RAD ist ein privates Bastelprojekt und steht in keiner Verbindung zu Wahoo, COROS, Vacmaster oder anderen
genannten Herstellern. Markennamen dienen nur der Beschreibung kompatibler Geräte.
