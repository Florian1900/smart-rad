# SMART RAD nachbauen

Diese Anleitung führt Schritt für Schritt von der Teileliste bis zur ersten Fahrt. Du brauchst keine
Programmierkenntnisse, aber etwas Geduld beim Löten oder Stecken und einen Rechner mit Linux, macOS oder Windows
zum ersten Flashen der ESP32.

Rechne für den ersten Aufbau mit einem Nachmittag, fürs Gehäuse kommen rund 15 h Druckzeit dazu.

## 1. Teileliste

| Teil                                                                          | Wofür                                        | Bezugsideen                                         | ca. Preis   |
| ----------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------- | ----------- |
| 2 × ESP32-Entwicklerboard (z. B. „ESP32 DevKitC“ oder „NodeMCU-32S“, mit USB) | Sensorstation und Funkstation                | Elektronik-Versand, Maker-Shops, Online-Marktplätze | je 6–10 €   |
| SHT31-Sensorplatine (I²C, 3,3 V)                                              | Raumtemperatur und Luftfeuchte               | Maker-Shops (oft „GY-SHT31-D“)                      | 4–8 €       |
| 433-MHz-Sender FS1000A                                                        | Funkbefehle an den Lüfter                    | meist im Set mit Empfänger                          | 2–4 € (Set) |
| 433-MHz-Empfänger (RXB6 empfohlen, läuft an 3,3 V)                            | nur einmal: Codes der Fernbedienung auslesen | im Set mit dem Sender                               | –           |
| Draht ca. 20 cm (z. B. Klingeldraht)                                          | Antennen 17,3 cm                             | Baumarkt                                            | –           |
| Steckbrett-Kabel (Dupont, Buchse–Buchse)                                      | Verkabelung ohne Löten                       | Maker-Shops                                         | 3 €         |
| 2 × USB-Netzteil (5 V, 1 A) + USB-Kabel                                       | Stromversorgung der ESP32                    | vorhanden oder Elektronikmarkt                      | –           |
| _oder_ Micro-USB-Y-Ladeverteiler (z. B. Delock 65440) + 1 Netzteil 5 V / 2 A  | ein Kabel für beide ESP32 im Gehäuse         | Elektronik-Versand                                  | ca. 5 €     |
| Gehäuse aus dem 3D-Drucker (optional)                                         | beide ESP32 in einer Box                     | [hardware/gehaeuse-v5](../hardware/gehaeuse-v5/)    | 232 g PETG  |
| Shelly-Steckdose Gen2+/Gen3, z. B. Plug S Gen3 (optional)                     | Hütte vorheizen                              | Elektronikmarkt, Online-Shops                       | ca. 20 €    |
| Smart-Trainer mit Bluetooth-FTMS (z. B. Wahoo KICKR, Tacx, Elite)             | Leistung, Kadenz, Geschwindigkeit            | –                                                   | –           |
| Bluetooth-Pulsgurt (Heart Rate Profile, z. B. COROS, Polar, Garmin HRM-Dual)  | Puls                                         | –                                                   | –           |
| Standventilator mit 433-MHz-Funkfernbedienung                                 | Kühlung                                      | –                                                   | –           |
| Server: Raspberry Pi 4/5, Mini-PC oder NAS mit Docker                         | SMART RAD                                    | –                                                   | –           |

**ESP32-S3 statt ESP32?** Sollte gehen und hätte mehr Reserven, ist aber nicht getestet. In `esphome/*.yaml` dann
Board und Pins anpassen (GPIO22 gibt es beim S3 z. B. nicht).

**Ohne Lüfter, Pulsgurt oder Temperatursensor?** Geht auch: das Teil in `data/config.json` unter `devices`
abschalten (`"enabled": false`). Die Oberfläche blendet es dann aus.

> Hinweis zu 433 MHz: Das Band ist in Europa für Kurzstreckenfunk wie Funkfernbedienungen freigegeben, mit
> Grenzen für Sendeleistung und Sendedauer (in Deutschland 10 mW ERP, höchstens 10 % Sendedauer). Nutze den
> FS1000A an 5 V ohne Verstärker (nicht an 12 V), sende nur die Codes deiner eigenen Fernbedienung und informiere
> dich bei Zweifeln über die Regeln in deinem Land.

