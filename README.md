# SMART RAD

[![CI](https://github.com/Florian1900/smart-rad/actions/workflows/ci.yml/badge.svg)](https://github.com/Florian1900/smart-rad/actions/workflows/ci.yml)
[![Lizenz: MIT](https://img.shields.io/badge/Lizenz-MIT-blue.svg)](LICENSE)

Mein Trainings-Cockpit für die Rolle. Zwei ESP32 lesen Trainer, Pulsgurt und Raumtemperatur aus, ein kleiner
Node-Server zeichnet alles auf und zeigt es live im Browser oder auf dem Fernseher. Und weil mir beim Fahren
irgendwann zu warm wurde und ich keine Lust mehr hatte, ständig an der Fernbedienung vom Ventilator rumzudrücken,
macht das jetzt auch der ESP über 433 MHz, je nach Watt, Puls und Temperatur.

Läuft komplett lokal in Docker. Kein Home Assistant, keine Cloud.

![Übersicht](docs/bilder/overview.png)

## Was es kann

- Live-Anzeige mit Watt, Zonen, Puls, Kadenz und Runden, auf Handy, Tablet, Fernseher und PC. Auf dem Fire TV
  komplett mit der Fernbedienung bedienbar.
- Aufzeichnung mit 1 Hz direkt auf dem Server, Browser zu oder Server-Neustart ist egal.
- Export als CSV und TCX, z. B. für Strava oder intervals.icu
- NP, IF, TSS, Zonenzeiten, Bestwerte, Leistungskurve, Fitness & Form (CTL/ATL/TSB) und Wochen-/Monatsumfang
- Lüfter mit bis zu 8 Stufen, mit Hysterese damit er nicht dauernd hin und her schaltet.
  Ist bekannt, ob er an oder aus ist, schaltet die Automatik ihn auch selbst ein und aus (entprellt, abschaltbar).
- Wenn ein Sensor weg ist sieht man das sofort. Lücken in der Aufzeichnung bleiben Lücken, da wird nichts
  geschönt.
- ESP32 werden per mDNS gefunden, Gurt und Trainer per Bluetooth. Keine IPs oder MAC-Adressen eintragen.

| Fahrt                          | Vollbild                                 | Kühlung                             |
| ------------------------------ | ---------------------------------------- | ----------------------------------- |
| ![Fahrt](docs/bilder/ride.png) | ![Cockpit](docs/bilder/cockpit-race.png) | ![Kühlung](docs/bilder/cooling.png) |

## Hardware

Bei mir: Wahoo KICKR CORE 2, COROS-Pulsgurt, Vacmaster-Standventilator mit Funkfernbedienung und ein Raspberry Pi.

Dazu gebaut:

- **Sensorstation:** ESP32 + SHT31, holt sich Trainer und Gurt per Bluetooth
- **Funkstation:** ESP32 + FS1000A (433 MHz), drückt die Tasten der Lüfter-Fernbedienung

Kostet zusammen so um die 30 €. Andere FTMS-Trainer und normale Bluetooth-Pulsgurte sollten auch gehen, hab ich
aber nicht alle getestet. Lüfter, Gurt und Temperatursensor sind optional. Bauanleitung:
[docs/NACHBAU.md](docs/NACHBAU.md)

```
Trainer   ──BLE──┐
Pulsgurt  ──BLE──┤ Sensorstation (ESP32) ──SSE──┐
SHT31     ──I²C──┘                              ├─► SMART RAD (Docker) ─► Browser / TV
Lüfter    ◄─433 MHz── Funkstation (ESP32) ◄─HTTP┘
```

Mehr dazu in [docs/ARCHITEKTUR.md](docs/ARCHITEKTUR.md).

## Installieren

Braucht einen Linux-Rechner mit Docker und die zwei geflashten ESP32.

```bash
git clone https://github.com/Florian1900/smart-rad.git
cd smart-rad
./install.sh
```

Das Skript fragt Adresse, ESP-Passwort und PIN ab. Danach `http://<server>:3000` aufmachen.

- Einstellungen: `data/config.json` (Vorlage: `config.example.json`)
- PIN ändern: `./install.sh --pin`
- Update: `./update.sh`, falls was kaputt geht `./update.sh --rollback`

Backup und Betrieb: [docs/BETRIEB.md](docs/BETRIEB.md)

## Ohne Hardware testen

```bash
./dev.sh mock
```

Startet zwei simulierte ESP32, dann `http://127.0.0.1:3100` mit PIN `135790`. Über
`http://127.0.0.1:3101/mock?kickr=off` oder `?fan=drop` kann man Ausfälle simulieren.

## Entwickeln

Node muss nicht installiert sein, läuft alles über Docker:

```bash
./dev.sh test
./dev.sh lint
./dev.sh check
./dev.sh smoke
```

Siehe auch [CONTRIBUTING.md](CONTRIBUTING.md) und [CHANGELOG.md](CHANGELOG.md).

## Sonstiges

Ich fahr damit fast jeden Tag, das Ding wird also benutzt. Bugs gern als
[Issue](https://github.com/Florian1900/smart-rad/issues), Sicherheitsprobleme bitte nach [SECURITY.md](SECURITY.md).
Wenn's bei dir mit anderer Hardware läuft, freu ich mich über eine kurze Rückmeldung.

MIT-Lizenz, siehe [LICENSE](LICENSE). Die Schrift Barlow Semi Condensed steht unter der SIL Open Font License
(`src/public/fonts/OFL-Barlow.txt`).

Privates Bastelprojekt, hat nichts mit Wahoo, COROS, Vacmaster & Co. zu tun.
