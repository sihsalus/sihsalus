#!/usr/bin/env bash
# Synthetic PostgreSQL integration for the encrypted FUA backup and scratch restore.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux ]] || {
  echo 'The FUA backup test requires an ephemeral GitHub-hosted Linux runner.' >&2; exit 2
}
[[ -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} && $(docker context show) == default ]]
root=$(cd "$(dirname "$0")/../.." && pwd -P)
umask 077
state=$(mktemp -d "${RUNNER_TEMP:?}/qlty-fua.XXXXXXXX")
COMPOSE_PROJECT_NAME="fua-drill-$(openssl rand -hex 8)"
POSTGRES_PASSWORD=$(openssl rand -hex 32)
export COMPOSE_PROJECT_NAME POSTGRES_PASSWORD
ln -s "$root/scripts" "$state/scripts"
mkdir "$state/home"
cd "$state"
echo "BACKUP_ENCRYPTION_PASSWORD=$(openssl rand -hex 32)" > .env
cat >compose.yaml <<'YAML'
services:
  fua-generator-db:
    image: postgres:17
    network_mode: none
    environment:
      - POSTGRES_PASSWORD
      - POSTGRES_USER=synthetic
      - POSTGRES_DB=synthetic
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "synthetic", "-d", "synthetic"]
      interval: 2s
      retries: 30
YAML
cleanup() {
  local status=$?
  trap - EXIT
  docker compose down --volumes >/dev/null || status=1
  rm -rf -- "$state"
  exit "$status"
}
trap cleanup EXIT
docker compose up -d --wait --wait-timeout 120
source_id=$(docker compose ps --quiet fua-generator-db)
image=$(docker inspect --format '{{.Image}}' "$source_id")
sql() { docker exec "$source_id" psql -X -U synthetic -d synthetic -At -v ON_ERROR_STOP=1 -c "$1"; }
sql 'CREATE TABLE "FUAFromVisits" (id int);
     CREATE TABLE "FUAFromVisitPDFs" (id int);
     CREATE TABLE "FUAFormatFromSchemas" (id int);
     INSERT INTO "FUAFromVisits" VALUES (42);' >/dev/null
before=$(docker volume ls --quiet | sort)
HOME="$state/home" bash scripts/deploy/qlty-pre-fua-backup.sh "$source_id" "$image"
backup="$state/home/.local/share/sihsalus/backups/qlty-fua-update"
shopt -s nullglob
archives=("$backup"/verified-*/fua.dump.enc)
[[ ${#archives[@]} == 1 && $(docker volume ls --quiet | sort) == "$before" ]]
(cd "$(dirname "${archives[0]}")" && sha256sum --check --strict SHA256SUMS)
[[ $(docker compose ps --quiet fua-generator-db) == "$source_id" ]]
[[ $(sql 'SELECT id FROM "FUAFromVisits"') == 42 ]]
# Restoring an incomplete schema must never be reported as a verified backup.
sql 'DROP TABLE "FUAFromVisitPDFs"' >/dev/null
if HOME="$state/home" bash scripts/deploy/qlty-pre-fua-backup.sh "$source_id" "$image"; then exit 1; fi
remaining=("$backup"/verified-*/fua.dump.enc "$backup"/.pending-*)
[[ ${#remaining[@]} == 1 && ${remaining[0]} == "${archives[0]}" ]]
echo 'PASS encrypted FUA backup, isolated PostgreSQL restore, incomplete schema rejection and retention'
