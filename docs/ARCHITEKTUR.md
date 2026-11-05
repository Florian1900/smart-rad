# Architektur

SMART RAD ist ein einzelner Node.js-Prozess ohne Laufzeit-Abhängigkeiten. Er hält zu jedem ESP32 eine
dauerhafte Verbindung, entscheidet über die Frische der Werte, regelt den Lüfter, zeichnet Trainings in
SQLite auf und liefert die Oberfläche aus.

## Datenfluss

```mermaid
flowchart LR
  subgraph Hütte
    T[Smart-Trainer] -- Bluetooth FTMS --> S
    H[Pulsgurt] -- Bluetooth 0x180D --> S
    K[SHT31] -- I²C --> S
    S[Sensorstation<br/>ESP32 + ESPHome]
    F[Funkstation<br/>ESP32 + FS1000A] -- 433 MHz --> L[Lüfter]
  end
  S -- "/events (SSE)" --> E1[EsphomeDevice<br/>sensor]
  F -- "/events (SSE)" --> E2[EsphomeDevice<br/>fan]
  E1 --> ST[TelemetryStore<br/>Frische, readiness]
  E2 --> ST
  ST --> C[FanController<br/>Lüfterregel]
  C -- "POST /button/…/press" --> F
  ST --> W[WorkoutStore<br/>1-Hz-Aufzeichnung]
  W --> DB[(SQLite)]
  ST --> HTTP[HTTP + SSE]
  W --> HTTP
  C --> HTTP
  HTTP --> B[Browser / Fire TV]
```

- **Lesen:** Jeder ESP32 liefert über den ESPHome-Webserver einen Server-Sent-Events-Strom (`/events`). Jeder
  veröffentlichte Wert bekommt SMART RADs **eigene Empfangszeit**; fremden Zeitstempeln wird nicht vertraut.
- **Schreiben:** Funkbefehle sind `POST /button/<Name>/press` an die Funkstation, die Gerätewahl für Bluetooth
  `POST /text/<Name>/set` an die Sensorstation. „Gesendet“ heißt: der ESP hat mit 200 bestätigt. Der Lüfter
  selbst meldet nichts zurück.
- **Finden:** Ohne feste Adresse sucht SMART RAD die ESP32 vor jedem Verbindungsaufbau per mDNS
  (`smart-rad-sensor.local`); die zuletzt bekannte Adresse in `data/discovery.json` dient als Rückfall.

## Module

| Datei                                                  | Aufgabe                                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `src/server.js`                                        | Start, Verdrahtung, sauberes Herunterfahren, unerwartete Fehler                                 |
| `src/config/`                                          | Konfiguration (Standard < `data/config.json` < Umgebung), Schema-Prüfer mit deutschen Meldungen |
| `src/esphome.js`                                       | Verbindung zu einem ESP: SSE-Parser, Digest-Auth, Watchdog, Back-off, Tasten, Text-Entitäten    |
| `src/mdns.js`, `src/discovery.js`                      | mDNS mit `node:dgram`, zuletzt bekannte Adressen                                                |
| `src/devices.js`                                       | ESPHome-Entitäten, Standard-Hardware, Pflicht-Entitäten                                         |
| `src/store.js`                                         | Werte, Frische (monotone Uhr), Rollmittel, **`readiness()`**, Momentaufnahme                    |
| `src/control.js`                                       | Lüfterregel 1–N Stufen, Befehls-Warteschlange, Einstellungen                                    |
| `src/workouts.js`, `src/workouts/`                     | Aufzeichnung, Kennzahlen, Datenbank/Migrationen, Fortsetzen nach Neustart                       |
| `src/analytics.js`, `src/insights.js`, `src/export.js` | Auswertung (NP/IF/TSS, Zonen), Übersicht, TCX                                                   |
| `src/backup.js`                                        | Nächtliche Sicherung mit `VACUUM INTO`                                                          |
| `src/http.js`, `src/http/`, `src/routes/`              | HTTP-Server, Routen-Tabellen, 1-Hz-Schleife, SSE an Browser                                     |
| `src/public/shared/`                                   | Gemeinsam für Server und Browser: Zonen, Bestwerte, Regelparameter                              |
| `src/public/`                                          | Oberfläche: Vanilla-JS-Module, strenge CSP, keine Fremdbibliotheken                             |

## Frische: eine Stelle entscheidet

