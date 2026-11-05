# Abnahme in der Hütte – SMART RAD 2.1

Checkliste für den Test mit echter Hardware. Reihenfolge einhalten; jeden Punkt abhaken oder mit Uhrzeit und
Beobachtung notieren. Bei Problemen: `docker compose logs --tail=100 backend` und `./update.sh --rollback`.

## 0. Vorbereitung (am Server)

- [ ] Kein Training läuft. Stand sichern: `cp data/workouts.sqlite data/backups/vor-2.1-handsicherung.sqlite`.
- [ ] `.env` enthält `SMART_RAD_BIND=<LAN-Adresse des Servers>` (wegen `network_mode: host`).
- [ ] Gerätenamen in `data/config.json` eingetragen (Vorlage `config.example.json`), z. B.
      `{"devices": {"trainer": {"name": "KICKR CORE 2"}, "heartRate": {"name": "COROS"}, "fan": {"name": "Vacmaster"}}}`.
- [ ] Update mit einem Befehl: `./update.sh` (oder beim ersten Mal `./dev.sh deploy`) → endet mit
      „Update fertig“, `docker compose ps` zeigt `healthy`.
- [ ] `http://<server>:3000/health` zeigt `"version":"2.1.0"`, `"status":"ok"`.

## 1. Grundfunktion

- [ ] Anmeldung mit PIN am Laptop/Handy, oben links „Live“.
- [ ] System → Geräte und Verbindungen: beide ESP32 verbunden, Adressherkunft sichtbar
      („fest konfiguriert“ oder „mDNS“).
- [ ] Bisherige Trainings vollständig in _Training_ (Anzahl wie vorher, Detailansicht einer alten Einheit öffnet).
- [ ] Regelparameter unter _Kühlung_ sind die gewohnten Werte (aus `control.json`).

## 2. Zwift per WLAN + Daten per Bluetooth

- [ ] Zwift verbindet sich mit dem KICKR per WLAN (Direct Connect) und steuert den Widerstand.
- [ ] Gleichzeitig zeigt SMART RAD Leistung, Kadenz, Geschwindigkeit live (Quelle Bluetooth), Werte passen zu Zwift
      (±5 %).
- [ ] Puls live, „Aktiver Pulsgurt“ bzw. COROS-Name unter Geräte.

## 3. Lüfter startet automatisch

- [ ] Lüfter von Hand einschalten. _Kühlung_ → **Automatik freigeben** (Bestätigung anhaken).
- [ ] Sofort wird eine Startstufe gesendet, der Lüfter wechselt hörbar.
- [ ] Belastung über die Schwelle für Stufe II/III steigern → nach der eingestellten Hochregeln-Zeit wechselt die
      Stufe. Regelgrund nennt das auslösende Signal.
- [ ] Belastung senken → nach der Runterregeln-Zeit zurück. Die Automatik drückt **nie** die Power-Taste.

## 4. Ausfälle

- [ ] **KICKR aus:** Trainer vom Strom (oder 2 min nicht treten bis Schlafmodus) → Hinweis im Cockpit innerhalb
      von **15 s** („… sendet keine Daten“ / „nicht per Bluetooth verbunden“). Wieder an → Werte kehren zurück.
- [ ] **Pulsgurt ab:** „Kein gültiges Pulssignal“, Regel läuft mit Leistung weiter.
- [ ] **ESP-Neustart während der Fahrt:** Sensorstation neu starten (Taste im ESP-Webinterface oder Strom kurz
      weg) → „Sensorstation getrennt“, Aufzeichnung läuft weiter, nach ~30 s wieder live, System zeigt
      „1× neu gestartet“. Im Trainingsdiagramm ist die Ausfallzeit eine Lücke.
- [ ] **Funkstation weg:** Strom der Funkstation kurz trennen → „Funkstation nicht erreichbar“, manuelle Tasten
      gesperrt; nach Rückkehr wieder steuerbar.
- [ ] **Backend-Neustart mitten im Training:** während einer Aufzeichnung `docker compose restart backend` →
      Einheit läuft danach weiter (Hinweis „nach Server-Neustart fortgesetzt“), Lüfterautomatik ist aus und muss
      neu freigegeben werden.

## 5. Fire TV

- [ ] Fire TV: SMART RAD im Browser (Silk) öffnen, PIN einmal eingeben, `#/tv` als Lesezeichen.
- [ ] TV-Cockpit lesbar aus Fahrposition, Werte aktualisieren sich flüssig.
- [ ] **3 Stunden ohne PIN-Abfrage** (Sitzung 30 Tage) und ohne „Stream unterbrochen“, das nicht von selbst
      verschwindet. Fire TV einmal in den Standby und zurück: Werte nach wenigen Sekunden wieder live.
- [ ] Fernbedienung: Pfeiltasten zeigen die Knöpfe, Play/Pause setzt eine Runde.

## 6. Aufzeichnung und Auswertung

- [ ] Training starten, 2 Runden, beenden → Detailansicht mit Leistung, Puls, Zonen, Lüfterspur
      (gesendete Stufen).
- [ ] TCX-Export lässt sich bei Strava oder intervals.icu hochladen (Leistung, Puls, Kadenz vorhanden).

## 7. Update und Rollback mit je einem Befehl

- [ ] `./update.sh --rollback` → alter Stand läuft, `healthy`. Daten unverändert.
- [ ] `./update.sh <commit-oder-tag von 2.1.0>` → wieder 2.1.0, `healthy`.
- [ ] Am nächsten Morgen: `ls data/backups/` zeigt `workouts-<Datum>.sqlite` (nächtliche Sicherung).

## 8. Neue ESP-Firmware (optional, getrennt testen)

Erst wenn 1–7 passen: neue Firmware nach [HARDWARETEST.md](HARDWARETEST.md) flashen und prüfen.
