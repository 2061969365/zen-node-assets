'use strict';

// Runs before server.listen(). This is the only place a template can re-exec
// with a different V8 heap: --max-heap-size cannot be applied at runtime
// (v8.setFlagsFromString reports the old limit), and re-execing after the
// socket is bound means the parent keeps the port and wins the race.

// --- V8 heap, applied by re-exec ------------------------------------------
// --max-old-space-size cannot be changed once the isolate exists, so the only
// way to enforce it is a re-exec. Measured: the default heap grew to 89 MB,
// which alone is most of the budget. Re-exec once, guarded by a marker so a
// restart loop is impossible.
const LITE_HEAP_MB = 64;
const LITE_REEXEC_MARK = 'ZEN_LITE_HEAP';
if (env[LITE_REEXEC_MARK] !== '1') {
  try {
    // --max-old-space-size is NOT the total heap: on Node 24 it reported a
    // 232 MB limit for a "40 MB" setting, because new-space and code-space sit
    // outside it. --max-heap-size caps the whole heap and reports 40 MB.
    // Only the heap ceiling: --optimize-for-size together with a 2 MB
    // semi-space starved the isolate and the child died before binding.
    const self = spawn(process.execPath, [
      `--max-heap-size=${LITE_HEAP_MB}`,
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
    self.on('error', (e) => {
      // Could not spawn at all: keep running here with the default heap rather
      // than leaving no process.
      log('lite re-exec failed, continuing in this process:', e.message);
    });
    log(`lite: re-exec with --max-heap-size=${LITE_HEAP_MB} argv=${JSON.stringify(process.argv.slice(1))}`);
    // Leave only after the child is actually running (the 'spawn' event fires
    // once the process exists). Exiting before that killed it in practice: the
    // child started with no environment and died on "PORT is required".
    self.once('spawn', () => {
      // Nothing has bound the port yet, so the child is the only listener.
      setTimeout(() => process.exit(0), 300);
    });
    self.once('exit', (code, signal) => {
      log('lite child exited early:', code, signal);
      if (signal) process.kill(process.pid, signal);
      process.exit(code == null ? 1 : code);
    });
  } catch (e) {
    log('lite re-exec threw, continuing in this process:', (e && e.message) || String(e));
  }
}
