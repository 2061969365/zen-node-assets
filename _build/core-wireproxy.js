#!/usr/bin/env node
'use strict';

/*
 * zen-node single-file deployment (generated)
 *
 * Template: __TEMPLATE__
 * Version:  __VERSION__
 *
 * Deploy:
 *   1) Put this file on the host as index.js
 *   2) Set PORT (platform-provided), NODE_TOKEN, optional PUBLIC_URL
 *   3) node index.js
 *
 * Gateway: opencode2api (anonymous + in-process WARP), no external tunnel.
 *
 * Public:
 *   GET /healthz              platform liveness
 *   GET /health               gateway health (run_id / egress_ip / probe)
 *   /v1/*                     OpenAI-compatible data plane (SSE passthrough)
 *   GET /                     tiny status page
 *
 * Management (Bearer NODE_TOKEN):
 *   GET  /_zen/node/v1/manifest
 *   GET  /_zen/node/v1/status
 *   GET  /_zen/node/v1/logs?tail=200
 *   POST /_zen/node/v1/start
 *   POST /_zen/node/v1/stop
 *   POST /_zen/node/v1/restart
 *   POST /_zen/node/v1/rotate
 *   POST /_zen/node/v1/reload      re-check the release and swap changed binaries
 *   POST /_zen/node/v1/apply
 *   POST /_zen/node/v1/update      self-update from base64 or https URL
 *   POST /_zen/node/v1/rollback    restore index.js.bak
 */

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

// Keep idle socket buffers bounded; the default agent keeps up to 256 free
// sockets alive, which shows up as RSS on long-running small hosts.
http.globalAgent.maxSockets = 32;
http.globalAgent.maxFreeSockets = 4;
http.globalAgent.keepAliveMsecs = 1000;

const TEMPLATE = '__TEMPLATE__';
const VERSION = '__VERSION__';
const DEFAULT_NODE_ID = '__NODE_ID__';

// ---- config file ---------------------------------------------------------
// Many panels give you SFTP but no way to set environment variables. Read a
// plain `KEY=value` file so a token or a port can be configured by editing one
// file, no panel support required.
//
// Lookup order (first existing wins, values from it are applied):
//   ./.zen.env, ./.zen/config.env, $LOG_DIR/config.env
// Real environment variables always win over the file, so a panel that does
// support env vars keeps working and can still override.
function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    // Strip an inline comment only when it is preceded by whitespace.
    val = val.replace(/\s+#.*$/, '');
    out[key] = val;
  }
  return out;
}

function loadEnvFile() {
  const bootLogDir = path.resolve(process.env.LOG_DIR || '.zen');
  const candidates = [
    // next to index.js -- works no matter where the process is started from
    path.join(process.cwd(), '.zen.env'),
    path.join(bootLogDir, 'config.env'),
    // the default state dir, for a host that keeps LOG_DIR untouched
    path.resolve('.zen', 'config.env'),
  ];
  // De-duplicate while preserving order, so a repeated candidate cannot hide a
  // later one.
  const seen = new Set();
  const unique = candidates.filter((f) => {
    const k = path.resolve(f);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  for (const file of unique) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = parseEnvFile(fs.readFileSync(file, 'utf8'));
      let applied = 0;
      for (const [k, v] of Object.entries(parsed)) {
        if (process.env[k] != null && process.env[k] !== '') continue;
        process.env[k] = v;
        applied++;
      }
      return { file, applied, keys: Object.keys(parsed) };
    } catch {}
  }
  return null;
}

const ENV_FILE = loadEnvFile();

const env = process.env;
// PORT 是通用约定；Pterodactyl/KataBump 一类面板用 SERVER_PORT。
const PORT = Number(env.PORT || env.SERVER_PORT || env.P_SERVER_PORT || env.KATABUMP_PORT || 0);
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
  console.error('PORT is required: set PORT or SERVER_PORT to the platform-provided port');
  process.exit(1);
}

const NODE_ID = env.NODE_ID || DEFAULT_NODE_ID;

function distinctPort(value, exclude) {
  let p = Number(value);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) p = 18080;
  while (exclude.includes(p)) p = p >= 65000 ? p - 1 : p + 1;
  return p;
}

let ZEN_PORT = distinctPort(env.ZEN_PORT || 18081, [PORT]);
let PROBE_INTERVAL_SEC = Math.max(30, Number(env.PROBE_INTERVAL_SEC || 300));
// Startup readiness is the gateway's /healthz. The chat probe is evidence, not
// a repair loop: a 429 is recorded and left to opencode2api's WARP retries.
let BOOT_PROBE_TRIES = Math.max(0, Number(env.BOOT_PROBE_TRIES == null ? 3 : env.BOOT_PROBE_TRIES));
const BOOT_PROBE_TIMEOUT_SEC = Math.max(10, Number(env.BOOT_PROBE_TIMEOUT_SEC || 60));
const BOOT_PROBE_RETRY_SEC = Math.max(0, Number(env.BOOT_PROBE_RETRY_SEC == null ? 2 : env.BOOT_PROBE_RETRY_SEC));
// Periodic real-completion probe. 900 seconds by default; 0 disables it.
let PROBE_CHAT_INTERVAL_SEC = Math.max(0, Number(env.PROBE_CHAT_INTERVAL_SEC == null ? 900 : env.PROBE_CHAT_INTERVAL_SEC));
const HEARTBEAT_SEC = Math.max(0, Number(env.HEARTBEAT_SEC == null ? 300 : env.HEARTBEAT_SEC));
const PROBE_MODEL = String(env.PROBE_MODEL || 'deepseek-v4.1-flash-free');
const LOG_DIR = path.resolve(env.LOG_DIR || '.zen');
const ASSET_DIR = path.join(LOG_DIR, 'assets');
const SCRIPT_DIR = path.join(LOG_DIR, 'scripts');
const LOG_MAX_MB = Number(env.LOG_MAX_MB || 10);
const LOG_KEEP = Number(env.LOG_KEEP || 3);
const BOOT_ID = crypto.randomUUID();

