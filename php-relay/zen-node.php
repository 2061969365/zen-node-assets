<?php
/**
 * zen-node, PHP edition: run zen-direct as a background process.
 *
 * Why this can work where a wireproxy/warp node cannot: zen-direct is a plain
 * TCP service that talks to the API using the host's own IP. There is no
 * WireGuard, no UDP, no privileged interface -- the two things a PHP-only host
 * genuinely cannot provide.
 *
 * What it still needs, and cannot conjure up:
 *   1. a way to start a process that outlives the request (exec + nohup),
 *   2. a filesystem that survives between requests (to hold the binary and its
 *      session file),
 *   3. outbound TCP.
 *
 * Boot sequence, per request:
 *   - if zen-direct is not answering on the local port, start it (once, guarded
 *     by a lock file so 10 concurrent requests do not spawn 10 copies),
 *   - forward the request to it.
 *
 * Drop zen-direct next to this file, or let this file download it on first use.
 */

// ---------------------------------------------------------------------------
// Configuration -- edit these three lines if the host gives you no env vars
// ---------------------------------------------------------------------------

/** Where zen-direct listens. Internal only; never expose this port. */
function zen_port(): int
{
    $v = getenv('ZEN_PORT');
    return (is_string($v) && (int) $v > 0) ? (int) $v : 18081;
}

/** Absolute path to the zen-direct binary. */
function zen_bin(): string
{
    $v = getenv('ZEN_DIRECT_PATH');
    if (is_string($v) && $v !== '') {
        return $v;
    }
    return __DIR__ . '/zen-direct';
}

/** Download the binary if it is missing. Set false when you upload it yourself. */
function zen_autodownload(): bool
{
    $v = getenv('ZEN_AUTODOWNLOAD');
    return !(is_string($v) && $v === '0');
}

function zen_bin_url(): string
{
    $v = getenv('ZEN_DIRECT_URL');
    if (is_string($v) && $v !== '') {
        return $v;
    }
    return 'https://github.com/2061969365/zen-node-assets/releases/download/v2026.12.02/zen-direct';
}

/** Writable directory for logs, the session file and the pid file. */
function zen_state_dir(): string
{
    $v = getenv('LOG_DIR');
    if (is_string($v) && $v !== '') {
        return rtrim($v, '/');
    }
    // Prefer a directory the host is likely to keep; fall back to a temp dir,
    // which only means the session is rebuilt after a restart.
    foreach ([__DIR__ . '/.zen', sys_get_temp_dir() . '/zen-' . substr(md5(__DIR__), 0, 8)] as $d) {
        if (@is_dir($d) || @mkdir($d, 0700, true)) {
            return $d;
        }
    }
    return sys_get_temp_dir();
}

// ---------------------------------------------------------------------------
// Process control
// ---------------------------------------------------------------------------

function zen_log(string $dir, string $msg): void
{
    @file_put_contents(
        $dir . '/php-node.log',
        date('c') . ' ' . $msg . "\n",
        FILE_APPEND | LOCK_EX
    );
}

function zen_can_spawn(): bool
{
    $disabled = array_map('trim', explode(',', (string) ini_get('disable_functions')));
    foreach (['exec', 'shell_exec', 'proc_open'] as $fn) {
        if (function_exists($fn) && !in_array($fn, $disabled, true)) {
            return true;
        }
    }
    return false;
}

/** Is something already answering on the local port? */
function zen_alive(int $port): bool
{
    $fp = @fsockopen('127.0.0.1', $port, $errno, $errstr, 0.4);
    if ($fp === false) {
        return false;
    }
    fclose($fp);
    return true;
}