`store.readiness()` ist die einzige Antwort auf „Kann man den Daten trauen?“. Oberfläche, Freigabe der
Automatik und die Regel selbst nutzen genau diese Antwort.

- Ein Wert ist **live**, solange er jünger als sein Höchstalter ist (Leistung 5 s, Puls 6 s, Raum 30 s).
- Der **Trainer ist live**, solange der Bluetooth-Paketzähler steigt oder Leistungswerte kommen (≤ 6 s). Ein
  Neuverbinden mit altem Zählerstand gilt nicht als Lebenszeichen.
- Alter und Wartezeiten laufen über eine **monotone Uhr** (`performance.now()`): Springt die Systemuhr (NTP,
  Server ohne Echtzeituhr), werden alte Werte nie wieder „live“ und Wartezeiten laufen normal ab.
- Ist eine Verbindung getrennt, sind alle ihre Werte `disconnected`, auch wenn sie gerade noch frisch waren.

## Lüfterregel

Für jede Stufe ab 2 gibt es je Eingang eine Schwelle (`watt2 … wattN`, `hr2 …`, `temp2 …`). Jeder Eingang
verlangt eine Stufe, es gilt das **Maximum**. Die Hysterese hilft nur beim _Halten_ einer erreichten Stufe.

```mermaid
stateDiagram-v2
  [*] --> Manuell
  Manuell --> Automatik: Freigabe (Lüfter an bestätigt,<br/>Funkstation erreichbar, Daten frisch)
  Manuell --> Simulation: Simulation starten
  Simulation --> Manuell: Stopp / manuelle Taste
  Automatik --> Manuell: Stopp / manuelle Taste / Neustart

  state Automatik {
    [*] --> Startstufe: erste Stufe sofort senden
    Startstufe --> Stabil
    Stabil --> Wartet: Regel verlangt andere Stufe
    Wartet --> Stabil: Wunsch verschwindet
    Wartet --> Senden: Hochregeln-/Runterregeln-Zeit<br/>und Mindestabstand erreicht
    Senden --> Stabil: Funkstation bestätigt
    Senden --> Wartet: Fehler – neuer Versuch nach 5 s
    Stabil --> Datenlücke: weder Leistung noch Puls
    Datenlücke --> Stabil: Daten wieder da
    Datenlücke --> NurRaum: länger als gapSeconds
    NurRaum --> Stabil: Daten wieder da
  }
```

- Die Automatik **drückt nie die Power-Taste** – ob der Lüfter an oder aus ist, weiß niemand.
- Funkbefehle laufen durch eine **Warteschlange**: nie zwei gleichzeitig zur Funkstation.
- Nach einem Neustart von SMART RAD ist die Automatik immer **aus**.
- Ohne Trainer und Pulsgurt regelt sie nur nach der Raumtemperatur (ohne Datenlücken-Logik).

## Aufzeichnung

- 1 Messpunkt pro Sekunde, gespeichert vom Server – der Browser muss nicht offen sein.
- Zeitstempel einer Fahrt laufen ab dem Start mit der monotonen Uhr: Uhrzeitsprünge verwerfen keine Punkte.
- **Neustart mitten im Training:** Liegt der letzte Messpunkt weniger als 10 Minuten zurück, wird die Einheit
  fortgesetzt (Kennzahlen werden aus den Punkten neu aufgebaut, die Lücke bleibt eine Lücke). Sonst wird sie am
  letzten Messpunkt beendet.
- **Datenbank-Schreibfehler:** Die Einheit läuft im Speicher weiter (bis zu 1 h gepuffert), der Fehler steht in
  der Oberfläche und in `/health`; die Punkte werden nachgeschrieben, sobald es wieder geht.
- Kennzahlen werden über die **Zeit** integriert, nicht über die Anzahl Punkte. Lücken über 3 s werden nie
  überbrückt; NP/IF/TSS nur bei mindestens 80 % lückenloser Leistung.

## Sicherheit

- Alle Seiten und APIs außer `/health` und der Anmeldeseite verlangen eine Sitzung (PIN, scrypt-Hash,
  HttpOnly-Cookie, 30 Tage). Fehlversuche werden je Adresse und global begrenzt.
- Schreibende Anfragen brauchen gleiche Herkunft (`Origin`), einen eigenen Header und JSON (Schutz gegen CSRF).
- Strenge Content-Security-Policy: keine Inline-Skripte, keine fremden Quellen.
- Der Container läuft ohne Root, mit schreibgeschütztem Dateisystem und ohne Linux-Capabilities.
