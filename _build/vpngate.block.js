// ---- vpngate bootstrap -------------------------------------------------

const PYTHON_BIN = env.PYTHON_BIN || 'python3';
const VPNGATE_CSV_URL = env.VPNGATE_CSV_URL || 'https://www.vpngate.net/api/iphone/';
// Keep the published selector's budget. Shrinking it on panel hosts (4 workers
// instead of 20) meant phase two almost never reached a 200 node, so every
// reselect fell through to the "keep the first alive nodes" path and wrote
// known-429 nodes into the pool -- the node then booted straight into 429/502.
// Concurrency here costs processes, not the panel's own limits; override with
// VPNGATE_* if a host really cannot take it.
const VPNGATE_MAX_CANDIDATES = Math.max(1, Number(env.VPNGATE_MAX_CANDIDATES || 35));
const VPNGATE_CONCURRENCY = Math.max(1, Number(env.VPNGATE_CONCURRENCY || 20));
const VPNGATE_PHASE1_CONCURRENCY = Math.max(1, Number(env.VPNGATE_PHASE1_CONCURRENCY || 50));
const VPNGATE_KEEP_NODES = Math.max(1, Number(env.VPNGATE_KEEP_NODES || 3));
// Full pool refresh: re-download the CSV and re-probe every candidate, instead
// of only walking the previously verified list. 0 disables it.
const VPNGATE_REFRESH_SEC = Math.max(0, Number(env.VPNGATE_REFRESH_SEC == null ? 3600 : env.VPNGATE_REFRESH_SEC));
// Skip a refresh while the current node is this fresh and healthy, so a busy
// pool does not get torn down for nothing.
const VPNGATE_REFRESH_MIN_AGE_SEC = Math.max(0, Number(env.VPNGATE_REFRESH_MIN_AGE_SEC || 1800));
// Pool size below which a refresh is forced regardless of age.
const VPNGATE_REFRESH_MIN_POOL = Math.max(1, Number(env.VPNGATE_REFRESH_MIN_POOL || 1));

let vpngatePreflightDone = false;
let vpngateIdx = 0;
let vpngateBurned = new Set();

function vpngateKey(node) {
  return `${node.server}:${node.server_port}`;
}

function loadVpngateIdx() {
  for (const p of [path.join(LOG_DIR, 'vpngate.idx'), '/tmp/vpngate_current_idx.txt']) {
    try {
      const n = Number(fs.readFileSync(p, 'utf8').trim());
      if (Number.isInteger(n) && n >= 0) return n;
    } catch {}
  }
  return 0;
}

function saveVpngateIdx() {
  try { fs.writeFileSync(path.join(LOG_DIR, 'vpngate.idx'), String(vpngateIdx)); } catch {}
}

async function preflightVpngate() {
  if (vpngatePreflightDone) return;
  const py = await runCommand(PYTHON_BIN, ['--version'], {
    logFile: path.join(LOG_DIR, 'preflight.log'),
    timeoutMs: 10000,
  });
  if (py !== 0) throw new Error(`${PYTHON_BIN} is required for vpngate mode`);
  const curl = await runCommand('curl', ['--version'], {
    logFile: path.join(LOG_DIR, 'preflight.log'),
    timeoutMs: 10000,
  });
  if (curl !== 0) throw new Error('curl is required for vpngate mode');
  vpngatePreflightDone = true;
}

async function ensureTemplateAssets() {
  await ensureAsset('vpngate_to_singbox.py', `${ASSETS_BASE_URL}/vpngate_to_singbox.py`, false, SCRIPT_DIR);
  await ensureAsset('probe_and_select_vpngate.py', `${ASSETS_BASE_URL}/probe_and_select_vpngate.py`, false, SCRIPT_DIR);
}

async function applyVpngateDns(outPath) {
  try {
    const cfg = JSON.parse(await fsp.readFile(outPath, 'utf8'));
    const detour = (cfg.endpoints && cfg.endpoints[0] && cfg.endpoints[0].tag) || (cfg.route && cfg.route.final) || 'vpngate-active';
    cfg.dns = {
      servers: [{ type: 'https', tag: 'dns-remote', server: String(env.VPNGATE_DNS || '1.1.1.1'), detour }],
      final: 'dns-remote',
      strategy: 'prefer_ipv4',
    };
    await fsp.writeFile(outPath, JSON.stringify(cfg, null, 2));
  } catch (e) {
    log('vpngate dns inject failed:', e.message);
  }
}

