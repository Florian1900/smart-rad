# Betrieb

Alles läuft in Docker. Befehle im Projektordner ausführen.

## Update und Rollback

```bash
./update.sh               # neuester Stand
./update.sh v4.0.0        # bestimmter Stand (Tag oder Commit)
./update.sh --rollback    # zurück zum Stand vor dem letzten Update
```

`update.sh` macht der Reihe nach:

1. bricht ab, wenn **gerade ein Training läuft** (mit `--force` geht es trotzdem – das Training läuft nach dem
   Neustart weiter) oder Projektdateien lokal geändert sind,
2. holt den neuen Stand (`git pull --ff-only`) und führt **alle Tests** aus – schlagen sie fehl, bleibt der alte
   Stand,
3. **sichert die Datenbank** nach `data/backups/vor-update-<Zeit>.sqlite` (auch bei gestopptem Container; die
   letzten 5 bleiben) – schlägt das fehl, bricht das Update ab (bewusst ohne Sicherung: `--no-backup`),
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
Einheit weiter. Die **Lüfterautomatik ist direkt nach einem Neustart aus**; wird weiter getreten, startet sie
nach 30 s von selbst (Selbststart, siehe _Smart Auto und Selbststart_) – außer der Nutzer hatte sie in dieser
Fahrt gestoppt oder selbst geschaltet. Der Lüfterzustand (an/aus) und dieser Stopp bleiben über den Neustart
gespeichert.

## Gesundheit prüfen

`http://<server>:3000/health` (ohne Anmeldung) liefert z. B.:

```json
{"status":"ok","version":"4.0.0","recording":false,"links":{"sensor":{"connected":true,"lastEventAgeSeconds":1},…},"database":{"ok":true,"error":null}}
```

- `ok`: beide ESP32 verbunden, Datenbank schreibt.
- `degraded`: ein ESP fehlt – SMART RAD läuft, zeigt den Grund in der Oberfläche.
- `error` (HTTP 503): die Datenbank schreibt nicht. Docker markiert den Container dann als ungesund.

## Einstellungen ändern

- **Geräte, Namen, Lüfterstufen, Regel-Eingänge:** `data/config.json` (Vorlage mit Erklärungen:
  `config.example.json`), danach `docker compose restart backend`. Ein Tippfehler wird beim Start mit Feldpfad
  gemeldet, z. B. `„fan.levels[1].button“ fehlt`.
- **Schwellen und Zeiten der Lüfterregel:** in der Oberfläche unter _Einstellungen → Regelung_ (Regelparameter,
  dazu Regelkette und Steuerprotokoll). Gilt sofort.
- **Smart Auto (ab 3.0):** _Einstellungen → Kühlung_ – Profil, persönlicher Regler „weniger ↔ mehr Wind“,
  Vorschläge aus den Komfort-Rückmeldungen, Verlauf und „Letzte Änderung rückgängig“.
- **Einstellungen sichern/übertragen:** _Einstellungen → Daten sichern_ – Export/Import als JSON. Enthält keine
  PIN, Passwörter oder Schlüssel; Freigaben von Smart Auto und Automatik werden nie importiert.
- **Anzeige (je Browser):** _Einstellungen → Anzeige_ – Zusatzfelder, Zeitfenster der Kurven, Geräteprofil
  (Handy, Tablet, Fernseher, PC; falls die Erkennung danebenliegt), „Bildschirm wach halten“ und Tastenkürzel.
- **PIN:** `./install.sh --pin`, dann `docker compose restart backend`. Alle Geräte müssen sich neu anmelden.
- **ESP-Passwort:** neues Passwort in `esphome/secrets.yaml` (`web_password`), beide ESP32 neu flashen, dann
  `secrets/esp_password` ändern und neu starten.

## Oberfläche

