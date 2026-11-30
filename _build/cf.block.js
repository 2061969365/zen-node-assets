'use strict';

const tls = require('tls');

// Crash-safety net: an escaped rejection must not take the whole node down
// (panel restarts cost minutes). Log and keep serving.
process.on('unhandledRejection', (err) => {
  log('unhandledRejection (kept alive):', err && err.message ? err.message : String(err));
});
process.on('uncaughtException', (err) => {
  log('uncaughtException (kept alive):', err && err.message ? err.message : String(err));
});

function cfInt(v) {
  const n = Number(v || 0);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

// This template exists to publish a cloudflared tunnel, so the tunnel is ON by
// default. Requiring CF_QUICK=1 on top of choosing the vpngate-cf template made
// the shipped binary never download and no link ever appear. Opt out with
// CF_DISABLE=1; a token or CF_QUICK=1 still selects the mode explicitly.
const CF_OFF = String(env.CF_DISABLE || '').toLowerCase() === '1'
  || String(env.CF_ENABLE || '').toLowerCase() === '0';
const CF_ENABLED = !CF_OFF;
const CF_QUICK = !env.CF_TUNNEL_TOKEN
  && String(env.CF_QUICK || '1').toLowerCase() === '1';
const CF_WS_PORT = cfInt(env.CF_WS_PORT) || 18090;
const CF_WS_PATH = String(env.CF_WS_PATH || '/ws');
const CF_HOSTNAME = String(env.CF_HOSTNAME || '').trim();
const cfCredFile = path.join(LOG_DIR, 'cf.json');

state.cf = { enabled: CF_ENABLED, mode: CF_QUICK ? 'quick' : 'named', url: '', error: '' };

let cfUuid = '';
let cfChild = null;
let cfStarting = false;
let cfInboundReady = false;
let cfFailStreak = 0;
let cfLastAttempt = 0;

// Deployment preflight: surface missing tools in /status before anything else.
(async () => {
  await ensureCurlBin(); // self-provision on hosts without curl
  const tools = {};
  for (const [name, args] of [['python3', ['--version']], ['curl', ['--version']]]) {
    tools[name] = (await runCommand(name, args, {
      logFile: path.join(LOG_DIR, 'cf-tools.log'),
      timeoutMs: 8000,
    })) === 0;
  }
  state.tools = tools;
})().catch((e) => log('cf tools probe failed:', e.message));

async function cfLoadUuid() {
  let disk = {};
  try {
    disk = JSON.parse(await fsp.readFile(cfCredFile, 'utf8'));
  } catch {}
  cfUuid = String(env.CF_UUID || disk.uuid || crypto.randomUUID());
  await fsp.mkdir(path.dirname(cfCredFile), { recursive: true });
  const tmp = `${cfCredFile}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ uuid: cfUuid }, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, cfCredFile);
}

function cfInject(cfg) {
  cfg.inbounds = (cfg.inbounds || []).filter((i) => i.tag !== 'cf-ws');
  cfg.inbounds.push({
    type: 'vless',
    tag: 'cf-ws',
    listen: '127.0.0.1',
    listen_port: CF_WS_PORT,
    users: [{ uuid: cfUuid }],
    transport: { type: 'ws', path: CF_WS_PATH },
  });
  return cfg;
}

function cfCanBind(port) {
  return new Promise((resolve) => {
    const s = require('net').createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function cfPrepare(cfgPath) {
  if (!CF_ENABLED) return;
  cfInboundReady = false;
  try {
    await cfLoadUuid();
    if ([PORT, ZEN_PORT, EGRESS_PORT].includes(CF_WS_PORT)) throw new Error(`CF_WS_PORT ${CF_WS_PORT} conflicts with a reserved port`);
    // On rotate our own sing-box still holds the port; only test on first start.
    const firstStart = !state.singbox || state.singbox.exited;
    if (firstStart && !(await cfCanBind(CF_WS_PORT))) throw new Error(`loopback port ${CF_WS_PORT} is busy`);
    const before = await fsp.readFile(cfgPath, 'utf8');
    const cfg = JSON.parse(before);
    cfInject(cfg);
    await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
    const code = await runCommand(SINGBOX_PATH, ['check', '-c', cfgPath], {
      logFile: path.join(LOG_DIR, 'cf-check.log'),
      timeoutMs: 20000,
    });
    if (code !== 0) {
      await fsp.writeFile(cfgPath, before);
      throw new Error(`sing-box check failed (${code})`);
    }
    cfInboundReady = true;
    state.cf.error = '';
  } catch (e) {
    state.cf.error = e.message;
    log('cf inbound disabled:', e.message);
    try {
      const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'));
      cfg.inbounds = (cfg.inbounds || []).filter((i) => i.tag !== 'cf-ws');
      await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
    } catch {}
  }
}

function cfLogPath() {
  return path.join(LOG_DIR, 'cloudflared.log');
}

async function cfUrlFromLog() {
  try {
    const txt = await fsp.readFile(cfLogPath(), 'utf8');
    const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    return m ? m[0] : '';
  } catch {
    return '';
  }
}

async function cfWaitUrl(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const u = await cfUrlFromLog();
    if (u) return u;
    if (cfChild && cfChild.exited) return '';
    await sleep(1000);
  }
  return '';
}

// Quick tunnels print "it may take some time to be reachable": the URL exists
// before the edge actually routes to us. Probe through the public URL and only
// declare the tunnel ready once an origin response (200-499) comes back; 5xx
// / timeouts are Cloudflare error pages and do NOT count. Give up after
// windowMs so a dead URL is restarted instead of advertised.
// Raw TLS on purpose: the node's http client honours HTTP(S)_PROXY, which on a
// restricted host answers for the tunnel instead of the tunnel answering.

// A quick tunnel prints its hostname before the edge routes to it, and the
// distinction matters: Cloudflare answers an unrouted host with 404 + empty body.
//
// This tunnel only forwards to the sing-box WS inbound (CF_WS_PORT), so /healthz
// does NOT exist on it -- probing that path can never succeed, which is what made
// a healthy tunnel look unreachable after a restart.
//
// Readiness rule: the edge must stop answering "no route". A 400/426/101 on the
// WS path means the request reached sing-box (it rejects a plain GET without an
// Upgrade header) -- that is the proof we want. An empty 404 or a 530/1033 means
// the edge still has no route.
function cfRawGet(host, pathname, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      if (err) reject(err); else resolve(val);
    };
    const sock = tls.connect({
      host, port: 443, servername: host, ALPNProtocols: ['http/1.1'], timeout: timeoutMs,
    }, () => {
      sock.write(`GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\n`
        + 'User-Agent: zen-cf-probe\r\nAccept: */*\r\nConnection: close\r\n\r\n');
    });
    let buf = '';
    sock.on('data', (c) => { if (buf.length < 8192) buf += c; });
    sock.on('end', () => {
      const m = buf.match(/^HTTP\/1\.[01] (\d{3})/i);
      const at = buf.indexOf('\r\n\r\n');
      const hdr = at >= 0 ? buf.slice(0, at) : buf;
      finish(null, {
        status: m ? Number(m[1]) : 0,
        body: at >= 0 ? buf.slice(at + 4) : '',
        hdr,
      });
    });
    sock.on('timeout', () => finish(new Error('probe timeout')));
    sock.on('error', (e) => finish(e));
  });
}

// Did the edge actually deliver this request to our origin?
function cfReachedOrigin(r) {
  if (!r) return false;
  const hdr = String(r.hdr || '');
  // Cloudflare's own error pages carry the marker; an origin response does not.
  if (/Server:\s*cloudflare/i.test(hdr) && r.status === 404 && !String(r.body || '').trim()) return false;
  if (r.status === 530 || /1033/.test(String(r.body || ''))) return false;
  // sing-box rejects a bare GET on a WS route with 400/426 (or 101 on success).
  if (r.status === 400 || r.status === 426 || r.status === 101) return true;
  // Any other non-edge answer is good enough; an empty 404 never is.
  if (r.status >= 200 && r.status < 500) return !(r.status === 404 && !String(r.body || '').trim());
  return false;
}

async function cfProbeReachable(url, windowMs) {
  const host = String(url).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const deadline = Date.now() + (windowMs || 150000);
  let last = 'no attempt';
  while (Date.now() < deadline) {
    try {
      const r = await cfRawGet(host, CF_WS_PATH, 10000);
      if (cfReachedOrigin(r)) {
        log(`cf tunnel reached origin (${CF_WS_PATH} -> ${r.status})`);
        return true;
      }
      const unrouted = r.status === 404 && !String(r.body || '').trim();
      last = `status ${r.status}${unrouted ? ' (edge not routed)' : ''}`;
    } catch (e) {
      last = e.message;
    }
    await sleep(3000);
  }
  log(`cf probe gave up: ${last}`);
  return false;
}

async function cfStart() {
  if (!CF_ENABLED || cfStarting) return;
  if (cfChild && !cfChild.exited) return;
  // Leak-free: only expose the tunnel while the WS inbound is actually up.
  if (!cfInboundReady || !state.singbox || state.singbox.exited) {
    state.cf.error = 'ws inbound not ready; tunnel not started';
    log('cf skipped:', state.cf.error);
    return;
  }
  cfStarting = true;
  cfLastAttempt = Date.now();
  try {
    if (!cfUuid) await cfLoadUuid();
    if (!CF_QUICK && !CF_HOSTNAME) throw new Error('CF_HOSTNAME is required for a named tunnel');
    const bin = await ensureAsset('cloudflared', `${ASSETS_BASE_URL}/cloudflared`, true);
    const args = CF_QUICK
      ? ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${CF_WS_PORT}`]
      : ['tunnel', '--no-autoupdate', 'run', '--token', String(env.CF_TUNNEL_TOKEN || '')];
    try { fs.unlinkSync(cfLogPath()); } catch {}
    cfChild = new Child('cloudflared', bin, args, {
      logFile: cfLogPath(),
      cwd: LOG_DIR,
      env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    });
    cfChild.start();
    let url;
    if (CF_QUICK) {
      url = await cfWaitUrl(120000);
      if (!url) throw new Error('cloudflared quick tunnel url not found');
    } else {
      url = `https://${CF_HOSTNAME}`;
    }
    if (!(await cfProbeReachable(url))) {
      throw new Error('tunnel url not reachable after propagation window');
    }
    state.cf.url = url;
    state.cf.error = '';
    cfFailStreak = 0;
    log('cloudflared ready:', state.cf.url);
    await cfWriteLinkFile();
  } catch (e) {
    cfFailStreak++;
    state.cf.error = e.message;
    log(`cloudflared failed (streak=${cfFailStreak}):`, e.message);
    try {
      if (cfChild) await cfChild.stop();
    } catch {}
    cfChild = null;
  } finally {
    cfStarting = false;
  }
}

