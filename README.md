# zen-node-assets

Three single-file deployment entries for a Node.js host with one random public `PORT`:

- `vpngate/index.js` — VPNGate (sing-box `openvpn-client`) egress
- `warp/index.js` — Cloudflare WARP (wgcf + sing-box `wireguard`) egress
- `warp-wireproxy/index.js` — Cloudflare WARP (wgcf + `wireproxy`, lowest memory) egress

The cf, relay, tunnel, lite, paas and cpu variants are archived under `_build/legacy/` and `docs/legacy/`; they are not built or shipped.

Each file is the only thing you put on the host. On first start it downloads its runtime assets from the public Release `v2026.11.27` into `./.zen/`, verifies SHA256, and starts the gateway.

## Deploy

```bash
# copy the file for your template to the host as index.js
PORT=<platform-port> \
NODE_TOKEN=<management-token> \
PUBLIC_URL=https://<your-public-host> \
node index.js
```

No root, no `package.json`, no `npm install`, no Dockerfile.

## Environment

| Name | Required | Default | Meaning |
|---|---|---|---|
| `PORT` | yes | — | platform port; also reads `SERVER_PORT` / `P_SERVER_PORT` (Pterodactyl/KataBump) |
| `NODE_TOKEN` | no | fixed default | management bearer; `NODE_TOKEN` env overrides; effective value is written to `./.zen/node-token` |
| `NODE_ID` | no | `vpngate-1` / `warp-1` / `warp-wireproxy-1` | node identity |
| `PUBLIC_URL` | no | auto-detect | public URL used in the manifest |
| `EGRESS_MODE` | no | `auto` | `auto` = VPN/WARP egress; `direct` = host egress (CI smoke) |
| `ALLOW_DIRECT_FALLBACK` | no | vpngate `1`, warp `0`, warp-wireproxy `0` | fall back to host egress if the tunnel fails |
| `ASSETS_BASE_URL` | no | Release `v2026.11.27` | override asset source |
| `ZEN_PORT` | no | `18081` | loopback port for zen-direct |
| `EGRESS_PORT` | no | `18080` | loopback port for the egress proxy (sing-box / wireproxy) |
| `MAX_RUN_SEC` | no | `0` | rotate after N seconds; 0 disables |
| `PROBE_INTERVAL_SEC` | no | `300` | egress self-check interval |
| `ROTATE_429_THRESHOLD` | no | `1` | rotate after N new upstream 429s; `0` disables |
| `ROTATE_EGRESS_FAILS` | no | `3` | rotate after N consecutive egress failures |
| `ROTATE_INTERVAL_SEC` | no | `0` | periodic rotate interval; 0 disables |
| `ROTATE_429_GRACE_SEC` | no | `0` | ignore upstream 429s during the first N seconds after gateway start; `0` recovers immediately |
| `BOOT_PROBE_TRIES` | no | `12` (`warp-wireproxy`), `8` (`warp`/`vpngate`) | `/v1/chat/completions` probes before reporting running; each 429 enters the unlimited recovery loop; `0` disables |
| `BOOT_PROBE_TIMEOUT_SEC` | no | `60` | per boot-probe timeout |
| `PROBE_CHAT_INTERVAL_SEC` | no | `300` | periodic `/v1/chat/completions` probe; a 429 enters the unlimited recovery loop; `0` disables |
| `PROBE_MODEL` | no | `deepseek-v4.1-flash-free` | model used for the boot probe |
| `WARP_ENDPOINT` | no | `162.159.192.1:2408` | outer WireGuard endpoint, kept IPv4 so hosts without IPv6 can connect |
| `WARP_DNS` | no | `1.1.1.1` | DNS pushed into the tunnel; DoH for `warp`, UDP resolver for `warp-wireproxy` |
| `WARP_DNS_STRATEGY` | no | `prefer_ipv6` | sing-box resolution strategy for `warp`; `prefer_ipv4` forces IPv4 egress |
| `WARP_RESOLVE_STRATEGY` | no | `ipv6` | wireproxy `[Resolve]` order; `ipv4` forces IPv4 egress |
| `VPNGATE_DNS` | no | `1.1.1.1` | DoH server for the vpngate tunnel |
| `LOG_DIR` | no | `./.zen` | logs and assets |
| `LOG_MAX_MB` | no | `10` | rotate `node.log` above this size |
| `LOG_KEEP` | no | `3` | rotated `node.log` files to keep |
| `LOG_CHILD_MAX_MB` | no | `LOG_MAX_MB` | truncate any other `*.log` above this size, keeping the last 256 KiB |
| `LOG_SWEEP_INTERVAL_SEC` | no | `600` | log sweep interval |
| `LOG_MAX_AGE_DAYS` | no | `7` | delete logs older than N days; `0` disables |
| `SINGBOX_GOMEMLIMIT` | no | `64MiB` | Go heap cap for sing-box (vpngate/warp) |
| `SINGBOX_GOGC` | no | `50` | sing-box GC percent |
| `WIREPROXY_GOMEMLIMIT` | no | `24MiB` | Go heap cap for wireproxy |
| `WIREPROXY_GOGC` | no | `40` | wireproxy GC percent |

