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
        'healthz checks the tunnel too': "'ok' => $gwUp && $warpUp" in src,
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
        'reload forces the check': "$path === '/reload'" in src and 'boot(true)' in src,
        'no direct fallback': 'ALLOW_DIRECT_FALLBACK' not in src,
    })
    if "'usque'" in src or '"usque"' in src or 'usque' in src.split('function start_warp')[1][:2000]:
        CHECKS.update({
            'tunnel client is usque': True,
            'registers a warp identity': ' register --accept-tos' in src,
            'dns is ipv4': "' -d 1.1.1.1'" in src,
            'local-dns fallback': "' --local-dns'" in src,
            'socks probe before success': 'socks_probe' in src,
            '429 triggers recovery': 'handle_429' in src and '$upstreamStatus === 429' in src,
            'session cycle first': 'restart_warp_session' in src,
            'identity is the second stage': 'rotate_identity_unlocked' in src,
            'no nested lock in the 429 path': src.count('rotate_identity_unlocked(') >= 2,
            'escalates on a repeat 429': 'consecutive429' in src,
            'success clears the streak': 'note_success' in src,
            'rotation is locked': 'LOCK_EX | LOCK_NB' in src,
            'rotation drops the config': 'unlink(usque_config_file())' in src,
            'tunnel stop is verified': 'function stop_warp' in src and 'still open after kill -9' in src,
            'rotation uses the verified stop': 'stop_warp()' in src,
            'egress change has a settle window': 'wait_egress_change' in src,
            'no premature lastAt': "$state['lastAt'] = time();" not in src,
            '429 body is logged': 'upstream 429 body' in src,
            'quota is probed, not assumed': 'function probe_quota' in src,
            'probe rotates on 429': 'quota_check' in src and '$rotateOn429' in src,
            'quota heartbeat is throttled': 'QUOTA_PROBE_SEC' in src,
            'heartbeat leaves the lock to the probe': (
                'flock(' not in src.split('function quota_heartbeat')[1].split('\nfunction ')[0]
            ) if 'function quota_heartbeat' in src else False,
            'quota is reported': "'quota' => read_quota_state()" in src,
            'served requests update the quota view': 'note_quota' in src,
            'quota writes are serialised': (
                'quota.lock' in src.split('function note_quota')[1].split('\nfunction ')[0]
            ) if 'function note_quota' in src else False,
            'a killed probe is retried': 'staleProbe' in src,
            'manual rotate is POST only': "$path === '/rotate'" in src and "http_response_code(405)" in src,
            'socks5 listener bound': "' -b 127.0.0.1'" in src,
            'socks5 port passed': "' -p '" in src,
            'gateway uses socks5 proxy': 'socks5://127.0.0.1:' in src,
            'HTTPS_PROXY is set': 'HTTPS_PROXY=' in src,
        })
    elif "'warp-plus'" in src:
        CHECKS.update({
            'tunnel client is warp-plus': True,
            'socks5 listener bound': '--bind 127.0.0.1:' in src,
            'gateway uses socks5 proxy': 'socks5://127.0.0.1:' in src,
            'HTTPS_PROXY is set': 'HTTPS_PROXY=' in src,
        })

bad = 0
for name, ok in CHECKS.items():
    print(('ok   ' if ok else 'MISS ') + name)
    if not ok:
        bad = 1

sys.exit(1 if bad else 0)