async function cfStop() {
  const child = cfChild;
  cfChild = null;
  if (child) {
    try { await child.stop(); } catch {}
  }
}

function cfLink() {
  if (!state.cf.url || !cfUuid) return '';
  let host = '';
  try {
    host = new URL(state.cf.url).hostname;
  } catch {
    return '';
  }
  return `vless://${cfUuid}@${host}:443?encryption=none&security=tls&sni=${host}&type=ws&path=${encodeURIComponent(CF_WS_PATH)}&host=${host}#${encodeURIComponent('vpngate-cf')}`;
}

// The vless link used to live only in the /cf response. Publish it through the
// shared link store so it lands in <LINKS_DIR>/cf.txt and in all.txt.
async function cfWriteLinkFile() {
  try {
    const link = cfLink();
    const lines = [
      `url=${state.cf.url || ''}`,
      `uuid=${cfUuid || ''}`,
      `ws_path=${CF_WS_PATH}`,
      `healthz=${state.cf.url || ''}/healthz`,
      link ? `[vless-ws] ${link}` : '[vless-ws] not ready',
    ];
    if (state.cf.error) lines.push(`[note] ${state.cf.error}`);
    await linksPut('cf', lines, 'cloudflared vless-ws link');
  } catch (e) {
    log('cf link persist failed:', e.message);
  }
}

