'use strict';

// Unit smoke for the opencode2api block before it is concatenated into
// warp-wireproxy/index.js. It evaluates the block with stubbed core helpers so
// runtime ReferenceErrors and config drift are caught without a Linux gateway.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const blockSrc = fs.readFileSync(path.join(__dirname, '..', '_build', 'opencode2api.block.js'), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'o2a-block-'));
const logs = [];

class FakeChild {
  constructor(name, cmd, args, opts) {
    this.name = name;
    this.cmd = cmd;
    this.args = args;
    this.opts = opts;
    this.proc = { pid: 4242 };
    this.exited = false;
    this.started = false;
  }
  start() { this.started = true; }
  async stop() {}
  get pid() { return this.proc.pid; }
  get alive() { return !this.exited; }
}

const httpQueue = [];
const sandbox = {
  env: {},
  path,
  crypto,
  fsp: fs.promises,
  fs,
  LOG_DIR: tmp,
  ASSET_DIR: path.join(tmp, 'assets'),
  ZEN_PORT: 18081,
  PROBE_MODEL: 'deepseek-v4.1-flash-free',
  VERSION: 'test-version',
  TEMPLATE: 'warp-wireproxy',
  NODE_ID: 'warp-wireproxy-1',
  state: {},
  Child: FakeChild,
  sleep: async () => {},
  log: (...args) => logs.push(args.join(' ')),
  downloadToFile: async () => { throw new Error('download stub'); },
  runCommand: async () => 1,
  sha256File: async () => '0'.repeat(64),
  sha256FileCached: async () => '0'.repeat(64),
  httpPostJson: async () => ({ status: 200, body: '{"choices":[]}' }),
  httpGetJson: async () => {
    const next = httpQueue.shift();
    if (next) throw next;
    return { status: 200, json: { ready: true }, body: '{"ready":true}' };
  },
};

const names = Object.keys(sandbox);
const fn = new Function(...names, `${blockSrc}\nreturn {
  buildGatewayConfig, ensureLocalKey, prepareGatewayConfig, startGateway,
  waitGatewayReady, readEgressFromLog, normalizeGatewayVersion,
  OPCODE2API_CONFIG, OPCODE2API_KEY_FILE, OPCODE2API_BIN, getLocalKey: () => LOCAL_KEY,
};`);
const api = fn(...names.map((n) => sandbox[n]));

(async () => {
  const key = await api.ensureLocalKey();
  assert.match(key, /^[A-Za-z0-9._-]{16,256}$/, 'local key format');
  assert.strictEqual(fs.readFileSync(api.OPCODE2API_KEY_FILE, 'utf8').trim(), key);
  assert.strictEqual(await api.ensureLocalKey(), key, 'key is stable');

  const cfg = api.buildGatewayConfig(key);
  assert.strictEqual(cfg.anonymous, true);
  assert.strictEqual(cfg.upstream.anonymous, 'https://opencode.ai/zen');
  assert.deepStrictEqual(cfg.zen_keys, []);
  assert.deepStrictEqual(cfg.go_keys, []);
  assert.deepStrictEqual(cfg.server_keys, [key]);
  assert.strictEqual(cfg.warp.enabled, true);
  assert.strictEqual(cfg.warp.proxy_fallback, false);
  assert.strictEqual(cfg.warp.pool_size, 4);
  assert.strictEqual(cfg.warp.stack, 'ipv6');
  assert.deepStrictEqual(cfg.proxies, ['direct']);
  assert.strictEqual(cfg.models.free_only, true);
  assert.strictEqual(cfg.retry.max_attempts, 3);
  assert.strictEqual(cfg.performance.max_anonymous_exits, 8);
  assert.strictEqual(cfg.performance.free_tier_block_seconds, 60);
  assert.strictEqual(cfg.webui.enabled, false);
  assert.strictEqual(cfg.logging.file_path, path.join(tmp, 'opencode2api.log'));

  await api.prepareGatewayConfig();
  const onDisk = JSON.parse(fs.readFileSync(api.OPCODE2API_CONFIG, 'utf8'));
  assert.deepStrictEqual(onDisk.server_keys, [key]);

  await api.startGateway();
  assert.ok(sandbox.state.gateway instanceof FakeChild, 'gateway child created');
  assert.deepStrictEqual(sandbox.state.gateway.args, ['-config', api.OPCODE2API_CONFIG]);
  assert.strictEqual(sandbox.state.gateway.cmd, api.OPCODE2API_BIN);
  assert.strictEqual(sandbox.state.gateway.opts.logFile, path.join(tmp, 'opencode2api.stdout.log'));
  assert.match(sandbox.state.runId, /^[0-9a-f-]{36}$/);
  assert.strictEqual(sandbox.state.gatewayVersion, 'v1.5.2');

  const ready = await api.waitGatewayReady(1000);
  assert.deepStrictEqual(ready, { ready: true });

  const logLine = JSON.stringify({
    time: new Date().toISOString(),
    level: 'INFO',
    msg: 'OpenCode WARP/ipv6 egress exit-1 ready at 2606:4700:110:8a1e::1',
  });
  fs.writeFileSync(path.join(tmp, 'opencode2api.log'), logLine + '\n');
  const eg = await api.readEgressFromLog();
  assert.strictEqual(eg.ip6, '2606:4700:110:8a1e::1');
  assert.strictEqual(eg.ip, '');
  assert.strictEqual(eg.stack, 'ipv6');

  assert.strictEqual(api.normalizeGatewayVersion('1.5.2'), 'v1.5.2');
  assert.strictEqual(api.normalizeGatewayVersion('v1.5.2'), 'v1.5.2');

  console.log('PASS opencode2api block: config, key, spawn args, readiness, egress parse');
})().catch((e) => {
  console.error(`FAIL opencode2api block: ${e.stack || e.message}`);
  process.exit(1);
});
