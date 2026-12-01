'use strict';

// Runs before server.listen(). This is the only place a template can re-exec
// with a different V8 heap: --max-heap-size cannot be applied at runtime
// (v8.setFlagsFromString keeps reporting the old limit), and re-execing after
// the socket is bound means the parent keeps the port and the child dies on
// EADDRINUSE.
//
// Measured: the default isolate reported a 4288 MB heap limit and settled around
// 89 MB resident, which is most of the 200 MB budget on its own.

const LITE_HEAP_MB = 64;
const LITE_REEXEC_MARK = 'ZEN_LITE_HEAP';

if (env[LITE_REEXEC_MARK] !== '1') {
  // spawnSync, not spawn: the parent must not continue past this point at all.
  // Every async variant raced its own server.listen() call, and a 300 ms delay
  // was enough for the parent to bind first and starve the child.
  const { spawnSync } = require('child_process');
  log(`lite: re-exec with --max-heap-size=${LITE_HEAP_MB}`);
  const r = spawnSync(process.execPath, [
    `--max-heap-size=${LITE_HEAP_MB}`,
    ...process.argv.slice(1),
  ], {
    stdio: 'inherit',
    cwd: process.cwd(),
    env: { ...process.env, [LITE_REEXEC_MARK]: '1' },
  });
  if (r.error) {
    // Could not re-exec at all. Keep running in this process with the default
    // heap rather than leaving nothing behind.
    log('lite: re-exec failed, continuing here:', r.error.message);
  } else {
    // The child owned the port for its whole life; mirror its outcome so a
    // supervisor sees the same exit codes.
    process.exit(r.status == null ? 1 : r.status);
  }
}
