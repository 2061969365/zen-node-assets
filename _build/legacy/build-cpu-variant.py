import io
import os
import shutil

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SRC = os.path.join(ROOT, 'warp-wireproxy', 'index.js')
DST_DIR = os.path.join(ROOT, 'warp-wireproxy-cpu')
DST = os.path.join(DST_DIR, 'index.js')

os.makedirs(DST_DIR, exist_ok=True)
shutil.copyfile(SRC, DST)
src = io.open(DST, encoding='utf-8').read()

# ---- 1) header comment ------------------------------------------------------
old_hdr = " * Template: warp-wireproxy\n * Version:  2026.12.02.1"
new_hdr = " * Template: warp-wireproxy-cpu\n * Version:  2026.12.02.2"
assert old_hdr in src, 'header anchor'
src = src.replace(old_hdr, new_hdr, 1)

old_mgmt = " *   POST /_zen/node/v1/rollback    restore index.js.bak\n */"
new_mgmt = """ *   POST /_zen/node/v1/rollback    restore index.js.bak
 *
 * CPU cap (this variant):
 *   CPU_CAP_PERCENT=50   rolling-average cap on the WHOLE process tree
 *                        (node + wireproxy + grandchildren), % of one core
 *                        (100 = one full core, tree summed). 0 = disabled.
 *   CPU_TICK_MS=250      sampling period (also bounds pause granularity)
 *   CPU_WINDOW_SEC=15    rolling-average window; short bursts stay free,
 *                        only the average is capped (how the platform meters)
 *   CPU_MAX_PAUSE_MS=225 longest single SIGSTOP pause (default = 90% of the
 *                        tick; keeps /healthz answering quickly)
 *   A tiny helper process (same file, env-marked) duty-cycles SIGSTOP/SIGCONT
 *   on the tree to hold the average at the cap. Fail-open: if the helper or
 *   /proc is missing, the node runs uncapped but alive.
 */"""
assert old_mgmt in src, 'management block anchor'
src = src.replace(old_mgmt, new_mgmt, 1)

