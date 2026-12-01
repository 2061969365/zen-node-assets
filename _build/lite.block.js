'use strict';

// ---- low-memory profile -----------------------------------------------------
//
// Only the -lite template includes this file, so nothing here can affect the
// other templates. There are no knobs: the whole point of this build is a fixed,
// predictable footprint.
//
// Measured baseline before this block (GitHub runner, PSS):
//
//   node        73.4 MB   V8 heap is the largest single item
//   sing-box    ~55 MB    Go runtime + buffers
//   zen-direct   15.9 MB  the process that actually proxies
//   --------------------------------------------------
//   idle total  ~144 MB   ... already close to the 200 MB budget, and the
//                         boot selector blows past it: 20 workers, each
//                         spawning a temporary sing-box AND zen-direct.
//
// So the peak is not the steady state, it is the probe. This block:
//   1. pins the selector to a deliberately small, fixed budget;
//   2. hands every child process a tight Go memory limit;
//   3. guarantees an upstream socket error can never take the node down;
//   4. reports its own tree footprint so the number is observable.

// --- fixed probe budget ----------------------------------------------------
// Two workers is the number that keeps the peak under budget:
//   2 x (sing-box ~30 MB with GOMEMLIMIT=20MiB + zen-direct ~16 MB) ~= 92 MB
//   + this process ~60 MB = ~152 MB.
// The selector runs candidates in waves, so coverage is unchanged; only the
// multiplier is. Higher values were measured over 200 MB.
//
// This MUST happen before vpngate.block.js runs: those constants are computed
// once at module load from env, so assigning them here is what actually takes
// effect. Hard-assigned, not defaulted -- this build has one fixed profile.
const LITE_PROBE_CONCURRENCY = 2;
const LITE_PROBE_PHASE1 = 16;
const LITE_PROBE_CANDIDATES = 24;

env.VPNGATE_CONCURRENCY = String(LITE_PROBE_CONCURRENCY);
env.VPNGATE_PHASE1_CONCURRENCY = String(LITE_PROBE_PHASE1);
env.VPNGATE_MAX_CANDIDATES = String(LITE_PROBE_CANDIDATES);

// --- tight Go limits for every child ---------------------------------------
// core.js reads these when it starts sing-box; the values here replace its
// defaults because this block runs after core.js has been laid down.
const LITE_GOMEMLIMIT = '20MiB';
const LITE_GOGC = '25';
// Cap the scheduler width: on an 8-core runner sing-box otherwise sizes its
// internal pools for 8 concurrent workers.
const LITE_GO_MAXPROCS = 2;

// --- crash guards ----------------------------------------------------------
// An upstream ECONNRESET used to terminate the whole process ("Unhandled 'error'
// event ... Node.js v24.22.3"). Losing one egress connection must never stop the
// node, so both escapes are absorbed and logged.
process.on('uncaughtException', (e) => {
  log('uncaughtException (kept alive):', (e && e.message) || String(e));
});
process.on('unhandledRejection', (e) => {
  log('unhandledRejection (kept alive):', (e && e.message) || String(e));
});

// --- child environment -----------------------------------------------------
// startSingbox and startGateway read these from env, so pinning them here makes
// every child inherit the low-memory profile without touching core.js.
env.SINGBOX_GOMEMLIMIT = LITE_GOMEMLIMIT;
env.SINGBOX_GOGC = LITE_GOGC;
env.GOMEMLIMIT = LITE_GOMEMLIMIT;
env.GOGC = LITE_GOGC;

// GOMEMLIMIT is a soft ceiling: the Go runtime slows allocation near it but
// does not hand pages back promptly, so sing-box still sat at 65 MB. GOMEMLIMIT
// plus a low GOGC is the pair that actually keeps the live heap small, and
// GODEBUG=madvdontneed=1 makes the scavenger return freed spans to the OS
// immediately instead of sitting on them.
env.GODEBUG = 'madvdontneed=1';
env.MALLOC_ARENA_MAX = '2';

// sing-box defaults to one worker per core, and every worker costs a goroutine
// stack plus its own buffers. The node is I/O bound, not CPU bound.
env.GOMAXPROCS = String(LITE_GO_MAXPROCS);

// --- V8 heap, applied by re-exec ------------------------------------------
// --max-old-space-size cannot be changed once the isolate exists, so the only
// way to enforce it is a re-exec. Measured: the default heap grew to 89 MB,
// which alone is most of the budget. Re-exec once, guarded by a marker so a
// restart loop is impossible.
const LITE_HEAP_MB = 40;
const LITE_REEXEC_MARK = 'ZEN_LITE_HEAP';
if (env[LITE_REEXEC_MARK] !== '1') {
  try {
    // --max-old-space-size is NOT the total heap: on Node 24 it reported a
    // 232 MB limit for a "40 MB" setting, because new-space and code-space sit
    // outside it. --max-heap-size caps the whole heap and reports 40 MB.
    const self = spawn(process.execPath, [
      `--max-heap-size=${LITE_HEAP_MB}`,
      '--max-semi-space-size=2',
      '--optimize-for-size',
      ...process.argv.slice(1),
    ], {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: { ...process.env, [LITE_REEXEC_MARK]: '1' },
    });
    self.on('exit', (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      else process.exit(code == null ? 0 : code);
    });
    self.on('error', (e) => log('lite re-exec failed:', e.message));
    log(`lite: re-exec with --max-heap-size=${LITE_HEAP_MB}`);
    // This generation must not start a second copy of the stack.
    setTimeout(() => process.exit(0), 2000);
  } catch (e) {
    log('lite re-exec threw:', (e && e.message) || String(e));
  }
}

// --- self measurement ------------------------------------------------------
function liteReadPssKb(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const m = s.match(/^Pss:\s+(\d+) kB/m);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function liteChildren() {
  try {
    return fs
      .readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

// PSS of this process plus its direct children (sing-box, zen-direct). PSS is
// what a container limit is enforced against, so it is the number worth
// reporting; RSS double-counts shared pages.
function liteFootprint() {
  const self = liteReadPssKb(process.pid);
  const parts = [];
  let tree = self;
  for (const pid of liteChildren()) {
    const kb = liteReadPssKb(pid);
    if (!kb) continue;
    let comm = '';
    try {
      comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    } catch {}
    parts.push({ pid, comm, pssMb: Math.round(kb / 1024) });
    tree += kb;
  }
  return {
    selfMb: Math.round(self / 1024),
    treeMb: Math.round(tree / 1024),
    children: parts,
  };
}

// --- expose it -------------------------------------------------------------
const _liteStatus = status;
status = async function () {
  const s = await _liteStatus();
  s.lite = {
    probeConcurrency: LITE_PROBE_CONCURRENCY,
    gomemlimit: LITE_GOMEMLIMIT,
    goHeapMb: Math.round((process.memoryUsage().heapUsed || 0) / 1048576),
    footprint: liteFootprint(),
  };
  return s;
};

const _liteManifest = manifest;
manifest = function () {
  const m = _liteManifest();
  if (!m.capabilities.includes('lite')) m.capabilities.push('lite');
  m.lite = { probeConcurrency: LITE_PROBE_CONCURRENCY, gomemlimit: LITE_GOMEMLIMIT };
  return m;
};

log(
  `lite profile: probe concurrency=${LITE_PROBE_CONCURRENCY} `
  + `GOMEMLIMIT=${LITE_GOMEMLIMIT} GOGC=${LITE_GOGC}`,
);
