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


// ---- 429 is a session quota, not a dead exit ---------------------------
//
// opencode.ai hands the free quota out per session, not per IP. Rotating the
// VPN node on a 429 therefore burned 36 seconds re-downloading the CSV and
// re-probing, only to come back with the same answer. Drop the stored session
// so the gateway registers a fresh one and retry first; move the node only if
// that keeps failing.
const VPNGATE_429_SESSION_RETRY = Math.max(0, Number(env.VPNGATE_429_SESSION_RETRY == null ? 2 : env.VPNGATE_429_SESSION_RETRY));

let vpngate429Streak = 0;

function sessionFilePath() {
  return path.join(LOG_DIR, 'shim_sessions.json');
}

async function dropGatewaySessions(reason) {
  const p = sessionFilePath();
  let removed = 0;
  try {
    const raw = await fsp.readFile(p, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') {
      removed = Object.keys(data).length;
      // Keep a rolling record so a poisoned session is not silently reused
      // after a restart; the archive is append-only and cheap.
      try {
        const ids = Object.values(data)
          .map((v) => (v && v.ses) || '')
          .filter(Boolean);
        if (ids.length) {
          await fsp.appendFile(
            path.join(LOG_DIR, 'poison_archive.txt'),
            `# window ended ${new Date().toISOString()} (${ids.length} ids) [${reason}]\n${ids.join('\n')}\n`,
          );
        }
      } catch {}
    }
  } catch {
    // no file: nothing to drop
  }
  try {
    await fsp.writeFile(p, '{}');
  } catch (e) {
    log('could not clear session file:', (e && e.message) || String(e));
    return 0;
  }
  log(`dropped ${removed} gateway session(s) reason=${reason}`);
  return removed;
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

  if (reason === '429' && vpngate429Streak < VPNGATE_429_SESSION_RETRY) {
    // Same exit, new session: this is what actually clears a free-quota 429.
    vpngate429Streak++;
    await dropGatewaySessions(`429 streak ${vpngate429Streak}/${VPNGATE_429_SESSION_RETRY}`);
    if (state.gateway && !state.gateway.exited) {
      // The gateway holds the session in memory; restart so it re-registers.
      state.gateway.stop();
      state.gateway = null;
      await sleep(1000);
      startGateway(true);
    }
    log(`VPNGate 429: retrying on the same node with a fresh session (${vpngate429Streak}/${VPNGATE_429_SESSION_RETRY})`);
    return true;
  }
  if (reason === '429') vpngate429Streak = 0;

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