// The selector hardcodes /tmp/verified_nodes.json. /tmp is wiped on container
// restart, which silently left the node with no pool to rotate through; move it
// next to the rest of the node state.
const VPNGATE_VERIFIED_PATH = path.join(LOG_DIR, 'verified_nodes.json');

async function runVpngateSelect() {
  await preflightVpngate();
  // Verify/fetch the selector every run. ensureTemplateAssets() existed but was
  // never called, so a host kept whatever copy it installed on day one -- a
  // fixed selector could never reach it.
  await ensureTemplateAssets();
  const csvPath = path.join(LOG_DIR, 'vpngate.csv');
  log('fetching VPNGate CSV');
  const csv = await fetchBuffer(VPNGATE_CSV_URL, 60000);
  await fsp.writeFile(csvPath, csv);
  log(`VPNGate CSV ${csv.length} bytes`);

  const outPath = path.join(LOG_DIR, 'sb.json');
  const args = [
    path.join(SCRIPT_DIR, 'probe_and_select_vpngate.py'),
    '--csv', csvPath,
    '--output', outPath,
    '--zen-bin', ZEN_DIRECT_PATH,
    '--singbox-bin', SINGBOX_PATH,
    '--concurrency', String(VPNGATE_CONCURRENCY),
    '--phase1-concurrency', String(VPNGATE_PHASE1_CONCURRENCY),
    '--max-candidates', String(VPNGATE_MAX_CANDIDATES),
    '--keep-nodes', String(VPNGATE_KEEP_NODES),
    '--mixed-port', String(EGRESS_PORT),
  ];
  log('selecting VPNGate nodes');
  const code = await runCommand(PYTHON_BIN, args, {
    cwd: SCRIPT_DIR,
    env: { ...process.env, PYTHONPATH: SCRIPT_DIR, PYTHONUNBUFFERED: '1' },
    logFile: path.join(LOG_DIR, 'vpngate-select.log'),
    timeoutMs: 15 * 60 * 1000,
  });
  if (code !== 0) {
    // The selector now refuses to emit a config when nothing passed the live
    // 200 probe (it used to write the same nodes it had just rejected, which
    // is where the boot-time 429 loop came from). Treat it as a retryable
    // condition with a clear message instead of a bare exit code.
    throw new Error(
      `vpngate select found no live node (exit ${code}); see ${path.join(LOG_DIR, 'vpngate-select.log')}`,
    );
  }
  if (!fs.existsSync(outPath)) throw new Error('vpngate select produced no sb.json');
  await applyVpngateDns(outPath);
  // The selector writes next to its --output (our LOG_DIR) and mirrors to /tmp.
  // Copy only if it landed in /tmp instead; never fail the boot over this.
  try {
    if (!fs.existsSync(VPNGATE_VERIFIED_PATH)) {
      await fsp.copyFile('/tmp/verified_nodes.json', VPNGATE_VERIFIED_PATH);
    }
  } catch (e) {
    log('verified nodes shadow copy skipped:', e.message);
  }
  if (!vpngatePoolSize()) log('warning: no verified nodes file; rotation will re-select on demand');
  vpngateBurned.clear();
  vpngateIdx = 0;
  saveVpngateIdx();
  log(`VPNGate nodes selected, idx=${vpngateIdx}`);
}

// Boot must not be decided by a single node. The selector's own probe uses the
// gateway, but a node can die between selection and startup; walking the
// verified pool costs seconds and avoids falling back to the host's real IP.
const VPNGATE_BOOT_TRIES = Math.max(1, Number(env.VPNGATE_BOOT_TRIES || 0) || VPNGATE_KEEP_NODES);

