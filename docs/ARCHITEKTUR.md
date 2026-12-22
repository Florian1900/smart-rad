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
| `src/ftp.js`, `src/ftp-test.js`                        | FTP-Schätzung und -Vorschlag; geführter 20-min-Test im 1-Hz-Takt (Phasen als Runden)            |
| `src/shelly.js`, `src/heater.js`                       | Shelly-RPC (Digest SHA-256); Vorheizen: Zustände, Thermostat, Sicherheitsnetz, Aufheizrate      |
| `src/strava.js`                                        | Strava: eigene API-App, OAuth (state einmalig), Tokens erneuern, TCX-Upload per Knopf           |
| `src/backup.js`                                        | Nächtliche Sicherung mit `VACUUM INTO`                                                          |
| `src/http.js`, `src/http/`, `src/routes/`              | HTTP-Server, Routen-Tabellen, 1-Hz-Schleife, SSE an Browser                                     |
| `src/live-stream.js`                                   | Live-Strom v2 (`/api/events?v=2`): 1×/s „live“, volles „state“ nur bei Änderung                 |
| `src/public/shared/`                                   | Gemeinsam für Server und Browser: Zonen, Bestwerte, Regelparameter                              |
| `src/public/`                                          | Oberfläche: Vanilla-JS-Module ohne Build, strenge CSP, keine Fremdbibliotheken (siehe unten)    |

## Oberfläche (4.0)

Drei Bereiche und ein Vollbild, als Hash-Adressen: _Fahren_ (`#/`), _Verlauf_ (`#/history`, Einheit
`#/history/<id>`), _Einstellungen_ (`#/settings/<seite>`), _Vollbild_ (`#/full`). Adressen aus 3.x leiten um. Die
Module werden einzeln als ES-Module ausgeliefert; welche es gibt, steht in `MODULES` in `src/routes/static.js`
(alles andere unter `/js/` ist 404).

```mermaid
flowchart LR
  APP["/api/app"] --> SE[session.js<br/>Abrufe, Aktionen]
  EV["/api/events?v=2"] --> SR[stream.js<br/>state + live]
  SE --> ST[store.js<br/>Themen]
  SR --> ST
  ST --> V[views/*.js]
  V -- "Start, Runde, Lüfter …" --> SE
  NAV[nav.js] --> SH[app.js<br/>Hülle]
  SH --> V
```

Beim Start holt `session.js` alles Nötige in einer Antwort (`/api/app`), danach nur gezielt (laufende Einheit,
Analyse, Übersicht im Verlauf). Der Live-Strom bringt „state“ (volles Bild bei bleibenden Änderungen, spätestens
alle 15 s) und 1×/s „live“ (Messwerte, geänderte Lüfterfelder); `stream.js` setzt beides zu einem Bild zusammen.
`store.js` meldet Änderungen nach Themen (`live`, `state`, `workouts`, `overview`, …), gebündelt je Bild – jede
Ansicht zeichnet nur, was sie betrifft.

| Datei unter `src/public/`                                                              | Aufgabe                                                                                                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `app.js`                                                                               | Hülle: Zustand, Navigation, Statuszeile, Blätter, Meldungen, Tastenkürzel, Start                              |
| `js/nav.js`                                                                            | Adressen, Umleitung der 3.x-Adressen; Zurück schließt erst Blatt oder Dialog, dann das Vollbild               |
| `js/store.js`, `js/stream.js`, `js/session.js`                                         | Zustand mit Themen; Live-Strom mit Wächter (10 s) und Nachladen nach Lücken; Abrufe und Aktionen              |
| `js/device.js`, `js/spatial.js`, `js/awake.js`, `js/fullscreen.js`                     | Geräteprofil (Handy, Tablet, Fernseher, PC); Steuerkreuz für Fire TV; Bildschirm wach halten; echtes Vollbild |
| `js/shell.js`, `js/dom.js`, `js/ui.js`                                                 | Aufräum-Bereich je Ansicht, Statuszeilen-Pille; DOM-Bausteine ohne `innerHTML`; API, Dialog, Prefs            |
| `js/core.js`, `js/charts.js`                                                           | Formatierung, Zonen, Messwert-Modell; Canvas-Kurven mit ehrlichen Lücken, Cursor und Zoom                     |
| `js/model.js`, `js/history-model.js`                                                   | Rechnung und Texte für Fahren, Vollbild, Kühlung-Blatt bzw. Verlauf und Einheit                               |
| `js/settings-model.js`, `js/settings-control-model.js`, `js/settings-devices-model.js` | Rechnung und Texte der Einstellungsseiten, der Regelung bzw. von Raumklima und Geräten                        |
| `js/views/ride.js`, `js/views/full.js`                                                 | Fahren (bereit/unterwegs), Vollbild-Cockpit                                                                   |
| `js/views/parts.js`, `js/views/trace.js`                                               | Gemeinsam für Fahren und Vollbild: Kühlleiste, Kühlung-Blatt, Geräte-Ampel; Kurve der letzten 10 min          |
| `js/views/history.js`, `js/views/workout.js`                                           | Verlauf, eine Einheit                                                                                         |
| `js/views/settings.js`, `js/views/settings/*.js`                                       | Liste der Einstellungsseiten, je Seite ein Modul; gemeinsame Bausteine in `kit.js`                            |

- **Rechnen getrennt vom Zeichnen:** `core.js` und die `*-model.js` kommen ohne DOM aus und werden in Node
  getestet (`tests/ui-*.test.js`). Die Ansichten zeichnen nur und senden Aktionen.
