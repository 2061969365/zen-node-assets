// ---- opencode2api v1.5.2 gateway (anonymous + builtin WARP) --------------
//
// C plan: the gateway itself owns anonymous upstream access and an in-process
// Cloudflare WARP tunnel. No wgcf/sing-box/wireproxy is downloaded or started,
// and the node never rotates egress or resets a gateway session from outside:
// 429s are recorded, and WARP exit retries stay inside opencode2api.

const OPCODE2API_VERSION = 'v1.5.2';
const OPCODE2API_NAME = 'opencode2api';
const OPCODE2API_TAR_URL = String(
  env.OPENCODE2API_TARBALL_URL
  || 'https://github.com/jasonxu114514/opencode2api/releases/download/v1.5.2/opencode2api_v1.5.2_linux_amd64.tar.gz',
).trim();
const OPCODE2API_TAR_SHA256 = String(
  env.OPENCODE2API_TAR_SHA256 || 'f3d7bd6cc1a620814b1c466ff78fb4ed173cb4b9cddac5216e1cfbc5b96c1744',
).toLowerCase();
const OPCODE2API_SHA256 = String(
  env.OPENCODE2API_SHA256 || '148eaa44eee809e14c9e52c5aefbea586b0be2edbe44ab99b290f6bab889d09e',
).toLowerCase();
const OPCODE2API_SIZE = Number(env.OPENCODE2API_SIZE || 13918392);
// Production override: a raw binary mirror URL plus OPENCODE2API_SHA256.
const OPCODE2API_URL = String(env.OPENCODE2API_URL || '').trim();
// vpngate experiment: the default anonymous source returns
// `429 Free usage limit reached`; https://opencode.ai/zen still accepts the
// anonymous `Bearer public` lane. Keep it configurable for later upstreams.
const OPCODE2API_ANON_UPSTREAM = String(
  env.OPENCODE2API_ANON_UPSTREAM || 'https://opencode.ai/zen',
).trim();
const OPCODE2API_TAR_MEMBER = 'opencode2api_v1.5.2_linux_amd64/opencode2api';

const OPCODE2API_BIN = path.join(ASSET_DIR, OPCODE2API_NAME);
const OPCODE2API_CONFIG = path.join(LOG_DIR, 'opencode2api.json');
// opencode2api validates and rewrites its config (dropping default-valued
// fields). Keep the exact requested C-plan config next to it as evidence.
const OPCODE2API_REQUESTED = path.join(LOG_DIR, 'opencode2api.requested.json');
const OPCODE2API_KEY_FILE = path.join(LOG_DIR, 'opencode2api.key');
const OPCODE2API_LOG = path.join(LOG_DIR, 'opencode2api.log');
const OPCODE2API_STDOUT_LOG = path.join(LOG_DIR, 'opencode2api.stdout.log');

let LOCAL_KEY = '';
let o2aRollbackKeep = false;

async function ensureLocalKey() {
  if (LOCAL_KEY) return LOCAL_KEY;
  try {
    const raw = (await fsp.readFile(OPCODE2API_KEY_FILE, 'utf8')).trim();
    if (/^[A-Za-z0-9._-]{16,256}$/.test(raw)) {
      LOCAL_KEY = raw;
      return LOCAL_KEY;
    }
  } catch {}
  LOCAL_KEY = crypto.randomBytes(24).toString('base64url');
  await fsp.writeFile(OPCODE2API_KEY_FILE, LOCAL_KEY + '\n', { mode: 0o600 });
  log('generated a local opencode2api server key');
  return LOCAL_KEY;
}