## 2. Verkabelung

### Sensorstation: ESP32 + SHT31

| SHT31     | ESP32  |
| --------- | ------ |
| VIN / VCC | 3V3    |
| GND       | GND    |
| SDA       | GPIO21 |
| SCL       | GPIO22 |

Den SHT31 möglichst nicht direkt neben den ESP32 setzen (der wird warm) – 10 cm Kabel reichen. Trainer und
Pulsgurt verbinden sich per Bluetooth, dafür ist keine Verkabelung nötig. Die Sensorstation sollte nicht
weiter als etwa 3 m vom Trainer entfernt stehen.

### Funkstation: ESP32 + FS1000A

| FS1000A        | ESP32                                |
| -------------- | ------------------------------------ |
| DATA           | GPIO26                               |
| VCC            | 5V / VIN (mehr Reichweite als 3,3 V) |
| GND            | GND                                  |
| ANT (Lötpunkt) | 17,3 cm gerader Draht                |

**Warum 17,3 cm?** Das ist ein Viertel der Wellenlänge bei 433,92 MHz (λ/4 ≈ 17,3 cm). Ohne Antenne reicht der
Sender oft nur einen Meter weit. Den Draht gerade nach oben oder zur Seite führen.

### Gehäuse (optional)

Beide ESP32 passen in eine gedruckte Box: ein Kabel raus, keine Schrauben, kein Steckbrett. Innen hängen beide
Boards an einem Y-Ladeverteiler. Dateien, Druckwerte und Kurzanleitung: [hardware/gehaeuse-v5](../hardware/gehaeuse-v5/),
die bebilderte Anleitung mit Schablone in [START.pdf](../hardware/gehaeuse-v5/START.pdf).

Erst alles offen aufbauen und testen (Abschnitte 3–8), dann einbauen. Zum Flashen per USB den Y-Verteiler
abziehen und nur den einen ESP32 an den PC hängen.

![Gehäuse innen](bilder/gehaeuse-innen.jpg)

## 3. ESPHome vorbereiten

ESPHome baut aus den YAML-Dateien in `esphome/` die Firmware. Am einfachsten über Docker auf deinem Rechner:

```bash
cd esphome
cp secrets.example.yaml secrets.yaml      # WLAN und Passwörter eintragen
docker run --rm -v "$PWD:/config" ghcr.io/esphome/esphome:2026.10.0 config sensorstation.yaml
```

`config` prüft die Dateien, ohne etwas zu verändern. In `secrets.yaml`:

- `wifi_ssid`, `wifi_password`: dein WLAN (2,4 GHz – ESP32 können kein 5 GHz),
- `web_password`: ein langes, zufälliges Passwort für den Webserver beider ESP32. Dasselbe Passwort gibst du
  später bei `./install.sh` ein,
- `api_encryption_key`: ein Schlüssel für die ESPHome-API **und** die verschlüsselten Updates über WLAN (OTA)
  aller ESP32-Firmwares, erzeugen mit `openssl rand -base64 32`. Ein `ota_password` gibt es nicht mehr.

`secrets.yaml` nie veröffentlichen. Sie steht in `.gitignore`, ebenso der Build-Ordner `.esphome/`, in dem die
Passwörter beim Kompilieren ebenfalls landen.

## 4. Funkcodes der Lüfter-Fernbedienung auslesen

Jede Fernbedienung sendet eigene Codes. `funkstation.yaml` enthält die Codes eines Vacmaster Cardio54 – für
deinen Lüfter brauchst du deine eigenen.

1. Den **Empfänger** an den ESP32 der Funkstation anschließen: DATA → GPIO27, VCC → **3V3**, GND → GND, ebenfalls
   mit 17,3-cm-Antenne. Die Pins des ESP32 vertragen höchstens 3,3 V – ein Empfänger an 5 V liefert auch sein
   Datensignal mit 5 V. Der RXB6 läuft an 3,3 V. Ein XY-MK-5V braucht 5 V: dann DATA über einen Spannungsteiler
   anschließen (DATA → 10 kΩ → GPIO27, GPIO27 → 20 kΩ → GND).
