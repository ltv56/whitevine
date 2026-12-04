#!/usr/bin/env bash
# CVE-2025-69198: fresh stack per version, then sequential control + concurrent runs.
set -euo pipefail
cd "$(dirname "$0")"
export APP_PORT="${APP_PORT:-8090}"

for version in ${VERSIONS:-v1.11.11 v1.12.0}; do
  export PTERODACTYL_VERSION=$version
  docker compose down -v >/dev/null 2>&1
  docker compose build --quiet
  docker compose up -d --quiet-pull >/dev/null 2>&1
  for i in $(seq 1 90); do
    curl -sf -o /dev/null "http://localhost:$APP_PORT/auth/login" && break
    [ "$i" = 90 ] && { echo "app did not start" >&2; docker compose logs app >&2; exit 2; }
    sleep 2
  done
  echo "=== $version, sequential"
  node run.mjs --rounds 5 --sequential || [ $? = 1 ]
  for k in 2 5; do
    echo "=== $version, concurrency $k"
    node run.mjs --rounds "${ROUNDS:-50}" --concurrency $k || [ $? = 1 ]
  done
done
docker compose down -v >/dev/null 2>&1
