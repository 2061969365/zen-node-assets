'use strict';

// ---- dual egress: a direct node next to the proxied one -----------------
//
// The main gateway sends everything through the VPN egress. On a host where the
// free quota of that egress runs out (or the exit node dies), it is useful to
// also expose a second node that goes straight out of the host's own IP, so a
// client can switch instead of waiting for a rotation.
//
// Layout:
//   /v1/*                proxied gateway   (unchanged)
//   /direct/v1/*         direct gateway    (host IP)
//   /direct/health       direct gateway health
//   /direct/manifest     separate node identity for the console
//
// The second gateway has its own port, its own log, and its own session store,
// so the two never share cookies. It is created only when DIRECT_NODE=1.

const DIRECT_NODE = String(env.DIRECT_NODE || '') === '1';
const DIRECT_ZEN_PORT = Math.max(1, Number(env.DIRECT_ZEN_PORT || (ZEN_PORT + 100)));

state.directNode = {
  enabled: DIRECT_NODE,
  port: DIRECT_ZEN_PORT,
  state: 'stopped',
  health: null,
  lastError: '',
};

let directGateway = null;
let directRestarts = 0;

function startDirectGateway() {
  if (!DIRECT_NODE) return null;
  if (directGateway && !directGateway.exited) return directGateway;
  try { fs.chmodSync(ZEN_DIRECT_PATH, 0o755); } catch {}
  const runId = crypto.randomUUID();
  const gwEnv = {
    ...process.env,
    PORT: String(DIRECT_ZEN_PORT),
    LOG_FILE: path.join(LOG_DIR, 'direct-gateway.log'),
    // Separate session store: sharing it with the proxied gateway made the two
    // clobber each other's conversation state.
    SHIM_SESSION_FILE: path.join(LOG_DIR, 'direct-shim-sessions.json'),
    DIRECT_DIAG: '1',
    DIRECT_DEBUG: '0',
    DIRECT_CONCURRENCY: String(Math.max(1, Number(env.DIRECT_CONCURRENCY || 8))),
    DIRECT_FREELIMIT_COOLDOWN: '0',
    DIRECT_FRESH_PER_TURN: '0',
    ZEN_TLS: 'bun',
    ZEN_RUN_ID: runId,
    GITHUB_RUN_ID: runId,
    GITHUB_REPOSITORY: `node/${NODE_ID}-direct`,
    DIRECT_SIDECAR: 'off',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  // No proxy at all: that is the whole point of this node.
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']) {
    delete gwEnv[k];
  }
  directGateway = new Child('direct-gateway', ZEN_DIRECT_PATH, [], {
    logFile: path.join(LOG_DIR, 'direct-gateway.log'),
    env: gwEnv,
  });
  directGateway.start();
  state.directNode.state = 'starting';
  state.directNode.runId = runId;
  log(`direct node starting on 127.0.0.1:${DIRECT_ZEN_PORT}`);
  return directGateway;
}

async function stopDirectGateway() {
  const g = directGateway;
  directGateway = null;
  state.directNode.state = 'stopped';
  if (g) {
    try { await g.stop(); } catch {}
  }
}

async function waitDirectHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpGetJson(DIRECT_ZEN_PORT, '/health', 4000);
      if (r && r.status === 200 && r.json) return r.json;
    } catch {}
    await sleep(1000);
  }
  return null;
}

// Proxy to the direct gateway. Mirrors proxyToGateway but keeps the /direct
// prefix stripped so the child sees a normal path.
function proxyToDirect(req, res, timeoutMs) {
  const target = req.url.replace(/^\/direct/, '') || '/';
  const headers = { ...req.headers, host: `127.0.0.1:${DIRECT_ZEN_PORT}` };
  const opts = {
    host: '127.0.0.1',
    port: DIRECT_ZEN_PORT,
    method: req.method,
    path: target,
    headers,
  };
  const upstream = http.request(opts, (ur) => {
    res.writeHead(ur.statusCode || 502, ur.headers);
    ur.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) {
      json(res, 503, { error: 'direct node unavailable', state: state.directNode.state });
    } else {
      res.end();
    }
  });
  if (timeoutMs > 0) {
    upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('direct node timeout')));
  }
  req.pipe(upstream);
}

