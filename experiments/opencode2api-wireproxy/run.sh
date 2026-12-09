#!/usr/bin/env bash
# Experiment: warp-wireproxy on opencode2api v1.5.2, anonymous + builtin WARP.
# No upstream key, no external wgcf/sing-box/wireproxy, no session rotation.
set -Eeuo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$HERE/../.." && pwd)"
EV="$HERE/evidence"
LOG_DIR="$ROOT/.zen-o2a"
PORT="${PORT:-8080}"
ZEN_PORT="${ZEN_PORT:-18081}"
NODE_TOKEN="${NODE_TOKEN:-experiment-token}"
BASE="http://127.0.0.1:$PORT"
MODEL="${MODEL:-deepseek-v4.1-flash-free}"
NODE_PID=""

export PORT ZEN_PORT NODE_TOKEN LOG_DIR
export PUBLIC_URL="${PUBLIC_URL:-$BASE}"
export PROBE_MODEL="$MODEL"
export BOOT_PROBE_TRIES="${BOOT_PROBE_TRIES:-1}"
export BOOT_PROBE_TIMEOUT_SEC="${BOOT_PROBE_TIMEOUT_SEC:-60}"
export PROBE_CHAT_INTERVAL_SEC="${PROBE_CHAT_INTERVAL_SEC:-300}"

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

collect() {
  set +e
  mkdir -p "$EV/logs"
  if [[ -d "$LOG_DIR" ]]; then
    cp -a "$LOG_DIR/." "$EV/logs/" 2>/dev/null || true
    rm -rf "$EV/logs/assets" "$EV/logs/opencode2api.key"
    for f in opencode2api.json opencode2api.requested.json; do
      if [[ -f "$EV/logs/$f" ]]; then
        jq '.server_keys = ["<redacted>"]' "$EV/logs/$f" \
          > "$EV/logs/${f%.json}.redacted.json" 2>/dev/null || true
        rm -f "$EV/logs/$f"
      fi
    done
  fi
  ps -eo pid,ppid,comm,args > "$EV/processes.txt" 2>&1 || true
}

fail() {
  log "FAIL: $*"
  collect
  exit 1
}

cleanup() {
  local code=$?
  if [[ -n "$NODE_PID" ]] && kill -0 "$NODE_PID" 2>/dev/null; then
    log "stopping node pid=$NODE_PID"
    kill "$NODE_PID" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 "$NODE_PID" 2>/dev/null || break
      sleep 1
    done
    kill -9 "$NODE_PID" 2>/dev/null || true
  fi
  collect
  printf 'start_utc=%s\nend_utc=%s\nexit_code=%s\n' \
    "$START_TS" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$code" > "$EV/summary.txt"
  exit "$code"
}

START_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
trap cleanup EXIT

rm -rf "$LOG_DIR" "$EV"
mkdir -p "$LOG_DIR" "$EV/logs"

log "starting warp-wireproxy/index.js (node $(node --version))"
node "$ROOT/warp-wireproxy/index.js" > "$EV/node.stdout.log" 2>&1 &
NODE_PID=$!
echo "$NODE_PID" > "$EV/node.pid"

log "waiting for GET /health (bearer NODE_TOKEN)"
deadline=$((SECONDS + 600))
health_code=""
while (( SECONDS < deadline )); do
  if ! kill -0 "$NODE_PID" 2>/dev/null; then
    fail "node exited before /health became ready"
  fi
  health_code="$(curl -sS -o "$EV/health.json" -w '%{http_code}' --max-time 5 \
    -H "Authorization: Bearer $NODE_TOKEN" "$BASE/health" 2>>"$EV/curl.log" || true)"
  if [[ "$health_code" == "200" ]]; then break; fi
  sleep 2
done
echo "health_http=$health_code" > "$EV/health.code"
if [[ "$health_code" != "200" ]]; then
  tail -n 120 "$EV/node.stdout.log" 2>/dev/null || true
  tail -n 120 "$LOG_DIR/node.log" 2>/dev/null || true
  tail -n 160 "$LOG_DIR/opencode2api.log" 2>/dev/null || true
  fail "GET /health did not return 200 (last http=$health_code)"
