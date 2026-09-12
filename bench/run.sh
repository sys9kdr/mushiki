#!/usr/bin/env bash
# Stabilized throughput comparison: CPU pinning (when taskset exists),
# interleaved runs, median of N rounds.
set -e
cd "$(dirname "$0")/.."

DURATION=${DURATION:-5}
CONCURRENCY=${CONCURRENCY:-50}
ROUNDS=${ROUNDS:-3}
CPUS=${CPUS:-0-1}

PIN=""
if command -v taskset >/dev/null 2>&1; then
  PIN="taskset -c $CPUS"
fi

run_one() {
  local port="$1"
  oha -z "${DURATION}s" -c "$CONCURRENCY" --no-tui \
    -H "accept-encoding: identity" \
    "http://localhost:$port/users/42" 2>&1 \
    | awk '/Requests\/sec:/ {print $2}'
}

median() {
  printf '%s\n' "$@" | sort -n | awk '{
    a[NR] = $1
  } END {
    if (NR % 2 == 1) print a[(NR + 1) / 2]
    else printf "%.1f\n", (a[NR / 2] + a[NR / 2 + 1]) / 2
  }'
}

$PIN bun run bench/server.ts 3101 raw >/dev/null 2>&1 &
RAW=$!
$PIN bun run bench/server.ts 3102 seiro >/dev/null 2>&1 &
SEIRO=$!
$PIN bun run bench/server.ts 3103 middleware >/dev/null 2>&1 &
MW=$!
trap 'kill $RAW $SEIRO $MW 2>/dev/null || true' EXIT
sleep 1

for i in $(seq 1 "$ROUNDS"); do
  R_RAW[$i]=$(run_one 3101)
  R_SEIRO[$i]=$(run_one 3102)
  R_MW[$i]=$(run_one 3103)
done

echo "== raw Bun.serve (median of $ROUNDS: $(median "${R_RAW[@]}") req/s) =="
printf 'rounds: %s\n\n' "${R_RAW[*]}"
echo "== seiro bare (median of $ROUNDS: $(median "${R_SEIRO[@]}") req/s) =="
printf 'rounds: %s\n\n' "${R_SEIRO[*]}"
echo "== seiro + helmet/cors/logger/body (median of $ROUNDS: $(median "${R_MW[@]}") req/s) =="
printf 'rounds: %s\n' "${R_MW[*]}"