// A full select can legitimately fail: every candidate may be out of free
// quota at that moment. Retry with a wider pool rather than booting on a node
// the selector already rejected.
async function runVpngateSelectWithRetry(tries) {
  const n = Math.max(1, tries || 2);
  let lastErr = null;
  for (let i = 1; i <= n; i++) {
    try {
      await runVpngateSelect();
      return;
    } catch (e) {
      lastErr = e;
      log(`VPNGate select attempt ${i}/${n} failed: ${e.message}`);
      if (i < n) await sleep(10000);
    }
  }
  throw lastErr || new Error('vpngate select failed');
}

async function bootstrapEgress() {
  await runVpngateSelectWithRetry(2);
  await sleep(5000);
  let last = '';
  for (let attempt = 1; attempt <= VPNGATE_BOOT_TRIES; attempt++) {
    await startSingbox();
    if (!(await waitTcp(EGRESS_PORT, 30000))) {
      last = 'sing-box did not listen';
      log(`VPNGate boot try ${attempt}/${VPNGATE_BOOT_TRIES}: ${last}`);
      continue;
    }
    if (await verifyEgress(45000)) {
      if (attempt > 1) log(`VPNGate boot ok on try ${attempt} egress=${state.egress.ip || ''}`);
      return;
    }
    last = 'egress check failed';
    const moved = await rotateVpngate('egress');
    log(`VPNGate boot try ${attempt}/${VPNGATE_BOOT_TRIES}: ${last}, rotated=${moved}`);
    if (!moved) {
      // Pool exhausted: re-select rather than trying the same dead node again.
      log('VPNGate pool exhausted during boot, re-selecting');
      await runVpngateSelectWithRetry(2);
      await sleep(3000);
    }
  }
  throw new Error(`egress check failed after ${VPNGATE_BOOT_TRIES} tries (${last})`);
}


async function rotateVpngate(reason) {
  const verifiedPath = VPNGATE_VERIFIED_PATH;
  if (!fs.existsSync(verifiedPath)) return false;
  let nodes;
  try {
    nodes = JSON.parse(await fsp.readFile(verifiedPath, 'utf8'));
  } catch {
    return false;
  }
  if (!Array.isArray(nodes) || nodes.length === 0) return false;

  // Session retries are owned by the boot probe and the rotate path in core:
  // they reset the session first and only call us when that is exhausted. Doing
  // it here too meant two resets per 429 and a counter that never lined up.

  if (reason === '429' || reason === 'egress') {
    const cur = nodes[vpngateIdx % nodes.length];
    if (cur) vpngateBurned.add(vpngateKey(cur));
  }

  let next = -1;
  for (let step = 1; step <= nodes.length; step++) {
    const idx = (vpngateIdx + step) % nodes.length;
    if (!vpngateBurned.has(vpngateKey(nodes[idx]))) {
      next = idx;
      break;
    }
  }
  if (next < 0) {
    log(`VPNGate all ${nodes.length} verified nodes burned, re-selecting`);
    vpngateBurned.clear();
    return false;
  }

  vpngateIdx = next;
  saveVpngateIdx();
  const node = nodes[vpngateIdx];
  const endpoint = { ...node.endpoint, tag: 'vpngate-active' };

  // Patch the live config instead of writing a fresh one. Rebuilding it dropped
  // every inbound another block had injected (relay-vless, relay-tuic, cf-ws),
  // so each rotation silently took the relay and the tunnel down.
  const cfgPath = path.join(LOG_DIR, 'sb.json');
  let cfg = null;
  try {
    cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'));
  } catch {
    cfg = null;
  }
  if (!cfg || typeof cfg !== 'object') {
    cfg = {
      log: { level: 'info' },
      outbounds: [{ type: 'direct', tag: 'direct' }],
      inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: EGRESS_PORT }],
    };
  }
  // Replace only the egress endpoint and the route that points at it.
  const keptEndpoints = (cfg.endpoints || []).filter((e) => e.tag !== 'vpngate-active');
  cfg.endpoints = [endpoint, ...keptEndpoints];
  cfg.dns = {
    servers: [{ type: 'https', tag: 'dns-remote', server: String(env.VPNGATE_DNS || '1.1.1.1'), detour: 'vpngate-active' }],
    final: 'dns-remote',
    strategy: 'prefer_ipv4',
  };
  if (!cfg.outbounds) cfg.outbounds = [{ type: 'direct', tag: 'direct' }];
  if (!cfg.inbounds) {
    cfg.inbounds = [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: EGRESS_PORT }];
  }
  // Keep any route rules other blocks added; only move the final outbound.
  cfg.route = { ...(cfg.route || {}), final: 'vpngate-active' };
  // Leave every other block's rules alone. (An earlier version filtered out the
  // cf-ws rule here, which deleted exactly the routing that made the tunnel
  // work, and used String#includes on a value that may be an array.)
  const injectedInbounds = (cfg.inbounds || [])
    .map((i) => i.tag)
    .filter((t) => t && t !== 'mixed-in');
  await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
  if (injectedInbounds.length) log(`VPNGate rotate preserved inbounds: ${injectedInbounds.join(',')}`);
  if (state.singbox) {
    await state.singbox.stop();
    state.singbox = null;
  }
  await sleep(2000);
  await startSingbox();
  // A listening port only proves sing-box came up, not that the exit can reach
  // the internet. Free VPNGate nodes die between selection and use all the
  // time, so a rotate that only checked the socket reported ok=true for a node
  // that could not carry a single request.
  if (!(await waitTcp(EGRESS_PORT, 30000))) {
    log(`VPNGate switched to #${vpngateIdx} ${vpngateKey(node)} reason=${reason || 'manual'} ok=false (port never opened)`);
    return false;
  }
  const live = await verifyEgress(20000).catch(() => false);
  if (!live) {
    log(`VPNGate node #${vpngateIdx} ${vpngateKey(node)} port open but egress dead`);
    // vpngateBurned holds node keys, not indices.
    vpngateBurned.add(vpngateKey(node));
    log(`VPNGate switched to #${vpngateIdx} ${vpngateKey(node)} reason=${reason || 'manual'} ok=false (no egress)`);
    return false;
  }
  log(`VPNGate switched to #${vpngateIdx} ${vpngateKey(node)} reason=${reason || 'manual'} ok=true egress=live`);
  return true;
}