if (DIRECT_NODE) {
  // Start with the main bootstrap so both nodes come up on one restart.
  // Bring the direct node up on its own, before and independently of the
  // proxied bootstrap: a dead VPN egress must not take the direct node with it.
  let directBootInFlight = false;

  async function bootstrapDirectNode() {
    if (directBootInFlight) return;
    directBootInFlight = true;
    try {
      startDirectGateway();
      const h = await waitDirectHealth(60000);
      if (h) {
        state.directNode.health = h;
        state.directNode.state = 'running';
        state.directNode.lastError = '';
        log(`direct node running egress=${h.egress_ip || ''} run=${h.run_id || ''}`);
      } else {
        state.directNode.state = 'error';
        state.directNode.lastError = 'health timeout';
        log('direct node health timeout');
      }
    } catch (e) {
      state.directNode.state = 'error';
      state.directNode.lastError = e.message;
      log('direct node failed:', e.message);
    } finally {
      directBootInFlight = false;
    }
  }

  const _directStartAll = startAll;
  startAll = async function () {
    const started = bootstrapDirectNode();
    try {
      return await _directStartAll();
    } finally {
      await started;
    }
  };

  // ...and once at boot, so it is reachable even while the proxy bootstraps or
  // if that bootstrap fails outright.
  setTimeout(() => { bootstrapDirectNode().catch(() => {}); }, 1200).unref?.();

  const _directStopAll = stopAll;
  stopAll = async function () {
    await stopDirectGateway();
    return _directStopAll();
  };

  // Routing lives here because the server's request handler is created before
  // this block runs.
  const _directServerHandler = server.listeners('request')[0];
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if (req.url === '/direct' || req.url.startsWith('/direct/')) {
      if (state.directNode.state !== 'running') {
        json(res, 503, { error: 'direct node not running', state: state.directNode.state });
        return;
      }
      const isData = /^\/direct\/v1(\/|$)/.test(req.url) || req.url === '/direct/health';
      proxyToDirect(req, res, isData ? 0 : 15000);
      return;
    }
    return _directServerHandler(req, res);
  });

  // Watchdog: the child can die on its own; restart it a bounded number of times.
  setInterval(async () => {
    if (state.phase !== 'running') return;
    if (directGateway && !directGateway.exited) {
      const h = await httpGetJson(DIRECT_ZEN_PORT, '/health', 4000).catch(() => null);
      if (h && h.status === 200 && h.json) {
        state.directNode.health = h.json;
        state.directNode.state = 'running';
        state.directNode.lastError = '';
      } else {
        state.directNode.state = 'unhealthy';
      }
      return;
    }
    if (directRestarts >= 5) return;
    directRestarts++;
    log(`direct node restart attempt ${directRestarts}/5`);
    startDirectGateway();
    const h = await waitDirectHealth(45000);
    if (h) {
      state.directNode.health = h;
      state.directNode.state = 'running';
      directRestarts = 0;
    }
  }, 30000).unref?.();

  const _directStatus = status;
  status = async function () {
    const s = await _directStatus();
    s.directNode = {
      enabled: DIRECT_NODE,
      state: state.directNode.state,
      port: DIRECT_ZEN_PORT,
      egress: (state.directNode.health && state.directNode.health.egress_ip) || '',
      path: '/direct/v1',
      error: state.directNode.lastError,
    };
    return s;
  };

  const _directManifest = manifest;
  manifest = function () {
    const m = _directManifest();
    if (!m.capabilities.includes('direct-node')) m.capabilities.push('direct-node');
    m.directNode = { path: '/direct/v1', healthPath: '/direct/health' };
    return m;
  };

  const _directHandleControl = handleControl;
  handleControl = async function (req, res, u) {
    const p = u.pathname.slice('/_zen/node/v1'.length) || '/';
    if (p === '/direct' && req.method === 'GET') {
      if (!authOk(req)) return json(res, 401, { error: 'unauthorized' });
      return json(res, 200, {
        enabled: DIRECT_NODE,
        state: state.directNode.state,
        port: DIRECT_ZEN_PORT,
        path: '/direct/v1',
        egress: (state.directNode.health && state.directNode.health.egress_ip) || '',
        runId: (state.directNode.health && state.directNode.health.run_id) || '',
        error: state.directNode.lastError,
      });
    }
    return _directHandleControl(req, res, u);
  };
}
