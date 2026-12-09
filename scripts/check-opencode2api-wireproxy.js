'use strict';

// Static invariants for the opencode2api C-plan build of warp-wireproxy:
// anonymous only, builtin WARP, no external tunnel binaries, no gateway
// session reset, no outer 429 recovery. Run against the generated index.js.

const fs = require('fs');
const path = require('path');

const file = process.argv[2] || path.join(__dirname, '..', 'warp-wireproxy', 'index.js');
const src = fs.readFileSync(path.resolve(file), 'utf8');

const checks = [
  ['template marker', /const TEMPLATE = 'warp-wireproxy'/.test(src)],
  ['o2a version', /const VERSION = '\d{4}\.\d{2}\.\d{2}\.\d+-o2a'/.test(src)],
  ['opencode2api binary name', /opencode2api/.test(src)],
  ['spawns -config', /'-config'/.test(src)],
  ['anonymous enabled', /anonymous:\s*true/.test(src)],
  ['anonymous upstream override', /const OPCODE2API_ANON_UPSTREAM = String\(/.test(src) && /env\.OPENCODE2API_ANON_UPSTREAM/.test(src)],
  ['anonymous upstream default zen', /env\.OPENCODE2API_ANON_UPSTREAM \|\| 'https:\/\/opencode\.ai\/zen'/.test(src)],
  ['zen_keys empty', /zen_keys:\s*\[\]/.test(src)],
  ['go_keys empty', /go_keys:\s*\[\]/.test(src)],
  ['local server key', /server_keys:\s*\[localKey\]/.test(src)],
  ['builtin warp enabled', /warp:\s*\{[\s\S]*?enabled:\s*true/.test(src)],
  ['warp proxy fallback off', /proxy_fallback:\s*false/.test(src)],
  ['warp pool size 4', /pool_size:\s*4/.test(src)],
  ['warp stack ipv6', /stack:\s*'ipv6'/.test(src)],
  ['proxies direct', /proxies:\s*\['direct'\]/.test(src)],
  ['free only models', /free_only:\s*true/.test(src)],
  ['retry max attempts 3', /max_attempts:\s*3/.test(src)],
  ['max anonymous exits 8', /max_anonymous_exits:\s*8/.test(src)],
  ['free tier block 60', /free_tier_block_seconds:\s*60/.test(src)],
  ['logging file_path', /file_path:\s*OPCODE2API_LOG/.test(src)],
  ['auth injection', /authorization\s*[=:]\s*`Bearer \$\{LOCAL_KEY\}`/.test(src)],
  ['warp ready egress log', /OpenCode WARP/.test(src)],
  ['egress regex', /ready at/.test(src)],
  ['no session reset', !/resetGatewaySession|BOOT_SESSION_RESETS|shim_sessions/.test(src)],
  ['no external tunnel binaries', !/WGCF_PATH|WIREPROXY_PATH|startWireproxy|startSingbox|['"]sing-box['"]|['"]wgcf['"]|['"]wireproxy['"]/.test(src)],
  ['no outer 429 rotate', !/rotateEgress|probe rotating egress|reset gateway session/.test(src)],
  ['rotate restarts gateway only', /async function rotate\(reason/.test(src) && /startGateway\(\)/.test(src)],
  ['healthz platform liveness', /u\.pathname === '\/healthz'/.test(src)],
  ['health egress fields', /egress_ip6/.test(src) && /readEgressFromLog/.test(src)],
  ['management endpoints', /\/(manifest|status|logs|start|stop|restart|rotate|reload|update|rollback)/.test(src)],
];

let bad = 0;
for (const [name, ok] of checks) {
  if (!ok) {
    console.error(`MISS ${name}`);
    bad++;
  }
}
if (bad) {
  console.error(`FAIL ${file}: ${bad}/${checks.length} invariant(s) missing`);
  process.exit(1);
}
console.log(`PASS ${file}: ${checks.length} opencode2api-wireproxy invariants`);
