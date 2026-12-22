# Hardwaretest: neue ESPHome-Firmware

Checkliste nach dem Flashen der neuen Firmware (`esphome/sensorstation.yaml`, `esphome/funkstation.yaml`).
Jeden Punkt abhaken; bei einem Fehler das Log des ESP32 (`esphome logs sensorstation.yaml`) und von SMART RAD
(`docker compose logs --tail=100 backend`) notieren.

## Vorher

- [ ] `esphome config sensorstation.yaml` und `esphome config funkstation.yaml` melden „Configuration is valid“.
- [ ] `secrets.yaml` enthält `web_password` und `api_encryption_key` (Vorlage: `secrets.example.yaml`; ein
      `ota_password` gibt es nicht mehr, Updates über WLAN sind mit dem API-Schlüssel verschlüsselt).
- [ ] Alte Firmware gesichert (ESPHome-Dashboard → Download) – für den Notfall.

## Funkstation

- [ ] Nach dem Flashen unter `http://smart-rad-fan.local` erreichbar (Benutzer `smart-rad`).
- [ ] SMART RAD → Einstellungen → Geräte und Verbindungen: Funkstation „Verbunden“, Adresse mit „(mDNS)“
      (oder „fest konfiguriert“).
- [ ] Fahren → Kühlung → Stufe von Hand: I, II, III einzeln senden – Lüfter wechselt jeweils hörbar.
- [ ] **Lüfter aus, dann Stufe I senden:** Er läuft los → _Kühlung → Ein und aus_ „Stufentaste schaltet den Lüfter
      ein“ bleibt an. Läuft er nicht los: Schalter aus.
- [ ] „Aus“ (Kühlung → Stufe von Hand) schaltet aus – auch direkt danach noch einmal gedrückt (kurz an, dann aus).
      Mit dem Schalter auf aus steht dort die Power-Taste: Lüfter schaltet um.
- [ ] Ab Firmware 3.1: im Webinterface der Funkstation zweimal schnell „Power umschalten“ → nur einmal gefunkt,
      Log „Power-Taste verworfen“. Stufe und Power direkt nacheinander → beide kommen an.

## Sensorstation

- [ ] Unter `http://smart-rad-sensor.local` erreichbar, Einträge „BLE Geräte in der Nähe“, „Puls Adresse“,
      „Trainer Adresse“ sichtbar.
- [ ] SMART RAD → Einstellungen → Geräte und Verbindungen → **Bluetooth in der Nähe** zeigt Trainer und
      Pulsgurt(e) mit Signalstärke.
- [ ] Raumtemperatur und Luftfeuchte plausibel (Fahren bzw. Einstellungen → Raumklima).

## Bluetooth-Slots

- [ ] **Automatisch:** Gurt anlegen → innerhalb von ~15 s Puls in SMART RAD, „Aktiver Pulsgurt“ zeigt den Namen.
- [ ] **Gurt wechseln:** ersten Gurt ablegen (oder Batterie raus), zweiten anlegen → nach ~15–30 s Puls vom
      zweiten Gurt, Name wechselt. Ab Firmware 3.1 auch, wenn der erste nur abgelegt wird und verbunden bleibt
      (Log: „liefert keinen Puls – ein anderer Gurt funkt, wechsle“).
- [ ] **Stummer Gurt (ab Firmware 3.2):** Puls läuft, Gurt ablegen und warten. Bleibt er verbunden, trennt die Station
      nach 30 s und verbindet neu (Log: „verbunden, sendet aber keinen Puls – verbinde neu“). Wieder anlegen → Puls
      kommt zurück; im Protokoll stehen Ausfall und Dauer.
- [ ] **Neustart in Automatik:** Sensorstation neu starten → verbindet sich wieder mit dem zuletzt genutzten Gurt,
      SMART RAD zeigt „Automatisch“ (nicht „Wahl unbekannt“).
- [ ] **Fest wählen:** in „Bluetooth in der Nähe“ bei einem Gurt „Wählen“ → Status „Fest: …“, nur dieser Gurt
      wird genutzt.
