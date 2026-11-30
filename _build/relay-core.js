'use strict';

// Standalone/inline dual-use: when inlined into index.js the core's `crypto`
// binding exists, but as a standalone module we need our own reference.
const _relayCrypto = typeof require === 'function' ? require('crypto') : globalThis.crypto;
// Relay support for the vpngate templates: TUIC + VLESS Reality inbounds on the
// existing sing-box instance. This file is inlined into the generated index.js,
// so it must not declare any binding that core.js already declares.

function relayInt(v) {
  const n = Number(v || 0);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

function relayBuildInbounds(o) {
  const out = [];
  // Two VLESS inbounds on two ports, same credentials, different egress:
  //   relay-vless  -> route.final (the VPNGate endpoint)
  //   relay-direct -> the 'direct' outbound (the host's own IP)
  // Serving both from one process means a client can switch egress by changing
  // only the port, and nothing in this path touches zen-direct.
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
  if (o.directPort) {
    out.push({
      type: 'vless',
      tag: 'relay-direct',
      listen: '0.0.0.0',
      listen_port: o.directPort,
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
  const tags = ['relay-vless', 'relay-tuic', 'relay-direct'];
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
  // Both VLESS inbounds refuse private destinations; only the direct one is
  // additionally pinned to the direct outbound.
  rules.unshift({ inbound: added, ip_is_private: true, action: 'reject' });
  if (added.includes('relay-direct')) {
    if (!(cfg.outbounds || []).some((o2) => o2.tag === 'direct')) {
      cfg.outbounds = [{ type: 'direct', tag: 'direct' }, ...(cfg.outbounds || [])];
    }
    rules.push({ inbound: ['relay-direct'], outbound: 'direct' });
  }
  cfg.route.rules = rules;
  return cfg;
}

// ---- minimal DER/X.509 self-signed cert generation (no openssl needed) ----

function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...parts) {
  return derTlv(0x30, Buffer.concat(parts));
}

function derSet(...parts) {
  return derTlv(0x31, Buffer.concat(parts));
}

function derIntFromBuf(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derTlv(0x02, b);
}

function derOid(str) {
  const parts = str.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const septets = [];
    let v = p;
    do {
      septets.unshift(v & 0x7f);
      v >>= 7;
    } while (v > 0);
    for (let i = 0; i < septets.length - 1; i++) septets[i] |= 0x80;
    out.push(...septets);
  }
  return derTlv(0x06, Buffer.from(out));
}

function derTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return derTlv(0x17, Buffer.from(s, 'ascii')); // UTCTime, valid through 2049
}

function derStr(tag, s) {
  return derTlv(tag, Buffer.from(s, 'utf8'));
}

function genSelfSignedCert(sni) {
  const { publicKey, privateKey } = _relayCrypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const name = derSeq(derSet(derSeq(derOid('2.5.4.3'), derStr(0x0c, sni)))); // CN
  const now = Date.now();
  const validity = derSeq(derTime(new Date(now - 3600000)), derTime(new Date(now + 10 * 365 * 86400000)));
  const exts = [
    derSeq(derOid('2.5.29.19'), derTlv(0x01, Buffer.from([0xff])), derTlv(0x04, derSeq())), // basicConstraints CA:false
    derSeq(derOid('2.5.29.17'), derTlv(0x04, derSeq(derTlv(0x82, Buffer.from(sni))))), // SAN dNSName
  ];
  const tbs = derSeq(
    derTlv(0xa0, Buffer.from([0x02, 0x01, 0x02])), // [0] EXPLICIT v3
    derIntFromBuf(_relayCrypto.randomBytes(16)),
    sigAlg,
    name,
    validity,
    name,
    Buffer.from(spki),
    derTlv(0xa3, derSeq(...exts)), // [3] EXPLICIT extensions
  );
  const sig = _relayCrypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const cert = derSeq(tbs, sigAlg, derTlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const b64 = cert.toString('base64').replace(/(.{64})/g, '$1\n');
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    keyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
}

function createRelay(ctx) {
  const {
    fs, fsp, path, crypto, net, dgram, env, LOG_DIR, log, runCommand, state,
    SINGBOX_PATH, EGRESS_PORT, PORT, ZEN_PORT, PUBLIC_URL, startSingbox,
    getPublicUrl,
    TEMPLATE, VERSION, linksPut, linksFileFor, LINKS_DIR,
  } = ctx;

  const tcpPort = relayInt(env.RELAY_TCP_PORT);
  const udpPort = relayInt(env.RELAY_UDP_PORT);
  // Second VLESS node on its own port, egressing via the host's own IP.
  const directPort = relayInt(env.RELAY_DIRECT_PORT);
  const enabled = !!(tcpPort || udpPort || directPort);
  const sni = String(env.RELAY_SNI || 'www.microsoft.com');
  const tuicSni = String(env.RELAY_TUIC_SNI || sni);
  const credFile = path.join(LOG_DIR, 'relay.json');
  const certPath = path.join(LOG_DIR, 'relay-cert.pem');
  const keyPath = path.join(LOG_DIR, 'relay-key.pem');

  let creds = null;

  state.relay = { enabled, tcpPort, udpPort, directPort, error: '', egressFallback: false };

  function publicHost() {
    const explicit = String(env.RELAY_HOST || '').trim();
    if (explicit) return explicit;
    try {
      const h = new URL(typeof getPublicUrl === 'function' ? getPublicUrl() : PUBLIC_URL).hostname;
      // PUBLIC_URL may itself have been learned from a request, so this covers
      // the no-configuration case too.
      return h || '127.0.0.1';
    } catch {
      return '127.0.0.1';
    }
  }

  // Called by core once the public host is observed on a real request.
  function setPublicUrl() {
    persistLinks().catch(() => {});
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
    try {
      const { certPem, keyPem } = genSelfSignedCert(tuicSni);
      await fsp.mkdir(path.dirname(certPath), { recursive: true });
      await atomicWrite(p.cert, certPem);
      await atomicWrite(p.key, keyPem);
      return true;
    } catch (e) {
      log('tuic cert generation failed:', e.message);
      return false;
    }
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
    if (typeof ensureCurlBin === 'function') await ensureCurlBin(); // self-provision on hosts without curl
    const tools = {};
    for (const [name, args] of [['python3', ['--version']], ['curl', ['--version']]]) {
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

  // Publish links independently of the sing-box config. This runs at boot even
  // when the egress never comes up, so relay.txt always exists.
  async function publishLinks() {
    if (!enabled) {
      await linksPut('relay', [
        '# relay disabled: set RELAY_TCP_PORT / RELAY_DIRECT_PORT / RELAY_UDP_PORT',
        '[vless-reality] disabled',
        '[vless-direct] disabled',
        '[tuic] disabled',
      ], 'relay client links (vless-reality, tuic)');
      return;
    }
    try {
      await fsp.mkdir(LOG_DIR, { recursive: true });
      await loadCreds();
      // TUIC pins the self-signed cert by sha256, so the cert must exist before
      // the link is published or the fingerprint line would be missing.
      if (udpPort) await ensureCert();
      await persistLinks();
    } catch (e) {
      log('relay links publish failed:', e.message);
      await linksPut('relay', [
        `# links unavailable: ${e.message}`,
        '[vless-reality] pending',
        '[vless-direct] pending',
        '[tuic] pending',
      ], 'relay client links (vless-reality, tuic)');
    }
  }

  async function prepare(cfgPath) {
    if (!enabled) {
      await publishLinks();
      return;
    }
    try {
      await fsp.mkdir(LOG_DIR, { recursive: true });
      await probeTools();
      const c = await loadCreds();
      const cp = certPaths();
      const o = { tcpPort: 0, udpPort: 0, directPort: 0, ...c, sni, tuicSni, certPath: cp.cert, keyPath: cp.key };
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
          notes.push('tuic cert generation failed; TUIC disabled');
        } else if (firstStart && !(await canBindUdp(udpPort))) {
          notes.push(`udp port ${udpPort} is busy`);
        } else {
          o.udpPort = udpPort;
        }
      }
      if (directPort) {
        if ([PORT, ZEN_PORT, EGRESS_PORT, tcpPort, udpPort].includes(directPort)) {
          notes.push(`RELAY_DIRECT_PORT ${directPort} conflicts with another port`);
        } else if (firstStart && !(await canBindTcp(directPort))) {
          notes.push(`direct port ${directPort} is busy`);
        } else {
          o.directPort = directPort;
        }
      }
      if (!o.tcpPort && !o.udpPort && !o.directPort) throw new Error(notes.join('; ') || 'no usable relay port');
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
      log(`relay ready vpngate=${o.tcpPort || 0} direct=${o.directPort || 0} tuic=${o.udpPort || 0}${state.relay.error ? ` note=${state.relay.error}` : ''}`);
      await persistLinks();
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

  // Client links used to exist only in the /relay response. They are published
  // through the shared link store so they land in <LINKS_DIR>/relay.txt and in
  // all.txt alongside every other provider's links.
  async function persistLinks() {
    try {
      const v = view();
      const lines = [];
      if (!v.host) {
        lines.push('# host unknown: set PUBLIC_URL (or RELAY_HOST) so the links are usable');
      }
      if (v.tcp && v.tcp.link) {
        lines.push(`[vless-reality] ${v.tcp.link}`);
      } else {
        lines.push('[vless-reality] disabled');
      }
      if (v.direct && v.direct.link) {
        lines.push(`[vless-direct] ${v.direct.link}`);
      } else {
        lines.push('[vless-direct] disabled');
      }
      if (v.udp && v.udp.link) {
        lines.push(`[tuic] ${v.udp.link}`);
        if (v.udp.certSha256) lines.push(`[tuic-cert-sha256] ${v.udp.certSha256}`);
      } else {
        lines.push('[tuic] disabled');
      }
      if (v.error) lines.push(`[note] ${v.error}`);
      await linksPut('relay', lines, 'relay client links (vless-reality, tuic)');
    } catch (e) {
      log('relay links persist failed:', e.message);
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

  function realityLink(c, host, port, tag) {
    return `vless://${c.uuid}@${host}:${port}?encryption=none&security=reality&sni=${encodeURIComponent(sni)}&fp=chrome&pbk=${encodeURIComponent(c.publicKey || '')}&sid=${c.shortId || ''}&type=tcp&headerType=none#${encodeURIComponent(tag)}`;
  }

  function view() {
    const host = publicHost();
    const tcpPub = relayInt(env.RELAY_TCP_PUBLIC_PORT) || tcpPort;
    const udpPub = relayInt(env.RELAY_UDP_PUBLIC_PORT) || udpPort;
    const dirPub = relayInt(env.RELAY_DIRECT_PUBLIC_PORT) || directPort;
    const c = creds || {};
    // Two VLESS nodes sharing one credential pair; only the port and the egress
    // differ, so a client switches by pasting the other link.
    const vless = tcpPort && c.uuid ? realityLink(c, host, tcpPub, 'vpngate-relay') : '';
    const vlessDirect = directPort && c.uuid ? realityLink(c, host, dirPub, 'vpngate-relay-direct') : '';
    const tuic = udpPort && c.uuid
      ? `tuic://${c.uuid}:${encodeURIComponent(c.tuicPassword || '')}@${host}:${udpPub}?congestion_control=bbr&alpn=h3&sni=${encodeURIComponent(tuicSni)}&allow_insecure=1#${encodeURIComponent('vpngate-relay-tuic')}`
      : '';
    return {
      enabled,
      host,
      tcp: tcpPort ? { port: tcpPort, publicPort: tcpPub, egress: 'vpngate', uuid: c.uuid, publicKey: c.publicKey, shortId: c.shortId, sni, link: vless } : null,
      direct: directPort ? { port: directPort, publicPort: dirPub, egress: 'host', uuid: c.uuid, publicKey: c.publicKey, shortId: c.shortId, sni, link: vlessDirect } : null,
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
      return json(res, 200, { ...view(), linksFile: linksFileFor('relay'), linksDir: LINKS_DIR });
    }
    if (req.method === 'POST' && p === '/relay/rotate') {
      try { await fsp.unlink(credFile); } catch {}
      creds = null;
      await startSingbox();
      await persistLinks();
      return json(res, 200, view());
    }
    return json(res, 404, { error: 'not found' });
  }

  return {
    enabled,
    prepare,
    publishLinks,
    setPublicUrl,
    api,
    view,
    probeTools,
    writeDirectConfig,
    summary: () => ({ enabled, tcpPort, udpPort, error: state.relay.error || '', egressFallback: state.relay.egressFallback || false, tools: state.tools || null }),
  };
}

if (typeof module !== 'undefined') module.exports = { createRelay, relayInject, relayBuildInbounds, genSelfSignedCert };

if (typeof process !== 'undefined' && Array.isArray(process.argv)
    && process.argv.includes('--relay-selftest')
    && /relay-core\.js$/.test(String(process.argv[1] || ''))) {
  const fs2 = require('fs');
  const path2 = require('path');
  const os = require('os');
  const crypto2 = require('crypto');
  const dir = fs2.mkdtempSync(path2.join(os.tmpdir(), 'relay-selftest-'));
  const cert = path2.join(dir, 'cert.pem');
  const key = path2.join(dir, 'key.pem');
  const sc = genSelfSignedCert('www.microsoft.com');
  fs2.writeFileSync(cert, sc.certPem);
  fs2.writeFileSync(key, sc.keyPem);
  const kp = crypto2.generateKeyPairSync('x25519');
  const cfg = {
    log: { level: 'info' },
    outbounds: [{ type: 'direct', tag: 'direct' }],
    inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 18080 }],
    route: { final: 'direct' },
  };
  relayInject(cfg, {
    tcpPort: 23456,
    udpPort: 23457,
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
