#!/usr/bin/env bash
# SMART RAD – Ersteinrichtung auf einem Linux-Server mit Docker.
#
#   ./install.sh              fragt Adresse, ESP-Passwort und PIN ab, legt .env, secrets/ und data/ an
#                             und startet SMART RAD
#   ./install.sh --pin        ändert nur die PIN (alle Sitzungen werden dabei abgemeldet)
#   ./install.sh --no-start   richtet ein, ohne den Container zu starten
#
# Vorhandene Dateien werden nie ohne Rückfrage überschrieben. Node.js muss nicht installiert sein.
set -euo pipefail
cd "$(dirname "$0")"

IMAGE=node:24.22.1-alpine3.24
START=1
ONLY_PIN=0
for arg in "$@"; do
  case "$arg" in
    --pin) ONLY_PIN=1 ;;
    --no-start) START=0 ;;
    -h | --help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unbekannte Option: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ask() { # ask "Frage" "Standard" → Antwort
  local answer
  read -r -p "$1 [$2]: " answer
  printf '%s' "${answer:-$2}"
}
yes_no() { # yes_no "Frage" → 0 bei j
  local answer
  read -r -p "$1 [j/N]: " answer
  [ "$answer" = "j" ] || [ "$answer" = "J" ]
}
secret_twice() { # secret_twice "Bezeichnung" → Wert (nicht sichtbar eingegeben)
  local a b
  while true; do
    read -r -s -p "$1: " a
    echo >&2
    read -r -s -p "$1 wiederholen: " b
    echo >&2
    if [ "$a" = "$b" ] && [ -n "$a" ]; then
      printf '%s' "$a"
      return
    fi
    echo "Eingaben stimmen nicht überein oder sind leer – bitte noch einmal." >&2
  done
}

