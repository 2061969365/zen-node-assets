'use strict';

// Relay support for the vpngate templates: TUIC + VLESS Reality inbounds on the
// existing sing-box instance. This file is inlined into the generated index.js,
// so it must not declare any binding that core.js already declares.

function relayInt(v) {
  const n = Number(v || 0);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

function relayBuildInbounds(o) {
  const out = [];
  if (o.tcpPort) {
    out.push({
      type: 'vless',
      tag: 'relay-vless',
      listen: '0.0.0.0',
      listen_port: o.tcpPort,
      users: [{ uuid: o.uuid, flow: '' }],
      tls: {
        enabled: true,
        server_name: o.sni,
        reality: {
          enabled: true,
          handshake: { server: o.sni, server_port: 443 },
          private_key: o.privateKey,
          short_id: [o.shortId],
        },
      },
    });
  }
  if (o.udpPort) {
    out.push({
      type: 'tuic',
      tag: 'relay-tuic',
      listen: '0.0.0.0',
      listen_port: o.udpPort,
      users: [{ uuid: o.uuid, password: o.tuicPassword }],
      congestion_control: 'bbr',
      auth_timeout: '3s',
      zero_rtt_handshake: false,
      heartbeat: '10s',
      tls: {
        enabled: true,
        server_name: o.tuicSni,
        alpn: ['h3'],
        certificate_path: o.certPath,
        key_path: o.keyPath,
      },
    });
  }
  return out;
}

function relayInject(cfg, o) {
  const tags = ['relay-vless', 'relay-tuic'];
  cfg.inbounds = (cfg.inbounds || []).filter((i) => !tags.includes(i.tag));
  const add = relayBuildInbounds(o);
  if (!add.length) return cfg;
  cfg.inbounds.push(...add);
  const added = add.map((i) => i.tag);
  cfg.route = cfg.route || {};
  const rules = (cfg.route.rules || []).filter((r) => {
    const ib = r.inbound;
    if (typeof ib === 'string') return !added.includes(ib);
    if (Array.isArray(ib)) return !ib.some((t) => added.includes(t));
    return true;
  });
  rules.unshift({ inbound: added, ip_is_private: true, action: 'reject' });
  cfg.route.rules = rules;
  return cfg;
}

function createRelay(ctx) {
  const {
    fs, fsp, path, crypto, net, dgram, env, LOG_DIR, log, runCommand, state,
    SINGBOX_PATH, EGRESS_PORT, PORT, ZEN_PORT, PUBLIC_URL, startSingbox,
  } = ctx;

  const tcpPort = relayInt(env.RELAY_TCP_PORT);
  const udpPort = relayInt(env.RELAY_UDP_PORT);
  const enabled = !!(tcpPort || udpPort);
  const sni = String(env.RELAY_SNI || 'www.microsoft.com');
  const tuicSni = String(env.RELAY_TUIC_SNI || sni);
  const credFile = path.join(LOG_DIR, 'relay.json');
  const certPath = path.join(LOG_DIR, 'relay-cert.pem');
  const keyPath = path.join(LOG_DIR, 'relay-key.pem');

  let creds = null;

  state.relay = { enabled, tcpPort, udpPort, error: '', egressFallback: false };

  function publicHost() {
    const explicit = String(env.RELAY_HOST || '').trim();
    if (explicit) return explicit;
    try {
      return new URL(PUBLIC_URL).hostname;
    } catch {
      return '127.0.0.1';
    }
  }

  function x25519PubFromSeed(b64url) {
    // Node refuses a private-only OKP JWK (key.x required), so go through PKCS8.
    const prefix = Buffer.from('302e020100300506032b656e04220420', 'hex');
    const pkcs8 = Buffer.concat([prefix, Buffer.from(b64url, 'base64url')]);
    const priv = crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
    return crypto.createPublicKey(priv).export({ format: 'jwk' }).x;
  }

  async function genKeypair() {
    const logFile = path.join(LOG_DIR, 'relay-keygen.log');
    try {
      try { fs.unlinkSync(logFile); } catch {}
      const code = await runCommand(SINGBOX_PATH, ['generate', 'reality-keypair'], { logFile, timeoutMs: 15000 });
      if (code === 0) {
        const txt = await fsp.readFile(logFile, 'utf8');
        const priv = (txt.match(/PrivateKey:\s*(\S+)/i) || [])[1];
        const pub = (txt.match(/PublicKey:\s*(\S+)/i) || [])[1];
        if (priv && pub) return { privateKey: priv, publicKey: pub };
      }
    } catch {}
    const kp = crypto.generateKeyPairSync('x25519');
    return {
      privateKey: kp.privateKey.export({ format: 'jwk' }).d,
      publicKey: kp.publicKey.export({ format: 'jwk' }).x,
    };
  }

  async function loadCreds() {
    let disk = {};
    try {
      disk = JSON.parse(await fsp.readFile(credFile, 'utf8'));
    } catch {}
    let privateKey = String(env.RELAY_REALITY_PRIVATE_KEY || disk.privateKey || '');
    let publicKey = String(disk.publicKey || '');
    if (!privateKey) {
      const kp = await genKeypair();
      privateKey = kp.privateKey;
      publicKey = kp.publicKey;
    } else if (!publicKey) {
      try {
        publicKey = x25519PubFromSeed(privateKey);
      } catch {
        const kp = await genKeypair();
        privateKey = kp.privateKey;
        publicKey = kp.publicKey;
      }
    }
    creds = {
      uuid: String(env.RELAY_UUID || disk.uuid || crypto.randomUUID()),
      tuicPassword: String(env.RELAY_TUIC_PASSWORD || disk.tuicPassword || crypto.randomBytes(18).toString('base64url')),
      shortId: String(env.RELAY_SHORT_ID || disk.shortId || crypto.randomBytes(8).toString('hex')),
      privateKey,
      publicKey,
      createdAt: disk.createdAt || new Date().toISOString(),
    };
    await fsp.mkdir(path.dirname(credFile), { recursive: true });
    await atomicWrite(credFile, JSON.stringify(creds, null, 2), 0o600);
    return creds;
  }

  function certPaths() {
    const ec = String(env.RELAY_TUIC_CERT || '').trim();
    const ek = String(env.RELAY_TUIC_KEY || '').trim();
    if (ec && ek && fs.existsSync(ec) && fs.existsSync(ek)) return { cert: ec, key: ek };
    return { cert: certPath, key: keyPath };
  }

  async function ensureCert() {
    const p = certPaths();
    if (p.cert !== certPath) return true;
    if (fs.existsSync(p.cert) && fs.existsSync(p.key)) return true;
    const code = await runCommand('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', p.key, '-out', p.cert, '-days', '3650',
      '-subj', `/CN=${tuicSni}`, '-addext', `subjectAltName=DNS:${tuicSni}`,
    ], { logFile: path.join(LOG_DIR, 'relay-cert.log'), timeoutMs: 20000 });
    return code === 0 && fs.existsSync(p.cert) && fs.existsSync(p.key);
  }

  function canBindTcp(port) {
    return new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '0.0.0.0', () => s.close(() => resolve(true)));
    });
  }

  function canBindUdp(port) {
    return new Promise((resolve) => {
      const s = dgram.createSocket('udp4');
      s.once('error', () => {
        try { s.close(); } catch {}
        resolve(false);
      });
      s.bind(port, '0.0.0.0', () => s.close(() => resolve(true)));
    });
  }

  async function probeTools() {
    if (state.tools) return state.tools;
    const tools = {};
    for (const [name, args] of [['python3', ['--version']], ['curl', ['--version']], ['openssl', ['version']]]) {
      tools[name] = (await runCommand(name, args, {
        logFile: path.join(LOG_DIR, 'relay-tools.log'),
        timeoutMs: 8000,
      })) === 0;
    }
    state.tools = tools;
    return tools;
  }

  async function atomicWrite(p, data, mode) {
    const tmp = `${p}.tmp`;
    await fsp.writeFile(tmp, data, mode ? { mode } : undefined);
    await fsp.rename(tmp, p);
  }

  async function prepare(cfgPath) {
    if (!enabled) return;
    try {
      await fsp.mkdir(LOG_DIR, { recursive: true });
      await probeTools();
      const c = await loadCreds();
      const cp = certPaths();
      const o = { tcpPort: 0, udpPort: 0, ...c, sni, tuicSni, certPath: cp.cert, keyPath: cp.key };
      const firstStart = !state.singbox || state.singbox.exited;
      const notes = [];
      // Per-inbound degrade: one failing inbound must never take the other down.
      if (tcpPort) {
        if ([PORT, ZEN_PORT, EGRESS_PORT].includes(tcpPort)) {
          notes.push(`RELAY_TCP_PORT ${tcpPort} conflicts with a reserved port`);
        } else if (firstStart && !(await canBindTcp(tcpPort))) {
          notes.push(`tcp port ${tcpPort} is busy`);
        } else {
          o.tcpPort = tcpPort;
        }
      }
      if (udpPort) {
        if ([PORT, ZEN_PORT, EGRESS_PORT].includes(udpPort)) {
          notes.push(`RELAY_UDP_PORT ${udpPort} conflicts with a reserved port`);
        } else if (!(await ensureCert())) {
          notes.push('openssl unavailable or cert generation failed; TUIC disabled');
        } else if (firstStart && !(await canBindUdp(udpPort))) {
          notes.push(`udp port ${udpPort} is busy`);
        } else {
          o.udpPort = udpPort;
        }
      }
      if (!o.tcpPort && !o.udpPort) throw new Error(notes.join('; ') || 'no usable relay port');
      const before = await fsp.readFile(cfgPath, 'utf8');
      const cfg = JSON.parse(before);
      relayInject(cfg, o);
      await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
      const code = await runCommand(SINGBOX_PATH, ['check', '-c', cfgPath], {
        logFile: path.join(LOG_DIR, 'relay-check.log'),
        timeoutMs: 20000,
      });
      if (code !== 0) {
        await fsp.writeFile(cfgPath, before);
        throw new Error(`sing-box check failed (${code})`);
      }
      state.relay.error = notes.join('; ');
      log(`relay ready tcp=${o.tcpPort || 0} udp=${o.udpPort || 0}${state.relay.error ? ` note=${state.relay.error}` : ''}`);
    } catch (e) {
      state.relay.error = e.message;
      log('relay disabled:', e.message);
      try {
        const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'));
        cfg.inbounds = (cfg.inbounds || []).filter((i) => i.tag !== 'relay-vless' && i.tag !== 'relay-tuic');
        await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
      } catch {}
    }
  }

  async function writeDirectConfig(cfgPath) {
    const cfg = {
      log: { level: 'info' },
      outbounds: [{ type: 'direct', tag: 'direct' }],
      inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: EGRESS_PORT }],
      route: { final: 'direct' },
    };
    await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
  }

  function certSha256() {
    try {
      const pem = fs.readFileSync(certPaths().cert, 'utf8');
      const m = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/);
      if (!m) return '';
      return crypto.createHash('sha256').update(Buffer.from(m[1].replace(/\s+/g, ''), 'base64')).digest('hex');
    } catch {
      return '';
    }
  }

  function view() {
    const host = publicHost();
    const tcpPub = relayInt(env.RELAY_TCP_PUBLIC_PORT) || tcpPort;
    const udpPub = relayInt(env.RELAY_UDP_PUBLIC_PORT) || udpPort;
    const c = creds || {};
    const vless = tcpPort && c.uuid
      ? `vless://${c.uuid}@${host}:${tcpPub}?encryption=none&security=reality&sni=${encodeURIComponent(sni)}&fp=chrome&pbk=${encodeURIComponent(c.publicKey || '')}&sid=${c.shortId || ''}&type=tcp&headerType=none#${encodeURIComponent('vpngate-relay')}`
      : '';
    const tuic = udpPort && c.uuid
      ? `tuic://${c.uuid}:${encodeURIComponent(c.tuicPassword || '')}@${host}:${udpPub}?congestion_control=bbr&alpn=h3&sni=${encodeURIComponent(tuicSni)}&allow_insecure=1#${encodeURIComponent('vpngate-relay-tuic')}`
      : '';
    return {
      enabled,
      host,
      tcp: tcpPort ? { port: tcpPort, publicPort: tcpPub, uuid: c.uuid, publicKey: c.publicKey, shortId: c.shortId, sni, link: vless } : null,
      udp: udpPort ? { port: udpPort, publicPort: udpPub, uuid: c.uuid, password: c.tuicPassword, sni: tuicSni, certSha256: certSha256(), link: tuic } : null,
      error: state.relay.error || '',
      createdAt: c.createdAt || '',
    };
  }

  async function api(req, res, p) {
    if (req.method === 'GET' && p === '/relay') {
      if (!creds) {
        try { await loadCreds(); } catch {}
      }
      return json(res, 200, view());
    }
    if (req.method === 'POST' && p === '/relay/rotate') {
      try { await fsp.unlink(credFile); } catch {}
      creds = null;
      await startSingbox();
      return json(res, 200, view());
    }
    return json(res, 404, { error: 'not found' });
  }

  return {
    enabled,
    prepare,
    api,
    view,
    probeTools,
    writeDirectConfig,
    summary: () => ({ enabled, tcpPort, udpPort, error: state.relay.error || '', egressFallback: state.relay.egressFallback || false, tools: state.tools || null }),
  };
}