// 固定默认管理口令，重启不变；多节点部署用 NODE_TOKEN 环境变量按节点覆盖。
const DEFAULT_NODE_TOKEN = '3f9a7c1e5b2d8460a1c9e7f3b5d28064e6a4c2f8d1b7e93a';
let NODE_TOKEN = String(env.NODE_TOKEN || DEFAULT_NODE_TOKEN).trim() || DEFAULT_NODE_TOKEN;
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.writeFileSync(path.join(LOG_DIR, 'node-token'), NODE_TOKEN + '\n', { mode: 0o600 });

function resolvePublicUrl() {
  const clean = (v) => String(v || '').replace(/\/+$/, '');
  if (env.PUBLIC_URL) return clean(env.PUBLIC_URL);
  if (env.RENDER_EXTERNAL_URL) return clean(env.RENDER_EXTERNAL_URL);
  if (env.RAILWAY_PUBLIC_DOMAIN) return 'https://' + clean(env.RAILWAY_PUBLIC_DOMAIN).replace(/^https?:\/\//, '');
  if (env.KOYEB_PUBLIC_DOMAIN) return 'https://' + clean(env.KOYEB_PUBLIC_DOMAIN).replace(/^https?:\/\//, '');
  if (env.FLY_APP_NAME) return 'https://' + env.FLY_APP_NAME + '.fly.dev';
  if (env.ZEABUR_WEB_URL) return clean(env.ZEABUR_WEB_URL);
  return '';
}
let PUBLIC_URL = resolvePublicUrl();

// Host learning: a request that reaches us already carries the host the client
// used, so the public address does not need to be configured by hand. Only an
// explicit PUBLIC_URL wins over what we observe. Ignored for loopback and bare
// IPs, which describe the panel's internal plumbing rather than the node.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '0.0.0.0', '::1', '[::1]']);
let learnedHost = '';

function hostFromRequest(req) {
  const raw = String(req.headers['x-forwarded-host'] || req.headers['host'] || '').split(',')[0].trim();
  if (!raw) return '';
  const host = raw.replace(/:\d+$/, '').toLowerCase();
  if (!host || LOOPBACK_HOSTS.has(host)) return '';
  if (/^[0-9.]+$/.test(host) || host.includes(':')) return ''; // bare IPv4/IPv6
  return host;
}

// Templates override this to republish links once the host is known.
let onPublicUrlLearned = null;

// Adopt the observed host unless the operator pinned PUBLIC_URL.
function learnHost(req) {
  if (env.PUBLIC_URL || !req) return;
  if (PUBLIC_URL) return;
  const host = hostFromRequest(req);
  if (!host || host === learnedHost) return;
  learnedHost = host;
  // Behind a TLS terminator the client spoke https even though we listen plain.
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  PUBLIC_URL = `${proto === 'https' || req.socket && req.socket.encrypted ? 'https' : 'http'}://${host}`;
  log(`public url learned from request: ${PUBLIC_URL}`);
  state.learnedPublicUrl = PUBLIC_URL;
  if (typeof onPublicUrlLearned === 'function') {
    try { onPublicUrlLearned(PUBLIC_URL); } catch (e) { log('public url hook failed:', e.message); }
  }
}


const LOG_FILE = path.join(LOG_DIR, 'node.log');
const ring = [];
let logBytes = 0;
let logOps = 0;

function redact(line) {
  let s = String(line);
  // Only redact tokens long enough not to shred every word in the log
  // (a 1-2 char token would otherwise rewrite most of the message).
  if (NODE_TOKEN && NODE_TOKEN.length >= 8) s = s.split(NODE_TOKEN).join('***');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]+/gi, '$1***');
  s = s.replace(/(private_key|PrivateKey|privatekey)(["'\s:=]+)[^\s"',]+/g, '$1$2***');
  return s;
}

function rotateLog() {
  try {
    if (fs.statSync(LOG_FILE).size <= LOG_MAX_MB * 1024 * 1024) return;
    for (let i = LOG_KEEP - 1; i >= 1; i--) {
      const a = `${LOG_FILE}.${i}`;
      const b = `${LOG_FILE}.${i + 1}`;
      if (fs.existsSync(a)) fs.renameSync(a, b);
    }
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {}
}

// 子进程日志（opencode2api/命令输出）不受 node.log 轮转覆盖，
// 这里定期按大小截断并按天数清理，避免长期运行把磁盘写满。
const LOG_SWEEP_INTERVAL_SEC = Math.max(60, Number(env.LOG_SWEEP_INTERVAL_SEC || 600));
const LOG_CHILD_MAX_MB = Math.max(1, Number(env.LOG_CHILD_MAX_MB || LOG_MAX_MB));
const LOG_MAX_AGE_DAYS = Math.max(0, Number(env.LOG_MAX_AGE_DAYS || 7));
let lastLogSweepAt = 0;
let logSweepTimer = null;

function sweepLogs() {
  const maxBytes = LOG_CHILD_MAX_MB * 1024 * 1024;
  const maxAgeMs = LOG_MAX_AGE_DAYS * 86400000;
  let names;
  try { names = fs.readdirSync(LOG_DIR); } catch { return; }
  const now = Date.now();
  let trimmed = 0;
  let removed = 0;
  for (const name of names) {
    if (name === 'node.log' || !/\.log(\.\d+)?$/.test(name)) continue;
    const p = path.join(LOG_DIR, name);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    if (maxAgeMs > 0 && now - st.mtimeMs > maxAgeMs) {
      try { fs.unlinkSync(p); removed++; } catch {}
      continue;
    }
    if (st.size <= maxBytes) continue;
    try {
      const keep = Math.min(st.size, 128 * 1024);
      const fd = fs.openSync(p, 'r');
      const buf = Buffer.alloc(keep);
      try { fs.readSync(fd, buf, 0, keep, st.size - keep); } finally { fs.closeSync(fd); }
      fs.writeFileSync(p, `--- truncated ${new Date().toISOString()} was=${st.size}B ---\n` + buf.toString('utf8'));
      trimmed++;
    } catch {
      try { fs.truncateSync(p, 0); trimmed++; } catch {}
    }
  }
  lastLogSweepAt = now;
  if (trimmed || removed) log(`logs swept: trimmed=${trimmed} removed=${removed}`);
}

function startLogSweeper() {
  if (logSweepTimer) return;
  sweepLogs();
  logSweepTimer = setInterval(sweepLogs, LOG_SWEEP_INTERVAL_SEC * 1000);
  if (logSweepTimer.unref) logSweepTimer.unref();
}

function log(...args) {
  const line = `${new Date().toISOString()} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  const safe = redact(line);
  console.log(safe);
  ring.push(safe);
  if (ring.length > 200) ring.shift();
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, safe + '\n');
    logBytes += safe.length + 1;
    if (++logOps % 50 === 0 && logBytes > LOG_MAX_MB * 1024 * 1024) {
      logBytes = 0;
      rotateLog();
    }
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Use the core http/https modules instead of the global fetch (undici).
// undici costs ~5MB RSS and is only needed for a handful of asset downloads.
function openDownload(url, timeoutMs, redirects = 5) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? require('https') : http;
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'user-agent': `zen-node/${VERSION}`, 'accept-encoding': 'identity' },
      timeout: timeoutMs,
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location && redirects > 0) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, url).toString(); } catch { reject(new Error(`bad redirect from ${url}`)); return; }
        resolve(openDownload(next, timeoutMs, redirects - 1));
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        reject(new Error(`GET ${url} -> ${code}`));
        return;
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error(`GET ${url} timeout`)));
    req.on('error', reject);
    req.end();
  });
}

async function fetchBuffer(url, timeoutMs = 180000) {
  const res = await openDownload(url, timeoutMs);
  const chunks = [];
  try {
    for await (const chunk of res) chunks.push(chunk);
  } catch (e) {
    res.destroy();
    throw e;
  }
  return Buffer.concat(chunks);
}

async function fetchText(url, timeoutMs = 30000) {
  return (await fetchBuffer(url, timeoutMs)).toString('utf8');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// Hashing the gateway binary on every /status would be wasteful; the file only
// changes when mtime or size changes.
const shaCache = new Map();
async function sha256FileCached(file) {
  const st = fs.statSync(file);
  const hit = shaCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.sha;
  const sha = await sha256File(file);
  shaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, sha });
  return sha;
}

async function downloadToFile(url, dest, want, executable) {
  const res = await openDownload(url, 600000);
  const tmp = `${dest}.part-${process.pid}-${Date.now()}`;
  const hash = crypto.createHash('sha256');
  const hasher = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(
      res,
      hasher,
      fs.createWriteStream(tmp, { mode: executable ? 0o755 : 0o644 }),
    );
    const got = hash.digest('hex');
    if (want && got !== want) {
      throw new Error(`checksum mismatch for ${path.basename(dest)}: got ${got} want ${want}`);
    }
    await fsp.rename(tmp, dest);
    if (executable) fs.chmodSync(dest, 0o755);
    return { bytes: fs.statSync(dest).size, sha: got };
  } catch (e) {
    try { await fsp.rm(tmp, { force: true }); } catch {}
    throw e;
  }
}

function runCommand(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const logPath = opts.logFile || path.join(LOG_DIR, 'command.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const fd = fs.openSync(logPath, 'a');
    let p;
    try {
      p = spawn(cmd, args, {
        cwd: opts.cwd || LOG_DIR,
        env: opts.env || process.env,
        stdio: ['ignore', fd, fd],
      });
    } catch (e) {
      try { fs.closeSync(fd); } catch {}
      log(`command ${cmd} spawn failed: ${e.message}`);
      resolve(1);
      return;
    }
    try { fs.closeSync(fd); } catch {}
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      resolve(code == null ? 1 : code);
    };
    let timer = null;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        log(`command ${cmd} timeout after ${opts.timeoutMs}ms`);
        try { p.kill('SIGKILL'); } catch {}
      }, opts.timeoutMs);
    }
    p.on('exit', (code) => {
      if (timer) clearTimeout(timer);
      done(code);
    });
    p.on('error', (err) => {
      if (timer) clearTimeout(timer);
      log(`command ${cmd} error: ${err.message}`);
      done(1);
    });
  });
}

class Child {
  constructor(name, cmd, args, opts = {}) {
    this.name = name;
    this.cmd = cmd;
    this.args = args;
    this.opts = opts;
    this.proc = null;
    this.exited = false;
    this.exitInfo = null;
  }

  start() {
    if (this.proc) return;
    this.exited = false;
    this.exitInfo = null;
    const logPath = this.opts.logFile || path.join(LOG_DIR, `${this.name}.log`);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const fd = fs.openSync(logPath, 'a');
    try {
      this.proc = spawn(this.cmd, this.args, {
        cwd: this.opts.cwd || LOG_DIR,
        env: this.opts.env || process.env,
        stdio: ['ignore', fd, fd],
      });
    } catch (e) {
      try { fs.closeSync(fd); } catch {}
      log(`${this.name} spawn failed: ${e.message}`);
      this.exited = true;
      return;
    }
    try { fs.closeSync(fd); } catch {}
    this.proc.on('exit', (code, signal) => {
      this.exited = true;
      this.exitInfo = { code, signal };
      log(`${this.name} exited code=${code} signal=${signal}`);
    });
    this.proc.on('error', (err) => {
      this.exited = true;
      log(`${this.name} error: ${err.message}`);
    });
    log(`${this.name} started pid=${this.proc.pid}`);
  }

  async stop(timeoutMs = 10000) {
    if (!this.proc || this.exited) {
      this.proc = null;
      return;
    }
    const p = this.proc;
    try { p.kill('SIGTERM'); } catch {}
    const deadline = Date.now() + timeoutMs;
    while (!this.exited && Date.now() < deadline) await sleep(200);
    if (!this.exited) {
      try { p.kill('SIGKILL'); } catch {}
      await sleep(500);
    }
    this.proc = null;
  }

  get pid() {
    return this.proc && !this.exited ? this.proc.pid : 0;
  }

  get alive() {
    return !!this.proc && !this.exited;
  }
}

function httpGetJson(port, pathname, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: data ? JSON.parse(data) : null, body: data });
        } catch {
          resolve({ status: res.statusCode, json: null, body: data });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function httpPostJson(port, pathname, body, timeoutMs = 60000, authorization = '') {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
        authorization: authorization || `Bearer ${LOCAL_KEY}`,
        'user-agent': `zen-node/${VERSION}`,
      },
      timeout: timeoutMs,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

async function probeChat() {
  const body = JSON.stringify({
    model: PROBE_MODEL,
    messages: [{ role: 'user', content: '只回复 ok' }],
    max_tokens: 8,
    stream: true,
  });
  return httpPostJson(
    ZEN_PORT,
    '/v1/chat/completions',
    body,
    BOOT_PROBE_TIMEOUT_SEC * 1000,
    `Bearer ${LOCAL_KEY}`,
  );
}

// A 200 alone proves nothing: the gateway can answer with an error envelope or
// an empty stream. Only a choices array is evidence of a real completion.
function probeBodyLooksLikeCompletion(text) {
  return /"choices"\s*:/.test(String(text || ''));
}

function probeBodySnippet(text) {
  return String(text || '').slice(0, 160);
}

function recordProbe(context, status, ok, extra) {
  const e = extra || {};
  state.lastProbeAt = Date.now();
  state.lastProbe = {
    at: new Date(state.lastProbeAt).toISOString(),
    context,
    status: Number(status) || 0,
    ok: !!ok,
    fake: !ok && Number(status) === 200,
    attempt: Number(e.attempt) || 0,
    latencyMs: Number(e.latencyMs) || 0,
    body: probeBodySnippet(e.body),
  };
}

let probeInFlight = false;
// Probe only. A 429 is recorded and left alone: opencode2api owns WARP exit
// selection and retry, and the node must not rotate exits, restart the gateway
// or clear any session in response.
async function probeChatWithRecovery(context) {
  if (probeInFlight) {
    log(`probe (${context}) skipped: another probe is in flight`);
    return false;
  }
  probeInFlight = true;
  const periodic = context === 'periodic';
  const tries = periodic ? 1 : Math.max(1, BOOT_PROBE_TRIES);
  try {
    let attempt = 0;
    let lastStatus = 0;
    let lastLatencyMs = 0;
    let lastBody = '';
    for (attempt = 1; attempt <= tries; attempt++) {
      const startedAt = Date.now();
      let r = null;
      let err = null;
      try {
        r = await probeChat();
      } catch (e) {
        err = e;
      }
      lastLatencyMs = Date.now() - startedAt;
      lastStatus = r ? r.status : 0;
      lastBody = r ? String(r.body || '') : String((err && err.message) || 'probe error');
      if (lastStatus === 200 && probeBodyLooksLikeCompletion(lastBody)) {
        recordProbe(context, 200, true, { attempt, latencyMs: lastLatencyMs });
        log(`probe (${context}) #${attempt}/${tries} -> 200 real completion ${lastLatencyMs}ms`);
        return true;
      }
      if (lastStatus === 200) {
        log(`probe (${context}) #${attempt}/${tries} -> fake 200 without choices: ${probeBodySnippet(lastBody)}`);
      } else if (lastStatus === 429) {
        log(`probe (${context}) #${attempt}/${tries} -> 429 (recorded; WARP retry belongs to opencode2api)`);
      } else {
        log(`probe (${context}) #${attempt}/${tries} -> ${lastStatus} ${probeBodySnippet(lastBody)}`);
      }
      if (attempt < tries && BOOT_PROBE_RETRY_SEC > 0) await sleep(BOOT_PROBE_RETRY_SEC * 1000);
    }
    recordProbe(context, lastStatus, false, { attempt, latencyMs: lastLatencyMs, body: lastBody });
    log(`probe (${context}) failed after ${attempt} attempt(s): status=${lastStatus} ${probeBodySnippet(lastBody)}`);
    return false;
  } finally {
    probeInFlight = false;
  }
}

const state = {
  phase: 'starting',
  startedAt: Date.now(),
  startedAtGateway: 0,
  gatewayReadyAt: 0,
  lastError: '',
  gateway: null,
  gatewayHealth: null,
  gatewayVersion: '',
  runId: '',
  lastProbe: null,
  lastProbeAt: 0,
  rotateInFlight: false,
  lastBootstrapAt: 0,
  updating: false,
  restarting: false,
};

let bootstrapInFlight = false;
let binaryRollbackInFlight = false;

// Snapshot the asset directory: the pinned opencode2api build is the only
// binary this template fetches, and /reload reports when it changed.
function dirSnapshot(dir) {
  const out = new Map();
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.bak') || f.includes('.part-')) continue;
      try {
        const st = fs.statSync(path.join(dir, f));
        out.set(f, `${st.mtimeMs}:${st.size}`);
      } catch {}
    }
  } catch {}
  return out;
}

