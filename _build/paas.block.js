'use strict';

// ---- PaaS profile (warp-wireproxy-paas) -------------------------------------
//
// Only this template includes the file, so nothing here can affect the others.
//
// The target is a generic PaaS: it injects PORT, terminates TLS in front of the
// app, gives you a temporary filesystem, meters RAM and outbound traffic, and
// restarts you when the health check stops answering. That environment breaks
// four assumptions the panel templates are built on:
//
//   1. A crash is cheap.        On PaaS a crash is a cold start: the whole
//                               35 MB asset download plus a fresh WARP
//                               registration. Any escaped socket error must be
//                               absorbed, not fatal.
//   2. The token can stay.      The default management token is a constant in a
//                               public repo, so on a public hostname it is an
//                               open door to POST /_zen/node/v1/update.
//   3. The host is knowable.    PaaS builds the public URL from its own env
//                               vars, not the ones this file guesses.
//   4. UDP is available.        WARP is a UDP WireGuard tunnel. If the platform
//                               blocks UDP the whole approach cannot work, and
//                               the failure must say so instead of falling back
//                               to the host's own IP.

const PAAS_BOOT_AT = Date.now();

// --- 1. never let an escaped error kill the process ------------------------
// Observed repeatedly on panel hosts: "Unhandled 'error' event ... read
// ECONNRESET" terminates node. Losing one upstream socket is not a reason to
// pay a cold start.
process.on('uncaughtException', (e) => {
  log('uncaughtException (kept alive):', (e && e.message) || String(e));
});
process.on('unhandledRejection', (e) => {
  log('unhandledRejection (kept alive):', (e && e.message) || String(e));
});

// --- 2. management token ---------------------------------------------------
// DEFAULT_NODE_TOKEN is public. Accepting it on a public hostname would let
// anyone replace this file, so an operator-provided token is required; without
// one we mint a random per-boot token instead of inheriting the constant.
const PAAS_PUBLIC_DEFAULT_TOKEN = '3f9a7c1e5b2d8460a1c9e7f3b5d28064e6a4c2f8d1b7e93a';
const PAAS_TOKEN_FROM_ENV = String(env.NODE_TOKEN || '').trim();
const PAAS_USING_PUBLIC_DEFAULT = !PAAS_TOKEN_FROM_ENV;

if (PAAS_USING_PUBLIC_DEFAULT) {
  NODE_TOKEN = require('crypto').randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(path.join(LOG_DIR, 'node-token'), NODE_TOKEN + '\n', { mode: 0o600 });
  } catch {}
  // log() runs redact(), which replaces the live token with *** -- correct for
  // an ordinary log line, useless for the one message whose whole job is to show
  // the operator their new token. Write this block straight to stdout instead.
  const banner = [
    '======================================================================',
    'NODE_TOKEN was not set; generated a random token for this boot:',
    `  ${NODE_TOKEN}`,
    `(also written to ${path.join(LOG_DIR, 'node-token')})`,
    'Set NODE_TOKEN to a value you keep, or copy the one above.',
    'The built-in public default token is refused on this template.',
    '======================================================================',
  ].join('\n');
  try {
    process.stdout.write(banner + '\n');
  } catch {}
}

// Refuse the known-public constant even if someone passes it explicitly: on a
// public hostname it is not a secret, it is a published key.
function paasTokenIsPubliclyKnown() {
  return String(NODE_TOKEN) === PAAS_PUBLIC_DEFAULT_TOKEN;
}

const _paasAuthOk = authOk;
authOk = function (req) {
  if (paasTokenIsPubliclyKnown()) return false;
  return _paasAuthOk(req);
};

// Explain the refusal instead of a bare 401, so the fix is obvious.
const _paasHandleControl = handleControl;
handleControl = async function (req, res, u) {
  if (paasTokenIsPubliclyKnown()) {
    return json(res, 503, {
      error: 'management API disabled',
      reason: 'NODE_TOKEN is the built-in default, which is public in this repository',
      fix: 'set NODE_TOKEN to a private value and restart',
    });
  }
  return _paasHandleControl(req, res, u);
};

