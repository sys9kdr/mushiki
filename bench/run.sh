#!/usr/bin/env bash
set -e
cd "$(dirname "$0")/.."

DURATION=${DURATION:-5}
CONCURRENCY=${CONCURRENCY:-50}

run_oha() {
  local name="$1" port="$2"
  echo "== $name (port $port) =="
  oha -z "${DURATION}s" -c "$CONCURRENCY" --no-tui \
    -H "accept-encoding: identity" \
    "http://localhost:$port/users/42" 2>&1 | grep -E "Requests/sec|Success rate|Total data"
  echo
}

bun run bench/server.ts 3101 raw >/dev/null 2>&1 &
RAW=$!
bun run bench/server.ts 3102 seiro >/dev/null 2>&1 &
SEIRO=$!
bun run bench/server.ts 3103 middleware >/dev/null 2>&1 &
MW=$!
trap 'kill $RAW $SEIRO $MW 2>/dev/null || true' EXIT
sleep 1

run_oha "raw Bun.serve" 3101
run_oha "seiro (bare)" 3102
run_oha "seiro + helmet/cors/logger/body" 3103
