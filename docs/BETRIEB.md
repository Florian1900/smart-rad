# Betrieb

Alles läuft in Docker. Befehle im Projektordner ausführen.

## Update und Rollback

```bash
./update.sh               # neuester Stand
./update.sh v3.0.0        # bestimmter Stand (Tag oder Commit)
./update.sh --rollback    # zurück zum Stand vor dem letzten Update
```

`update.sh` macht der Reihe nach:

1. bricht ab, wenn **gerade ein Training läuft** (mit `--force` geht es trotzdem – das Training läuft nach dem
   Neustart weiter) oder Projektdateien lokal geändert sind,
2. holt den neuen Stand (`git pull --ff-only`) und führt **alle Tests** aus – schlagen sie fehl, bleibt der alte
   Stand,
3. **sichert die Datenbank** nach `data/backups/vor-update-<Zeit>.sqlite`,
4. merkt sich das laufende Image als `…:rollback`, baut und startet den neuen Stand,
5. wartet auf den **Health-Check** – wird der Container nicht gesund, kommen Code und Image automatisch zurück.

Datenbank-Migrationen ergänzen nur (neue Tabellen oder Spalten). Ein älterer Stand kann eine neuere Datenbank
deshalb weiter lesen; der Rollback braucht keine Datenbank-Rücksicherung.

## Starten, stoppen, Logs

```bash
docker compose up -d --build backend     # bauen und starten
docker compose restart backend           # neu starten (Training läuft weiter)
docker compose logs --tail=100 backend   # Logs (eine JSON-Zeile je Ereignis)
docker compose ps                        # Zustand inkl. Health-Check
```

Lesbare statt JSON-Logs: `LOG_FORMAT=text` in `.env`. Mehr Details: `LOG_LEVEL=debug`.

Ein Neustart beendet **kein** Training: Liegt der letzte Messpunkt weniger als 10 Minuten zurück, läuft die
Einheit weiter. Die **Lüfterautomatik ist nach jedem Neustart aus** und muss bewusst neu freigegeben werden.

## Gesundheit prüfen

`http://<server>:3000/health` (ohne Anmeldung) liefert z. B.:

```json
{"status":"ok","version":"3.0.0","recording":false,"links":{"sensor":{"connected":true,"lastEventAgeSeconds":1},…},"database":{"ok":true,"error":null}}
```

- `ok`: beide ESP32 verbunden, Datenbank schreibt.
- `degraded`: ein ESP fehlt – SMART RAD läuft, zeigt den Grund in der Oberfläche.
- `error` (HTTP 503): die Datenbank schreibt nicht. Docker markiert den Container dann als ungesund.

## Einstellungen ändern

- **Geräte, Namen, Lüfterstufen, Regel-Eingänge:** `data/config.json` (Vorlage mit Erklärungen:
  `config.example.json`), danach `docker compose restart backend`. Ein Tippfehler wird beim Start mit Feldpfad
  gemeldet, z. B. `„fan.levels[1].button“ fehlt`.
- **Schwellen und Zeiten der Lüfterregel:** in der Oberfläche unter _Kühlung → Regelparameter_. Gilt sofort.
- **Smart Auto (ab 3.0):** _Kühlung → Smart Auto_ – Profil, persönlicher Regler „weniger ↔ mehr Wind“,
  Vorschläge aus den Komfort-Rückmeldungen, Verlauf und „Letzte Änderung rückgängig“.
- **Einstellungen sichern/übertragen:** _System → Einstellungen sichern_ – Export/Import als JSON. Enthält keine
  PIN, Passwörter oder Schlüssel; Freigaben von Smart Auto und Automatik werden nie importiert.
- **PIN:** `./install.sh --pin`, dann `docker compose restart backend`. Alle Geräte müssen sich neu anmelden.
- **ESP-Passwort:** neues Passwort in `esphome/secrets.yaml` (`web_password`), beide ESP32 neu flashen, dann
  `secrets/esp_password` ändern und neu starten.

## Sicherung

- **Automatisch:** jede Nacht um 03:30 eine Kopie der Trainingsdatenbank nach
  `data/backups/workouts-JJJJ-MM-TT.sqlite`, 14 Tage aufbewahrt (`backup.time`, `backup.keepDays` in
  `config.json`). Läuft gerade ein Training, wird danach gesichert.
