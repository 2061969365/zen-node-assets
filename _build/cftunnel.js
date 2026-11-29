'use strict';

// ---- Cloudflare Tunnel for the node's own HTTP port ----------------------
// Many hosts don't give you a reachable public port: the panel only hands out
// an internal PORT (or a domain that fronts the panel, not the node). cloudflared
// dials OUTWARDS, so a tunnel exposes this node's PORT without any inbound
// port and produces a real HTTPS origin the console can register against.
//
//   quick tunnel (no account):  CF_QUICK=1
//   named tunnel (own domain):  CF_TUNNEL_TOKEN=... CF_HOSTNAME=node.example.com
//                               (point the dashboard ingress at http://127.0.0.1:$PORT)
//
// The management API stays bearer-protected, so exposing it through the tunnel
// is not an authorization change; /v1/* was already the public data plane.

const cfxTls = require('tls');

function cfxInt(v) {
  const n = Number(v || 0);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

const CFX_ENABLED = String(env.CF_DISABLE || '') !== '1'
  && (String(env.CF_QUICK || '') === '1' || !!env.CF_TUNNEL_TOKEN);
const CFX_QUICK = !env.CF_TUNNEL_TOKEN;
const CFX_TARGET_PORT = cfxInt(env.CF_TARGET_PORT) || PORT;
const CFX_HOSTNAME = String(env.CF_HOSTNAME || '').trim();
const CFX_PROTO = String(env.CF_TARGET_PROTO || 'http');
const CFX_LOG = path.join(LOG_DIR, 'cloudflared-node.log');
// How long a printed tunnel URL may stay unrouted before we stop waiting on it.
// The URL itself is kept and re-checked by the watchdog; cloudflared is not
// respawned, because respawning only produces yet another unrouted hostname.
const CFX_PROBE_SEC = Math.max(30, Number(env.CF_PROBE_SEC || 90));
const CFX_URL_FILE = path.join(LOG_DIR, 'tunnel-url.txt');

state.cfTunnel = { enabled: CFX_ENABLED, mode: CFX_QUICK ? 'quick' : 'named', url: '', error: '' };

let cfxChild = null;
let cfxStarting = false;
let cfxFails = 0;
let cfxLastTry = 0;

function cfxPublicUrl() {
  if (state.cfTunnel.url) return state.cfTunnel.url;
  if (!CFX_QUICK && CFX_HOSTNAME) return `https://${CFX_HOSTNAME}`;
  return '';
}

async function cfxUrlFromLog() {
  try {
    const txt = await fsp.readFile(CFX_LOG, 'utf8');
    const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    return m ? m[0] : '';
  } catch {
    return '';
  }
}

async function cfxWaitUrl(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const u = await cfxUrlFromLog();
    if (u) return u;
    if (cfxChild && cfxChild.exited) return '';
    await sleep(1000);
  }
  return '';
}

// A quick tunnel prints its URL before the edge routes to it. Ask the public
// URL for /healthz and only call it ready once our own node answers.
//
// Raw TLS on purpose: Node's http client honours HTTP(S)_PROXY /
// NODE_USE_ENV_PROXY even with an explicit agent, so on a host that sets one
// the readiness probe would report the proxy's verdict instead of the
// tunnel's. A bare socket cannot be proxied.
function cfxRawGet(host, pathname, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      if (err) reject(err); else resolve(val);
    };
    const sock = cfxTls.connect({
      host,
      port: 443,
      servername: host,
      ALPNProtocols: ['http/1.1'],
      timeout: timeoutMs,
    }, () => {
      sock.write(
        `GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\n`
        + 'User-Agent: zen-cf-probe\r\nAccept: */*\r\nConnection: close\r\n\r\n'
      );
    });
    let buf = '';
    sock.on('data', (c) => { if (buf.length < 4096) buf += c; });
    sock.on('end', () => {
      const m = buf.match(/^HTTP\/1\.[01] (\d{3})/);
      const bodyAt = buf.indexOf('\r\n\r\n');
      finish(null, {
        status: m ? Number(m[1]) : 0,
        body: bodyAt >= 0 ? buf.slice(bodyAt + 4) : '',
      });
    });
    sock.on('timeout', () => finish(new Error('probe timeout')));
    sock.on('error', (e) => finish(e));
  });
}

