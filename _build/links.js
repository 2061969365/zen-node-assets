'use strict';

// ---- link store ----------------------------------------------------------
// Client links used to live only in API responses. They now have a dedicated
// directory so they can be found over SFTP without guessing:
//
//   <LINKS_DIR>/relay.txt    vless-reality + tuic (vpngate-relay)
//   <LINKS_DIR>/cf.txt       vless-ws over cloudflared (vpngate-cf)
//   <LINKS_DIR>/tunnel.txt   public https origin for the node itself
//   <LINKS_DIR>/all.txt      every link from every provider, one per line
//
// LINKS_DIR defaults to <LOG_DIR>/links. The directory is separate from the
// log files on purpose: the log sweeper truncates *.log, and a link file must
// never be truncated.

const LINKS_DIR = path.resolve(env.LINKS_DIR || path.join(LOG_DIR, 'links'));
const LINKS_ALL_FILE = path.join(LINKS_DIR, 'all.txt');

// name -> { title, lines: string[], updatedAt }
const linkEntries = new Map();

function linksEnsureDir() {
  try {
    fs.mkdirSync(LINKS_DIR, { recursive: true, mode: 0o700 });
  } catch {}
}

function linksFileFor(name) {
  return path.join(LINKS_DIR, `${name}.txt`);
}

function linksRender(name) {
  const e = linkEntries.get(name);
  if (!e) return '';
  const head = [
    `# ${e.title || name}`,
    `# template ${TEMPLATE} version ${VERSION}`,
    `# updated ${e.updatedAt}`,
    '',
  ];
  return head.concat(e.lines, ['']).join('\n');
}

async function linksFlushAll() {
  const now = new Date().toISOString();
  const blocks = [];
  for (const [name, e] of linkEntries) {
    blocks.push(`## ${name} (${e.updatedAt})`, ...e.lines, '');
  }
  const all = [
    `# all client links`,
    `# template ${TEMPLATE} version ${VERSION}`,
    `# updated ${now}`,
    '',
  ].concat(blocks, ['']).join('\n');
  try {
    await fsp.writeFile(LINKS_ALL_FILE, all, { mode: 0o600 });
  } catch (e) {
    log('links all.txt write failed:', e.message);
  }
}

// Replace one provider's links. Called every time that provider's state settles,
// so the files always describe the live configuration and never a stale one.
async function linksPut(name, lines, title) {
  if (!name) return;
  const arr = (Array.isArray(lines) ? lines : [lines])
    .filter((l) => typeof l === 'string' && l.length > 0);
  linkEntries.set(name, {
    title: title || name,
    lines: arr,
    updatedAt: new Date().toISOString(),
  });
  linksEnsureDir();

// Ship a commented config template next to the links, so a panel without env
// var support has an obvious file to edit over SFTP.
async function writeConfigTemplate() {
  const file = path.join(LOG_DIR, 'config.env');
  try {
    if (fs.existsSync(file)) return;
    const body = [
      '# zen-node configuration',
      '#',
      '# This file is read at startup. A real environment variable with the same',
      '# name wins over a value here, so panels that do support env vars keep',
      '# working and can still override.',
      '#',
      '# Edit, then restart the node.',
      '',
      '# --- cloudflared tunnel (vpngate-cf / *-tunnel templates) ---',
      '# quick tunnel: leave everything commented, a random *.trycloudflare.com',
      '# hostname is issued automatically.',
      '# CF_DISABLE=1',
      '# named tunnel with your own hostname (dashboard-managed):',
      '# CF_TUNNEL_TOKEN=eyJhIjoi...',
      '# CF_HOSTNAME=node.example.com',
      '# second node on the SAME tunnel, egressing from this host:',
      '# CF_DIRECT_PATH=/direct',
      '# CF_SPLIT_PORT=18091',
      '# CF_DEMUX_PORT=18092',
      '',
      '# --- relay (vpngate-relay) ---',
      '# Both must be ports the panel actually forwards to this container.',
      '# node #1: egress through VPNGate',
      '# RELAY_TCP_PORT=23456',
      '# node #2: same credentials, egress direct from this host',
      '# RELAY_DIRECT_PORT=23458',
      '# RELAY_UDP_PORT=23457',
      '# Domain is learned from the first request; pin it only if needed.',
      '# RELAY_HOST=node.example.com',
      '# PUBLIC_URL=https://node.example.com',
      '',
      '# --- vpngate pool ---',
      '# VPNGATE_REFRESH_SEC=3600',
      '# VPNGATE_KEEP_NODES=3',
      '',
      '# --- misc ---',
      '# HEARTBEAT_SEC=300',
      '# ALLOW_DIRECT_FALLBACK=0',
      '',
    ].join('\n');
    await fsp.writeFile(file, body, { mode: 0o600 });
    log(`config template written to ${file}`);
  } catch (e) {
    log('config template write failed:', e.message);
  }
}

writeConfigTemplate().catch(() => {});
  try {
    await fsp.writeFile(linksFileFor(name), linksRender(name), { mode: 0o600 });
  } catch (e) {
    log(`links ${name}.txt write failed:`, e.message);
  }
  await linksFlushAll();
  for (const l of arr) log(l);
  log(`links updated: ${linksFileFor(name)}`);
}