// Scheduled full refresh: fetch a new CSV and re-test every candidate, rather
// than rotating inside an ageing pool. Failure never takes a working node down:
// the current sb.json is only replaced when the new run verified at least
// VPNGATE_REFRESH_MIN_POOL nodes.
let vpngateRefreshing = false;
let vpngateLastRefresh = 0;
let vpngateRefreshTimer = null;

function vpngatePoolSize() {
  try {
    const arr = JSON.parse(fs.readFileSync(VPNGATE_VERIFIED_PATH, 'utf8'));
    return Array.isArray(arr) ? arr.length : 0;
  } catch {
    return 0;
  }
}

async function refreshVpngatePool(reason) {
  if (vpngateRefreshing) return false;
  vpngateRefreshing = true;
  vpngateLastRefresh = Date.now();
  const started = Date.now();
  try {
    log(`VPNGate pool refresh start (reason=${reason || 'schedule'}) pool=${vpngatePoolSize()}`);
    const savedIdx = vpngateIdx;
    const savedBurned = new Set(vpngateBurned);
    // Keep the live config so a failed refresh cannot leave the node without an
    // egress.
    const cfgPath = path.join(LOG_DIR, 'sb.json');
    let backup = null;
    try { backup = await fsp.readFile(cfgPath, 'utf8'); } catch {}

    await runVpngateSelect();
    const pool = vpngatePoolSize();
    if (pool < VPNGATE_REFRESH_MIN_POOL) {
      log(`VPNGate refresh produced only ${pool} verified node(s), keeping the current pool`);
      if (backup != null) {
        try { await fsp.writeFile(cfgPath, backup); } catch {}
      }
      vpngateIdx = savedIdx;
      vpngateBurned = savedBurned;
      saveVpngateIdx();
      return false;
    }

    if (!(await verifyEgress(60000))) {
      log('VPNGate refresh: new pool failed the egress check, restoring the previous config');
      if (backup != null) {
        try { await fsp.writeFile(cfgPath, backup); } catch {}
        await applyVpngateDns(cfgPath);
      }
      vpngateIdx = savedIdx;
      vpngateBurned = savedBurned;
      saveVpngateIdx();
      if (state.singbox) {
        await state.singbox.stop();
        state.singbox = null;
      }
      await sleep(1000);
      await startSingbox();
      await waitTcp(EGRESS_PORT, 30000);
      return false;
    }

    state.lastRotateAt = Date.now();
    log(`VPNGate pool refreshed in ${Math.round((Date.now() - started) / 1000)}s pool=${pool} egress=${state.egress.ip || ''}`);
    await linksPut('vpngate', [
      `egress=${state.egress.ip || ''}`,
      `pool=${pool}`,
      `refreshed=${new Date().toISOString()}`,
      `nodes=${JSON.stringify((JSON.parse(await fsp.readFile(VPNGATE_VERIFIED_PATH, 'utf8')) || [])
        .map((n) => `${n.server}:${n.server_port}`))}`,
    ], 'vpngate verified pool').catch(() => {});
    return true;
  } catch (e) {
    log('VPNGate pool refresh failed:', e.message);
    return false;
  } finally {
    vpngateRefreshing = false;
  }
}

