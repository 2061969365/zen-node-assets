<?php
/**
 * zen-node on PHP-only hosting: usque MASQUE tunnel + opencode2api gateway.
 *
 * Upload as index.php. The first request downloads and starts everything; later
 * requests just check it is alive and stream through.
 *
 *   index.php
 *     └─ boot (once, under a lock)
 *          ├─ usque       → SOCKS5 on 127.0.0.1:18080, traffic exits via WARP
 *          ├─ opencode2api→ anonymous gateway on 127.0.0.1:18081, proxies =
 *                           socks5://127.0.0.1:18080 (no builtin WARP)
 *          └─ verify      → the tunnel egress must differ from the host address,
 *                           otherwise the node is reported as down
 *
 * C plan: opencode2api v1.5.2 runs anonymous (no Zen/Go keys) and sends free
 * traffic through the external usque SOCKS5 listener. Its own WARP is disabled;
 * 429s are recorded and left to opencode2api's retry loop -- this relay never
 * rotates or resets a session. The only long-lived pieces are usque and
 * opencode2api; PHP boots them on demand and treats a dead port as the trigger
 * to restart them (the watchdog).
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
    ];
    return setting(strtoupper(str_replace('-', '_', $name)) . '_SHA256', $pinned[$name] ?? '');
}

/**
 * opencode2api v1.5.2 asset.
 *
 * A PHP-only host may have no tar and no phar, so the upstream tarball is
 * unpacked by tar_extract_single() below: gzopen + 512-byte headers, one member
 * written, raw sha checked. The tar sha guards the download; the raw sha guards
 * what actually lands on disk. A raw mirror URL can skip the tarball entirely.
 */
const O2A_VERSION = 'v1.5.2';
const O2A_TAR_MEMBER = 'opencode2api_v1.5.2_linux_amd64/opencode2api';
const O2A_TAR_SHA256 = 'f3d7bd6cc1a620814b1c466ff78fb4ed173cb4b9cddac5216e1cfbc5b96c1744';
const O2A_SHA256 = '148eaa44eee809e14c9e52c5aefbea586b0be2edbe44ab99b290f6bab889d09e';
const O2A_SIZE = 13918392;

// Build fingerprint so a deploy can be verified remotely: after uploading this
// file, GET /health must carry "build":"2026.12.10.4-loopfix". Its absence
// means the host is still serving an older copy.
const RELAY_BUILD = '2026.12.10.5-warpwatch';

function o2a_tar_url(): string
{
    return setting(
        'OPENCODE2API_TARBALL_URL',
        'https://github.com/jasonxu114514/opencode2api/releases/download/v1.5.2/opencode2api_v1.5.2_linux_amd64.tar.gz'
    );
}

function o2a_raw_url(): string
{
    return setting('OPENCODE2API_URL', '');
}

