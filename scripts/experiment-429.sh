#!/usr/bin/env bash
# CI-only 429 recovery experiment. The node runs a real WARP/wireproxy egress
# and real wgcf registration, but the chat probe is faked deterministically:
# EXPERIMENT_FAKE_429_CYCLES probes answer 429, then one answers a completion.
# Expected evidence: two clear/rotate/restart cycles, two archived session
# windows, one fake 200, and a final state=running with probe.ok=true.
set -euo pipefail

TEMPLATE="${1:-}"
if [ -z "$TEMPLATE" ]; then
  echo "usage: experiment-429.sh <template>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export PORT="${PORT:-8080}"
export NODE_TOKEN="${NODE_TOKEN:-experiment-token}"
export PUBLIC_URL="${PUBLIC_URL:-http://127.0.0.1:${PORT}}"
export EGRESS_MODE=auto
export ALLOW_DIRECT_FALLBACK=0
export EXPERIMENT_FAKE_429_CYCLES=2
export EXPERIMENT_FAKE_PROBE_OK=1
export PROBE_CHAT_INTERVAL_SEC=0
export BOOT_PROBE_TRIES=8
export LOG_DIR="${LOG_DIR:-.zen}"

MAIN_LOG="$ROOT/experiment-${TEMPLATE}.log"
STATUS_JSON="$LOG_DIR/status.json"
rm -rf "$LOG_DIR"
rm -f "$MAIN_LOG"
mkdir -p "$LOG_DIR"

node "$TEMPLATE/index.js" > "$MAIN_LOG" 2>&1 &
NODE_PID=$!
cleanup() {
  kill "$NODE_PID" 2>/dev/null || true
  wait "$NODE_PID" 2>/dev/null || true
}
trap cleanup EXIT

echo "experiment: $TEMPLATE pid=$NODE_PID log=$MAIN_LOG"
state=""
probe_ok=""
deadline=$((SECONDS + 600))
while [ "$SECONDS" -lt "$deadline" ]; do
  if ! kill -0 "$NODE_PID" 2>/dev/null; then
    echo "node exited before reaching running"
    break
  fi
  if curl -fsS --max-time 5 -H "Authorization: Bearer $NODE_TOKEN" \
      "http://127.0.0.1:${PORT}/_zen/node/v1/status" -o "$STATUS_JSON" 2>/dev/null; then
    state=$(node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.state||""))' "$STATUS_JSON")
    probe_ok=$(node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(j.probe&&j.probe.ok?"true":"false")' "$STATUS_JSON")
    if [ "$state" = "running" ] && [ "$probe_ok" = "true" ]; then
      echo "status reached state=running probe.ok=true after ${SECONDS}s"
      break
    fi
  fi
  sleep 2
done

fail=0
if [ ! -f "$STATUS_JSON" ]; then
  echo "FAIL status endpoint produced no response"
  fail=1
fi
if [ "$state" != "running" ]; then
  echo "FAIL state=${state:-<empty>} (expected running)"
  fail=1
fi
if [ "$probe_ok" != "true" ]; then
  echo "FAIL probe.ok=${probe_ok:-<empty>} (expected true)"
  fail=1
fi

fake_429=$(grep -c 'experiment: fake probe 429' "$MAIN_LOG" 2>/dev/null || true)
fake_200=$(grep -c 'experiment: fake probe 200' "$MAIN_LOG" 2>/dev/null || true)
echo "experiment: fake 429 count=$fake_429 fake 200 count=$fake_200"
[ "$fake_429" -eq 2 ] || { echo "FAIL expected 2 fake 429 probes"; fail=1; }
[ "$fake_200" -eq 1 ] || { echo "FAIL expected 1 fake 200 probe"; fail=1; }

windows=0
if [ -f "$LOG_DIR/poison_archive.txt" ]; then
  windows=$(grep -c '^# window ended' "$LOG_DIR/poison_archive.txt" 2>/dev/null || true)
fi
echo "experiment: poison archive windows=$windows"
[ "$windows" -eq 2 ] || { echo "FAIL expected 2 archived session windows"; fail=1; }

cycles=$(grep -c 'recover429 (boot) cycle ' "$MAIN_LOG" 2>/dev/null || true)
clears=$(grep -c 'gateway sessions cleared' "$MAIN_LOG" 2>/dev/null || true)
rotates=$(grep -c 'recover429 (boot) cycle .*: new egress' "$MAIN_LOG" 2>/dev/null || true)
restarts=$(grep -c 'recover429 (boot) cycle .*gateway restarted' "$MAIN_LOG" 2>/dev/null || true)
echo "experiment: recovery cycles=$cycles clears=$clears rotates=$rotates restarts=$restarts"
[ "$cycles" -ge 2 ] || { echo "FAIL expected at least 2 recovery cycles"; fail=1; }
[ "$clears" -ge 2 ] || { echo "FAIL expected at least 2 session clears"; fail=1; }
[ "$rotates" -ge 2 ] || { echo "FAIL expected at least 2 egress rotations"; fail=1; }
[ "$restarts" -ge 2 ] || { echo "FAIL expected at least 2 gateway restarts"; fail=1; }

case "$TEMPLATE" in
  warp|warp-wireproxy)
    if [ ! -f "$LOG_DIR/wgcf-account.toml" ]; then
      echo "FAIL $LOG_DIR/wgcf-account.toml is missing after rotation"
      fail=1
    fi
    ;;
esac

if ! kill -0 "$NODE_PID" 2>/dev/null; then
  echo "FAIL node process exited before the evidence check"
  fail=1
else
  echo "experiment: node process $NODE_PID still alive"
fi

echo "---- status ----"
cat "$STATUS_JSON" 2>/dev/null || true
echo
echo "---- fake probes ----"
grep -n 'experiment: fake probe' "$MAIN_LOG" 2>/dev/null || true
echo "---- recovery cycles ----"
grep -n 'recover429 .*cycle ' "$MAIN_LOG" 2>/dev/null || true
echo "---- poison archive ----"
cat "$LOG_DIR/poison_archive.txt" 2>/dev/null || true
echo "---- log tail ----"
tail -n 80 "$MAIN_LOG" 2>/dev/null || true

if [ "$fail" -ne 0 ]; then
  echo "FAIL $TEMPLATE: 429 experiment did not match the expected policy"
  exit 1
fi
echo "PASS $TEMPLATE: 429 recovery cleared/rotated/restarted twice and ended on a real completion"
