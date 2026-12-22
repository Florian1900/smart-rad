# Änderungen

Format nach [Keep a Changelog](https://keepachangelog.com/de/1.1.0/), Versionen nach [SemVer](https://semver.org/lang/de/).

## [4.5.0] – 2026-12-22

Smart Auto für die kalte Hütte: rechnet mit der Wärme im Körper, hört auf „zu warm“/„zu kalt“ und braucht den
Zustand des Lüfters nicht mehr zu kennen. Dazu Firmware 3.2 mit zwei Fehlern weniger.

### Kühlung

- **Körpermodell:** In der Kälte zählt die Wärmebilanz aus Leistung und dem Wind, der wirklich weht. Der Wind kommt
  bei zügiger Fahrt nach Minuten, immer zuerst Stufe I, und macht Pausen, wenn du auskühlst. Steigt der Puls bei
  gleicher Leistung, kühlt SMART RAD mehr.
- **„Zu warm“/„Zu kalt“ wirken sofort** um eine Stufe, bleiben mindestens 5 min und werden für ähnliche Lagen
  gemerkt (_Einstellungen → Kühlung → Gelernt_, dort auch löschen).
- **Stufentaste schaltet den Lüfter ein** (Schalter unter _Kühlung → Ein und aus_, Standard an): „unbekannt“ hält
  Smart Auto nicht mehr auf. „Aus“ sendet Stufe I und dann Power und endet damit immer bei aus. Läuft dein Lüfter
  bei Stufe I nicht von selbst los, den Schalter ausschalten.
- **Geändert:** Eine Stufe von Hand stoppt Smart Auto nicht mehr. Sie gilt 10 min, dann regelt es weiter.
- **Pulsgurt fällt aus:** Der Anteil des Pulses am Kühlbedarf bleibt stehen, der Lüfter geht deshalb nicht aus.

### Sensorstation (Firmware 3.2 – neu flashen)

- **Behoben: Puls blieb für den Rest der Fahrt weg.** War der Gurt verbunden, aber stumm, wartete die Station
  endlos. Jetzt trennt sie nach 30 s und verbindet neu, danach mit wachsendem Abstand (bis 8 min).
- Lehnt der einzige Gurt dreimal ab, folgt der nächste Versuch nach 60 s statt nach 5 min.
- **Behoben: Temperatur sprang 10 min nach dem Einschalten** um bis zu 1,7 °C nach unten, wenn der Raum auskühlte.
- Funkstation: nur die Versionsnummer; mitflashen, sonst meldet SMART RAD unterschiedliche Firmware.

### Verbindungen

- **Pulsausfall sichtbar:** Protokoll und Fahrt nennen Beginn und Dauer; „Probleme“ unterscheidet „verbunden, aber
  stumm“ von „kein Gurt in Reichweite“.
- **Behoben:** Der Wächter trennt eine verstummte Station auch nach längerer Laufzeit.

### Oberfläche

- **Vollbild am Handy:** Der Bildschirm bleibt auch über `http://` an (das alte Ersatz-Video hielt ihn nicht wach).
  Nimmt Android das echte Vollbild weg, holt ein Tipp es zurück.
- **Runden** sind standardmäßig aus (_Einstellungen → Anzeige_).
- Wärme-Feld im Vollbild.

## [4.4.2] – 2026-12-19

### Anmeldung

- **PIN-Feld ohne Platzhalter:** Statt sechs leerer Kreise, an die ab der 7. Ziffer weitere angehängt wurden,
  zeigt ein Feld fester Größe (Platz für 12 Ziffern) einen Punkt je Ziffer. Leer steht „6–12 Ziffern“ darin, ab
  6 Ziffern werden die Punkte grün. Nichts springt, und die Seite verrät die Länge der PIN nicht.

## [4.4.1] – 2026-12-19

### Strava

- **Beschreibung mit normalen Werten** statt NP/IF/TSS, z. B. „⏱️ 1:02 h · ⚡ Ø 212 W · ❤️ Ø 148 bpm“,
  „🔄 Ø 88 rpm · 🔥 760 kcal · 🌡️ 16,3 °C“ und „Gefahren mit SMART RAD 🚴“ (kcal ≈ geleistete Arbeit in kJ).
- **Bild für Strava:** ein Bild (1080 × 1080) mit Name, Datum, Leistungsverlauf und bis zu sechs Werten. Auf dem
  Handy über HTTPS öffnet sich das Teilen-Menü, sonst wird es heruntergeladen. Anhängen geht nur in der Strava-App
  („Foto hinzufügen“), die Strava-API nimmt keine Bilder an.

## [4.4.0] – 2026-12-19

Fahrten per Knopf zu Strava hochladen – mit deiner eigenen Strava-API-App, ohne fremden Dienst dazwischen.

### Strava

- **Einrichten:** _Einstellungen → Strava_: Client-ID und Client-Secret der eigenen App von strava.com/settings/api
  eintragen (die Seite zeigt die passende „Authorization Callback Domain“), dann „Mit Strava verbinden“. Das
  Secret ist nur schreibbar; Secret und Tokens stehen nur in der Trainingsdatenbank (und damit in ihren
  Sicherungen), nie in einer Antwort, im Log oder im Einstellungs-Export. Der Rücksprung von Strava ist an einen
  einmaligen, 10 min gültigen `state` gebunden. Ausweichweg, falls der Rücksprung nicht klappt: Strava erlaubt
  `localhost` immer – nach dem Autorisieren die Adresse aus der Leiste einfügen. „Trennen“ widerruft den Zugang bei
  Strava, auch wenn gerade ein Zugang erneuert wird; eine andere Client-ID geht erst nach dem Trennen.
- **Hochladen:** an jeder beendeten Fahrt der Abschnitt _Strava_ mit Vorschlag zum Anpassen:
  - Name: der eigene Titel, sonst Tageszeit und Intensität aus dem IF (z. B. „🔥 Abendrunde · Sweet Spot“), beim
    FTP-Test das Ergebnis.
  - Beschreibung: Notizen und ein kurzer Block, z. B. „⚡ NP 238 W · IF 0,86 · TSS 74“, „🌡️ 16,3 °C · 💧 46 %“,
    „Gefahren mit SMART RAD“.
  - Art: „Radfahren drinnen“ (Trainer) oder „Virtuelle Fahrt“.

  Hochgeladen wird die TCX-Datei (Leistung, Puls, Trittfrequenz; gzip), danach steht der Link „Auf Strava ansehen“
  an der Fahrt. Ein Duplikat gilt als erledigt (mit Link), ein zweiter Klick lädt nicht doppelt; Fehler und
  Strava-Limit stehen im Klartext. „Verknüpfung lösen“ vergisst den Strava-Stand einer Fahrt (z. B. Aktivität auf
  Strava gelöscht), danach geht ein neuer Upload; hängt „verarbeitet noch“ über 10 min, lässt es sich zurücksetzen.
  Hochgeladen wird nur per Knopf, nie automatisch. Wer die Fahrt sieht, bestimmen die Strava-Einstellungen. Ein Bild
  lässt sich über die Strava-API nicht anhängen.

### API

- `GET /api/strava`, `POST /api/strava/app|connect|code|disconnect`, `DELETE /api/strava`,
  `GET /api/strava/callback` (Rücksprung, ohne Anmeldung, nur mit gültigem `state`),
  `GET|POST|DELETE /api/workouts/:id/strava`, `POST /api/workouts/:id/strava/check`.

## [4.3.0] – 2026-12-18

Die Hütte heizt vor: SMART RAD schaltet eine Shelly-Steckdose mit der Heizung – jetzt oder „warm um 18:00“.

### Heizung

- **Einrichten:** _Einstellungen → Heizung_ sucht Shellys (Gen2+, z. B. Plug S Gen3) per mDNS oder prüft eine
  Adresse. Übernommen wird nur eine ausgeschaltete Steckdose; gespeichert wird ihre **Geräte-ID**, nicht die IP.
  Optional mit dem Passwort der Steckdose (Digest SHA-256; nur setzbar, nie lesbar). Im Shelly werden „nach
  Stromausfall aus“, kein Auto-Ein und eine Leistungsgrenze (Heizleistung × 1,2) gesetzt. „Probe“ schaltet bis zu 12 s ein und
  misst die Leistung.
- **Vorheizen:** Karte _Hütte vorheizen_ auf _Fahren_ – „Jetzt vorheizen“ auf ein Ziel (8–22 °C, Standard 15 °C)
  oder „Warm um“ eine Uhrzeit: Der Start richtet sich nach der gelernten Aufheizrate (Median der letzten Male bei
  ähnlicher Starttemperatur, anfangs vorsichtig 0,25 °C/min; Vorlauf 10–120 min). Die Karte zeigt Raum → Ziel,
  Watt, „warm um ~18:12“, Energie und Kosten (Strompreis einstellbar).
- **Regel:** aufheizen bis Ziel + 0,3 °C, dann halten (ein unter Ziel − 0,5 °C), höchstens alle 3 min schalten.
  Warm ohne Fahrt: nach 45 min (einstellbar) aus. In der Fahrt heizt sie bis zum Ziel und geht für den Rest der
  Fahrt aus, sobald der Lüfter läuft oder der Raum Ziel + 1 °C erreicht; nach der Fahrt bleibt sie aus.
- **Sicherheitsnetz:** eingeschaltet wird nur mit Rückfall-Timer im Shelly (10 min, alle 2 min erneuert) – fallen
  App, Server oder WLAN aus, schaltet die Steckdose selbst ab. Vor jedem Schalten prüft SMART RAD die Geräte-ID
  (neue IP per mDNS); eine andere Steckdose wird nie geschaltet – Antworten und Anmeldung zählen nur von der
  eigenen (Geräte-ID in jeder Antwort, Digest nur SHA-256), Adressen nur IPv4 im eigenen Netz. Vor jedem Start
  prüft SMART RAD „nach Stromausfall aus“ und „kein Auto-Ein“ im Shelly; lässt sich das nicht setzen, heizt sie
  nicht. Ausschalten von außen (Taste, Shelly-App, Schutzabschaltung) beendet das Vorheizen, nie wieder ein.
  Sofort aus und Ende bei: keiner verlässlichen
  Raumtemperatur (5 min Geduld, solange aus), Raumgrenze (Standard 26 °C), mehr als 3 h, Fehlermeldung der
  Steckdose, Stecker über 70 °C, unter 50 W für 2 min oder über Heizleistung × 1,3. Läuft die Heizung ohne
  Vorheizen (beim Start von SMART RAD, Taste, Shelly-App), wird sie ausgeschaltet – mit Wiederholung, bis es
  klappt; ein laufendes Vorheizen geht nach einem Neustart weiter. Springt die Uhr zurück (NTP), laufen Abfragen
  und Erneuern weiter.

### API

- `GET /api/heater`, `GET /api/heater/discover`, `POST /api/heater/probe|setup|settings|test|start|stop`,
  `DELETE /api/heater`; der Live-Strom trägt `training.heater`.

## [4.2.0] – 2026-12-17

FTP schätzt sich aus den eigenen Fahrten; dazu ein geführter 20-min-Test.

### FTP

- **Schätzung:** aus den Bestwerten der letzten 42 Tage – das Höchste aus 20 min × 0,95, 8 min × 0,90 und
  60 min × 1,00. Fahrten mit unplausiblen Spitzen (5 s über 2000 W, 20 min über 600 W) zählen nicht. Die Karte
  zeigt die Quelle („aus 290 W über 20 min am 14.12.“).
- **Vorschlag statt Automatik:** Liegt die Schätzung mindestens max(5 W, 2 %) über der FTP, schlägt SMART RAD die
  neue FTP vor (_Verlauf → Fitness & Form_, _Einstellungen → Profil_, vor dem Losfahren). „Nicht jetzt“ merkt
  sich den Wert; erst 5 W mehr meldet sich wieder. **Gesenkt wird nur nach einem Test** – lockeres Fahren drückt
  die FTP nie. Gab es 6 Wochen keine harte Anstrengung, kommt der Hinweis „ungeprüft – Test fahren?“.
- **20-min-Test:** _Fahren → FTP-Test_ führt durch Einfahren (10 min), 3 × 1 min zügig, 5 min locker, 20 min Test
  und Ausfahren. Die Phasen werden als Runden gesetzt; Phase und Restzeit stehen in _Fahren_ und im Vollbild.
  Ergebnis: Ø 20 min × 0,95, danach ein Vorschlag (auch nach unten). Lücken über 10 % machen den Test ungültig.
  Der Test läuft auf dem Server weiter, auch nach einem Neustart.
- **Verlauf:** Jede Änderung von FTP, Gewicht oder HFmax wird mit Quelle (manuell, Schätzung, Test) gespeichert.
  Alte Fahrten behalten ihre FTP vom Start (TSS bleibt).
- Bestwerte über 8 und 60 min werden je Fahrt mitgespeichert (Rechenstand 2; ältere Fahrten rechnet die
  Übersicht schrittweise nach).

### API

- `GET /api/athlete/ftp-estimate`, `POST /api/athlete/ftp-estimate/accept|dismiss`,
  `POST /api/ftp-test/start|cancel`; der Live-Strom trägt `training.ftpTest`.

## [4.1.0] – 2026-12-17

Smart Auto für kalte Hütten, Heizung und lange Fahrten; Firmware 3.1 erkennt Geräte besser.

### Smart Auto

- **Kälte zählt bis 0 °C:** Unter 16 °C wirkt jedes Grad halb so stark weiter (4 °C: −40 statt −16 Prozentpunkte
  Kühlbedarf). In der kalten Hütte bleibt Grundlage ohne Wind; an der Schwelle kommt erst Stufe I, Stufe II erst
  nach gut einer halben Stunde (vorher nach 7 min). Heizt die Hütte auf, kommt der Wind stufenlos mit der Wärme.
- **Wärmestau:** Was die ruhende Luft im Raum nicht abführt, staut sich über die Fahrt langsam auf (~25 min) und
  baut sich in Pausen wieder ab (~15 min) – aus der Leistung, nicht dem Puls (der zählt schon in der Belastung).
  Kalte Luft führt viel ab: dort staut sich nur harte Arbeit, im warmen Raum schon Grundlage. Bei 24 °C und 70 %
  FTP kommt Stufe II nach ~25 statt ~53 min. Ersetzt den kleinen Zuschlag für lange Fahrten.
- **Mindestwind ab 23 °C:** Beim Treten mindestens Stufe I, auch ganz locker (vorher bei 24 °C unter ~54 % FTP nie
  Wind); aus erst unter 22 °C. Persönlicher Regler und „zu kalt/zu warm“ verschieben die Grenze (4 Punkte = 1 °C),
  bei unsicherer Temperatur gilt er nicht.
- **Anzeige:** _Kühlung_ zeigt, woraus der Kühlbedarf besteht – Raum, Wärmestau, Mindestwind.

### Doku

- HTTPS per `tailscale serve`: Ziel ist die LAN-Adresse, `COOKIE_SECURE` nur ohne Zugang per http im Heimnetz.

### Firmware 3.1 (beide ESP32)

- **Geräteerkennung:** „auto“ nimmt zuerst das zuletzt genutzte Gerät (im Flash), sonst das stärkste in der Nähe –
  nie eines unter −90 dBm (Nachbarn). Liefert ein verbundener Gurt 20 s keinen Puls und ein anderer funkt, wechselt
  die Sensorstation; ein Gerät, das dreimal ablehnt, wählt sie 5 min nicht. KICKR HEADWIND und KICKR CLIMB zählen
  nicht mehr als Trainer. Ein verbundenes Gerät bleibt in „BLE Geräte in der Nähe“, auch wenn es nicht mehr wirbt;
  gewählte Geräte stehen dort zuerst.
- **Nach einem Neustart** zeigen „Puls Adresse“ und „Trainer Adresse“ wieder die gespeicherte Wahl.
- **Härter:** strenge Adressprüfung (kein `-1`, `0x`, Null- oder Broadcast-Adresse), höchstens 24 gemerkte Geräte,
  Gerätenamen UTF-8-sicher gekürzt, unplausible Messwerte (über 3000 W, 250 1/min, 100 km/h, Puls unter 25 oder
  über 250) verworfen, WLAN mindestens WPA2. Funkstation: Befehle laufen nacheinander statt sich zu überlagern,
  ein zweiter Power-Druck innerhalb von 2 s wird verworfen, kein Log-Strom übers WLAN.
- Bluetooth-Kern als getestetes C++ (`esphome/smart_rad_ble.h`, `esphome/tests/ble_test.cpp`); `./dev.sh firmware`
  prüft zusätzlich die ESPHome-Konfiguration aller Firmwares.

## [4.0.0] – 2026-12

Neue Oberfläche mit drei Bereichen für Handy, Tablet, Fernseher und PC, am Fire TV ganz mit der Fernbedienung.
Mehr Sportler-Kennzahlen (Leistungskurve, Fitness & Form). Smart Auto schaltet den Lüfter selbst ein und aus.

### Neu

- **Drei Bereiche und Vollbild:** _Fahren_ (`#/`), _Verlauf_ (`#/history`, eine Einheit unter `#/history/<id>`),
  _Einstellungen_ (`#/settings/<seite>`) und das **Vollbild** (`#/full`), das Race und TV ersetzt. Alte Adressen
  leiten weiter: `#/overview`, `#/ride` → `#/`; `#/race`, `#/tv` → `#/full`; `#/training` → `#/history`;
  `#/cooling` → `#/settings/cooling`; `#/system` → `#/settings`.
- **Geräteprofile** Handy, Tablet, Fernseher und PC – automatisch erkannt, unter _Einstellungen → Anzeige_
  festlegbar. Fire TV komplett mit dem Steuerkreuz, Handy auch quer. Tasten: `L` bzw. Play/Pause Runde, `F`
  Vollbild, `Esc` schließt; am PC `1`/`2`/`3` für die drei Bereiche.
- **Fahren:** bereit mit Raumklima, Kühlung, Geräte-Ampel, Start mit Titel, „Diese Woche“ (Zeit, Einheiten, kJ,
  TSS, Tagesbalken, Fitness und Form) und letzter Einheit; unterwegs große Leistung mit Zone, Puls, Kadenz, vier
  wählbare Zusatzfelder (Voreinstellungen Race, Endurance, Intervalle, Recovery), Zeit in Zonen live, Kühlleiste
  und Kurven mit Zonenfläche.
- **Verlauf:** Summen, Trainingsvolumen, **Fitness & Form** (CTL 42 Tage, ATL 7 Tage, TSB), Zeit in Zonen,
  Bestwerte mit W/kg, Leistungsprofil und die Einheiten mit Suche.
- **Einheit:** Kennzahlen mit Effizienz (EF), Variabilität (VI) und Pw:HR-Entkopplung, Leistung als Fläche in
  Zonenfarben, **Leistungskurve** (Bestleistung je Dauer von 1 s bis 3 h), Runden, Zonen, Raumklima, Lüfter mit
  Wiedergabe, Notizen, Export. Titel umbenennbar (`POST /api/workouts/title`).
- **Einstellungen** in zehn Seiten: Kühlung, Regelung, Raumklima, Geräte und Verbindungen, Probleme und Abhilfe,
  Athletenprofil, Anzeige, Daten sichern, Protokoll, Zugang.
- **Ereignisprotokoll** vollständig (Gerätewechsel, Aufzeichnung gestartet/beendet/fortgesetzt, Lüfter-Fehler),
  Probleme auch im Vollbild, „Bildschirm wach halten“ wählbar (Automatisch, Immer auf Fahren, Nie).
- **Neuer Login** mit großem Ziffernblock für Touch, Tastatur und Fernbedienung.
- **Live-Strom v2** (`/api/events?v=2`): 1×/s nur Messwerte und geänderte Lüfterfelder, das volle Bild nur bei
  Änderungen – unter 1 KB/s. **`/api/app`** liefert alles für den Start in einer Antwort.
- **Browser-Rauchtest** für vier Geräteprofile mit Leistungsmessung (`./dev.sh smoke`), Simulator mit
  Beispiel-Historie (`--history=N`).

### Geändert

- **Smart Auto schaltet den Lüfter selbst ein und aus (Power)** – nur von einem bekannten Zustand (an/aus) aus,
  entprellt (90 s Abstand, 3 min Mindestzeit, höchstens 4 je Stunde) und nie wiederholt; bei „unbekannt“ nie,
  dann nur Stufen bis zur Angabe „Lüfter ist an/aus“. Aus nach 2 min „Aus“ und am Fahrtende. Abschaltbar
  („Lüfter selbst ein- und ausschalten“). Ersetzt die 3.0-Regel „Power nur per Klick“.
- Ohne Funkstation sind Boost, Power, Stufen und die Ein/Aus-Empfehlung gesperrt.
- **Live-Ansicht schneller:** ≈ 9–11 ms statt ~18 ms Arbeit je Live-Bild (bei 4-facher CPU-Drosselung).
- Die Selbststart-Sperre nach einem Eingriff übersteht einen Neustart und endet nach 5 min ohne Treten; Puls zählt
  als Treten, wenn die Leistung fehlt.
- Der Verlauf rechnet Kennzahlen beim Stopp vor (`workout_insights`) und Fehlendes schrittweise nach, statt den
  Server zu blockieren.
- `update.sh` bleibt nach Fehler oder Rollback auf dem Branch, sichert auch bei gestopptem Container (Ausweg
  `--no-backup`), testet mit dem Node-Image des neuen Dockerfiles und behält die letzten 5 Sicherungen vor Updates.
  `install.sh` startet keinen Container als root und führt `.env` nicht mehr aus. Compose mit Log-Rotation,
  Speicher- und Prozessgrenze.
- Saubere Statuscodes (400/404/405/409/503); der Import meldet nur wirklich Übernommenes.
- Firmware: Updates über WLAN auch in `funk-codes-lernen` verschlüsselt; die CI führt die Firmware-Tests aus.

### Behoben

- Die Aufzeichnung endete nach 30 min, wenn nur Puls oder Kadenz kamen.
- Algorithmuswahl rollt bei Speicherfehler zurück, klassischer Boost wirkt sofort, die Empfehlung verschwindet in
  Datenlücken, Regelwatt sind bei getrennter Sensorstation sofort ungültig.
- Firmware: Beim Trennen kommt „kein Wert“ trotz Drosselung (`throttle_with_priority`) sofort durch.

### Entfernt

- Die 14 Module der 3.x-Oberfläche (`actions`, `climate`, `coolbar`, `cooling`, `data`, `diagnosis`, `hud`,
  `keys`, `live`, `overview`, `ride`, `router`, `system`, `training`).
- Race- und TV-Seite – aufgegangen im Vollbild.
- Schnellstart „Training + Automatik“ – der Selbststart übernimmt.

### Sicherheit

- Nur bekannte Host-Namen (Schutz gegen DNS-Rebinding, sonst 421; `ALLOWED_HOSTS`, `PUBLIC_ORIGIN`),
  `TRUST_PROXY` für Reverse-Proxys, Server-Timeouts.
- PIN-Fehlversuche stehen im Log; global wird nur gebremst statt gesperrt, die Sitzung verlängert sich bei Nutzung.
- Die Automatik drückt Power nie bei unbekanntem Zustand, nie in einer Datenlücke und nie wiederholt; Simulation
  und Schattenbetrieb senden nichts.
- Die Datenbank bekommt nur eine neue Tabelle – 3.0 läuft mit ihr weiter (Rückweg).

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