Drei Bereiche: _Fahren_ (`#/`), _Verlauf_ (`#/history`) und _Einstellungen_ (`#/settings`), dazu das
_Vollbild_ (`#/full`, Taste `F`) für Fernseher und Rolle. Lesezeichen aus 3.x (Übersicht, Fahrt, Race, TV,
Training, Kühlung, System) führen auf die passende neue Seite. Probleme stehen in der Statuszeile; ein Tipp darauf
führt zu _Einstellungen → Probleme und Abhilfe_.

**Vollbild am Handy (ab 4.5):** Hochkant und quer passt alles ohne Scrollen auf den Schirm. Nimmt Android das echte
Vollbild weg (Wischen vom Rand, Benachrichtigung), holt der nächste Tipp es zurück.

**Bildschirm wach halten:** Über HTTPS sperrt der Browser das Abschalten selbst (Wake Lock) – der sicherste Weg, am
Handy z. B. über die Tailscale-Adresse. Über `http://` läuft stattdessen ein unsichtbares, stummes Video. Bis 4.4
war es nur 1 × 1 Pixel groß; Chrome hielt den Bildschirm damit nicht wach. Seit 4.5 füllt es die Fläche. Geht es
trotzdem nicht (etwa im Energiesparmodus), steht im Vollbild „Display kann ausgehen – tippen“. Welches Verfahren
läuft, zeigt _Einstellungen → Anzeige_.

## Zugriff und Anmeldung

Die Werte stehen in `.env` neben `compose.yaml`, in `data/config.json` unter `server` oder in einer eigenen
`compose.override.yaml` daneben (unter `services: backend: environment:`; `docker compose` und `update.sh` lesen sie
automatisch mit); danach `docker compose up -d backend`.

- **Erlaubte Adressen (Schutz gegen DNS-Rebinding):** SMART RAD antwortet nur, wenn der Browser einen bekannten
  Namen im Host-Header schickt. Immer erlaubt: jede IP-Adresse (z. B. `http://192.168.1.201:3000`), `localhost`,
  der Rechnername des Servers (`http://debian:3000`, auch `debian.local`) und der Name aus `PUBLIC_ORIGIN`.
  Weitere Namen kommagetrennt in `ALLOWED_HOSTS`, ohne `http://` und Port:
  `ALLOWED_HOSTS=rad.fritz.box,*.example.org` (`*.` erlaubt alle Unternamen, `*` schaltet die Prüfung ab).
  Ein unbekannter Name bekommt HTTP 421 „Unbekannter Host-Name …“ und steht einmal im Log. `/health` ist
  ausgenommen (Docker-Healthcheck, `update.sh`).
- **Tailscale (`tailscale serve`):** HTTPS im Tailnet, der Zugang im Heimnetz bleibt:
  `sudo tailscale serve --bg --https=443 http://192.168.1.10:3000` – Ziel ist die LAN-Adresse aus `SMART_RAD_BIND`
  (ist 443 schon belegt, gehen auch 8443 oder 10000). Dann den HTTPS-Namen als `PUBLIC_ORIGIN` eintragen, z. B.
  `PUBLIC_ORIGIN=https://debian.tail1234.ts.net` (mit Port, wenn nicht 443). `COOKIE_SECURE=1` nur, wenn SMART RAD
  ausschließlich per HTTPS benutzt wird – sonst schickt der Browser das Anmelde-Cookie über `http://…` im Heimnetz
  nicht mehr mit. Andere `*.ts.net`-Namen werden nicht pauschal erlaubt. `PUBLIC_ORIGIN` wird vereinheitlicht
  (Kleinschreibung, ohne Standardport und `/`).
- **Hinter einem Reverse-Proxy:** `TRUST_PROXY=1` – dann zählt für die PIN-Sperre der letzte Eintrag aus
  `X-Forwarded-For` statt der Proxy-Adresse. Nur setzen, wenn SMART RAD ausschließlich über den Proxy erreichbar
  ist (sonst kann ein Browser die Adresse fälschen); bei `tailscale serve` nicht nötig.