function snapshotAssets() {
  const m = dirSnapshot(ASSET_DIR);
  for (const [k, v] of dirSnapshot(SCRIPT_DIR)) {
    if (!m.has(k)) m.set(k, v);
  }
  return m;
}

function diffAssets(before, after) {
  const changed = [];
  for (const [name, sig] of after) {
    if (before.get(name) !== sig) changed.push(name);
  }
  return changed;
}

async function prepareAssets(refresh = false) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(ASSET_DIR, { recursive: true });
  // A forced check re-downloads and re-verifies the pinned gateway build.
  const before = snapshotAssets();
  await ensureTemplateAssets(refresh);
  return { changed: diffAssets(before, snapshotAssets()) };
}

async function startAll(carriedAssetChanges = []) {
  if (bootstrapInFlight) return;
  bootstrapInFlight = true;
  let assetChanges = Array.isArray(carriedAssetChanges) ? carriedAssetChanges : [];
  let stage = 'prepare';
  state.lastBootstrapAt = Date.now();
  state.phase = 'starting';
  state.lastError = '';
  try {
    // Fetch and verify before touching the running gateway. A failed download
    // must not take a working node down, and replacing a binary under a running
    // process is safe because the process keeps its own inode.
    const prepared = await prepareAssets();
    assetChanges = prepared.changed.length ? prepared.changed : carriedAssetChanges;
    state.lastBinaryCheck = new Date().toISOString();
    if (assetChanges.length) {
      state.lastBinaryUpdate = { at: new Date().toISOString(), changed: assetChanges };
      log(`binaries updated: ${assetChanges.join(',')}`);
    }
    stage = 'stop';
    if (state.gateway) {
      await state.gateway.stop();
      state.gateway = null;
    }
    stage = 'start';
    await startGateway();
    stage = 'health';
    const health = await waitGatewayReady(240000);
    if (!health) throw new Error('opencode2api /healthz not ready');
    state.gatewayHealth = health;
    state.gatewayVersion = normalizeGatewayVersion(health.version) || state.gatewayVersion;
    stage = 'probe';
    if (BOOT_PROBE_TRIES > 0) {
      // Non-fatal evidence only. A 429 stays in probe.ok=false; the gateway is
      // already ready and its WARP retry policy owns the next attempt.
      const ok = await probeChatWithRecovery('boot');
      if (!ok) log('boot probe failed; gateway stays up with probe.ok=false');
    }
    state.phase = 'running';
    const eg = await readEgressFromLog();
    log(`running template=${TEMPLATE} node=${NODE_ID} gateway=opencode2api/${state.gatewayVersion} egress=${eg.addr || 'none'} run=${state.runId}`);
  } catch (e) {
    state.phase = 'error';
    state.lastError = e.message;
    log('start failed:', e.message);
    // A failed gateway start is the only case where the previous binary is
    // worth restoring. Probe/quota failures never roll the binary back.
    if (!binaryRollbackInFlight && (stage === 'start' || stage === 'health')
      && assetChanges.includes(OPCODE2API_NAME) && rollbackGatewayAsset()) {
      binaryRollbackInFlight = true;
      log('rolled back opencode2api to the previous binary; retrying');
      bootstrapInFlight = false;
      try {
        return await startAll();
      } finally {
        binaryRollbackInFlight = false;
      }
    }
    throw e;
  } finally {
    bootstrapInFlight = false;
  }
}

