# Betrieb

Alles läuft in Docker. Befehle im Projektordner ausführen.

## Update und Rollback

```bash
./update.sh               # neuester Stand
./update.sh v2.1.0        # bestimmter Stand (Tag oder Commit)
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
{"status":"ok","version":"2.1.0","recording":false,"links":{"sensor":{"connected":true,"lastEventAgeSeconds":1},…},"database":{"ok":true,"error":null}}
```

- `ok`: beide ESP32 verbunden, Datenbank schreibt.
- `degraded`: ein ESP fehlt – SMART RAD läuft, zeigt den Grund in der Oberfläche.
- `error` (HTTP 503): die Datenbank schreibt nicht. Docker markiert den Container dann als ungesund.

## Einstellungen ändern

- **Geräte, Namen, Lüfterstufen, Regel-Eingänge:** `data/config.json` (Vorlage mit Erklärungen:
  `config.example.json`), danach `docker compose restart backend`. Ein Tippfehler wird beim Start mit Feldpfad
  gemeldet, z. B. `„fan.levels[1].button“ fehlt`.
- **Schwellen und Zeiten der Lüfterregel:** in der Oberfläche unter _Kühlung → Regelparameter_. Gilt sofort.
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

## ESP32 aktualisieren

Firmware-Änderungen in `esphome/` mit ESPHome flashen (über WLAN: `esphome run sensorstation.yaml`). Während des
Flashens ist der ESP getrennt; SMART RAD zeigt das an und verbindet sich danach von selbst neu. Eine fest
gewählte Bluetooth-Adresse bleibt erhalten.

## Umstieg von SMART RAD 2.0

2.1 läuft mit derselben Datenbank, denselben Einstellungen (`data/control.json`) und Sitzungen weiter. Neu:

1. **Host-Netz:** `compose.yaml` nutzt `network_mode: host` (für mDNS). SMART RAD bindet dann selbst an
   `SMART_RAD_BIND` aus `.env` – dort muss die LAN-Adresse des Servers stehen, sonst ist SMART RAD nur lokal
   erreichbar.
2. **Feste Adressen sind optional:** `SENSOR_URL` und `FAN_URL` in `.env` gelten weiter. Leer gelassen, sucht
   SMART RAD die ESP32 per mDNS (`smart-rad-sensor.local`, `smart-rad-fan.local`).
3. **Gerätenamen** für die Oberfläche in `data/config.json` eintragen (`devices.trainer.name` usw.), sonst steht
   dort „Smart-Trainer“, „Pulsgurt“, „Lüfter“.
4. **Neue Sensorstation-Firmware** (`esphome/sensorstation.yaml`) für die Bluetooth-Geräteauswahl. Ohne sie läuft
   alles wie bisher; nur „Geräte in der Nähe“ bleibt leer.
