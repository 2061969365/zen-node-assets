'use strict';

// Builds warp-wireproxy-paas: the wireproxy template, retuned for a PaaS.
//
// Kept as its own script rather than a target in build.js because the wireproxy
// line has its own core (core-wireproxy.js) and its own block, and mixing the
// two universes in one file invites exactly the "wrong core" bug that produced
// half a dozen broken builds last time.

const fs = require('fs');
const path = require('path');

const VERSION = '2026.12.05.1';
const TEMPLATE = 'warp-wireproxy-paas';
const NODE_ID = 'warp-wireproxy-paas-1';

const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');

const core = read('core-wireproxy.js');
const block = read('wireproxy.block.js');
const update = read('update.block.js');
const links = read('links.js');
const paas = read('paas.block.js');

// Order matters. `links.js` and `paas.block.js` both wrap hooks, and both chain
// onto whatever is already there, so either order works for them; what does NOT
// work is putting paas before `links`, because paas reports the link source.
const templateBlock = [block, links, paas].join('\n');

const out = core
  .replace(/__TEMPLATE__/g, TEMPLATE)
  .replace(/__NODE_ID__/g, NODE_ID)
  .replace(/__ALLOW_FALLBACK__/g, 'false')
  .replace(/__VERSION__/g, VERSION)
  .replace('// __UPDATE_BLOCK__', () => update)
  .replace('// __TEMPLATE_BLOCK__', () => templateBlock);

// A leftover placeholder means a sed/replace silently missed; fail loudly here
// instead of shipping a node that reports "__VERSION__" as its version.
for (const marker of ['__TEMPLATE__', '__NODE_ID__', '__ALLOW_FALLBACK__', '__VERSION__', '__TEMPLATE_BLOCK__', '__UPDATE_BLOCK__']) {
  if (out.includes(marker)) throw new Error(`unreplaced placeholder: ${marker}`);
}
if (!out.includes(`const TEMPLATE = '${TEMPLATE}'`)) throw new Error('template const not substituted');
if (!out.includes(`const VERSION = '${VERSION}'`)) throw new Error('version const not substituted');

const dir = path.join(__dirname, '..', TEMPLATE);
fs.mkdirSync(dir, { recursive: true });

const file = path.join(dir, 'index.js');
fs.writeFileSync(file, out);
fs.chmodSync(file, 0o755);
console.log('wrote', file, out.length);

// package.json: platforms detect the app type from this. No dependencies, so
// `npm install` is a no-op and the build step is instant.
const pkg = {
  name: TEMPLATE,
  version: VERSION,
  private: true,
  description: 'zen-node on WARP (userspace WireGuard), tuned for PaaS hosting',
  main: 'index.js',
  scripts: {
    start: 'node index.js',
    check: 'node --check index.js',
  },
  engines: { node: '>=20' },
};
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
console.log('wrote', path.join(dir, 'package.json'));

console.log('BUILT', TEMPLATE, VERSION, out.length, 'bytes');