async function cfxProbe(url, windowMs) {
  const host = String(url).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const deadline = Date.now() + (windowMs || 300000);
  let last = 'no attempt';
  while (Date.now() < deadline) {
    try {
      const r = await cfxRawGet(host, '/healthz', 10000);
      // Only our own liveness payload proves the edge is routing to us. A
      // Cloudflare "no route" answer is HTTP 404 with an EMPTY body and
      // Server: cloudflare -- accepting that would publish a dead URL.
      if (r.status === 200 && /"ok"\s*:\s*true/.test(r.body)) return true;
      const edgeNoRoute = r.status === 404 && !r.body.trim();
      const edgeErr = r.status === 530 || /1033/.test(r.body);
      last = `${r.status}${edgeNoRoute ? ' edge-no-route' : ''}${edgeErr ? ' edge-1033' : ''}`
        + (r.body.trim() ? ` body=${r.body.trim().slice(0, 60)}` : '');
    } catch (e) {
      last = e.message;
    }
    await sleep(3000);
  }
  log(`cf tunnel probe gave up after ${Math.round((windowMs || 300000) / 1000)}s: ${last}`);
  return false;
}

async function cfxStart() {
  if (!CFX_ENABLED || cfxStarting) return;
  if (cfxChild && !cfxChild.exited) return;
  cfxStarting = true;
  cfxStopped = false;
  cfxLastTry = Date.now();
  try {
    if (!CFX_QUICK && !CFX_HOSTNAME) throw new Error('CF_HOSTNAME is required for a named tunnel');
    // CF_BIN lets a host reuse an already-installed cloudflared instead of the
    // x86-64 asset (useful on arm hosts and for local testing).
    const bin = env.CF_BIN
      ? path.resolve(String(env.CF_BIN))
      : await ensureAsset('cloudflared', `${ASSETS_BASE_URL}/cloudflared`, true);
    const args = CFX_QUICK
      ? ['tunnel', '--no-autoupdate', '--url', `${CFX_PROTO}://127.0.0.1:${CFX_TARGET_PORT}`]
      : ['tunnel', '--no-autoupdate', 'run', '--token', String(env.CF_TUNNEL_TOKEN || '')];
    try { fs.unlinkSync(CFX_LOG); } catch {}
    cfxChild = new Child('cloudflared', bin, args, {
      logFile: CFX_LOG,
      cwd: LOG_DIR,
      env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    });
    cfxChild.start();
    // Resolve the printed URL only. Confirm-as-routed runs in the background:
    // the management API must answer within a normal HTTP timeout, and a quick
    // tunnel can legitimately take minutes to become routable.
    cfxUrlTask = (async () => {
      const base = CFX_QUICK ? await cfxWaitUrl(120000) : `https://${CFX_HOSTNAME}`;
      if (!base) throw new Error('cloudflared did not print a tunnel url');
      cfxPendingUrl = base;
      await cfxConfirm(base);
    })().catch((e) => {
      cfxFails++;
      state.cfTunnel.error = e.message;
      log('cf tunnel url resolve failed:', e.message);
    });
  } catch (e) {
    cfxFails++;
    state.cfTunnel.error = e.message;
    log(`cf tunnel failed (streak=${cfxFails}):`, e.message);
    try {
      if (cfxChild) await cfxChild.stop();
    } catch {}
    cfxChild = null;
  } finally {
    cfxStarting = false;
  }
}

let cfxStopped = false;
let cfxUrlTask = null;

let cfxPendingUrl = '';

// The public address has to be readable without hitting the management API
// over the tunnel it describes. One file, one log line, always the live value.
async function cfxWriteUrlFile(base) {
  try {
    const lines = [
      `# generated ${new Date().toISOString()}`,
      `# template ${TEMPLATE} version ${VERSION}`,
      `# mode ${state.cfTunnel.mode}`,
      `url=${base}`,
      `target=${CFX_PROTO}://127.0.0.1:${CFX_TARGET_PORT}`,
      `healthz=${base}/healthz`,
      `status=${base}/_zen/node/v1/status`,
      `manifest=${base}/_zen/node/v1/manifest`,
      '',
    ].join('\n');
    await fsp.writeFile(CFX_URL_FILE, lines, { mode: 0o600 });
    log(`public url ${base}`);
    log(`tunnel url written to ${CFX_URL_FILE}`);
  } catch (e) {
    log('tunnel url persist failed:', e.message);
  }
}

// Once the edge actually routes to us, publish the URL. Until then keep it in
// cfxPendingUrl so the watchdog can re-check without a new tunnel.
async function cfxConfirm(base) {
  if (!(await cfxProbe(base, CFX_PROBE_SEC * 1000))) {
    state.cfTunnel.error = 'printed but not routed yet';
    log(`cf tunnel url ${base} printed but not routed yet; will keep checking`);
    return false;
  }
  cfxPendingUrl = '';
  state.cfTunnel.url = base;
  state.cfTunnel.error = '';
  cfxFails = 0;
  if (PUBLIC_URL !== base) {
    PUBLIC_URL = base;
    log(`public url set from tunnel: ${PUBLIC_URL}`);
  }
  log(`cf tunnel ready (${state.cfTunnel.mode}): ${base} -> ${CFX_PROTO}://127.0.0.1:${CFX_TARGET_PORT}`);
  await cfxWriteUrlFile(base);
  return true;
}

