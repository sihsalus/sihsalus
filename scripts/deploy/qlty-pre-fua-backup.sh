#!/usr/bin/env bash
# Called with the release lock held. All clinical data stays on QLTY.
set -euo pipefail
umask 077
exec 3>&1 4>&2
exec >/dev/null 2>&1
stage=identity
pending=''
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$pending" ]]; then rm -rf -- "$pending" || status=1; fi
  if ((status)); then echo "FUA backup failed at $stage. Update blocked." >&4; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

source_id=$1
image=$2
[[ "$source_id" =~ ^[a-f0-9]{64}$ && "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
[[ $(docker compose ps --quiet fua-generator-db) == "$source_id" ]]
identity=$(docker inspect --format '{{.Image}}|{{.State.Health.Status}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$source_id")
[[ "$identity" == "$image|healthy|$(pwd -P)" ]]

stage=storage
base="$HOME/.local/share/sihsalus/backups/qlty-fua-update"
[[ $(realpath -m -- "$base") == "$base" ]]
mkdir -p -- "$base"
[[ -O "$base" && ! -L "$base" && $(stat -c '%a' -- "$base") == 700 ]]
pending=$(mktemp -d "$base/.pending-XXXXXXXX")
stage=key
# Use existing backup key custody. Do not rotate or generate clinical credentials.
source scripts/deploy/env.sh
BACKUP_ENCRYPTION_PASSWORD=$(read_env_value BACKUP_ENCRYPTION_PASSWORD .env)
key_source=BACKUP_ENCRYPTION_PASSWORD
if [[ -z "$BACKUP_ENCRYPTION_PASSWORD" ]]; then
  key="$HOME/.sihsalus-backup-keys/qlty-backend-update.key"
  [[ -f "$key" && -O "$key" && $(realpath -- "$key") == "$key" && $(stat -c '%a' -- "$key") == 600 ]]
  read -r BACKUP_ENCRYPTION_PASSWORD < "$key"
  [[ "$BACKUP_ENCRYPTION_PASSWORD" =~ ^[0-9a-f]{64}$ ]]
  key_source='qlty-backend-update.key'
fi
export BACKUP_ENCRYPTION_PASSWORD

stage=catalog
catalog="SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename COLLATE \"C\""
live_sql() {
  docker exec "$source_id" sh -ec '
    export PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=10000"
    exec psql -X -w -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1 -c "$1"
  ' catalog "$1"
}
tables=$(live_sql "$catalog")
for table in FUAFromVisits FUAFromVisitPDFs FUAFormatFromSchemas; do grep -Fxq "$table" <<< "$tables"; done
size=$(live_sql "SELECT pg_database_size(current_database())")
free=$(df -Pk "$base" | awk 'END {print $4}')
[[ "$size" =~ ^[0-9]{1,12}$ && "$free" =~ ^[0-9]+$ ]]
# Keep the restore in bounded memory and preserve a reserve for the stack.
((size > 0 && size < 128 * 1024 * 1024 && free >= size * 3 / 1024 + 1048576))
stage=activity
[[ $(live_sql "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
  AND pid<>pg_backend_pid() AND backend_type='client backend' AND state IS DISTINCT FROM 'idle'") == 0 ]]
stage=dump
docker exec "$source_id" sh -ec '
  export PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c default_transaction_read_only=on"
  exec pg_dump -Fc -w -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" --lock-wait-timeout=10s
' | openssl enc -aes-256-cbc -salt -pbkdf2 -pass env:BACKUP_ENCRYPTION_PASSWORD -out "$pending/fua.dump.enc"
[[ -s "$pending/fua.dump.enc" ]]
(cd "$pending" && sha256sum fua.dump.enc > SHA256SUMS && sha256sum --check --strict SHA256SUMS)

stage=restore
# No live mount, host port, network, plaintext host file or credentials from the live server.
restored=$(openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_ENCRYPTION_PASSWORD -in "$pending/fua.dump.enc" |
  docker run --rm -i --pull never --network none --log-driver none --read-only --user postgres \
    --cap-drop ALL --security-opt no-new-privileges --memory 768m --cpus 1 \
    --tmpfs /var/lib/postgresql/data:rw,nosuid,nodev,noexec,mode=1777,size=512m \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,mode=1777,size=32m --entrypoint sh "$image" -ec '
      export PGDATA=/var/lib/postgresql/data/trial PGHOST=/tmp
      initdb -D "$PGDATA" -A trust -E UTF8 --locale=C --no-sync </dev/null >/dev/null
      pg_ctl -D "$PGDATA" -l /tmp/restore.log -o "-c listen_addresses= -k /tmp" -w start </dev/null >/dev/null
      pg_restore -O -x -e -1 -d postgres
      psql -X -d postgres -At -v ON_ERROR_STOP=1 -c "$1"
      pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null
    ' restore "$catalog")
[[ "$restored" == "$tables" ]]
(cd "$pending" && sha256sum --check --strict SHA256SUMS)
stage=retain
stamp=$(date -u +%Y%m%dT%H%M%SZ)
directory="verified-$stamp-$(openssl rand -hex 4)"
printf 'timestamp=%s\nscope=fua-postgresql\nsource_image=%s\nkey=%s\nchecks=sha256,decryption,isolated-restore,table-list\n' \
  "$stamp" "$image" "$key_source" > "$pending/receipt"
mv -T -- "$pending" "$base/$directory"
pending=''
echo "FUA PostgreSQL verified backup: $directory" >&3
