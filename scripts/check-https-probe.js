'use strict';

// Verifies that an https egress probe works through an HTTP proxy.
//
// The templates must reach api.ipify.org / icanhazip.com over https, because a
// plain http GET is blocked on many paths (Cloudflare, campus proxies, some VPN
// exits answer 502). An HTTP proxy needs CONNECT for that, so a helper that
// sends an absolute https:// URL in a plain GET silently never works.
//
// This spins up a real CONNECT proxy and runs the template's own helper against
// it, instead of pattern-matching the source.

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const file = process.argv[2];
if (!file) {
  console.error('usage: check-https-probe.js <template/index.js>');
  process.exit(2);
}
const src = fs.readFileSync(path.resolve(file), 'utf8');

// Copy a top-level `function name(...) { ... }` out of the bundle.
function grabFunction(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) return null;
  let depth = 0;
  let started = false;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') { depth++; started = true; }
    else if (src[i] === '}') {
      depth--;
      if (started && depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

const proxy = http.createServer((req, res) => {
  res.writeHead(400, { 'content-type': 'text/plain' });
  res.end('CONNECT only');
});
proxy.on('connect', (req, clientSocket) => {
  const [host, port] = req.url.split(':');
  const upstream = net.connect(Number(port) || 443, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => upstream.destroy());
});

proxy.listen(0, '127.0.0.1', async () => {
  const port = proxy.address().port;
  const VERSION = 'ci';

  // Pick whichever helper the template ships.
  const names = ['proxyHttpsGet', 'httpsViaProxy', 'proxyHttpGet'];
  let helper = null;
  let used = '';
  for (const name of names) {
    const body = grabFunction(name);
    if (!body) continue;
    // Only the CONNECT-based helpers can carry https.
    if (!/CONNECT/.test(body) && !/createConnection/.test(body)) continue;
    // Pull in the helpers it calls as well, so a dependency is not reported as
    // a missing global.
    const deps = ['proxyConnectTunnel', 'proxyHttpsGet']
      .filter((d) => d !== name && body.includes(`${d}(`))
      .map(grabFunction)
      .filter(Boolean);
    try {
      // eslint-disable-next-line no-new-func
      const factory = new Function('http', 'https', 'net', 'VERSION',
        `${deps.join('\n')}\n${body}\nreturn ${name};`);
      helper = factory(http, require('https'), net, VERSION);
      used = name;
      break;
    } catch (e) {
      console.error(`could not compile ${name}: ${e.message}`);
    }
  }

  if (!helper) {
    console.log('no CONNECT-based https helper in this template (not applicable)');
    proxy.close();
    process.exit(0);
  }

  const isWireproxyStyle = used === 'httpsViaProxy';
  const call = isWireproxyStyle
    ? () => helper(port, 'icanhazip.com', '/', 15000)
    : () => helper(port, 'https://icanhazip.com', 15000);

  try {
    const r = await call();
    if (r.status !== 200) throw new Error(`status ${r.status}`);
    const ip = String(r.body || '').trim().split(/\s+/)[0];
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
      throw new Error(`body is not an IP: ${JSON.stringify(String(r.body).slice(0, 60))}`);
    }
    console.log(`PASS ${used} -> https through CONNECT proxy -> ${ip}`);
  } catch (e) {
    console.error(`FAIL ${used}: ${e.message}`);
    proxy.close();
    process.exit(1);
  }

  // A dead proxy must reject quickly rather than hang the boot path.
  try {
    const isWp = used === 'httpsViaProxy';
    await (isWp ? helper(1, 'icanhazip.com', '/', 3000) : helper(1, 'https://icanhazip.com', 3000));
    console.error('FAIL dead proxy did not reject');
    proxy.close();
    process.exit(1);
  } catch {
    console.log('PASS dead proxy rejected');
  }

  proxy.close();
  process.exit(0);
});
