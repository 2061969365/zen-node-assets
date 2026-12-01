'use strict';

const fs = require('fs');
const path = require('path');

const core = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
const update = fs.readFileSync(path.join(__dirname, 'update.block.js'), 'utf8');

const targets = [
  { template: 'vpngate', nodeId: 'vpngate-1', fallback: 'true', block: 'vpngate.block.js', extras: ['links.js', 'curlfix.js'], version: '2026.12.02.1' },
  { template: 'warp', nodeId: 'warp-1', fallback: 'false', block: 'warp.block.js', extras: ['links.js'], version: '2026.12.02.1' },
  {
    template: 'vpngate-relay',
    nodeId: 'vpngate-relay-1',
    fallback: 'true',
    block: 'vpngate.block.js',
    extras: ['links.js', 'curlfix.js', 'relay-core.js', 'relay.block.js'],
    version: '2026.12.02.1',
  },
  {
    template: 'vpngate-cf',
    nodeId: 'vpngate-cf-1',
    fallback: 'true',
    block: 'vpngate.block.js',
    extras: ['links.js', 'curlfix.js', 'cf.block.js'],
    version: '2026.12.02.1',
  },
  // Node-side tunnel templates: expose the node's OWN port through cloudflared.
  // For hosts that hand out an internal PORT only (no reachable inbound port).
  { template: 'warp-tunnel', nodeId: 'warp-tunnel-1', fallback: 'false', block: 'warp.block.js', extras: ['links.js', 'cftunnel.js'], version: '2026.12.02.1' },
  { template: 'vpngate-tunnel', nodeId: 'vpngate-tunnel-1', fallback: 'true', block: 'vpngate.block.js', extras: ['links.js', 'curlfix.js', 'cftunnel.js'], version: '2026.12.02.1' },
  // Low-memory build. `pre` is emitted before the template block: the probe
  // budget has to be in env before vpngate.block.js evaluates its constants.
  {
    template: 'vpngate-lite',
    nodeId: 'vpngate-lite-1',
    fallback: 'true',
    block: 'vpngate.block.js',
    pre: ['lite.block.js'],
    preListen: 'lite.prelisten.js',
    extras: ['links.js', 'curlfix.js'],
    version: '2026.12.02.1',
  },
];

for (const t of targets) {
  const block = fs.readFileSync(path.join(__dirname, t.block), 'utf8');
  const pre = (t.pre || [])
    .map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8'))
    .join('\n');
  const extras = (t.extras || [])
    .map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8'))
    .join('\n');
  const out = core
    .replace(/__TEMPLATE__/g, t.template)
    .replace(/__NODE_ID__/g, t.nodeId)
    .replace(/__ALLOW_FALLBACK__/g, t.fallback)
    .replace(/__VERSION__/g, t.version)
    .replace('// __UPDATE_BLOCK__', () => update)
    .replace('// __PRE_LISTEN__', () => (t.preListen
      ? fs.readFileSync(path.join(__dirname, t.preListen), 'utf8')
      : ''))
    .replace('// __TEMPLATE_BLOCK__', () => (pre ? pre + '\n' : '') + block + (extras ? '\n' + extras : ''));
  const dir = path.join(__dirname, '..', t.template);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'index.js');
  fs.writeFileSync(file, out);
  console.log('wrote', file, out.length);
}
