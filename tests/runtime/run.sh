#!/usr/bin/env bash
set -Eeuo pipefail

# A complete fresh installation belongs on an ephemeral GitHub runner. This
# entrypoint never accepts a remote Docker host, an environment URL or real data.
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Linux ]] || {
  echo 'Runtime smoke requires an ephemeral GitHub-hosted Linux runner' >&2; exit 2;
}
[[ -z "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" ]] || {
  echo 'Runtime smoke cannot use an alternate Docker connection' >&2; exit 2;
}
MODE="${1:?Usage: run.sh local|keycloak}"
[[ "$MODE" == local || "$MODE" == keycloak ]] || exit 2
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
docker context show
[[ "$(docker context show)" == default ]] || exit 2
docker info --format '{{.ServerVersion}}'
umask 077
STATE="${SMOKE_STATE:?the fixture launcher must prepare synthetic state}"
EVIDENCE="$ROOT/runtime-smoke-results/$MODE"
mkdir -p "$EVIDENCE"
PROJECT=''
STARTED=false
STAGE=prepare
COMPOSE=()

cleanup() {
  local result=$?
  trap - EXIT INT TERM
  if "$STARTED"; then
    timeout --kill-after=5s 30s "${COMPOSE[@]}" logs --no-color --timestamps --tail 500 >"$STATE/services.log" 2>&1 || true
    if [[ "$STAGE" == complete ]] || { (( result != 0 )) && [[ "$STAGE" == bootstrap || "$STAGE" == health ]]; }; then
      # The service tail may no longer contain module callbacks or the first CSV error.
      timeout --kill-after=5s 30s "${COMPOSE[@]}" logs --no-color --no-log-prefix backend 2>/dev/null \
        | python3 -B tests/runtime/fixtures.py initializer-error "$STATE" "$STAGE" \
        || echo 'Backend log collection was incomplete.' >>"$STATE/module-startup.log"
    fi
    "${COMPOSE[@]}" ps --all --format json \
      | jq -s 'flatten | map({service: .Service, state: .State, health: .Health, exitCode: .ExitCode})' \
      >"$EVIDENCE/services.json" || result=1
    if ! timeout --kill-after=10s 120s "${COMPOSE[@]}" down --volumes --remove-orphans >"$STATE/cleanup.log" 2>&1; then
      result=1
    fi
    if [[ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")" \
       || -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT")" ]]; then
      result=1
    fi
  fi
  if [[ -f "$STATE/fixture.json" ]]; then
    python3 -B tests/runtime/fixtures.py sanitize "$STATE" "$EVIDENCE" || result=1
  fi
  jq -n --arg stage "$STAGE" --arg mode "$MODE" --arg source "$GITHUB_SHA" --argjson exitCode "$result" \
    '{mode: $mode, sourceCommit: $source, lastStage: $stage, exitCode: $exitCode, clinicalDataUsed: false}' \
    >"$EVIDENCE/result.json"
  rm -rf -- "$STATE"
  echo "Runtime smoke ($MODE): stage=$STAGE exit=$result; only sanitized evidence retained"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

assert_no_patients() {
  local count
  # The database container expands its own credentials.
  # shellcheck disable=SC2016
  count="$("${COMPOSE[@]}" exec -T db sh -c \
    'MYSQL_PWD="$MYSQL_PASSWORD" mariadb --user="$MYSQL_USER" --database=openmrs --batch --skip-column-names --execute="SELECT COUNT(*) FROM patient"' \
    2>>"$STATE/database-check.log")"
  [[ "$count" == 0 ]]
  echo 'patients=0' >>"$EVIDENCE/health.log"
}

assert_clinical_audit_database() {
  local checks
  # Use the same schema-scoped account as OpenMRS, never the database root.
  # These read-only checks require the module's own migrations to have created
  # both triggers; the smoke does not install or repair any audit metadata.
  # shellcheck disable=SC2016
  checks="$("${COMPOSE[@]}" exec -T db sh -c \
    'MYSQL_PWD="$MYSQL_PASSWORD" mariadb --user="$MYSQL_USER" --database=openmrs --batch --skip-column-names' \
    2>>"$STATE/database-check.log" <<'SQL'
SELECT @@log_bin = 1 AND @@binlog_format = 'ROW' AND @@global.log_bin_trust_function_creators = 1;
SELECT COUNT(*) = 0 FROM information_schema.USER_PRIVILEGES
 WHERE GRANTEE = CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', 1)), '@',
                        QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)))
   AND PRIVILEGE_TYPE <> 'USAGE';
