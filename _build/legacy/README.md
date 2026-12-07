# Archived template variants

These sources are no longer built or shipped (removed 2026-12-07). They are kept
so the variants can be restored without digging through git history.

The exact generated outputs and every file from before the removal are also in:

- git tag `archive/full-templates-2026-12-07` (pushed to origin)
- `F:\worker\backups\zen-templates-2026-12-07\zen-node-assets-b3d4c5f.zip`
- `F:\worker\backups\zen-templates-2026-12-07\console-native-template-old.zip`

| Archived source | Variant it produced |
|---|---|
| `cf.block.js` | `vpngate-cf` (VLESS WS over Cloudflare Tunnel) |
| `relay-core.js`, `relay.block.js` | `vpngate-relay` (TUIC / VLESS Reality) |
| `cftunnel.js` | `warp-tunnel`, `vpngate-tunnel`, `warp-wireproxy-tunnel` |
| `lite.block.js`, `lite.prelisten.js` | `vpngate-lite` |
| `paas.block.js` | `warp-wireproxy-paas` |
| `build-tunnel.js`, `build-paas.js`, `build-cpu-variant.py` | build entry points for the above and `warp-wireproxy-cpu` |

To restore one: move its block back to `_build/`, add its target back to
`_build/build.js` (or run the archived build script), then rebuild and run the
same checks as the three live templates.
