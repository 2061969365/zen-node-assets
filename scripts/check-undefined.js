'use strict';

// Factory-built blocks (cf.block.js, relay-core.js, ...) are concatenated into
// one file, so a typo in a constant name only surfaces at runtime as
// "X is not defined" — which is exactly how "CF_WS_DIRECT_PATH is not defined"
// shipped. Parse each template, collect referenced identifiers, and report the
// ones that are neither declared nor a known global.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const file = process.argv[2];
if (!file) {
  console.error('usage: check-undefined.js <template/index.js>');
  process.exit(2);
}
const src = fs.readFileSync(path.resolve(file), 'utf8');

const GLOBALS = new Set(Object.getOwnPropertyNames(globalThis).concat([
  'require', 'module', 'exports', '__dirname', '__filename', 'process', 'Buffer',
  'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval',
  'clearImmediate', 'queueMicrotask', 'structuredClone', 'fetch', 'URL',
  'URLSearchParams', 'TextEncoder', 'TextDecoder', 'AbortController', 'console',
]))

let script;
try {
  script = new vm.Script(src, { filename: file });
} catch (e) {
  if (/Illegal return statement/.test(e.message)) {
    // Node wraps a CommonJS module body in a function, so a top-level `return`
    // -- used by the CPU-governor helper entry in warp-wireproxy-cpu -- is legal
    // at runtime but not in a bare script. Re-parse with the same wrapper.
    try {
      // The shebang is only legal as the first line of a script, not inside a
      // function body, so drop it before wrapping.
      const body = src.replace(/^#![^\n]*\n/, '');
      script = new vm.Script(
        `(function(exports, require, module, __filename, __dirname){\n${body}\n})`,
        { filename: file },
      );
    } catch (e2) {
      console.error(`FAIL parse: ${e2.message}`);
      process.exit(1);
    }
  } else {
    console.error(`FAIL parse: ${e.message}`);
    process.exit(1);
  }
}

// Walk the AST via the inspector-free route: reuse V8's own compilation by
// scanning for `IDENT(` / `IDENT.` / bare IDENT in assignments is too noisy, so
// instead we look for the specific failure shape: a name used where a value is
// read, that is never declared with const/let/var/function/class/param.
const declared = new Set(GLOBALS);
const declareRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g;
const fnRe = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g;
const clsRe = /\bclass\s+([A-Za-z_$][\w$]*)/g;
const paramRe = /\(([^)]*)\)\s*=>/g;
const destrRe = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=/g;

let m;
while ((m = declareRe.exec(src))) declared.add(m[1]);
while ((m = fnRe.exec(src))) {
  declared.add(m[1]);
  m[2].split(',').forEach((p) => {
    const n = p.trim().split(/[=:]/)[0].trim().replace(/^\.\.\./, '');
    if (/^[A-Za-z_$][\w$]*$/.test(n)) declared.add(n);
  });
}
while ((m = clsRe.exec(src))) declared.add(m[1]);
while ((m = paramRe.exec(src))) {
  m[1].split(',').forEach((p) => {
    const n = p.trim().split(/[=:]/)[0].trim().replace(/^\.\.\./, '');
    if (/^[A-Za-z_$][\w$]*$/.test(n)) declared.add(n);
  });
}
while ((m = destrRe.exec(src))) {
  m[1].split(',').forEach((p) => {
    const n = p.trim().split(/[=:]/).pop().trim();
    if (/^[A-Za-z_$][\w$]*$/.test(n)) declared.add(n);
  });
}
// function declarations with destructured params: function f({a, b}) {}
const fnDestrRe = /\bfunction\s+[A-Za-z_$][\w$]*\s*\(\s*\{([^}]*)\}/g;
while ((m = fnDestrRe.exec(src))) {
  m[1].split(',').forEach((p) => {
    const n = p.trim().split(/[=:]/).pop().trim();
    if (/^[A-Za-z_$][\w$]*$/.test(n)) declared.add(n);
  });
}

// Strip string/template/regex literals first: config templates legitimately
// mention names like '# RELAY_HOST=...' as text, not as code.
function stripLiterals(input) {
  const out = [];
  let i = 0;
  let quote = null;
  while (i < input.length) {
    const c = input[i];
    if (quote) {
      if (c === '\\') { out.push(' ', ' '); i += 2; continue; }
      if (c === quote) { quote = null; out.push(' '); i++; continue; }
      out.push(c === '\n' ? '\n' : ' ');
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; out.push(' '); i++; continue; }
    if (c === '/' && input[i + 1] === '/') {
      while (i < input.length && input[i] !== '\n') { out.push(' '); i++; }
      continue;
    }
    if (c === '/' && input[i + 1] === '*') {
      out.push(' ', ' '); i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        out.push(input[i] === '\n' ? '\n' : ' '); i++;
      }
      if (i < input.length) { out.push(' ', ' '); i += 2; }
      continue;
    }
    out.push(c); i++;
  }
  return out.join('');
}

const codeOnly = stripLiterals(src);
const readRe = /(?<![.\w$])([A-Z][A-Z0-9_]*(?:_PATH|_PORT|_SEC|_URL|_FILE|_DIR|_TOKEN|_HOST|_NODES|_CONCURRENCY|_TRIES|_TIMEOUT_SEC))(?![.\w$])/g;
const missing = new Map();
const lines = src.split('\n');
let line = 0;
for (let i = 0; i < src.length; i++) if (src[i] === '\n') line++;
while ((m = readRe.exec(codeOnly))) {
  const name = m[1];
  if (declared.has(name)) continue;
  // ignore property-ish usage inside strings/urls: require it to look like a read
  const before = codeOnly.slice(Math.max(0, m.index - 3), m.index);
  if (/[\/=]$/.test(before.trim())) continue;      // inside a regex or path
  const after = codeOnly.slice(m.index + name.length, m.index + name.length + 12);
  if (/^\s*:/.test(after) && !/^\s*:\s*[A-Z]/.test(after)) continue; // object key
  const lineNo = codeOnly.slice(0, m.index).split('\n').length;
  if (!missing.has(name)) missing.set(name, []);
  const arr = missing.get(name);
  if (arr.length < 3) arr.push(lineNo);
}

if (missing.size) {
  console.error(`FAIL ${file}: ${missing.size} undefined identifier(s)`);
  for (const [name, ls] of missing) console.error(`  ${name}  (line ${ls.join(', ')})`);
  process.exit(1);
}
console.log(`PASS ${file}: no undefined ALL_CAPS identifiers`);
