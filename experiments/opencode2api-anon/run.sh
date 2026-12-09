#!/usr/bin/env bash
set -Eeuo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LOGS="$HERE/logs"
WORK="/tmp/opencode2api-anon"
BASE_URL="http://127.0.0.1:18099"
LOCAL_KEY="exp-local-key"
MODEL="deepseek-v4.1-flash-free"

BIN_URL="https://github.com/jasonxu114514/opencode2api/releases/download/v1.5.2/opencode2api_v1.5.2_linux_amd64.tar.gz"
TAR_NAME="opencode2api_v1.5.2_linux_amd64.tar.gz"
TAR_SHA256="f3d7bd6cc1a620814b1c466ff78fb4ed173cb4b9cddac5216e1cfbc5b96c1744"
BIN_SHA256="148eaa44eee809e14c9e52c5aefbea586b0be2edbe44ab99b290f6bab889d09e"
BIN_SIZE="13918392"
BIN_REL="opencode2api_v1.5.2_linux_amd64/opencode2api"

PID=""
START_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die() { log "FAIL: $*"; exit 1; }

cleanup() {
  local code=$?
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
    log "stopping opencode2api pid=$PID"
    kill "$PID" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 "$PID" 2>/dev/null || break
      sleep 1
    done
    kill -9 "$PID" 2>/dev/null || true
  fi
  if [[ -f "$LOGS/opencode2api.log" ]]; then
    grep -aiE 'warp|429|rotat|prox|anonymous|error|retry' "$LOGS/opencode2api.log" \
      | tail -n 300 > "$LOGS/key-lines.txt" 2>/dev/null || true
  fi
  printf 'start_utc=%s\nend_utc=%s\nexit_code=%s\n' "$START_TS" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$code" \
    > "$LOGS/summary.txt"
  exit "$code"
}
trap cleanup EXIT

rm -rf "$LOGS" "$WORK"
mkdir -p "$LOGS" "$WORK"

log "downloading $BIN_URL"
curl -fsSL --retry 3 --retry-delay 2 --max-time 300 -o "$LOGS/$TAR_NAME" "$BIN_URL" \
  || die "download failed"

echo "$TAR_SHA256  $LOGS/$TAR_NAME" | sha256sum -c - > "$LOGS/tar-sha256.txt" 2>&1 \
  || die "tarball sha256 mismatch"
cat "$LOGS/tar-sha256.txt"

tar -xzf "$LOGS/$TAR_NAME" -C "$WORK" || die "extract failed"
BIN="$WORK/$BIN_REL"
[[ -f "$BIN" ]] || die "binary not found at $BIN_REL"
chmod +x "$BIN"

actual_sha="$(sha256sum "$BIN" | awk '{print $1}')"
actual_size="$(stat -c '%s' "$BIN")"
printf 'binary_sha256=%s\nbinary_size=%s\n' "$actual_sha" "$actual_size" > "$LOGS/binary.txt"
[[ "$actual_sha" == "$BIN_SHA256" ]] || die "binary sha256 mismatch: $actual_sha"
[[ "$actual_size" == "$BIN_SIZE" ]] || die "binary size mismatch: $actual_size"
log "binary verified sha256=$actual_sha size=$actual_size"

cp "$HERE/config.json" "$WORK/config.json"
[[ "$(jq -r '.zen_keys|length' "$WORK/config.json")" == "0" ]] || die "zen_keys is not empty"
[[ "$(jq -r '.go_keys|length' "$WORK/config.json")" == "0" ]] || die "go_keys is not empty"
[[ "$(jq -r '.anonymous' "$WORK/config.json")" == "true" ]] || die "anonymous is not true"
[[ "$(jq -r '.warp.enabled' "$WORK/config.json")" == "true" ]] || die "warp.enabled is not true"
log "config guard ok: no zen/go keys, anonymous=true, warp.enabled=true"

log "starting opencode2api -config $WORK/config.json"
(cd "$WORK" && exec "$BIN" -config "$WORK/config.json") > "$LOGS/opencode2api.log" 2>&1 &
PID=$!
log "pid=$PID"

deadline=$((SECONDS + 120))
health_ok=0
while (( SECONDS < deadline )); do
  if ! kill -0 "$PID" 2>/dev/null; then
    die "opencode2api exited before becoming ready"
  fi
  code="$(curl -sS -o "$LOGS/healthz.json" -w '%{http_code}' --max-time 5 "$BASE_URL/healthz" 2>>"$LOGS/curl.log" || true)"
  if [[ "$code" == "200" ]] && jq -e '.ready == true or .status == "ready" or .status == "degraded"' \
      "$LOGS/healthz.json" >/dev/null 2>&1; then
    health_ok=1
    echo "healthz_http=$code" > "$LOGS/healthz.code"
    break
  fi
  sleep 2
done
if [[ "$health_ok" != "1" ]]; then
  echo "healthz_http=${code:-none}" > "$LOGS/healthz.code"
  tail -n 80 "$LOGS/opencode2api.log" || true
  die "healthz not ready within 120s (last http=${code:-none})"
fi
log "healthz ready"
cat "$LOGS/healthz.json"

models_code="$(curl -sS -o "$LOGS/models.json" -w '%{http_code}' --max-time 30 \
  -H "Authorization: Bearer $LOCAL_KEY" "$BASE_URL/v1/models" || true)"
echo "models_http=$models_code" > "$LOGS/models.code"
log "models http=$models_code"
jq -r '.data[]?.id' "$LOGS/models.json" 2>/dev/null | sort -u > "$LOGS/models.ids" || true
wc -l < "$LOGS/models.ids" | xargs -I{} echo "model_count={}" >> "$LOGS/models.code"
[[ "$models_code" == "200" ]] || log "WARN: /v1/models did not return 200"

payload="$(jq -nc --arg m "$MODEL" '{model:$m,messages:[{role:"user",content:"Reply with the single word: pong"}],max_tokens:8,stream:false}')"
log "chat probe model=$MODEL"
chat_code="$(curl -sS -o "$LOGS/chat.json" -w '%{http_code}' --max-time 300 \
  -H "Authorization: Bearer $LOCAL_KEY" -H 'Content-Type: application/json' \
  -d "$payload" "$BASE_URL/v1/chat/completions" || true)"
echo "chat_http=$chat_code" > "$LOGS/chat.code"
log "chat http=$chat_code"
cat "$LOGS/chat.json" || true
printf '\n' >> "$LOGS/chat.json"

if [[ "$chat_code" != "200" ]]; then
  die "chat did not return 200 (http=$chat_code); anonymous+builtin-WARP path failed"
fi
if ! jq -e '(.choices | type) == "array" and (.choices | length) > 0' "$LOGS/chat.json" >/dev/null 2>&1; then
  die "chat returned 200 but body has no choices array"
fi

log "SUCCESS: chat 200 with choices"
grep -aiE 'warp|429|rotat' "$LOGS/opencode2api.log" | tail -n 50 || true
