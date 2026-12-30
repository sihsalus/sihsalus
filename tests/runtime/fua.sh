#!/usr/bin/env bash
# Test branch only: builds the FUA generator and prints several PDFs.
set -euo pipefail
W="$(mktemp -d)"; cd "$W"
git clone -q https://github.com/sihsalus/Generador-de-FUA.git fua; cd fua
git config user.name ci; git config user.email ci@example.invalid
if [[ "$1" == before ]]; then
  npm install --ignore-scripts --no-audit --no-fund 2>&1 | tail -2
  if npx tsc --noEmit >"$W/tsc.txt"; then echo "FUA main tsc=ok"; else echo "FUA main tsc=error"; sed -n 1,4p "$W/tsc.txt"; fi
  git checkout -q -- .
fi
git merge -q --no-edit origin/chore/safe-dependencies-20261230
if [[ "$1" == after ]]; then
  git merge -q --no-edit origin/fix/close-pdf-browser-20261230
  git merge -q --no-edit origin/fix/fua-production-safe-startup
  git merge -q --no-edit origin/fix/sign-with-server-key-20261230
  git merge -q --no-edit origin/fix/pdf-verification-diagnostics
fi
echo "FUA $1: $(git log --oneline -1)"
if [[ "$1" == after ]]; then
  npm ci --ignore-scripts --no-audit --no-fund 2>&1 | tail -3
  npx tsc --noEmit && echo "FUA tsc=ok"
  npx jest --testPathIgnorePatterns sihsalusUtils 2>&1 | tail -25
fi
docker build -q -t fua-test . >/dev/null
docker image inspect fua-test --format 'FUA image bytes={{.Size}}'
docker network create fua >/dev/null
docker run -d --name fua-db --network fua -e POSTGRES_USER=fua -e POSTGRES_PASSWORD=synthetic -e POSTGRES_DB=fua postgres:17 >/dev/null
sleep 12
docker run -d --name fua --network fua -e NODE_ENV=production -e DB_USER=fua -e DB_PASSWORD=synthetic -e DB_NAME=fua -e DB_HOST=fua-db -e DB_PORT=5432 \
  -e TOKEN=synthetic -e SECRET_KEY=synthetic -e ENCRYPTION_KEY=123456789012 fua-test >/dev/null
for _ in $(seq 40); do docker exec fua node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" && break; sleep 3; done
docker exec fua node -e "fetch('http://localhost:3000/health').then(r=>console.log('FUA health='+r.status))"
cat >pdf.ts <<'T'
import service from './src/services/FUAFromVisitService';
(async () => {
  for (let i = 1; i <= 3; i++) {
    const pdf = await service.generatePdf('<style>@page{size:210mm 297mm}</style><h1>FUA de prueba ' + i + '</h1>');
    console.log('FUA pdf', i, Buffer.from(pdf).subarray(0, 5).toString(), pdf.length);
  }
  const fs = require('fs');
  const open = fs.readdirSync('/proc').filter((p: string) => /^\d+$/.test(p)).filter((p: string) => {
    try { return /chrom/.test(fs.readFileSync('/proc/' + p + '/cmdline', 'utf8')) && !/--type=/.test(fs.readFileSync('/proc/' + p + '/cmdline', 'utf8')); } catch { return false; }
  }).length;
  console.log('FUA navegadores abiertos', open, 'carpetas', fs.readdirSync('/tmp').filter((f: string) => f.startsWith('puppeteer')).length);
  process.exit(0);
})().catch((e) => { console.error('FUA error', e.message); process.exit(1); });
T
docker cp pdf.ts fua:/FUA_Generator/pdf.ts >/dev/null
docker exec fua npx ts-node pdf.ts 2>&1 | grep -E '^FUA|rror' | cut -c1-300
docker logs fua 2>&1 | grep -iE 'error' | head -5 | cut -c1-200 || true
if [[ "$1" == after ]]; then
  db() { docker exec -e PGPASSWORD=synthetic fua-db psql -h 127.0.0.1 -U fua -d fua -Atc "$1"; }
  echo "FUA tablas=$(db "select count(*) from pg_tables where schemaname='public'")"
  db "create table keep_me(id int); insert into keep_me values (1)" >/dev/null
  before="$(db "select string_agg(oid::text, ',' order by oid) from pg_class where relkind='r' and relnamespace='public'::regnamespace")"
  docker restart fua >/dev/null; sleep 25
  after="$(db "select string_agg(oid::text, ',' order by oid) from pg_class where relkind='r' and relnamespace='public'::regnamespace")"
  [[ "$before" == "$after" ]] && echo "FUA tablas iguales tras reiniciar" || echo "FUA tablas cambiaron"
  docker exec fua node -e "fetch('http://localhost:3000/health').then(r=>console.log('FUA health tras reiniciar='+r.status))"
fi