function startVpngateRefreshTimer() {
  if (VPNGATE_REFRESH_SEC <= 0 || vpngateRefreshTimer) return;
  vpngateLastRefresh = Date.now();
  vpngateRefreshTimer = setInterval(async () => {
    if (state.phase !== 'running') return;
    if (state.rotateInFlight || bootstrapInFlight) return;
    if (Date.now() - vpngateLastRefresh < VPNGATE_REFRESH_SEC * 1000) return;
    const age = state.lastRotateAt ? (Date.now() - state.lastRotateAt) / 1000 : Infinity;
    if (age < VPNGATE_REFRESH_MIN_AGE_SEC) {
      log(`VPNGate refresh deferred: current node only ${Math.round(age)}s old`);
      vpngateLastRefresh = Date.now();
      return;
    }
    await refreshVpngatePool('schedule');
  }, 60000);
  if (vpngateRefreshTimer.unref) vpngateRefreshTimer.unref();
  log(`VPNGate pool refresh every ${VPNGATE_REFRESH_SEC}s (min age ${VPNGATE_REFRESH_MIN_AGE_SEC}s)`);
}


async function rotateEgress(reason) {
  const ok = await rotateVpngate(reason);
  if (ok) return;
  log(`VPNGate pool exhausted (reason=${reason || 'manual'}), re-selecting fresh nodes`);
  vpngateBurned.clear();
  vpngateIdx = 0;
  await runVpngateSelect();
  await startSingbox();
  if (!(await waitTcp(EGRESS_PORT, 30000))) throw new Error('sing-box did not listen after reselect');
}

// ---- scheduled pool refresh wiring --------------------------------------

// Start the timer only after the first successful bootstrap, so a slow host is
// not asked to re-probe while it is still bringing the first pool up.
const _vpngateStartAll = startAll;
startAll = async function () {
  const r = await _vpngateStartAll();
  startVpngateRefreshTimer();
  return r;
};

const _vpngateHandleControl = handleControl;
handleControl = async function (req, res, u) {
  const p = u.pathname.slice('/_zen/node/v1'.length) || '/';
  if (p === '/vpngate' || p.startsWith('/vpngate/')) {
    if (!authOk(req)) return json(res, 401, { error: 'unauthorized' });
    if (req.method === 'POST' && p === '/vpngate/refresh') {
      // A manual trigger must not answer 202 when the refresh it asks for will
      // be dropped by the guard inside refreshVpngatePool().
      if (vpngateRefreshing || state.rotateInFlight || bootstrapInFlight || state.updating) {
        return json(res, 409, { error: 'busy' });
      }
      json(res, 202, { refreshing: true, pool: vpngatePoolSize(), intervalSec: VPNGATE_REFRESH_SEC });
      refreshVpngatePool('manual').catch((e) => log('manual refresh failed:', e.message));
      return;
    }
    return json(res, 200, {
      pool: vpngatePoolSize(),
      index: vpngateIdx,
      burned: [...vpngateBurned].length,
      refreshing: vpngateRefreshing,
      intervalSec: VPNGATE_REFRESH_SEC,
      minAgeSec: VPNGATE_REFRESH_MIN_AGE_SEC,
      lastRefresh: vpngateLastRefresh ? new Date(vpngateLastRefresh).toISOString() : '',
      verifiedFile: VPNGATE_VERIFIED_PATH,
      egress: state.egress.ip || '',
    });
  }
  return _vpngateHandleControl(req, res, u);
};