// --- 3. public URL behind the platform's TLS terminator --------------------
// learnHost() already adopts X-Forwarded-Host. What it cannot know is the
// platform's own variable, so check the common ones first and keep the learned
// host as the fallback.
function paasResolveUrl() {
  const direct = String(env.PUBLIC_URL || '').trim();
  if (direct) return { url: direct.replace(/\/+$/, ''), source: 'PUBLIC_URL' };
  const candidates = [
    ['PXXL_PUBLIC_URL', env.PXXL_PUBLIC_URL],
    ['PUBLIC_DOMAIN', env.PUBLIC_DOMAIN],
    ['APP_URL', env.APP_URL],
    ['RENDER_EXTERNAL_URL', env.RENDER_EXTERNAL_URL],
    ['RAILWAY_PUBLIC_DOMAIN', env.RAILWAY_PUBLIC_DOMAIN],
    ['KOYEB_PUBLIC_DOMAIN', env.KOYEB_PUBLIC_DOMAIN],
    ['ZEABUR_WEB_URL', env.ZEABUR_WEB_URL],
  ];
  for (const [name, raw] of candidates) {
    const v = String(raw || '').trim();
    if (!v) continue;
    const url = /^https?:\/\//.test(v) ? v : `https://${v}`;
    return { url: url.replace(/\/+$/, ''), source: name };
  }
  return { url: '', source: '' };
}

const PAAS_URL = paasResolveUrl();
if (PAAS_URL.url && !PUBLIC_URL) {
  PUBLIC_URL = PAAS_URL.url;
  log(`paas: public url from ${PAAS_URL.source}: ${PUBLIC_URL}`);
}

// Behind a TLS proxy the client spoke https even though we listen in plaintext.
// learnHost() derives the scheme from X-Forwarded-Proto, but a request that
// arrives without that header would produce an http:// link on a host where only
// https exists -- a link that cannot be dialled.
function paasForceHttps(u, why) {
  if (!u || !/^http:\/\//i.test(u)) return u;
  const https = u.replace(/^http:\/\//i, 'https://');
  log(`paas: rewrote link scheme to https (${why})`);
  return https;
}

if (PAAS_URL.url) {
  // A pinned URL means the links must match it exactly.
  const _paasOnLearned = onPublicUrlLearned;
  onPublicUrlLearned = function (u) {
    const fixed = paasForceHttps(u, `pinned ${PAAS_URL.source}`);
    if (typeof _paasOnLearned === 'function') return _paasOnLearned(fixed);
    return undefined;
  };
}

// --- 4. UDP reachability ---------------------------------------------------
// WARP rides on UDP 2408. On a platform that drops UDP, wireproxy starts,
// listens on its local port, and every egress check times out -- which reads
// like "WARP is down" when the truth is "this platform cannot carry it".
//
// A `send()` success does NOT prove the path works (a firewall normally drops
// silently rather than refusing), so this is recorded as a hint and the verdict
// is taken from the real handshake in bootstrapEgress().
const PAAS_UDP_PROBE = {
  checked: false,
  sent: false,
  error: '',
  target: '162.159.192.1:2408',
  verdict: 'unknown',
};

function paasProbeUdp(timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let sock;
    try {
      const dgram = require('dgram');
      sock = dgram.createSocket('udp4');
    } catch (e) {
      PAAS_UDP_PROBE.checked = true;
      PAAS_UDP_PROBE.error = (e && e.message) || String(e);
      PAAS_UDP_PROBE.verdict = 'no-socket';
      return done(PAAS_UDP_PROBE);
    }
    const timer = setTimeout(() => {
      // No error within the window: the packet either left, or was dropped in
      // silence. Both look identical from here.
      PAAS_UDP_PROBE.checked = true;
      PAAS_UDP_PROBE.sent = PAAS_UDP_PROBE.sent || true;
      PAAS_UDP_PROBE.verdict = 'indeterminate';
      try { sock.close(); } catch {}
      done(PAAS_UDP_PROBE);
    }, Math.max(200, timeoutMs || 1500));
    sock.on('error', (e) => {
      clearTimeout(timer);
      PAAS_UDP_PROBE.checked = true;
      PAAS_UDP_PROBE.error = (e && e.message) || String(e);
      // ECONNREFUSED / ENETUNREACH from an ICMP reply means UDP is blocked or
      // unroutable at the platform edge -- a real answer.
      PAAS_UDP_PROBE.verdict = 'blocked';
      try { sock.close(); } catch {}
      done(PAAS_UDP_PROBE);
    });
    // A minimal WireGuard handshake-initiation-shaped datagram. The peer will
    // not accept a bogus MAC, but sending it is enough to learn whether the
    // kernel can put a UDP packet on the wire at all.
    const probe = Buffer.alloc(148, 0);
    probe[0] = 1; // message type: handshake initiation
    sock.send(probe, 0, probe.length, 2408, '162.159.192.1', (err) => {
      if (err) {
        clearTimeout(timer);
        PAAS_UDP_PROBE.checked = true;
        PAAS_UDP_PROBE.error = (err && err.message) || String(err);
        PAAS_UDP_PROBE.verdict = 'send-failed';
        try { sock.close(); } catch {}
        return done(PAAS_UDP_PROBE);
      }
      PAAS_UDP_PROBE.sent = true;
    });
  });
}

