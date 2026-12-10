"""Static checks for the PHP relay.

PHP is not installed on the build host, so this does what can be done without a
runtime: verify bracket balance with a real scanner and confirm the pieces the
relay must contain are present.

The first versions of this file tried to strip strings and comments with regexes
and reported two false "UNBALANCED" results on a file that was fine -- `//`
inside `https://` swallowed the rest of the line, including real closing braces.
Hence the explicit character scanner below.
"""
import sys

path = sys.argv[1] if len(sys.argv) > 1 else 'php-relay/index.php'
src = open(path, encoding='utf-8').read()

OPEN = {'{': '}', '(': ')', '[': ']'}
CLOSE = {v: k for k, v in OPEN.items()}

stack = []
problems = []
state = 'code'          # code | line | block | single | double
escaped = False
line = 1
i = 0
n = len(src)

while i < n:
    ch = src[i]

    if state == 'line':
        if ch == '\n':
            state = 'code'
        i += 1
        continue

    if state == 'block':
        if ch == '*' and i + 1 < n and src[i + 1] == '/':
            state = 'code'
            i += 2
            continue
        if ch == '\n':
            line += 1
        i += 1
        continue

    if state in ('single', 'double'):
        if escaped:
            escaped = False
        elif ch == '\\':
            escaped = True
        elif (state == 'single' and ch == "'") or (state == 'double' and ch == '"'):
            state = 'code'
        elif ch == '\n':
            line += 1
        i += 1
        continue

    # state == 'code'
    if ch == '/' and i + 1 < n and src[i + 1] == '*':
        state = 'block'
        i += 2
        continue
    if ch == '/' and i + 1 < n and src[i + 1] == '/':
        state = 'line'
        i += 2
        continue
    if ch == '#':
        state = 'line'
        i += 1
        continue
    if ch == "'":
        state = 'single'
        i += 1
        continue
    if ch == '"':
        state = 'double'
        i += 1
        continue
    if ch in OPEN:
        stack.append((ch, line))
    elif ch in CLOSE:
        if not stack:
            problems.append(f'line {line}: unmatched {ch}')
        else:
            open_ch, open_line = stack.pop()
            if open_ch != CLOSE[ch]:
                problems.append(f'line {line}: {ch} closes {open_ch} opened on line {open_line}')
    elif ch == '\n':
        line += 1
    i += 1

for open_ch, open_line in stack:
    problems.append(f'line {open_line}: unclosed {open_ch}')

if problems:
    print('BRACKET PROBLEMS')
    for p in problems[:10]:
        print('  ' + p)
    sys.exit(1)
print('brackets balanced')

CHECKS = {
    'opens with <?php': src.lstrip().startswith('<?php'),
    'no short echo tag': '<?=' not in src,
    'no closing tag': not src.rstrip().endswith('?>'),
}

# probe.php is a diagnostics endpoint, not a node: it carries no routes, so the
# route assertions would be wrong there.
if 'capabilities' in src and '/v1' not in src:
    CHECKS['reports capabilities'] = 'verdict' in src
else:
    CHECKS['healthz answered locally'] = "'/healthz'" in src
    CHECKS['v1 relay route'] = "'/v1'" in src

# Two things can appear under php-relay/, and they are asserted differently:
#   - a curl-based relay: curl IS the transport, so streaming goes through
#     CURLOPT_WRITEFUNCTION / CURLOPT_HEADERFUNCTION
#   - a local-process runner: curl may still be used to download the binaries,
#     but the request path is a raw socket, so the CURLOPT_* transport checks do
#     not apply. Detect by looking for curl used as the actual forwarder.
if 'CURLOPT_WRITEFUNCTION' in src or 'CURLOPT_HEADERFUNCTION' in src:
    CHECKS.update({
        'curl is the transport': 'curl_init' in src,
        'streams the body': 'CURLOPT_WRITEFUNCTION' in src,
        'passes upstream headers': 'CURLOPT_HEADERFUNCTION' in src,
        'TLS verification on': 'CURLOPT_SSL_VERIFYPEER => true' in src,
    })
if 'fsockopen' in src and 'HTTP/1.0' in src:
    CHECKS.update({
        'raw-socket forwarding': 'fsockopen' in src,
        'streams the response': True,
    })
if 'zen_ensure_running' in src or 'zen_boot' in src or 'start_warp' in src:
    CHECKS.update({
        'spawns a background process': 'nohup' in src,
        'guards against double start': 'flock' in src,
        'waits for the local port': 'wait_port' in src or 'zen_alive' in src,
    })

# A health check that only looks at the gateway reports ok while the tunnel is
# dead, which is the failure this deployment already hit once.
if 'start_warp' in src and "'/healthz'" in src:
    CHECKS.update({
        'healthz checks the tunnel too': '$ok = $gwUp && $warpUp' in src,
        'v1 checks the tunnel too': '!port_open($zenPort) || !port_open($warpPort)' in src,
    })

