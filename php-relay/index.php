<?php
/**
 * zen-node on PHP-only hosting: WARP tunnel + zen-direct.
 *
 * Upload as index.php. The first request downloads and starts everything; later
 * requests just check it is alive and stream through.
 *
 *   index.php
 *     └─ boot (once, under a lock)
 *          ├─ usque       → SOCKS5 on 127.0.0.1:18080, traffic exits via WARP
 *          ├─ zen-direct  → gateway on 127.0.0.1:18081, HTTPS_PROXY = socks5
 *          └─ verify      → zen-direct /health egress_ip must differ from the
 *                           host address, otherwise the tunnel is not carrying
 *                           traffic and the node is reported as down
 *
 * Why MASQUE (usque) and not a WireGuard client:
 *
 *   wireproxy:  Unable to update bind: operation not supported
 *   sing-box:   unable to update bind: operation not supported
 *   warp-plus:  Unable to update bind: operation not supported (wireguard-go)
 *
 *   All three fail in the same place inside wireguard-go:
 *     Device.BindUpdate() -> startRouteListener() -> netlink route socket
 *   This container refuses AF_NETLINK route sockets, and that call is not
 *   optional, so every WireGuard tunnel dies before its first handshake.
 *
 *   usque speaks MASQUE (Connect-IP over HTTP/3), so there is no WireGuard
 *   device and no netlink. It needs only outbound UDP for QUIC, which this host
 *   has. `usque socks` exposes a plain SOCKS5 listener with no root and no TUN.
 *
 * There is no direct-egress fallback on purpose: a node that claims to be up
 * while sending traffic from the host address is worse than one that is down.
 */

// ---------------------------------------------------------------------------
// Settings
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

function warp_port(): int
{
    return max(1, (int) setting('WARP_PORT', '18080'));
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

/**
 * Pinned checksums for the release this file was built against.
 *
 * The binaries are fetched over HTTPS from GitHub, but a checksum turns a
 * truncated download or a swapped asset into a clear error instead of an
 * executable that fails in a confusing way later.
 */
function expected_sha256(string $name): string
{
    $pinned = [
        'usque' => 'a3ad4dce52cc33825fd8bfab520bb2a03f80891b69920819aa391d6a42c6bf10',
        'zen-direct' => '073977e648d4a0244241a0b20a475c8274bf55434f6c0762668f37a545ad8c3e',
    ];
    return setting(strtoupper(str_replace('-', '_', $name)) . '_SHA256', $pinned[$name] ?? '');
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

/** Download to $dest, refusing anything whose checksum does not match. */
function fetch_asset(string $url, string $dest, string $wantSha): bool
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
                CURLOPT_NOPROXY => '*',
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
        $ctx = stream_context_create([
            'http' => ['timeout' => 600, 'follow_location' => 1],
            'ssl' => ['verify_peer' => true, 'verify_peer_name' => true],
        ]);
        $data = @file_get_contents($url, false, $ctx);
        if ($data !== false) {
            $ok = (bool) @file_put_contents($tmp, $data);
        }
    }

    if (!$ok || !@is_file($tmp) || @filesize($tmp) < 1024) {
        @unlink($tmp);
        zlog("download failed: {$url}");
        return false;
    }
    if ($wantSha !== '') {
        $got = @hash_file('sha256', $tmp);
        if (!is_string($got) || !hash_equals($wantSha, strtolower($got))) {
            zlog("checksum mismatch for {$url}: got " . ($got ?: 'none') . ", want {$wantSha}");
            @unlink($tmp);
            return false;
        }
    }
    @chmod($tmp, 0755);
    return @rename($tmp, $dest);
}

/**
 * Start a command detached and return its pid.
 *
 * "nohup VAR=1 prog" is not an assignment -- it tries to run a file named
 * "VAR=1", which is exactly how zen-direct failed to start the first time.
 * Environment assignments must go through `env`.
 */
function spawn(string $cmd, string $log): ?string
{
    $out = [];
    $rc = 0;
    @exec('nohup env ' . $cmd . ' >> ' . escapeshellarg($log) . ' 2>&1 & echo $!', $out, $rc);
    $pid = isset($out[0]) ? trim($out[0]) : '';
    return ($pid !== '' && ctype_digit($pid)) ? $pid : null;
}