async function cfApi(req, res, p) {
  if (req.method === 'GET' && p === '/cf') {
    if (!cfUuid) {
      try { await cfLoadUuid(); } catch {}
    }
    return json(res, 200, {
      enabled: CF_ENABLED,
      mode: CF_QUICK ? 'quick' : 'named',
      url: state.cf.url,
      uuid: cfUuid,
      link: cfLink(),
      linkFile: linksFileFor('cf'),
      linksDir: LINKS_DIR,
      error: state.cf.error,
    });
  }
  if (req.method === 'POST' && p === '/cf/restart') {
    await cfStop();
    await cfStart();
    await cfWriteLinkFile();
    return json(res, 200, {
      enabled: CF_ENABLED,
      mode: CF_QUICK ? 'quick' : 'named',
      url: state.cf.url,
      uuid: cfUuid,
      link: cfLink(),
      linkFile: linksFileFor('cf'),
      linksDir: LINKS_DIR,
      error: state.cf.error,
    });
  }
  return json(res, 404, { error: 'not found' });
}

if (CF_ENABLED) {
  const _cfStartSingbox = startSingbox;
  startSingbox = async function () {
    await cfPrepare(path.join(LOG_DIR, 'sb.json'));
    return _cfStartSingbox();
  };

  // Leak-free degrade: if VPNGate egress bootstrap fails, keep the tunnel down
  // instead of relaying over the host's real IP. Gateway's own direct fallback
  // (ALLOW_DIRECT_FALLBACK) still applies to /v1 traffic only.
  const _cfBootstrapEgress = bootstrapEgress;
  bootstrapEgress = async function () {
    try {
      await ensureCurlBin(); // hosts without curl get a static one before preflight
      return await _cfBootstrapEgress();
    } catch (e) {
      state.cf.error = `vpngate bootstrap failed: ${e.message}`;
      log('cf tunnel stays down:', state.cf.error);
      throw e;
    }
  };

  const _cfStartAll = startAll;
  startAll = async function () {
    const r = await _cfStartAll();
    await cfStart();
    return r;
  };

  const _cfStopAll = stopAll;
  stopAll = async function () {
    await cfStop();
    return _cfStopAll();
  };

  const _cfHandleControl = handleControl;
  handleControl = async function (req, res, u) {
    const p = u.pathname.slice('/_zen/node/v1'.length) || '/';
    if (p === '/cf' || p.startsWith('/cf/')) {
      if (!authOk(req)) return json(res, 401, { error: 'unauthorized' });
      if (state.updating && req.method === 'POST') return json(res, 409, { error: 'update in progress' });
      try {
        return await cfApi(req, res, p);
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }
    return _cfHandleControl(req, res, u);
  };

  const _cfStatus = status;
  status = async function () {
    const s = await _cfStatus();
    s.cf = { enabled: CF_ENABLED, mode: CF_QUICK ? 'quick' : 'named', url: state.cf.url, error: state.cf.error };
    return s;
  };

  const _cfManifest = manifest;
  manifest = function () {
    const m = _cfManifest();
    if (!m.capabilities.includes('cf')) m.capabilities.push('cf');
    return m;
  };

  const _cfTimer = setInterval(() => {
    if (!CF_ENABLED || cfStarting || state.phase !== 'running') return;
    if (!cfChild || cfChild.exited) {
      // Back off after repeated failures instead of hammering every 15s.
      const gap = cfFailStreak >= 3 ? 60000 : 15000;
      if (Date.now() - cfLastAttempt < gap) return;
      cfStart().catch((e) => log('cf restart failed:', e.message));
    }
  }, 15000);
  if (_cfTimer.unref) _cfTimer.unref();

  if (String(env.RELAY_TEST_EGRESS || '') === 'direct') {
    bootstrapEgress = async function () {
      const cfgPath = path.join(LOG_DIR, 'sb.json');
      await fsp.writeFile(cfgPath, JSON.stringify({
        log: { level: 'info' },
        outbounds: [{ type: 'direct', tag: 'direct' }],
        inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: EGRESS_PORT }],
        route: { final: 'direct' },
      }, null, 2));
      await startSingbox();
      if (!(await waitTcp(EGRESS_PORT, 30000))) throw new Error('sing-box did not listen');
      if (!(await verifyEgress(60000))) throw new Error('egress check failed');
    };
  }
}
