#!/usr/bin/env node
'use strict';

// Panel-side sampler for layer-1 calibration.
//
// Logs in with the same credential format the restart workflow uses
// (WISPBYTE_1 = email-----password), then polls the panel's own numbers:
//
//   GET /client/api/servers/status   -> cpu_absolute, current_state
//   plus the resource limits the console renders
//
// Output: panel.jsonl  { t, identifier, cpuAbsolute, cpuLimit, state }
//
// The point is not to control anything — it is to capture the *authoritative*
// number the platform meters, so the local cap can be derived instead of guessed.

const fs = require('fs');
const path = require('path');

const BASE = 'https://wispbyte.com';
const OUT = path.resolve(process.env.PANEL_OUT || 'panel.jsonl');
const COUNT = Math.max(1, Number(process.env.PANEL_SAMPLES) || 12);
const INTERVAL_MS = Math.max(2000, Math.round((Number(process.env.PANEL_INTERVAL_SEC) || 15) * 1000));

function parseAccount(raw) {
  if (!raw) return null;
  const i = raw.indexOf('-----');
  if (i <= 0) return null;
  const email = raw.slice(0, i).trim();
  const password = raw.slice(i + 5).trim();
  return email && password ? { email, password } : null;
}

class CookieJar {
  constructor() { this.map = new Map(); }
  absorb(res) {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of raw) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) this.map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  header() { return [...this.map].map(([k, v]) => `${k}=${v}`).join('; '); }
}

async function login(acct, jar) {
  const res = await fetch(`${BASE}/client`, {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120' },
    redirect: 'manual',
  });
  jar.absorb(res);
  const html = await res.text();

  // The SPA carries the Turnstile sitekey; solving it headlessly is out of scope
  // for calibration, so a cookie-based session is required. Fail loudly instead
  // of silently producing an empty series.
  if (/login-email|Log in/.test(html)) {
    throw new Error('panel session required: provide WISPBYTE_COOKIE (logged-in cookie)');
  }
  return html;
}

async function getJson(jar, pathname) {
  const res = await fetch(`${BASE}${pathname}`, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120',
      accept: 'application/json',
      cookie: jar.header(),
    },
  });
  jar.absorb(res);
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { _raw: text.slice(0, 200), _status: res.status }; }
}

(async () => {
  const jar = new CookieJar();
  const cookie = String(process.env.WISPBYTE_COOKIE || '').trim();
  if (cookie) {
    for (const part of cookie.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) jar.map.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
  } else {
    const acct = parseAccount(process.env.WISPBYTE_1);
    if (!acct) {
      console.error('need WISPBYTE_COOKIE, or WISPBYTE_1 in email-----password form');
      process.exit(2);
    }
    await login(acct, jar);
  }

  const lines = [];
  let limit = null;
  for (let i = 0; i < COUNT; i++) {
    const data = await getJson(jar, '/client/api/servers/status');
    const servers = Array.isArray(data.servers) ? data.servers : [];
    if (!servers.length) {
      console.error('no servers in panel response:', JSON.stringify(data).slice(0, 300));
      break;
    }
    const now = new Date().toISOString();
    for (const s of servers) {
      const cpu = Number(s.cpu_absolute);
      const lim = Number(s.cpu_limit ?? s.cpuLimit ?? s.limits?.cpu ?? NaN);
      if (Number.isFinite(lim)) limit = lim;
      lines.push(JSON.stringify({
        t: now,
        identifier: s.identifier,
        cpuAbsolute: Number.isFinite(cpu) ? Number(cpu.toFixed(2)) : null,
        cpuLimit: Number.isFinite(lim) ? lim : limit,
        state: s.current_state ?? null,
      }));
    }
    const sample = servers[0];
    console.log(`[${now}] ${servers.length} server(s) `
      + `cpu_absolute=${sample?.cpu_absolute} limit=${limit ?? 'n/a'} state=${sample?.current_state}`);
    if (i < COUNT - 1) await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }

  fs.writeFileSync(OUT, lines.join('\n') + (lines.length ? '\n' : ''));
  console.log(`\nwrote ${lines.length} samples -> ${OUT}`);
  if (!lines.length) process.exit(1);
})().catch((e) => {
  console.error('panel sampler failed:', e.message);
  process.exit(2);
});