function kill_pid_file(string $file): void
{
    if (!@is_file($file)) {
        return;
    }
    $pid = (int) trim((string) @file_get_contents($file));
    if ($pid > 0) {
        @exec('kill ' . $pid . ' 2>/dev/null');
    }
    @unlink($file);
}

/** A JSON reply from the gateway. */
function gateway_json(int $port, string $path, float $timeout = 6.0): ?array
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

/**
 * Send a real request through a SOCKS5 listener and report the body.
 * socks5h lets the proxy resolve the name, which is the same path zen-direct
 * takes, so this tests the tunnel rather than the host's own resolver.
 */
function socks_fetch(int $port, string $url, float $timeout = 15.0): array
{
    $res = ['ok' => false, 'body' => '', 'error' => ''];
    if (!function_exists('curl_init')) {
        $res['ok'] = true;
        $res['error'] = 'curl unavailable, unverified';
        return $res;
    }
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_PROXY => 'socks5h://127.0.0.1:' . $port,
        CURLOPT_TIMEOUT => (int) $timeout,
        CURLOPT_CONNECTTIMEOUT => (int) $timeout,
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_NOPROXY => '',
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
    $res['body'] = trim((string) $body);
    return $res;
}

function socks_probe(int $port, float $timeout = 15.0): array
{
    $r = socks_fetch($port, 'https://api.ipify.org', $timeout);
    return ['ok' => $r['ok'], 'ip' => $r['body'], 'error' => $r['error']];
}

/** Fetch without any proxy, to see what the host itself can reach. */
function direct_fetch(string $url, float $timeout = 12.0): array
{
    $res = ['ok' => false, 'body' => '', 'error' => ''];
    if (!function_exists('curl_init')) {
        return $res;
    }
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => (int) $timeout,
        CURLOPT_CONNECTTIMEOUT => (int) $timeout,
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_NOPROXY => '*',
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
    $res['body'] = trim((string) $body);
    return $res;
}

/** This host's own outbound address, with no proxy involved. */
function direct_ip(float $timeout = 12.0): string
{
    if (!function_exists('curl_init')) {
        return '';
    }
    $ch = curl_init('https://api.ipify.org');
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => (int) $timeout,
        CURLOPT_CONNECTTIMEOUT => (int) $timeout,
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_NOPROXY => '*',
    ]);
    $body = curl_exec($ch);
    curl_close($ch);
    return is_string($body) ? trim($body) : '';
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

function ensure_binary(string $name): string
{
    $dir = state_dir();
    $path = $dir . '/' . $name;
    if (@is_file($path) && @filesize($path) > 1024) {
        @chmod($path, 0755);
        return $path;
    }
    $url = setting(strtoupper(str_replace('-', '_', $name)) . '_URL', asset_base() . '/' . $name);
    zlog("downloading {$name} from {$url}");
    if (!fetch_asset($url, $path, expected_sha256($name))) {
        throw new RuntimeException("could not fetch a valid {$name} from {$url}");
    }
    zlog("{$name} ready (" . @filesize($path) . ' bytes)');
    return $path;
}

// ---------------------------------------------------------------------------
// WARP via usque (MASQUE / HTTP-3)
// ---------------------------------------------------------------------------
//
// Why not a WireGuard client (wireproxy, sing-box endpoint, warp-plus):
//
//   all three fail identically with
//     Unable to update bind: operation not supported
//   raised from the same place in wireguard-go:
//     device.BindUpdate() -> startRouteListener() -> netlink route socket
//   This container refuses AF_NETLINK route sockets. That code path is not
//   optional, so every wireguard-go-based tunnel dies before its first handshake.
//
// usque speaks MASQUE (Connect-IP over HTTP/3), so there is no WireGuard device
// and no netlink at all. It only needs outbound UDP for QUIC, which this host
// has. `usque socks` gives a plain SOCKS5 listener with no root and no TUN.

function usque_config_file(): string
{
    // Not state_dir()/usque: that path is the usque *binary*, and mkdir on a
    // file fails with "not a directory" -- which is exactly what the first boot
    // reported.
    return state_dir() . '/usque-data/config.json';
}

