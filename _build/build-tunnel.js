'use strict';

const fs = require('fs');
const path = require('path');

const core = fs.readFileSync(path.join(__dirname, 'core-wireproxy.js'), 'utf8');
const block = fs.readFileSync(path.join(__dirname, 'wireproxy.block.js'), 'utf8');
const tunnel = fs.readFileSync(path.join(__dirname, 'cftunnel.js'), 'utf8');
const links = fs.readFileSync(path.join(__dirname, 'links.js'), 'utf8');
const directnode = fs.readFileSync(path.join(__dirname, 'directnode.js'), 'utf8');
const update = fs.readFileSync(path.join(__dirname, 'update.block.js'), 'utf8');

const out = core
  .replace(/__TEMPLATE__/g, 'warp-wireproxy-tunnel')
  .replace(/__NODE_ID__/g, 'warp-wireproxy-tunnel-1')
  .replace(/__ALLOW_FALLBACK__/g, 'false')
  .replace(/__VERSION__/g, '2026.12.01.1')
  .replace('// __UPDATE_BLOCK__', () => update)
  .replace('// __TEMPLATE_BLOCK__', () => block + '\n' + links + '\n' + directnode + '\n' + tunnel);

const dir = path.join(__dirname, '..', 'warp-wireproxy-tunnel');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'index.js');
fs.writeFileSync(file, out);
console.log('wrote', file, out.length);