SELECT COUNT(*) = 2 FROM information_schema.TRIGGERS
 WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_SCHEMA = DATABASE()
   AND EVENT_OBJECT_TABLE = 'sihsalus_clinical_audit_event'
   AND ACTION_TIMING = 'BEFORE' AND ACTION_ORIENTATION = 'ROW'
   AND DEFINER = CURRENT_USER()
   AND ((TRIGGER_NAME = 'sihsalus_audit_no_update' AND EVENT_MANIPULATION = 'UPDATE')
     OR (TRIGGER_NAME = 'sihsalus_audit_no_delete' AND EVENT_MANIPULATION = 'DELETE'));
SELECT COUNT(*) = 4 AND SUM(ID IN ('sihsalusaudit-20260819-09-validate',
                                  'sihsalusaudit-20260819-10-mariadb-validate')
                           AND EXECTYPE IN ('EXECUTED', 'RERAN')) = 2
 FROM liquibasechangelog WHERE AUTHOR = 'sihsalus'
   AND ID IN ('sihsalusaudit-20260819-07-no-update', 'sihsalusaudit-20260819-08-no-delete',
              'sihsalusaudit-20260819-09-validate', 'sihsalusaudit-20260819-10-mariadb-validate')
   AND EXECTYPE IN ('EXECUTED', 'RERAN', 'MARK_RAN');
SQL
  )"
  [[ "$checks" == $'1\n1\n1\n1' ]]
  echo 'audit=app-account-no-global-privileges,row-binlog,triggers-and-validations-passed' >>"$EVIDENCE/health.log"
}

# What this core has to prove now, among photos, services, inventory, billing, shifts, administration, beds and ward.
# The others passed with the same pages. The ward goes after the beds, which start from a hospital without any.
PHOTOS_CORE_SUITES=' triage '

# Only on this branch. The inventory module of the image does not run its own rules when it is asked through REST. This
# suite builds the branch that repairs it, with every test: its own workflow only runs the ones of the api part.
INVENTORY_MODULE_COMMIT=6efee22271f21d675187ca05d82a3cfbfd582d46
INVENTORY_MODULE_FILE=stockmanagement-3.1.1.omod
build_inventory_module() {
  local source="$STATE/inventory-module" target="$ROOT/tests/runtime/.modules"
  git clone --quiet https://github.com/sihsalus/openmrs-stock-management-module.git "$source"
  git -C "$source" checkout --quiet "$INVENTORY_MODULE_COMMIT"
  JAVA_HOME="${JAVA_HOME_8_X64:?the runner must bring Java 8}" timeout --kill-after=10s 1800s \
    mvn --batch-mode --no-transfer-progress -Dmaven.test.failure.ignore=true -f "$source/pom.xml" clean package \
    >"$STATE/inventory-module.log" 2>&1
  mkdir -p "$target"
  install -m 0644 "$source/omod/target/$INVENTORY_MODULE_FILE" "$target/$INVENTORY_MODULE_FILE"
  {
    echo "commit=$INVENTORY_MODULE_COMMIT"
    (cd "$target" && sha256sum "$INVENTORY_MODULE_FILE")
    grep -E 'Tests run:|BUILD (SUCCESS|FAILURE)|There are test failures' "$STATE/inventory-module.log"
  } >"$EVIDENCE/inventory-module.txt"
}

# Only on this branch. The published content lacks what a ward needs, so this brings the files of the branch that adds
# it. They are loaded over a database that already works and has a patient in a ward, as the servers will do.
CONTENT_COMMIT=6517e31d1b0d6dfe2009f81ff6b6d632274303a1
CONTENT_FILES=(concepts/inpatient_disposition_concepts.csv dispositions/dispositions.json encountertypes/encountertypes.csv
  metadatatermmappings/metadatatermmappings-core-sihsalus.csv)
