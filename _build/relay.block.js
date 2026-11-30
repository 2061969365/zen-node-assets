'use strict';

// Crash-safety net: an escaped rejection must not take the whole node down
// (panel restarts cost minutes). Log and keep serving.
process.on('unhandledRejection', (err) => {
  log('unhandledRejection (kept alive):', err && err.message ? err.message : String(err));
});
process.on('uncaughtException', (err) => {
  log('uncaughtException (kept alive):', err && err.message ? err.message : String(err));
});

const relay = createRelay({
  fs, fsp, path, crypto, net,
  dgram: require('dgram'),
  env, LOG_DIR, log, runCommand, state,
  SINGBOX_PATH, EGRESS_PORT, PORT, ZEN_PORT, PUBLIC_URL,
  startSingbox: (...a) => startSingbox(...a),
  TEMPLATE, VERSION, linksPut, linksFileFor, LINKS_DIR,
  getPublicUrl: () => PUBLIC_URL,
});

// Deployment preflight: report python3/curl/openssl to /status even before the
// relay ports are enabled, so a host missing a tool is visible up front.
relay.probeTools().catch(() => {});

if (relay.enabled) {
  const _relayStartSingbox = startSingbox;
  startSingbox = async function () {
    await relay.prepare(path.join(LOG_DIR, 'sb.json'));
    return _relayStartSingbox();
  };

  // Leak-free degrade: if the VPNGate egress fails to bootstrap, do NOT bring
  // the relay inbounds up on the host's real IP. Annotate and rethrow so core
  // can do its normal direct-fallback for the gateway only.
  const _relayBootstrapEgress = bootstrapEgress;
  bootstrapEgress = async function () {
    try {
      await ensureCurlBin(); // hosts without curl get a static one before preflight
      return await _relayBootstrapEgress();
    } catch (e) {
      state.relay.error = `vpngate bootstrap failed: ${e.message}`;
      state.relay.egressFallback = true;
      log('relay stays down:', state.relay.error);
      throw e;
    }
  };

  const _relayHandleControl = handleControl;
  handleControl = async function (req, res, u) {
    const p = u.pathname.slice('/_zen/node/v1'.length) || '/';
    if (p === '/relay' || p.startsWith('/relay/')) {
      if (!authOk(req)) return json(res, 401, { error: 'unauthorized' });
      if (state.updating && req.method === 'POST') return json(res, 409, { error: 'update in progress' });
      try {
        return await relay.api(req, res, p);
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }
    return _relayHandleControl(req, res, u);
  };

  // The host may only become known when a real request arrives (no PUBLIC_URL,
  // no RELAY_HOST). Republish then, so links never keep a loopback host.
  onPublicUrlLearned = (function (prev) {
    return function (url) {
      relay.setPublicUrl();
      if (typeof prev === 'function') {
        try { prev(url); } catch (e) { log('public url hook failed:', e.message); }
      }
    };
  })(onPublicUrlLearned);

  // Publish links at boot, not only once startAll reaches startSingbox: on a
  // host whose egress fails, startAll aborts before sing-box ever runs and the
  // operator would find no relay.txt at all.
  setTimeout(() => {
    relay.publishLinks()
      .then(() => log('relay links pre-published'))
      .catch((e) => log('relay pre-publish skipped:', e.message));
  }, 800).unref?.();

  const _relayStatus = status;
  status = async function () {
    const s = await _relayStatus();
    s.relay = relay.summary();
    return s;
  };

  const _relayManifest = manifest;
  manifest = function () {
    const m = _relayManifest();
    if (!m.capabilities.includes('relay')) m.capabilities.push('relay');
    return m;
  };

  if (String(env.RELAY_TEST_EGRESS || '') === 'direct') {
    bootstrapEgress = async function () {
      await relay.writeDirectConfig(path.join(LOG_DIR, 'sb.json'));
      await startSingbox();
      if (!(await waitTcp(EGRESS_PORT, 30000))) throw new Error('sing-box did not listen');
      if (!(await verifyEgress(60000))) throw new Error('egress check failed');
    };
  }
} else {
  const _relayStatusOff = status;
  status = async function () {
    const s = await _relayStatusOff();
    s.relay = relay.summary();
    return s;
  };
}
