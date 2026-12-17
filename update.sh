#!/usr/bin/env bash
# SMART RAD – Update mit automatischem Rollback.
#
#   ./update.sh             neuesten Stand holen (git pull), testen, bauen, starten, Gesundheit prüfen;
#                           geht etwas schief, kommen alter Code und altes Image automatisch zurück
#   ./update.sh <tag|commit> auf einen bestimmten Stand wechseln (z. B. v2.1.0)
#   ./update.sh --rollback  zurück auf den Stand vor dem letzten Update
#   ./update.sh --force     auch während eines laufenden Trainings (es wird danach fortgesetzt)
#   ./update.sh --no-backup ohne Sicherung vorher (nur, wenn die Sicherung selbst scheitert)
#
# Die Trainingsdatenbank wird vor jedem Update gesichert (data/backups/vor-update-…sqlite, die letzten 5 bleiben).
set -euo pipefail
cd "$(dirname "$0")"

IMAGE_FALLBACK=node:24.22.1-alpine3.24
CONTAINER=smart-rad-console
STATE=.update-previous
FORCE=0
ROLLBACK=0
BACKUP=1
TARGET=""
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --rollback) ROLLBACK=1 ;;
    --no-backup) BACKUP=0 ;;
    -h | --help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Unbekannte Option: $arg" >&2; exit 2 ;;
    *) TARGET="$arg" ;;
  esac
done

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
image() { docker compose config --images backend | head -n1; }

# Node-Image aus dem (gerade geholten) Dockerfile: Tests und Sicherung laufen mit derselben Version wie der Server.
node_image() {
  local img
  img=$(awk 'toupper($1) == "FROM" { for (i = 2; i <= NF; i++) if ($i !~ /^--/) { img = $i; break } } END { print img }' Dockerfile 2>/dev/null || true)
  printf '%s' "${img:-$IMAGE_FALLBACK}"
}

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

# Code auf <commit> zurücksetzen, ohne das Repo „detached“ zu hinterlassen: Ist der Branch bekannt, wird er
# ausgecheckt und auf <commit> gesetzt (die neueren Commits liegen weiter auf dem Remote), sonst bleibt der
# losgelöste Stand (so war es auch vor dem Update, z. B. nach ./update.sh <tag>).
back_to() { # back_to <commit> <branch|''>
  local commit=$1 br=$2
  if [ -n "$br" ]; then
    git checkout -q "$br" && git reset -q --keep "$commit"
  else
    git checkout -q "$commit"
  fi
}

restore() { # restore <commit> <branch|''> – Code und Image auf den Stand vor dem Update
  local commit=$1
  say "Rollback auf $commit …"
  back_to "$commit" "$2"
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

# Konsistente Kopie per VACUUM INTO: im laufenden Container oder – wenn er steht – in einem Hilfscontainer
# mit den Rechten des Datenordners (dann schreibt niemand gleichzeitig).
backup_db() {
  local stamp js
  stamp=$(date +%Y-%m-%d-%H%M%S)
  js="const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs');fs.mkdirSync('/app/data/backups',{recursive:true});new DatabaseSync(process.env.DB_FILE||'/app/data/workouts.sqlite').prepare('VACUUM INTO ?').run('/app/data/backups/vor-update-$stamp.sqlite')"
  if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)" = true ]; then
    docker exec "$CONTAINER" node -e "$js" || return 1
  else
    echo "Container läuft nicht – Sicherung über einen Hilfscontainer."
    docker run --rm --network none -u "$(stat -c '%u:%g' data)" -v "$PWD/data:/app/data" "$(node_image)" \
      node -e "$js" || return 1
  fi
  echo "Gesichert: data/backups/vor-update-$stamp.sqlite"
}

if [ "$ROLLBACK" = 1 ]; then
  [ -s "$STATE" ] || { echo "Kein vorheriger Stand gespeichert." >&2; exit 1; }
  # Zeile 1: Commit, Zeile 2: Branch (fehlt bei Sicherungen älterer update.sh-Versionen).
  saved_commit=$(sed -n 1p "$STATE")
  saved_branch=$(sed -n 2p "$STATE")
  [ -n "$saved_branch" ] || saved_branch=$(git symbolic-ref -q --short HEAD || true)
  restore "$saved_commit" "$saved_branch"
  [ -n "$saved_branch" ] ||
    echo "Hinweis: Kein Branch bekannt – das Repo steht losgelöst auf $saved_commit (zurück z. B. mit: git checkout main)." >&2
  exit 0