async function stopAll() {
  state.phase = 'stopped';
  const gw = state.gateway;
  if (gw) {
    await gw.stop();
    if (state.gateway === gw) state.gateway = null;
  }
  if (!state.gateway) state.gatewayHealth = null;
}

async function restartAll(carriedAssetChanges) {
  await stopAll();
  await startAll(carriedAssetChanges);
}

// Manual binary refresh: re-download and re-verify the pinned opencode2api
// build, then restart it. The self-update path still only replaces index.js.
let maintenanceInFlight = false;
let reloadInFlight = false;
async function reloadBinaries() {
  if (reloadInFlight) return;
  if (state.rotateInFlight) {
    log('binary reload skipped: rotate in progress');
    return;
  }
  reloadInFlight = true;
  try {
    log('binary reload requested');
    binaryRollbackInFlight = false;
    o2aRollbackKeep = false;
    const prepared = await prepareAssets(true);
    await restartAll(prepared.changed);
    log(`binary reload finished: phase=${state.phase} changed=${prepared.changed.join(',') || 'none'}`);
  } catch (e) {
    state.lastError = `binary reload failed: ${e.message}`;
    log(`binary reload failed: ${e.message}`);
    throw e;
  } finally {
    reloadInFlight = false;
  }
}

async function restartGatewayOnly() {
  if (state.gateway) await state.gateway.stop();
  await startGateway();
  const health = await waitGatewayReady(240000);
  if (health) {
    state.gatewayHealth = health;
    state.gatewayVersion = normalizeGatewayVersion(health.version) || state.gatewayVersion;
  }
}

