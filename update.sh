#!/usr/bin/env bash
# SMART RAD – Update mit automatischem Rollback.
#
#   ./update.sh             neuesten Stand holen (git pull), testen, bauen, starten, Gesundheit prüfen;
#                           geht etwas schief, kommen alter Code und altes Image automatisch zurück
#   ./update.sh <tag|commit> auf einen bestimmten Stand wechseln (z. B. v2.1.0)
#   ./update.sh --rollback  zurück auf den Stand vor dem letzten Update
#   ./update.sh --force     auch während eines laufenden Trainings (es wird danach fortgesetzt)
#
# Die Trainingsdatenbank wird vor jedem Update gesichert (data/backups/vor-update-…sqlite).
set -euo pipefail
cd "$(dirname "$0")"

IMAGE_NODE=node:24.22.1-alpine3.24
CONTAINER=smart-rad-console
STATE=.update-previous
FORCE=0
ROLLBACK=0
TARGET=""
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --rollback) ROLLBACK=1 ;;
    -h | --help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Unbekannte Option: $arg" >&2; exit 2 ;;
    *) TARGET="$arg" ;;
  esac
done

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
image() { docker compose config --images backend | head -n1; }

health() { # gibt den /health-Text des laufenden Containers aus ('' wenn keiner läuft)
  docker exec "$CONTAINER" node -e \
    "const b=process.env.SMART_RAD_BIND||'127.0.0.1',h=b==='0.0.0.0'?'127.0.0.1':b;fetch('http://'+h+':'+(process.env.PORT||3000)+'/health').then(r=>r.text()).then(t=>console.log(t)).catch(()=>console.log(''))" \
    2>/dev/null || true
}

wait_healthy() {
  local state=""
  for _ in $(seq 1 45); do
    state=$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo missing)
    [ "$state" = healthy ] && return 0
    [ "$state" = unhealthy ] && return 1
    sleep 2
  done
  return 1
}

restore() { # restore <commit> – Code und Image auf den Stand vor dem Update
  local commit=$1
  say "Rollback auf $commit …"
  git checkout -q "$commit"
  if docker image inspect "$(image):rollback" >/dev/null 2>&1; then
    docker image tag "$(image):rollback" "$(image):latest"
  fi
  docker compose up -d --no-build backend
  if wait_healthy; then
    say "Alter Stand läuft wieder ($commit)."
  else
    echo "Auch der alte Stand meldet sich nicht gesund. Log: docker compose logs --tail=80 backend" >&2
  fi
}

if [ "$ROLLBACK" = 1 ]; then
  [ -s "$STATE" ] || { echo "Kein vorheriger Stand gespeichert." >&2; exit 1; }
  restore "$(cat "$STATE")"
  exit 0
fi

# --- Vorbedingungen --------------------------------------------------------------------------------
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Es gibt lokale Änderungen an Projektdateien – erst sichern oder verwerfen (git status)." >&2
  exit 1
fi
current=$(health)
if printf '%s' "$current" | grep -q '"recording":true' && [ "$FORCE" = 0 ]; then
  echo "Es läuft gerade ein Training. Danach erneut versuchen (oder --force: das Training läuft nach dem Neustart weiter)." >&2
  exit 1
fi
previous=$(git rev-parse HEAD)

# --- Neuen Stand holen und prüfen ------------------------------------------------------------------
say "Neuen Stand holen …"
if [ -n "$TARGET" ]; then
  git fetch -q --tags
  git checkout -q "$TARGET"
else
  git pull -q --ff-only
fi
next=$(git rev-parse HEAD)
if [ "$next" = "$previous" ] && [ "$FORCE" = 0 ]; then
  say "Schon aktuell ($(git describe --tags --always))."
  exit 0
fi

say "Tests …"
if ! docker run --rm -u "$(id -u):$(id -g)" -e LOG_LEVEL=silent -v "$PWD:/app:ro" -w /app "$IMAGE_NODE" \
  sh -c 'node --test tests/*.test.js' >/tmp/smart-rad-update-tests.log 2>&1; then
  echo "Tests fehlgeschlagen (Protokoll: /tmp/smart-rad-update-tests.log) – Update abgebrochen." >&2
  git checkout -q "$previous"
  exit 1
fi

# --- Sichern, bauen, starten ------------------------------------------------------------------------
say "Datenbank sichern …"
if [ -n "$current" ]; then
  stamp=$(date +%Y-%m-%d-%H%M%S)
  docker exec "$CONTAINER" node -e \
    "const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs');fs.mkdirSync('/app/data/backups',{recursive:true});new DatabaseSync(process.env.DB_FILE||'/app/data/workouts.sqlite').prepare('VACUUM INTO ?').run('/app/data/backups/vor-update-$stamp.sqlite')" &&
    echo "Gesichert: data/backups/vor-update-$stamp.sqlite" ||
    echo "Sicherung nicht möglich – nächtliche Sicherungen liegen in data/backups/." >&2
fi
if docker image inspect "$(image):latest" >/dev/null 2>&1; then
  docker image tag "$(image):latest" "$(image):rollback"
fi
printf '%s\n' "$previous" >"$STATE"

say "Bauen und starten …"
if ! docker compose build backend || ! docker compose up -d backend || ! wait_healthy; then
  echo "Neuer Stand startet nicht gesund." >&2
  docker compose logs --tail=40 backend >&2 || true
  restore "$previous"
  exit 1
fi
say "Update fertig: $(git describe --tags --always). Zurück mit: ./update.sh --rollback"