env_value() { # env_value NAME Standard → Wert aus .env (ohne die Datei auszuführen; fehlt er: Standard)
  local v
  v=$(sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1 || true)
  v=${v%\"}; v=${v#\"}; v=${v%\'}; v=${v#\'}
  printf '%s' "${v:-$2}"
}

command -v docker >/dev/null || { echo "Docker fehlt. Anleitung: docs/NACHBAU.md, Abschnitt Server." >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 fehlt (Befehl: docker compose)." >&2; exit 1; }

# SMART RAD läuft im Container nie als root. Bei sudo ./install.sh bekommt der aufrufende Benutzer (SUDO_UID)
# .env, secrets/ und data/, ohne sudo-Benutzer UID 1000.
OWNER_UID=$(id -u)
OWNER_GID=$(id -g)
if [ "$OWNER_UID" = 0 ]; then
  OWNER_UID=${SUDO_UID:-0}
  OWNER_GID=${SUDO_GID:-0}
  if [ "$OWNER_UID" = 0 ]; then
    OWNER_UID=1000
    OWNER_GID=1000
  fi
  echo "Läuft als root: SMART RAD läuft trotzdem unter UID $OWNER_UID, die Dateien gehören diesem Benutzer."
fi
owner_from_env() { # bestehende .env bestimmt, unter welcher UID der Container läuft
  OWNER_UID=$(env_value SMART_RAD_UID 1000)
  OWNER_GID=$(env_value SMART_RAD_GID 1000)
  if [ "$OWNER_UID" = 0 ]; then
    echo ".env enthält SMART_RAD_UID=0 – der Container liefe als root. Abhilfe: Ordner übergeben" \
      "(sudo chown -R \"\$(id -u):\$(id -g)\" data secrets) und ./install.sh ohne sudo erneut ausführen," \
      ".env dabei neu schreiben lassen." >&2
    exit 1
  fi
}
hand_over() { # hand_over Pfad… – als root angelegte Dateien dem Benutzer übergeben, unter dem SMART RAD läuft
  [ "$(id -u)" = 0 ] || return 0
  chown "$OWNER_UID:$OWNER_GID" "$@"
}

mkdir -p secrets data
chmod 700 secrets

set_pin() {
  say "PIN für die Oberfläche (6–12 Ziffern, 8 oder mehr empfohlen)"
  local pin hash rc
  while true; do
    pin=$(secret_twice "Neue PIN")
    rc=0
    hash=$(printf '%s\n' "$pin" | docker run --rm -i -v "$PWD:/app:ro" -w /app "$IMAGE" node scripts/hash-pin.mjs) ||
      rc=$?
    [ "$rc" = 0 ] && break
    # Exit-Code 2: PIN ungültig (Meldung steht schon da) → neu fragen. Alles andere: Docker/Node selbst gescheitert.
    if [ "$rc" != 2 ]; then
      echo "PIN konnte nicht verarbeitet werden (docker run, Exit-Code $rc). Läuft Docker, ist $IMAGE ladbar?" >&2
      exit 1
    fi
  done
  umask 077
  printf '%s\n' "$hash" > secrets/pin_hash.tmp
  mv secrets/pin_hash.tmp secrets/pin_hash
  hand_over secrets secrets/pin_hash
  echo "PIN gespeichert (nur als scrypt-Hash in secrets/pin_hash)."
}

if [ "$ONLY_PIN" = 1 ]; then
  [ ! -f .env ] || owner_from_env
  set_pin
  if docker compose ps -q backend 2>/dev/null | grep -q .; then
    echo "Neue PIN gilt nach einem Neustart: docker compose restart backend (laufendes Training bleibt erhalten)."
  fi
  exit 0
fi

say "SMART RAD einrichten"
echo "Fragen mit Vorschlag in [Klammern]: Eingabetaste übernimmt den Vorschlag."

# --- Netzwerk -------------------------------------------------------------------------------------
if [ -f .env ] && ! yes_no ".env gibt es schon. Neu schreiben?"; then
  echo ".env bleibt unverändert."
  owner_from_env
else
  guess=$(hostname -I 2>/dev/null | awk '{print $1}')
  bind=$(ask "LAN-Adresse dieses Servers (Fire TV, Handy und Browser erreichen SMART RAD darüber)" "${guess:-127.0.0.1}")
  port=$(ask "Port" "3000")
  say "ESP32 im Netz suchen (mDNS) …"
  docker run --rm --network host -v "$PWD:/app:ro" -w /app "$IMAGE" node -e \
    "import('./src/mdns.js').then(m=>m.browseEsphome({timeoutMs:2500})).then(l=>{if(!l.length)console.log('Keine ESPHome-Geräte gefunden (noch nicht geflasht oder mDNS gesperrt).');for(const d of l)console.log('  gefunden:',d.host,d.address??'')})" ||
    true
  echo "Ohne feste Adresse sucht SMART RAD smart-rad-sensor.local und smart-rad-fan.local selbst."
  sensor_url=$(ask "Feste Adresse der Sensorstation (leer = Suche per mDNS)" "")
  fan_url=$(ask "Feste Adresse der Funkstation (leer = Suche per mDNS)" "")
  umask 077
  cat > .env <<EOF
# SMART RAD – lokale Einstellungen (nicht ins Git, siehe .gitignore). Details: config.example.json
SMART_RAD_BIND=$bind
SMART_RAD_PORT=$port
SMART_RAD_UID=$OWNER_UID
SMART_RAD_GID=$OWNER_GID
SENSOR_URL=$sensor_url
FAN_URL=$fan_url
TZ=${TZ:-Europe/Berlin}
EOF
  echo ".env geschrieben."
fi

# --- Passwörter ----------------------------------------------------------------------------------
if [ -s secrets/esp_password ] && ! yes_no "ESP-Passwort ist schon gespeichert. Ändern?"; then
  echo "ESP-Passwort bleibt."
else
  say "Passwort des ESPHome-Webservers (web_password aus esphome/secrets.yaml, Benutzer smart-rad)"
  esp=$(secret_twice "ESP-Passwort")
  umask 077
  printf '%s\n' "$esp" > secrets/esp_password
  echo "Gespeichert in secrets/esp_password."
fi
if [ -s secrets/pin_hash ] && ! yes_no "PIN ist schon eingerichtet. Ändern?"; then
  echo "PIN bleibt."
else
  set_pin
fi

# --- Konfiguration -------------------------------------------------------------------------------
if [ -f data/config.json ]; then
  echo "data/config.json bleibt unverändert."
else
  cat > data/config.json <<'EOF'
{
  "//": "Eigene Einstellungen für SMART RAD. Alle Möglichkeiten mit Erklärung: config.example.json im Projektordner.",
  "devices": {
    "trainer": {"enabled": true, "name": "Smart-Trainer"},
    "heartRate": {"enabled": true, "name": "Pulsgurt"},
    "room": {"enabled": true, "name": "Raumsensor"},
    "fan": {"enabled": true, "name": "Lüfter"}
  }
}
EOF
  echo "data/config.json angelegt (Gerätenamen dort anpassen)."
fi

# Was der Container lesen oder schreiben muss, gehört dem Benutzer, unter dem er läuft (nur bei sudo nötig).
hand_over secrets data
for f in .env secrets/esp_password secrets/pin_hash data/config.json; do
  [ ! -e "$f" ] || hand_over "$f"
done

# --- Prüfen und starten --------------------------------------------------------------------------
say "Konfiguration prüfen …"
docker run --rm -u "$(id -u):$(id -g)" --env-file .env -e CONFIG_FILE=/app/data/config.json -v "$PWD:/app:ro" -w /app "$IMAGE" \
  node -e "import('./src/config/index.js').then(m=>{m.loadConfig();console.log('Konfiguration in Ordnung.')}).catch(e=>{console.error(e.message);process.exit(1)})"

if [ "$START" = 0 ]; then
  echo "Fertig. Starten mit: docker compose up -d --build"
  exit 0
fi
say "SMART RAD bauen und starten …"
docker compose up -d --build
for _ in $(seq 1 30); do
  state=$(docker inspect -f '{{.State.Health.Status}}' smart-rad-console 2>/dev/null || echo starting)
  [ "$state" = healthy ] && break
  sleep 2
done
# .env nur lesen, nicht ausführen: ältere Dateien haben nicht alle Einträge (set -u bräche sonst ab).
if [ "${state:-}" = healthy ]; then
  say "SMART RAD läuft: http://$(env_value SMART_RAD_BIND 127.0.0.1):$(env_value SMART_RAD_PORT 3000)"
else
  echo "SMART RAD meldet sich noch nicht gesund. Log: docker compose logs --tail=50 backend" >&2
  exit 1
fi