- **PIN-Fehlversuche:** je Adresse nach 5 Fehlversuchen 5 Minuten gesperrt. Kommen von vielen Adressen
  zusammen mehr als 30 Fehlversuche in 5 Minuten, wird nur noch gebremst (höchstens eine PIN-Prüfung alle 2 s,
  Antwort 429 mit `Retry-After`) – die richtige PIN kommt nach kurzem Warten weiter durch. Jeder Fehlversuch und
  jede Sperre steht im Log (`docker compose logs backend | grep PIN`), die PIN selbst nie.
- **Sitzung:** 30 Tage; wer SMART RAD benutzt, bekommt höchstens einmal am Tag wieder volle 30 Tage. Der Fire
  TV muss die PIN also nur neu eingeben, wenn er 30 Tage nicht benutzt wurde.

## Sicherung

- **Automatisch:** jede Nacht um 03:30 eine Kopie der Trainingsdatenbank nach
  `data/backups/workouts-JJJJ-MM-TT.sqlite`, 14 Tage aufbewahrt (`backup.time`, `backup.keepDays` in
  `config.json`). Läuft gerade ein Training, wird danach gesichert.
- **Vor jedem Update:** `data/backups/vor-update-…sqlite`.
- **Wichtig:** Diese Kopien liegen auf demselben Server. Für echte Sicherheit `data/backups/` regelmäßig auf
  einen anderen Rechner oder ein NAS kopieren (z. B. per `rsync` im Cron, oder von einem Windows-PC aus mit einer
  geplanten Aufgabe und `scp`, die nur neue Dateien holt).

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
   wieder. Abschalten mit dem Schalter „Selbststart“ im Kühlung-Blatt (_Fahren → Kühlung_) oder unter
   _Einstellungen → Kühlung_; die Wahl bleibt über Neustarts.
   Ohne Trainer zählt ein gültiger Puls als Treten.
2. **Vorrang:** „Automatik stoppen“ gilt bis zum Ende der Fahrt – auch über einen Neustart. Nach 5 min ohne Treten
   gilt die nächste Fahrt wieder als neu. **Eine Stufe von Hand (ab 4.5)** stoppt ein laufendes Smart Auto nicht:
   Sie gilt sofort und 10 min lang genau so, dann regelt Smart Auto weiter und hat die Wahl gelernt. Bei
   „Klassisch“, vor dem Selbststart und mit der Power-Taste gilt weiter: Hand stoppt die Automatik.
3. **Ein/Aus (Power):** Die Power-Taste ist ein Umschalter, der Lüfter meldet nichts zurück.
   **Schaltet eine Stufentaste den Lüfter ein (Standard ab 4.5):** Dann ist der Zustand egal. Einschalten ist
   einfach die Stufe; ausschalten ist „Stufe I, 1,5 s Pause, Power“ – das endet immer bei aus, auch wenn SMART RAD
   sich geirrt hatte oder jemand die Fernbedienung benutzt hat. Kommt die Stufe nicht an, wird Power nicht gedrückt.
   _Probe:_ Lüfter ausschalten, Stufe I drücken. Läuft er nicht los, unter _Einstellungen → Kühlung → Ein und aus_
   den Schalter „Stufentaste schaltet den Lüfter ein“ ausschalten (`POST /api/control/smart {"levelStarts": false}`).
   **Ohne diese Eigenschaft** merkt sich SMART RAD den Zustand (an/aus, wer ihn gesetzt hat, wann) und speichert ihn
   über Neustarts. Ist er **bekannt**, schaltet die Automatik selbst: ein, sobald Smart Auto Wind will (Power, 1,5 s Pause, dann die
   Stufe – ein Auftrag); aus, wenn Smart Auto 2 min lang „Aus“ will (nach seiner eigenen Haltezeit) und am
   Fahrtende (5 min ohne Treten). Klassisch schaltet nur ein, aus nur am Fahrtende. Nie in einer Datenlücke.
   - **Entprellt:** mindestens 90 s zwischen zwei Power-Drücken, mindestens 3 min an bzw. aus, höchstens 4
     automatische Umschaltungen je Stunde – darüber nur noch Empfehlung (Klick) und ein Protokolleintrag.
     Einschalten über eine Stufentaste ist kein Power-Druck und zählt nicht mit.
   - **Nie wiederholt:** Schlägt ein Power-Druck fehl (Zeitüberschreitung, Netz), ist der Zustand
     „unbekannt“. Dann sendet die Automatik nur Stufen, bis jemand „Lüfter ist an/aus“ angibt (ohne Funk).
   - **Boost** bei bekannt ausgeschaltetem Lüfter schaltet ihn ein und geht auf die höchste Stufe; bei
     „unbekannt“ nur die höchste Stufe, mit Bestätigung.
   - **Abschaltbar** mit dem Schalter „Lüfter selbst ein- und ausschalten“ im Kühlung-Blatt bzw. unter
     _Einstellungen → Kühlung_ (`POST /api/control/smart {"autoPower": false}`): dann ist Ein/Aus wieder nur
     eine Empfehlung, die erst der Klick sendet. Die Simulation schaltet nur rechnerisch.
   - **Ohne Funkstation** sind Stufen, Power, Boost und die Ein/Aus-Empfehlung gesperrt.
