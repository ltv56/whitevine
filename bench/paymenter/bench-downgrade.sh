#!/usr/bin/env bash
# CVE-2026-71537: fresh stack per version, then sequential control + concurrent runs.
set -euo pipefail
cd "$(dirname "$0")"
export APP_PORT="${APP_PORT:-8089}"

for version in v1.5.6 v1.5.7; do
  export PAYMENTER_VERSION=$version
  docker compose down -v >/dev/null 2>&1
  docker compose up -d --quiet-pull >/dev/null 2>&1
  for i in $(seq 1 90); do
    curl -sf -o /dev/null "http://localhost:$APP_PORT/login" && break
    [ "$i" = 90 ] && { echo "app did not start" >&2; docker compose logs app >&2; exit 2; }
    sleep 2
  done
  echo "=== $version, sequential"
  node run-downgrade.mjs --rounds 5 --sequential || [ $? = 1 ]
  for k in 2 5; do
    echo "=== $version, concurrency $k"
    node run-downgrade.mjs --rounds "${ROUNDS:-30}" --concurrency $k || [ $? = 1 ]
  done
done
docker compose down -v >/dev/null 2>&1