`vpngate` additionally needs `python3` on the host. `curl` is provisioned automatically: on hosts without curl the node downloads a static curl from the release and puts it on PATH before running the selection script. `warp` and `warp-wireproxy` need no Python, no curl and no openssl — they shell out only to the bundled `wgcf` binary.

`NODE_TOKEN` no longer regenerates on restart: it uses `NODE_TOKEN` if set, otherwise the fixed default baked into `index.js`. The effective token is always written to `LOG_DIR/node-token`. Because the default is public in this repo, set `NODE_TOKEN` per node if the management API is reachable from untrusted networks.

`warp` and `warp-wireproxy` keep both IPv4 and IPv6 tunnel addresses plus `::/0`; the outer endpoint stays IPv4 (`WARP_ENDPOINT`) so hosts without IPv6 can still bring the tunnel up, while IPv6-only destinations work inside it. `warp` sends DNS through the tunnel as DoH (`WARP_DNS`); `warp-wireproxy` resolves through the tunnel with `WARP_DNS`. On startup the node probes `/v1/chat/completions` and only reports `running` after a real completion; a 429 enters the recovery loop described below.

## Memory

Controlled run on one GitHub Actions runner, same job, same WARP IPv4 (`104.28.205.117`), Node `v24.22.3`, `/proc/<pid>/smaps_rollup` after four `/v1/chat/completions` requests and 45 s idle ([run 45975113419](https://github.com/2061969365/zen-node-assets/actions/runs/45975113419), `2026.11.27.16`):

| Template | Node PSS | Tunnel PSS | zen-direct PSS | Total PSS | Total RSS | egress IPv6 | chat |
|---|---:|---:|---:|---:|---:|---|---|
| `warp` | 95.2 | 66.1 | 15.9 | 177.1 | 182.5 | yes | 429,429,429,429 |
| `warp-wireproxy` | 91.7 | **13.0** | 16.0 | **120.8** | 124.6 | yes | 200,200,200,200 |

`warp-wireproxy` replaces the ~66 MiB sing-box process with a ~13 MiB wireproxy process: **56 MiB less PSS (-32%)** with the same Node and gateway. PSS is the fair number; Node RSS includes ~50 MiB of file-backed `node`/lib pages the kernel can reclaim, and `CodeSpace` is only ~1 MiB, so JIT is not the cost.

An older run (Node 20, before the undici removal) measured `vpngate` 181.1, `warp` 164.1 and `warp-wireproxy` 127.1 MiB PSS; `vpngate` was not re-measured here. Current wireproxy defaults are `24MiB` / `GOGC 40`. `/status.mem` reports Node RSS/heap, `proc` (smaps_rollup, CodeSpace) and child RSS. If the panel allows environment variables, `NODE_OPTIONS=--max-old-space-size=96 --max-semi-space-size=2` trims V8 headroom (it cannot be applied reliably from inside `index.js`).

### Live numbers (Bot-Hosting, Node v24.22.2, `warp-wireproxy`)

`2026.11.27.10` → `2026.11.27.11` removed the global `fetch` (undici) from the asset download path, switched to `http`/`https` with manual redirect handling, and capped the global agent at 4 idle sockets:

| | `.10` | `.11` |
|---|---:|---:|
| Node RSS | 108.4 MiB | 90.9 MiB |
| gateway RSS | 18.2 | 17.7 |
| wireproxy RSS | 13.6 | 13.2 |
| **total RSS** | **141.3** | **121.8** |

`/status.mem.proc` now reports `smaps_rollup`. On `.11` the Node process was `Pss 40.1 MiB`, of which `Shared_Clean 54.0 MiB` is the file-backed `node` binary and libraries (reclaimable page cache) and `Private_Dirty 39.8 MiB` is the real anonymous footprint; `CodeSpace` was only 1 MiB, so JIT is not the cost. In other words the honest private total is about 71 MiB (40 + 18 + 13), while RSS adds ~54 MiB of shared pages.

Because `PORT` is handed to `node index.js` by the panel, V8 flags cannot be injected from inside the script; the Node runtime baseline is the floor for this design.

## Boot 429s

The upstream free-usage counter is per **source IP**. WARP IPv4 egress is Cloudflare's shared NAT (often already exhausted, `FreeUsageLimitError`), while WARP IPv6 is a per-account `/128` that usually starts clean. `opencode.ai` has AAAA records, so a tunnel that really carries IPv6 has an independent, usually-fresh path.

Every `rotate` re-registers wgcf, which yields a new WARP identity, a new `/128`, and usually a new NAT IPv4, so a boot 429 is a lottery over the pool. A 429 is never given a fixed retry budget: the node archives and empties `shim_sessions.json` (`poison_archive.txt`), rotates the egress, verifies the new exit, restarts the gateway once, and probes again immediately. If the probe is still 429 the same cycle repeats with no attempt cap; only a real 200 whose body contains `"choices"` ends it. `BOOT_PROBE_TRIES` is 12 for `warp-wireproxy` and 8 for `warp`/`vpngate`; it bounds only the non-429 failures (timeout / 5xx / 200 without `choices`). The same `recover429()` loop serves boot, real-traffic watchdog, post-rotate, and periodic probes.

The experiment branch can prove this deterministically with CI-only hooks, both off by default: `EXPERIMENT_FAKE_PROBE_OK=1` and `EXPERIMENT_FAKE_429_CYCLES=N` make the first `N` chat probes answer a fake 429 and probe `N+1` answer a fake completion, logging `experiment: fake probe ...` each time. The real egress rotation (wgcf registration / VPNGate switch) and gateway restarts still happen normally.

`warp-wireproxy` was IPv4-only until `2026.11.27.16`: wireproxy parses `Address` with `strings.Split(value, ",")`, but go-ini shadows repeated keys and `Key.String()` returned only one of the two `Address =` lines, so the netstack never got the v6 address. Emitting `Address = v4, v6` on one line fixes it. `/status.egress.ip6` (AAAA-only echo probe) reports the result.

Isolation evidence ([run 45974682609](https://github.com/2061969365/zen-node-assets/actions/runs/45974682609), one runner, same WARP IPv4 `104.28.209.115`): `warp` with IPv6 4/8 chats 200, `warp` forced IPv4 8/8, `warp-wireproxy` (fixed) 8/8 with a real IPv6 egress. On an exhausted IPv4 the same split was 12/12 (IPv6) vs 0/12 (forced IPv4), so IPv6 is a second independent quota path rather than a universal fix.


Runs: `vpngate` and `warp-wireproxy` from [memory 45942525430](https://github.com/2061969365/zen-node-assets/actions/runs/45942525430); `warp` from [memory 45940799384](https://github.com/2061969365/zen-node-assets/actions/runs/45940799384) (WARP tunnel stayed up; on some runners UDP 2408 is blocked and the node falls back to direct).

## Endpoints

Public:

- `GET /healthz` — platform liveness (`200` while starting)
- `GET /health` — zen-direct health (`run_id`, `egress_ip`, `stats`)
- `/v1/*` — OpenAI-compatible data plane, SSE passthrough
- `GET /` — tiny status page

Management (`Authorization: Bearer $NODE_TOKEN`):

- `GET /_zen/node/v1/manifest`
- `GET /_zen/node/v1/status`
- `GET /_zen/node/v1/logs?tail=200`
- `POST /_zen/node/v1/start`
- `POST /_zen/node/v1/stop`
- `POST /_zen/node/v1/restart`
- `POST /_zen/node/v1/rotate`
- `POST /_zen/node/v1/apply`
- `POST /_zen/node/v1/update`
- `POST /_zen/node/v1/rollback`

The console can register this host as a native node using the public URL + `/health` + `/v1`; the management endpoints are for start/stop/restart/rotate/update.

## Self-update

`POST /_zen/node/v1/update` (Bearer `NODE_TOKEN`) replaces `index.js` after SHA256 and syntax checks, keeps `index.js.bak`, then restarts.

```bash
VERSION=2026.11.28.1
SHA=$(sha256sum new-index.js | awk '{print $1}')
node -e '
  const fs=require("fs");
  const content=fs.readFileSync("new-index.js").toString("base64");
  fs.writeFileSync("body.json", JSON.stringify({
    template:"warp-wireproxy", version:process.argv[1], sha256:process.argv[2],
    content, restart:true, restartMode:"exec"
  }));
' "$VERSION" "$SHA"

curl -fsS -X POST \
  -H "Authorization: Bearer $NODE_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @body.json \
  "http://127.0.0.1:$PORT/_zen/node/v1/update"
```

`restartMode`:

- `exec` — spawn the new process, then exit (no supervisor needed)
- `exit` — exit 0 and let the platform restart (Render/Railway/Koyeb/Fly/Zeabur)
- `crash` — exit 1 and let the panel restart (Pterodactyl/KataBump)
- omit to auto-detect

`restart:false` stages the file without restarting. `POST /_zen/node/v1/rollback` restores `index.js.bak`.

Console integration plan: [docs/console-native-template-push.md](docs/console-native-template-push.md).

## Auto rotate

The node polls `/health` every 15 s. A rotate is triggered by:

- upstream `stats.up429` growing by `ROTATE_429_THRESHOLD` (default 1) enters the same unlimited 429 recovery loop
- `ROTATE_EGRESS_FAILS` consecutive egress failures (checked every `PROBE_INTERVAL_SEC`)
- `MAX_RUN_SEC` reached
- `ROTATE_INTERVAL_SEC` reached (default off)

Per template:

- `vpngate` — marks the current node burned on 429/egress failure and switches to the next verified node. Burns happen one at a time; when the last verified node is burned, it immediately re-runs selection and fetches a fresh batch. Manual/interval/max-run rotates do not burn, they just cycle through the verified nodes.
- `warp` / `warp-wireproxy` — deletes the wgcf account/profile, re-registers, and rebuilds the tunnel, giving a new WARP identity/IP.

After a successful rotate the gateway restarts and the `up429` baseline resets. `POST /_zen/node/v1/apply` also accepts `ROTATE_429_THRESHOLD`, `ROTATE_EGRESS_FAILS`, `ROTATE_INTERVAL_SEC` at runtime.

Every 429 path — boot, watchdog traffic, post-rotate and the periodic chat probe — calls `recover429(context)`: archive + clear `shim_sessions.json`, `rotateEgress`, reset `egress.ip6`, verify the new exit (refreshing the IPv6 probe immediately), restart the gateway exactly once, and probe. The loop is a `while`, logs each cycle, the cleared session count and the new egress, and stops early only when `state.stopRequested` / shutdown is set. There is no cycle limit on 429s; a non-429 result uses the bounded probe retries instead.

## Logs

`node.log` is rotated by size (`LOG_MAX_MB`, `LOG_KEEP`). Every other log in `LOG_DIR` — `gateway.log`, `gateway.stdio.log`, `sing-box.log`, `wireproxy.log`, `command.log`, `preflight.log`, `vpngate-select.log`, `wgcf.log`, `wireproxy-configtest.log` — is swept every `LOG_SWEEP_INTERVAL_SEC`: files above `LOG_CHILD_MAX_MB` are truncated to their last 256 KiB, and files older than `LOG_MAX_AGE_DAYS` are deleted. The sweep runs at startup and is reported in `/status` under `logs`.

## Assets

Release `v2026.11.27` contains:

- `zen-direct` (linux-amd64)
- `sing-box` (v1.14.4 linux-amd64, **musl static build** — the upstream plain `linux-amd64` tarball is glibc-dynamic and fails with `ENOENT` on hosts without `/lib64/ld-linux-x86-64.so.2`)
- `wireproxy` (v1.1.3 linux-amd64)
- `wgcf` (linux-amd64)
- `vpngate_to_singbox.py`
- `probe_and_select_vpngate.py`
- `sha256sums.txt`

## CI

`.github/workflows/test.yml` runs on `workflow_dispatch` and `push`:

- `smoke-*`: `EGRESS_MODE=direct`, required — syntax, asset checksum, health, status/auth, SSE, restart, stop/start, rotate, watchdog.
- `egress-*`: `EGRESS_MODE=auto`, non-blocking — real VPNGate/WARP/wireproxy egress report.
- `update-*`: self-update — bad SHA rejected, version bump applied, process restarted, `.bak` created, rollback restores the old version.
- `experiment-429`: runs only on `experiment/429-loop`; real `warp` / `warp-wireproxy` egress with fake probe 429s (`EXPERIMENT_FAKE_429_CYCLES=2`) proving two clear → wgcf rotate → gateway restart cycles, two `poison_archive.txt` windows and a final `state=running` with `probe.ok=true`. Logs and status are uploaded on failure.

## Regenerate

```bash
node _build/build.js
node _build/build-wireproxy.js
```

The archived variants can be rebuilt from `_build/legacy/` by restoring their
targets in `_build/build.js` (or running the archived script from that folder).