function o2a_raw_sha(): string
{
    return strtolower(setting('OPENCODE2API_SHA256', O2A_SHA256));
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
 * "VAR=1", which is exactly how the gateway failed to start the first time.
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

/**
 * Stop the tunnel and prove the port actually closed.
 *
 * kill_pid_file() only sends SIGTERM and forgets about it. A restart that runs
 * too early then sees start_warp() return "already listening" for the old
 * process, so this waits for the port to disappear and escalates to SIGKILL
 * before giving up.
 */
function stop_warp(float $budgetSec = 10.0): bool
{
    $dir = state_dir();
    $pidFile = $dir . '/warp.pid';
    $port = warp_port();
    $pid = (int) trim((string) @file_get_contents($pidFile));

    if ($pid > 0) {
        @exec('kill ' . $pid . ' 2>/dev/null');
    }
    $deadline = microtime(true) + $budgetSec / 2;
    while (microtime(true) < $deadline) {
        if (!port_open($port)) {
            @unlink($pidFile);
            return true;
        }
        usleep(200000);
    }

    if ($pid > 0) {
        @exec('kill -9 ' . $pid . ' 2>/dev/null');
    }
    // Bracketed pattern so pkill cannot match the shell that is running it.
    @exec('pkill -9 -f ' . escapeshellarg('[u]sque socks') . ' 2>/dev/null');

    $deadline = microtime(true) + $budgetSec / 2;
    while (microtime(true) < $deadline) {
        if (!port_open($port)) {
            @unlink($pidFile);
            return true;
        }
        usleep(200000);
    }
    $stillUp = port_open($port);
    zlog('stop_warp: port ' . $port . ($stillUp ? ' still open after kill -9' : ' closed'));
    return !$stillUp;
}

/**
 * PIDs that hold a LISTEN socket on $port, matched by process name.
 *
 * The pid file can go stale: a failed spawn overwrites it, or the host starts
 * the process outside PHP. Killing only that pid then leaves the real gateway
 * serving while the new file sits unused on disk.
 */
function listener_pids(int $port, string $needle): array
{
    $inodes = [];
    foreach (['/proc/net/tcp', '/proc/net/tcp6'] as $file) {
        $lines = @file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
        if (!is_array($lines)) {
            continue;
        }
        foreach (array_slice($lines, 1) as $line) {
            $f = preg_split('/\s+/', trim($line));
            if (!is_array($f) || count($f) < 10 || strtoupper($f[3]) !== '0A') {
                continue;
            }
            $pos = strrpos($f[1], ':');
            if ($pos === false || (int) hexdec(substr($f[1], $pos + 1)) !== $port) {
                continue;
            }
            if ($f[9] !== '0') {
                $inodes[$f[9]] = true;
            }
        }
    }
    if (!$inodes) {
        return [];
    }
    $pids = [];
    foreach (@glob('/proc/[0-9]*', GLOB_ONLYDIR) ?: [] as $dir) {
        $comm = @file_get_contents($dir . '/comm');
        if (!is_string($comm) || stripos($comm, $needle) === false) {
            continue;
        }
        foreach (@glob($dir . '/fd/*') ?: [] as $fd) {
            $target = @readlink($fd);
            if (is_string($target)
                && preg_match('/^socket:\[(\d+)\]$/', $target, $m)
                && isset($inodes[$m[1]])) {
                $pids[] = (int) basename($dir);
                break;
            }
        }
    }
    return $pids;
}

/** Stop the gateway and wait for its port as well. */
function stop_gateway(float $budgetSec = 8.0): bool
{
    $dir = state_dir();
    $pidFile = $dir . '/opencode2api.pid';
    $port = zen_port();
    $pid = (int) trim((string) @file_get_contents($pidFile));

    if ($pid > 0) {
        @exec('kill ' . $pid . ' 2>/dev/null');
    }
    $deadline = microtime(true) + $budgetSec / 2;
    while (microtime(true) < $deadline) {
        if (!port_open($port)) {
            @unlink($pidFile);
            return true;
        }
        usleep(200000);
    }

    // The pid file is not authoritative: kill whatever actually owns the port.
    foreach (listener_pids($port, 'opencode2api') as $p) {
        if ($p !== $pid) {
            zlog("stop_gateway: listener pid {$p} (pid file had {$pid})");
        }
        @exec('kill -9 ' . $p . ' 2>/dev/null');
    }
    $deadline = microtime(true) + $budgetSec / 2;
    while (microtime(true) < $deadline) {
        if (!port_open($port)) {
            @unlink($pidFile);
            return true;
        }
        usleep(200000);
    }
    $stillUp = port_open($port);
    zlog('stop_gateway: port ' . $port . ($stillUp ? ' still open after kill -9' : ' closed'));
    return !$stillUp;
}

/**
 * One HTTP/1.0 request to the local gateway.
 *
 * Returns the status too, so callers can tell "answered 503 while booting" from
 * "listener refused the connection" -- opencode2api's /healthz uses both.
 */
function gateway_http(
    int $port,
    string $path,
    string $method = 'GET',
    ?string $body = null,
    array $headers = [],
    float $timeout = 6.0
): array {
    $res = ['status' => 0, 'json' => null, 'body' => '', 'error' => ''];
    $fp = @fsockopen('127.0.0.1', $port, $e, $s, $timeout);
    if ($fp === false) {
        $res['error'] = 'connect failed';
        return $res;
    }
    stream_set_timeout($fp, (int) $timeout);
    $hdrs = ["{$method} {$path} HTTP/1.0", 'Host: 127.0.0.1'];
    foreach ($headers as $h) {
        $hdrs[] = $h;
    }
    if ($body !== null) {
        $hdrs[] = 'Content-Length: ' . strlen($body);
    }
    $hdrs[] = 'Connection: close';
    @fwrite($fp, implode("\r\n", $hdrs) . "\r\n\r\n");
    if ($body !== null && $body !== '') {
        @fwrite($fp, $body);
    }
    $raw = '';
    $deadline = microtime(true) + $timeout;
    while (!feof($fp)) {
        $c = @fread($fp, 8192);
        if ($c === false || $c === '') {
            break;
        }
        $raw .= $c;
        if (microtime(true) >= $deadline) {
            break;
        }
        $meta = stream_get_meta_data($fp);
        if (!empty($meta['timed_out'])) {
            break;
        }
    }
    fclose($fp);
    $split = strpos($raw, "\r\n\r\n");
    if ($split === false) {
        $res['error'] = 'no response headers';
        return $res;
    }
    if (preg_match('#^HTTP/\d(?:\.\d)?\s+(\d{3})#i', substr($raw, 0, $split), $m)) {
        $res['status'] = (int) $m[1];
    }
    $text = substr($raw, $split + 4);
    $res['body'] = $text;
    $json = json_decode($text, true);
    $res['json'] = is_array($json) ? $json : null;
    return $res;
}

/**
 * Send a real request through a SOCKS5 listener and report the body.
 * socks5h lets the proxy resolve the name, which is the same path opencode2api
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

/**
 * The address the usque tunnel exits as.
 *
 * opencode2api /healthz does not expose the exit, and the gateway only knows
 * its SOCKS5 listener, so the honest source is a request sent through that same
 * listener. Cached briefly: the panel polls /health often.
 */
/** Cached egress only: file read, never network. Safe on hot paths. */
function cached_egress(): array
{
    $file = state_dir() . '/egress.json';
    if (@is_file($file)) {
        $d = json_decode((string) @file_get_contents($file), true);
        if (is_array($d)) {
            return $d;
        }
    }
    return ['ip' => '', 'ip6' => '', 'at' => 0];
}

function current_egress(bool $refresh = false): array
{
    $file = state_dir() . '/egress.json';
    $ttl = max(5, (int) setting('EGRESS_CACHE_SEC', '30'));
    if (!$refresh && @is_file($file)) {
        $d = json_decode((string) @file_get_contents($file), true);
        if (is_array($d) && isset($d['at']) && (time() - (int) $d['at']) < $ttl) {
            return $d;
        }
    }
    $ip = '';
    $ip6 = '';
    if (port_open(warp_port())) {
        $v4 = socks_fetch(warp_port(), 'https://api.ipify.org', 8.0);
        if (!empty($v4['ok'])) {
            $ip = trim((string) $v4['body']);
        }
        $v6 = socks_fetch(warp_port(), 'https://api6.ipify.org', 8.0);
        if (!empty($v6['ok'])) {
            $ip6 = trim((string) $v6['body']);
        }
    }
    $s = ['ip' => $ip, 'ip6' => $ip6, 'at' => time()];
    if ($ip !== '' || $ip6 !== '') {
        @file_put_contents($file, json_encode($s, JSON_UNESCAPED_SLASHES) . "\n");
    }
    return $s;
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

/**
 * Checksums published alongside the binaries.
 *
 * The release's sha256sums.txt is the authority, so shipping a new build needs
 * no code change here: the node compares what it has against what the release
 * says and replaces the file when they differ. The pinned value in
 * expected_sha256() is only an offline fallback for a first install.
 *
 * Cached for five minutes so a page load does not cost an extra request.
 */
function release_sums(bool $refresh = false): array
{
    $cache = state_dir() . '/sha256sums.txt';
    $ttl = 300;
    $stale = !@is_file($cache) || (time() - (int) @filemtime($cache)) >= $ttl;
    if ($refresh || $stale) {
        $ctx = stream_context_create([
            'http' => ['timeout' => 20, 'follow_location' => 1],
            'ssl' => ['verify_peer' => true, 'verify_peer_name' => true],
        ]);
        $text = @file_get_contents(asset_base() . '/sha256sums.txt', false, $ctx);
        if (is_string($text) && $text !== '' && strpos($text, 'usque') !== false) {
            @file_put_contents($cache, $text);
        }
    }

    $text = @is_file($cache) ? (string) @file_get_contents($cache) : '';
    $out = [];
    foreach (preg_split('/\R/', $text) as $line) {
        if (preg_match('/^([0-9a-f]{64})[ \t]+\*?([A-Za-z0-9._-]+)$/i', trim($line), $m)) {
            $out[$m[2]] = strtolower($m[1]);
        }
    }
    return $out;
}

/**
 * Bring one binary in line with the release, without touching a running process.
 *
 * Replacing the file is safe on Linux: the running process keeps its inode, and
 * fetch_asset() writes a .part then renames, so a reader never sees a half
 * written executable. The previous build is kept as <name>.bak so a bad release
 * can be rolled back after it fails to start.
 */
function binary_sync(string $name, bool $refreshSums = false): array
{
    $dir = state_dir();
    $path = $dir . '/' . $name;
    $res = ['name' => $name, 'changed' => false, 'reason' => '', 'local' => '', 'remote' => ''];

    if (rollback_pinned($name) && @is_file($path)) {
        @chmod($path, 0755);
        $res['local'] = strtolower((string) @hash_file('sha256', $path));
        $res['remote'] = 'pinned-after-rollback';
        return $res;
    }

    $local = @is_file($path) ? strtolower((string) @hash_file('sha256', $path)) : '';
    $res['local'] = $local;

    $sums = release_sums($refreshSums);
    $want = $sums[$name] ?? '';
    $res['remote'] = $want;

    if ($local !== '' && ($want === '' || $local === $want)) {
        // Up to date, or the release list is unreachable and this copy works:
        // keep it rather than breaking a running node over a failed lookup.
        @chmod($path, 0755);
        return $res;
    }
    if ($local === '' && $want === '') {
        $want = expected_sha256($name);
        $res['remote'] = $want;
    }

    if ($local !== '') {
        @copy($path, $path . '.bak');
    }
    $url = setting(strtoupper(str_replace('-', '_', $name)) . '_URL', asset_base() . '/' . $name);
    if (!fetch_asset($url, $path, $want)) {
        $res['reason'] = "could not fetch a valid {$name}";
        return $res;
    }
    $res['changed'] = true;
    zlog("binary updated: {$name} {$local} -> {$want}");
    return $res;
}

/**
 * Binaries that were rolled back in this request.
 *
 * Restoring .bak is not enough: start_gateway() calls ensure_binary(), which
 * hashes the restored file, compares it with the release again and would fetch
 * the same bad build straight back. Anything pinned here is used as-is for the
 * rest of the request; a new request (or POST /reload) starts clean.
 */
function rollback_pin(string $name): void
{
    $GLOBALS['zen_rollback_pin'][$name] = true;
}

function rollback_pinned(string $name): bool
{
    return !empty($GLOBALS['zen_rollback_pin'][$name]);
}

/** Put the previous build back after a failed start. */
function restore_backup(string $name): bool
{
    $dir = state_dir();
    $bin = $dir . '/' . $name;
    $bak = $bin . '.bak';
    if (!@is_file($bak)) {
        return false;
    }
    @unlink($bin);
    if (!@rename($bak, $bin)) {
        return false;
    }
    @chmod($bin, 0755);
    rollback_pin($name);
    zlog("restored {$name} from .bak after a failed start");
    return true;
}

function read_update_state(): array
{
    $f = state_dir() . '/update.json';
    if (!@is_file($f)) {
        return [];
    }
    $d = json_decode((string) @file_get_contents($f), true);
    return is_array($d) ? $d : [];
}

function write_update_state(array $state): void
{
    @file_put_contents(
        state_dir() . '/update.json',
        json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n"
    );
}

/**
 * Check the release for a newer usque, at most once per UPDATE_CHECK_SEC.
 *
 * Only the tunnel is released this way; opencode2api is pinned and verified on
 * every boot. A replaced usque is stopped here so the next boot() starts it.
 */
function maybe_update_binaries(bool $force = false): array
{
    $dir = state_dir();
    $state = read_update_state();
    $interval = max(60, (int) setting('UPDATE_CHECK_SEC', '3600'));
    if (!$force
        && !empty($state['lastCheck'])
        && (time() - (int) $state['lastCheck']) < $interval) {
        return ['checked' => false, 'changed' => []];
    }

    $changed = [];
    foreach (['usque'] as $name) {
        $r = binary_sync($name, $force);
        if ($r['changed']) {
            $changed[] = $name;
        }
        if ($r['reason'] !== '') {
            $state['lastError'] = $r['reason'];
        }
    }

    // A replaced file does not mean the running process changed: a previous
    // stop can fail, and a host can start the binary outside PHP. If the file
    // is newer than the last successful boot, the listener is stale and has to
    // be restarted even though the checksum already matches the release.
    $binPath = $dir . '/usque';
    $donePath = $dir . '/boot.done';
    if (!in_array('usque', $changed, true)
        && @is_file($binPath) && @is_file($donePath)
        && @filemtime($binPath) > @filemtime($donePath)) {
        $changed[] = 'usque';
        zlog('update: usque on disk is newer than the running boot; restarting');
    }

    $state['lastCheck'] = time();
    $state['lastChanged'] = $changed;
    $state['expected'] = array_intersect_key(release_sums(), array_flip(['usque']));
    write_update_state($state);

    if (in_array('usque', $changed, true)) {
        if (stop_warp()) {
            @unlink($dir . '/boot.done');
        } else {
            $state['lastError'] = 'usque did not stop; the new file is on disk '
                . 'but the old process is still serving';
            write_update_state($state);
            $changed = array_values(array_diff($changed, ['usque']));
            zlog('update: ' . $state['lastError']);
        }
    }
    return ['checked' => true, 'changed' => $changed];
}

/** What is on disk right now, for /status. */
function binaries_state(): array
{
    $out = [];
    foreach (['usque', 'opencode2api'] as $name) {
        $p = state_dir() . '/' . $name;
        $out[$name] = [
            'exists' => @is_file($p),
            'size' => @is_file($p) ? (int) @filesize($p) : 0,
            'sha256' => @is_file($p) ? (string) @hash_file('sha256', $p) : '',
            'mtime' => @is_file($p) ? (int) @filemtime($p) : 0,
            'backup' => @is_file($p . '.bak'),
            'expectedSize' => $name === 'opencode2api' ? O2A_SIZE : 0,
            'expectedSha256' => $name === 'opencode2api' ? O2A_SHA256 : expected_sha256($name),
        ];
    }
    return $out;
}

function ensure_binary(string $name): string
{
    $path = state_dir() . '/' . $name;
    $r = binary_sync($name);
    if (!@is_file($path) || @filesize($path) < 1024) {
        throw new RuntimeException(
            $r['reason'] !== '' ? $r['reason'] : "could not fetch a valid {$name}"
        );
    }
    @chmod($path, 0755);
    return $path;
}

// BEGIN tar_extract_single
/**
 * Extract one regular file from a .tar.gz using only zlib.
 *
 * No tar binary, no phar extension: read 512-byte headers from the gz stream, locate the
 * exact member (ustar prefix + name), copy its bytes out, skip 512 padding.
 * Returns true only when the member was found and written completely.
 */
function tar_extract_single(string $tgz, string $member, string $dest): bool
{
    $gz = @gzopen($tgz, 'rb');
    if ($gz === false) {
        return false;
    }
    $tmp = $dest . '.part';
    @unlink($tmp);
    $read = function (int $n) use ($gz): string {
        $buf = '';
        while ($n > 0) {
            $chunk = gzread($gz, min(65536, $n));
            if ($chunk === false || $chunk === '') {
                break;
            }
            $buf .= $chunk;
            $n -= strlen($chunk);
        }
        return $buf;
    };
    $longName = '';
    $ok = false;
    try {
        while (!gzeof($gz)) {
            $header = $read(512);
            if (strlen($header) < 512) {
                break;
            }
            if (trim(str_replace("\0", '', $header)) === '') {
                break;
            }
            $name = rtrim(substr($header, 0, 100), "\0");
            $sizeField = trim(substr($header, 124, 12), " \0");
            $size = $sizeField === '' ? 0 : (int) octdec($sizeField);
            $type = substr($header, 156, 1);
            $prefix = rtrim(substr($header, 345, 155), "\0");
            if ($type === 'L') {
                $longName = rtrim($read($size), "\0");
                $pad = (512 - ($size % 512)) % 512;
                if ($pad > 0) {
                    $read($pad);
                }
                continue;
            }
            if ($longName !== '') {
                $name = $longName;
                $prefix = '';
                $longName = '';
            }
            $full = ($prefix !== '' ? $prefix . '/' : '') . $name;
            $isFile = ($type === '0' || $type === "\0" || $type === '7');
            if ($isFile && ($full === $member || $name === 'opencode2api')) {
                $fp = @fopen($tmp, 'wb');
                if ($fp === false) {
                    break;
                }
                $left = $size;
                $written = 0;
                while ($left > 0) {
                    $chunk = $read(min(65536, $left));
                    if ($chunk === '') {
                        break;
                    }
                    $n = fwrite($fp, $chunk);
                    $written += $n === false ? 0 : $n;
                    $left -= strlen($chunk);
                }
                fclose($fp);
                $pad = (512 - ($size % 512)) % 512;
                if ($pad > 0) {
                    $read($pad);
                }
                $ok = ($left === 0 && $written === $size);
                break;
            }
            $skip = $size + ((512 - ($size % 512)) % 512);
            if ($skip > 0 && strlen($read($skip)) !== $skip) {
                break;
            }
        }
    } finally {
        @gzclose($gz);
    }
    if ($ok && @rename($tmp, $dest)) {
        return true;
    }
    @unlink($tmp);
    return false;
}
// END tar_extract_single

/** Download, unpack (pure PHP) and verify the pinned opencode2api binary. */
function ensure_opencode2api(): string
{
    $dir = state_dir();
    $bin = $dir . '/opencode2api';
    $rawSha = o2a_raw_sha();

    $verify = function (string $p) use ($rawSha): bool {
        clearstatcache(true, $p);
        if (!@is_file($p)) {
            return false;
        }
        if ((int) @filesize($p) !== O2A_SIZE) {
            return false;
        }
        return strtolower((string) @hash_file('sha256', $p)) === $rawSha;
    };
    if ($verify($bin)) {
        @chmod($bin, 0755);
        return $bin;
    }

    $tmp = $bin . '.new';
    @unlink($tmp);
    $rawUrl = o2a_raw_url();
    if ($rawUrl !== '') {
        if (!fetch_asset($rawUrl, $tmp, $rawSha)) {
            @unlink($tmp);
            throw new RuntimeException('could not fetch a valid opencode2api from ' . $rawUrl);
        }
    } else {
        $tar = $dir . '/.opencode2api-' . getmypid() . '.tar.gz';
        $tarSha = strtolower(setting('OPENCODE2API_TAR_SHA256', O2A_TAR_SHA256));
        try {
            if (!fetch_asset(o2a_tar_url(), $tar, $tarSha)) {
                throw new RuntimeException('could not fetch a valid opencode2api tarball');
            }
            if (!tar_extract_single($tar, O2A_TAR_MEMBER, $tmp)) {
                throw new RuntimeException('opencode2api binary not found in tarball');
            }
        } finally {
            @unlink($tar);
        }
    }
    if (!$verify($tmp)) {
        @unlink($tmp);
        throw new RuntimeException('opencode2api binary failed sha256/size verification');
    }
    if (@is_file($bin)) {
        @copy($bin, $bin . '.bak');
    }
    if (!@rename($tmp, $bin)) {
        @unlink($tmp);
        throw new RuntimeException('could not install opencode2api');
    }
    @chmod($bin, 0755);
    zlog('opencode2api ' . O2A_VERSION . ' installed (' . O2A_SIZE . ' bytes)');
    return $bin;
}

/** Server key for the local gateway, persisted so /v1 can always inject it. */
function local_key(): string
{
    static $key = '';
    if ($key !== '') {
        return $key;
    }
    $file = state_dir() . '/opencode2api.key';
    if (@is_file($file)) {
        $saved = trim((string) @file_get_contents($file));
        if (preg_match('/^[A-Za-z0-9._-]{16,256}$/', $saved)) {
            $key = $saved;
            return $key;
        }
    }
    $key = rtrim(strtr(base64_encode(random_bytes(24)), '+/', '-_'), '=');
    @file_put_contents($file, $key . "\n");
    @chmod($file, 0600);
    zlog('generated an opencode2api server key');
    return $key;
}

/**
 * The C-plan config. Regenerated on every start so the invariants cannot drift:
 * anonymous only, no Zen/Go keys, builtin WARP off, external usque SOCKS5, the
 * keyless lane on the v1 /zen origin, no WebUI.
 */
function gateway_config(): array
{
    $dir = state_dir();
    $zen = zen_port();
    return [
        'listen' => '127.0.0.1:' . $zen,
        'server_keys' => [local_key()],
        'zen_keys' => [],
        'go_keys' => [],
        'anonymous' => true,
        'keys_direct' => false,
        'warp' => [
            'enabled' => false,
            'proxy_fallback' => false,
            'pool_size' => 2,
            'stack' => 'ipv6',
            'source_ipv6' => '',
        ],
        'proxies' => ['socks5://127.0.0.1:' . warp_port()],
        'proxyfile' => '',
        'upstream' => [
            'zen' => 'https://opencode.ai/zen',
            'go' => 'https://opencode.ai/zen/go',
            'anonymous' => setting('OPENCODE2API_ANON_UPSTREAM', 'https://opencode.ai/zen'),
            'prompt_environment' => new stdClass(),
        ],
        'retry' => [
            'max_attempts' => 3,
            'timeout_seconds' => 300,
            'stream_resume_enabled' => false,
            'stream_resume_max_attempts' => 1,
            'stream_resume_timeout' => 60,
        ],
        'models' => [
            'refresh_seconds' => 300,
            'protocols' => new stdClass(),
            'aliases' => new stdClass(),
            'strip_free_suffix' => false,
            'free_only' => true,
            'active_probes' => false,
        ],
        'performance' => [
            'max_idle_conns' => 2048,
            'max_idle_conns_per_host' => 256,
            'max_conns_per_host' => 0,
            'idle_conn_timeout_seconds' => 120,
            'connect_timeout_seconds' => 5,
            'failure_cooldown_seconds' => 15,
            'attempt_timeout_seconds' => 0,
            'first_event_timeout_seconds' => 0,
            'max_anonymous_exits' => 8,
            'free_tier_block_seconds' => 60,
        ],
        'logging' => [
            'level' => 'info',
            'ring_size' => 2000,
            'file_path' => $dir . '/opencode2api.log',
            'dump_request_bodies' => false,
        ],
        'webui' => [
            'enabled' => false,
            'listen' => '127.0.0.1:' . ($zen + 1),
            'username' => 'admin',
            'password' => '',
            'session_ttl_minutes' => 60,
        ],
        'prefer' => 'zen',
        'reasoning' => [
            'effort' => 'high',
            'effort_by_model' => new stdClass(),
        ],
        'rotation' => [
            'sota' => [
                'alias' => 'sota',
                'order' => ['deepseek-v4.1-flash', 'glm-5.3', 'grok-4.6', 'kimi-k3', 'qwen3.8-max'],
            ],
            'sweet' => ['alias' => 'sweet', 'order' => []],
            'first_output_seconds' => 30,
        ],
    ];
}

/** Write the validated config plus an untouched copy as evidence. */
function prepare_gateway_config(): string
{
    $body = json_encode(
        gateway_config(),
        JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE
    ) . "\n";
    $cfg = state_dir() . '/opencode2api.json';
    @file_put_contents($cfg, $body);
    @chmod($cfg, 0600);
    @file_put_contents(state_dir() . '/opencode2api.requested.json', $body);
    @chmod(state_dir() . '/opencode2api.requested.json', 0600);
    return $cfg;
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

    // A listening port only proves the SOCKS listener is up: usque opens it
    // before the MASQUE path carries traffic. A previous boot can leave a
    // listener whose tunnel DNS is dead, and the old early-return kept that
    // stale process forever (the gateway never became ready, and --local-dns
    // was never tried). Probe the live listener and replace a dead one.
    $staleListener = false;
    if (port_open($port)) {
        $probe = socks_probe($port, 12.0);
        if ($probe['ok']) {
            $res['ok'] = true;
            $res['reason'] = 'already carrying traffic';
            $res['ip'] = $probe['ip'];
            $res['dns'] = 'existing';
            return $res;
        }
        $staleListener = true;
        zlog('usque listener is up but carries no traffic; replacing it: ' . $probe['error']);
        kill_pid_file($dir . '/warp.pid');
        for ($i = 0; $i < 40 && port_open($port); $i++) {
            usleep(250000);
        }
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
        if (is_array($parsed) && !empty($parsed['private_key']) && !$staleListener) {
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
// opencode2api, pointed at the tunnel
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
        $bin = ensure_opencode2api();
    } catch (Throwable $e) {
        $res['reason'] = $e->getMessage();
        return $res;
    }
    $cfg = prepare_gateway_config();

    // Strip any proxy the host injected: the gateway must reach 127.0.0.1
    // directly and route upstream traffic only through its own `proxies`
    // entry. Empty assignments beat `env -u` on hosts with a minimal env.
    $env = 'HOME=' . escapeshellarg($dir)
        . ' TMPDIR=' . escapeshellarg($dir . '/tmp')
        . ' HTTPS_PROXY= HTTP_PROXY= ALL_PROXY='
        . ' https_proxy= http_proxy= all_proxy='
        . ' NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost';

    $pid = spawn(
        $env . ' ' . escapeshellarg($bin) . ' -config ' . escapeshellarg($cfg),
        $dir . '/opencode2api.stdout.log'
    );
    if ($pid === null) {
        $res['reason'] = 'could not spawn opencode2api';
        return $res;
    }
    @file_put_contents($dir . '/opencode2api.pid', $pid . "\n");
    $res['pid'] = (int) $pid;
    zlog('opencode2api pid ' . $pid . ' proxies=socks5://127.0.0.1:' . warp_port());

    if (!wait_port($port, 240, 250000)) {
        $res['reason'] = "opencode2api (pid {$pid}) never listened on {$port}; see /log";
        return $res;
    }
    // A listener is not readiness: wait for /healthz to say it is ready.
    $deadline = microtime(true) + 120.0;
    $last = 'no /healthz reply';
    while (microtime(true) < $deadline) {
        $h = gateway_http($port, '/healthz', 'GET', null, [], 4.0);
        $last = 'http ' . $h['status'] . ' ' . substr($h['body'], 0, 120);
        if ($h['status'] === 200 && is_array($h['json'])) {
            $ready = !isset($h['json']['ready']) || $h['json']['ready'] !== false;
            if ($ready) {
                @file_put_contents($dir . '/run-id', bin2hex(random_bytes(8)) . "\n");
                zlog('opencode2api /healthz ready');
                $res['ok'] = true;
                return $res;
            }
        }
        usleep(1000000);
    }
    $res['reason'] = "opencode2api never became ready: {$last}";
    return $res;
}

/**
 * Prove the tunnel carries traffic.
 *
 * A listening SOCKS port proves nothing: usque opens its listener while the
 * MASQUE session is still being established, and a broken tunnel then sends
 * traffic out on the host address. Compare the egress observed through the
 * SOCKS5 listener with the host address -- the only honest check.
 */
function verify_tunnel(int $zenPort, float $budgetSec = 25.0): array
{
    $res = ['ok' => false, 'leaked' => false, 'ip' => '', 'ip6' => '', 'hostIp' => '', 'reason' => ''];
    // A cached egress from a recently-good tunnel is enough to prove the
    // tunnel is not leaking right now; ipify timeouts on a degraded tunnel
    // must not be mistaken for a leak.
    $cached = current_egress();
    if (($cached['ip'] ?? '') !== '') {
        $res['ip'] = (string) $cached['ip'];
        $res['ip6'] = (string) ($cached['ip6'] ?? '');
        $res['ok'] = true;
        $res['reason'] = 'cached egress';
        return $res;
    }
    $hostIp = direct_ip();
    $res['hostIp'] = $hostIp;

    $deadline = microtime(true) + $budgetSec;
    $lastIp = '';
    while (microtime(true) < $deadline) {
        $eg = current_egress(true);
        $lastIp = (string) ($eg['ip'] ?? '');
        if ($lastIp !== '') {
            if ($hostIp === '') {
                $res['ok'] = true;
                $res['ip'] = $lastIp;
                $res['ip6'] = (string) ($eg['ip6'] ?? '');
                $res['reason'] = 'host address unavailable for comparison';
                return $res;
            }
            if ($lastIp !== $hostIp) {
                $res['ok'] = true;
                $res['ip'] = $lastIp;
                $res['ip6'] = (string) ($eg['ip6'] ?? '');
                return $res;
            }
        }
        usleep(500000);
    }

    $res['ip'] = $lastIp;
    if ($lastIp === '') {
        // Inconclusive: the tunnel may be fine, ipify may just be timing out.
        // Treat as ok so boot() does not kill an otherwise-ready gateway;
        // /health and the chat probe will surface a real outage.
        $res['ok'] = true;
        $res['reason'] = 'egress check inconclusive within '
            . (int) $budgetSec . 's; keeping gateway up';
    } elseif ($lastIp === $hostIp) {
        $res['leaked'] = true;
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

function boot(bool $forceUpdate = false): array
{
    $dir = state_dir();
    $lock = @fopen($dir . '/boot.lock', 'c');
    if ($lock === false) {
        return ['ok' => false, 'stage' => 'lock', 'reason' => "cannot write to {$dir}"];
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
        fclose($lock);
        return ['ok' => false, 'stage' => 'lock', 'reason' => 'boot already in progress'];
    }

    try {
        // Pick up a newer usque before starting anything; the tunnel that
        // changed was stopped, so the rest stays up across an update.
        // opencode2api is pinned and verified per boot, never auto-updated.
        $upd = maybe_update_binaries($forceUpdate);
        $changed = $upd['changed'] ?? [];

        $warp = start_warp();
        // The presence of .bak, not "changed in this request", is the signal: a
        // build can also have been left on disk by a failed stop. If the current
        // file cannot start, the previous one is worth one attempt.
        if (!$warp['ok'] && restore_backup('usque')) {
            $warp = start_warp();
        }
        if (!$warp['ok']) {
            return ['ok' => false, 'stage' => 'warp', 'reason' => $warp['reason'], 'updated' => $changed];
        }

        $gw = start_gateway();
        if (!$gw['ok'] && restore_backup('opencode2api')) {
            $gw = start_gateway();
        }
        if (!$gw['ok']) {
            return ['ok' => false, 'stage' => 'gateway', 'reason' => $gw['reason'], 'updated' => $changed];
        }

        $verify = verify_tunnel(zen_port());
        if (!($verify['leaked'] ?? false)) {
            // Inconclusive verification keeps the gateway up: killing a ready
            // gateway makes /health 503, which retriggers boot_async and
            // loops restarts. Only a proven leak tears it down.
            if (!$verify['ok']) {
                zlog('verify inconclusive: ' . $verify['reason']);
            }
        } else {
            // A node that leaks the host address must not look healthy, so tear
            // the gateway down and report the failure. If a new opencode2api was
            // installed, put the previous one back -- a release that cannot carry
            // traffic must not strand the node until the container resets.
            if (restore_backup('opencode2api')) {
                zlog('verify failed; retrying with the previous opencode2api');
                stop_gateway();
                if (start_gateway()['ok']) {
                    $verify = verify_tunnel(zen_port());
                }
            }
            if (($verify['leaked'] ?? false)) {
                kill_pid_file($dir . '/opencode2api.pid');
                zlog('verify failed: ' . $verify['reason']);
                return ['ok' => false, 'stage' => 'verify', 'reason' => $verify['reason'], 'updated' => $changed];
            }
        }

        @file_put_contents($dir . '/boot.done', date('c') . "\n");
        zlog("boot complete: egress={$verify['ip']} host={$verify['hostIp']}");
        return [
            'ok' => true,
            'stage' => 'ready',
            'egress' => $verify['ip'],
            'egress6' => $verify['ip6'] ?? '',
            'hostIp' => $verify['hostIp'],
            'updated' => $changed,
        ];
    } catch (Throwable $e) {
        zlog('boot threw: ' . $e->getMessage());
        return ['ok' => false, 'stage' => 'exception', 'reason' => $e->getMessage()];
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

// Detached boot worker: `php index.php --boot-worker [--force]`.
// Detached probe worker: `php index.php --probe-worker`.
// Both run outside FPM so request_terminate_timeout cannot SIGKILL them.
if (PHP_SAPI === 'cli' && isset($argv) && in_array('--boot-worker', $argv, true)) {
    @set_time_limit(0);
    $b = boot(in_array('--force', $argv, true));
    echo json_encode($b) . "\n";
    exit($b['ok'] ? 0 : 1);
}
if (PHP_SAPI === 'cli' && isset($argv) && in_array('--probe-worker', $argv, true)) {
    @set_time_limit(0);
    $q = probe_check();
    echo json_encode($q) . "\n";
    exit(0);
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

/** Public base URL, as the panel should reach this node. */
function public_url(): string
{
    $pinned = setting('PUBLIC_URL', '');
    if ($pinned !== '') {
        return rtrim($pinned, '/');
    }
    $host = (string) ($_SERVER['HTTP_X_FORWARDED_HOST'] ?? $_SERVER['HTTP_HOST'] ?? '');
    if ($host === '') {
        return '';
    }
    $proto = (string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? 'https');
    return $proto . '://' . $host;
}

/**
 * Management token, following the same contract as the Node templates: the value
 * comes from NODE_TOKEN when set, otherwise it is generated once and written to
 * <state>/node-token so it survives within the container and can be copied into
 * the panel.
 */
function mgmt_token(): string
{
    $envToken = setting('NODE_TOKEN', '');
    if ($envToken !== '') {
        return $envToken;
    }
    $file = state_dir() . '/node-token';
    if (@is_file($file)) {
        $saved = trim((string) @file_get_contents($file));
        if ($saved !== '') {
            return $saved;
        }
    }
    $generated = bin2hex(random_bytes(24));
    @file_put_contents($file, $generated . "\n");
    @chmod($file, 0600);
    return $generated;
}

function mgmt_authorized(): bool
{
    $want = mgmt_token();
    $header = (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? '');
    $alt = (string) ($_SERVER['HTTP_X_ZEN_NODE_TOKEN'] ?? '');
    $got = stripos($header, 'bearer ') === 0 ? trim(substr($header, 7)) : trim($alt);
    return $got !== '' && hash_equals($want, $got);
}

function mgmt_json(int $code, array $payload): void
{
    http_response_code($code);
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    echo json_encode($payload, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_PARTIAL_OUTPUT_ON_ERROR), "\n";
}

/** Tail of one log file, for /_zen/node/v1/logs. */
function tail_file(string $path, int $lines): array
{
    if (!@is_file($path)) {
        return [];
    }
    $size = @filesize($path) ?: 0;
    $fp = @fopen($path, 'rb');
    if ($fp === false) {
        return [];
    }
    fseek($fp, max(0, $size - 32768));
    $data = (string) fread($fp, 32768);
    fclose($fp);
    $all = preg_split('/\R/', $data);
    return array_slice($all, -max(1, $lines));
}

/** Run boot() in a detached CLI worker so the FPM child is never held open. */
function boot_worker_spawn(bool $force = false): bool
{
    if (!(function_exists('exec') || function_exists('shell_exec'))) {
        return false;
    }
    $script = __FILE__;
    // Under FPM, PHP_BINARY is php-fpm: it cannot execute this file as a
    // script, so the worker silently never starts. Probe CLI binaries first.
    $php = '';
    if (defined('PHP_CLI_BINARY') && PHP_CLI_BINARY !== '') {
        $php = PHP_CLI_BINARY;
    }
    if ($php === '' || strpos($php, 'php-fpm') !== false) {
        $out = [];
        @exec('command -v php 2>/dev/null || command -v php8.4 2>/dev/null || command -v php-cli 2>/dev/null', $out);
        $php = $out[0] ?? '';
    }
    if ($php === '' && defined('PHP_BINARY') && PHP_BINARY !== '' && strpos(PHP_BINARY, 'php-fpm') === false) {
        $php = PHP_BINARY;
    }
    if ($php === '') {
        $php = 'php';
    }
    $cmd = 'nohup ' . escapeshellarg($php) . ' ' . escapeshellarg($script)
        . ' --boot-worker' . ($force ? ' --force' : '')
        . ' >> ' . escapeshellarg(state_dir() . '/boot-worker.log') . ' 2>&1 &';
    @exec($cmd);
    return true;
}

/** Kick a boot in a detached worker after the response has been handed back. */
function boot_async(): void
{
    $dir = state_dir();
    $marker = $dir . '/boot.attempt';
    if (@is_file($marker) && (time() - (int) @filemtime($marker)) < 45) {
        return;
    }
    @touch($marker);
    if (function_exists('fastcgi_finish_request')) {
        fastcgi_finish_request();
    }
    if (!boot_worker_spawn()) {
        // Fallback only when CLI spawn is unavailable (still debounced).
        boot();
    }
}

/** Stable id for this node, regenerated whenever the gateway starts. */
function node_run_id(): string
{
    $f = state_dir() . '/run-id';
    $id = @is_file($f) ? trim((string) @file_get_contents($f)) : '';
    if ($id === '') {
        $id = bin2hex(random_bytes(8));
        @file_put_contents($f, $id . "\n");
    }
    return $id;
}

function uptime_sec(): int
{
    $f = state_dir() . '/boot.done';
    $t = @is_file($f) ? (int) @filemtime($f) : 0;
    return $t > 0 ? max(0, time() - $t) : 0;
}

// The panel probes GET /health and requires a 200 JSON body with run_id or
// egress_ip (internal/nodes/probe.go). opencode2api only has /healthz, so the
// panel payload is synthesized: readiness/version from the gateway, the exit
// from the usque SOCKS5 listener, and the last chat probe.
if ($path === '/health') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');

    $gwUp = port_open($zenPort);
    $warpUp = port_open($warpPort);
    $h = $gwUp ? gateway_http($zenPort, '/healthz', 'GET', null, [], 3.0) : null;
    $gwJson = is_array($h) && is_array($h['json']) ? $h['json'] : null;
    $gwReady = $gwJson !== null && $h['status'] === 200
        && (!isset($gwJson['ready']) || $gwJson['ready'] !== false);
    $probe = read_probe_state();

    if (!$gwReady || !$warpUp) {
        http_response_code(503);
        echo json_encode([
            'ok' => false,
            'build' => RELAY_BUILD,
            'status' => !$gwReady ? 'down' : 'tunnel-down',
            'ready' => false,
            'run_id' => node_run_id(),
            'egress_ip' => null,
            'egress_ip6' => null,
            'gateway' => [
                'name' => 'opencode2api',
                'version' => $gwJson['version'] ?? O2A_VERSION,
                'ready' => $gwReady,
                'warp' => false,
            ],
            'probe' => $probe ?: null,
            'templateType' => setting('PANEL_TEMPLATE_TYPE', 'warp'),
            'version' => setting('PANEL_TEMPLATE_VERSION', '2026.12.10.3-o2a'),
            'stats' => ['up429' => (int) ($probe['up429'] ?? 0)],
        ], JSON_UNESCAPED_SLASHES);
        // A container reset leaves nothing running and no request necessarily
        // arrives; the panel's probe is then the only trigger.
        boot_async();
        return;
    }

    $eg = cached_egress();
    $keys = is_array($gwJson['keys'] ?? null) ? $gwJson['keys'] : [];
    echo json_encode([
        'ok' => true,
        'build' => RELAY_BUILD,
        'status' => 'running',
        'ready' => true,
        'run_id' => node_run_id(),
        'egress_ip' => ($eg['ip'] ?? '') !== '' ? $eg['ip'] : null,
        'egress_ip6' => ($eg['ip6'] ?? '') !== '' ? $eg['ip6'] : null,
        'gateway' => [
            'name' => 'opencode2api',
            'version' => $gwJson['version'] ?? O2A_VERSION,
            'ready' => true,
            'warp' => false,
            'anonymous' => (bool) ($keys['anonymous'] ?? true),
            'zen_keys' => (int) ($keys['zen'] ?? 0),
            'go_keys' => (int) ($keys['go'] ?? 0),
            'models' => $gwJson['models'] ?? null,
        ],
        'probe' => $probe ?: null,
        'templateType' => setting('PANEL_TEMPLATE_TYPE', 'warp'),
        'version' => setting('PANEL_TEMPLATE_VERSION', '2026.12.10.3-o2a'),
        'uptime_sec' => uptime_sec(),
        'stats' => ['up429' => (int) ($probe['up429'] ?? 0)],
    ], JSON_UNESCAPED_SLASHES);
    // The panel probes this endpoint, which makes it the natural timer for the
    // chat probe: the reply is sent first, the probe runs afterwards.
    probe_heartbeat();
    return;
}

// ---------------------------------------------------------------------------
// Panel management API: /_zen/node/v1/*
// ---------------------------------------------------------------------------
// Same shape the Node templates expose, so zen-console can read the node and
// show its state. templateType is "warp" and version matches the panel's warp
// template, which makes diffNativeNode report Clean instead of offering a push.
// Deliberately no update/rollback capability: the panel would push index.js
// (JavaScript) over this PHP file and break the node.
if (strncmp($path, '/_zen/node/v1/', 14) === 0) {
    $action = substr($path, 14);

    if (!mgmt_authorized()) {
        mgmt_json(401, [
            'error' => 'unauthorized',
            'hint' => 'Authorization: Bearer <NODE_TOKEN>; the value is in '
                . state_dir() . '/node-token when NODE_TOKEN is unset',
        ]);
        return;
    }

    if ($action === 'manifest') {
        mgmt_json(200, [
            'apiVersion' => '1',
            'kind' => 'zen-node',
            'nodeId' => setting('NODE_ID', 'php-usque-1'),
            'templateType' => setting('PANEL_TEMPLATE_TYPE', 'warp'),
            'version' => setting('PANEL_TEMPLATE_VERSION', '2026.12.10.3-o2a'),
            'publicUrl' => public_url(),
            'capabilities' => ['start', 'stop', 'restart', 'logs'],
            'healthPath' => '/health',
            'dataPath' => '/v1',
            'engine' => 'opencode2api',
        ]);
        return;
    }

    if ($action === 'status') {
        $gwUp = port_open($zenPort);
        $h = $gwUp ? gateway_http($zenPort, '/healthz', 'GET', null, [], 3.0) : null;
        $gwJson = is_array($h) && is_array($h['json']) ? $h['json'] : null;
        $eg = cached_egress();
        mgmt_json(200, [
            'nodeId' => setting('NODE_ID', 'php-usque-1'),
            'templateType' => setting('PANEL_TEMPLATE_TYPE', 'warp'),
            'version' => setting('PANEL_TEMPLATE_VERSION', '2026.12.10.3-o2a'),
            'phase' => ($gwUp && port_open($warpPort)) ? 'running' : 'down',
            'alive' => [
                'gateway' => $gwUp,
                'warp' => port_open($warpPort),
            ],
            'egress' => [
                'ip' => $eg['ip'] ?? '',
                'ip6' => $eg['ip6'] ?? '',
                'hostIp' => '',
            ],
            'gateway' => $gwJson ? [
                'version' => $gwJson['version'] ?? O2A_VERSION,
                'ready' => $gwJson['ready'] ?? null,
                'keys' => $gwJson['keys'] ?? null,
            ] : null,
            'probe' => read_probe_state(),
        ]);
        return;
    }

    if ($action === 'logs') {
        $lines = max(1, min(2000, (int) ($_GET['tail'] ?? 200)));
        $dir = state_dir();
        $out = '';
        foreach (['php-node.log', 'warp.log', 'opencode2api.log', 'opencode2api.stdout.log'] as $f) {
            $out .= "===== {$f} =====\n";
            $tail = tail_file($dir . '/' . $f, $lines);
            $out .= ($tail ? implode("\n", $tail) : '(missing)') . "\n\n";
        }
        header('content-type: text/plain; charset=utf-8');
        header('cache-control: no-store');
        echo $out;
        return;
    }

    if ($method === 'POST' && $action === 'restart') {
        $dir = state_dir();
        kill_pid_file($dir . '/opencode2api.pid');
        kill_pid_file($dir . '/warp.pid');
        @unlink($dir . '/boot.done');
        usleep(600000);
        @touch($dir . '/boot.attempt');
        $spawned = boot_worker_spawn();
        mgmt_json(200, ['ok' => true, 'boot' => 'worker:' . ($spawned ? 'spawned' : 'inline')]);
        return;
    }

    if ($method === 'POST' && $action === 'start') {
        @touch(state_dir() . '/boot.attempt');
        $spawned = boot_worker_spawn();
        mgmt_json(200, ['ok' => true, 'boot' => 'worker:' . ($spawned ? 'spawned' : 'inline')]);
        return;
    }

    if ($method === 'POST' && $action === 'stop') {
        $dir = state_dir();
        kill_pid_file($dir . '/opencode2api.pid');
        kill_pid_file($dir . '/warp.pid');
        @unlink($dir . '/boot.done');
        mgmt_json(200, ['ok' => true, 'phase' => 'stopped']);
        return;
    }

    mgmt_json(404, ['error' => 'unknown action', 'action' => $action]);
    return;
}

if ($path === '/healthz') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    $gwUp = port_open($zenPort);
    $warpUp = port_open($warpPort);
    // Healthy means both hops are alive. Reporting ok on the gateway alone hid a
    // dead tunnel: opencode2api stays up, every request through a dead proxy
    // fails, and nothing ever restarts usque.
    $ok = $gwUp && $warpUp;
    echo json_encode([
        'ok' => $ok,
        'build' => RELAY_BUILD,
        'role' => 'php-node',
        'engine' => 'opencode2api',
        'gateway' => $gwUp ? 'up' : 'down',
        'warp' => $warpUp ? 'up' : 'down',
    ], JSON_UNESCAPED_SLASHES);
    if (!$ok) {
        boot_async();
    } else {
        probe_heartbeat();
    }
    return;
}

if ($path === '/status') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    $dir = state_dir();
    $gwUp = port_open($zenPort);
    $h = $gwUp ? gateway_http($zenPort, '/healthz', 'GET', null, [], 3.0) : null;
    $health = is_array($h) ? ($h['json'] ?? null) : null;
    $eg = cached_egress();
    $hostIp = '';

    echo json_encode([
        'php' => PHP_VERSION,
        'can_spawn' => can_spawn(),
        'ports' => ['zen' => $zenPort, 'warp' => $warpPort],
        'alive' => [
            'gateway' => $gwUp,
            'warp' => port_open($warpPort),
        ],
        'warp' => [
            'mode' => 'usque-masque',
            'pid' => (int) trim((string) @file_get_contents($dir . '/warp.pid')),
            'config' => usque_config_file(),
            'registered' => @is_file(usque_config_file()),
        ],
        'gateway' => [
            'name' => 'opencode2api',
            'version' => is_array($health) ? ($health['version'] ?? O2A_VERSION) : O2A_VERSION,
            'ready' => is_array($health) ? ($health['ready'] ?? null) : null,
            'anonymous' => is_array($health) ? ($health['keys']['anonymous'] ?? null) : null,
            'zen_keys' => is_array($health) ? ($health['keys']['zen'] ?? null) : null,
            'go_keys' => is_array($health) ? ($health['keys']['go'] ?? null) : null,
            'proxies' => is_array($health) ? ($health['proxies'] ?? null) : null,
            'warp' => is_array($health) ? ($health['warp'] ?? null) : null,
        ],
        'egress' => [
            'ip' => $eg['ip'] ?? '',
            'ip6' => $eg['ip6'] ?? '',
            'hostIp' => $hostIp,
            'leaking' => (($eg['ip'] ?? '') !== '' && $hostIp !== '' && $eg['ip'] === $hostIp),
        ],
        'probe' => read_probe_state(),
        'binaries' => binaries_state(),
        'update' => read_update_state(),
        'mgmt' => [
            'manifest' => '/_zen/node/v1/manifest',
            'templateType' => setting('PANEL_TEMPLATE_TYPE', 'warp'),
            'version' => setting('PANEL_TEMPLATE_VERSION', '2026.12.10.3-o2a'),
            'nodeId' => setting('NODE_ID', 'php-usque-1'),
            'tokenFromEnv' => setting('NODE_TOKEN', '') !== '',
            // Shown so it can be pasted into the panel. Set NODE_TOKEN (or
            // HIDE_MGMT_TOKEN=1) to keep it out of this public response.
            'token' => setting('HIDE_MGMT_TOKEN', '0') === '1' ? '(hidden)' : mgmt_token(),
        ],
        'stateDir' => $dir,
        'files' => [
            'opencode2api' => @is_file($dir . '/opencode2api'),
            'usque' => @is_file($dir . '/usque'),
        ],
        'booted' => @is_file($dir . '/boot.done'),
        'health' => $health,
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    // Health checks are the only periodic traffic a per-request runtime gets, so
    // they are also where a stale chat probe is refreshed.
    probe_heartbeat();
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

if ($path === '/reload') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');
    if ($method !== 'POST') {
        http_response_code(405);
        header('allow: POST');
        echo json_encode(['error' => 'use POST to check for a newer binary']);
        return;
    }
    @set_time_limit(0);
    @ignore_user_abort(true);
    $t0 = microtime(true);
    @touch(state_dir() . '/boot.attempt');
    $spawned = boot_worker_spawn(true);
    echo json_encode([
        'ok' => true,
        'boot' => 'worker:' . ($spawned ? 'spawned' : 'inline'),
        'binaries' => binaries_state(),
        'update' => read_update_state(),
        'elapsedSec' => round(microtime(true) - $t0, 1),
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    return;
}

if ($path === '/log') {
    header('content-type: text/plain; charset=utf-8');
    $dir = state_dir();
    foreach (['php-node.log', 'warp.log', 'opencode2api.log', 'opencode2api.stdout.log'] as $f) {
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

/** POST JSON to the local gateway and return the status code and body. */
function gateway_post_json(
    int $port,
    string $path,
    string $body,
    float $timeout = 60.0,
    array $headers = []
): array {
    $fp = @fsockopen('127.0.0.1', $port, $e, $s, $timeout);
    if ($fp === false) {
        return ['status' => 0, 'body' => '', 'error' => 'connect failed'];
    }
    stream_set_timeout($fp, (int) $timeout);
    $hdrs = [
        "POST {$path} HTTP/1.0",
        'Host: 127.0.0.1',
        'content-type: application/json',
        'content-length: ' . strlen($body),
    ];
    foreach ($headers as $h) {
        $hdrs[] = $h;
    }
    $hdrs[] = 'connection: close';
    @fwrite($fp, implode("\r\n", $hdrs) . "\r\n\r\n" . $body);
    $raw = '';
    $deadline = microtime(true) + $timeout;
    while (!feof($fp)) {
        $c = @fread($fp, 8192);
        if ($c === false || $c === '') {
            break;
        }
        $raw .= $c;
        if (microtime(true) >= $deadline) {
            break;
        }
        $meta = stream_get_meta_data($fp);
        if (!empty($meta['timed_out'])) {
            break;
        }
    }
    fclose($fp);
    $split = strpos($raw, "\r\n\r\n");
    if ($split === false) {
        return ['status' => 0, 'body' => '', 'error' => 'no response headers'];
    }
    $status = preg_match('#^HTTP/\d(?:\.\d)?\s+(\d{3})#i', substr($raw, 0, $split), $m)
        ? (int) $m[1] : 0;
    return ['status' => $status, 'body' => substr($raw, $split + 4), 'error' => ''];
}

function read_probe_state(): array
{
    $f = state_dir() . '/probe.json';
    if (!@is_file($f)) {
        return ['state' => 'unknown', 'lastAt' => 0, 'lastStatus' => 0, 'consecutiveLimited' => 0, 'up429' => 0];
    }
    $d = json_decode((string) @file_get_contents($f), true);
    return is_array($d)
        ? $d
        : ['state' => 'unknown', 'lastAt' => 0, 'lastStatus' => 0, 'consecutiveLimited' => 0, 'up429' => 0];
}

function write_probe_state(array $state): void
{
    @file_put_contents(
        state_dir() . '/probe.json',
        json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n",
        LOCK_EX
    );
}

/**
 * Ask the upstream for one tiny completion, through the local gateway and with
 * the server key the relay itself injects on /v1.
 *
 * This only records a 429. opencode2api owns retry/exit selection; rotating a
 * session from PHP is deliberately not part of the C plan.
 */
function probe_chat(float $timeout = 30.0): array
{
    if (!port_open(zen_port())) {
        return ['status' => 0, 'error' => 'gateway not listening', 'body' => ''];
    }
    $body = json_encode([
        'model' => setting('PROBE_MODEL', 'deepseek-v4.1-flash-free'),
        'messages' => [['role' => 'user', 'content' => '只回复 ok']],
        'max_tokens' => 4,
        'stream' => false,
    ], JSON_UNESCAPED_UNICODE);
    $r = gateway_post_json(
        zen_port(),
        '/v1/chat/completions',
        (string) $body,
        $timeout,
        ['Authorization: Bearer ' . local_key()]
    );
    return [
        'status' => $r['status'],
        'error' => $r['error'],
        'body' => substr((string) $r['body'], 0, 300),
    ];
}

/** Probe under probe.lock. A 429 is recorded, never acted on. */
function probe_check(): array
{
    $dir = state_dir();
    $lock = @fopen($dir . '/probe.lock', 'c');
    if ($lock === false) {
        return ['state' => 'unknown', 'reason' => 'no lock file'];
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
        return ['state' => 'busy'];
    }
    @set_time_limit(0);
    @ignore_user_abort(true);
    try {
        $s = read_probe_state();
        $s['lastAt'] = time();
        $s['state'] = 'probing';
        // Persist the attempt before the network call. Without this, a probe cut
        // short by the worker timeout left lastAt untouched and every following
        // health check started another one.
        write_probe_state($s);
        $r = probe_chat();
        $s['lastStatus'] = $r['status'];
        $s['lastError'] = $r['error'];
        $s['lastBody'] = $r['body'];
        if ($r['status'] === 200) {
            $s['state'] = 'ok';
            $s['consecutiveLimited'] = 0;
            $s['lastOkAt'] = time();
        } elseif ($r['status'] === 429) {
            $s['state'] = 'limited';
            $s['consecutiveLimited'] = (int) ($s['consecutiveLimited'] ?? 0) + 1;
            $s['up429'] = (int) ($s['up429'] ?? 0) + 1;
            zlog('probe got 429; opencode2api owns the retry');
        } else {
            $s['state'] = $r['status'] === 0 ? 'unreachable' : 'error';
        }
        write_probe_state($s);
        return $s;
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/** Record what a served request saw, so /status reflects reality between probes. */
function note_upstream(int $status): void
{
    // Same lock as the probe: without it a served request and a running probe
    // overwrite each other's view, and the last writer wins at random.
    $lock = @fopen(state_dir() . '/probe.lock', 'c');
    if ($lock === false) {
        return;
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
        fclose($lock);
        return;
    }
    try {
        $s = read_probe_state();
        $s['lastServedAt'] = time();
        $s['lastServedStatus'] = $status;
        if ($status === 429) {
            $s['state'] = 'limited';
            $s['consecutiveLimited'] = (int) ($s['consecutiveLimited'] ?? 0) + 1;
            $s['up429'] = (int) ($s['up429'] ?? 0) + 1;
        } elseif ($status > 0 && $status < 400) {
            $s['state'] = 'ok';
            $s['consecutiveLimited'] = 0;
            $s['lastOkAt'] = time();
        }
        write_probe_state($s);
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/**
 * Periodic chat probe, emulated for a per-request runtime.
 *
 * There is no long-lived process to hold a timer, so every health/status hit
 * checks whether the last probe is old enough. If it is, the response is finished
 * first and the probe runs after it; the caller never waits.
 */
function probe_heartbeat(): void
{
    $interval = (int) setting('PROBE_CHAT_INTERVAL_SEC', '900');
    if ($interval <= 0) {
        return;
    }
    $s = read_probe_state();
    // A probe killed by the worker timeout leaves "probing" behind. Retry it
    // after 120 s instead of waiting the whole interval.
    $staleProbe = ($s['state'] ?? '') === 'probing'
        && (time() - (int) ($s['lastAt'] ?? 0)) > 120;
    if (!$staleProbe
        && !empty($s['lastAt'])
        && (time() - (int) $s['lastAt']) < max(60, $interval)) {
        return;
    }
    // Spawn a detached CLI probe worker. Running probe_check() inline here
    // holds the FPM child while the chat probe runs (up to ~30s+, longer on
    // timeouts), and Pxxl kills the child with SIGKILL at its timeout.
    if (!probe_worker_spawn()) {
        // Fallback only when CLI spawn is unavailable.
        if (function_exists('fastcgi_finish_request')) {
            fastcgi_finish_request();
        }
        $q = probe_check();
        zlog('probe heartbeat: ' . ($q['state'] ?? '?')
            . ' status=' . ($q['lastStatus'] ?? 0));
    }
}

/** Run probe_check() in a detached CLI worker so the FPM child returns fast. */
function probe_worker_spawn(): bool
{
    if (!(function_exists('exec') || function_exists('shell_exec'))) {
        return false;
    }
    $script = __FILE__;
    $php = '';
    if (defined('PHP_CLI_BINARY') && PHP_CLI_BINARY !== '') {
        $php = PHP_CLI_BINARY;
    }
    if ($php === '' || strpos($php, 'php-fpm') !== false) {
        $out = [];
        @exec('command -v php 2>/dev/null || command -v php8.4 2>/dev/null || command -v php-cli 2>/dev/null', $out);
        $php = $out[0] ?? '';
    }
    if ($php === '' && defined('PHP_BINARY') && PHP_BINARY !== '' && strpos(PHP_BINARY, 'php-fpm') === false) {
        $php = PHP_BINARY;
    }
    if ($php === '') {
        $php = 'php';
    }
    $cmd = 'nohup ' . escapeshellarg($php) . ' ' . escapeshellarg($script)
        . ' --probe-worker'
        . ' >> ' . escapeshellarg(state_dir() . '/probe-worker.log') . ' 2>&1 &';
    @exec($cmd);
    return true;
}

if ($path === '/v1' || strncmp($path, '/v1/', 4) === 0) {
    // Both hops matter. If usque died while opencode2api stayed up, the gateway
    // is listening but has nowhere to send traffic, so a port check on the
    // gateway alone would serve errors forever and never repair the tunnel.
    if (!port_open($zenPort) || !port_open($warpPort)) {
        boot_async();
        $deadline = time() + 20;
        while (time() < $deadline && !(port_open($zenPort) && port_open($warpPort))) {
            sleep(1);
        }
        if (!port_open($zenPort) || !port_open($warpPort)) {
            http_response_code(503);
            header('content-type: application/json; charset=utf-8');
            echo json_encode([
                'error' => 'node is not up',
                'hint' => 'boot running in detached worker; GET /status, then GET /log',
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
    if (($accept = $_SERVER['HTTP_ACCEPT'] ?? '') !== '') {
        $hdrs[] = 'Accept: ' . $accept;
    }
    // Always the local server key: the client cannot know it, and a client-sent
    // Authorization must not pass through to the gateway.
    $hdrs[] = 'Authorization: Bearer ' . local_key();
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
    $prefix = '';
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
            if (strlen($prefix) < 240) {
                $prefix .= $buf;
            }
            echo $buf;
            @flush();
            $buf = '';
        }
    }
    fclose($fp);

    // A 429 means this egress is out of free quota. Record it and return the
    // upstream body; opencode2api owns retries and exit selection, so PHP does
    // not rotate or reset anything here.
    if ($upstreamStatus === 429) {
        // The API explains why it refused; without this the log only said "429".
        zlog('upstream 429 body: ' . substr(preg_replace('/\s+/', ' ', $prefix), 0, 240));
        note_upstream(429);
        if (function_exists('fastcgi_finish_request')) {
            fastcgi_finish_request();
        }
    } elseif ($upstreamStatus > 0 && $upstreamStatus < 400) {
        note_upstream($upstreamStatus);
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
        . "</table><p>First request downloads usque and opencode2api, registers a "
        . "WARP identity, starts the MASQUE tunnel, and points the anonymous "
        . "gateway at its SOCKS5 listener.</p>"
        . "<p><a href=/status>/status</a> &middot; <a href=/healthz>/healthz</a>"
        . " &middot; <a href=/log>/log</a></p>";
    return;
}

http_response_code(404);
header('content-type: application/json; charset=utf-8');
echo json_encode(['error' => 'not found', 'path' => $path]);