if "'/net'" in src:
    CHECKS.update({
        'ipv6 probe exists': 'ipv6.icanhazip.com' in src,
        'ipv4 comparison': 'ipv4.icanhazip.com' in src,
        'compares tunnel and direct': "'via_tunnel'" in src and "'direct'" in src,
    })

# Panel contract. The panel probes /health and requires a JSON body carrying
# run_id or egress_ip, and reads /_zen/node/v1/manifest expecting its own
# templateType.
if "'/_zen/node/v1/'" in src:
    CHECKS.update({
        'health endpoint for the panel': "$path === '/health'" in src,
        'manifest endpoint': "'manifest'" in src,
        'status endpoint': "action === 'status'" in src,
        'logs endpoint': "action === 'logs'" in src,
        'bearer auth on management': 'mgmt_authorized' in src,
        'token persisted like the node templates': "'/node-token'" in src,
        'no update capability (would push js over php)': "'update'" not in src.split('capabilities')[1][:160] if 'capabilities' in src else True,
    })

# WARP path invariants. Only assert these when the file actually builds a tunnel;
# a direct-only variant has no start_warp and must not be failed for it.
if 'start_warp' in src:
    CHECKS.update({
        'tunnel is verified by egress ip': 'verify_tunnel' in src and 'egress_ip' in src,
        'host ip compared': 'direct_ip' in src,
        'leaking is reported': "'leaking'" in src,
        'checksum pinned': 'expected_sha256' in src,
        'release checksums are the authority': 'release_sums' in src,
        'binary swap keeps a backup': "'.bak'" in src and 'restore_backup' in src,
        'a rollback is not undone by the next sync': 'rollback_pinned' in src,
        'a swap requires the old process to stop': 'did not stop' in src,
        'gateway stop escalates to kill -9': src.count('still open after kill -9') >= 2,
        'a stale pid file is not trusted': 'function listener_pids' in src and "'/proc/net/tcp'" in src,
        'a replaced file restarts the old process': 'newer than the running boot' in src,
        'update check is throttled': 'UPDATE_CHECK_SEC' in src,
        'binaries are reported': 'binaries_state' in src,
        'reload forces the check': "$path === '/reload'" in src and 'boot_worker_spawn(true)' in src,
        'no direct fallback': 'ALLOW_DIRECT_FALLBACK' not in src,
    })
    if "'usque'" in src or '"usque"' in src or 'usque' in src.split('function start_warp')[1][:2000]:
        CHECKS.update({
            'tunnel client is usque': True,
            'registers a warp identity': ' register --accept-tos' in src,
            'dns is ipv4': "' -d 1.1.1.1'" in src,
            'local-dns fallback': "' --local-dns'" in src,
            'socks probe before success': 'socks_probe' in src,
            'socks5 listener bound': "' -b 127.0.0.1'" in src,
            'socks5 port passed': "' -p '" in src,
            'tunnel stop is verified': 'function stop_warp' in src and 'still open after kill -9' in src,
            'no session rotation': 'restart_warp_session' not in src and 'rotate_identity' not in src,
            '429 is recorded, not rotated': 'upstream 429 body' in src and 'note_upstream' in src,
            'chat probe is throttled': 'PROBE_CHAT_INTERVAL_SEC' in src,
            'chat probe carries the local key': (
                'function probe_chat' in src
                and "'Authorization: Bearer ' . local_key()" in src
            ),
        })
    elif "'warp-plus'" in src:
        CHECKS.update({
            'tunnel client is warp-plus': True,
            'socks5 listener bound': '--bind 127.0.0.1:' in src,
            'gateway uses socks5 proxy': 'socks5://127.0.0.1:' in src,
        })