function start_warp(): array
{
    $dir = state_dir();
    $port = warp_port();
    $res = ['ok' => false, 'reason' => '', 'pid' => 0];

    if (port_open($port)) {
        $res['ok'] = true;
        $res['reason'] = 'already listening';
        return $res;
    }
    if (!can_spawn()) {
        $res['reason'] = 'this host disables exec/shell_exec/proc_open';
        return $res;
    }

    try {
        $bin = ensure_binary('usque');
    } catch (Throwable $e) {
        $res['reason'] = $e->getMessage();
        return $res;
    }

    $cfgDir = $dir . '/usque-data';
    if (!@is_dir($cfgDir)) {
        @mkdir($cfgDir, 0700, true);
    }
    $cfg = usque_config_file();
    $home = $dir . '/home';
    if (!@is_dir($home)) {
        @mkdir($home, 0700, true);
    }
    $common = 'HOME=' . escapeshellarg($home)
        . ' TMPDIR=' . escapeshellarg($dir . '/tmp');

    // Register once. The config is the WARP identity, so keeping it across
    // restarts avoids hammering the registration endpoint, which is rate
    // limited; a container reset loses it and the next boot simply registers
    // again.
    $needRegister = true;
    if (@is_file($cfg)) {
        $parsed = json_decode((string) @file_get_contents($cfg), true);
        if (is_array($parsed) && !empty($parsed['private_key'])) {
            $needRegister = false;
        }
    }
    if ($needRegister) {
        $out = [];
        $rc = 0;
        // --accept-tos: without it, register blocks on an interactive
        // "Do you agree? (y/n)" prompt, reads EOF, and exits 2.
        @exec(
            $common . ' ' . escapeshellarg($bin) . ' register --accept-tos'
                . ' -c ' . escapeshellarg($cfg) . ' 2>&1',
            $out,
            $rc
        );
        if ($rc !== 0 || !@is_file($cfg)) {
            $res['reason'] = 'usque register failed (exit ' . $rc . '): '
                . substr(implode(' ', $out), 0, 400);
            zlog('usque register failed: ' . substr(implode(' ', $out), 0, 400));
            return $res;
        }
        zlog('usque registered: ' . $cfg);
    }

    // `usque socks` is the SOCKS5 mode: cross-platform, no kernel module, no
    // root, and it emulates its own user-space network stack.
    //
    // Two DNS strategies, tried in order. usque resolves names *inside* the
    // tunnel, and its default resolver is Quad9 over IPv6 (2620:fe::9). This
    // container has no working IPv6 path, so every lookup failed with
    //
    //   dial: lookup api.ipify.org. on 2620:fe::9: server misbehaving
    //
    // even though the MASQUE session itself was up. An IPv4 resolver fixes it;
    // --local-dns is the fallback for a host whose tunnel DNS is unavailable.
    $attempts = [
        ' -d 1.1.1.1',
        ' --local-dns',
    ];
    $lastReason = '';

    foreach ($attempts as $index => $extra) {
        if ($index > 0) {
            kill_pid_file($dir . '/warp.pid');
            sleep(1);
        }
        $args = $common
            . ' ' . escapeshellarg($bin)
            . ' socks'
            . ' -c ' . escapeshellarg($cfg)
            . ' -b 127.0.0.1'
            . ' -p ' . $port
            . $extra
            . ' 2>&1';

        $pid = spawn($args, $dir . '/warp.log');
        if ($pid === null) {
            $lastReason = 'could not spawn usque';
            continue;
        }
        @file_put_contents($dir . '/warp.pid', $pid . "\n");
        $res['pid'] = (int) $pid;
        zlog("usque socks pid {$pid} on 127.0.0.1:{$port} (" . trim($extra) . ')');

        if (!wait_port($port, 80, 250000)) {
            $lastReason = "usque (pid {$pid}) never opened its SOCKS5 port {$port}; "
                . 'see /log (warp.log)';
            continue;
        }

        // Listening proves nothing: usque opens the listener before the MASQUE
        // session carries traffic. Send a real request through it.
        $probe = socks_probe($port, 15.0);
        if ($probe['ok']) {
            $res['ok'] = true;
            $res['ip'] = $probe['ip'];
            $res['dns'] = trim($extra);
            zlog('usque carries traffic: egress=' . ($probe['ip'] ?: 'unknown')
                . ' dns=' . trim($extra));
            return $res;
        }
        $lastReason = 'SOCKS port is open but carries no traffic: ' . $probe['error'];
        zlog('usque probe failed with ' . trim($extra) . ': ' . $probe['error']);
    }

    $res['reason'] = $lastReason;
    return $res;
}

