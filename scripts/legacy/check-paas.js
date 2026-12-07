'use strict';

// Static invariants for warp-wireproxy-paas.
//
// The four PaaS-specific behaviours are easy to lose in a rebuild: a stray
// regenerate drops the crash guard, and the token guard is invisible until
// someone is already exposed. Assert them from the artifact itself.

const fs = require('fs');
const path = require('path');

const file = process.argv[2];
if (!file) {
  console.error('usage: check-paas.js <template/index.js>');
  process.exit(2);
}
const root = path.resolve(file);
const src = fs.readFileSync(root, 'utf8');
const dir = path.dirname(root);

const problems = [];

// 1. crash guard
if (!/process\.on\('uncaughtException'/.test(src)) {
  problems.push('no uncaughtException guard: one ECONNRESET costs a cold start');
}
if (!/process\.on\('unhandledRejection'/.test(src)) {
  problems.push('no unhandledRejection guard');
}

// 2. token policy -- the built-in default must be refused, not inherited
const PUBLIC_DEFAULT = '3f9a7c1e5b2d8460a1c9e7f3b5d28064e6a4c2f8d1b7e93a';
if (!src.includes(PUBLIC_DEFAULT)) {
  problems.push('public default token constant not found; the refusal check cannot be trusted');
}
if (!/paasTokenIsPubliclyKnown/.test(src)) {
  problems.push('no paasTokenIsPubliclyKnown(): the public default token would be accepted');
}
// The name existing is not enough -- it has to be *used* to gate auth. Without
// this, deleting the guard call still passes the check above.
if (!/if \(paasTokenIsPubliclyKnown\(\)\) return false;/.test(src)) {
  problems.push('authOk does not reject the public default token (guard call missing)');
}
if (!/if \(paasTokenIsPubliclyKnown\(\)\) \{/.test(src)) {
  problems.push('handleControl does not short-circuit on the public default token');
}
if (!/management API disabled/.test(src)) {
  problems.push('no explanatory refusal for the public default token');
}

// 3. public URL + https rewrite
if (!/paasResolveUrl/.test(src)) {
  problems.push('no paasResolveUrl(): platform public-URL variables are ignored');
}
if (!/paasForceHttps/.test(src)) {
  problems.push('no scheme rewrite: links would be generated as http:// behind a TLS proxy');
}

// 4. UDP diagnosis
if (!/paasProbeUdp/.test(src)) {
  problems.push('no UDP probe: a platform that blocks UDP would look like a WARP outage');
}
if (!/blocks outbound UDP/.test(src)) {
  problems.push('no explicit UDP-blocked diagnostic message');
}

// 5. packaging -- the platform detects the app from these
const pkgPath = path.join(dir, 'package.json');
let pkg = null;
try {
  pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
} catch (e) {
  problems.push(`package.json missing or unreadable: ${e.message}`);
}
if (pkg) {
  if (!pkg.scripts || pkg.scripts.start !== 'node index.js') {
    problems.push(`package.json start script is ${JSON.stringify(pkg.scripts && pkg.scripts.start)}, expected "node index.js"`);
  }
  if (pkg.main !== 'index.js') problems.push(`package.json main is ${JSON.stringify(pkg.main)}, expected "index.js"`);
}

// 6. no unreplaced build placeholders
for (const marker of ['__TEMPLATE__', '__NODE_ID__', '__VERSION__', '__ALLOW_FALLBACK__']) {
  if (src.includes(marker)) problems.push(`unreplaced placeholder ${marker}`);
}

if (problems.length) {
  console.error(`FAIL ${file}`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log(`PASS ${file}: paas invariants (crash guard, token policy, url+https, udp probe, packaging)`);
