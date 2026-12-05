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
 *          ├─ download zen-direct, sing-box, wgcf
 *          ├─ wgcf register --accept-tos   → a fresh WARP identity
 *          ├─ wgcf generate               → WireGuard profile
 *          ├─ sing-box run warp.json      → WARP endpoint, HTTP inbound :18080
 *          └─ zen-direct                  → gateway on 127.0.0.1:18081,
 *                                            HTTPS_PROXY → sing-box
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
    // `nohup VAR=1 prog` is not a shell assignment, it is an attempt to execute
    // a file named "VAR=1" -- which is exactly how zen-direct failed to start:
    //   nohup: can't execute 'PORT=18081': No such file or directory
    // Env assignments must be handed to `env` explicitly.
    $line = 'nohup env ' . $cmd . ' >> ' . escapeshellarg($logFile) . ' 2>&1 & echo $!';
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
// WARP: wgcf registers, sing-box carries
// ---------------------------------------------------------------------------

/**
 * Build a sing-box config that carries WARP.
 *
 * sing-box is used instead of wireproxy because wireproxy's wireguard-go backend
 * tries to create a TUN interface and fails on a container without
 * CAP_NET_ADMIN:
 *
 *   ERROR: Unable to update bind: operation not supported
 *   DEBUG: Interface state was Down, requested Up, now Down
 *
 * sing-box's `wireguard` endpoint (system:false) does the same thing entirely in
 * userspace -- it reads and writes the UDP socket directly -- so it needs no
 * capability at all. UDP itself was never the problem here.
 */