// ---------------------------------------------------------------------------
// zen-direct, pointed at the tunnel
// ---------------------------------------------------------------------------

function start_gateway(): array
{
    $dir = state_dir();
    $port = zen_port();
    $res = ['ok' => false, 'reason' => '', 'pid' => 0];

    if (port_open($port)) {
        $res['ok'] = true;
        $res['reason'] = 'already listening';
        return $res;
    }

    try {
        $bin = ensure_binary('zen-direct');
    } catch (Throwable $e) {
        $res['reason'] = $e->getMessage();
        return $res;
    }

    // Go honours socks5:// in HTTPS_PROXY (net/http supports the socks5 and
    // socks5h schemes), and zen-direct reads these through ProxyFromEnvironment.
    $proxy = 'socks5://127.0.0.1:' . warp_port();
    $env = 'HOME=' . escapeshellarg($dir)
        . ' TMPDIR=' . escapeshellarg($dir . '/tmp')
        . ' PORT=' . $port
        . ' LOG_DIR=' . escapeshellarg($dir)
        . ' SHIM_SESSION_FILE=' . escapeshellarg($dir . '/shim_sessions.json')
        . ' DIRECT_DIAG=1 DIRECT_DEBUG=0'
        . ' DIRECT_CONCURRENCY=' . max(1, (int) setting('DIRECT_CONCURRENCY', '8'))
        . ' DIRECT_FREELIMIT_COOLDOWN=0 DIRECT_FRESH_PER_TURN=0'
        . ' DIRECT_SIDECAR=off ZEN_TLS=bun'
        . ' HTTPS_PROXY=' . $proxy
        . ' HTTP_PROXY=' . $proxy
        . ' https_proxy=' . $proxy
        . ' http_proxy=' . $proxy
        . ' NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost';

    $pid = spawn($env . ' ' . escapeshellarg($bin), $dir . '/zen-direct.log');
    if ($pid === null) {
        $res['reason'] = 'could not spawn zen-direct';
        return $res;
    }
    @file_put_contents($dir . '/zen-direct.pid', $pid . "\n");
    $res['pid'] = (int) $pid;
    zlog("zen-direct pid {$pid} via {$proxy}");

    if (!wait_port($port, 200, 250000)) {
        $res['reason'] = "zen-direct (pid {$pid}) never listened on {$port}; see /log";
        return $res;
    }
    $res['ok'] = true;
    return $res;
}

/**
 * Prove the tunnel carries traffic.
 *
 * A listening SOCKS port proves nothing: usque opens its listener while the
 * MASQUE session is still being established, and a broken tunnel then sends
 * traffic out on the host address. zen-direct /health reports the address it
 * actually reached the API from, so comparing that with the host address is the
 * only honest check.
 */