fi
log "health 200"
cat "$EV/health.json"

healthz_code="$(curl -sS -o "$EV/healthz.json" -w '%{http_code}' --max-time 5 "$BASE/healthz" || true)"
echo "healthz_http=$healthz_code" > "$EV/healthz.code"
[[ "$healthz_code" == "200" ]] || fail "GET /healthz not 200 (http=$healthz_code)"

# The boot probe is evidence; wait for it so /health.probe is not null.
probe_deadline=$((SECONDS + 180))
while (( SECONDS < probe_deadline )); do
  probe_ok="$(jq -r 'if .probe == null then "0" else "1" end' "$EV/health.json" 2>/dev/null || echo 0)"
  [[ "$probe_ok" == "1" ]] && break
  sleep 2
  curl -sS -o "$EV/health.json" --max-time 5 \
    -H "Authorization: Bearer $NODE_TOKEN" "$BASE/health" || true
done
jq -e '.run_id | type == "string" and length > 0' "$EV/health.json" \
  || fail "/health.run_id is empty"
jq -e '.probe != null' "$EV/health.json" \
  || fail "/health.probe stayed null"
jq -e '.gateway.version | startswith("v1.5.2")' "$EV/health.json" \
  || fail "/health.gateway.version is not v1.5.2"

log "GET /v1/models without a client key"
models_code="$(curl -sS -o "$EV/models.json" -w '%{http_code}' --max-time 120 \
  "$BASE/v1/models" || true)"
echo "models_http=$models_code" > "$EV/models.code"
if [[ "$models_code" != "200" ]]; then
  cat "$EV/models.json" 2>/dev/null || true
  fail "/v1/models did not return 200 (http=$models_code)"
fi
jq -e '(.data | type) == "array"' "$EV/models.json" || fail "/v1/models has no data array"
jq -r '.data[]?.id' "$EV/models.json" 2>/dev/null | sort -u > "$EV/models.ids" || true
log "models 200 ($(wc -l < "$EV/models.ids") ids)"

log "POST /v1/chat/completions without a client key (model=$MODEL)"
payload="$(jq -nc --arg m "$MODEL" \
  '{model:$m,messages:[{role:"user",content:"Reply with the single word: pong"}],max_tokens:8,stream:false}')"
chat_code="$(curl -sS -o "$EV/chat.json" -w '%{http_code}' --max-time 300 \
  -H 'Content-Type: application/json' -d "$payload" "$BASE/v1/chat/completions" || true)"
echo "chat_http=$chat_code" > "$EV/chat.code"
if [[ "$chat_code" != "200" ]]; then
  cat "$EV/chat.json" 2>/dev/null || true
  if [[ "$chat_code" == "429" ]]; then
    log "chat returned 429: anonymous + builtin WARP is blocked upstream on this runner"
  fi
  fail "/v1/chat/completions did not return 200 (http=$chat_code)"
fi
jq -e '(.choices | type) == "array" and (.choices | length) > 0' "$EV/chat.json" \
  || fail "chat returned 200 without a non-empty choices array"
log "chat 200 with choices"
cat "$EV/chat.json"

log "checking the gateway log for a real WARP egress"
warp_log="$(grep -aE 'OpenCode WARP/ipv6 egress .* ready at ' \
  "$LOG_DIR/opencode2api.log" "$LOG_DIR/opencode2api.stdout.log" 2>/dev/null | tail -n 1 || true)"
if [[ -z "$warp_log" ]]; then
  grep -aiE 'warp|egress|429|error' "$LOG_DIR/opencode2api.log" "$LOG_DIR/opencode2api.stdout.log" 2>/dev/null | tail -n 80 || true
  fail "no 'OpenCode WARP/ipv6 egress ... ready at' log line"
fi
printf '%s\n' "$warp_log" > "$EV/warp-ready.log"
log "warp ready: $warp_log"