# ---- 2) governor module + worker early-exit, before const TEMPLATE ----------
anchor = "const TEMPLATE = 'warp-wireproxy';"
gov = r'''// ---- CPU governor (warp-wireproxy-cpu) ------------------------------------
// Free panels meter the *average* CPU of the container and, when it stays high,
// kill the server silently and refuse restarts for hours ("stopped N times in
// the last 24 hours for using too much CPU"). There is no advance warning, so
// the only defense is a hard cap. A process cannot SIGSTOP itself (its own
// bookkeeping would freeze), so index.js spawns a tiny helper (this same file,
// env-marked) that watches the full process tree from /proc and duty-cycles
// SIGSTOP/SIGCONT: run ~cap/usage of each tick, pause the rest. /healthz keeps
// answering (pauses <= CPU_MAX_PAUSE_MS), and short bursts are free because the
// cap applies to the rolling window, not the instantaneous value.

function cpuGovernorWorkerMain() {
  const fs2 = require('fs');
  const path2 = require('path');
  const TICK_MS = Math.max(100, Number(process.env.CPU_TICK_MS) || 250);
  const WINDOW_SEC = Math.max(3, Number(process.env.CPU_WINDOW_SEC) || 15);
  // The pause budget must be deep enough for the duty cycle: with the default
  // 250ms tick a 225ms (90%) pause floor reaches ~10% duty, which holds the cap
  // even against a heavy multi-core burner tree.
  const MAX_PAUSE_MS = Math.min(
    Math.round(TICK_MS * 0.9),
    Math.max(50, Number(process.env.CPU_MAX_PAUSE_MS) || Math.round(TICK_MS * 0.9)),
  );
  const CAP = Math.max(1, Number(process.env.CPU_CAP_PERCENT) || 50);
  const ROOT = process.ppid;
  const SELF = process.pid;
  const HZ = 100; // USER_HZ on Linux; /proc tick accounting unit
  const RING_MAX = Math.max(4, Math.round((WINDOW_SEC * 1000) / TICK_MS));

  let logPath = null;
  try {
    const dir = process.env.LOG_DIR || '.zen';
    fs2.mkdirSync(dir, { recursive: true });
    logPath = path2.join(dir, 'cpu-governor.log');
  } catch {}
  const wlog = (msg) => {
    if (!logPath) return;
    try { fs2.appendFileSync(logPath, new Date().toISOString() + ' ' + msg + '\n'); } catch {}
  };

  const readTicks = (pid) => {
    try {
      const raw = fs2.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const rest = raw.slice(raw.lastIndexOf(')') + 2).trim().split(' ');
      // rest[0]=state(field3); ppid=field4=>rest[1]; utime=field14=>rest[11]; stime=field15=>rest[12]
      return { ppid: Number(rest[1]), ticks: Number(rest[11]) + Number(rest[12]) };
    } catch { return null; }
  };

  const scanTree = () => {
    let names;
    try { names = fs2.readdirSync('/proc'); } catch { return null; }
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
        if (pid !== SELF && ppid === cur) { tree.push(pid); stack.push(pid); }
      }
    }
    if (ticks.has(ROOT)) tree.push(ROOT);
    return { tree, ticks };
  };

  const ring = [];
  let prev = null;
  let lastBatch = [];
  let lastPauseMs = 0;
  let stops = 0;
  let throttledMs = 0;
  let lastAvg = 0;

  // ---- calibration sampling (layer 1) --------------------------------------
  // The platform meters from the outside and we cannot read its number from
  // here, so the only way to learn the real policy is a time series plus the
  // process lifetime it belongs to. Samples are buffered and appended in blocks
  // so a 250ms tick never turns into 250ms of synchronous disk I/O.
  const SAMPLE_MS = Math.max(1000, Number(process.env.CPU_SAMPLE_MS) || 5000);
  const SAMPLE_FILE = path2.join(LOG_DIR || '.zen', 'cpu-samples.jsonl');
  const RUNS_FILE = path2.join(LOG_DIR || '.zen', 'runs.jsonl');
  let sampleBuf = [];
  let lastSampleAt = 0;
  let runStartedAt = Date.now();
  let peakPct = 0;

  const flushSamples = () => {
    if (!sampleBuf.length) return;
    try { fs2.appendFileSync(SAMPLE_FILE, sampleBuf.join('\n') + '\n'); sampleBuf = []; } catch {}
  };

  const recordRunStart = (reason) => {
    runStartedAt = Date.now();
    peakPct = 0;
    try {
      fs2.appendFileSync(RUNS_FILE, JSON.stringify({
        event: 'start',
        at: new Date(runStartedAt).toISOString(),
        pid: ROOT,
        cap: CAP,
        tickMs: TICK_MS,
        windowSec: WINDOW_SEC,
        reason: reason,
      }) + '\n');
    } catch {}
  };

  const contBatch = (batch) => {
    for (const pid of batch) { try { process.kill(pid, 'SIGCONT'); } catch {} }
  };

  const workerExit = () => {
    try { contBatch(lastBatch); } catch {}
    flushSamples();
    // A 'stop' record whose uptime is far below a normal session, followed by a
    // fresh 'start' with no 'clean' marker, is the platform killing us — the
    // only reliably observable signal that the cap is still too high.
    try {
      fs2.appendFileSync(RUNS_FILE, JSON.stringify({
        event: 'stop',
        at: new Date().toISOString(),
        pid: ROOT,
        uptimeSec: Math.round((Date.now() - runStartedAt) / 1000),
        peakPct: Number(peakPct.toFixed(1)),
        stops: stops,
        throttledMs: throttledMs,
        secondsThrottled: Number((throttledMs / 1000).toFixed(1)),
      }) + '\n');
    } catch {}
    wlog('worker exit stops=' + stops + ' throttledMs=' + throttledMs);
    process.exit(0);
  };
  process.on('SIGTERM', workerExit);
  process.on('SIGINT', workerExit);

  recordRunStart('worker');
  wlog('worker start root=' + ROOT + ' cap=' + CAP + '% tick=' + TICK_MS + 'ms window=' + WINDOW_SEC + 's maxPause=' + MAX_PAUSE_MS + 'ms');

  setInterval(() => {
    try {
      if (process.ppid !== ROOT) { workerExit(); return; } // parent died/restarted
      const snap = scanTree();
      if (!snap) {
        wlog('no /proc — exiting, app runs uncapped (fail-open)');
        workerExit();
        return;
      }
      const now = Date.now();
      if (prev) {
        const dt = (now - prev.time) / 1000;
        let used = 0;
        for (const pid of snap.tree) {
          const before = prev.ticks.get(pid);
          const after = snap.ticks.get(pid);
          if (before != null && after != null && after >= before) used += after - before;
        }
        // pct over the full interval (what the platform meters); demand over
        // RUN time only (what the controller needs to size the next pause).
        const pct = dt > 0 ? (used / HZ / dt) * 100 : 0;
        const runSec = Math.max(0.05, dt - lastPauseMs / 1000);
        const demand = (used / HZ / runSec) * 100;
        ring.push(pct);
        if (ring.length > RING_MAX) ring.shift();
        const avg = ring.reduce((a, b) => a + b, 0) / ring.length;
        lastAvg = avg;
        if (pct > peakPct) peakPct = pct;

        // Layer-1 calibration sample: instantaneous whole-tree %, the rolling
        // average, and what the controller believes the raw demand is.
        if (now - lastSampleAt >= SAMPLE_MS) {
          lastSampleAt = now;
          sampleBuf.push(JSON.stringify({
            t: new Date(now).toISOString(),
            uptimeSec: Math.round((now - runStartedAt) / 1000),
            pct: Number(pct.toFixed(2)),
            avg: Number(avg.toFixed(2)),
            demand: Number(demand.toFixed(2)),
            cap: CAP,
            stops: stops,
            procs: snap.tree.length,
          }));
          if (sampleBuf.length >= 12) flushSamples();
        }
        if (avg > CAP) {
          const pause = Math.min(MAX_PAUSE_MS, Math.round(TICK_MS * (1 - CAP / Math.max(demand, avg))));
          lastPauseMs = pause;
          const batch = [];
          for (const pid of snap.tree) {
            if (pid === SELF) continue;
            if (!readTicks(pid)) continue; // vanished between scan and signal
            try { process.kill(pid, 'SIGSTOP'); batch.push(pid); } catch {}
          }
          if (batch.length) {
            lastBatch = batch;
            stops++;
            throttledMs += pause;
            if (stops === 1 || stops % 20 === 0) {
              wlog('throttle avg=' + avg.toFixed(1) + '% cap=' + CAP + '% pause=' + pause + 'ms stops=' + stops);
            }
            setTimeout(() => contBatch(batch), pause);
          } else {
            lastPauseMs = 0;
          }
        } else {
          lastPauseMs = 0;
        }
      }
      prev = { time: now, ticks: snap.ticks };
    } catch (e) {
      wlog('worker tick error: ' + (e && e.message));
    }
  }, TICK_MS);
}

const cpuGovernor = {
  enabled: false,
  capPercent: 0,
  tickMs: 0,
  windowSec: 0,
  maxPauseMs: 0,
  helperPid: 0,
  startedAt: 0,
  lastError: '',
};

function startCpuGovernor() {
  cpuGovernor.capPercent = Math.max(0, Number(process.env.CPU_CAP_PERCENT ?? 50));
  cpuGovernor.tickMs = Math.max(100, Number(process.env.CPU_TICK_MS) || 250);
  cpuGovernor.windowSec = Math.max(3, Number(process.env.CPU_WINDOW_SEC) || 15);
  cpuGovernor.maxPauseMs = Math.min(
    Math.round(cpuGovernor.tickMs * 0.9),
    Math.max(50, Number(process.env.CPU_MAX_PAUSE_MS) || Math.round(cpuGovernor.tickMs * 0.9)),
  );
  if (!(cpuGovernor.capPercent > 0)) {
    log('cpu governor disabled (CPU_CAP_PERCENT=0)');
    return;
  }
  if (process.platform !== 'linux') {
    cpuGovernor.lastError = 'needs Linux /proc — running without a cap (fail-open)';
    log('cpu governor: ' + cpuGovernor.lastError);
    return;
  }
  // startAll() runs on every restart/reload, so without this guard each cycle
  // would spawn another governor helper and they would all fight over SIGSTOP.
  if (cpuGovernor.helperPid > 0) {
    try {
      process.kill(cpuGovernor.helperPid, 0);
      return;
    } catch {}
  }
  try {
    const helper = spawn(process.execPath, [__filename], {
      env: Object.assign({}, process.env, { __ZEN_CPU_GOVERNOR: '1' }),
      stdio: 'ignore',
    });
    cpuGovernor.helperPid = helper.pid || 0;
    cpuGovernor.enabled = true;
    cpuGovernor.startedAt = Date.now();
    helper.on('exit', (code, signal) => {
      cpuGovernor.enabled = false;
      cpuGovernor.lastError = 'helper exited code=' + code + ' signal=' + (signal || '');
      log('cpu governor helper stopped: ' + cpuGovernor.lastError);
    });
    helper.unref();
    log('cpu governor started helper=' + cpuGovernor.helperPid + ' cap=' + cpuGovernor.capPercent + '%');
  } catch (e) {
    cpuGovernor.lastError = 'helper spawn failed: ' + e.message;
    log('cpu governor: ' + cpuGovernor.lastError);
  }
}

function cpuGovernorStatus() {
  let helperAlive = false;
  if (cpuGovernor.helperPid > 0) {
    try { process.kill(cpuGovernor.helperPid, 0); helperAlive = true; } catch {}
  }
  return {
    enabled: cpuGovernor.enabled,
    helperAlive: helperAlive,
    helperPid: cpuGovernor.helperPid,
    capPercent: cpuGovernor.capPercent,
    tickMs: cpuGovernor.tickMs,
    windowSec: cpuGovernor.windowSec,
    maxPauseMs: cpuGovernor.maxPauseMs,
    startedAt: cpuGovernor.startedAt ? new Date(cpuGovernor.startedAt).toISOString() : '',
    lastError: cpuGovernor.lastError,
  };
}

// Helper entry: stop evaluating the app entirely (CommonJS allows top-level return).
if (process.env.__ZEN_CPU_GOVERNOR === '1') {
  cpuGovernorWorkerMain();
  return;
}

'''
assert anchor in src, 'TEMPLATE anchor'
src = src.replace(anchor, gov + anchor, 1)