4. **Wiedergabe ansehen:** Unter _Verlauf → Einheit → Lüfter_ stehen gesendete Stufen neben der Wiedergabe
   beider Algorithmen (Wechsel, Zeit je Stufe, Reaktion auf Intervalle).
5. **Zurück:** _Klassisch_ wählen – wirkt sofort, auch während die Automatik läuft, und bleibt über Neustarts.
   Ein Wechsel des Algorithmus oder des Reglers mitten in der Fahrt behält Stufe und Aufwärmen.
6. **So rechnet Smart Auto:** Kühlbedarf = Belastung (Leistung zur FTP, Puls zur HFmax – das Stärkere) +
   Raum + Wärmestau + persönlicher Regler/Komfort. Stufe I ab 30 %, II ab 65 %, III ab 88 %, mit Haltezeiten.
   - **In der Kälte (ab 4.5, unter 20 °C gleitend, ab 10 °C voll):** Die Wärmebilanz rechnet mit dem Wind, der
     wirklich weht: Zügiges Treten staut in Minuten Wärme, Wind kühlt wieder aus. Stufe I kommt etwas früher (26 %),
     II später (77 %), von Aus geht es immer erst auf I. Lockerlassen wirkt schneller, Aus kommt nach 45 s.
   - **Puls-Drift (ab 4.5):** Steigt der Puls bei gleicher Leistung um mehr als 5 Schläge, ist dir zu warm – bis zu
     15 Punkte mehr. **Fällt der Puls aus,** während du weitertrittst, bleibt sein Anteil stehen: Der Lüfter geht
     nicht aus, nur weil der Gurt schweigt.
   - **„Zu warm“/„zu kalt“ (ab 4.5):** wirkt sofort um eine Stufe, bleibt mindestens 5 min und wird für ähnliche
     Lagen (Temperatur, Belastung) gemerkt. _Einstellungen → Kühlung → Gelernt_ zeigt und löscht es.
   - **Raum:** 20 °C neutral, je Grad 4 Punkte (bis +24 bei 26 °C), unter 16 °C je Grad 2 Punkte bis 0 °C
     (−48). Feuchte über 60 % gibt im Warmen bis zu 6 Punkte mehr.
   - **Aufwärmen ohne Wind:** je nach Raum 15 min (bis 10 °C) bis sofort (ab 22 °C); harte Arbeit und ein
     aufheizender Raum verkürzen es.
   - **Wärmestau:** baut sich über die Fahrt auf (~25 min) und in Pausen ab (~15 min), aus der Leistung über dem,
     was die ruhende Luft im Raum abführt – in der kalten Hütte nur bei harter Arbeit.
   - **Mindestwind:** ab 23 °C beim Treten mindestens Stufe I (aus unter 22 °C); der Regler verschiebt die Grenze.
   - _Fahren → Kühlung_ zeigt die Anteile (Belastung, Raum, Wärmestau). Passt es dir nicht, „zu warm“/„zu kalt“
     drücken: nach drei Fahrten mit derselben Tendenz schlägt SMART RAD eine Anpassung des Reglers vor.

