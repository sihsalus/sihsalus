#!/usr/bin/env bash
# Mide instalación nueva y reinicio con y sin el parche. Datos sintéticos.
set -Eeuo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || exit 2
variant=$1
export MYSQL_ROOT_PASSWORD MYSQL_OPENMRS_PASSWORD OMRS_DB_REPL_PASSWORD OMRS_DB_BACKUP_PASSWORD ADMIN
for v in MYSQL_ROOT_PASSWORD MYSQL_OPENMRS_PASSWORD OMRS_DB_REPL_PASSWORD OMRS_DB_BACKUP_PASSWORD ADMIN; do printf -v "$v" '%sAa1' "$(openssl rand -hex 16)"; echo "::add-mask::${!v}"; done
export COMPOSE_PROJECT_NAME=medida SIHSALUS_FORCED_PASSWORD_CHANGE_ENABLED=false
base="ghcr.io/sihsalus/sihsalus-backend@$DIGEST"
docker pull -q "$base"
if [[ "$variant" == cambio ]]; then
  docker build --progress plain --build-arg BASE="$base" -t medida:backend tests/runtime/measure 2>&1 | tail -30
else
  docker tag "$base" medida:backend
fi
docker image inspect medida:backend --format '{{.Id}}'
cat > /tmp/medida.yml <<Y
services:
  backend:
    image: medida:backend
    pull_policy: never
    ports: ["127.0.0.1:8080:8080"]
    environment:
      OMRS_ADMIN_USER_PASSWORD: \${ADMIN}
      OMRS_JAVA_MEMORY_OPTS: -Xms512m -Xmx3g
Y
dc() { docker compose --env-file .env.template -f docker-compose.yml -f /tmp/medida.yml "$@"; }
dc pull -q db backend-oauth2-config
espera() {
  local t0=$SECONDS
  until curl -fsS -m 10 http://127.0.0.1:8080/openmrs/health/started >/dev/null 2>&1; do
    (( SECONDS - t0 < 5400 )) || { echo "sin respuesta"; docker logs --tail 40 sihsalus-backend; exit 1; }
    sleep 5
  done
  echo "RESULTADO $variant $1: $((SECONDS - t0)) s"
}
consulta() {
  for q in temperatura fiebre peso hemoglobina "presion arterial"; do
    curl -fsS -m 60 -u "admin:$ADMIN" -G http://127.0.0.1:8080/openmrs/ws/rest/v1/concept --data-urlencode "q=$q" --data 'v=custom:(uuid)&limit=50' \
      | jq -r --arg q "$q" '"BUSQUEDA \($q): \(.results|length) \([.results[].uuid]|sort|join(",")|@base64|.[0:24])"'
  done
}
dc up -d --no-build --quiet-pull backend
espera "instalación nueva"
consulta
docker restart -t 60 sihsalus-backend >/dev/null
( while sleep 3; do
    p="$(docker exec sihsalus-backend sh -c 'jcmd -l' 2>/dev/null | awk '/Bootstrap/{print $1}')"; [[ -n "$p" ]] || continue
    echo "##### $(date +%T)"; docker exec sihsalus-backend jstack "$p" 2>/dev/null
  done ) > /tmp/volcados.txt &
muestreo=$!
espera "reinicio"
kill "$muestreo" || true
python3 -I - <<'P'
import re, collections
dumps = open('/tmp/volcados.txt').read().split('#####')[1:]
print('MUESTRAS', len(dumps))
line, previous, start = [], None, None
total = collections.Counter()
for d in dumps:
    t = d[:10].strip(); busy = []
    for b in d.split('\n\n'):
        if 'State: RUNNABLE' not in b or not re.search(r'at org\.openmrs\.(web|api|module)', b): continue
        f = [x.strip()[3:].split('(')[0] for x in b.split('\n') if x.strip().startswith('at ')]
        f = [x.split('/')[-1] for x in f]
        app = [x for x in f if re.match(r'org\.(openmrs|hibernate|springframework\.context|dbunit)|liquibase|com\.sun|org\.apache', x)]
        busy.append(' < '.join('.'.join(x.split('.')[-2:]) for x in app[:1] + [y for y in app if y.startswith('org.openmrs')][:3]))
    k = busy[0] if busy else '(sin hilo de OpenMRS)'
    total[k] += 1
    if k != previous:
        if previous: line.append((start, previous))
        previous, start = k, t
for k, n in total.most_common(25): print('PUNTO', n * 3, 's aprox', k[:230])
P
consulta
docker logs sihsalus-backend 2>&1 | grep -c '^ERROR' | sed 's/^/ERRORES en el registro: /' || true
docker logs sihsalus-backend 2>&1 | grep '^ERROR' | sed -E 's/\|[0-9T:.,-]+\|//' | cut -c1-160 | sort | uniq -c | sort -rn | head -8 || true
