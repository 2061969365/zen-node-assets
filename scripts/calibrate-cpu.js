#!/usr/bin/env node
'use strict';

// Layer-1 calibration: turn two independent time series into an actionable cap.
//
//   local  : .zen/cpu-samples.jsonl  (whole-tree % measured on the box)
//   panel  : panel.jsonl             (cpu_absolute / limits.cpu polled from the
//                                     Wispbyte API by the GitHub Action)
//
// Output: the panel/local conversion factor, the panel's observed ceiling, and
// a recommended local cap that stays under it with a safety margin.
//
// Usage:
//   node scripts/calibrate-cpu.js --local .zen/cpu-samples.jsonl --panel panel.jsonl

const fs = require('fs');
const path = require('path');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch {}
  }
  return out;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const median = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pctile = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
};

const localFile = path.resolve(arg('local', path.join('.zen', 'cpu-samples.jsonl')));
const panelFile = path.resolve(arg('panel', 'panel.jsonl'));
const margin = Number(arg('margin', '0.75')); // keep 75% of the observed ceiling

const local = readJsonl(localFile).filter((r) => num(r.pct) != null);
const panel = readJsonl(panelFile).filter((r) => num(r.cpuAbsolute) != null);

console.log('== CPU calibration ==');
console.log('local samples:', local.length, localFile);
console.log('panel samples:', panel.length, panelFile);

if (!local.length) {
  console.error('no local samples: is the governor running with CPU_SAMPLE_MS set?');
  process.exit(2);
}

const localPcts = local.map((r) => num(r.pct));
const localAvg = localPcts.reduce((a, b) => a + b, 0) / localPcts.length;
console.log(`\nlocal whole-tree CPU: mean=${localAvg.toFixed(1)}% `
  + `p50=${median(localPcts)?.toFixed(1)}% p95=${pctile(localPcts, 95)?.toFixed(1)}% `
  + `max=${Math.max(...localPcts).toFixed(1)}%`);

let factor = null;
let ceiling = null;

if (panel.length) {
  const panelVals = panel.map((r) => num(r.cpuAbsolute));
  const limits = panel.map((r) => num(r.cpuLimit)).filter((v) => v != null);
  const limit = limits.length ? median(limits) : null;

  console.log(`panel cpu_absolute: mean=${(panelVals.reduce((a, b) => a + b, 0) / panelVals.length).toFixed(1)}% `
    + `p50=${median(panelVals)?.toFixed(1)}% p95=${pctile(panelVals, 95)?.toFixed(1)}% `
    + `max=${Math.max(...panelVals).toFixed(1)}%`);
  console.log(`panel limits.cpu (median): ${limit == null ? 'not reported' : limit + '%'}`);

  // Pair by nearest timestamp when both carry one; otherwise fall back to the
  // mean ratio, which is still enough to size a cap.
  const byTime = (a, b) => Math.abs(new Date(a).getTime() - new Date(b).getTime());
  const pairs = [];
  for (const p of panel) {
    const pt = new Date(p.t).getTime();
    if (!Number.isFinite(pt)) continue;
    let best = null;
    for (const l of local) {
      const lt = new Date(l.t).getTime();
      if (!Number.isFinite(lt)) continue;
      const d = byTime(p.t, l.t);
      if (d <= 60000 && (!best || d < best.d)) best = { d, l };
    }
    const pv = num(p.cpuAbsolute);
    const lv = best ? num(best.l.pct) : null;
    if (pv != null && lv != null && lv > 0.5) pairs.push(pv / lv);
  }

  const ratios = pairs.filter((r) => Number.isFinite(r) && r > 0);
  factor = ratios.length ? median(ratios) : null;

  if (factor != null) {
    console.log(`\npaired ratios: ${ratios.length} -> factor(panel/local) = ${factor.toFixed(3)}`);
    console.log(`interpretation: ${factor < 0.5
      ? 'panel reports a fraction of the tree (likely normalised by quota/cores)'
      : 'panel reports roughly the same scale as the local tree'}`);
  } else {
    console.log('\nno time-aligned pairs: extend the sampling window or align clocks (UTC)');
  }

  if (limit != null) ceiling = Math.min(pctile(panelVals, 95) ?? limit, limit);
}

// Recommendation: the local cap that lands at `margin` of the tightest observed
// panel ceiling, translated back through the measured factor.
let recommended = null;
if (factor != null && ceiling != null) {
  recommended = Math.max(5, Math.min(60, Math.round(ceiling * margin / factor)));
} else if (factor != null) {
  recommended = Math.max(5, Math.min(60, Math.round(20 * margin / factor)));
}

console.log('\n== recommendation ==');
if (recommended == null) {
  console.log('insufficient data — keep the conservative default CPU_CAP_PERCENT=15');
} else {
  console.log(`CPU_CAP_PERCENT=${recommended}`);
  console.log(`(targets ${(ceiling ?? 20).toFixed(0)}% panel peak x ${margin} margin`
    + `${factor != null ? `, factor ${factor.toFixed(3)}` : ''})`);
}

// Kill detection from the run log: a short session with no clean stop is the
// platform pulling the plug — the negative feedback the AIMD layer needs.
const runsFile = path.join(path.dirname(localFile), 'runs.jsonl');
const runs = readJsonl(runsFile);
if (runs.length) {
  const stops = runs.filter((r) => r.event === 'stop');
  const short = stops.filter((r) => num(r.uptimeSec) != null && num(r.uptimeSec) < 300);
  console.log(`\n== run history ==`);
  console.log(`sessions recorded: ${runs.filter((r) => r.event === 'start').length}, stops: ${stops.length}`);
  if (short.length) {
    console.log(`suspicious short sessions (<300s): ${short.length}`);
    for (const s of short.slice(-5)) {
      console.log(`  ${s.at} uptime=${s.uptimeSec}s peak=${s.peakPct}% stops=${s.stops}`);
    }
  }
}

const out = {
  generatedAt: new Date().toISOString(),
  local: { samples: local.length, mean: localAvg, p95: pctile(localPcts, 95) },
  panel: panel.length ? { samples: panel.length, ceiling, factor } : null,
  recommendedCapPercent: recommended,
  margin,
};
const outFile = path.resolve(arg('out', 'calibration.json'));
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log(`\nwritten: ${outFile}`);
