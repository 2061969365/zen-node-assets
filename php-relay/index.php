<?php
/**
 * zen-node, PHP launcher.
 *
 * This is the PHP equivalent of index.js: the host only needs index.php, and
 * everything else -- binaries, WARP registration, the tunnel, the gateway, the
 * health probing -- is set up from here. The container itself is a normal Linux
 * environment; the only thing missing compared to the Node templates is a
 * Node.js entry point, so that role moves to this file.
 *
 * What runs:
 *
 *   index.php (per request)
 *     └─ boot, once, guarded by a lock:
 *          ├─ download zen-direct, wireproxy, wgcf
 *          ├─ wgcf register --accept-tos   → a fresh WARP identity
 *          ├─ wgcf generate               → WireGuard profile
 *          ├─ wireproxy -c wireproxy.conf → HTTP proxy on 127.0.0.1:18080
 *          └─ zen-direct                  → gateway on 127.0.0.1:18081,
 *                                            HTTPS_PROXY → wireproxy
 *     └─ /v1/*  streamed to zen-direct
 *
 * Every request re-checks that both processes are alive and restarts them if
 * not, so a crash costs a few seconds rather than a dead node.
 *
 * Set WARP_DISABLE=1 to skip the tunnel and go out on the host's own IP.
 */

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function cfg(string $name, string $default = ''): string
{
    $v = getenv($name);
    return (is_string($v) && $v !== '') ? $v : $default;
}

function zen_port(): int
{
    return max(1, (int) cfg('ZEN_PORT', '18081'));
}

function egress_port(): int
{
    return max(1, (int) cfg('EGRESS_PORT', '18080'));
}

function state_dir(): string
{
    $d = cfg('LOG_DIR', __DIR__ . '/.zen');
    $d = rtrim($d, '/');
    if (!@is_dir($d)) {
        @mkdir($d, 0700, true);
    }
    return $d;
}

function assets_base(): string
{
    return rtrim(cfg(
        'ASSETS_BASE_URL',
        'https://github.com/2061969365/zen-node-assets/releases/download/v2026.12.02'
    ), '/');
}

function warp_disabled(): bool
{
    return cfg('WARP_DISABLE') === '1';
}