// Rotate only restarts the gateway: a fresh process re-initializes the
// in-process WARP pool. No egress swap, no session clearing, no outer 429
// recovery happens here.
async function rotate(reason = 'manual') {
  if (state.rotateInFlight) return;
  if (reloadInFlight) {
    log('rotate skipped: binary reload in progress');
    return;
  }
  if (bootstrapInFlight) {
    log('rotate skipped: bootstrap in progress');
    return;
  }
  state.rotateInFlight = true;
  try {
    log(`rotate start reason=${reason} (restart opencode2api)`);
    if (state.gateway) await state.gateway.stop();
    await startGateway();
    const health = await waitGatewayReady(240000);
    if (!health) throw new Error('opencode2api /healthz not ready after rotate');
    state.gatewayHealth = health;
    state.gatewayVersion = normalizeGatewayVersion(health.version) || state.gatewayVersion;
    const eg = await readEgressFromLog();
    log(`rotate done reason=${reason} egress=${eg.addr || 'none'}`);
    if (!(await probeChatWithRecovery('rotate'))) {
      state.lastError = 'chat probe after rotate failed';
      log('rotate: chat probe after rotate failed (gateway restart kept)');
    }
  } catch (e) {
    state.lastError = e.message;
    log('rotate failed:', e.message);
  } finally {
    state.rotateInFlight = false;
  }
}

let watchdogTimer = null;
let gwFails = 0;
let egressFails = 0;

// Heartbeat: one line every HEARTBEAT_SEC so a silent log means a dead node
// rather than a healthy idle one. Cheap: no network, no child spawn.
let heartbeatTimer = null;
let lastHeartbeatAt = 0;
async function heartbeatLine() {
  const now = Date.now();
  lastHeartbeatAt = now;
  const up = Math.round((now - state.startedAt) / 1000);
  const eg = await readEgressFromLog();
  log(`heartbeat phase=${state.phase} up=${up}s gateway=${state.gatewayVersion || 'opencode2api'} `
    + `egress=${eg.addr || 'none'} run=${state.runId || 'none'}`);
}

function startHeartbeat() {
  if (heartbeatTimer || HEARTBEAT_SEC <= 0) return;
  // One line immediately so the log proves liveness from the very first second
  // instead of staying silent for the whole first interval.
  heartbeatLine().catch(() => {});
  heartbeatTimer = setInterval(() => {
    if (Date.now() - lastHeartbeatAt < HEARTBEAT_SEC * 1000) return;
    heartbeatLine().catch(() => {});
  }, Math.min(60000, HEARTBEAT_SEC * 1000));
  if (heartbeatTimer.unref) heartbeatTimer.unref();
}

