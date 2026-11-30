#!/usr/bin/env node
'use strict';

// CI harness: compare whole-tree CPU with and without the warp-wireproxy-cpu
// governor, on the same runner, back to back.
//
//   Phase A (baseline): N busy-loop burners, no governor.
//   Phase B (capped):   same burners + the REAL governor worker taken straight
//                       from warp-wireproxy-cpu/index.js (__ZEN_CPU_GOVERNOR=1).
//
// CPU accounting is identical to the governor's own: /proc/<pid>/stat utime+stime
// summed over the tree (root = this harness), % of one core (200% = two cores).

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const HZ = 100;
const BURNERS = Math.max(1, Number(process.env.BURNERS) || 2);
const PHASE_SEC = Math.max(10, Number(process.env.PHASE_SEC) || 30);
const CAP = Math.max(1, Number(process.env.CPU_CAP_PERCENT) || 50);
const SAMPLE_MS = 500;
const TEMPLATE = path.resolve(__dirname, '..', 'warp-wireproxy-cpu', 'index.js');
const SCRATCH = path.resolve(process.env.LOG_DIR || path.join(__dirname, '..', '.zen-ci'));
const ROOT = process.pid;

function readTicks(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = raw.slice(raw.lastIndexOf(')') + 2).trim().split(' ');
    return { ppid: Number(rest[1]), ticks: Number(rest[11]) + Number(rest[12]) };
  } catch {
    return null;
  }
}