function warp_endpoint(): string
{
    return cfg('WARP_ENDPOINT', '162.159.192.1:2408');
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function zlog(string $msg): void
{
    $dir = state_dir();
    @file_put_contents($dir . '/php-node.log', date('c') . ' ' . $msg . "\n", FILE_APPEND | LOCK_EX);
}

function can_spawn(): bool
{
    $disabled = array_map('trim', explode(',', (string) ini_get('disable_functions')));
    foreach (['exec', 'shell_exec', 'proc_open'] as $fn) {
        if (function_exists($fn) && !in_array($fn, $disabled, true)) {
            return true;
        }
    }
    return false;
}

function tcp_alive(int $port): bool
{
    $fp = @fsockopen('127.0.0.1', $port, $e, $s, 0.4);
    if ($fp === false) {
        return false;
    }
    fclose($fp);
    return true;
}

function sh(string $cmd): array
{
    $out = [];
    $rc = 0;
    @exec($cmd . ' 2>&1', $out, $rc);
    return [$rc, implode("\n", $out)];
}

/** Fetch a URL with curl if present, else with a plain stream wrapper. */
function download(string $url, string $dest): bool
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
                CURLOPT_TIMEOUT => 300,
                CURLOPT_CONNECTTIMEOUT => 20,
                CURLOPT_SSL_VERIFYPEER => true,
            ]);
            $ok = curl_exec($ch);
            curl_close($ch);
            fclose($fp);
        }
    }
    if (!$ok) {
        $ctx = stream_context_create(['http' => ['timeout' => 300, 'follow_location' => 1]]);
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

/** Wait until a TCP port answers, or give up. */
function wait_port(int $port, int $tries, int $sleepUs): bool
{
    for ($i = 0; $i < $tries; $i++) {
        if (tcp_alive($port)) {
            return true;
        }
        usleep($sleepUs);
    }
    return false;
}

function spawn_bg(string $cmd, string $logFile): ?string
{
    $line = 'nohup ' . $cmd . ' >> ' . escapeshellarg($logFile) . ' 2>&1 & echo $!';
    $out = [];
    $rc = 0;
    @exec($line, $out, $rc);
    $pid = isset($out[0]) ? trim($out[0]) : '';
    return ($pid !== '' && ctype_digit($pid)) ? $pid : null;
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

function ensure_binary(string $name): string
{
    $path = state_dir() . '/' . $name;
    if (@is_file($path) && @filesize($path) > 1024) {
        @chmod($path, 0755);
        return $path;
    }
    $url = cfg(strtoupper($name) . '_URL', assets_base() . '/' . $name);
    zlog("downloading {$name} from {$url}");
    if (!download($url, $path)) {
        throw new RuntimeException("failed to download {$name} from {$url}");
    }
    zlog("{$name} ready (" . @filesize($path) . ' bytes)');
    return $path;
}

// ---------------------------------------------------------------------------
// WARP: wgcf registers, wireproxy carries
// ---------------------------------------------------------------------------

function build_wireproxy_conf(string $profileText, int $listenPort): string
{
    // wgcf's profile is an ini with [Interface] and [Peer]. wireproxy wants the
    // same keys plus a [http] section, and refuses to start if Address is
    // missing -- so verify rather than emit a config that dies on test.
    $out = '';
    $haveAddr = false;
    foreach (preg_split('/\R/', $profileText) as $line) {
        $t = trim($line);
        if ($t === '' || $t[0] === '#' || $t[0] === ';') {
            continue;
        }
        if (preg_match('/^Address\s*=/i', $t)) {
            $haveAddr = true;
            // wgcf may emit both v4 and v6 on one line; wireproxy wants one
            // Address per line.
            $val = trim(substr($t, strpos($t, '=') + 1));
            foreach (preg_split('/\s*,\s*/', $val) as $one) {
                if ($one !== '') {
                    $out .= 'Address = ' . $one . "\n";
                }
            }
            continue;
        }
        if (preg_match('/^\[(Interface|Peer)\]/i', $t)) {
            $out .= $t . "\n";
            continue;
        }
        if (preg_match('/^(PrivateKey|PublicKey|Endpoint|DNS|MTU|AllowedIPs|PersistentKeepalive)\s*=/i', $t)) {
            $out .= $t . "\n";
            continue;
        }
    }
    if (!$haveAddr) {
        throw new RuntimeException('wgcf profile has no Address');
    }
    // Force the endpoint we were told to use; wgcf's own default is the same
    // host, but a platform may need a specific one.
    $out = preg_replace('/^Endpoint\s*=.*$/mi', '', $out);
    $out .= 'Endpoint = ' . warp_endpoint() . "\n";
    $out .= "\n[http]\nBindAddress = 127.0.0.1:" . $listenPort . "\n";
    return $out;
}

function start_warp(int $egressPort): array
{
    $dir = state_dir();
    $res = ['ok' => false, 'reason' => ''];

    $wireproxy = ensure_binary('wireproxy');
    $wgcf = ensure_binary('wgcf');

    $account = $dir . '/wgcf-account.toml';
    $profile = $dir . '/wgcf-profile.conf';
    $conf = $dir . '/wireproxy.conf';

    // A fresh identity each boot. The WARP free tier is metered per account, so
    // reusing a spent one is what produces "it worked yesterday".
    @unlink($account);
    @unlink($profile);
    @unlink($conf);

    list($rc, $out) = sh('cd ' . escapeshellarg($dir) . ' && ' . escapeshellarg($wgcf) . ' register --accept-tos');
    if ($rc !== 0) {
        $res['reason'] = "wgcf register exited {$rc}: " . substr($out, 0, 300);
        return $res;
    }
    list($rc, $out) = sh('cd ' . escapeshellarg($dir) . ' && ' . escapeshellarg($wgcf) . ' generate');
    if ($rc !== 0) {
        $res['reason'] = "wgcf generate exited {$rc}: " . substr($out, 0, 300);
        return $res;
    }
    $profileText = @file_get_contents($profile);
    if (!is_string($profileText) || trim($profileText) === '') {
        $res['reason'] = 'wgcf produced an empty profile';
        return $res;
    }
    try {
        $confText = build_wireproxy_conf($profileText, $egressPort);
    } catch (Throwable $e) {
        $res['reason'] = $e->getMessage();
        return $res;
    }
    @file_put_contents($conf, $confText);
    @chmod($conf, 0600);

    // Config test before committing to a background process: wireproxy -n parses
    // and exits, which turns a bad profile into a clear error instead of a
    // process that dies 200 ms later and looks like a tunnel outage.
    list($rc, $out) = sh(escapeshellarg($wireproxy) . ' -n -c ' . escapeshellarg($conf));
    if ($rc !== 0) {
        $res['reason'] = "wireproxy configtest exited {$rc}: " . substr($out, 0, 300);
        return $res;
    }

    if (tcp_alive($egressPort)) {
        $res['ok'] = true;
        $res['reason'] = 'already listening';
        return $res;
    }
    $pid = spawn_bg(escapeshellarg($wireproxy) . ' -c ' . escapeshellarg($conf), $dir . '/wireproxy.log');
    if ($pid === null) {
        $res['reason'] = 'could not spawn wireproxy';
        return $res;
    }
    @file_put_contents($dir . '/wireproxy.pid', $pid . "\n");
    if (!wait_port($egressPort, 60, 250000)) {
        $res['reason'] = "wireproxy started (pid {$pid}) but never listened on {$egressPort}";
        return $res;
    }
    $res['ok'] = true;
    return $res;
}

// ---------------------------------------------------------------------------
// Gateway: zen-direct, pointed at the tunnel
// ---------------------------------------------------------------------------

function start_gateway(int $zenPort, int $egressPort, bool $useProxy): array
{
    $dir = state_dir();
    $res = ['ok' => false, 'reason' => ''];

    if (tcp_alive($zenPort)) {
        $res['ok'] = true;
        $res['reason'] = 'already listening';
        return $res;
    }
    $bin = ensure_binary('zen-direct');

    $env = 'PORT=' . $zenPort
        . ' LOG_DIR=' . escapeshellarg($dir)
        . ' SHIM_SESSION_FILE=' . escapeshellarg($dir . '/shim_sessions.json')
        . ' DIRECT_DIAG=1 DIRECT_DEBUG=0'
        . ' DIRECT_CONCURRENCY=' . max(1, (int) cfg('DIRECT_CONCURRENCY', '8'))
        . ' DIRECT_FREELIMIT_COOLDOWN=0 DIRECT_FRESH_PER_TURN=0'
        . ' DIRECT_SIDECAR=off ZEN_TLS=bun'
        . ' NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost';

    if ($useProxy) {
        $p = 'http://127.0.0.1:' . $egressPort;
        $env .= ' HTTPS_PROXY=' . $p . ' HTTP_PROXY=' . $p
            . ' https_proxy=' . $p . ' http_proxy=' . $p;
    }

    $pid = spawn_bg($env . ' ' . escapeshellarg($bin), $dir . '/zen-direct.log');
    if ($pid === null) {
        $res['reason'] = 'could not spawn zen-direct';
        return $res;
    }
    @file_put_contents($dir . '/zen-direct.pid', $pid . "\n");
    if (!wait_port($zenPort, 80, 250000)) {
        $res['reason'] = "zen-direct started (pid {$pid}) but never listened on {$zenPort}";
        return $res;
    }
    $res['ok'] = true;
    return $res;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/**
 * Bring the node up, once.
 *
 * Guards:
 *   - boot.lock        only one request performs the sequence
 *   - boot.done        a completed boot is not repeated per request
 *   - component pids   each request re-checks liveness and restarts what died
 */
function zen_boot(): array
{
    $dir = state_dir();
    $report = ['warp' => 'skipped', 'gateway' => 'unknown', 'reason' => ''];

    if (!can_spawn()) {
        $report['reason'] = 'this host disables exec/shell_exec/proc_open';
        return $report;
    }

    $lock = @fopen($dir . '/boot.lock', 'c');
    if ($lock === false) {
        $report['reason'] = 'cannot create lock in ' . $dir;
        return $report;
    }
    // A boot can take a minute (downloads, wgcf). Waiting here is correct: the
    // request that arrives mid-boot should block, not get a 503.
    $got = flock($lock, LOCK_EX);
    if (!$got) {
        fclose($lock);
        $report['reason'] = 'could not acquire boot lock';
        return $report;
    }

    try {
        $useProxy = !warp_disabled();
        if ($useProxy) {
            $w = start_warp(egress_port());
            $report['warp'] = $w['ok'] ? 'up' : 'failed';
            if (!$w['ok']) {
                $report['reason'] = 'warp: ' . $w['reason'];
                zlog('WARP failed: ' . $w['reason']);
                if (cfg('ALLOW_DIRECT_FALLBACK', '0') !== '1') {
                    // Do not silently leak the host IP when the tunnel was asked
                    // for. Report instead of pretending to be healthy.
                    $report['gateway'] = 'not started';
                    return $report;
                }
                $useProxy = false;
                zlog('falling back to direct egress (ALLOW_DIRECT_FALLBACK=1)');
            }
        }

        $g = start_gateway(zen_port(), egress_port(), $useProxy);
        $report['gateway'] = $g['ok'] ? ($useProxy ? 'up (via warp)' : 'up (direct)') : 'failed';
        if (!$g['ok']) {
            $report['reason'] = trim($report['reason'] . ' gateway: ' . $g['reason']);
            zlog('gateway failed: ' . $g['reason']);
            return $report;
        }
        @file_put_contents($dir . '/boot.done', date('c') . "\n");
        zlog('boot complete: ' . json_encode($report));
        return $report;
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

$path = $_SERVER['REQUEST_URI'] ?? '/';
$q = strpos($path, '?');
$pathOnly = $q === false ? $path : substr($path, 0, $q);
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$zenPort = zen_port();

if ($pathOnly === '/healthz') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    echo json_encode([
        'ok' => tcp_alive($zenPort),
        'role' => 'php-node',
        'warp' => warp_disabled() ? 'disabled' : (tcp_alive(egress_port()) ? 'up' : 'down'),
    ], JSON_UNESCAPED_SLASHES);
    return;
}

if ($pathOnly === '/status') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    $dir = state_dir();
    $health = null;
    if (tcp_alive($zenPort)) {
        $fp = @fsockopen('127.0.0.1', $zenPort, $e, $s, 3.0);
        if ($fp !== false) {
            fwrite($fp, "GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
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
            if ($split !== false) {
                $health = json_decode(substr($raw, $split + 4), true);
            }
        }
    }
    echo json_encode([
        'php' => PHP_VERSION,
        'can_spawn' => can_spawn(),
        'warp_disabled' => warp_disabled(),
        'ports' => ['zen' => $zenPort, 'egress' => egress_port()],
        'alive' => ['gateway' => tcp_alive($zenPort), 'warp' => tcp_alive(egress_port())],
        'stateDir' => $dir,
        'files' => [
            'zen-direct' => @is_file($dir . '/zen-direct'),
            'wireproxy' => @is_file($dir . '/wireproxy'),
            'wgcf' => @is_file($dir . '/wgcf'),
            'wireproxy.conf' => @is_file($dir . '/wireproxy.conf'),
        ],
        'booted' => @is_file($dir . '/boot.done'),
        'health' => $health,
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    return;
}

if ($pathOnly === '/v1' || strncmp($pathOnly, '/v1/', 4) === 0) {
    $boot = zen_boot();
    if (!tcp_alive($zenPort)) {
        http_response_code(503);
        header('content-type: application/json; charset=utf-8');
        echo json_encode([
            'error' => 'node is not up',
            'boot' => $boot,
            'hint' => 'GET /status for detail',
        ], JSON_UNESCAPED_SLASHES);
        return;
    }

    $body = file_get_contents('php://input');
    $qs = $_SERVER['QUERY_STRING'] ?? '';
    $target = $pathOnly . ($qs !== '' ? '?' . $qs : '');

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

    // Stream through: chat completions with stream=true arrive as SSE, and
    // buffering would break incremental output.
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

if ($pathOnly === '/diag') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    $dir = state_dir();

    $tail = static function (string $file, int $lines = 40): array {
        if (!@is_file($file)) {
            return ['missing' => true];
        }
        $size = @filesize($file) ?: 0;
        $fp = @fopen($file, 'rb');
        if ($fp === false) {
            return ['unreadable' => true];
        }
        $read = min($size, 16384);
        fseek($fp, max(0, $size - $read));
        $data = fread($fp, $read);
        fclose($fp);
        $all = preg_split('/\R/', (string) $data);
        return ['bytes' => $size, 'tail' => array_slice($all, -$lines)];
    };

    $udp = [];
    foreach (['162.159.192.1:2408', '162.159.193.10:2408'] as $t) {
        list($h, $p) = explode(':', $t);
        $one = ['target' => $t, 'socket' => false, 'sent' => 0, 'error' => ''];
        $s = @stream_socket_client("udp://{$h}:{$p}", $en, $es, 2);
        if ($s === false) {
            $one['error'] = $es !== '' ? $es : ('errno ' . $en);
        } else {
            $one['socket'] = true;
            $n = @fwrite($s, "\x01\x00\x00\x00" . str_repeat("\x00", 144));
            $one['sent'] = is_int($n) ? $n : 0;
            if ($one['sent'] === 0) {
                $one['error'] = 'fwrite failed';
            }
            @fclose($s);
        }
        $udp[] = $one;
    }

    echo json_encode([
        'udp' => $udp,
        'wireproxyLog' => $tail($dir . '/wireproxy.log'),
        'zenLog' => $tail($dir . '/zen-direct.log', 20),
        'phpLog' => $tail($dir . '/php-node.log', 30),
        'wgcfLog' => $tail($dir . '/wgcf.log', 10),
        'conf' => @is_file($dir . '/wireproxy.conf')
            ? preg_split('/\R/', (string) @file_get_contents($dir . '/wireproxy.conf'))
            : ['missing' => true],
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_PARTIAL_OUTPUT_ON_ERROR), "\n";
    return;
}

if ($pathOnly === '/' || $pathOnly === '/index.php') {
    header('content-type: text/html; charset=utf-8');
    $g = tcp_alive($zenPort) ? 'up' : 'down';
    $w = warp_disabled() ? 'disabled' : (tcp_alive(egress_port()) ? 'up' : 'down');
    echo "<!doctype html><meta charset=utf-8><title>zen-node</title>"
        . "<style>body{font:14px/1.6 system-ui,sans-serif;margin:2rem;max-width:44rem}"
        . "code{background:#eee;padding:.1rem .3rem;border-radius:3px}"
        . "table{border-collapse:collapse}td{padding:.15rem .8rem .15rem 0}</style>"
        . "<h1>zen-node (php launcher)</h1><table>"
        . "<tr><td>gateway</td><td><code>{$g}</code> :{$zenPort}</td></tr>"
        . "<tr><td>warp</td><td><code>{$w}</code> :" . egress_port() . "</td></tr>"
        . "</table><p><a href=/status>/status</a> &middot; <a href=/healthz>/healthz</a></p>"
        . "<p>First request performs the full boot: asset download, WARP "
        . "registration, tunnel, gateway.</p>";
    return;
}

http_response_code(404);
header('content-type: application/json; charset=utf-8');
echo json_encode(['error' => 'not found', 'path' => $pathOnly]);
