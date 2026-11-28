'use strict';

const relay = createRelay({
  fs, fsp, path, crypto, net,
  dgram: require('dgram'),
  env, LOG_DIR, log, runCommand, state,
  SINGBOX_PATH, EGRESS_PORT, PORT, ZEN_PORT, PUBLIC_URL,
  startSingbox: (...a) => startSingbox(...a),
});

if (relay.enabled) {
  const _relayStartSingbox = startSingbox;
  startSingbox = async function () {
    await relay.prepare(path.join(LOG_DIR, 'sb.json'));
    return _relayStartSingbox();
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

  const _relayStatus = status;
  status = async function () {
    const s = await _relayStatus();
    s.relay = relay.summary();
    return s;
  };

  if (String(env.RELAY_TEST_EGRESS || '') === 'direct') {
    bootstrapEgress = async function () {
      await relay.writeDirectConfig(path.join(LOG_DIR, 'sb.json'));
      await startSingbox();
      if (!(await waitTcp(EGRESS_PORT, 30000))) throw new Error('sing-box did not listen');
      if (!(await verifyEgress(60000))) throw new Error('egress check failed');
    };
  }
}