- [ ] **Fest übersteht Neustart:** Sensorstation neu starten (Taste „Sensorstation Neustart“) → verbindet sich
      wieder mit demselben Gurt, Status weiter „Fest: …“.
- [ ] Zurück auf **Automatisch** stellen.
- [ ] **Trainer aus und an:** KICKR vom Strom → SMART RAD zeigt innerhalb von 15 s „sendet keine Daten“ bzw.
      „nicht per Bluetooth verbunden“. Wieder an → nach ~20 s Leistung live.
- [ ] Zwift parallel (WLAN oder Bluetooth) steuert den Trainer weiterhin.

## Heizung (Shelly, ab 4.3)

Nur an der **neuen** Heizungs-Steckdose; andere Shellys nie schalten.

- [ ] _Einstellungen → Heizung_: „Im Netz suchen“ findet die Steckdose mit Name, Modell und Geräte-ID; Steckdosen,
      die etwas versorgen, stehen als „in Benutzung“ da und lassen sich nicht übernehmen.
- [ ] **Shelly-Einstellungen:** in der Shelly-App stehen nach dem Übernehmen „Nach Stromausfall: aus“, kein
      Auto-Ein und die Leistungsgrenze.
- [ ] **Aus bricht den Timer ab:** „Probe“, danach 1 min warten → die Steckdose bleibt aus. (Schaltet sie nach
      ~30 s wieder ein, bricht „aus“ den Rückfall-Timer nicht ab – Heizung nicht benutzen und melden.)
- [ ] **Rückfall-Timer:** ohne Heizung (nichts eingesteckt) „Jetzt vorheizen“, dann SMART RAD stoppen
      (`docker compose stop backend`) und die Uhrzeit notieren → die Steckdose schaltet nach spätestens 10 min
      selbst ab (Shelly-App). Danach `docker compose start backend`.
- [ ] **Timer verlängern:** während des Vorheizens in der Shelly-App den Timer beobachten – er beginnt alle 2 min
      neu (sonst pausiert die Heizung alle 10 min kurz; dann bitte melden).
- [ ] **Probe mit Heizung:** „Probe (10 s an)“ zeigt ungefähr die Leistung vom Typenschild; danach ist die
      Steckdose aus.
- [ ] **Echtes Vorheizen:** Thermometer neben die Sensorstation, „Jetzt vorheizen“ auf 15 °C → bei 15,3 °C aus,
      unter 14,5 °C wieder an; Energie und Kosten auf der Karte plausibel.
- [ ] **Sensor weg:** Sensorstation kurz vom Strom → Heizung sofort aus, Karte zeigt „Pause“.
- [ ] **Taste am Shelly:** ohne Vorheizen die Taste drücken → nach spätestens ~30 s wieder aus, Karte meldet
      „Heizung lief ohne Vorheizen“. Während des Vorheizens die Taste drücken → Vorheizen endet mit Meldung und
      schaltet nicht wieder ein.

## Strava (ab 4.4)

- [ ] _Einstellungen → Strava_: Client-ID und Secret eintragen, „Mit Strava verbinden“ → nach dem Zustimmen zurück
      in SMART RAD, Konto steht da.
- [ ] Eine beendete Fahrt hochladen → Link „Auf Strava ansehen“ öffnet die Aktivität mit Leistung, Puls und
      Trittfrequenz; Art und Name stimmen.
- [ ] Dieselbe Fahrt nochmal → kein zweites Mal auf Strava (Duplikat erkannt, Link bleibt).
- [ ] „Bild für Strava“ am Handy → Bild in der Strava-App bei der Aktivität hinzufügen, sieht gut aus.

## Während der Fahrt

- [ ] **ESP-Neustart während der Fahrt:** Sensorstation neu starten → SMART RAD zeigt „Sensorstation getrennt“,
      die Aufzeichnung läuft weiter (Lücke im Diagramm), nach ~30 s sind alle Werte wieder live,
      Einstellungen → Geräte und Verbindungen zeigt „1× neu gestartet“.
- [ ] Freier Speicher der Sensorstation (Einstellungen → Geräte und Verbindungen) bleibt über 20 kB.
