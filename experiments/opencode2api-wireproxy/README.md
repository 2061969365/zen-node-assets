# warp-wireproxy × opencode2api v1.5.2 (experiment)

Experiment branch: `experiment/opencode2api-wireproxy`.

`warp-wireproxy/index.js` is rebuilt as an **opencode2api** node. The gateway is
the upstream v1.5.2 Linux binary, run with a generated config that enables
anonymous access plus opencode2api's in-process WARP. There is no `wgcf`,
`sing-box`, `wireproxy`, upstream key, gateway-session rotation or outer 429
recovery.

## Runtime shape

- node listens on `PORT`; opencode2api listens on `127.0.0.1:$ZEN_PORT` (18081).
- `/healthz` — platform liveness (always 200 while the node process runs).
- `/health` — gateway health: `run_id`, `egress_ip`/`egress_ip6` parsed from the
  opencode2api log line `OpenCode WARP/ipv6 egress <name> ready at <addr>`,
  `gateway.version`, and the latest `probe`. 503 until the gateway `/healthz`
  is ready.
- `/v1/*` — streamed passthrough. The node injects
  `Authorization: Bearer <localKey>` and removes a client-supplied key, so
  clients may keep calling the node without a key.
- `/_zen/node/v1/*` — management API, still protected by `NODE_TOKEN`.
- `rotate` restarts opencode2api only; the new process re-initializes WARP.
  `reload` re-downloads/re-verifies the pinned binary; `update`/`rollback`
  still replace only `index.js`.

## Config invariants

The generated `$LOG_DIR/opencode2api.json` always has:

```json
{
  "anonymous": true,
  "zen_keys": [],
  "go_keys": [],
  "warp": {"enabled": true, "proxy_fallback": false, "pool_size": 4, "stack": "ipv6"},
  "proxies": ["direct"],
  "upstream": {"anonymous": "https://opencode.ai/zen"},
  "models": {"free_only": true},
  "retry": {"max_attempts": 3},
  "performance": {"max_anonymous_exits": 8, "free_tier_block_seconds": 60},
  "webui": {"enabled": false}
}
```

`server_keys` contains one local key generated into
`$LOG_DIR/opencode2api.key` (0600). The key is never printed.

## Binary pin

Upstream tarball (default):
`https://github.com/jasonxu114514/opencode2api/releases/download/v1.5.2/opencode2api_v1.5.2_linux_amd64.tar.gz`

- tarball sha256: `f3d7bd6cc1a620814b1c466ff78fb4ed173cb4b9cddac5216e1cfbc5b96c1744`
- extracted raw sha256: `148eaa44eee809e14c9e52c5aefbea586b0be2edbe44ab99b290f6bab889d09e`
- size: `13,918,392` bytes, name `opencode2api`

Production overrides:

- `OPENCODE2API_URL` — raw binary mirror; verified against `OPENCODE2API_SHA256`.
- `OPENCODE2API_SHA256` — expected raw sha256 (default pinned above).
- `OPENCODE2API_TARBALL_URL` / `OPENCODE2API_TAR_SHA256` — alternate tarball.
- `OPENCODE2API_SIZE` — expected raw size when a mirror differs.
- `OPENCODE2API_ANON_UPSTREAM` — anonymous upstream URL (default
  `https://opencode.ai/zen`). The old `https://opencode.ai/inference` default can
  return `429 Free usage limit reached` for the same exit; the zen URL still
  accepts `Bearer public` with `anonymous: true` and no keys.

## CI

`.github/workflows/experiment-opencode2api-wireproxy.yml` runs on Ubuntu with
Node 20 and 24, no keys or secrets, for 25 minutes. It starts the node on port
8080 with `NODE_TOKEN=experiment-token`, waits for `/health`, then requires:

- `/v1/models` and `/v1/chat/completions` (`deepseek-v4.1-flash-free`,
  `max_tokens: 8`) to return 200 without a client key, with `choices`;
- a real `OpenCode WARP/ipv6 egress ... ready at` log line;
- no `wgcf`/`sing-box`/`wireproxy` process;
- `/health.egress_ip`/`egress_ip6` to be a WARP exit, not the runner IP;
- the generated config to match the C plan and no session-reset/rotate code.

Evidence (`/health`, `/healthz`, `/status`, `/manifest`, models, chat, gateway
logs) is uploaded even on failure. A 429 or an unreachable UDP 2408 is reported
as a failure rather than bypassed with a key or an external tunnel.
