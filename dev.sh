#!/usr/bin/env bash
# SMART RAD – Entwicklung und Betrieb mit einem Befehl. Alles läuft über Docker, Node muss nicht installiert sein.
#
#   ./dev.sh test [Dateien…]   Tests (Standard: alle)
#   ./dev.sh lint              Formatierung (Prettier) und ESLint prüfen
#   ./dev.sh format            Formatierung anwenden
#   ./dev.sh check             Typprüfung (tsc --noEmit)
#   ./dev.sh all               lint + check + test + firmware
#   ./dev.sh firmware          C++-Tests der ESP-Firmware (Eigenwärme-Korrektur, esphome/tests)
#   ./dev.sh mock              Simulator mit zwei ESP32: http://127.0.0.1:3100 (PIN 135790), Szenarien auf :3101
#   ./dev.sh smoke             Browser-Test (Playwright/Chromium) gegen den Simulator, Screenshots in tests/browser/
#   ./dev.sh deploy            Container neu bauen und starten (fragt nach, prüft laufendes Training)
set -euo pipefail
cd "$(dirname "$0")"

IMAGE=node:24.22.1-alpine3.24
TTY=()
[ -t 0 ] && [ -t 1 ] && TTY=(-it)

run() { docker run --rm "${TTY[@]}" -u "$(id -u):$(id -g)" -e HOME=/tmp -e NPM_CONFIG_UPDATE_NOTIFIER=false -v "$PWD:/app" -w /app "$@"; }

# Dev-Werkzeuge (devDependencies) nur installieren, wenn sie fehlen oder package-lock.json neuer ist.
deps() {
  if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
    run -e PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 "$IMAGE" npm ci --no-audit --no-fund
  fi
}

cmd_test() {
  if [ $# -eq 0 ]; then set -- tests/*.test.js; fi
  run -e LOG_LEVEL="${LOG_LEVEL:-silent}" "$IMAGE" node --test "$@"
}
cmd_lint() {
  deps
  run "$IMAGE" npx prettier --check . && run "$IMAGE" npx eslint . &&
    docker run --rm -v "$PWD:/mnt:ro" -w /mnt koalaman/shellcheck:v0.10.0 install.sh update.sh dev.sh
}
cmd_format() { deps; run "$IMAGE" npx prettier --write .; }
cmd_check() { deps; run "$IMAGE" npx tsc -p tsconfig.json && run "$IMAGE" npx tsc -p tsconfig.web.json; }

cmd_mock() {
  # Fester Name + Aufräumen: Der Container endet auch, wenn nur dieses Skript beendet wird.
  docker rm -f smart-rad-mock >/dev/null 2>&1 || true
  trap 'docker stop -t 2 smart-rad-mock >/dev/null 2>&1 || true' EXIT INT TERM
  run --init --name smart-rad-mock -p 127.0.0.1:3100:3100 -p 127.0.0.1:3101:3101 -e MOCK_BIND=0.0.0.0 \
    "$IMAGE" node scripts/dev-mock.mjs
}

# g++ aus dem ESPHome-Image (liegt für die Firmware ohnehin auf dem Server).
ESPHOME_IMAGE=ghcr.io/esphome/esphome:2026.10.0
cmd_firmware() {
  docker run --rm -u "$(id -u):$(id -g)" --entrypoint sh -v "$PWD/esphome:/src:ro" -w /src "$ESPHOME_IMAGE" -c \
    'g++ -std=c++17 -Wall -Wextra -Werror -O1 -o /tmp/temp_test tests/temp_test.cpp && /tmp/temp_test'
}

PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.55.0-noble
cmd_smoke() {
  deps
  run --init --ipc=host "$PLAYWRIGHT_IMAGE" node tests/browser/smoke.mjs
}

cmd_deploy() {
  local health
  health=$(docker exec smart-rad-console node -e \
    "const b=process.env.SMART_RAD_BIND||'127.0.0.1',h=b==='0.0.0.0'?'127.0.0.1':b;fetch('http://'+h+':'+(process.env.PORT||3000)+'/health').then(r=>r.text()).then(t=>console.log(t)).catch(()=>console.log('{}'))" 2>/dev/null || echo '{}')
  if printf '%s' "$health" | grep -q '"recording":true'; then
    echo "Abbruch: Es läuft gerade ein Training. Erst beenden, dann deployen."
    exit 1
  fi
  if ! printf '%s' "$health" | grep -q '"recording"'; then
    echo "Hinweis: Der laufende Server meldet nicht, ob ein Training läuft."
  fi
  read -r -p "Container smart-rad-console jetzt neu bauen und starten? [j/N] " answer
  [ "$answer" = "j" ] || [ "$answer" = "J" ] || { echo "Abgebrochen."; exit 1; }
  docker compose up -d --build backend
  docker compose logs --tail=20 backend
}

case "${1:-}" in
  test) shift; cmd_test "$@" ;;
  lint) cmd_lint ;;
  format) cmd_format ;;
  check) cmd_check ;;
  all) cmd_lint && cmd_check && cmd_test && cmd_firmware ;;
  firmware) cmd_firmware ;;
  mock) cmd_mock ;;
  smoke) cmd_smoke ;;
  deploy) cmd_deploy ;;
  *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