async function linksRemove(name) {
  linkEntries.delete(name);
  try { await fsp.unlink(linksFileFor(name)); } catch {}
  await linksFlushAll();
}

// Every link currently known, as a flat list, for the management API and for
// the console to display without reading files.
function linksView() {
  const providers = {};
  const all = [];
  for (const [name, e] of linkEntries) {
    providers[name] = { title: e.title, updatedAt: e.updatedAt, lines: e.lines };
    all.push(...e.lines);
  }
  return {
    dir: LINKS_DIR,
    allFile: LINKS_ALL_FILE,
    files: [...linkEntries.keys()].map((n) => linksFileFor(n)),
    links: all,
    providers,
  };
}

linksEnsureDir();

// A node with no relay/tunnel still needs a file saying where it is, otherwise
// the directory looks broken instead of "nothing to publish here".
async function linksWriteBootstrap() {
  const base = PUBLIC_URL || '';
  const lines = base
    ? [`url=${base}`, `healthz=${base}/healthz`, `status=${base}/_zen/node/v1/status`]
    : [`# no public url: set PUBLIC_URL, or enable a tunnel template (CF_QUICK=1)`];
  await linksPut('node', lines, 'node public address');
}

// /links on the management API: the same data, without reading the filesystem.
handleControl = (function (orig) {
  return async function (req, res, u) {
    const p = u.pathname.slice('/_zen/node/v1'.length) || '/';
    if (p === '/links' || p.startsWith('/links/')) {
      if (!authOk(req)) return json(res, 401, { error: 'unauthorized' });
      if (req.method === 'POST' && p === '/links/refresh') {
        await linksWriteBootstrap();
      }
      return json(res, 200, linksView());
    }
    return orig(req, res, u);
  };
})(handleControl);

manifest = (function (orig) {
  return function () {
    const m = orig();
    if (!m.capabilities.includes('links')) m.capabilities.push('links');
    m.linksPath = '/_zen/node/v1/links';
    m.linksDir = LINKS_DIR;
    return m;
  };
})(manifest);

status = (function (orig) {
  return async function () {
    const s = await orig();
    s.links = { dir: LINKS_DIR, providers: [...linkEntries.keys()] };
    return s;
  };
})(status);

// The node address may only become known once a real request arrives.
onPublicUrlLearned = (function (prev) {
  return function (url) {
    linksPut('node', [
      `url=${url}`,
      `healthz=${url}/healthz`,
      `status=${url}/_zen/node/v1/status`,
      `manifest=${url}/_zen/node/v1/manifest`,
    ], 'node public address').catch((e) => log('links node update failed:', e.message));
    if (typeof prev === 'function') {
      try { prev(url); } catch (e) { log('public url hook failed:', e.message); }
    }
  };
})(onPublicUrlLearned);

startAll = (function (orig) {
  return async function () {
    // Publish the node's own address even when bootstrap fails: the links
    // directory must never be empty just because the egress is unhappy.
    await linksWriteBootstrap().catch((e) => log('links bootstrap failed:', e.message));
    return orig();
  };
})(startAll);