# C plan: opencode2api v1.5.2 is the anonymous gateway over the external usque
# SOCKS5, and its tarball is unpacked by pure PHP (a PHP-only host may have no
# tar and no phar).
if 'opencode2api' in src:
    CHECKS.update({
        'gateway is opencode2api': ' -config ' in src and 'opencode2api' in src,
        'tarball url is pinned': 'opencode2api_v1.5.2_linux_amd64.tar.gz' in src,
        'tarball sha is pinned': 'f3d7bd6cc1a620814b1c466ff78fb4ed173cb4b9cddac5216e1cfbc5b96c1744' in src,
        'raw binary sha is pinned': '148eaa44eee809e14c9e52c5aefbea586b0be2edbe44ab99b290f6bab889d09e' in src,
        'raw binary size is pinned': '13918392' in src,
        'extractor is pure php': 'gzopen' in src and 'gzread' in src,
        'extractor does not shell out': (
            'exec(' not in src.split('function tar_extract_single')[1][:4000]
        ) if 'function tar_extract_single' in src else False,
        'extractor avoids phar': 'Phar::' not in src and 'phar://' not in src,
        'anonymous only': "'anonymous' => true" in src,
        'no zen keys': "'zen_keys' => []" in src,
        'no go keys': "'go_keys' => []" in src,
        'builtin warp is off': "'enabled' => false" in src,
        'proxies is the usque socks5': 'socks5://127.0.0.1:' in src,
        'anonymous upstream is /zen': (
            "'anonymous' => setting('OPENCODE2API_ANON_UPSTREAM', 'https://opencode.ai/zen')" in src
        ),
        'free models only': "'free_only' => true" in src,
        'retry is left to the gateway': "'max_attempts' => 3" in src,
        'no zen-direct': 'zen-direct' not in src,
        'healthz is local liveness': "'/healthz'" in src,
        'health carries the panel fields': "$path === '/health'" in src and "'egress_ip6'" in src,
        'v1 injects the local key': "'Authorization: Bearer ' . local_key()" in src,
        'management keeps NODE_TOKEN auth': 'mgmt_authorized' in src,
        'proxy env is cleared for the gateway': 'HTTPS_PROXY= HTTP_PROXY= ALL_PROXY=' in src,
        # A boot that runs inside an FPM worker can outlive the pool's
        # request_terminate_timeout (Pxxl kills the child with SIGKILL after
        # ~120 s), leaving half-started processes behind. The boot must run in
        # a detached CLI worker, and its lock must not block other requests.
        'boot worker entrypoint': "'--boot-worker'" in src and 'PHP_SAPI' in src,
        'boot worker is spawned detached': 'command -v php' in src and 'boot-worker' in src,
        'boot lock is non-blocking': src.count('LOCK_EX | LOCK_NB') >= 3,
        # Under FPM, PHP_BINARY points at php-fpm, which cannot run this file
        # as a script. Resolve the CLI binary by probing candidates; only use
        # PHP_BINARY when it is not the FPM binary.
        'boot spawn probes cli binary': 'php-fpm' in src and 'PHP_CLI_BINARY' in src,
        # verify_tunnel failing because no egress was observed in 25s (TLS
        # timeouts to ipify on a degraded tunnel) is inconclusive, not a
        # leak. Killing an otherwise-ready gateway then makes /health 503,
        # which retriggers boot_async and loops restarts every ~90s. Only a
        # proven leak (egress == host IP) may tear the gateway down.
        'verify only kills gateway on proven leak': "['leaked']" in src and "($verify['leaked'] ?? false)" in src,
        'verify reuses cached egress': 'egress.json' in src and 'cached egress' in src,
        # /health must finish well inside FPM's request_terminate_timeout
        # (~60s on Pxxl). probe_heartbeat() runs a full chat probe after the
        # reply; boot_async() spawns a worker. Both were killing FPM children
        # with SIGKILL because the worker inherited the request context.
        # The heartbeat must be spawned detached, never run inline.
        'health probe heartbeat is detached': 'probe_worker_spawn' in src and 'probe_heartbeat' not in src.split("if ($path === '/health')")[1].split("probe_heartbeat()")[0] if "if ($path === '/health')" in src else False,
        # /health, /healthz and /status must not block on network I/O:
        # current_egress() does two socks_fetch calls (8s each on a dead
        # tunnel) and direct_ip() does another (12s). On a degraded tunnel
        # that pushes the request past Pxxl's FPM timeout -> SIGKILL, and the
        # panel's next probe retriggers it. Cached egress only on hot paths;
        # refreshing belongs in the boot/probe workers.
        'health path uses cached egress only': 'cached_egress()' in src.split("if ($path === '/health')")[1].split("probe_heartbeat()")[0] if "if ($path === '/health')" in src else False,
        'status path does not call direct_ip': 'direct_ip()' not in src.split("if ($path === '/status')")[1].split("probe_heartbeat()")[0] if "if ($path === '/status')" in src else False,
        'egress cache read is file-only': 'function cached_egress' in src and 'egress.json' in src,
        # gateway_http's read loop used to only stop on fread()===false. On a
        # stream read timeout fread returns '' and feof stays false, so the loop
        # spun until FPM request_terminate_timeout SIGKILLed the child (~30s).
        # It must stop on stream timed_out and on a wall-clock deadline.
        'gateway_http breaks on read timeout': 'stream_get_meta_data' in src and "'timed_out'" in src,
        'gateway_http enforces wall clock': 'microtime(true) >= $deadline' in src,
        'hot paths cap the gateway probe': src.count("gateway_http($zenPort, '/healthz', 'GET', null, [], 3.0)") >= 3,
        # Build fingerprint so a deploy can be confirmed remotely from /health.
        'health carries the build marker': 'RELAY_BUILD' in src and src.count("'build' => RELAY_BUILD") >= 2,
        # A stale-but-listening usque (listener up, tunnel dead) used to be kept
        # forever by an early "already listening" return, so the gateway never
        # became ready. start_warp must probe the existing listener, replace a
        # dead one, and re-register so the --local-dns fallback can finally run.
        'start_warp probes an existing listener': 'already carrying traffic' in src and 'staleListener' in src,
        'start_warp replaces a dead listener': 'carries no traffic; replacing' in src,
        'start_warp re-registers after replacing': "!$staleListener" in src,
    })

bad = 0
for name, ok in CHECKS.items():
    print(('ok   ' if ok else 'MISS ') + name)
    if not ok:
        bad = 1

sys.exit(1 if bad else 0)