// --- 5. egress failure should name the likely cause ------------------------
// bootstrapEgress() throws "egress check failed", which hides whether the
// platform dropped UDP or WARP simply refused. Append the hint when the UDP
// probe came back bad.
const _paasVerifyEgress = verifyEgress;
verifyEgress = async function (timeoutMs) {
  const ok = await _paasVerifyEgress(timeoutMs);
  if (!ok) {
    if (PAAS_UDP_PROBE.verdict === 'blocked' || PAAS_UDP_PROBE.verdict === 'send-failed') {
      log('paas: UDP probe failed too -- this platform likely blocks outbound UDP, '
        + 'which WARP (WireGuard over UDP 2408) cannot traverse. '
        + 'A TCP-based egress template is required here.');
    } else if (PAAS_UDP_PROBE.verdict === 'indeterminate') {
      log('paas: UDP probe was inconclusive (silent drop looks like a silent peer); '
        + 'if this repeats, check whether the platform filters outbound UDP.');
    }
  }
  return ok;
};

// --- 6. reporting ----------------------------------------------------------
let PAAS_COLD_START_MS = 0;

function paasPlatformName() {
  if (env.PXXL_PUBLIC_URL || env.PXXL_APP_ID) return 'pxxl';
  if (env.RENDER_EXTERNAL_URL || env.RENDER) return 'render';
  if (env.RAILWAY_PUBLIC_DOMAIN || env.RAILWAY_ENVIRONMENT) return 'railway';
  if (env.KOYEB_PUBLIC_DOMAIN || env.KOYEB_APP) return 'koyeb';
  if (env.FLY_APP_NAME) return 'fly';
  if (env.ZEABUR_WEB_URL || env.ZEABUR) return 'zeabur';
  return 'unknown';
}

function paasInfo() {
  const mem = process.memoryUsage();
  return {
    platform: paasPlatformName(),
    publicUrl: PUBLIC_URL || '',
    publicUrlSource: PAAS_URL.source || (learnedHost ? 'learned-from-request' : ''),
    tokenFromEnv: !PAAS_USING_PUBLIC_DEFAULT,
    tokenIsPublicDefault: paasTokenIsPubliclyKnown(),
    udp: PAAS_UDP_PROBE,
    coldStartMs: PAAS_COLD_START_MS,
    heapUsedMb: Math.round((mem.heapUsed || 0) / 1048576),
    rssMb: Math.round((mem.rss || 0) / 1048576),
    nodeVersion: process.version,
  };
}

const _paasStatus = status;
status = async function () {
  const s = await _paasStatus();
  s.paas = paasInfo();
  return s;
};

const _paasManifest = manifest;
manifest = function () {
  const m = _paasManifest();
  if (!m.capabilities.includes('paas')) m.capabilities.push('paas');
  m.paas = { platform: paasPlatformName(), coldStartSensitive: true };
  return m;
};

// --- 7. kick off the probe once, after boot -------------------------------
setTimeout(() => {
  paasProbeUdp(1500)
    .then((r) => {
      PAAS_COLD_START_MS = Date.now() - PAAS_BOOT_AT;
      log(`paas: platform=${paasPlatformName()} udp=${r.verdict} `
        + `sent=${r.sent}${r.error ? ` error=${r.error}` : ''}`);
    })
    .catch((e) => log('paas: udp probe threw:', (e && e.message) || String(e)));
}, 500).unref?.();

log(`paas profile active: platform=${paasPlatformName()} `
  + `url=${PUBLIC_URL || '(learned later)'} token=${PAAS_USING_PUBLIC_DEFAULT ? 'generated' : 'from env'}`);