if (typeof module !== 'undefined') module.exports = { createRelay, relayInject, relayBuildInbounds };

if (typeof process !== 'undefined' && Array.isArray(process.argv)
    && process.argv.includes('--relay-selftest')
    && /relay-core\.js$/.test(String(process.argv[1] || ''))) {
  const fs2 = require('fs');
  const path2 = require('path');
  const os = require('os');
  const cp = require('child_process');
  const crypto2 = require('crypto');
  const dir = fs2.mkdtempSync(path2.join(os.tmpdir(), 'relay-selftest-'));
  const cert = path2.join(dir, 'cert.pem');
  const key = path2.join(dir, 'key.pem');
  let haveCert = false;
  try {
    cp.execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=www.microsoft.com']);
    haveCert = true;
  } catch {
    console.error('openssl unavailable; selftest emits the VLESS inbound only');
  }
  const kp = crypto2.generateKeyPairSync('x25519');
  const cfg = {
    log: { level: 'info' },
    outbounds: [{ type: 'direct', tag: 'direct' }],
    inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 18080 }],
    route: { final: 'direct' },
  };
  relayInject(cfg, {
    tcpPort: 23456,
    udpPort: haveCert ? 23457 : 0,
    sni: 'www.microsoft.com',
    tuicSni: 'www.microsoft.com',
    uuid: '11111111-1111-4111-8111-111111111111',
    tuicPassword: 'selftest-password',
    shortId: '0123456789abcdef',
    privateKey: kp.privateKey.export({ format: 'jwk' }).d,
    publicKey: kp.publicKey.export({ format: 'jwk' }).x,
    certPath: cert,
    keyPath: key,
  });
  const out = process.argv[process.argv.indexOf('--relay-selftest') + 1] || path2.join(dir, 'sb.json');
  fs2.writeFileSync(out, JSON.stringify(cfg, null, 2));
  console.log(out);
  process.exit(0);
}
