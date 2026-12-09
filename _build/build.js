'use strict';

const fs = require('fs');
const path = require('path');

const core = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
const update = fs.readFileSync(path.join(__dirname, 'update.block.js'), 'utf8');

// Only the templates with live deployments are built by default. The cf,
// relay, tunnel, lite, paas and cpu variants are archived under _build/legacy/;
// restore their targets here if they are ever needed again.
const targets = [
  { template: 'vpngate', nodeId: 'vpngate-1', fallback: 'true', block: 'vpngate.block.js', extras: ['links.js', 'curlfix.js'], version: '2026.12.10.2-o2a' },
  { template: 'warp', nodeId: 'warp-1', fallback: 'false', block: 'warp.block.js', extras: ['links.js'], version: '2026.12.09.1' },
];

// Build a single target by name: `node _build/build.js vpngate`. This branch
// only rebuilds vpngate; the untargeted warp entry keeps its shipped file.
const only = process.argv[2] || '';

for (const t of targets) {
  if (only && t.template !== only) continue;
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
