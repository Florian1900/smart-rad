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
- [ ] Power-Taste (mit Bestätigung): Lüfter schaltet um.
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

## Während der Fahrt

- [ ] **ESP-Neustart während der Fahrt:** Sensorstation neu starten → SMART RAD zeigt „Sensorstation getrennt“,
      die Aufzeichnung läuft weiter (Lücke im Diagramm), nach ~30 s sind alle Werte wieder live,
      Einstellungen → Geräte und Verbindungen zeigt „1× neu gestartet“.
- [ ] Freier Speicher der Sensorstation (Einstellungen → Geräte und Verbindungen) bleibt über 20 kB.