/** Plain HTTP GET against the local service, no curl dependency. */
function zen_local_get(int $port, string $path, float $timeout = 3.0): ?array
{
    $fp = @fsockopen('127.0.0.1', $port, $errno, $errstr, $timeout);
    if ($fp === false) {
        return null;
    }
    stream_set_timeout($fp, (int) $timeout);
    fwrite($fp, "GET {$path} HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    $raw = '';
    while (!feof($fp)) {
        $chunk = fread($fp, 8192);
        if ($chunk === false) {
            break;
        }
        $raw .= $chunk;
    }
    fclose($fp);
    $split = strpos($raw, "\r\n\r\n");
    if ($split === false) {
        return null;
    }
    $head = substr($raw, 0, $split);
    $body = substr($raw, $split + 4);
    if (!preg_match('#^HTTP/\d(?:\.\d)?\s+(\d{3})#i', $head, $m)) {
        return null;
    }
    return ['status' => (int) $m[1], 'body' => $body];
}

/**
 * Start zen-direct if it is not already running.
 *
 * The lock file is the whole point: a health checker and a real request can
 * arrive at the same millisecond, and without it both would spawn a copy and the
 * second would lose the port.
 */
function zen_ensure_running(string $dir, int $port): array
{
    $state = ['started' => false, 'reason' => '', 'alive' => false];

    if (zen_alive($port)) {
        $state['alive'] = true;
        return $state;
    }

    if (!zen_can_spawn()) {
        $state['reason'] = 'this host disables exec/shell_exec/proc_open; '
            . 'a background process cannot be started from PHP here';
        return $state;
    }

    $bin = zen_bin();
    if (!@is_file($bin)) {
        if (!zen_autodownload()) {
            $state['reason'] = 'zen-direct not found at ' . $bin;
            return $state;
        }
        $ok = @copy(zen_bin_url(), $bin);
        if (!$ok) {
            $state['reason'] = 'could not download zen-direct to ' . $bin;
            return $state;
        }
        @chmod($bin, 0755);
    }
    @chmod($bin, 0755);

    $lock = @fopen($dir . '/start.lock', 'c');
    if ($lock === false) {
        $state['reason'] = 'cannot create lock file in ' . $dir;
        return $state;
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
        // Another request is starting it right now; give it a moment.
        fclose($lock);
        for ($i = 0; $i < 20; $i++) {
            usleep(150000);
            if (zen_alive($port)) {
                $state['alive'] = true;
                $state['reason'] = 'started by a concurrent request';
                return $state;
            }
        }
        $state['reason'] = 'another request holds the start lock but the port never opened';
        return $state;
    }

    $env = 'PORT=' . (int) $port
        . ' LOG_DIR=' . escapeshellarg($dir)
        . ' SHIM_SESSION_FILE=' . escapeshellarg($dir . '/shim_sessions.json')
        . ' DIRECT_DIAG=1 DIRECT_DEBUG=0 DIRECT_CONCURRENCY=8'
        . ' DIRECT_FREELIMIT_COOLDOWN=0 DIRECT_FRESH_PER_TURN=0'
        . ' DIRECT_SIDECAR=off ZEN_TLS=bun'
        . ' NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost';

    $log = escapeshellarg($dir . '/zen-direct.log');
    $cmd = $env . ' nohup ' . escapeshellarg($bin) . ' >> ' . $log . ' 2>&1 & echo $!';
    zen_log($dir, 'starting zen-direct: ' . $cmd);
    $pid = @exec($cmd);
    flock($lock, LOCK_UN);
    fclose($lock);

    if (is_string($pid) && trim($pid) !== '') {
        @file_put_contents($dir . '/zen-direct.pid', trim($pid) . "\n");
        $state['started'] = true;
        zen_log($dir, 'zen-direct pid=' . trim($pid));
    }

    // Wait for the port. A cold start has to load the binary and initialise the
    // TLS stack, so this is seconds, not milliseconds.
    for ($i = 0; $i < 60; $i++) {
        usleep(250000);
        if (zen_alive($port)) {
            $state['alive'] = true;
            return $state;
        }
    }
    $state['reason'] = 'zen-direct was started but never opened port ' . $port
        . '; see ' . $dir . '/zen-direct.log';
    return $state;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

$path = $_SERVER['REQUEST_URI'] ?? '/';
$q = strpos($path, '?');
$pathOnly = $q === false ? $path : substr($path, 0, $q);
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$dir = zen_state_dir();
$port = zen_port();

if ($pathOnly === '/healthz') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    echo json_encode([
        'ok' => zen_alive($port),
        'role' => 'php-node',
        'zen' => zen_alive($port) ? 'running' : 'not started',
    ], JSON_UNESCAPED_SLASHES);
    return;
}

if ($pathOnly === '/status') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    $health = zen_local_get($port, '/health', 4.0);
    echo json_encode([
        'php' => PHP_VERSION,
        'can_spawn' => zen_can_spawn(),
        'alive' => zen_alive($port),
        'stateDir' => $dir,
        'bin' => zen_bin(),
        'binExists' => @is_file(zen_bin()),
        'health' => $health,
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    return;
}

// Can this host carry WARP? WARP is WireGuard over UDP 2408, so the one thing
// that decides it is whether a UDP datagram can leave the container. A send()
// that returns true proves only that the syscall worked -- a firewall drops in
// silence -- so the honest report is "sent" plus the fact that only a real
// handshake settles it.
if ($pathOnly === '/udp-check') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');

    $result = [
        'target' => '162.159.192.1:2408',
        'dns' => [],
        'udp' => [],
        'verdict' => '',
    ];

    // Resolve first: failing DNS looks identical to failing UDP from here.
    $ip = @gethostbyname('engage.cloudflareclient.com');
    $result['dns']['engage.cloudflareclient.com'] = $ip;
    $result['dns']['ok'] = ($ip !== 'engage.cloudflareclient.com');

    $targets = [
        '162.159.192.1:2408',
        '162.159.193.10:2408',
        '188.114.98.224:2408',
    ];
    $anyOk = false;
    foreach ($targets as $t) {
        list($host, $p) = explode(':', $t);
        $one = ['target' => $t, 'socket' => false, 'sent' => 0, 'error' => ''];
        $sock = @stream_socket_client("udp://{$host}:{$p}", $errno, $errstr, 2);
        if ($sock === false) {
            $one['error'] = $errstr !== '' ? $errstr : ('errno ' . $errno);
        } else {
            $one['socket'] = true;
            stream_set_timeout($sock, 2);
            // A WireGuard handshake initiation: type 1, reserved 0, sender 0,
            // then zeros. Cloudflare will drop it (bad MAC), but the kernel
            // attempting the send is the thing being measured.
            $payload = "\x01\x00\x00\x00" . str_repeat("\x00", 144);
            $n = @fwrite($sock, $payload);
            $one['sent'] = is_int($n) ? $n : 0;
            if ($one['sent'] > 0) {
                $anyOk = true;
            } else {
                $one['error'] = 'fwrite failed';
            }
            @fclose($sock);
        }
        $result['udp'][] = $one;
    }

    $result['verdict'] = $anyOk
        ? 'udp-send-ok: datagrams leave the container. WARP is worth attempting; '
          . 'only a real handshake proves the round trip.'
        : 'udp-send-failed: no datagram could be sent, so a WireGuard tunnel '
          . 'cannot be established here.';

    echo json_encode($result, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    return;
}

if ($pathOnly === '/v1' || strncmp($pathOnly, '/v1/', 4) === 0) {
    $state = zen_ensure_running($dir, $port);
    if (!$state['alive']) {
        http_response_code(503);
        header('content-type: application/json; charset=utf-8');
        echo json_encode([
            'error' => 'zen-direct is not available',
            'reason' => $state['reason'],
            'hint' => 'GET /status for the caps this host reports',
        ], JSON_UNESCAPED_SLASHES);
        return;
    }

    // Forward over a raw socket: PHP's built-in server is usually single
    // threaded, and the request must be streamed as it arrives.
    $body = file_get_contents('php://input');
    $qs = $_SERVER['QUERY_STRING'] ?? '';
    $target = $pathOnly . ($qs !== '' ? '?' . $qs : '');

    $fp = @fsockopen('127.0.0.1', $port, $errno, $errstr, 10);
    if ($fp === false) {
        http_response_code(502);
        header('content-type: application/json; charset=utf-8');
        echo json_encode(['error' => 'connect to zen-direct failed', 'detail' => $errstr]);
        return;
    }
    stream_set_timeout($fp, 300);

    $hdrs = ["{$method} {$target} HTTP/1.0", 'Host: 127.0.0.1'];
    if (($ct = $_SERVER['CONTENT_TYPE'] ?? '') !== '') {
        $hdrs[] = 'Content-Type: ' . $ct;
    }
    if (($auth = $_SERVER['HTTP_AUTHORIZATION'] ?? '') !== '') {
        $hdrs[] = 'Authorization: ' . $auth;
    }
    if (is_string($body) && $body !== '') {
        $hdrs[] = 'Content-Length: ' . strlen($body);
    }
    $hdrs[] = 'Connection: close';
    fwrite($fp, implode("\r\n", $hdrs) . "\r\n\r\n");
    if (is_string($body) && $body !== '') {
        fwrite($fp, $body);
    }

    $sentStatus = false;
    $buf = '';
    while (!feof($fp)) {
        $chunk = fread($fp, 8192);
        if ($chunk === false) {
            break;
        }
        $buf .= $chunk;
        if (!$sentStatus) {
            $split = strpos($buf, "\r\n\r\n");
            if ($split === false) {
                continue; // headers still arriving
            }
            $head = substr($buf, 0, $split);
            $buf = substr($buf, $split + 4);
            if (preg_match('#^HTTP/\d(?:\.\d)?\s+(\d{3})#i', $head, $m)) {
                http_response_code((int) $m[1]);
            }
            if (preg_match_all('#^([A-Za-z-]+):\s*(.+)$#m', $head, $mm, PREG_SET_ORDER)) {
                foreach ($mm as $h) {
                    $name = strtolower($h[1]);
                    if (in_array($name, ['connection', 'transfer-encoding', 'content-length', 'keep-alive'], true)) {
                        continue;
                    }
                    header($h[1] . ': ' . $h[2]);
                }
            }
            $sentStatus = true;
        }
        if ($buf !== '') {
            echo $buf;
            @flush();
            $buf = '';
        }
    }
    fclose($fp);
    return;
}

if ($pathOnly === '/' || $pathOnly === '/index.php') {
    header('content-type: text/html; charset=utf-8');
    $alive = zen_alive($port) ? 'running' : 'not started';
    echo "<!doctype html><meta charset=utf-8><title>zen-node</title>"
        . "<style>body{font:14px/1.6 system-ui,sans-serif;margin:2rem;max-width:44rem}"
        . "code{background:#eee;padding:.1rem .3rem;border-radius:3px}</style>"
        . "<h1>zen-node (php)</h1>"
        . "<p>zen-direct: <code>{$alive}</code> on <code>127.0.0.1:{$port}</code></p>"
        . "<p><a href=/status>/status</a> &middot; <a href=/healthz>/healthz</a></p>";
    return;
}

http_response_code(404);
header('content-type: application/json; charset=utf-8');
echo json_encode(['error' => 'not found', 'path' => $pathOnly]);