function build_singbox_config(string $profileText, int $listenPort): string
{
    $section = '';
    $iface = [];
    $peer = [];
    foreach (preg_split('/\R/', $profileText) as $line) {
        $t = trim($line);
        if ($t === '' || $t[0] === '#' || $t[0] === ';') {
            continue;
        }
        if (preg_match('/^\[(\w+)\]/', $t, $m)) {
            $section = strtolower($m[1]);
            continue;
        }
        if (!preg_match('/^([A-Za-z]+)\s*=\s*(.+)$/', $t, $m)) {
            continue;
        }
        $key = strtolower($m[1]);
        $val = trim($m[2]);
        if ($section === 'interface') {
            $iface[$key] = $val;
        } elseif ($section === 'peer') {
            $peer[$key] = $val;
        }
    }

    if (empty($iface['privatekey'])) {
        throw new RuntimeException('wgcf profile has no PrivateKey');
    }
    if (empty($peer['publickey'])) {
        throw new RuntimeException('wgcf profile has no Peer PublicKey');
    }

    // Address may be "v4, v6" on one line; sing-box wants a list.
    $addresses = [];
    foreach (preg_split('/\s*,\s*/', (string) ($iface['address'] ?? '')) as $a) {
        $a = trim($a);
        if ($a !== '') {
            $addresses[] = $a;
        }
    }
    if (empty($addresses)) {
        throw new RuntimeException('wgcf profile has no Address');
    }

    $allowed = [];
    foreach (preg_split('/\s*,\s*/', (string) ($peer['allowedips'] ?? '0.0.0.0/0,::/0')) as $a) {
        $a = trim($a);
        if ($a !== '') {
            $allowed[] = $a;
        }
    }

    // Peer endpoint: prefer the explicit WARP_ENDPOINT so a platform that only
    // reaches the anycast address is not left resolving a hostname.
    $endpoint = warp_endpoint();
    $host = $endpoint;
    $port = 2408;
    if (preg_match('/^\[?([^\]]+?)\]?:(\d+)$/', $endpoint, $m)) {
        $host = $m[1];
        $port = (int) $m[2];
    }

    $wg = [
        'type' => 'wireguard',
        'tag' => 'warp',
        // The whole point: no TUN, no kernel interface, no CAP_NET_ADMIN.
        'system' => false,
        'address' => $addresses,
        'private_key' => (string) $iface['privatekey'],
        'peers' => [[
            'address' => $host,
            'port' => $port,
            'public_key' => (string) $peer['publickey'],
            'allowed_ips' => $allowed,
            'persistent_keepalive_interval' => 25,
        ]],
        'mtu' => (int) ($iface['mtu'] ?? 1280),
    ];

    $cfg = [
        'log' => ['level' => 'info'],
        'dns' => [
            'servers' => [[
                'type' => 'https',
                'tag' => 'dns-remote',
                'server' => cfg('WARP_DNS', '1.1.1.1'),
                'detour' => 'warp',
            ]],
            'final' => 'dns-remote',
            'strategy' => 'prefer_ipv4',
        ],
        'endpoints' => [$wg],
        'inbounds' => [[
            'type' => 'mixed',
            'tag' => 'in',
            'listen' => '127.0.0.1',
            'listen_port' => $listenPort,
        ]],
        'outbounds' => [['type' => 'direct', 'tag' => 'direct']],
        'route' => ['final' => 'warp'],
    ];
    return json_encode($cfg, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
}

function start_warp(int $egressPort): array
{
    $dir = state_dir();
    $res = ['ok' => false, 'reason' => ''];

    $singbox = ensure_binary('sing-box');
    $wgcf = ensure_binary('wgcf');

    $account = $dir . '/wgcf-account.toml';
    $profile = $dir . '/wgcf-profile.conf';
    $conf = $dir . '/warp.json';

    // A fresh identity each boot: the WARP free tier is metered per account, and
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
        $confText = build_singbox_config($profileText, $egressPort);
    } catch (Throwable $e) {
        $res['reason'] = $e->getMessage();
        return $res;
    }
    @file_put_contents($conf, $confText);
    @chmod($conf, 0600);

    // Parse-check before spawning: a bad config becomes a clear error instead of
    // a process that dies 200 ms later and reads like a tunnel outage.
    list($rc, $out) = sh(escapeshellarg($singbox) . ' check -c ' . escapeshellarg($conf));
    if ($rc !== 0) {
        $res['reason'] = "sing-box check exited {$rc}: " . substr($out, 0, 300);
        return $res;
    }

    if (tcp_alive($egressPort)) {
        $res['ok'] = true;
        $res['reason'] = 'already listening';
        return $res;
    }
    $pid = spawn_bg(
        escapeshellarg($singbox) . ' run -c ' . escapeshellarg($conf),
        $dir . '/warp.log'
    );
    if ($pid === null) {
        $res['reason'] = 'could not spawn sing-box';
        return $res;
    }
    @file_put_contents($dir . '/warp.pid', $pid . "\n");
    if (!wait_port($egressPort, 80, 250000)) {
        $res['reason'] = "sing-box started (pid {$pid}) but never listened on {$egressPort}";
        return $res;
    }

    // Listening is not enough. sing-box opens its inbound before the wireguard
    // handshake completes, so a failed tunnel still shows a live port -- and the
    // traffic then leaves on the host's own IP. Verify real traffic through it.
    $check = egress_works($egressPort, 20.0);
    if (!$check['ok']) {
        $res['reason'] = 'tunnel port is open but carries no traffic: ' . $check['error'];
        $caps = container_caps();
        if (!$caps['can_tunnel']) {
            $res['reason'] .= ' (this container has no /dev/net/tun and no CAP_NET_ADMIN, '
                . 'so no tunnel can take over packet handling here)';
        }
        return $res;
    }
    $hostIp = direct_ip();
    if ($hostIp !== '' && $check['ip'] === $hostIp) {
        $res['reason'] = "tunnel returned the host's own address ({$hostIp}); "
            . 'it is not tunnelling anything';
        return $res;
    }
    $res['ok'] = true;
    $res['ip'] = $check['ip'];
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

/**
 * Container capabilities that decide whether a tunnel is possible at all.
 *
 * `unable to update bind: operation not supported` is this host refusing to let
 * a userspace network stack take over packet handling. Replacing the tunnel
 * binary cannot fix that -- nothing that needs to own a network interface can
 * run here. Checking the capability bits says so directly instead of inferring
 * it from a failure to listen.
 */
function container_caps(): array
{
    $out = [];
    $out['dev_net_tun'] = @file_exists('/dev/net/tun');
    $st = @file_get_contents('/proc/self/status');
    if (is_string($st) && preg_match('/^CapEff:\s*([0-9a-f]+)/mi', $st, $m)) {
        $cap = hexdec($m[1]);
        $out['cap_eff'] = $m[1];
        $out['cap_net_admin'] = (bool) ($cap & (1 << 12));
        $out['cap_net_raw'] = (bool) ($cap & (1 << 13));
        $out['cap_net_bind_service'] = (bool) ($cap & (1 << 10));
    }
    $out['can_tunnel'] = !empty($out['dev_net_tun']) || !empty($out['cap_net_admin']);
    return $out;
}

/**
 * Does the egress actually reach the internet through the tunnel?
 *
 * A listening port proves only that sing-box started. It opens its inbound
 * before the wireguard handshake succeeds, so "port up" reported a tunnel that
 * was dead and traffic quietly left on the host's own IP instead.
 */
function egress_works(int $proxyPort, float $timeout = 12.0): array
{
    $res = ['ok' => false, 'ip' => '', 'error' => ''];
    if (!tcp_alive($proxyPort)) {
        $res['error'] = 'proxy port not listening';
        return $res;
    }
    if (!function_exists('curl_init')) {
        // No curl: trust the port rather than block, but say so.
        $res['ok'] = true;
        $res['error'] = 'curl unavailable, unverified';
        return $res;
    }
    $ch = curl_init('https://api.ipify.org');
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_PROXY => 'http://127.0.0.1:' . $proxyPort,
        CURLOPT_TIMEOUT => (int) $timeout,
        CURLOPT_CONNECTTIMEOUT => (int) $timeout,
        CURLOPT_SSL_VERIFYPEER => true,
    ]);
    $body = curl_exec($ch);
    $err = curl_error($ch);
    $code = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    if ($body === false || $code < 200 || $code >= 300) {
        $res['error'] = $err !== '' ? $err : ('http ' . $code);
        return $res;
    }
    $res['ok'] = true;
    $res['ip'] = trim((string) $body);
    return $res;
}