const _vpngateStatus = status;
status = async function () {
  const s = await _vpngateStatus();
  s.vpngate = {
    pool: vpngatePoolSize(),
    index: vpngateIdx,
    burned: [...vpngateBurned].length,
    refreshing: vpngateRefreshing,
    intervalSec: VPNGATE_REFRESH_SEC,
    lastRefresh: vpngateLastRefresh ? new Date(vpngateLastRefresh).toISOString() : '',
  };
  return s;
};

// ---- opencode2api gateway ----------------------------------------------
// The data plane is opencode2api v1.5.2 instead of zen-direct. It stays
// anonymous (no Zen/Go keys) and sends free traffic through the existing
// VPNGate sing-box mixed inbound; WARP is disabled. The VPNGate selector,
// rotateEgress and verifyEgress above are unchanged and still own the egress.

const OPENCODE2API_VERSION = '1.5.2';
const OPENCODE2API_TAR_URL = env.OPENCODE2API_TAR_URL
  || `https://github.com/jasonxu114514/opencode2api/releases/download/v${OPENCODE2API_VERSION}/opencode2api_v${OPENCODE2API_VERSION}_linux_amd64.tar.gz`;
const OPENCODE2API_TAR_SHA = 'f3d7bd6cc1a620814b1c466ff78fb4ed173cb4b9cddac5216e1cfbc5b96c1744';
const OPENCODE2API_RAW_URL = String(env.OPENCODE2API_RAW_URL || '');
const OPENCODE2API_SHA256 = String(env.OPENCODE2API_SHA256 || '148eaa44eee809e14c9e52c5aefbea586b0be2edbe44ab99b290f6bab889d09e').toLowerCase();
const OPENCODE2API_SIZE = 13918392;
const OPENCODE2API_PATH = path.join(ASSET_DIR, 'opencode2api');
const OPENCODE2API_CONFIG = path.join(LOG_DIR, 'opencode2api.json');
const OPENCODE2API_LOCAL_KEY = crypto.randomBytes(24).toString('base64url');
// zen-direct (and the VPNGate selector that verifies each exit) uses the v1
// /zen origin with the public anonymous credential. Point the keyless lane at
// the same origin so opencode2api rides the lane the selector actually proved
// works through each VPNGate node; /inference is the default but is often
// IP-blocked on shared VPN exits. Override with OPENCODE2API_ANON_UPSTREAM.
const OPENCODE2API_ANON_UPSTREAM = String(env.OPENCODE2API_ANON_UPSTREAM || 'https://opencode.ai/zen');
DATA_PLANE_AUTH = `Bearer ${OPENCODE2API_LOCAL_KEY}`;