// The gateway config is generated on every start so the C-plan invariants can
// never drift: anonymous only, builtin WARP, no direct fallback, no WebUI.
function buildGatewayConfig(localKey) {
  if (!/^https?:\/\//.test(OPCODE2API_ANON_UPSTREAM)) {
    throw new Error('OPENCODE2API_ANON_UPSTREAM must be an http(s) URL');
  }
  return {
    listen: `127.0.0.1:${ZEN_PORT}`,
    server_keys: [localKey],
    zen_keys: [],
    go_keys: [],
    anonymous: true,
    keys_direct: false,
    warp: {
      enabled: true,
      proxy_fallback: false,
      pool_size: 4,
      stack: 'ipv6',
      source_ipv6: '',
    },
    proxies: ['direct'],
    proxyfile: '',
    upstream: {
      zen: 'https://opencode.ai/zen',
      go: 'https://opencode.ai/zen/go',
      anonymous: OPCODE2API_ANON_UPSTREAM,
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
      ring_size: 4000,
      file_path: OPCODE2API_LOG,
      dump_request_bodies: false,
    },
    webui: {
      enabled: false,
      listen: '127.0.0.1:18098',
      username: 'admin',
      password: 'builtin-warp-experiment-not-used',
      session_ttl_minutes: 60,
    },
    prefer: 'go',
    reasoning: {
      effort: 'high',
      effort_by_model: {},
    },
    rotation: {
      sota: {
        alias: 'sota',
        order: ['deepseek-v4.1-flash', 'glm-5.3', 'grok-4.6', 'kimi-k3', 'qwen3.8-max'],
      },
      sweet: {
        alias: 'sweet',
        order: [],
      },
      first_output_seconds: 30,
    },
  };
}

async function prepareGatewayConfig() {
  const localKey = await ensureLocalKey();
  const body = JSON.stringify(buildGatewayConfig(localKey), null, 2) + '\n';
  await fsp.writeFile(OPCODE2API_CONFIG, body, { mode: 0o600 });
  await fsp.writeFile(OPCODE2API_REQUESTED, body, { mode: 0o600 });
  return OPCODE2API_CONFIG;
}

async function findExtractedBinary(dir) {
  const exact = path.join(dir, OPCODE2API_TAR_MEMBER);
  if (fs.existsSync(exact)) return exact;
  const hit = [];
  const walk = async (d, depth) => {
    if (depth < 0) return;
    let names = [];
    try { names = await fsp.readdir(d); } catch { return; }
    for (const n of names) {
      const p = path.join(d, n);
      let st;
      try { st = await fsp.stat(p); } catch { continue; }
      if (st.isFile() && n === OPCODE2API_NAME) hit.push(p);
      else if (st.isDirectory()) await walk(p, depth - 1);
    }
  };
  await walk(dir, 3);
  return hit[0] || '';
}

async function verifyGatewayBinary(file) {
  const st = await fsp.stat(file);
  if (st.size !== OPCODE2API_SIZE) {
    throw new Error(`opencode2api size mismatch: got ${st.size} want ${OPCODE2API_SIZE}`);
  }
  const got = await sha256File(file);
  if (got !== OPCODE2API_SHA256) {
    throw new Error(`opencode2api sha256 mismatch: got ${got} want ${OPCODE2API_SHA256}`);
  }
  return got;
}

async function installGatewayBinary(tmp) {
  const sha = await verifyGatewayBinary(tmp);
  if (fs.existsSync(OPCODE2API_BIN)) {
    const cur = await sha256File(OPCODE2API_BIN);
    if (cur === sha) {
      await fsp.rm(tmp, { force: true });
      try { fs.chmodSync(OPCODE2API_BIN, 0o755); } catch {}
      return OPCODE2API_BIN;
    }
    try { fs.copyFileSync(OPCODE2API_BIN, `${OPCODE2API_BIN}.bak`); } catch (e) {
      log('backup opencode2api failed:', e.message);
    }
  }
  fs.mkdirSync(ASSET_DIR, { recursive: true });
  try {
    await fsp.rename(tmp, OPCODE2API_BIN);
  } catch {
    await fsp.copyFile(tmp, OPCODE2API_BIN);
    await fsp.rm(tmp, { force: true });
  }
  fs.chmodSync(OPCODE2API_BIN, 0o755);
  log(`asset opencode2api ready (${OPCODE2API_SIZE} bytes sha=${sha.slice(0, 12)})`);
  return OPCODE2API_BIN;
}