// Whole tree under ROOT, plus ROOT itself (the governor worker, if present, is
// included on purpose: the platform meters everything in the container).
function scanTree() {
  let names;
  try {
    names = fs.readdirSync('/proc');
  } catch {
    return null;
  }
  const ppids = new Map();
  const ticks = new Map();
  for (const n of names) {
    const c = n.charCodeAt(0);
    if (c < 48 || c > 57) continue;
    const pid = Number(n);
    const t = readTicks(pid);
    if (!t) continue;
    ppids.set(pid, t.ppid);
    ticks.set(pid, t.ticks);
  }
  const tree = [];
  const stack = [ROOT];
  while (stack.length) {
    const cur = stack.pop();
    for (const [pid, ppid] of ppids) {
      if (ppid === cur) { tree.push(pid); stack.push(pid); }
    }
  }
  if (ticks.has(ROOT)) tree.push(ROOT);
  return { tree, ticks };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function measure(label, sec) {
  const t0 = Date.now();
  const end = t0 + sec * 1000;
  let prev = scanTree();
  let prevTime = Date.now();
  let used = 0;
  let elapsed = 0;
  let peak = 0;
  let maxGap = 0;
  let last = Date.now();
  while (Date.now() < end) {
    await sleep(SAMPLE_MS);
    const now = Date.now();
    maxGap = Math.max(maxGap, now - last - SAMPLE_MS);
    last = now;
    const snap = scanTree();
    if (!snap || !prev) continue;
    const dt = (now - prevTime) / 1000;
    let tickDelta = 0;
    for (const pid of snap.tree) {
      const before = prev.ticks.get(pid);
      const after = snap.ticks.get(pid);
      if (before != null && after != null && after >= before) tickDelta += after - before;
    }
    const pct = dt > 0 ? (tickDelta / HZ / dt) * 100 : 0;
    used += tickDelta;
    elapsed += dt;
    peak = Math.max(peak, pct);
    prev = snap;
    prevTime = now;
    process.stdout.write(`  [${label}] t+${Math.round((now - t0) / 1000)}s cpu=${pct.toFixed(0)}%\n`);
  }
  return {
    label,
    avg: elapsed > 0 ? (used / HZ / elapsed) * 100 : 0,
    peak,
    maxGap,
  };
}

function startBurners() {
  const kids = [];
  for (let i = 0; i < BURNERS; i++) {
    // Accumulate so V8 cannot optimise the loop away.
    const child = spawn(process.execPath, ['-e', 'let x=0; for(;;){ x+=Math.sqrt(Math.random()); if (x>1e300) x=0; }'], {
      stdio: 'ignore',
    });
    kids.push(child);
  }
  return kids;
}

function killAll(kids) {
  for (const k of kids) {
    try { k.kill('SIGKILL'); } catch {}
  }
}

function summaryRow(r) {
  return `| ${r.label} | ${r.avg.toFixed(1)}% | ${r.peak.toFixed(0)}% | ${Math.round(r.maxGap)}ms |`;
}

(async () => {
  if (!fs.existsSync(TEMPLATE)) {
    console.error('template not found:', TEMPLATE);
    process.exit(2);
  }
  fs.mkdirSync(SCRATCH, { recursive: true });

  console.log(`== CPU governor A/B test ==`);
  console.log(`template=${TEMPLATE}`);
  console.log(`burners=${BURNERS} phaseSec=${PHASE_SEC} cap=${CAP}% sampleMs=${SAMPLE_MS}\n`);

  // ---- Phase A: baseline -------------------------------------------------
  console.log('Phase A (不限制 / baseline): starting burners...');
  let burners = startBurners();
  await sleep(1500); // let them reach full speed
  const a = await measure('A 不限制', PHASE_SEC);
  killAll(burners);
  await sleep(800);

  // ---- Phase B: with governor -------------------------------------------
  console.log('Phase B (限制 / capped): starting burners + governor worker...');
  burners = startBurners();
  const gov = spawn(process.execPath, [TEMPLATE], {
    env: Object.assign({}, process.env, {
      __ZEN_CPU_GOVERNOR: '1',
      CPU_CAP_PERCENT: String(CAP),
      CPU_TICK_MS: '500',
      CPU_WINDOW_SEC: '15',
      CPU_MAX_PAUSE_MS: '250',
      LOG_DIR: SCRATCH,
    }),
    stdio: 'ignore',
  });
  await sleep(1500);
  const govAliveAtStart = (() => { try { process.kill(gov.pid, 0); return true; } catch { return false; } })();
  const b = await measure('B 限制', PHASE_SEC);
  const govAliveAtEnd = (() => { try { process.kill(gov.pid, 0); return true; } catch { return false; } })();
  killAll(burners);
  try { gov.kill('SIGTERM'); } catch {}
  await sleep(500);

  // ---- Verdict ------------------------------------------------------------
  let govLog = '';
  try { govLog = fs.readFileSync(path.join(SCRATCH, 'cpu-governor.log'), 'utf8'); } catch {}
  const stops = (govLog.match(/throttle/g) || []).length;

  const reduction = a.avg > 0 ? (1 - b.avg / a.avg) * 100 : 0;
  const table = [
    '| 阶段 | 平均 CPU（整树） | 峰值 | 最大响应停顿 |',
    '| --- | --- | --- | --- |',
    summaryRow(a),
    summaryRow(b),
    `| 变化 | **-${reduction.toFixed(0)}%** | | |`,
  ].join('\n');

  console.log('\n== 结果 / results ==');
  console.log(table);
  console.log(`\ngovernor worker alive during test: start=${govAliveAtStart} end=${govAliveAtEnd}`);
  console.log(`throttle events logged: ${stops}`);
  console.log('\n-- cpu-governor.log --\n' + (govLog || '(missing)'));

  const checks = [
    ['baseline burns CPU (avg > 150%)', a.avg > 150],
    [`capped avg <= ${CAP * 1.35}% (cap*1.35)`, b.avg <= CAP * 1.35],
    ['capped avg <= baseline*0.6', b.avg <= a.avg * 0.6],
    ['governor throttled at least once', stops >= 1],
    ['governor worker stayed alive', govAliveAtStart && govAliveAtEnd],
  ];
  let failed = 0;
  console.log('\n== 断言 / assertions ==');
  for (const [name, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (!ok) failed++;
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## CPU 限速 A/B 对照（cap=${CAP}%）\n\n${table}\n\n`
      + `限速降幅: **-${reduction.toFixed(0)}%**，节流事件 ${stops} 次，`
      + `断言 ${checks.length - failed}/${checks.length} 通过\n`,
    );
  }

  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('harness error:', e);
  process.exit(2);
});
