'use strict';

// A 429 from opencode.ai is a per-session free-quota answer. The node used to
// respond by rotating the VPN exit (30-60s, often onto an equally exhausted
// node). It must now clear the stored session first. This asserts the helper
// exists, empties the file, archives what it dropped, and restarts the gateway
// exactly once.

const fs = require('fs');
const path = require('path');
const os = require('os');

const file = process.argv[2];
if (!file) {
  console.error('usage: check-session-reset.js <template/index.js>');
  process.exit(2);
}
const src = fs.readFileSync(path.resolve(file), 'utf8');

// The session store only exists in core.js (the sing-box templates). The
// wireproxy line never had one, so "no reset helper" is not a regression there
// -- skipping is correct, failing is not.
if (!/resetGatewaySession/.test(src) && !/BOOT_SESSION_RESETS/.test(src)) {
  console.log(`n/a ${file}: no gateway session store in this template`);
  process.exit(0);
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

if (!/BOOT_SESSION_RESETS/.test(src)) {
  console.error('FAIL: BOOT_SESSION_RESETS is gone');
  process.exit(1);
}
if (!/resetting gateway session/.test(src)) {
  console.error('FAIL: the boot probe no longer resets the session on 429');
  process.exit(1);
}
const helper = grab('resetGatewaySession');
if (!helper) {
  console.error('FAIL: resetGatewaySession is missing');
  process.exit(1);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sess-'));
const sessionPath = path.join(dir, 'shim_sessions.json');
fs.writeFileSync(sessionPath, JSON.stringify({
  'fp:a': { ses: 'ses_one' },
  'fp:b': { ses: 'ses_two' },
}));

let restarts = 0;
const state = { gateway: { exited: false, stop: async () => {} } };
const noop = () => {};
const sleep = () => Promise.resolve();
const startGateway = () => { restarts++; };

let reset;
try {
  reset = new Function(
    'fsp', 'fs', 'path', 'LOG_DIR', 'state', 'log', 'sleep', 'startGateway', 'EGRESS_MODE',
    `${helper}\nreturn resetGatewaySession;`,
  )(fs.promises, fs, path, dir, state, noop, sleep, startGateway, 'auto');
} catch (e) {
  console.error(`FAIL: helper does not evaluate: ${e.message}`);
  process.exit(1);
}

reset().then((n) => {
  const after = fs.readFileSync(sessionPath, 'utf8').trim();
  const archive = fs.readFileSync(path.join(dir, 'poison_archive.txt'), 'utf8');
  const problems = [];
  if (n !== 2) problems.push(`dropped ${n}, expected 2`);
  if (after !== '{}') problems.push(`session file is ${after}, expected {}`);
  if (restarts !== 1) problems.push(`gateway restarted ${restarts}x, expected 1`);
  if (!archive.includes('ses_one') || !archive.includes('ses_two')) {
    problems.push('poison archive is missing the dropped ids');
  }
  if (problems.length) {
    console.error(`FAIL ${file}: ${problems.join('; ')}`);
    process.exit(1);
  }
  console.log(`PASS ${file}: session reset drops 2, archives, restarts once`);
}).catch((e) => {
  console.error(`FAIL: ${e.message}`);
  process.exit(1);
});