eg_ip="$(jq -r '.egress_ip // empty' "$EV/health.json")"
eg_ip6="$(jq -r '.egress_ip6 // empty' "$EV/health.json")"
runner_ip="$(curl -fsS --max-time 15 https://api.ipify.org 2>/dev/null || true)"
printf 'egress_ip=%s\negress_ip6=%s\nrunner_ip=%s\n' "$eg_ip" "$eg_ip6" "$runner_ip" > "$EV/egress.txt"
if [[ -z "$eg_ip" && -z "$eg_ip6" ]]; then
  fail "/health has neither egress_ip nor egress_ip6 after a WARP ready line"
fi
if [[ -n "$eg_ip" && -n "$runner_ip" && "$eg_ip" == "$runner_ip" ]]; then
  fail "/health.egress_ip equals the runner IP ($runner_ip), not a WARP exit"
fi
log "egress_ip=${eg_ip:-none} egress_ip6=${eg_ip6:-none} runner_ip=${runner_ip:-unknown}"

log "checking no external tunnel process is running"
for proc in wgcf sing-box wireproxy; do
  if pgrep -x "$proc" >/dev/null 2>&1; then
    pgrep -ax "$proc" || true
    fail "forbidden tunnel process is running: $proc"
  fi
done
log "process check clean"

log "checking /status and /manifest"
status_code="$(curl -sS -o "$EV/status.json" -w '%{http_code}' --max-time 10 \
  -H "Authorization: Bearer $NODE_TOKEN" "$BASE/_zen/node/v1/status" || true)"
manifest_code="$(curl -sS -o "$EV/manifest.json" -w '%{http_code}' --max-time 10 \
  -H "Authorization: Bearer $NODE_TOKEN" "$BASE/_zen/node/v1/manifest" || true)"
printf 'status_http=%s\nmanifest_http=%s\n' "$status_code" "$manifest_code" > "$EV/control.code"
[[ "$status_code" == "200" ]] || fail "/status http=$status_code"
[[ "$manifest_code" == "200" ]] || fail "/manifest http=$manifest_code"
jq -e '.state == "running"' "$EV/status.json" || fail "/status state is not running"
jq -e '.templateType == "warp-wireproxy"' "$EV/status.json" || fail "/status templateType mismatch"
jq -e '.binaries.opencode2api.exists == true' "$EV/status.json" || fail "/status missing opencode2api asset"
jq -e '.gatewayVersion | startswith("v1.5.2")' "$EV/status.json" || fail "/status gatewayVersion mismatch"
jq -e '.templateType == "warp-wireproxy"' "$EV/manifest.json" || fail "/manifest templateType mismatch"
jq -e '.engine == "opencode2api" and .anonymous == true and .warp == "builtin"' "$EV/manifest.json" \
  || fail "/manifest engine/anonymous/warp markers missing"
jq -e '.version | test("-o2a$")' "$EV/manifest.json" || fail "/manifest version is not the o2a build"

log "checking the generated gateway config (strict C plan)"
config_src="$LOG_DIR/opencode2api.requested.json"
[[ -f "$config_src" ]] || config_src="$LOG_DIR/opencode2api.json"
jq -e '
  .anonymous == true
  and (.zen_keys | length) == 0
  and (.go_keys | length) == 0
  and (.server_keys | length) == 1
  and .warp.enabled == true
  and (.warp.proxy_fallback // false) == false
  and .warp.pool_size == 4
  and .warp.stack == "ipv6"
  and .proxies == ["direct"]
  and .models.free_only == true
  and .upstream.anonymous == "https://opencode.ai/zen"
  and .retry.max_attempts == 3
  and .performance.max_anonymous_exits == 8
  and .performance.free_tier_block_seconds == 60
  and .webui.enabled == false
  and (.logging.file_path | length) > 0
' "$config_src" > /dev/null || fail "generated opencode2api config does not match the C plan"
log "config guard ok: anonymous, no zen/go keys, builtin warp, no fallback"

log "checking no session reset / no outer 429 recovery in the built template"
if grep -qE 'resetGatewaySession|BOOT_SESSION_RESETS|shim_sessions|rotateEgress' "$ROOT/warp-wireproxy/index.js"; then
  fail "built template still contains session-reset or egress-rotate logic"
fi

log "SUCCESS: anonymous + builtin WARP chat 200 with a real WARP egress"
