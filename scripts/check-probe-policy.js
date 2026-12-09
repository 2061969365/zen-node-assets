'use strict';

// The unwritten rule this file protects: a 429 is never answered with a fixed
// number of session resets or egress rotations. Every 429 -- boot, real
// traffic, post-rotate or the periodic chat probe -- must enter one shared
// recover429() loop that clears sessions, rotates the exit, restarts the
// gateway once, probes immediately, and repeats until a real completion.
// Non-429 failures keep a bounded retry on the same egress.

const fs = require('fs');
const path = require('path');
const os = require('os');

const file = process.argv[2];
if (!file) {
  console.error('usage: check-probe-policy.js <template/index.js>');
  process.exit(2);
}
const src = fs.readFileSync(path.resolve(file), 'utf8');

let failures = 0;
function check(name, ok) {
  if (ok) {
    console.log(`ok ${name}`);
  } else {
    console.error(`MISS ${name}`);
    failures++;
  }
}

function grab(name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return null;
  let depth = 0;
  for (let k = src.indexOf('{', i); k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') {
      depth--;
      if (depth === 0) return `async ${src.slice(i, k + 1)}`;
    }
  }
  return null;
}

const recover = grab('recover429');
const clear = grab('clearGatewaySessions');
const reset = grab('resetGatewaySession');

check('recover429 exists', !!recover);
if (recover) {
  check('recover429 is a loop, not recursion', /while\s*\(/.test(recover));
  check('recover429 leaves direct egress to bounded retries', /EGRESS_MODE !== 'auto'/.test(recover));
  check('recover429 clears sessions', /clearGatewaySessions\s*\(/.test(recover));
  check('recover429 rotates egress', /rotateEgress\s*\(/.test(recover));
  check('recover429 restarts gateway itself', /startGateway\s*\(/.test(recover));
  check('recover429 verifies the new egress', /verifyEgress\s*\(/.test(recover));
  check('recover429 probes without another rotate budget', /probeOnce\s*\(/.test(recover));
  check('recover429 honours stopRequested', /state\.stopRequested/.test(recover));
  check('recover429 logs cycle + cleared sessions', /cycle \$\{cycle\}/.test(recover) && /cleared \$\{cleared\}/.test(recover));
  check('recover429 resets IPv6 state', /state\.egress\.ip6\s*=\s*''/.test(recover) && /lastIpv6Probe\s*=\s*0/.test(recover));
}

check('no BOOT_SESSION_RESETS cap', !/BOOT_SESSION_RESETS/.test(src));
check('no BOOT_PROBE_MAX_ROTATE cap', !/BOOT_PROBE_MAX_ROTATE/.test(src));
check('no BOOT_PROBE_ROTATE_MIN gate', !/BOOT_PROBE_ROTATE_MIN/.test(src));
check('probe paths never call resetGatewaySession', !/await resetGatewaySession\s*\(/.test(src));
check('429 grace default is 0', /ROTATE_429_GRACE_SEC == null \? 0/.test(src));
check('periodic chat probe default is 300', /PROBE_CHAT_INTERVAL_SEC == null \? 300/.test(src));
check('429 threshold default is 1', /ROTATE_429_THRESHOLD == null \? 1/.test(src));
check('traffic 429 uses recover429', /recover429\('traffic'\)/.test(src));
check('boot uses shared probe', /probeChatWithRecovery\('boot'\)/.test(src));
check('rotate uses shared probe', /probeChatWithRecovery\('rotate'\)/.test(src));
check('periodic uses shared probe', /probeChatWithRecovery\('periodic'\)/.test(src));
check('probe 429 enters recover429', /return await recover429\(context\)/.test(src));
check('experiment fake 429 hook', /experiment: fake probe 429/.test(src) && /EXPERIMENT_FAKE_429_CYCLES/.test(src));
check('experiment fake 200 hook', /experiment: fake probe 200/.test(src) && /EXPERIMENT_FAKE_PROBE_OK/.test(src));
check('verifyEgress force-reprobes IPv6', /forceIpv6/.test(src) && /await probeIpv6\(\)/.test(src));

check('clearGatewaySessions exists', !!clear);
if (clear) {
  check('clearGatewaySessions does not restart the gateway', !/startGateway|\.stop\s*\(/.test(clear));
}
check('resetGatewaySession keeps clear+restart compatibility', !!reset
  && /clearGatewaySessions\s*\(/.test(reset)
  && /startGateway\s*\(/.test(reset));

if (failures) {
  console.error(`FAIL ${file}: ${failures} probe-policy invariant(s) missing`);
  process.exit(1);
}

if (!clear) {
  console.error(`FAIL ${file}: cannot exercise clearGatewaySessions`);
  process.exit(1);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-policy-'));
const sessionPath = path.join(dir, 'shim_sessions.json');
fs.writeFileSync(sessionPath, JSON.stringify({
  'fp:a': { ses: 'ses_one' },
  'fp:b': { ses: 'ses_two' },
}));

let clearFn;
try {
  clearFn = new Function(
    'fsp', 'path', 'LOG_DIR', 'log',
    `${clear}\nreturn clearGatewaySessions;`,
  )(fs.promises, path, dir, () => {});
} catch (e) {
  console.error(`FAIL ${file}: clearGatewaySessions does not evaluate: ${e.message}`);
  process.exit(1);
}

clearFn().then(async (n) => {
  const after = fs.readFileSync(sessionPath, 'utf8').trim();
  const archive = fs.readFileSync(path.join(dir, 'poison_archive.txt'), 'utf8');
  const windows = (archive.match(/^# window ended /gm) || []).length;
  const problems = [];
  if (n !== 2) problems.push(`dropped ${n}, expected 2`);
  if (after !== '{}') problems.push(`session file is ${after}, expected {}`);
  if (!archive.includes('ses_one') || !archive.includes('ses_two')) {
    problems.push('poison archive is missing the dropped ids');
  }
  if (windows !== 1) problems.push(`archive has ${windows} window(s) after one clear, expected 1`);

  // An empty table must still produce a window marker: the CI experiment has
  // no real chat traffic, and still expects one window per recovery cycle.
  await clearFn();
  const archive2 = fs.readFileSync(path.join(dir, 'poison_archive.txt'), 'utf8');
  const windows2 = (archive2.match(/^# window ended /gm) || []).length;
  if (windows2 !== 2) problems.push(`empty clear did not append a window (${windows2}, expected 2)`);

  if (problems.length) {
    console.error(`FAIL ${file}: ${problems.join('; ')}`);
    process.exit(1);
  }
  console.log(`PASS ${file}: 429 recovery is one unlimited loop; clear archives without restarting`);
}).catch((e) => {
  console.error(`FAIL ${file}: ${e.message}`);
  process.exit(1);
});