# ---- 3) name consts ---------------------------------------------------------
src = src.replace("const TEMPLATE = 'warp-wireproxy';", "const TEMPLATE = 'warp-wireproxy-cpu';", 1)
src = src.replace("const VERSION = '2026.12.02.1';", "const VERSION = '2026.12.02.2';", 1)
src = src.replace("const DEFAULT_NODE_ID = 'warp-wireproxy-1';", "const DEFAULT_NODE_ID = 'warp-wireproxy-cpu-1';", 1)

# ---- 4) tail extension block (same pattern the file already uses) -----------
tail = r'''

// ---- CPU governor extension (warp-wireproxy-cpu) ---------------------------
startAll = (function (orig) {
  return async function () {
    startCpuGovernor(); // cap in place before boot probing / downloads burn CPU
    return orig();
  };
})(startAll);

status = (function (orig) {
  return async function () {
    const s = await orig();
    s.cpuGovernor = cpuGovernorStatus();
    return s;
  };
})(status);

manifest = (function (orig) {
  return function () {
    const m = orig();
    m.cpuGovernor = {
      capPercent: cpuGovernor.capPercent,
      tickMs: cpuGovernor.tickMs,
      windowSec: cpuGovernor.windowSec,
      maxPauseMs: cpuGovernor.maxPauseMs,
    };
    return m;
  };
})(manifest);

process.on('exit', () => {
  if (cpuGovernor.helperPid > 0) {
    try { process.kill(cpuGovernor.helperPid, 'SIGTERM'); } catch {}
  }
});
'''
src = src.rstrip() + tail

io.open(DST, 'w', encoding='utf-8', newline='\n').write(src)
print('BUILT', DST, len(src), 'bytes')