2. Die Lern-Firmware per USB flashen und das Log öffnen:
   ```bash
   docker run --rm -it --device=/dev/ttyUSB0 -v "$PWD:/config" ghcr.io/esphome/esphome:2026.10.0 run funk-codes-lernen.yaml
   ```
   (Unter Windows/macOS geht es auch im Browser mit [ESPHome Web](https://web.esphome.io).)
3. Die Fernbedienung nah an den Empfänger halten und **jede Taste einzeln** drücken. Im Log erscheinen Zeilen wie
   ```
   Received RCSwitch Raw: protocol=1 data='000010101100100111011000'
   ```
   Kommt bei einem Tastendruck mehrmals dieselbe Bitfolge, ist sie richtig. Notiere sie je Taste.
4. In `funkstation.yaml` die `code:`-Werte der Tasten ersetzen. Weichen Pulsdauer oder Protokoll ab (andere
   `protocol=`-Nummer im Log), die `protocol:`-Angaben entsprechend anpassen
   ([ESPHome: RC-Switch](https://esphome.io/components/remote_transmitter.html)).
5. Hat dein Lüfter mehr oder weniger als drei Stufen, Tasten in `funkstation.yaml` ergänzen oder entfernen und
   in SMART RADs `data/config.json` unter `fan.levels` dieselben Namen eintragen.

Den Empfänger danach wieder abklemmen – er wird nicht mehr gebraucht.

## 5. ESP32 flashen

Beim ersten Mal per USB, danach geht es über WLAN.

```bash
docker run --rm -it --device=/dev/ttyUSB0 -v "$PWD:/config" ghcr.io/esphome/esphome:2026.10.0 run sensorstation.yaml
docker run --rm -it --device=/dev/ttyUSB0 -v "$PWD:/config" ghcr.io/esphome/esphome:2026.10.0 run funkstation.yaml
```

- Den USB-Port findest du unter Linux mit `ls /dev/ttyUSB* /dev/ttyACM*`. Unter Windows und macOS reicht
  Docker nicht an USB heran: dort die Firmware mit `… compile …` bauen und mit [ESPHome Web](https://web.esphome.io)
  im Browser (Chrome/Edge) aufspielen.
- Klappt das Hochladen nicht, beim Start die **BOOT**-Taste am ESP32 gedrückt halten.
- Danach sind die ESP32 im WLAN als `smart-rad-sensor.local` und `smart-rad-fan.local` erreichbar.
  Test im Browser: `http://smart-rad-fan.local` (Benutzer `smart-rad`, Passwort `web_password`) – dort kannst
  du die Lüfter-Tasten schon ausprobieren.
- **Updates über WLAN** sind verschlüsselt (`ota: encryption:` mit `api_encryption_key`, ab ESPHome 2026.9).
  Läuft auf einem ESP32 noch eine ältere Firmware mit `ota: password:`, geht der Umstieg in zwei Updates: erst
  mit dem alten `password:` (und dem `api_encryption_key`) auf ESPHome 2026.10 flashen, dann mit `encryption:`
  ([ESPHome: OTA-Verschlüsselung](https://esphome.io/components/ota/esphome/)) – oder einmal per USB flashen.

## 6. Bluetooth-Geräte

Feste Bluetooth-Adressen sind nicht nötig. Die Sensorstation sucht selbst nach Pulsgurten (Heart Rate Service
`0x180D`) und Trainern (Fitness Machine Service `0x1826`) und verbindet sich im Modus **Automatisch**:

- **Puls:** zuerst mit dem zuletzt genutzten Gurt, sonst mit dem stärksten in der Nähe. Wer zwei Gurte hat,
  legt einfach den anderen an: Liefert der verbundene 20 s keinen Puls, wechselt die Sensorstation.
- **Trainer:** zuerst mit dem zuletzt genutzten, sonst mit dem stärksten Trainer in Reichweite.
- Geräte mit schwachem Signal (unter −90 dBm, z. B. beim Nachbarn) wählt die Automatik nie neu, ein Gerät, das
  dreimal ablehnt, 5 Minuten lang nicht. Wahoos Zubehör ohne Trainerdaten (KICKR HEADWIND, KICKR CLIMB) zählt
  nicht als Trainer.

In SMART RAD unter **Einstellungen → Geräte und Verbindungen** (Abschnitt „Bluetooth in der Nähe“) siehst du
alle gefundenen Geräte mit Name, Adresse und Signalstärke und kannst eines **fest wählen** („Wählen“). Die Wahl
bleibt im ESP32 gespeichert, auch nach einem Neustart (ab Firmware 3.1 zeigt SMART RAD sie danach auch wieder an).

Tipps:

- Pulsgurte senden erst, wenn sie Hautkontakt haben (Elektroden leicht anfeuchten).
- Ein Pulsgurt erlaubt oft nur **eine** Bluetooth-Verbindung. Ist er schon mit Uhr oder Handy verbunden, sieht ihn
  die Sensorstation nicht. ANT+ (für Garmin & Co.) ist davon unabhängig.
- **Zwift per WLAN verbinden** („Direct Connect“), nicht per Bluetooth. Ist Zwift per Bluetooth verbunden, nimmt
  der Trainer oft keine weitere Bluetooth-Verbindung an und funkt nicht mehr für die Sensorstation – SMART RAD
  zeigt dann „lehnt die Bluetooth-Verbindung ab“ oder „nicht gefunden“. Die Sensorstation liest nur mit.
- Über WLAN nimmt der Trainer meist nur **eine** Verbindung an. Ist schon etwas anderes per WLAN verbunden (z. B.
  die Wahoo-Integration in Home Assistant), bietet Zwift kein WLAN an. Solche Verbindungen trennen.

## 7. Server einrichten

Auf dem Server (Linux mit Docker):

```bash
# Docker installieren, falls noch nicht vorhanden (Debian/Ubuntu/Raspberry Pi OS):
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"     # danach ab- und wieder anmelden

git clone https://github.com/Florian1900/smart-rad.git
cd smart-rad
./install.sh
```

`install.sh` fragt:

1. die **LAN-Adresse des Servers** (Vorschlag ist meist richtig) – darüber erreichen Browser und Fernseher
   SMART RAD,
2. ob die ESP32 per mDNS gefunden werden (Standard) oder feste Adressen bekommen,
3. das **ESP-Passwort** (`web_password` aus `secrets.yaml`),
4. eine **PIN** (6–12 Ziffern) für die Oberfläche.

Dann baut es SMART RAD und startet es. Danach im Browser: `http://<server-adresse>:3000`.

Gerätenamen für die Oberfläche (z. B. „KICKR CORE 2“, „COROS“) in `data/config.json` eintragen, dann
`docker compose restart backend`.

## 8. Erste Fahrt

1. Trainer und Pulsgurt einschalten.
2. In SMART RAD: in der Statuszeile oben muss „Live“ stehen, auf _Fahren_ sind alle Geräte grün. Sonst führt ein
   Tipp auf die Meldung zu _Einstellungen → Probleme und Abhilfe_.
3. Einmal angeben, wie der Lüfter gerade steht: _Fahren_ → **Kühlung** → **Lüfter ist an** bzw. **Lüfter ist
   aus**. Der Lüfter meldet seinen Zustand nicht zurück; erst mit dieser Angabe schaltet die Automatik ihn
   selbst ein und aus (abschaltbar).
4. _Fahren_ → **Training starten**. Für den Fernseher: **Vollbild** (oder Taste `F`).
5. Nach 30 s Treten startet die Automatik von selbst (im Kühlung-Blatt auch per **Automatik starten**), sendet die
   passende Stufe und regelt dann nach Leistung, Puls und Raumtemperatur. Die Schwellen stellst du unter
   _Einstellungen → Regelung_ ein. Mit **Nur simulieren (sendet nichts)** kannst du die Regel erst einmal
   beobachten.
6. Nach der Fahrt: **Beenden** – die Einheit erscheint unter _Verlauf_ mit Auswertung, Export (TCX, CSV) und
   Strava-Upload per Knopf.

## 9. Extras

Alles optional, alles in der Oberfläche einzurichten:

- **FTP schätzen und testen:** SMART RAD schlägt aus deinen Fahrten eine neue FTP vor, dazu gibt's einen
  geführten 20-min-Test. → [BETRIEB.md](BETRIEB.md#ftp-schätzen-und-testen-42)
- **Hütte vorheizen:** eine Shelly-Steckdose mit Heizung – „jetzt auf 15 °C“ oder „warm um 18:00“, mit
  Sicherheitsnetz und Rückfall-Timer im Shelly. → [BETRIEB.md](BETRIEB.md#hütte-vorheizen-43), vor dem ersten
  echten Einsatz [HARDWARETEST.md](HARDWARETEST.md)
- **Strava:** eigene Strava-API-App anlegen, einmal verbinden, dann jede Fahrt per Knopf hochladen, mit Bild
  zum Teilen. → [BETRIEB.md](BETRIEB.md#strava-44)

## 10. Fehlersuche

| Anzeige / Problem                                               | Ursache und Lösung                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| „Sensorstation nicht erreichbar – Passwort falsch“              | `secrets/esp_password` ≠ `web_password` der ESP32. Mit `./install.sh` neu setzen oder neu flashen.                                                                                                                                                                                                                                             |
| „smart-rad-sensor.local nicht gefunden“                         | ESP aus, nicht im WLAN, oder das Netz blockiert mDNS (manche Gast-WLANs/Mesh-Systeme). Feste Adresse in `.env` (`SENSOR_URL=http://192.168.x.y`) eintragen und im Router reservieren.                                                                                                                                                          |
| „Trainer sendet keine Daten (Pause, Schlafmodus oder aus)“      | Trainer schläft nach einigen Minuten ohne Treten. Kurz treten. Bleibt es so: unter _Einstellungen → Geräte und Verbindungen_ prüfen, ob er gefunden wird.                                                                                                                                                                                      |
| Trainer oder Gurt erscheint nicht unter „Bluetooth in der Nähe“ | Zu weit weg (>3 m), schon mit einem anderen Gerät verbunden (Gurt), oder alte Sensorstation-Firmware.                                                                                                                                                                                                                                          |
| Lüfter reagiert nicht, obwohl „gesendet“                        | Falsche Codes oder zu kurze Reichweite: Antenne (17,3 cm) prüfen, Funkstation näher an den Lüfter, Codes neu auslesen (Abschnitt 4). Der Lüfter muss eingeschaltet sein: Die Automatik schaltet ihn nur selbst ein, wenn sein Zustand bekannt ist (an/aus) – sonst oder nach Umschalten von Hand im Kühlung-Blatt „Lüfter ist an/aus“ angeben. |
| Fire TV fragt nach der PIN                                      | Sitzungen gelten 30 Tage. Nach einer PIN-Änderung müssen sich alle Geräte neu anmelden.                                                                                                                                                                                                                                                        |
| SMART RAD nur auf dem Server erreichbar                         | `SMART_RAD_BIND` in `.env` ist `127.0.0.1`. Die LAN-Adresse eintragen, dann `docker compose up -d`.                                                                                                                                                                                                                                            |
| Start bricht mit „Konfiguration fehlerhaft“ ab                  | Die Meldung nennt das Feld, z. B. `„fan.levels[1].button“ fehlt`. In `data/config.json` korrigieren.                                                                                                                                                                                                                                           |
| „Trainingsdatenbank beschädigt“                                 | Siehe [BETRIEB.md](BETRIEB.md#wiederherstellen).                                                                                                                                                                                                                                                                                               |

Mehr Details stehen im Log: `docker compose logs --tail=100 backend`.
