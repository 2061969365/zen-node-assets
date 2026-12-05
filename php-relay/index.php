<?php
/**
 * zen-node on PHP-only hosting.
 *
 * One file. Upload it as index.php, open the site, and it downloads what it
 * needs and starts itself. No build step, no config editing, no separate assets
 * to place next to it.
 *
 * What happens on the first request:
 *
 *   index.php
 *     └─ boot (once, under a lock)
 *          ├─ download zen-direct  (10 MB, the only binary this mode needs)
 *          └─ start it on 127.0.0.1:ZEN_PORT
 *     └─ every request: make sure it is still alive, then stream /v1/* to it
 *
 * zen-direct reaches the API from this host's own address. There is no tunnel:
 * the container has no /dev/net/tun and no CAP_NET_ADMIN, so no WireGuard
 * implementation can take over packet handling here — trying WARP only produces
 *
 *   unable to update bind: operation not supported
 *
 * and then quietly sends traffic out on the host IP anyway. Direct is the
 * honest configuration for this platform.
 */

// ---------------------------------------------------------------------------
// Settings. Nothing here needs changing for the default deploy.
// ---------------------------------------------------------------------------

function setting(string $name, string $default = ''): string
{
    $v = getenv($name);
    return (is_string($v) && $v !== '') ? $v : $default;
}

function zen_port(): int
{
    return max(1, (int) setting('ZEN_PORT', '18081'));
}

function state_dir(): string
{
    $d = rtrim(setting('LOG_DIR', __DIR__ . '/.zen'), '/');
    if (!@is_dir($d)) {
        @mkdir($d, 0700, true);
    }
    return $d;
}