## FTP schätzen und testen (4.2)

- **Schätzung:** aus den Bestwerten der letzten 42 Tage, das Höchste aus 20 min × 0,95, 8 min × 0,90 und
  60 min × 1,00 (unplausible Fahrten zählen nicht). Liegt sie mindestens max(5 W, 2 %) über der FTP, erscheint ein
  Vorschlag unter _Verlauf → Fitness & Form_, _Einstellungen → Profil_ und vor dem Losfahren. Übernehmen setzt die
  FTP für neue Fahrten; „Nicht jetzt“ meldet sich erst bei 5 W mehr wieder.
- **Senken nur per Test:** _Fahren → FTP-Test_ startet die Aufzeichnung und führt durch Einfahren, 3 × 1 min zügig,
  locker, 20 min Test, Ausfahren (Phasen als Runden, Restzeit im Vollbild). Ergebnis Ø × 0,95; danach Vorschlag –
  auch nach unten. Abbrechen (×) lässt die Fahrt weiterlaufen.
- **Verlauf** der FTP mit Quelle steht unter der Karte; nach einem übernommenen Test zählen nur spätere
  Anstrengungen.

## Hütte vorheizen (4.3)

- **Steckdose einrichten:** Neuen Shelly (Gen2+, z. B. Plug S Gen3) mit der Shelly-App ins WLAN bringen und
  benennen („Heizung Hütte“), Heizung einstecken (Schalter/Thermostat am Heizgerät auf an), die Steckdose in der
  App **ausschalten**. Dann _Einstellungen → Heizung_: „Im Netz suchen“ oder IP-Adresse eingeben (nur das eigene
  Netz, z. B. `192.168.1.50`) → „Prüfen“ →
  Heizleistung eintragen → „Übernehmen“. Steckdosen, die gerade an sind, lassen sich nicht übernehmen – so wird nie
  versehentlich eine fremde Steckdose zur Heizung. Danach „Probe“: zeigt die gemessene Leistung.
- **Passwort (empfohlen):** In der Shelly-App unter Einstellungen → Authentifizierung ein Passwort setzen und
  dasselbe unter _Einstellungen → Heizung → Vorheizen_ eintragen. Ohne Passwort kann jeder im WLAN die Heizung
  schalten. Eine Steckdose mit Passwort zeigt die Suche mit „Passwort eingeben“: Passwort eintragen, „Prüfen“. Das Passwort steht nur in der Trainingsdatenbank (`data/`) und wird nie angezeigt oder exportiert.
- **Bedienen:** _Fahren → Hütte vorheizen_ – Ziel mit − / +, „Jetzt vorheizen“ oder „Warm um“ + „Planen“; per
  Tailscale auch unterwegs vom Handy. „Beenden“ schaltet sofort aus.
- **Nur SMART RAD heizt:** Wer die Heizung ohne Vorheizen einschaltet (Taste am Shelly, Shelly-App), dem schaltet
  SMART RAD sie nach spätestens ~30 s wieder aus. Ausschalten von außen beendet ein laufendes Vorheizen.
- **Sicherheitsnetz** und Regeln: siehe _Einstellungen → Heizung_ und CHANGELOG 4.3.0. Fällt SMART RAD aus, schaltet
  der Shelly nach spätestens 10 min selbst ab (Rückfall-Timer).
- **Im Mock:** `./dev.sh mock` startet eine simulierte Steckdose auf Port 3102 (Adresse `127.0.0.1:3102`);
  Szenarien `/mock?heater=on|off|nodraw|down`.

## Strava (4.4)