// The watchdog only keeps the gateway process alive and records a periodic
// probe. It never rotates WARP or reacts to a 429: those are opencode2api's.
function startWatchdog() {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(async () => {
    if (state.rotateInFlight || bootstrapInFlight || reloadInFlight) return;
    if (state.phase === 'error' && Date.now() - state.lastBootstrapAt > 60000) {
      log('watchdog: retrying bootstrap after error');
      startAll().catch((e) => log('retry failed:', e.message));
      return;
    }
    if (state.phase !== 'running') return;

    if (!state.gateway || !state.gateway.alive) {
      gwFails++;
      log(`watchdog: gateway process missing ${gwFails}/3`);
      if (gwFails >= 3) {
        gwFails = 0;
        await restartGatewayOnly();
      }
      return;
    }

    const h = await gatewayHealth();
    if (!h || h.status !== 200) {
      gwFails++;
      log(`watchdog: gateway /healthz fail ${gwFails}/3`);
      if (gwFails >= 3) {
        gwFails = 0;
        await restartGatewayOnly();
      }
    } else {
      gwFails = 0;
      state.gatewayHealth = h.json || { status: 'ready' };
      state.gatewayVersion = (h.json && h.json.version) || state.gatewayVersion;
    }

    if (PROBE_CHAT_INTERVAL_SEC > 0 && state.phase === 'running'
      && !state.rotateInFlight && !bootstrapInFlight && !reloadInFlight
      && Date.now() - (state.lastProbeAt || state.startedAtGateway || state.startedAt) >= PROBE_CHAT_INTERVAL_SEC * 1000) {
      // Hold the same flag the control endpoints check, so a manual /rotate or
      // /stop answers 409 instead of racing the probe.
      state.rotateInFlight = true;
      try {
        if (state.phase === 'running') await probeChatWithRecovery('periodic');
      } finally {
        state.rotateInFlight = false;
      }
    }
  }, 15000);
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function authOk(req) {
  if (!NODE_TOKEN) return false;
  const h = String(req.headers['authorization'] || '');
  const t = String(req.headers['x-zen-node-token'] || '');
  const got = h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : t;
  const a = Buffer.from(got);
  const b = Buffer.from(NODE_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readJson(req, limit = 65536) {
  return new Promise((resolve) => {
    let data = '';
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        req.destroy();
        resolve(null);
        return;
      }
      data += c;
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function manifest() {
  return {
    apiVersion: '1',
    kind: 'zen-node',
    nodeId: NODE_ID,
    templateType: TEMPLATE,
    version: VERSION,
    publicUrl: PUBLIC_URL,
    capabilities: ['start', 'stop', 'restart', 'rotate', 'reload', 'logs', 'update', 'rollback'],
    update: { protocol: '1', maxBytes: UPDATE_MAX_BYTES, restartModes: ['exec', 'exit', 'crash'] },
    healthPath: '/health',
    dataPath: '/v1',
    engine: 'opencode2api',
    gatewayVersion: state.gatewayVersion || OPCODE2API_VERSION,
    anonymous: true,
    warp: 'builtin',
    probe: state.lastProbe || null,
    probeChatIntervalSec: PROBE_CHAT_INTERVAL_SEC,
    egressProbeIntervalSec: PROBE_INTERVAL_SEC,
  };
}

function readRssBytes(pid) {
  try {
    const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').trim().split(/\s+/);
    return Number(statm[1]) * 4096;
  } catch {
    return 0;
  }
}

function procSelfInfo() {
  const out = {};
  try {
    const s = fs.readFileSync('/proc/self/status', 'utf8');
    for (const line of s.split('\n')) {
      const m = line.match(/^(VmRSS|VmHWM|VmSize|RssAnon|RssFile|RssShmem|Threads):\s+(\d+)(?:\s+kB)?/);
      if (m) out[m[1]] = Number(m[2]) * (m[1] === 'Threads' ? 1 : 1024);
    }
  } catch {}
  try {
    const s = fs.readFileSync('/proc/self/smaps_rollup', 'utf8');
    for (const line of s.split('\n')) {
      const m = line.match(/^(Rss|Pss|Shared_Clean|Shared_Dirty|Private_Clean|Private_Dirty|Anonymous|Swap):\s+(\d+)\s+kB/);
      if (m) out[m[1]] = Number(m[2]) * 1024;
    }
  } catch {}
  try {
    for (const sp of require('v8').getHeapSpaceStatistics()) {
      if (sp.space_name === 'code_space') out.CodeSpace = sp.space_size;
    }
  } catch {}
  return out;
}

function memInfo() {
  const mu = process.memoryUsage();
  const children = {};
  for (const [name, child] of Object.entries({ gateway: state.gateway })) {
    if (child && child.proc && child.proc.pid) children[name] = readRssBytes(child.proc.pid);
  }
  return {
    rssBytes: mu.rss,
    heapUsedBytes: mu.heapUsed,
    heapTotalBytes: mu.heapTotal,
    externalBytes: mu.external,
    node: process.version,
    proc: procSelfInfo(),
    children,
  };
}

async function status() {
  const h = await gatewayHealth().catch(() => null);
  const gateway = h && h.status === 200 ? h.json : null;
  const eg = await readEgressFromLog();
  return {
    state: state.phase,
    pid: state.gateway ? state.gateway.pid : 0,
    uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
    runId: state.runId || '',
    egressIp: eg.ip || '',
    egressIp6: eg.ip6 || '',
    egress: {
      source: 'opencode2api-log',
      stack: eg.stack || '',
      exit: eg.exit || '',
      addr: eg.addr || '',
    },
    templateType: TEMPLATE,
    version: VERSION,
    engine: 'opencode2api',
    gatewayVersion: state.gatewayVersion || '',
    lastError: state.lastError,
    logs: {
      lastSweepAt: lastLogSweepAt ? new Date(lastLogSweepAt).toISOString() : '',
      sweepIntervalSec: LOG_SWEEP_INTERVAL_SEC,
      childMaxMB: LOG_CHILD_MAX_MB,
      maxAgeDays: LOG_MAX_AGE_DAYS,
    },
    mem: memInfo(),
    gateway,
    config: {
      file: ENV_FILE ? ENV_FILE.file : '',
      keys: ENV_FILE ? ENV_FILE.keys : [],
      configEnvExists: fs.existsSync(path.join(LOG_DIR, 'config.env')),
      gatewayConfig: OPCODE2API_CONFIG,
    },
    update: state.lastBinaryUpdate || null,
    lastBinaryCheck: state.lastBinaryCheck || null,
    binaries: await opencode2apiAssetState(),
    probe: state.lastProbe || null,
  };
}

async function handleControl(req, res, u) {
  if (!authOk(req)) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }
  const p = u.pathname.slice('/_zen/node/v1'.length) || '/';
  try {
    if (state.updating && req.method === 'POST' && p !== '/update') {
      return json(res, 409, { error: 'update in progress' });
    }
    if (req.method === 'GET' && p === '/manifest') return json(res, 200, manifest());
    if (req.method === 'GET' && p === '/status') return json(res, 200, await status());
    if (req.method === 'POST' && p === '/reload') {
      if (maintenanceInFlight || bootstrapInFlight || reloadInFlight || state.rotateInFlight) {
        return json(res, 409, { error: 'busy' });
      }
      reloadBinaries().catch((e) => log('reload error:', e.message));
      return json(res, 202, {
        ok: true,
        note: 'checking the release for newer binaries; see /status update and binaries',
      });
    }
    if (req.method === 'GET' && p === '/logs') {
      const tail = Math.min(1000, Math.max(1, Number(u.searchParams.get('tail') || 200)));
      return json(res, 200, { lines: ring.slice(-tail) });
    }
    if (req.method === 'POST' && p === '/start') {
      if (maintenanceInFlight || bootstrapInFlight || reloadInFlight || state.rotateInFlight
        || state.phase === 'running' || state.phase === 'starting') {
        return json(res, 409, { error: 'already running' });
      }
      maintenanceInFlight = true;
      startAll()
        .catch((e) => log('start error:', e.message))
        .finally(() => { maintenanceInFlight = false; });
      return json(res, 202, { ok: true });
    }
    if (req.method === 'POST' && p === '/stop') {
      // A stop that lands during a reload or rotate would answer 202 and then
      // be undone by the restart those operations perform.
      if (maintenanceInFlight || bootstrapInFlight || reloadInFlight || state.rotateInFlight) {
        return json(res, 409, { error: 'busy' });
      }
      maintenanceInFlight = true;
      stopAll()
        .catch((e) => log('stop error:', e.message))
        .finally(() => { maintenanceInFlight = false; });
      return json(res, 202, { ok: true });
    }
    if (req.method === 'POST' && p === '/restart') {
      // startAll() returns immediately while bootstrapInFlight is set, so a
      // restart during a boot would stop the gateway and never start it again.
      // maintenanceInFlight also covers the stopAll() window, before startAll()
      // has set bootstrapInFlight.
      if (maintenanceInFlight || bootstrapInFlight || state.rotateInFlight || reloadInFlight) {
        return json(res, 409, { error: 'busy' });
      }
      maintenanceInFlight = true;
      restartAll()
        .catch((e) => log('restart error:', e.message))
        .finally(() => { maintenanceInFlight = false; });
      return json(res, 202, { ok: true });
    }
    if (req.method === 'POST' && p === '/rotate') {
      if (maintenanceInFlight || bootstrapInFlight || state.rotateInFlight || reloadInFlight) {
        return json(res, 409, { error: 'busy' });
      }
      maintenanceInFlight = true;
      rotate('manual')
        .catch((e) => log('rotate error:', e.message))
        .finally(() => { maintenanceInFlight = false; });
      return json(res, 202, { ok: true });
    }
    if (req.method === 'POST' && p === '/update') return handleUpdate(req, res);
    if (req.method === 'POST' && p === '/rollback') return handleRollback(req, res);
    if (req.method === 'POST' && p === '/apply') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad json' });
      if (body.PROBE_INTERVAL_SEC != null) PROBE_INTERVAL_SEC = Math.max(30, Number(body.PROBE_INTERVAL_SEC) || 300);
      if (body.PROBE_CHAT_INTERVAL_SEC != null) PROBE_CHAT_INTERVAL_SEC = Math.max(0, Number(body.PROBE_CHAT_INTERVAL_SEC) || 0);
      if (body.BOOT_PROBE_TRIES != null) BOOT_PROBE_TRIES = Math.max(0, Number(body.BOOT_PROBE_TRIES) || 0);
      return json(res, 202, {
        ok: true,
        probeIntervalSec: PROBE_INTERVAL_SEC,
        probeChatIntervalSec: PROBE_CHAT_INTERVAL_SEC,
        bootProbeTries: BOOT_PROBE_TRIES,
      });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
}

function proxyToGateway(req, res, timeoutMs) {
  if (!state.gateway || !state.gateway.alive) {
    json(res, 503, { status: 'starting', error: 'gateway not ready' });
    return;
  }
  const headers = { ...req.headers };
  for (const h of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']) {
    delete headers[h];
  }
  headers.host = `127.0.0.1:${ZEN_PORT}`;
  // The node keeps its public contract (clients may omit a key); the gateway
  // only ever sees its local key, and a client-supplied header is overridden.
  headers.authorization = `Bearer ${LOCAL_KEY}`;
  delete headers['x-api-key'];
  const p = http.request({
    host: '127.0.0.1',
    port: ZEN_PORT,
    method: req.method,
    path: req.url,
    headers,
  }, (pr) => {
    const outHeaders = { ...pr.headers };
    for (const h of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']) {
      delete outHeaders[h];
    }
    res.writeHead(pr.statusCode || 502, outHeaders);
    pr.pipe(res);
  });
  p.on('error', (err) => {
    if (!res.headersSent) json(res, 502, { error: 'bad gateway', detail: err.message });
    else res.destroy();
  });
  if (timeoutMs > 0) p.setTimeout(timeoutMs, () => p.destroy(new Error('upstream timeout')));
  res.on('close', () => {
    if (!res.writableEnded) p.destroy();
  });
  req.pipe(p);
}

function statusPage(req, res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>zen-node ${TEMPLATE}</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#0b0d10;color:#e6edf3;margin:0;padding:32px}
main{max-width:760px;margin:0 auto}h1{font-size:22px;margin:0 0 8px}
p{color:#8b949e;margin:0 0 20px}code{color:#7ee787}
.row{display:flex;gap:12px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid #1e242b}
.k{color:#8b949e;min-width:140px}
</style></head><body><main>
<h1>zen-node · ${TEMPLATE}</h1>
<p>node <code>${NODE_ID}</code> · version <code>${VERSION}</code></p>
<div id="s">loading…</div>
<script>
async function tick(){
  const el=document.getElementById('s');
  try{
    const h=await fetch('/health',{cache:'no-store'});
    const j=await h.json().catch(()=>({}));
    el.innerHTML=
      '<div class="row"><span class="k">health</span><code>'+h.status+'</code></div>'+
      '<div class="row"><span class="k">run_id</span><code>'+(j.run_id||'')+'</code></div>'+
      '<div class="row"><span class="k">egress_ip</span><code>'+(j.egress_ip||j.egress_ip6||'')+'</code></div>'+
      '<div class="row"><span class="k">gateway</span><code>'+((j.gateway&&j.gateway.version)||'')+'</code></div>'+
      '<div class="row"><span class="k">probe</span><code>'+((j.probe&&j.probe.ok)?'ok':((j.probe&&j.probe.status)||'n/a'))+'</code></div>'+
      '<div class="row"><span class="k">uptime</span><code>'+(j.uptime_sec||0)+'s</code></div>';
  }catch(e){el.textContent='health unavailable: '+e.message;}
}
tick();setInterval(tick,5000);
</script>
</main></body></html>`);
}

async function healthHandler(req, res) {
  const h = await gatewayHealth().catch(() => null);
  const alive = !!(state.gateway && state.gateway.alive);
  const ready = !!(alive && h && h.status === 200);
  const eg = await readEgressFromLog();
  const body = {
    ok: ready,
    status: ready ? 'ready' : (state.phase === 'running' ? 'starting' : state.phase),
    ready,
    run_id: state.runId || '',
    egress_ip: eg.ip || null,
    egress_ip6: eg.ip6 || null,
    egress: {
      source: 'opencode2api-log',
      stack: eg.stack || '',
      exit: eg.exit || '',
      addr: eg.addr || null,
    },
    gateway: {
      name: 'opencode2api',
      version: state.gatewayVersion || OPCODE2API_VERSION,
      healthz: h ? h.json : null,
    },
    probe: state.lastProbe || null,
    uptime_sec: Math.round((Date.now() - state.startedAt) / 1000),
    template: TEMPLATE,
    version: VERSION,
  };
  json(res, ready ? 200 : 503, body);
}

const server = http.createServer((req, res) => {
  learnHost(req);
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { json(res, 400, { error: 'bad url' }); return; }
  if (u.pathname === '/healthz') {
    json(res, 200, { ok: true, state: state.phase, version: VERSION });
    return;
  }
  if (u.pathname.startsWith('/_zen/node/v1/')) {
    handleControl(req, res, u);
    return;
  }
  if (u.pathname === '/') {
    statusPage(req, res);
    return;
  }
  if (u.pathname === '/health') {
    healthHandler(req, res).catch((e) => {
      if (!res.headersSent) json(res, 503, { ok: false, error: e.message });
      else res.destroy();
    });
    return;
  }
  if (u.pathname === '/v1' || u.pathname.startsWith('/v1/')) {
    proxyToGateway(req, res, 0);
    return;
  }
  json(res, 404, { error: 'not found' });
});
server.requestTimeout = 0;
server.headersTimeout = 65000;
server.keepAliveTimeout = 65000;

// Exit bookkeeping: panels kill the node with SIGINT/SIGTERM on every restart,
// and after a restart the reason is only visible in the old log (which the
// panel usually scrolls away). Record it so the NEXT boot can report why the
// previous process died instead of leaving a silent gap.
const EXIT_STATE_FILE = path.join(LOG_DIR, 'last-exit.json');
let shuttingDown = false;

function recordExit(signal, code) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(EXIT_STATE_FILE, JSON.stringify({
      signal: signal || '',
      code: code == null ? null : code,
      at: new Date().toISOString(),
      uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
      phase: state.phase,
    }, null, 2));
  } catch {}
}

function reportPreviousExit() {
  try {
    const prev = JSON.parse(fs.readFileSync(EXIT_STATE_FILE, 'utf8'));
    if (!prev || !prev.at) return;
    const how = prev.signal ? `signal=${prev.signal}` : `code=${prev.code}`;
    log(`previous exit: ${how} at ${prev.at} after ${prev.uptimeSec}s (phase=${prev.phase} egress=${prev.egress || 'none'})`);
  } catch {}
}

async function shutdown(signal) {
  if (shuttingDown) {
    log(`${signal} received while already shutting down`);
    return;
  }
  shuttingDown = true;
  log(`${signal} received, shutting down`);
  recordExit(signal, 0);
  try { await stopAll(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

// Some panels send SIGINT when the console websocket detaches, which would
// kill a perfectly healthy node and cost minutes of downtime. IGNORE_SIGINT=1
// keeps the node alive on SIGINT; SIGTERM always stops it.
const IGNORE_SIGINT = String(env.IGNORE_SIGINT || '') === '1';
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => {
  if (IGNORE_SIGINT) {
    log('SIGINT ignored (IGNORE_SIGINT=1); node keeps running');
    return;
  }
  shutdown('SIGINT');
});
// A normal shutdown already recorded the real signal; do not overwrite it.
process.on('exit', (code) => { if (!shuttingDown) recordExit('', code); });

reportPreviousExit();

// __GATEWAY_BLOCK__

server.listen(PORT, '0.0.0.0', () => {
  if (ENV_FILE) log(`config file: ${ENV_FILE.file} (${ENV_FILE.applied} value(s) applied from ${ENV_FILE.keys.length} key(s))`);
  log(`zen-node ${TEMPLATE} ${VERSION} node=${NODE_ID} listening on 0.0.0.0:${PORT} gateway=opencode2api zen=${ZEN_PORT}`);
  if (!PUBLIC_URL) log('PUBLIC_URL not detected; set it for console node registration');
  startWatchdog();
  startLogSweeper();
  startHeartbeat();
  startAll().catch((e) => log('bootstrap failed:', e.message));
});

// __UPDATE_BLOCK__

// __TEMPLATE_BLOCK__