/**
 * The address a request takes when it leaves the host with no tunnel.
 * Comparing it with the tunnel's IP is the only honest way to tell the two apart.
 */
function direct_ip(float $timeout = 10.0): string
{
    if (!function_exists('curl_init')) {
        return '';
    }
    $ch = curl_init('https://api.ipify.org');
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => (int) $timeout,
        CURLOPT_SSL_VERIFYPEER => true,
    ]);
    $body = curl_exec($ch);
    curl_close($ch);
    return is_string($body) ? trim($body) : '';
}

if ($pathOnly === '/status') {    header('content-type: application/json; charset=utf-8');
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
    $caps = container_caps();
    $egress = warp_disabled() ? ['ok' => false, 'ip' => '', 'error' => 'disabled'] : egress_works(egress_port());
    $hostIp = direct_ip();
    // A tunnel is only doing its job if traffic leaves from an address that is
    // NOT the host's own. Anything else means the requests are leaking out
    // unfiltered, which is the one outcome a "node" must never report as fine.
    $leaking = ($egress['ok'] && $hostIp !== '' && $egress['ip'] !== '' && $egress['ip'] === $hostIp);

    echo json_encode([
        'php' => PHP_VERSION,
        'can_spawn' => can_spawn(),
        'warp_disabled' => warp_disabled(),
        'container' => $caps,
        'ports' => ['zen' => $zenPort, 'egress' => egress_port()],
        'alive' => ['gateway' => tcp_alive($zenPort), 'warp' => tcp_alive(egress_port())],
        'egress' => [
            'works' => $egress['ok'],
            'ip' => $egress['ip'],
            'error' => $egress['error'],
            'hostIp' => $hostIp,
            'leaking' => $leaking,
        ],
        'stateDir' => $dir,
        'files' => [
            'zen-direct' => @is_file($dir . '/zen-direct'),
            'sing-box' => @is_file($dir . '/sing-box'),
            'wgcf' => @is_file($dir . '/wgcf'),
            'warp.json' => @is_file($dir . '/warp.json'),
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
        'warpLog' => $tail($dir . '/warp.log'),
        'zenLog' => $tail($dir . '/zen-direct.log', 20),
        'phpLog' => $tail($dir . '/php-node.log', 30),
        'wgcfLog' => $tail($dir . '/wgcf.log', 10),
        'conf' => @is_file($dir . '/warp.json')
            ? preg_split('/\R/', (string) @file_get_contents($dir . '/warp.json'))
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