async function ensureTemplateAssets(refresh = false) {
  if (o2aRollbackKeep && fs.existsSync(OPCODE2API_BIN)) {
    try { fs.chmodSync(OPCODE2API_BIN, 0o755); } catch {}
    return;
  }
  if (fs.existsSync(OPCODE2API_BIN) && !refresh) {
    try {
      await verifyGatewayBinary(OPCODE2API_BIN);
      try { fs.chmodSync(OPCODE2API_BIN, 0o755); } catch {}
      return;
    } catch (e) {
      log(`existing opencode2api is not the pinned build: ${e.message}`);
    }
  }

  const tmpRaw = `${OPCODE2API_BIN}.new-${process.pid}-${Date.now()}`;
  if (OPCODE2API_URL) {
    log(`downloading opencode2api raw mirror ${OPCODE2API_URL}`);
    await downloadToFile(OPCODE2API_URL, tmpRaw, OPCODE2API_SHA256, true);
    await installGatewayBinary(tmpRaw);
    return;
  }

  const tarPath = path.join(LOG_DIR, `.opencode2api-${process.pid}.tar.gz`);
  const extractDir = path.join(LOG_DIR, `.opencode2api-extract-${process.pid}`);
  try {
    log(`downloading opencode2api ${OPCODE2API_VERSION} ${OPCODE2API_TAR_URL}`);
    await downloadToFile(OPCODE2API_TAR_URL, tarPath, OPCODE2API_TAR_SHA256, false);
    await fsp.rm(extractDir, { recursive: true, force: true });
    await fsp.mkdir(extractDir, { recursive: true });
    const code = await runCommand('tar', ['-xzf', tarPath, '-C', extractDir], {
      cwd: LOG_DIR,
      logFile: path.join(LOG_DIR, 'opencode2api-extract.log'),
      timeoutMs: 120000,
    });
    if (code !== 0) throw new Error(`tar extract exited ${code}`);
    const bin = await findExtractedBinary(extractDir);
    if (!bin) throw new Error('opencode2api binary not found in tarball');
    await fsp.copyFile(bin, tmpRaw);
    await installGatewayBinary(tmpRaw);
  } finally {
    await fsp.rm(tmpRaw, { force: true }).catch(() => {});
    await fsp.rm(tarPath, { force: true }).catch(() => {});
    await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
  }
}

function rollbackGatewayAsset() {
  const bak = `${OPCODE2API_BIN}.bak`;
  if (!fs.existsSync(bak)) return false;
  try {
    fs.rmSync(OPCODE2API_BIN, { force: true });
    fs.renameSync(bak, OPCODE2API_BIN);
    fs.chmodSync(OPCODE2API_BIN, 0o755);
    o2aRollbackKeep = true;
    log('restored opencode2api from .bak after a failed start');
    return true;
  } catch (e) {
    log('restore opencode2api failed:', e.message);
    return false;
  }
}

async function opencode2apiAssetState() {
  const out = {};
  try {
    if (fs.existsSync(OPCODE2API_BIN)) {
      const st = fs.statSync(OPCODE2API_BIN);
      out[OPCODE2API_NAME] = {
        exists: true,
        size: st.size,
        expectedSize: OPCODE2API_SIZE,
        mtime: st.mtime.toISOString(),
        sha256: await sha256FileCached(OPCODE2API_BIN),
        expectedSha256: OPCODE2API_SHA256,
        backup: fs.existsSync(`${OPCODE2API_BIN}.bak`),
      };
    } else {
      out[OPCODE2API_NAME] = { exists: false, expectedSize: OPCODE2API_SIZE };
    }
  } catch (e) {
    out[OPCODE2API_NAME] = { exists: false, error: e.message };
  }
  return out;
}