- **Vor jedem Update:** `data/backups/vor-update-…sqlite`.
- **Wichtig:** Diese Kopien liegen auf demselben Server. Für echte Sicherheit `data/backups/` regelmäßig auf
  einen anderen Rechner oder ein NAS kopieren (z. B. per `rsync` im Cron).

Was gesichert werden sollte: `data/` (Trainings, Einstellungen, Sitzungen), `secrets/`, `.env`,
`esphome/secrets.yaml`.

## Wiederherstellen

Beim Start prüft SMART RAD die Datenbank (`PRAGMA quick_check`). Ist sie beschädigt, startet SMART RAD **nicht**
und verändert die Datei nicht; im Log steht `Trainingsdatenbank beschädigt …`.

```bash
docker compose stop backend
mv data/workouts.sqlite data/workouts.kaputt.sqlite
rm -f data/workouts.sqlite-wal data/workouts.sqlite-shm
cp data/backups/workouts-2026-11-04.sqlite data/workouts.sqlite   # jüngste gute Sicherung
docker compose start backend
```

## Smart Auto und Selbststart

Smart Auto ist die adaptive Lüfterregel für „Aus + drei Stufen“. „Klassisch“ bleibt immer verfügbar.

1. **Ohne Freigabe:** Smart Auto ist ab Werk gewählt, und die Automatik startet von selbst, sobald 30 s lang
   getreten wird (Lücken bis 10 s zählen mit) – auch ohne gestartetes Training. Nach 5 min Stillstand stoppt sie
   wieder. Abschalten unter _Kühlung → Smart Auto_ („Automatik startet von selbst …“); die Wahl bleibt über
   Neustarts.
2. **Vorrang:** Wer selbst eingreift („Automatik stoppen“, eine Stufentaste, Power), hat bis zum Ende der Fahrt
   Ruhe vor dem Selbststart. Nach 5 min Stillstand gilt die nächste Fahrt wieder als neu.
3. **Power:** Die Automatik drückt **nie** die Power-Taste. Ist der Lüfterzustand bekannt (Angabe beim Start,
   Power-Klick), bleibt er; sonst ist er „unbekannt“ und Smart Auto sendet nur Stufen. Ein- und Ausschalten
   erscheint als Empfehlung, erst der Klick sendet.
4. **Wiedergabe ansehen:** Unter _Training → Einheit → Lüfter: Auswertung und Wiedergabe_ stehen gesendete
   Stufen neben der Wiedergabe beider Algorithmen (Wechsel, Zeit je Stufe, Reaktion auf Intervalle).
5. **Zurück:** _Klassisch_ wählen – wirkt sofort, auch während die Automatik läuft, und bleibt über Neustarts.
   Ein Wechsel des Algorithmus oder des Reglers mitten in der Fahrt behält Stufe und Aufwärmen.

## Temperatur kalibrieren (Firmware 3.0)

Die Sensorstation in der Box misst ihre eigene Abwärme mit. Firmware 3.0 zieht die geschätzte Eigenwärme ab
(Endwert, Zeitkonstante, Offset) und rechnet die Luftfeuchte passend um.

- **Schnellabgleich:** _System → Klima_ – Thermometerwert neben der Box eingeben. Setzt die aktuelle Eigenwärme,
  ändert die Parameter nicht.
- **Genaue Kalibrierung:** Box mindestens 1 h stromlos (kalt), dann den Assistenten starten, alle 10–20 min den
  Thermometerwert eintragen, nach 2–3 h auswerten. Übernahme schreibt die Werte in die Sensorstation, liest sie
  zurück; „Rückgängig“ stellt die vorherigen wieder her.
- **Zustände:** _Restwärme unbekannt_ (nach Strom-aus, ca. 10 min ungenau), _Fehler_ (Sensor liefert nichts – die
  Regel nutzt dann keine Raumtemperatur).

## ESP32 aktualisieren

Firmware-Änderungen in `esphome/` mit ESPHome flashen (über WLAN: `esphome run sensorstation.yaml`). Während des
Flashens ist der ESP getrennt; SMART RAD zeigt das an und verbindet sich danach von selbst neu. Eine fest
gewählte Bluetooth-Adresse bleibt erhalten.