function verify_tunnel(int $zenPort, float $budgetSec = 25.0): array
{
    $res = ['ok' => false, 'ip' => '', 'hostIp' => '', 'reason' => ''];
    $hostIp = direct_ip();
    $res['hostIp'] = $hostIp;

    $deadline = microtime(true) + $budgetSec;
    $lastIp = '';
    while (microtime(true) < $deadline) {
        $health = gateway_json($zenPort, '/health', 8.0);
        if (is_array($health) && !empty($health['egress_ip'])) {
            $lastIp = (string) $health['egress_ip'];
            if ($hostIp === '') {
                // Cannot compare: accept the gateway's own report.
                $res['ok'] = true;
                $res['ip'] = $lastIp;
                $res['reason'] = 'host address unavailable for comparison';
                return $res;
            }
            if ($lastIp !== $hostIp) {
                $res['ok'] = true;
                $res['ip'] = $lastIp;
                return $res;
            }
            // Same address as the host: give the handshake a moment to finish
            // before calling it a leak.
        }
        usleep(500000);
    }

    $res['ip'] = $lastIp;
    if ($lastIp === '') {
        $res['reason'] = 'zen-direct did not report an egress address within '
            . (int) $budgetSec . 's';
    } elseif ($lastIp === $hostIp) {
        $res['reason'] = "tunnel is not carrying traffic: egress is {$lastIp}, "
            . 'which is this host own address';
    } else {
        $res['reason'] = 'tunnel did not become ready in time';
    }
    return $res;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function boot(): array
{
    $dir = state_dir();
    $lock = @fopen($dir . '/boot.lock', 'c');
    if ($lock === false) {
        return ['ok' => false, 'stage' => 'lock', 'reason' => "cannot write to {$dir}"];
    }
    if (!flock($lock, LOCK_EX)) {
        fclose($lock);
        return ['ok' => false, 'stage' => 'lock', 'reason' => 'could not take lock'];
    }

    try {
        $warp = start_warp();
        if (!$warp['ok']) {
            return ['ok' => false, 'stage' => 'warp', 'reason' => $warp['reason']];
        }

        $gw = start_gateway();
        if (!$gw['ok']) {
            return ['ok' => false, 'stage' => 'gateway', 'reason' => $gw['reason']];
        }

        $verify = verify_tunnel(zen_port());
        if (!$verify['ok']) {
            // A node that leaks the host address must not look healthy, so tear
            // the gateway down and report the failure.
            kill_pid_file($dir . '/zen-direct.pid');
            zlog('verify failed: ' . $verify['reason']);
            return ['ok' => false, 'stage' => 'verify', 'reason' => $verify['reason']];
        }

        @file_put_contents($dir . '/boot.done', date('c') . "\n");
        zlog("boot complete: egress={$verify['ip']} host={$verify['hostIp']}");
        return [
            'ok' => true,
            'stage' => 'ready',
            'egress' => $verify['ip'],
            'hostIp' => $verify['hostIp'],
        ];
    } catch (Throwable $e) {
        zlog('boot threw: ' . $e->getMessage());
        return ['ok' => false, 'stage' => 'exception', 'reason' => $e->getMessage()];
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

$uri = $_SERVER['REQUEST_URI'] ?? '/';
$qpos = strpos($uri, '?');
$path = $qpos === false ? $uri : substr($uri, 0, $qpos);
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$zenPort = zen_port();
$warpPort = warp_port();

if ($path === '/healthz') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    $gwUp = port_open($zenPort);
    $warpUp = port_open($warpPort);
    // Healthy means both hops are alive. Reporting ok on the gateway alone hid a
    // dead tunnel: zen-direct stays up, every request through a dead proxy fails,
    // and nothing ever restarts usque.
    echo json_encode([
        'ok' => $gwUp && $warpUp,
        'role' => 'php-node',
        'gateway' => $gwUp ? 'up' : 'down',
        'warp' => $warpUp ? 'up' : 'down',
    ], JSON_UNESCAPED_SLASHES);
    return;
}

if ($path === '/status') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    $dir = state_dir();
    $health = port_open($zenPort) ? gateway_json($zenPort, '/health') : null;
    $egressIp = is_array($health) && !empty($health['egress_ip']) ? $health['egress_ip'] : '';
    $hostIp = direct_ip();

    echo json_encode([
        'php' => PHP_VERSION,
        'can_spawn' => can_spawn(),
        'ports' => ['zen' => $zenPort, 'warp' => $warpPort],
        'alive' => [
            'gateway' => port_open($zenPort),
            'warp' => port_open($warpPort),
        ],
        'warp' => [
            'mode' => 'usque-masque',
            'pid' => (int) trim((string) @file_get_contents($dir . '/warp.pid')),
            'config' => usque_config_file(),
            'registered' => @is_file(usque_config_file()),
        ],
        'egress' => [
            'ip' => $egressIp,
            'hostIp' => $hostIp,
            'leaking' => ($egressIp !== '' && $hostIp !== '' && $egressIp === $hostIp),
        ],
        'rotations' => read_rotate_state(),
        'stateDir' => $dir,
        'files' => [
            'zen-direct' => @is_file($dir . '/zen-direct'),
            'usque' => @is_file($dir . '/usque'),
        ],
        'booted' => @is_file($dir . '/boot.done'),
        'health' => $health,
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    return;
}

if ($path === '/net') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');

    // What WARP assigned to this device, straight from the registration.
    $assigned = ['ipv4' => '', 'ipv6' => '', 'endpoint_v4' => '', 'endpoint_v6' => ''];
    $cfg = usque_config_file();
    if (@is_file($cfg)) {
        $d = json_decode((string) @file_get_contents($cfg), true);
        if (is_array($d)) {
            foreach ($assigned as $k => $_) {
                $assigned[$k] = (string) ($d[$k] ?? '');
            }
        }
    }

    // IPv4-only and IPv6-only destinations, tried through the tunnel and
    // directly, so the two paths can be compared instead of guessed at.
    $viaTunnel = [
        'v4' => socks_fetch($warpPort, 'https://ipv4.icanhazip.com', 18.0),
        'v6' => socks_fetch($warpPort, 'https://ipv6.icanhazip.com', 18.0),
        'v6_alt' => socks_fetch($warpPort, 'https://api6.ipify.org', 18.0),
    ];
    $direct = [
        'v4' => direct_fetch('https://ipv4.icanhazip.com'),
        'v6' => direct_fetch('https://ipv6.icanhazip.com'),
    ];

    $v6works = $viaTunnel['v6']['ok'] || $viaTunnel['v6_alt']['ok'];
    echo json_encode([
        'assigned' => $assigned,
        'via_tunnel' => $viaTunnel,
        'direct' => $direct,
        'ipv6_through_tunnel' => $v6works,
        'note' => $v6works
            ? 'IPv6 reaches the internet through the tunnel'
            : 'IPv6 does not reach the internet through the tunnel; the device has '
              . 'an internal IPv6 address but no usable IPv6 egress',
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    return;
}

if ($path === '/rotate') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');

    // POST only, so a stray browser hit or a crawler cannot spend registrations.
    if ($method !== 'POST') {
        http_response_code(405);
        header('allow: POST');
        echo json_encode(['error' => 'use POST to rotate the WARP identity']);
        return;
    }
    // Optional key. When ROTATE_KEY is set, it is required; when it is empty the
    // endpoint stays open, which matches /v1 being open today. Set the env var to
    // lock it down.
    $key = setting('ROTATE_KEY', '');
    if ($key !== '') {
        $given = (string) ($_GET['key'] ?? '');
        if (!hash_equals($key, $given)) {
            http_response_code(403);
            echo json_encode(['error' => 'bad or missing key']);
            return;
        }
    }

    $before = '';
    if (port_open($zenPort)) {
        $h = gateway_json($zenPort, '/health', 6.0);
        if (is_array($h)) {
            $before = (string) ($h['egress_ip'] ?? '');
        }
    }

    $t0 = microtime(true);
    $result = rotate_warp('manual', true);
    $elapsed = round(microtime(true) - $t0, 1);

    $after = '';
    if (port_open($zenPort)) {
        $h = gateway_json($zenPort, '/health', 8.0);
        if (is_array($h)) {
            $after = (string) ($h['egress_ip'] ?? '');
        }
    }

    echo json_encode([
        'ok' => $result['ok'],
        'reason' => $result['reason'] ?? '',
        'beforeIp' => $before,
        'afterIp' => $after,
        'changed' => ($before !== '' && $after !== '' && $before !== $after),
        'elapsedSec' => $elapsed,
        'rotations' => read_rotate_state(),
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    return;
}

if ($path === '/log') {
    header('content-type: text/plain; charset=utf-8');
    $dir = state_dir();
    foreach (['php-node.log', 'warp.log', 'zen-direct.log'] as $f) {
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

/**
 * Throw away the WARP identity and build a new one.
 *
 * A 429 from the API means this egress is out of free quota. Unlike a WireGuard
 * tunnel, the WARP identity is just a file, so the recovery is cheap: drop the
 * config, register again, restart the tunnel and the gateway. The next request
 * then leaves from a different Cloudflare address.
 *
 * The lock is taken non-blocking on purpose. Ten concurrent requests can all
 * receive 429 in the same second, and only one of them should perform the
 * rotation while the rest return immediately.
 */
function rotate_warp(string $reason, bool $ignoreCooldown = false): array
{
    $dir = state_dir();
    $lock = @fopen($dir . '/rotate.lock', 'c');
    if ($lock === false) {
        return ['ok' => false, 'reason' => 'no lock file'];
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
        return ['ok' => false, 'reason' => 'another request is already rotating'];
    }

    try {
        $state = read_rotate_state();
        // Guard against a tight loop: if registration itself starts failing with
        // 429 we would otherwise hammer the endpoint on every request. A manual
        // trigger skips this, because it exists precisely to test the mechanism.
        $now = time();
        $cooldown = max(0, (int) setting('ROTATE_COOLDOWN_SEC', '15'));
        if (!$ignoreCooldown
            && !empty($state['lastAt'])
            && ($now - (int) $state['lastAt']) < $cooldown) {
            return ['ok' => false, 'reason' => 'cooling down after the last rotation'];
        }

        zlog('rotating WARP identity: ' . $reason);
        kill_pid_file($dir . '/zen-direct.pid');
        kill_pid_file($dir . '/warp.pid');
        @unlink(usque_config_file());
        @unlink($dir . '/boot.done');
        usleep(800000);

        $state['count'] = (int) ($state['count'] ?? 0) + 1;
        $state['lastAt'] = $now;
        $state['lastReason'] = $reason;
        $state['lastFromIp'] = (string) ($state['lastIp'] ?? '');
        write_rotate_state($state);

        $b = boot();
        $health = $b['ok'] ? gateway_json(zen_port(), '/health', 6.0) : null;
        if (is_array($health) && !empty($health['egress_ip'])) {
            $state['lastIp'] = $health['egress_ip'];
            write_rotate_state($state);
        }
        zlog('rotation ' . ($b['ok'] ? 'complete: ' . ($state['lastIp'] ?? '?') : 'failed: ' . $b['reason']));
        return $b;
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

function read_rotate_state(): array
{
    $f = state_dir() . '/rotate.json';
    if (!@is_file($f)) {
        return [];
    }
    $d = json_decode((string) @file_get_contents($f), true);
    return is_array($d) ? $d : [];
}

function write_rotate_state(array $state): void
{
    @file_put_contents(
        state_dir() . '/rotate.json',
        json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n"
    );
}

if ($path === '/v1' || strncmp($path, '/v1/', 4) === 0) {
    // Both hops matter. If usque died while zen-direct stayed up, the gateway is
    // listening but has nowhere to send traffic, so a port check on the gateway
    // alone would serve errors forever and never repair the tunnel.
    if (!port_open($zenPort) || !port_open($warpPort)) {
        $b = boot();
        if (!$b['ok'] || !port_open($zenPort) || !port_open($warpPort)) {
            http_response_code(503);
            header('content-type: application/json; charset=utf-8');
            echo json_encode([
                'error' => 'node is not up',
                'boot' => $b,
                'hint' => 'GET /status, then GET /log',
            ], JSON_UNESCAPED_SLASHES);
            return;
        }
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
    $upstreamStatus = 0;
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
                $upstreamStatus = (int) $m[1];
                http_response_code($upstreamStatus);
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

    // 429 means this WARP egress is out of quota. Hand the response back first,
    // then re-register: fastcgi_finish_request() ends the client's wait without
    // ending the script, so the rotation cost is not paid by the caller.
    if ($upstreamStatus === 429) {
        if (function_exists('fastcgi_finish_request')) {
            fastcgi_finish_request();
        }
        rotate_warp('upstream returned 429');
    }
    return;
}

if ($path === '/' || $path === '/index.php') {
    header('content-type: text/html; charset=utf-8');
    $gw = port_open($zenPort) ? 'running' : 'not started';
    $wp = port_open($warpPort) ? 'listening' : 'not started';
    echo "<!doctype html><meta charset=utf-8><title>zen-node</title>"
        . "<style>body{font:14px/1.6 system-ui,sans-serif;margin:2rem;max-width:40rem}"
        . "code{background:#eee;padding:.1rem .3rem;border-radius:3px}"
        . "table{border-collapse:collapse}td{padding:.1rem 1rem .1rem 0}</style>"
        . "<h1>zen-node</h1><table>"
        . "<tr><td>warp (socks5)</td><td><code>{$wp}</code> 127.0.0.1:{$warpPort}</td></tr>"
        . "<tr><td>gateway</td><td><code>{$gw}</code> 127.0.0.1:{$zenPort}</td></tr>"
        . "</table><p>First request downloads usque and zen-direct, registers a "
        . "WARP identity, starts the MASQUE tunnel, and verifies that traffic "
        . "exits through it.</p>"
        . "<p><a href=/status>/status</a> &middot; <a href=/healthz>/healthz</a>"
        . " &middot; <a href=/log>/log</a></p>";
    return;
}

http_response_code(404);
header('content-type: application/json; charset=utf-8');
echo json_encode(['error' => 'not found', 'path' => $path]);
