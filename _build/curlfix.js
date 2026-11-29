'use strict';

// ---- curl provisioning for hosts without curl -----------------------------
// The vpngate selection script shells out to `curl`. On minimal hosts (no
// curl in PATH) we fetch the static curl binary from the release and prepend
// its directory to PATH so every child (python probe script included) finds
// it. No-op when a working curl already exists.

let curlFixPromise = null;

function ensureCurlBin() {
  if (!curlFixPromise) {
    curlFixPromise = (async () => {
      const logFile = path.join(LOG_DIR, 'curl-fix.log');
      const probe = () => runCommand('curl', ['--version'], { logFile, timeoutMs: 8000 });
      if (String(env.CURL_FIX_FORCE || '') !== '1' && (await probe()) === 0) return true;
      log('curl missing; provisioning static curl from release');
      try {
        await ensureAsset('curl', `${ASSETS_BASE_URL}/curl`, true);
      } catch (e) {
        log('curl auto-provision failed:', e.message);
        return false;
      }
      process.env.PATH = `${ASSET_DIR}${path.delimiter}${process.env.PATH || ''}`;
      const ok = (await probe()) === 0;
      log(`curl auto-provision ${ok ? 'ok' : 'still broken'}`);
      return ok;
    })();
  }
  return curlFixPromise;
}

// Make sure curl exists before any template bootstrap (vpngate preflight
// hard-requires it). Idempotent: relay/cf blocks may also await it.
const _curlFixBootstrap = bootstrapEgress;
bootstrapEgress = async function () {
  await ensureCurlBin();
  return _curlFixBootstrap.apply(this, arguments);
};