load_reviewed_content() {
  local source="$STATE/content" target="$ROOT/tests/runtime/.content" file
  git init --quiet "$source"
  git -C "$source" fetch --quiet --depth 1 https://github.com/sihsalus/sihsalus-content.git "$CONTENT_COMMIT"
  mkdir -p "$target"
  for file in "${CONTENT_FILES[@]}"; do
    git -C "$source" show "$CONTENT_COMMIT:configuration/$file" >"$target/${file##*/}"
  done
  chmod 0644 "$target"/*
  COMPOSE+=(-f tests/runtime/content.yml)
  "${COMPOSE[@]}" config --format json | python3 -B tests/runtime/fixtures.py validate "$STATE" "$ROOT"
  "${COMPOSE[@]}" up --detach --no-build --pull never --no-deps backend >"$STATE/content-load.log" 2>&1
  sleep 30
  wait_until_ready
  {
    echo "commit=$CONTENT_COMMIT"
    (cd "$target" && sha256sum ./*)
    # What the backend has really read.
    "${COMPOSE[@]}" exec -T backend sha256sum "${CONTENT_FILES[@]/#//openmrs/data/configuration/}"
  } >"$EVIDENCE/content.txt"
}

wait_until_ready() {
  timeout 1500s bash -c 'until [[ "$(curl --silent --max-time 10 --output /dev/null --write-out "%{http_code}" http://127.0.0.1/ready)" == 200 ]]; do sleep 10; done'
}

BACKEND_DIGEST="${BACKEND_DIGEST:?the workflow must resolve a shared immutable backend digest}"
PROJECT="${COMPOSE_PROJECT_NAME:?synthetic project required}"
COMPOSE=(docker compose --project-name "$PROJECT" --env-file .env.template -f docker-compose.yml)
BUILD=(gateway frontend)
PULL=(backend db docs backend-oauth2-config)
if [[ "$MODE" == keycloak ]]; then
  COMPOSE+=(-f compose/keycloak.yml -f tests/runtime/compose.yml -f tests/runtime/keycloak.yml --profile keycloak)
  BUILD+=(keycloak)
  PULL+=(keycloak-db)
else
  COMPOSE+=(-f tests/runtime/compose.yml)
  if [[ "${SMOKE_PHOTOS:-false}" == true && "$PHOTOS_CORE_SUITES" == *' inventory '* ]]; then
    STAGE=inventory-module
    echo "Runtime smoke ($MODE): build and test the repaired inventory module"
    build_inventory_module
    COMPOSE+=(-f tests/runtime/inventory.yml)
  fi
fi
STAGE=validate-isolation
"${COMPOSE[@]}" config --format json | python3 -B tests/runtime/fixtures.py validate "$STATE" "$ROOT"
[[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")" ]]
[[ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT")" ]]

STAGE=pull
echo "Runtime smoke ($MODE): pull exact backend and configured core dependencies"
timeout --kill-after=10s 900s "${COMPOSE[@]}" pull "${PULL[@]}" >"$STATE/pull.log" 2>&1
STAGE=build
echo "Runtime smoke ($MODE): build current gateway, frontend wrapper and optional Keycloak"
timeout --kill-after=10s 1800s "${COMPOSE[@]}" build "${BUILD[@]}" >"$STATE/build.log" 2>&1
STAGE=bootstrap
STARTED=true
echo "Runtime smoke ($MODE): wait at most 45 minutes for fresh OpenMRS readiness"
timeout --kill-after=10s 2800s "${COMPOSE[@]}" up --no-build --pull never --wait --wait-timeout 2700 >"$STATE/startup.log" 2>&1
STAGE=health
for endpoint in startup ready; do
  curl_exit=0
  status="$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' "http://127.0.0.1/$endpoint")" || curl_exit=$?
  echo "$endpoint=${status:-000}" >>"$EVIDENCE/health.log"
  if (( curl_exit != 0 )); then
    echo "${endpoint}_curl_exit=$curl_exit" >>"$EVIDENCE/health.log"
    exit "$curl_exit"
  fi
  [[ "$status" == 200 ]]
done
assert_no_patients
STAGE=clinical-audit-database
assert_clinical_audit_database
mapfile -t containers < <("${COMPOSE[@]}" ps --all -q)
docker inspect "${containers[@]}" \
  | jq 'map({service: .Config.Labels["com.docker.compose.service"], image: .Config.Image, imageId: .Image})' \
  >"$EVIDENCE/containers.json"
mapfile -t image_ids < <(jq -r '.[].imageId' "$EVIDENCE/containers.json" | sort -u)
docker image inspect "${image_ids[@]}" \
  | jq 'map({id: .Id, digests: .RepoDigests, sourceRevision: .Config.Labels["org.opencontainers.image.revision"]})' \
  >"$EVIDENCE/images.json"
jq -n --arg backendDigest "$BACKEND_DIGEST" --arg source "$GITHUB_SHA" \
  '{backendDigest: $backendDigest, checkoutCommit: $source}' >"$EVIDENCE/sources.json"
STAGE=browser-login
echo "Runtime smoke ($MODE): verify the actual SPA and non-clinical login/logout"
SMOKE_STATE="$STATE" timeout --kill-after=10s 420s npm --prefix tests/runtime test >"$STATE/browser.log" 2>&1
assert_no_patients
if [[ "${SMOKE_CRED:-false}" == true && "$MODE" == local ]]; then
  # Runs last: it is the only step that writes a (synthetic) patient.
  STAGE=cred
  echo "Runtime smoke ($MODE): open the CRED dashboards for a synthetic child"
  SMOKE_STATE="$STATE" SMOKE_SPEC=cred.spec.ts CRED_OUTPUT="$EVIDENCE/cred" \
    timeout --kill-after=10s 5400s npm --prefix tests/runtime test >"$STATE/cred.log" 2>&1
fi
if [[ "${SMOKE_PHOTOS:-false}" == true && "$MODE" == local ]]; then
  photos_exit=0
  if [[ "$PHOTOS_CORE_SUITES" == *' photos '* ]]; then
    STAGE=photos
    echo "Runtime smoke ($MODE): add photos and files in every place that accepts them"
    SMOKE_STATE="$STATE" SMOKE_SPEC=photos.spec.ts PHOTOS_OUTPUT="$EVIDENCE/photos" \
      timeout --kill-after=10s 2400s npm --prefix tests/runtime test >"$STATE/photos.log" 2>&1 || photos_exit=$?
  fi
  # The photos are quick, so this core also serves the other areas.
  if [[ "$PHOTOS_CORE_SUITES" == *' triage '* ]]; then
    STAGE=triage
    echo "Runtime smoke ($MODE): two appointments on the same day, from the arrival to the queue of each service"
    SMOKE_STATE="$STATE" SMOKE_SPEC=triage.spec.ts TRIAGE_OUTPUT="$EVIDENCE/triage" \
      timeout --kill-after=10s 2400s npm --prefix tests/runtime test >"$STATE/triage.log" 2>&1 || photos_exit=$?
  fi
  if [[ "$PHOTOS_CORE_SUITES" == *' services '* ]]; then
    STAGE=services
    echo "Runtime smoke ($MODE): home, orders, laboratory, allergies, vitals, imaging and MINSA as their staff"
    SMOKE_STATE="$STATE" SMOKE_SPEC=services.spec.ts SERVICES_OUTPUT="$EVIDENCE/services" \
      timeout --kill-after=10s 3600s npm --prefix tests/runtime test -- \
      --grep 'prepare the staff|pharmacy starts|pages of a pregnant' >"$STATE/staff-services.log" 2>&1 || photos_exit=$?
  fi
  if [[ "$PHOTOS_CORE_SUITES" == *' inventory '* ]]; then
    STAGE=inventory
    if grep -q 'There are test failures' "$EVIDENCE/inventory-module.txt"; then photos_exit=1; fi
    # The backend must be running the module that was built here.
    "${COMPOSE[@]}" exec -T backend sha256sum "/openmrs/data/modules/$INVENTORY_MODULE_FILE" \
      >>"$EVIDENCE/inventory-module.txt" 2>&1 || true
    echo "Runtime smoke ($MODE): receive, return, approve and dispose of stock as the pharmacy"
    SMOKE_STATE="$STATE" SMOKE_SPEC=inventory.spec.ts INVENTORY_OUTPUT="$EVIDENCE/inventory" \
      timeout --kill-after=10s 900s npm --prefix tests/runtime test -- --grep @prepare >"$STATE/inventory-prepare.log" 2>&1 || photos_exit=$?
    # OpenMRS does not receive a batch that has expired, so one of them expires here while it is in the store.
    # shellcheck disable=SC2016
    "${COMPOSE[@]}" exec -T db sh -c \
      'MYSQL_PWD="$MYSQL_PASSWORD" mariadb --user="$MYSQL_USER" --database=openmrs' \
      2>>"$STATE/database-check.log" <<'SQL' || photos_exit=$?
UPDATE stockmgmt_stock_batch SET expiration = UTC_DATE() - INTERVAL 5 DAY WHERE batch_no = 'SIN-VENCE';
SQL
    SMOKE_STATE="$STATE" SMOKE_SPEC=inventory.spec.ts INVENTORY_OUTPUT="$EVIDENCE/inventory" \
      timeout --kill-after=10s 3600s npm --prefix tests/runtime test -- --grep-invert @prepare >"$STATE/inventory.log" 2>&1 || photos_exit=$?
  fi
  if [[ "$PHOTOS_CORE_SUITES" == *' billing '* ]]; then
    STAGE=billing
    echo "Runtime smoke ($MODE): set the prices, make a bill, change it, charge it and print it as the cash desk"
    SMOKE_STATE="$STATE" SMOKE_SPEC=billing.spec.ts BILLING_OUTPUT="$EVIDENCE/billing" \
      timeout --kill-after=10s 3000s npm --prefix tests/runtime test >"$STATE/billing.log" 2>&1 || photos_exit=$?
  fi
  if [[ "$PHOTOS_CORE_SUITES" == *' shifts '* ]]; then
    STAGE=shifts
    echo "Runtime smoke ($MODE): program, publish, print and change the shifts of the staff"
    SMOKE_STATE="$STATE" SMOKE_SPEC=shifts.spec.ts SHIFTS_OUTPUT="$EVIDENCE/shifts" \
      timeout --kill-after=10s 3000s npm --prefix tests/runtime test >"$STATE/shifts.log" 2>&1 || photos_exit=$?
  fi
  if [[ "$PHOTOS_CORE_SUITES" == *' services '* ]]; then
    STAGE=administration
    echo "Runtime smoke ($MODE): look at the pages that administer the system"
    SMOKE_STATE="$STATE" SMOKE_SPEC=administration.spec.ts ADMINISTRATION_OUTPUT="$EVIDENCE/administration" \
      timeout --kill-after=10s 3000s npm --prefix tests/runtime test >"$STATE/administration.log" 2>&1 || photos_exit=$?
  fi
  if [[ "$PHOTOS_CORE_SUITES" == *' beds '* ]]; then
    STAGE=beds
    echo "Runtime smoke ($MODE): register the beds of a ward, change them and remove them"
    SMOKE_STATE="$STATE" SMOKE_SPEC=beds.spec.ts BEDS_OUTPUT="$EVIDENCE/beds" \
      timeout --kill-after=10s 1800s npm --prefix tests/runtime test >"$STATE/beds.log" 2>&1 || photos_exit=$?
  fi
  if [[ "$PHOTOS_CORE_SUITES" == *' ward '* ]]; then
    STAGE=ward
    echo "Runtime smoke ($MODE): admit a patient to a ward with the published content"
    SMOKE_STATE="$STATE" SMOKE_SPEC=ward.spec.ts WARD_OUTPUT="$EVIDENCE/ward" \
      timeout --kill-after=10s 1200s npm --prefix tests/runtime test -- --grep @published >"$STATE/ward-published.log" 2>&1 || photos_exit=$?
    STAGE=content
    echo "Runtime smoke ($MODE): load what the ward needs over the working database"
    load_reviewed_content
    STAGE=ward
    echo "Runtime smoke ($MODE): admit, move, attend and discharge patients as the nurse of a ward"
    SMOKE_STATE="$STATE" SMOKE_SPEC=ward.spec.ts WARD_OUTPUT="$EVIDENCE/ward" \
      timeout --kill-after=10s 3600s npm --prefix tests/runtime test -- --grep-invert @published >"$STATE/ward.log" 2>&1 || photos_exit=$?
  fi
  (( photos_exit == 0 ))
fi
if [[ "${SMOKE_REGISTRATION:-false}" == true && "$MODE" == local ]]; then
  STAGE=registration
  echo "Runtime smoke ($MODE): register patients as Admission"
  registration_exit=0
  SMOKE_STATE="$STATE" SMOKE_SPEC=registration.spec.ts REGISTRATION_OUTPUT="$EVIDENCE/registration" \
    timeout --kill-after=10s 3600s npm --prefix tests/runtime test >"$STATE/registration.log" 2>&1 || registration_exit=$?
  # Emergency registers patients too, and then attends them until they leave.
  STAGE=emergency
  echo "Runtime smoke ($MODE): receive, triage, attend and discharge patients as Emergency"
  SMOKE_STATE="$STATE" SMOKE_SPEC=emergency.spec.ts EMERGENCY_OUTPUT="$EVIDENCE/emergency" \
    timeout --kill-after=10s 3000s npm --prefix tests/runtime test >"$STATE/emergency.log" 2>&1 || registration_exit=$?
  STAGE=registration
  # The address module only adds its pages when OpenMRS starts on a database that already exists.
  echo "Runtime smoke ($MODE): read the list of places again after a restart"
  "${COMPOSE[@]}" restart backend >"$STATE/restart.log" 2>&1
  sleep 30
  wait_until_ready
  SMOKE_STATE="$STATE" SMOKE_SPEC=registration.spec.ts REGISTRATION_OUTPUT="$EVIDENCE/registration" REGISTRATION_PASS=after-restart \
    timeout --kill-after=10s 600s npm --prefix tests/runtime test -- --grep @address >"$STATE/registration-restart.log" 2>&1 || registration_exit=$?
  (( registration_exit == 0 ))
fi
STAGE=complete