async function ensureOpencode2api() {
  fs.mkdirSync(ASSET_DIR, { recursive: true });
  const verified = async (p) => {
    try {
      const st = fs.statSync(p);
      if (st.size !== OPENCODE2API_SIZE) return false;
      return (await sha256File(p)) === OPENCODE2API_SHA256;
    } catch {
      return false;
    }
  };
  if (await verified(OPENCODE2API_PATH)) {
    try { fs.chmodSync(OPENCODE2API_PATH, 0o755); } catch {}
    return OPENCODE2API_PATH;
  }
  const dlLog = path.join(LOG_DIR, 'opencode2api-download.log');
  if (OPENCODE2API_RAW_URL) {
    log(`downloading opencode2api ${OPENCODE2API_VERSION} raw (${OPENCODE2API_RAW_URL})`);
    await downloadToFile(OPENCODE2API_RAW_URL, OPENCODE2API_PATH, OPENCODE2API_SHA256, true);
  } else {
    const tarPath = path.join(ASSET_DIR, `opencode2api_v${OPENCODE2API_VERSION}.tar.gz`);
    log(`downloading opencode2api ${OPENCODE2API_VERSION} tarball`);
    await downloadToFile(OPENCODE2API_TAR_URL, tarPath, null, false);
    const got = await sha256File(tarPath);
    if (got !== OPENCODE2API_TAR_SHA) {
      throw new Error(`opencode2api tarball sha256 mismatch: got ${got} want ${OPENCODE2API_TAR_SHA}`);
    }
    const extract = path.join(ASSET_DIR, 'opencode2api-extract');
    await fsp.rm(extract, { recursive: true, force: true });
    await fsp.mkdir(extract, { recursive: true });
    const code = await runCommand('tar', ['-xzf', tarPath, '-C', extract], {
      logFile: dlLog,
      timeoutMs: 120000,
    });
    if (code !== 0) throw new Error(`opencode2api tarball extract failed (exit ${code})`);
    const rel = path.join(extract, `opencode2api_v${OPENCODE2API_VERSION}_linux_amd64`, 'opencode2api');
    if (!fs.existsSync(rel)) throw new Error('opencode2api binary missing from tarball');
    await fsp.copyFile(rel, OPENCODE2API_PATH);
    try { fs.chmodSync(OPENCODE2API_PATH, 0o755); } catch {}
  }
  if (!(await verified(OPENCODE2API_PATH))) {
    throw new Error('opencode2api binary failed sha256/size verification');
  }
  log(`opencode2api ${OPENCODE2API_VERSION} ready ${OPENCODE2API_SIZE}B sha=${OPENCODE2API_SHA256.slice(0, 12)}`);
  return OPENCODE2API_PATH;
}

function writeOpencode2apiConfig(useProxy) {
  const webPort = distinctPort(Number(env.OPENCODE2API_WEB_PORT || 0) || (ZEN_PORT + 1), [PORT, ZEN_PORT, EGRESS_PORT]);
  const cfg = {
    listen: `127.0.0.1:${ZEN_PORT}`,
    server_keys: [OPENCODE2API_LOCAL_KEY],
    zen_keys: [],
    go_keys: [],
    anonymous: true,
    keys_direct: false,
    warp: { enabled: false, proxy_fallback: false, pool_size: 2, stack: 'ipv6', source_ipv6: '' },
    proxies: useProxy ? [`http://127.0.0.1:${EGRESS_PORT}`] : ['direct'],
    proxyfile: '',
    upstream: {
      zen: 'https://opencode.ai/zen',
      go: 'https://opencode.ai/zen/go',
      anonymous: OPENCODE2API_ANON_UPSTREAM,
      prompt_environment: {},
    },
    retry: {
      max_attempts: 3,
      timeout_seconds: 300,
      stream_resume_enabled: false,
      stream_resume_max_attempts: 1,
      stream_resume_timeout: 60,
    },
    models: {
      refresh_seconds: 300,
      protocols: {},
      aliases: {},
      strip_free_suffix: false,
      free_only: true,
      active_probes: false,
    },
    performance: {
      max_idle_conns: 2048,
      max_idle_conns_per_host: 256,
      max_conns_per_host: 0,
      idle_conn_timeout_seconds: 120,
      connect_timeout_seconds: 5,
      failure_cooldown_seconds: 15,
      attempt_timeout_seconds: 0,
      first_event_timeout_seconds: 0,
      max_anonymous_exits: 8,
      free_tier_block_seconds: 60,
    },
    logging: {
      level: 'info',
      ring_size: 2000,
      file_path: path.join(LOG_DIR, 'opencode2api.log'),
      dump_request_bodies: false,
    },
    webui: {
      enabled: false,
      listen: `127.0.0.1:${webPort}`,
      username: 'admin',
      password: '',
      session_ttl_minutes: 60,
    },
    prefer: 'zen',
    reasoning: { effort: 'high', effort_by_model: {} },
    rotation: {
      sota: { alias: 'sota', order: ['deepseek-v4.1-flash', 'glm-5.3', 'grok-4.6', 'kimi-k3', 'qwen3.8-max'] },
      sweet: { alias: 'sweet', order: [] },
      first_output_seconds: 30,
    },
  };
  fs.writeFileSync(OPENCODE2API_CONFIG, JSON.stringify(cfg, null, 2));
  return cfg;
}