fi

# --- Vorbedingungen --------------------------------------------------------------------------------
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Es gibt lokale Änderungen an Projektdateien – erst sichern oder verwerfen (git status)." >&2
  exit 1
fi
branch=$(git symbolic-ref -q --short HEAD || true)
if [ -z "$TARGET" ] && [ -z "$branch" ]; then
  echo "Das Repo steht auf keinem Branch ($(git describe --tags --always)). Zurück auf den Branch, z. B." \
    "git checkout main, oder gezielt: ./update.sh <tag|commit>" >&2
  exit 1
fi
current=$(health)
if printf '%s' "$current" | grep -q '"recording":true' && [ "$FORCE" = 0 ]; then
  echo "Es läuft gerade ein Training. Danach erneut versuchen (oder --force: das Training läuft nach dem Neustart weiter)." >&2
  exit 1
fi
previous=$(git rev-parse HEAD)

# Bricht das Skript ab, nachdem der Code gewechselt hat, kommt der alte Stand (samt Branch) zurück.
moved=0
on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$moved" = 1 ]; then
    back_to "$previous" "$branch" && echo "Alter Stand wieder ausgecheckt (${branch:-$previous})." >&2
  fi
}
trap on_exit EXIT

# --- Neuen Stand holen und prüfen ------------------------------------------------------------------
say "Neuen Stand holen …"
moved=1
if [ -n "$TARGET" ]; then
  git fetch -q --tags
  git checkout -q "$TARGET"
else
  git pull -q --ff-only
fi
next=$(git rev-parse HEAD)
if [ "$next" = "$previous" ] && [ "$FORCE" = 0 ]; then
  moved=0
  back_to "$previous" "$branch" # ein Tag auf demselben Commit soll den Branch nicht lösen
  say "Schon aktuell ($(git describe --tags --always))."
  exit 0
fi

say "Tests …"
IMAGE_NODE=$(node_image)
tests_log=$(mktemp "${TMPDIR:-/tmp}/smart-rad-update-tests.XXXXXX")
if ! docker run --rm -u "$(id -u):$(id -g)" -e LOG_LEVEL=silent -v "$PWD:/app:ro" -w /app "$IMAGE_NODE" \
  sh -c 'node --test tests/*.test.js' >"$tests_log" 2>&1; then
  echo "Tests mit $IMAGE_NODE fehlgeschlagen (Protokoll: $tests_log) – Update abgebrochen, alter Stand bleibt." >&2
  exit 1 # Code zurück über den EXIT-Trap
fi
rm -f "$tests_log"

# --- Sichern, bauen, starten ------------------------------------------------------------------------
if [ "$BACKUP" = 0 ]; then
  say "Datenbank wird NICHT gesichert (--no-backup)."
elif [ ! -f data/workouts.sqlite ]; then
  say "Noch keine Trainingsdatenbank – nichts zu sichern."
else
  say "Datenbank sichern …"
  if ! backup_db; then
    echo "Sicherung fehlgeschlagen – Update abgebrochen, alter Stand bleibt. Ursache beheben (z. B. Rechte von" \
      "data/backups) oder bewusst ohne Sicherung: ./update.sh --no-backup${TARGET:+ $TARGET}" >&2
    exit 1 # Code zurück über den EXIT-Trap
  fi
fi
if docker image inspect "$(image):latest" >/dev/null 2>&1; then
  docker image tag "$(image):latest" "$(image):rollback"
fi
printf '%s\n%s\n' "$previous" "$branch" >"$STATE"

say "Bauen und starten …"
if ! docker compose build backend || ! docker compose up -d backend || ! wait_healthy; then
  echo "Neuer Stand startet nicht gesund." >&2
  docker compose logs --tail=40 backend >&2 || true
  moved=0
  restore "$previous" "$branch"
  exit 1
fi
moved=0
say "Update fertig: $(git describe --tags --always). Zurück mit: ./update.sh --rollback"