async function cfxStop() {
  cfxStopped = true;
  cfxPendingUrl = '';
  const pending = cfxUrlTask;
  cfxUrlTask = null;
  if (pending) {
    try { await pending; } catch {}
  }
  const child = cfxChild;
  cfxChild = null;
  state.cfTunnel.url = '';
  try { await fsp.unlink(CFX_URL_FILE); } catch {}
  if (child) {
    try { await child.stop(); } catch {}
  }
}

if (CFX_ENABLED) {
  const _cfxStartAll = startAll;
  startAll = async function () {
    try {
      return await _cfxStartAll();
    } finally {
      // Kick the tunnel even when bootstrap failed: exposing the port is
      // independent of the egress path being healthy.
      cfxStart().catch((e) => log('cf tunnel start failed:', e.message));
    }
  };

  const _cfxStopAll = stopAll;
  stopAll = async function () {
    await cfxStop();
    return _cfxStopAll();
  };

  const _cfxStatus = status;
  status = async function () {
    const s = await _cfxStatus();
    s.publicUrl = PUBLIC_URL;
    s.cfTunnel = {
      enabled: CFX_ENABLED,
      mode: state.cfTunnel.mode,
      target: `${CFX_PROTO}://127.0.0.1:${CFX_TARGET_PORT}`,
      url: state.cfTunnel.url,
      pendingUrl: cfxPendingUrl,
      ready: !!state.cfTunnel.url,
      error: state.cfTunnel.error,
    };
    return s;
  };

  const _cfxManifest = manifest;
  manifest = function () {
    const m = _cfxManifest();
    m.publicUrl = PUBLIC_URL;
    if (!m.capabilities.includes('tunnel')) m.capabilities.push('tunnel');
    return m;
  };

  // /tunnel on the management API: inspect or restart the tunnel by hand.
  const _cfxHandleControl = handleControl;
  handleControl = async function (req, res, u) {
    const p = u.pathname.slice('/_zen/node/v1'.length) || '/';
    if (p === '/tunnel' || p.startsWith('/tunnel/')) {
      if (!authOk(req)) return json(res, 401, { error: 'unauthorized' });
      if (req.method === 'POST' && p === '/tunnel/restart') {
        const prev = state.cfTunnel.url;
        // Answer BEFORE tearing the tunnel down: this request may itself have
        // arrived through the tunnel being restarted, and killing cloudflared
        // first turns the reply into a Cloudflare 502.
        json(res, 202, {
          starting: true,
          mode: state.cfTunnel.mode,
          target: `${CFX_PROTO}://127.0.0.1:${CFX_TARGET_PORT}`,
          previousUrl: prev,
          url: '',
          error: '',
        });
        setTimeout(() => {
          cfxStop()
            .then(() => cfxStart())
            .catch((e) => log('cf tunnel restart failed:', e.message));
        }, 500).unref?.();
        return;
      }
      return json(res, 200, {
        enabled: CFX_ENABLED,
        mode: state.cfTunnel.mode,
        target: `${CFX_PROTO}://127.0.0.1:${CFX_TARGET_PORT}`,
        url: state.cfTunnel.url,
        publicUrl: PUBLIC_URL,
        urlFile: CFX_URL_FILE,
        error: state.cfTunnel.error,
      });
    }
    return _cfxHandleControl(req, res, u);
  };

  // Watchdog: restart a dead tunnel, with backoff so a broken token does not
  // spawn cloudflared every 15 seconds.
  const _cfxTimer = setInterval(() => {
    if (cfxStopped || cfxStarting) return;
    if (!state.cfTunnel.url && cfxPendingUrl && cfxChild && !cfxChild.exited) {
      cfxConfirm(cfxPendingUrl).catch(() => {});
      return;
    }
    if (!cfxChild || cfxChild.exited) {
      const gap = cfxFails >= 3 ? 60000 : 15000;
      if (Date.now() - cfxLastTry < gap) return;
      cfxStart().catch((e) => log('cf tunnel restart failed:', e.message));
    }
  }, 15000);
  if (_cfxTimer.unref) _cfxTimer.unref();
  const _cfxKick = setTimeout(() => {
    cfxStart().catch((e) => log('cf tunnel start failed:', e.message));
  }, 3000);
  if (_cfxKick.unref) _cfxKick.unref();
} else {
  const _cfxStatusOff = status;
  status = async function () {
    const s = await _cfxStatusOff();
    s.cfTunnel = { enabled: false, mode: '', url: '', error: '' };
    return s;
  };
}
