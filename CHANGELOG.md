# Änderungen

Format nach [Keep a Changelog](https://keepachangelog.com/de/1.1.0/), Versionen nach [SemVer](https://semver.org/lang/de/).

## [3.0.0] – 2026-12

Genaue Raumtemperatur trotz Box, adaptive Kühlung für drei echte Stufen, Fahrbildschirm mit Kühlleiste,
lernende Vorschläge. Die Automatik startet beim Losfahren von selbst (abschaltbar); „Klassisch“ bleibt wählbar.

### Neu

- **Firmware 3.0 (beide ESP32):** Eigenwärme-Korrektur der Temperatur mit Restwärme über Neustarts (RTC),
  Feuchte über Magnus umgerechnet, Rohwerte, Zustände (Kalibrierung, Betriebszustand, Messqualität),
  `reboot_timeout: 0s` gegen den 15-min-Neustart, Firmware-Version als Entität.
- **Klima und Kalibrierung:** _System → Klima_ mit Schnellabgleich und Kalibrierungsassistent (Fit von Endwert,
  Zeitkonstante und Offset, Qualitätsbewertung, Übernahme mit Rücklesen, Rückgängig).
- **Aufzeichnung 3.2:** je Einheit Algorithmus, Version und Einstellungs-Schnappschuss; je Sekunde gesendete,
  simulierte und Schatten-Stufe getrennt; Ereignisse (Stufen, Komfort, Boost, Power-Klick, Geräte).
- **Wiedergabe:** jede gespeicherte Fahrt durch „Klassisch“ und „Smart Auto“ nachrechnen – ohne Funk – mit
  Wechseln, Zeit je Stufe, sofortigen Rückwechseln und Reaktion auf Intervalle.
- **Smart Auto:** Belastungsspeicher aus Leistung (relativ zur FTP) und Puls, Raumtemperatur stufenlos,
  Aufwärmen ohne Wind je nach Raum, eigene Schwellen und Haltezeiten je Stufe, Intervallpausen werden gehalten.
  Sofort nutzbar (Schattenbetrieb läuft weiter mit), Power nur per Klick auf eine Empfehlung, Boost 2 min,
  Komfort „zu kalt / passt / zu warm“, persönlicher Regler. Änderungen mitten in der Fahrt behalten den Zustand.
- **Selbststart:** Automatik startet nach 30 s Treten von selbst (auch ohne Training) und stoppt nach 5 min
  Stillstand; ein Eingriff des Nutzers gilt bis zum Fahrtende. Power wird nie gedrückt.
- **Fahrbildschirm:** Kühlleiste in Fahrt und Race/TV (Stufe, Kühlbedarf, Erklärsatz, Countdown,
  „Jetzt Kühlung anfordern“, Empfehlung), Schnellstart (Training + Automatik), Web-App-Manifest, Hinweis wenn
  Wake Lock fehlt (nur über HTTPS).
- **Profile und Vorschläge:** Smart Auto, Sanft, Intensiv, Intervalle, Individuell; Vorschläge erst nach
  mehreren gleichgerichteten Rückmeldungen, mit Begründung, Zustimmung, Verlauf und Rückgängig.
- **Einstellungen exportieren/importieren** (ohne Zugangsdaten), Diagnose für Temperatursensor, Restwärme,
  vorläufige Kalibrierung und unterschiedliche Firmware.

### Sicherheit

- Die Automatik sendet weiterhin nie die Power-Taste; Simulation und Schattenbetrieb senden nichts.
- Datenbank-Migrationen sind nur additiv – 2.3 läuft mit der neuen Datenbank weiter (Rückweg).

## [2.3.0] – 2026-11

Verbindungen zu den ESP32 gehärtet, Neustartgründe sichtbar, Fehler behoben.

### Neu

- **Messwert-Wächter:** Schickt ein ESP nur noch Pings, aber 120 s lang keine Messwerte, baut SMART RAD die
  Verbindung neu auf – der ESP sendet dann alle Werte neu (`esp.stateWatchdogSeconds`, 0 = aus).
- **Neustartgrund der ESP32** (ESPHome `debug: reset_reason`, Firmware beider ESP32): steht im Log, unter
  System und in der Diagnose – mit Deutung und Abhilfe (Brownout → Netzteil, Watchdog → Firmware/Speicher,
  WLAN-Neustart → Empfang).
- **Stufentasten werden bei Netzwerkfehlern einmal wiederholt** (nach 1,5 s). Die Power-Taste nie – ein
  doppeltes Umschalten würde den Lüfter ausschalten. „Passwort falsch“ o. Ä. wird nicht wiederholt.
- Fehler bei Tastendruck und Geräteauswahl sind lesbar („Verbindung unterbrochen (WLAN?)“ statt
  „fetch failed“).
- Diagnose: Der KICKR CORE 2 nimmt bis zu 3 Bluetooth-Verbindungen an – der Hinweis nennt jetzt belegte
  Plätze (Zwift, Wahoo-App, Companion) statt nur Zwift.

### Behoben

- „Letztes Ereignis“ in `/health` und unter System zeigte die Zeit des Verbindungsaufbaus, nicht des letzten
  Lebenszeichens – ein gesunder ESP sah nach Stunden „stumm“ aus.
- Trennte sich der Trainer und verband die Sensorstation sofort neu, stand keine Trennung im Log.
- mDNS: War Port 5353 nicht nutzbar, wurde derselbe (fehlerhafte) Socket erneut gebunden; ein Fehler dabei
  hätte den Server beenden können. Jetzt ein frischer Socket mit Fehlerbehandlung.
- System: veralteter Paketname `smart_rad_kickr_ble.yaml` im Hinweis.

## [2.2.0] – 2026-11

Lüfterregel nach Körper und Raum, Verbindungsdiagnose mit Abhilfe, robustere Bluetooth-Verbindungen.

### Neu

- **Puls erst nach dem Aufwärmen:** Der Puls hebt die Lüfterstufe erst ab Fahrminute N (Standard 10). Beim
  Losfahren steigt er schnell, warm wird einem erst später. Fahrzeit läuft ab 40 W, Pausen bis 5 min zählen mit.
- **Schwellen nach Raumtemperatur:** Watt- und Puls-Schwellen verschieben sich je °C Abstand zur
  Bezugstemperatur (Standard 20 °C, 4 W/°C, 1 bpm/°C, höchstens 15 °C). In der kalten Hütte kommt der Wind
  später, in der warmen früher. Alles unter _Kühlung → Regelparameter_ einstellbar, 0 schaltet ab.
- **Probleme und Abhilfe:** Übersicht und System zeigen, was gerade nicht stimmt, die wahrscheinliche Ursache
  und was man tun kann – z. B. Trainer lehnt Bluetooth ab (schon mit Zwift verbunden), WLAN der ESP32 zu
  schwach, häufige Abbrüche, Neustarts der Sensorstation.
- **Sensorstation-Firmware:** „Trainer Status“ und „Puls Status“ (verbunden, verbinde, sucht, nicht gefunden,
  abgelehnt). Der ESP verbindet sich nur noch mit Geräten, die gerade funken, bricht hängende Versuche nach
  25 s ab und pausiert nach 3 Fehlversuchen 60 s.
- **Log:** Abbrüche der ESP32 mit letztem WLAN-Signal und Häufung, Neustarts mit freiem Speicher,
  Bluetooth-Statuswechsel von Trainer und Pulsgurt.
- Simulator: `?kickr=refused` (Trainer lehnt ab) und `?wifi=-86` (schwaches WLAN).

### Behoben

- Ohne angelegten Pulsgurt versuchte die Sensorstation alle 10 s, sich mit ihm zu verbinden. Jeder Versuch
  hielt die Bluetooth-Suche bis zu 20 s an – der Trainer wurde dann oft gar nicht gefunden.
- Startete Docker SMART RAD, bevor das Netz die LAN-Adresse hatte (`EADDRNOTAVAIL`), stürzte der Server ab und
  wurde im Sekundentakt neu gestartet. Jetzt wartet er auf die Adresse.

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

[2.3.0]: https://github.com/Florian1900/smart-rad/releases/tag/v2.3.0
[2.2.0]: https://github.com/Florian1900/smart-rad/releases/tag/v2.2.0
[2.1.0]: https://github.com/Florian1900/smart-rad/releases/tag/v2.1.0