// The bootstrap still fetches zen-direct (the VPNGate selector uses it as its
// per-candidate probe gateway) and sing-box; add the opencode2api binary.
const _o2aPrepareAssets = prepareAssets;
prepareAssets = async function (refresh = false) {
  const r = await _o2aPrepareAssets(refresh);
  await ensureOpencode2api();
  return r;
};

function startGateway(useProxy) {
  writeOpencode2apiConfig(!!useProxy);
  try { fs.chmodSync(OPENCODE2API_PATH, 0o755); } catch {}
  const gatewayRunId = crypto.randomUUID();
  state.gatewayRunId = gatewayRunId;
  const gatewayEnv = { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']) {
    delete gatewayEnv[k];
  }
  state.gateway = new Child('opencode2api', OPENCODE2API_PATH, ['-config', OPENCODE2API_CONFIG], {
    logFile: path.join(LOG_DIR, 'opencode2api.stdio.log'),
    cwd: LOG_DIR,
    env: gatewayEnv,
  });
  state.gateway.start();
  state.startedAtGateway = Date.now();
  log(`opencode2api gateway start listen=127.0.0.1:${ZEN_PORT} proxy=${useProxy ? `http://127.0.0.1:${EGRESS_PORT}` : 'direct'} warp=off`);
}

// opencode2api has /healthz, not /health; normalize it into the shape the core
// bootstrap expects (run_id/egress_ip/stats) and record its version.
async function waitGatewayHealth(timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const r = await httpGetJson(ZEN_PORT, '/healthz', 3000);
      last = r;
      if (r.status === 200 && r.json) {
        state.gatewayVersion = String(r.json.version || state.gatewayVersion || '');
        return {
          run_id: state.gatewayRunId || state.runId || '',
          egress_ip: state.egress.ip || '',
          version: state.gatewayVersion,
          ready: r.json.ready !== false,
          raw: r.json,
          stats: { up429: 0 },
        };
      }
    } catch {}
    await sleep(1000);
  }
  if (last) log(`opencode2api /healthz not ready: http=${last.status} body=${String(last.body || '').slice(0, 160)}`);
  return null;
}

// /health is synthesized: VPNGate owns the exit, so egress_ip comes from
// verifyEgress(), and opencode2api supplies the gateway version and readiness.
async function handleHealth(req, res) {
  let gateway = null;
  try {
    const r = await httpGetJson(ZEN_PORT, '/healthz', 3000);
    if (r.status === 200 && r.json) gateway = r.json;
  } catch {}
  if (gateway && gateway.version) state.gatewayVersion = String(gateway.version);
  const running = state.phase === 'running';
  const keys = (gateway && gateway.keys) || {};
  json(res, running ? 200 : 503, {
    ok: running,
    status: state.phase,
    ready: running && !!(gateway && gateway.ready !== false),
    run_id: state.runId || state.gatewayRunId || '',
    egress_ip: state.egress.ip || null,
    egress_ip6: state.egress.ip6 || null,
    gateway: {
      name: 'opencode2api',
      version: state.gatewayVersion || '',
      ready: !!(gateway && gateway.ready),
      warp: false,
      anonymous: !!keys.anonymous,
      zen_keys: Number(keys.zen || 0),
      go_keys: Number(keys.go || 0),
      models: (gateway && gateway.models) || null,
    },
    probe: state.lastProbe || null,
    templateType: TEMPLATE,
    version: VERSION,
    uptime_sec: Math.round((Date.now() - state.startedAt) / 1000),
    stats: { up429: Number(state.up429 || 0) },
  });
}

const _o2aStatus = status;
status = async function () {
  const s = await _o2aStatus();
  let gateway = null;
  try {
    const r = await httpGetJson(ZEN_PORT, '/healthz', 3000);
    if (r.status === 200 && r.json) gateway = r.json;
  } catch {}
  s.opencode2api = gateway
    ? {
      version: gateway.version || '',
      ready: !!gateway.ready,
      anonymous: !!(gateway.keys && gateway.keys.anonymous),
      warp: gateway.warp || null,
      models: gateway.models || null,
      proxies: gateway.proxies || null,
    }
    : null;
  s.egress_ip = state.egress.ip || null;
  s.egress_ip6 = state.egress.ip6 || null;
  return s;
};