async function startGateway() {
  await prepareGatewayConfig();
  try { fs.chmodSync(OPCODE2API_BIN, 0o755); } catch {}
  const gatewayEnv = { ...process.env };
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']) {
    delete gatewayEnv[k];
  }
  gatewayEnv.NO_PROXY = '127.0.0.1,localhost';
  gatewayEnv.no_proxy = '127.0.0.1,localhost';
  state.runId = crypto.randomUUID();
  state.gatewayVersion = OPCODE2API_VERSION;
  state.gatewayReadyAt = 0;
  state.gateway = new Child(OPCODE2API_NAME, OPCODE2API_BIN, ['-config', OPCODE2API_CONFIG], {
    logFile: OPCODE2API_STDOUT_LOG,
    cwd: LOG_DIR,
    env: gatewayEnv,
  });
  state.gateway.start();
  state.startedAtGateway = Date.now();
}

function normalizeGatewayVersion(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  return s.startsWith('v') ? s : `v${s}`;
}

async function gatewayHealth() {  if (!state.gateway || !state.gateway.alive) return null;
  try {
    const r = await httpGetJson(ZEN_PORT, '/healthz', 3000);
    return { status: r.status, json: r.json, body: r.body };
  } catch {
    return null;
  }
}

async function waitGatewayReady(timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no attempt';
  while (Date.now() < deadline) {
    if (state.gateway && state.gateway.exited) {
      log('opencode2api exited before becoming ready');
      return null;
    }
    try {
      const r = await httpGetJson(ZEN_PORT, '/healthz', 3000);
      last = `http ${r.status} ${String(r.body || '').slice(0, 120)}`;
      if (r.status === 200) {
        state.gatewayReadyAt = Date.now();
        log(`opencode2api /healthz ready (${r.body ? r.body.slice(0, 120) : 'ok'})`);
        return r.json || { status: 'ready' };
      }
    } catch (e) {
      last = e.message;
    }
    await sleep(1000);
  }
  log(`opencode2api /healthz timeout: ${last}`);
  return null;
}

// opencode2api /healthz does not expose the WARP exit. The gateway logs
// `OpenCode WARP/ipv6 egress <name> ready at <addr>`; the latest one is the
// live egress. A missing line means null, never the host's own address.
const EGRESS_LINE_RE = /OpenCode WARP\/([A-Za-z0-9._-]+) egress ([^\s"]+) ready at ([0-9A-Fa-f:.]+)/g;
let egressCache = { sig: '', value: null };

async function readTailText(file, maxBytes = 262144) {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile() || st.size <= 0) return '';
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const fd = await fsp.open(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      await fd.read(buf, 0, len, start);
      return buf.toString('utf8');
    } finally {
      await fd.close();
    }
  } catch {
    return '';
  }
}

async function fileSignature(file) {
  try {
    const st = await fsp.stat(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0';
  }
}

async function readEgressFromLog() {
  const files = [
    `${OPCODE2API_LOG}.1`,
    OPCODE2API_LOG,
    `${OPCODE2API_STDOUT_LOG}.1`,
    OPCODE2API_STDOUT_LOG,
  ];
  const sig = (await Promise.all(files.map(fileSignature))).join('|');
  if (egressCache.sig === sig && egressCache.value) return egressCache.value;
  let last = null;
  for (const f of files) {
    const text = await readTailText(f);
    if (!text) continue;
    EGRESS_LINE_RE.lastIndex = 0;
    let m;
    while ((m = EGRESS_LINE_RE.exec(text))) {
      last = { stack: m[1], exit: m[2], addr: m[3] };
    }
  }
  const value = last
    ? {
      ip: last.addr.includes(':') ? '' : last.addr,
      ip6: last.addr.includes(':') ? last.addr : '',
      stack: last.stack,
      exit: last.exit,
      addr: last.addr,
    }
    : { ip: '', ip6: '', stack: '', exit: '', addr: '' };
  egressCache = { sig, value };
  return value;
}