function asset_base(): string
{
    return rtrim(setting(
        'ASSETS_BASE_URL',
        'https://github.com/2061969365/zen-node-assets/releases/download/v2026.12.02'
    ), '/');
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

function zlog(string $msg): void
{
    @file_put_contents(
        state_dir() . '/php-node.log',
        date('c') . ' ' . $msg . "\n",
        FILE_APPEND | LOCK_EX
    );
}

function can_spawn(): bool
{
    $off = array_map('trim', explode(',', (string) ini_get('disable_functions')));
    foreach (['exec', 'shell_exec', 'proc_open'] as $f) {
        if (function_exists($f) && !in_array($f, $off, true)) {
            return true;
        }
    }
    return false;
}

function port_open(int $port, float $timeout = 0.4): bool
{
    $fp = @fsockopen('127.0.0.1', $port, $e, $s, $timeout);
    if ($fp === false) {
        return false;
    }
    fclose($fp);
    return true;
}

function wait_port(int $port, int $tries, int $sleepUs = 250000): bool
{
    for ($i = 0; $i < $tries; $i++) {
        if (port_open($port)) {
            return true;
        }
        usleep($sleepUs);
    }
    return false;
}

/** Download a file, curl if available, stream wrapper otherwise. */
function fetch_to(string $url, string $dest): bool
{
    $tmp = $dest . '.part';
    @unlink($tmp);
    $ok = false;

    if (function_exists('curl_init')) {
        $fp = @fopen($tmp, 'wb');
        if ($fp !== false) {
            $ch = curl_init($url);
            curl_setopt_array($ch, [
                CURLOPT_FILE => $fp,
                CURLOPT_FOLLOWLOCATION => true,
                CURLOPT_TIMEOUT => 600,
                CURLOPT_CONNECTTIMEOUT => 20,
                CURLOPT_SSL_VERIFYPEER => true,
            ]);
            $ok = (bool) curl_exec($ch);
            $err = curl_error($ch);
            curl_close($ch);
            fclose($fp);
            if (!$ok) {
                zlog("curl failed for {$url}: {$err}");
            }
        }
    }
    if (!$ok) {
        $ctx = stream_context_create(['http' => ['timeout' => 600, 'follow_location' => 1]]);
        $data = @file_get_contents($url, false, $ctx);
        if ($data !== false) {
            $ok = (bool) @file_put_contents($tmp, $data);
        }
    }
    if (!$ok || !@is_file($tmp) || @filesize($tmp) < 1024) {
        @unlink($tmp);
        return false;
    }
    @chmod($tmp, 0755);
    return @rename($tmp, $dest);
}

/** Start a command detached, returning its pid. */
function spawn(string $cmd, string $log): ?string
{
    // "nohup VAR=1 prog" is not an assignment -- it looks for a file called
    // "VAR=1". Env must go through `env`.
    $out = [];
    $rc = 0;
    @exec('nohup env ' . $cmd . ' >> ' . escapeshellarg($log) . ' 2>&1 & echo $!', $out, $rc);
    $pid = isset($out[0]) ? trim($out[0]) : '';
    return ($pid !== '' && ctype_digit($pid)) ? $pid : null;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function zen_direct_bin(): string
{
    $dir = state_dir();
    $bin = $dir . '/zen-direct';
    if (@is_file($bin) && @filesize($bin) > 1024) {
        @chmod($bin, 0755);
        return $bin;
    }
    $url = setting('ZEN_DIRECT_URL', asset_base() . '/zen-direct');
    zlog("downloading zen-direct from {$url}");
    if (!fetch_to($url, $bin)) {
        throw new RuntimeException("could not download zen-direct from {$url}");
    }
    zlog('zen-direct ready (' . @filesize($bin) . ' bytes)');
    return $bin;
}

function start_gateway(): array
{
    $dir = state_dir();
    $port = zen_port();
    $res = ['ok' => false, 'reason' => ''];

    if (port_open($port)) {
        $res['ok'] = true;
        $res['reason'] = 'already running';
        return $res;
    }
    if (!can_spawn()) {
        $res['reason'] = 'this host disables exec/shell_exec/proc_open';
        return $res;
    }

    try {
        $bin = zen_direct_bin();
    } catch (Throwable $e) {
        $res['reason'] = $e->getMessage();
        return $res;
    }

    $env = 'PORT=' . $port
        . ' LOG_DIR=' . escapeshellarg($dir)
        . ' SHIM_SESSION_FILE=' . escapeshellarg($dir . '/shim_sessions.json')
        . ' DIRECT_DIAG=1 DIRECT_DEBUG=0'
        . ' DIRECT_CONCURRENCY=' . max(1, (int) setting('DIRECT_CONCURRENCY', '8'))
        . ' DIRECT_FREELIMIT_COOLDOWN=0 DIRECT_FRESH_PER_TURN=0'
        . ' DIRECT_SIDECAR=off ZEN_TLS=bun'
        . ' NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost';

    $pid = spawn($env . ' ' . escapeshellarg($bin), $dir . '/zen-direct.log');
    if ($pid === null) {
        $res['reason'] = 'could not spawn zen-direct';
        return $res;
    }
    @file_put_contents($dir . '/zen-direct.pid', $pid . "\n");
    zlog("zen-direct pid {$pid}");

    if (!wait_port($port, 120)) {
        $res['reason'] = "zen-direct (pid {$pid}) never listened on {$port}; see zen-direct.log";
        return $res;
    }
    $res['ok'] = true;
    return $res;
}

/** Bring the node up. Serialised so concurrent requests cannot race. */
function boot(): array
{
    $dir = state_dir();
    $port = zen_port();

    if (port_open($port)) {
        return ['ok' => true, 'reason' => 'already running'];
    }

    $lock = @fopen($dir . '/boot.lock', 'c');
    if ($lock === false) {
        return ['ok' => false, 'reason' => "cannot write to {$dir}"];
    }
    if (!flock($lock, LOCK_EX)) {
        fclose($lock);
        return ['ok' => false, 'reason' => 'could not lock'];
    }
    try {
        // Another request may have started it while we waited for the lock.
        if (port_open($port)) {
            return ['ok' => true, 'reason' => 'started by a concurrent request'];
        }
        return start_gateway();
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** A JSON reply from the gateway, for the small status endpoints. */
function gateway_json(int $port, string $path, float $timeout = 5.0): ?array
{
    $fp = @fsockopen('127.0.0.1', $port, $e, $s, $timeout);
    if ($fp === false) {
        return null;
    }
    stream_set_timeout($fp, (int) $timeout);
    fwrite($fp, "GET {$path} HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    $raw = '';
    while (!feof($fp)) {
        $c = fread($fp, 8192);
        if ($c === false) {
            break;
        }
        $raw .= $c;
    }
    fclose($fp);
    $split = strpos($raw, "\r\n\r\n");
    if ($split === false) {
        return null;
    }
    $out = json_decode(substr($raw, $split + 4), true);
    return is_array($out) ? $out : null;
}

$uri = $_SERVER['REQUEST_URI'] ?? '/';
$qpos = strpos($uri, '?');
$path = $qpos === false ? $uri : substr($uri, 0, $qpos);
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$zenPort = zen_port();

if ($path === '/healthz') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    echo json_encode(['ok' => port_open($zenPort), 'role' => 'php-node'], JSON_UNESCAPED_SLASHES);
    return;
}

if ($path === '/status') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    $dir = state_dir();
    echo json_encode([
        'php' => PHP_VERSION,
        'can_spawn' => can_spawn(),
        'port' => $zenPort,
        'alive' => port_open($zenPort),
        'stateDir' => $dir,
        'binExists' => @is_file($dir . '/zen-direct'),
        'health' => port_open($zenPort) ? gateway_json($zenPort, '/health') : null,
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    return;
}

if ($path === '/log') {
    header('content-type: text/plain; charset=utf-8');
    $dir = state_dir();
    foreach (['php-node.log', 'zen-direct.log'] as $f) {
        echo "===== {$f} =====\n";
        $p = $dir . '/' . $f;
        if (!@is_file($p)) {
            echo "(missing)\n\n";
            continue;
        }
        $size = @filesize($p) ?: 0;
        $fp = @fopen($p, 'rb');
        if ($fp === false) {
            echo "(unreadable)\n\n";
            continue;
        }
        fseek($fp, max(0, $size - 8192));
        echo fread($fp, 8192), "\n";
        fclose($fp);
    }
    return;
}

if ($path === '/v1' || strncmp($path, '/v1/', 4) === 0) {
    $b = boot();
    if (!port_open($zenPort)) {
        http_response_code(503);
        header('content-type: application/json; charset=utf-8');
        echo json_encode([
            'error' => 'node is not up',
            'boot' => $b,
            'hint' => 'GET /log for the last lines',
        ], JSON_UNESCAPED_SLASHES);
        return;
    }

    $body = file_get_contents('php://input');
    $qs = $_SERVER['QUERY_STRING'] ?? '';
    $target = $path . ($qs !== '' ? '?' . $qs : '');

    $fp = @fsockopen('127.0.0.1', $zenPort, $errno, $errstr, 10);
    if ($fp === false) {
        http_response_code(502);
        header('content-type: application/json; charset=utf-8');
        echo json_encode(['error' => 'connect failed', 'detail' => $errstr]);
        return;
    }
    stream_set_timeout($fp, 600);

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

    // Stream: chat completions arrive as SSE and buffering breaks them.
    while (ob_get_level() > 0) {
        @ob_end_flush();
    }
    @ob_implicit_flush(true);

    $sentHead = false;
    $buf = '';
    while (!feof($fp)) {
        $chunk = fread($fp, 8192);
        if ($chunk === false) {
            break;
        }
        $buf .= $chunk;
        if (!$sentHead) {
            $split = strpos($buf, "\r\n\r\n");
            if ($split === false) {
                continue;
            }
            $head = substr($buf, 0, $split);
            $buf = substr($buf, $split + 4);
            if (preg_match('#^HTTP/\d(?:\.\d)?\s+(\d{3})#i', $head, $m)) {
                http_response_code((int) $m[1]);
            }
            if (preg_match_all('#^([A-Za-z-]+):\s*(.+)$#m', $head, $mm, PREG_SET_ORDER)) {
                foreach ($mm as $h) {
                    $n = strtolower($h[1]);
                    if (in_array($n, ['connection', 'transfer-encoding', 'content-length', 'keep-alive'], true)) {
                        continue;
                    }
                    header($h[1] . ': ' . $h[2]);
                }
            }
            $sentHead = true;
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

if ($path === '/' || $path === '/index.php') {
    header('content-type: text/html; charset=utf-8');
    $alive = port_open($zenPort);
    $state = $alive ? 'running' : 'not started';
    echo "<!doctype html><meta charset=utf-8><title>zen-node</title>"
        . "<style>body{font:14px/1.6 system-ui,sans-serif;margin:2rem;max-width:40rem}"
        . "code{background:#eee;padding:.1rem .3rem;border-radius:3px}"
        . "table{border-collapse:collapse}td{padding:.1rem 1rem .1rem 0}</style>"
        . "<h1>zen-node</h1><table>"
        . "<tr><td>status</td><td><code>{$state}</code></td></tr>"
        . "<tr><td>port</td><td><code>127.0.0.1:{$zenPort}</code></td></tr>"
        . "</table><p>First request downloads and starts the gateway.</p>"
        . "<p><a href=/status>/status</a> &middot; <a href=/healthz>/healthz</a>"
        . " &middot; <a href=/log>/log</a></p>";
    return;
}

http_response_code(404);
header('content-type: application/json; charset=utf-8');
echo json_encode(['error' => 'not found', 'path' => $path]);
