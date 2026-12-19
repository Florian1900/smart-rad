# SMART RAD

[![CI](https://github.com/Florian1900/smart-rad/actions/workflows/ci.yml/badge.svg)](https://github.com/Florian1900/smart-rad/actions/workflows/ci.yml)
[![Lizenz: MIT](https://img.shields.io/badge/Lizenz-MIT-blue.svg)](LICENSE)

Mein Trainings-Cockpit für die Rolle. Zwei ESP32 lesen Trainer, Pulsgurt und Raumklima aus, ein kleiner
Node-Server zeichnet alles auf und zeigt es live im Browser oder auf dem Fernseher. Und weil mir beim Fahren
irgendwann zu warm wurde und ich keine Lust mehr hatte, ständig an der Fernbedienung vom Ventilator rumzudrücken,
macht das jetzt auch der ESP über 433 MHz, je nach Watt, Puls und Temperatur.

Läuft komplett lokal in Docker. Kein Home Assistant, keine Cloud, kein Abo.

> 🇬🇧 German hobby project: a self-hosted indoor cycling cockpit (smart trainer, heart rate strap and room climate via
> two ESP32), automatic 433 MHz fan control, Strava upload and Shelly pre-heating. Docker, Node.js, no cloud.

![Fahren mit laufender Aufzeichnung](docs/bilder/fahren.png)

<!-- Fotos vom echten Aufbau kommen hier noch rein -->

## Was es kann

- **Live:** Watt, Zonen, Puls, Kadenz und Runden auf Handy, Tablet, PC und Fernseher. Auf dem Fire TV komplett
  mit der Fernbedienung.
- **Aufzeichnung** mit 1 Hz direkt auf dem Server. Browser zu ist egal, nach einem kurzen Server-Neustart läuft
  die Fahrt einfach weiter.
- **Auswertung:** NP, IF, TSS, Zonen, Bestwerte, Leistungskurve, Fitness & Form und Wochen-/Monatsumfang.
- **Smart Auto:** Der Lüfter regelt sich selbst nach Leistung, Puls und Raumtemperatur, mit Hysterese statt
  Dauergeklicke. Weiß er, ob der Lüfter an ist, schaltet er ihn auch selbst ein und aus.
- **FTP:** schätzt die FTP aus deinen Fahrten und hat einen geführten 20-min-Test.
- **Hütte vorheizen:** schaltet eine Shelly-Steckdose mit Heizung, „jetzt auf 15 °C“ oder „warm um 18:00“. Mit
  Sicherheitsnetz, und der Shelly schaltet von selbst ab, wenn der Server weg ist.
- **Strava:** Fahrt per Knopf hochladen, mit Namen, Werten und einem Bild zum Teilen. Export als TCX und CSV
  geht natürlich auch.
- **Ehrlich:** Fehlt ein Sensor, sieht man das sofort. Lücken in der Aufzeichnung bleiben Lücken.
- **Kein Gefummel:** ESP32 werden per mDNS gefunden, Gurt und Trainer per Bluetooth. Keine IPs oder MAC-Adressen
  eintragen.

| Vollbild für den Fernseher            | Auswertung einer Fahrt                 | Verlauf                             |
| ------------------------------------- | -------------------------------------- | ----------------------------------- |
| ![Vollbild](docs/bilder/vollbild.png) | ![Auswertung](docs/bilder/einheit.png) | ![Verlauf](docs/bilder/verlauf.png) |

<p>
  <img src="docs/bilder/handy.png" alt="Am Handy" width="240">
  &nbsp;
  <img src="docs/bilder/strava-bild.png" alt="Bild für Strava" width="360">
</p>

Links am Handy, rechts das Bild, das SMART RAD für Strava macht.

## Hardware

Bei mir: Wahoo KICKR CORE 2, COROS-Pulsgurt, Vacmaster-Standventilator mit Funkfernbedienung und ein kleiner
Debian-Server.

Dazu gebaut, zusammen so um die 30 €:

- **Sensorstation:** ESP32 + SHT31, holt sich Trainer und Gurt per Bluetooth
- **Funkstation:** ESP32 + FS1000A (433 MHz), drückt die Tasten der Lüfter-Fernbedienung
- **Gehäuse:** beide ESP32 in einer gedruckten Box, ein Kabel raus, ohne Schrauben →
  [hardware/gehaeuse-v5](hardware/gehaeuse-v5/)
- optional eine **Shelly-Steckdose** (Gen2+/Gen3) für die Heizung

| Gehäuse                              | Innen                                    |
| ------------------------------------ | ---------------------------------------- |
| ![Gehäuse](docs/bilder/gehaeuse.jpg) | ![Innen](docs/bilder/gehaeuse-innen.jpg) |

Andere FTMS-Trainer und normale Bluetooth-Pulsgurte sollten auch gehen, hab ich aber nicht alle getestet. Lüfter,
Gurt, Temperatursensor und Heizung sind optional. Schritt für Schritt: [docs/NACHBAU.md](docs/NACHBAU.md)

**Ehrlich gesagt:** Das ist ein Bastelprojekt, das über Wochen gewachsen ist, und nicht alles daran ist optimal
gebaut. Zwei klassische ESP32 hab ich genommen, weil sie da waren. Die Sensorstation macht WLAN, Webserver und zwei
Bluetooth-Verbindungen gleichzeitig, da hat so ein alter ESP32 gut zu tun. Mit einem **ESP32-S3** (mehr Speicher,
Bluetooth 5) läuft das wahrscheinlich runder, vielleicht reicht dann sogar einer für alles. Getestet hab ich das
nicht: Die Firmware ist für `esp32dev` geschrieben, für einen S3 müssen Board und Pins angepasst werden (GPIO22 gibt
es dort z. B. nicht), und im Gehäuse braucht's dann einen USB-C-Verteiler. Wer's ausprobiert, gern Bescheid geben.

```mermaid
flowchart LR
  T[Trainer] -- BLE --> S[Sensorstation · ESP32]
  G[Pulsgurt] -- BLE --> S
  K[SHT31] -- I²C --> S
  S --> R((SMART RAD))
  R --> B[Browser / TV]
  R --> F[Funkstation · ESP32] -- 433 MHz --> L[Lüfter]
  R --> P[Shelly] --> H[Heizung]
  R -. per Knopf .-> V[Strava]
```

## Installieren

Braucht einen Linux-Rechner mit Docker und die zwei geflashten ESP32.

```bash
git clone https://github.com/Florian1900/smart-rad.git
cd smart-rad
./install.sh
```

Das Skript fragt Adresse, ESP-Passwort und PIN ab. Danach `http://<server>:3000` aufmachen.

- Einstellungen: in der Oberfläche oder in `data/config.json` (Vorlage: `config.example.json`)
- PIN ändern: `./install.sh --pin`
- Update: `./update.sh`, falls was kaputt geht `./update.sh --rollback`

## Ohne Hardware testen

```bash
./dev.sh mock
```

Startet zwei simulierte ESP32, eine simulierte Heizungs-Steckdose und ein nachgebautes Strava. Dann
`http://127.0.0.1:3100` mit PIN `135790`. Über `http://127.0.0.1:3101/mock?kickr=off` oder `?fan=drop` kann man
Ausfälle simulieren.

## Entwickeln

Node muss nicht installiert sein, läuft alles über Docker:

```bash
./dev.sh test
./dev.sh lint
./dev.sh check
./dev.sh smoke
```

## Doku

- [NACHBAU](docs/NACHBAU.md): Teile, Verkabelung, Flashen, Gehäuse, erste Fahrt
- [BETRIEB](docs/BETRIEB.md): Update, Backup, Zugriff, Smart Auto, FTP, Heizung, Strava
- [HARDWARETEST](docs/HARDWARETEST.md): Checkliste, bevor's ernst wird
- [ARCHITEKTUR](docs/ARCHITEKTUR.md): wie's innen aussieht
- [CHANGELOG](docs/CHANGELOG.md) und [CONTRIBUTING](.github/CONTRIBUTING.md)

## Sonstiges

Ich fahr damit fast jeden Tag, das Ding wird also benutzt. Bugs gern als
[Issue](https://github.com/Florian1900/smart-rad/issues), Sicherheitsprobleme bitte nach [SECURITY.md](.github/SECURITY.md).
Wenn's bei dir mit anderer Hardware läuft, freu ich mich über eine kurze Rückmeldung.

MIT-Lizenz, siehe [LICENSE](LICENSE). Die Schrift Barlow Semi Condensed steht unter der SIL Open Font License
(`src/public/fonts/OFL-Barlow.txt`).

Privates Bastelprojekt, hat nichts mit Wahoo, COROS, Vacmaster, Shelly, Strava & Co. zu tun.