- **Entscheiden tut der Server:** Frische (`readiness()`), Lüfterregel und Power-Logik laufen im Backend; die
  Oberfläche zeigt an. Rückfragen vor Lüfter-Aktionen stehen an einer Stelle (`fanAsk` in `model.js`).
- **Aufräumen:** Eine Ansicht wird mit `mount(main, ctx, route, scope)` eingehängt; `scope` (`shell.js`) löst beim
  Verlassen Anmeldungen, Timer und Observer.
- **Fire TV:** DOM nur bei Änderung schreiben, Fokus über `data-k` stabil halten, Segment-Knöpfe statt `<select>`;
  Knöpfe, die den Fokus behalten müssen, sperrt `aria-disabled` statt `disabled`.
- **Prüfung im Browser:** `./dev.sh smoke` bedient die Oberfläche in vier Geräteprofilen und misst bei 4-facher
  CPU-Drosselung die Arbeit je Live-Bild (Grenze 16 ms), lange Aufgaben (100 ms) und den Live-Strom (1,5 KB/s).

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
  Manuell --> Automatik: Freigabe (Lüfter an/aus bestätigt,<br/>Funkstation erreichbar, Daten frisch)
  Manuell --> Automatik: Selbststart nach 30 s Treten<br/>(autoArm, nicht vom Nutzer gesperrt)
  Manuell --> Simulation: Simulation starten
  Simulation --> Manuell: Stopp / manuelle Taste
  Automatik --> Manuell: Stopp / Power-Taste / Neustart<br/>(„Klassisch“: auch jede Stufentaste)
  Automatik --> Automatik: Stufe von Hand gilt 10 min<br/>(Smart Auto, chooseLevel)
  Automatik --> Manuell: Selbst-Stopp nach 5 min ohne Treten<br/>(nur wenn selbst gestartet)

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

- **Power (Ein/Aus)** ist ein Umschalter ohne Rückmeldung. SMART RAD merkt sich den Zustand
  (`smart.fan` in der Einstellungsdatei: `an`/`aus`/`unbekannt`, Quelle `Automatik`/`Nutzer`, Zeitpunkt). Die
  Automatik drückt Power **nur von einem bekannten Zustand aus** (`autoPower`, Standard an), entprellt
  (90 s Abstand, 3 min Mindestzeit, höchstens 4 je Stunde, darüber Empfehlung) und **nie wiederholt** – ein
  fehlgeschlagener Druck macht den Zustand `unbekannt`. Bei `unbekannt` nur Stufen, bis der Nutzer
  „Lüfter ist an/aus“ angibt (`fan_state_on`/`fan_state_off`, ohne Funk). Nie in einer Datenlücke.
- **Stufentaste schaltet ein** (`smart.levelStarts`, 4.5, über `server.js` Standard an): Jede bestätigte Stufe macht
  den Zustand `an` (in `press()`). Einschalten ist dann nur die Stufe, Ausschalten immer „Stufe I, dann Power“ als
  ein Auftrag – Power also nie ohne unmittelbar davor bestätigtes `an`. Aus `unbekannt` heraus nur auf Wunsch des
  Nutzers („zu kalt“, „Aus“), nie von selbst. `tests/fan-level-start.test.js` prüft das gegen einen nachgebauten
  Lüfter.
- Funkbefehle laufen durch eine **Warteschlange**: nie zwei gleichzeitig zur Funkstation. Einschalten ist ein
  Auftrag (Power, 1,5 s Pause, Stufe – bzw. nur die Stufe); solange er läuft, wird kein weiterer Power-Druck angenommen.
- Nach einem Neustart von SMART RAD ist die Automatik zunächst **aus**; der Selbststart greift beim
  Weitertreten wieder – außer der Nutzer hat sie in dieser Fahrt gestoppt (`smart.suppress`, gilt bis 5 min
  ohne Treten, auch über den Neustart).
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
- **Automatisches Ende:** nach 30 Minuten ohne Aktivität – weder Leistung noch Kadenz noch gültiger Puls. Wer
  nur mit Pulsgurt fährt (Trainer an Zwift vergeben), wird nicht beendet.
- **Übersicht (Verlauf):** Kennzahlen und Bestwerte je Einheit werden beim Stopp in `workout_insights`
  gespeichert (Schlüssel mit Rechenstand, FTP, Gewicht, HFmax). Fehlende oder veraltete Werte rechnet die
  Übersicht Fahrt für Fahrt nach und lässt dazwischen den 1-Hz-Takt laufen; die laufende Einheit höchstens
  alle 30 s.

## Sicherheit

- Alle Seiten und APIs außer `/health` und der Anmeldeseite verlangen eine Sitzung (PIN, scrypt-Hash,
  HttpOnly-Cookie, 30 Tage, bei Nutzung höchstens einmal am Tag verlängert). Fehlversuche werden je Adresse
  gesperrt und global nur gebremst (eine harte globale Sperre würde auch die richtige PIN aussperren).
- Nur bekannte Host-Namen (IP-Adressen, localhost, Rechnername, `PUBLIC_ORIGIN`, `ALLOWED_HOSTS`), sonst 421 –
  Schutz gegen DNS-Rebinding.
- Schreibende Anfragen brauchen gleiche Herkunft (`Origin`), einen eigenen Header und JSON (Schutz gegen CSRF).
- Strenge Content-Security-Policy: keine Inline-Skripte, keine fremden Quellen.
- Der Container läuft ohne Root, mit schreibgeschütztem Dateisystem und ohne Linux-Capabilities.