- **Einmal einrichten (ca. 5 min):** Auf strava.com/settings/api eine App anlegen (Name z. B. „SMART RAD“,
  Kategorie „Training“, Website beliebig). Als **Authorization Callback Domain** den Host eintragen, mit dem
  SMART RAD beim Verbinden geöffnet ist – ohne `http://` und ohne Port (z. B. `192.168.1.201` oder der
  `….ts.net`-Name); _Einstellungen → Strava_ zeigt ihn an. Dann dort Client-ID und Client-Secret eintragen,
  „Speichern“, „Mit Strava verbinden“, bei Strava zustimmen. Verbinden muss man nur einmal; hochladen geht danach
  über jede Adresse.
- **Klappt der Rücksprung nicht:** in SMART RAD „Rücksprung klappt nicht?“ → „Strava öffnen“, zustimmen, dann die
  Adresse aus der Adressleiste (lädt nicht, das ist richtig) einfügen. Strava erlaubt `localhost` immer – an der
  Callback-Domain nichts ändern.
- **Hochladen:** _Verlauf → Fahrt → Strava_ – Name, Beschreibung, Art prüfen, „Zu Strava hochladen“. Danach steht
  der Link zur Aktivität an der Fahrt. Titel- oder Notizänderungen danach gehen nicht mit. Aktivität auf Strava
  gelöscht oder „verarbeitet noch“ hängt: „Verknüpfung lösen“ bzw. „Zurücksetzen“, dann neu hochladen.
- **Bild:** „Bild für Strava“ speichert (bzw. teilt auf dem Handy über HTTPS) ein Bild mit Leistungsverlauf und
  Werten. In der Strava-App bei der Aktivität „Foto hinzufügen“ – per API geht das nicht.
- **Trennen:** widerruft den Zugang bei Strava; klappt das nicht (offline), unter strava.com/settings/apps
  entfernen. Andere Client-ID: erst trennen. Secret und Tokens stehen nur in `data/` (Trainingsdatenbank) – also
  auch in den Sicherungen unter `data/backups/`; die nur an sichere Orte kopieren. Nie im Einstellungs-Export.
- **Im Mock:** `./dev.sh mock` startet ein nachgebautes Strava (Client-ID `12345`, Secret 40× `f`).

## Temperatur kalibrieren (Firmware 3.0)

Die Sensorstation in der Box misst ihre eigene Abwärme mit. Firmware 3.0 zieht die geschätzte Eigenwärme ab
(Endwert, Zeitkonstante, Offset) und rechnet die Luftfeuchte passend um.

- **Schnellabgleich:** _Einstellungen → Raumklima_ – Thermometerwert neben der Box eingeben. Setzt die aktuelle
  Eigenwärme, ändert die Parameter nicht.
- **Genaue Kalibrierung:** Box mindestens 1 h stromlos (kalt), dann unter _Einstellungen → Raumklima →
  Kalibrierung_ den Assistenten starten, alle 10–20 min den Thermometerwert eintragen, nach 2–3 h auswerten.
  Übernahme schreibt die Werte in die Sensorstation, liest sie zurück; „Rückgängig“ stellt die vorherigen wieder
  her.
- **Zustände:** _Restwärme unbekannt_ (nach Strom-aus, ca. 10 min ungenau; ab Firmware 3.2 gleitet der Wert danach
  statt zu springen, und ein auskühlender Raum gilt nicht mehr als „Box war noch warm“), _Fehler_ (Sensor liefert nichts – die
  Regel nutzt dann keine Raumtemperatur).

## ESP32 aktualisieren

Firmware-Änderungen in `esphome/` mit ESPHome flashen (über WLAN: `esphome run sensorstation.yaml`). Während des
Flashens ist der ESP getrennt; SMART RAD zeigt das an und verbindet sich danach von selbst neu. Eine fest
gewählte Bluetooth-Adresse bleibt erhalten. Vorher prüfen: `./dev.sh firmware` (C++-Tests und
ESPHome-Konfiguration mit den Vorlagen-Secrets).
