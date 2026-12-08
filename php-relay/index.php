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
        'zen-direct' => 'afc0385e1faca5814653b73205e67f5aaf246fd2478549c3b8a87d11c5e8ae8b',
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

/**
 * Stop the tunnel and prove the port actually closed.
 *
 * kill_pid_file() only sends SIGTERM and forgets about it. restart_warp_session()
 * then called start_warp(), which returns immediately when the port is still
 * open -- so the "new session" was the old process, the egress never changed,
 * and the rotation loop spun on the same address. This waits for the port to
 * disappear and escalates to SIGKILL before giving up.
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
    $pidFile = $dir . '/zen-direct.pid';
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
    foreach (listener_pids($port, 'zen-direct') as $p) {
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
        if (is_string($text) && $text !== '' && strpos($text, 'zen-direct') !== false) {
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
 * Check the release for newer binaries, at most once per UPDATE_CHECK_SEC.
 *
 * Only the components that actually changed are stopped, so a zen-direct update
 * does not disturb the tunnel, and the next boot() starts the new file.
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
    foreach (['usque', 'zen-direct'] as $name) {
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
    $binPath = $dir . '/zen-direct';
    $donePath = $dir . '/boot.done';
    if (!in_array('zen-direct', $changed, true)
        && @is_file($binPath) && @is_file($donePath)
        && @filemtime($binPath) > @filemtime($donePath)) {
        $changed[] = 'zen-direct';
        zlog('update: zen-direct on disk is newer than the running boot; restarting');
    }

    $state['lastCheck'] = time();
    $state['lastChanged'] = $changed;
    $state['expected'] = array_intersect_key(release_sums(), array_flip(['usque', 'zen-direct']));
    write_update_state($state);

    if (in_array('zen-direct', $changed, true)) {
        // A new file on disk is not an update if the old process keeps serving.
        if (stop_gateway()) {
            @unlink($dir . '/boot.done');
        } else {
            $state['lastError'] = 'zen-direct did not stop; the new file is on disk '
                . 'but the old process is still serving';
            write_update_state($state);
            $changed = array_values(array_diff($changed, ['zen-direct']));
            zlog('update: ' . $state['lastError']);
        }
    }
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
    foreach (['zen-direct', 'usque'] as $name) {
        $p = state_dir() . '/' . $name;
        $out[$name] = [
            'exists' => @is_file($p),
            'size' => @is_file($p) ? (int) @filesize($p) : 0,
            'sha256' => @is_file($p) ? (string) @hash_file('sha256', $p) : '',
            'mtime' => @is_file($p) ? (int) @filemtime($p) : 0,
            'backup' => @is_file($p . '.bak'),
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
    // Trust the listener, not the spawn: a concurrent or failed spawn can leave
    // the pid file pointing at a process that already exited.
    $real = listener_pids($port, 'zen-direct');
    if ($real && (int) $real[0] !== (int) $pid) {
        @file_put_contents($dir . '/zen-direct.pid', $real[0] . "\n");
        zlog("zen-direct pid corrected {$pid} -> {$real[0]}");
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

function boot(bool $forceUpdate = false): array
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
        // Pick up a newer binary before starting anything. Only the components
        // that changed were stopped, so the other one stays up across an update.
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
        if (!$gw['ok'] && restore_backup('zen-direct')) {
            $gw = start_gateway();
        }
        if (!$gw['ok']) {
            return ['ok' => false, 'stage' => 'gateway', 'reason' => $gw['reason'], 'updated' => $changed];
        }

        $verify = verify_tunnel(zen_port());
        if (!$verify['ok']) {
            // A node that leaks the host address must not look healthy, so tear
            // the gateway down and report the failure. If this boot installed a
            // new binary, put the previous one back -- a release that cannot
            // carry traffic must not strand the node until the container resets.
            if (restore_backup('zen-direct')) {
                zlog('verify failed after update; retrying with the previous zen-direct');
                if (start_gateway()['ok']) {
                    $verify = verify_tunnel(zen_port());
                }
            }
            if (!$verify['ok']) {
                kill_pid_file($dir . '/zen-direct.pid');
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

/** Kick a boot after the response has been handed back, with a short debounce. */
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
    boot();
}

// The panel probes GET /health and requires a 200 JSON body with run_id or
// egress_ip (internal/nodes/probe.go). Other templates answer this from the
// gateway, so this proxies zen-direct's own /health verbatim -- its fields are
// exactly the panel's healthPayload.
if ($path === '/health') {
    header('content-type: application/json; charset=utf-8');
    header('cache-control: no-store');

    $gwUp = port_open($zenPort);
    $warpUp = port_open($warpPort);
    $health = $gwUp ? gateway_json($zenPort, '/health', 8.0) : null;

    if (!is_array($health)) {
        http_response_code(503);
        echo json_encode([
            'status' => 'down',
            'gateway' => $gwUp ? 'up' : 'down',
            'warp' => $warpUp ? 'up' : 'down',
            'run_id' => '',
            'egress_ip' => '',
        ], JSON_UNESCAPED_SLASHES);
        // A container reset leaves nothing running and no request necessarily
        // arrives; the panel's probe is then the only trigger, so start it after
        // the reply has been sent.
        boot_async();
        return;
    }

    if (!$warpUp) {
        // The gateway is alive but the tunnel is not, so this node cannot serve.
        // Reporting 200 here would show a healthy node that fails every call.
        http_response_code(503);
        $health['status'] = 'tunnel-down';
        echo json_encode($health, JSON_UNESCAPED_SLASHES);
        boot_async();
        return;
    }

    echo json_encode($health, JSON_UNESCAPED_SLASHES);
    // The panel probes this endpoint, which makes it the natural timer for the
    // quota check: the reply is sent first, the probe runs afterwards.
    quota_heartbeat();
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
            'version' => setting('PANEL_TEMPLATE_VERSION', '2026.12.02.1'),
            'publicUrl' => public_url(),
            'capabilities' => ['start', 'stop', 'restart', 'rotate', 'logs'],
            'healthPath' => '/health',
            'dataPath' => '/v1',
            'engine' => 'usque-masque',
        ]);
        return;
    }

    if ($action === 'status') {
        $health = port_open($zenPort) ? gateway_json($zenPort, '/health', 8.0) : null;
        mgmt_json(200, [
            'nodeId' => setting('NODE_ID', 'php-usque-1'),
            'templateType' => setting('PANEL_TEMPLATE_TYPE', 'warp'),
            'version' => setting('PANEL_TEMPLATE_VERSION', '2026.12.02.1'),
            'phase' => (port_open($zenPort) && port_open($warpPort)) ? 'running' : 'down',
            'alive' => [
                'gateway' => port_open($zenPort),
                'warp' => port_open($warpPort),
            ],
            'egress' => [
                'ip' => is_array($health) ? ($health['egress_ip'] ?? '') : '',
                'hostIp' => direct_ip(),
            ],
            'rotations' => read_rotate_state(),
            'health' => $health,
        ]);
        return;
    }

    if ($action === 'logs') {
        $lines = max(1, min(2000, (int) ($_GET['tail'] ?? 200)));
        $dir = state_dir();
        $out = '';
        foreach (['php-node.log', 'warp.log', 'zen-direct.log'] as $f) {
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
        kill_pid_file($dir . '/zen-direct.pid');
        kill_pid_file($dir . '/warp.pid');
        @unlink($dir . '/boot.done');
        usleep(600000);
        mgmt_json(200, ['ok' => true, 'boot' => boot()]);
        return;
    }

    if ($method === 'POST' && $action === 'start') {
        mgmt_json(200, ['ok' => true, 'boot' => boot()]);
        return;
    }

    if ($method === 'POST' && $action === 'stop') {
        $dir = state_dir();
        kill_pid_file($dir . '/zen-direct.pid');
        kill_pid_file($dir . '/warp.pid');
        @unlink($dir . '/boot.done');
        mgmt_json(200, ['ok' => true, 'phase' => 'stopped']);
        return;
    }

    if ($method === 'POST' && $action === 'rotate') {
        $mode = (string) ($_GET['mode'] ?? 'auto');
        if ($mode === 'session') {
            $r = restart_warp_session();
            mgmt_json(200, ['ok' => $r['ok'], 'stage' => 'session', 'ip' => warp_tunnel_ip()]);
        } elseif ($mode === 'identity') {
            $r = rotate_identity('panel request', true);
            mgmt_json(200, ['ok' => $r['ok'], 'stage' => 'identity', 'ip' => warp_tunnel_ip()]);
        } else {
            mgmt_json(200, handle_429());
        }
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
    // dead tunnel: zen-direct stays up, every request through a dead proxy fails,
    // and nothing ever restarts usque.
    echo json_encode([
        'ok' => $gwUp && $warpUp,
        'role' => 'php-node',
        'gateway' => $gwUp ? 'up' : 'down',
        'warp' => $warpUp ? 'up' : 'down',
    ], JSON_UNESCAPED_SLASHES);
    quota_heartbeat();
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
        'quota' => read_quota_state(),
        'binaries' => binaries_state(),
        'update' => read_update_state(),
        'mgmt' => [
            'manifest' => '/_zen/node/v1/manifest',
            'templateType' => setting('PANEL_TEMPLATE_TYPE', 'warp'),
            'version' => setting('PANEL_TEMPLATE_VERSION', '2026.12.02.1'),
            'nodeId' => setting('NODE_ID', 'php-usque-1'),
            'tokenFromEnv' => setting('NODE_TOKEN', '') !== '',
            // Shown so it can be pasted into the panel. Set NODE_TOKEN (or
            // HIDE_MGMT_TOKEN=1) to keep it out of this public response.
            'token' => setting('HIDE_MGMT_TOKEN', '0') === '1' ? '(hidden)' : mgmt_token(),
        ],
        'stateDir' => $dir,
        'files' => [
            'zen-direct' => @is_file($dir . '/zen-direct'),
            'usque' => @is_file($dir . '/usque'),
        ],
        'booted' => @is_file($dir . '/boot.done'),
        'health' => $health,
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
    // Health checks are the only periodic traffic a per-request runtime gets, so
    // they are also where a stale quota probe is refreshed.
    quota_heartbeat();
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

    $before = warp_tunnel_ip();

    $t0 = microtime(true);
    $mode = (string) ($_GET['mode'] ?? 'identity');
    if ($mode === 'session') {
        $r = restart_warp_session();
        $result = ['ok' => $r['ok'], 'stage' => 'session', 'reason' => $r['reason'] ?? ''];
    } elseif ($mode === 'auto') {
        $result = handle_429();
    } else {
        $r = rotate_identity('manual', true);
        $result = ['ok' => $r['ok'], 'stage' => 'identity', 'reason' => $r['reason'] ?? ''];
    }
    $elapsed = round(microtime(true) - $t0, 1);
    // The new session takes a while to carry traffic; report the address it ends
    // up using rather than the one that happened to answer first.
    $after = wait_egress_change($before, 20.0);

    echo json_encode([
        'ok' => $result['ok'],
        'stage' => $result['stage'] ?? '',
        'reason' => $result['reason'] ?? '',
        'beforeIp' => $before,
        'afterIp' => $after,
        'changed' => ($before !== '' && $after !== '' && $before !== $after),
        'elapsedSec' => $elapsed,
        'rotations' => read_rotate_state(),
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
    $b = boot(true);
    echo json_encode([
        'ok' => $b['ok'],
        'changed' => $b['updated'] ?? [],
        'boot' => $b,
        'binaries' => binaries_state(),
        'update' => read_update_state(),
        'elapsedSec' => round(microtime(true) - $t0, 1),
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
 * Restart the tunnel without touching the WARP identity.
 *
 * usque drops its MASQUE session when idle and reconnects on demand, and a new
 * session is routinely assigned a different Cloudflare egress address. So the
 * cheap answer to a spent egress is to cycle the process, not to register a new
 * account: one local restart, no call to the registration endpoint.
 */
function restart_warp_session(): array
{
    if (!stop_warp()) {
        return ['ok' => false, 'reason' => 'the old usque process would not exit, '
            . 'so a new session cannot be started'];
    }
    usleep(300000);
    // start_warp() sees the existing config and skips registration.
    return start_warp();
}

/**
 * Replace the WARP identity itself.
 *
 * Kept as the second stage: it costs a registration round trip, which is rate
 * limited, so it is only worth doing when a session restart did not produce a
 * different address or the same egress keeps returning 429.
 *
 * Callers that already hold rotate.lock must use rotate_identity_unlocked():
 * flock is per file description, so taking it twice from one request would
 * fail and silently skip the rotation.
 */
function rotate_identity(string $reason, bool $ignoreCooldown = false): array
{
    $lock = @fopen(state_dir() . '/rotate.lock', 'c');
    if ($lock === false) {
        return ['ok' => false, 'reason' => 'no lock file'];
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
        return ['ok' => false, 'reason' => 'another request is already rotating'];
    }
    try {
        return rotate_identity_unlocked($reason, $ignoreCooldown);
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

function rotate_identity_unlocked(string $reason, bool $ignoreCooldown = false): array
{
    $dir = state_dir();
    // Registration plus a cold boot can outlast a default script timeout, and a
    // worker killed halfway leaves the node with no config and no tunnel.
    @set_time_limit(0);
    @ignore_user_abort(true);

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
    // Stop and confirm both ports are gone. Starting a replacement while the old
    // process still holds the port silently reuses it, which is how a rotation
    // can report success while keeping the same egress.
    $before = warp_tunnel_ip(8.0);
    stop_gateway();
    $tunnelStopped = stop_warp();
    @unlink(usque_config_file());
    @unlink($dir . '/boot.done');
    usleep(300000);

    $state['count'] = (int) ($state['count'] ?? 0) + 1;
    $state['identityCount'] = (int) ($state['identityCount'] ?? 0) + 1;
    $state['lastAt'] = $now;
    $state['lastReason'] = $reason;
    $state['lastFromIp'] = $before;
    write_rotate_state($state);

    if (!$tunnelStopped) {
        $state['lastError'] = 'the old tunnel process would not exit';
        write_rotate_state($state);
        return ['ok' => false, 'reason' => $state['lastError']];
    }

    $b = boot();
    // The new identity is only visible once its MASQUE session carries traffic.
    $ip = wait_egress_change($before, 20.0);
    if ($ip !== '') {
        $state['lastIp'] = $ip;
        $state['ipChanged'] = ($before !== '' && $ip !== $before);
        write_rotate_state($state);
    }
    zlog('identity rotation ' . ($b['ok'] ? 'complete: ' . $ip : 'failed: ' . ($b['reason'] ?? '')));
    return $b;
}

/** The address the tunnel itself currently exits as, read from the SOCKS side. */
function warp_tunnel_ip(float $timeout = 10.0): string
{
    if (!port_open(warp_port())) {
        return '';
    }
    $p = socks_probe(warp_port(), $timeout);
    if (!empty($p['ok']) && !empty($p['ip'])) {
        return (string) $p['ip'];
    }
    return '';
}

/**
 * Wait for the tunnel egress to become something other than $before.
 *
 * A restarted usque opens its SOCKS port immediately but the new MASQUE session
 * takes a while to carry traffic, and the egress address only changes once that
 * session is the one being used. Probing straight after the restart therefore
 * reads the old address and wrongly concludes the rotation did nothing -- which
 * is exactly what made the 429 path escalate on every pass.
 */
function wait_egress_change(string $before, float $budgetSec = 20.0): string
{
    $deadline = microtime(true) + $budgetSec;
    $last = '';
    while (microtime(true) < $deadline) {
        $ip = warp_tunnel_ip(8.0);
        if ($ip !== '') {
            $last = $ip;
            if ($before === '' || $ip !== $before) {
                return $ip;
            }
        }
        usleep(1500000);
    }
    return $last;
}

/**
 * Recover from a 429.
 *
 * Stage one cycles the MASQUE session, which usually gets a new egress address
 * for free. Stage two, only when the first did not change the address or when
 * the previous 429 already triggered a session cycle, replaces the identity.
 */
function handle_429(): array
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
        @set_time_limit(0);
        @ignore_user_abort(true);
        $state = read_rotate_state();
        $streak = (int) ($state['consecutive429'] ?? 0) + 1;
        $state['consecutive429'] = $streak;
        $state['lastReason'] = '429';
        // lastAt is owned by the rotation itself. Setting it here made the very
        // next rotate_identity_unlocked() trip its own cooldown, because the
        // elapsed time was zero -- the identity stage never ran.
        write_rotate_state($state);

        $before = warp_tunnel_ip();
        $state['lastFromIp'] = $before;

        if ($streak >= 2) {
            // The previous 429 already cycled the session and it did not help.
            $state['stage'] = 'identity';
            write_rotate_state($state);
            $r = rotate_identity_unlocked('429 again after a session cycle', true);
            $ip = wait_egress_change($before, 20.0);
            if ($ip !== '') {
                $state['lastIp'] = $ip;
                $state['ipChanged'] = ($before !== '' && $ip !== $before);
            }
            write_rotate_state($state);
            return ['ok' => $r['ok'], 'stage' => 'identity', 'ip' => $ip, 'reason' => $r['reason'] ?? ''];
        }

        $state['stage'] = 'session';
        write_rotate_state($state);
        $r = restart_warp_session();
        // Give the new MASQUE session time to actually take over before judging.
        $after = wait_egress_change($before, 20.0);
        if ($r['ok'] && $after !== '' && $after !== $before) {
            $state['sessionCount'] = (int) ($state['sessionCount'] ?? 0) + 1;
            $state['lastIp'] = $after;
            $state['ipChanged'] = true;
            write_rotate_state($state);
            zlog('session cycle produced a new egress: ' . $before . ' -> ' . $after);
            return ['ok' => true, 'stage' => 'session', 'ip' => $after];
        }

        // Same address, or the tunnel did not come back: escalate now rather
        // than spending another 429 to learn the same thing.
        zlog('session cycle gave ' . ($after === '' ? 'no tunnel' : 'the same address')
            . '; escalating to a new identity');
        $r = rotate_identity_unlocked('session cycle produced no new address', true);
        $ip = wait_egress_change($before, 20.0);
        if ($ip !== '') {
            $state['lastIp'] = $ip;
            $state['ipChanged'] = ($before !== '' && $ip !== $before);
        }
        write_rotate_state($state);
        return ['ok' => $r['ok'], 'stage' => 'identity', 'ip' => $ip, 'reason' => $r['reason'] ?? ''];
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/** POST JSON to the local gateway and return the status code and body. */
function gateway_post_json(int $port, string $path, string $body, float $timeout = 60.0): array
{
    $fp = @fsockopen('127.0.0.1', $port, $e, $s, $timeout);
    if ($fp === false) {
        return ['status' => 0, 'body' => '', 'error' => 'connect failed'];
    }
    stream_set_timeout($fp, (int) $timeout);
    $head = "POST {$path} HTTP/1.0\r\nHost: 127.0.0.1\r\n"
        . "content-type: application/json\r\n"
        . 'content-length: ' . strlen($body) . "\r\n"
        . "connection: close\r\n\r\n";
    @fwrite($fp, $head . $body);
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
        return ['status' => 0, 'body' => '', 'error' => 'no response headers'];
    }
    $status = preg_match('#^HTTP/\d(?:\.\d)?\s+(\d{3})#i', substr($raw, 0, $split), $m)
        ? (int) $m[1] : 0;
    return ['status' => $status, 'body' => substr($raw, $split + 4), 'error' => ''];
}

function read_quota_state(): array
{
    $f = state_dir() . '/quota.json';
    if (!@is_file($f)) {
        return ['state' => 'unknown', 'lastAt' => 0, 'lastStatus' => 0, 'consecutiveLimited' => 0];
    }
    $d = json_decode((string) @file_get_contents($f), true);
    return is_array($d) ? $d : ['state' => 'unknown', 'lastAt' => 0, 'lastStatus' => 0, 'consecutiveLimited' => 0];
}

function write_quota_state(array $state): void
{
    @file_put_contents(
        state_dir() . '/quota.json',
        json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n",
        LOCK_EX
    );
}

/**
 * Ask the upstream whether this egress still has free quota.
 *
 * The tunnel check only proves traffic leaves through WARP; it says nothing
 * about the free tier, which answers 429 before any turn. One tiny completion is
 * the only honest probe. max_tokens is small and the body is short.
 */
function probe_quota(float $timeout = 60.0): array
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
    $r = gateway_post_json(zen_port(), '/v1/chat/completions', (string) $body, $timeout);
    return [
        'status' => $r['status'],
        'error' => $r['error'],
        'body' => substr((string) $r['body'], 0, 300),
    ];
}

/**
 * Probe, and rotate on 429.
 *
 * handle_429() restarts the MASQUE session first and replaces the identity only
 * when that did not help, which is the same order the Node templates use. It
 * cannot run inside boot(): boot() holds boot.lock and handle_429() re-enters it
 * through rotate_identity(), so the heartbeat calls this outside any boot.
 */
function quota_check(bool $rotateOn429 = true, int $tries = 2): array
{
    $dir = state_dir();
    $lock = @fopen($dir . '/quota.lock', 'c');
    if ($lock === false) {
        return ['state' => 'unknown', 'reason' => 'no lock file'];
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
        return ['state' => 'busy'];
    }
    @set_time_limit(0);
    @ignore_user_abort(true);
    try {
        $s = read_quota_state();
        $s['lastAt'] = time();
        $s['state'] = 'probing';
        // Persist the attempt before the network call. Without this, a probe cut
        // short by the worker timeout left lastAt untouched and every following
        // health check started another one.
        write_quota_state($s);
        for ($i = 0; $i < max(1, $tries); $i++) {
            $r = probe_quota();
            $s['lastStatus'] = $r['status'];
            $s['lastError'] = $r['error'];
            $s['lastBody'] = $r['body'];
            if ($r['status'] === 200) {
                $s['state'] = 'ok';
                $s['consecutiveLimited'] = 0;
                $s['lastOkAt'] = time();
                write_quota_state($s);
                return $s;
            }
            if ($r['status'] !== 429) {
                $s['state'] = $r['status'] === 0 ? 'unreachable' : 'error';
                write_quota_state($s);
                return $s;
            }

            $s['state'] = 'limited';
            $s['consecutiveLimited'] = (int) ($s['consecutiveLimited'] ?? 0) + 1;
            write_quota_state($s);
            if (!$rotateOn429 || $i + 1 >= $tries) {
                break;
            }
            $rot = handle_429();
            $s['lastRotate'] = [
                'stage' => $rot['stage'] ?? '',
                'ip' => $rot['ip'] ?? '',
                'ok' => !empty($rot['ok']),
                'at' => time(),
            ];
            zlog('quota probe got 429; rotated ' . ($rot['stage'] ?? '?')
                . ' -> ' . ($rot['ip'] ?? '?'));
            write_quota_state($s);
        }
        write_quota_state($s);
        return $s;
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/** Record what a served request saw, so /status reflects reality between probes. */
function note_quota(int $status): void
{
    // Same lock as the probe: without it a served request and a running probe
    // overwrite each other's view, and the last writer wins at random.
    $lock = @fopen(state_dir() . '/quota.lock', 'c');
    if ($lock === false) {
        return;
    }
    if (!flock($lock, LOCK_EX | LOCK_NB)) {
        // A probe is in flight and will write a fresher result than this request.
        fclose($lock);
        return;
    }
    try {
        $s = read_quota_state();
        $s['lastAt'] = time();
        $s['lastStatus'] = $status;
        if ($status === 429) {
            $s['state'] = 'limited';
            $s['consecutiveLimited'] = (int) ($s['consecutiveLimited'] ?? 0) + 1;
        } elseif ($status > 0 && $status < 400) {
            $s['state'] = 'ok';
            $s['consecutiveLimited'] = 0;
            $s['lastOkAt'] = time();
        }
        write_quota_state($s);
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/**
 * Periodic probe, emulated for a per-request runtime.
 *
 * There is no long-lived process to hold a timer, so every health/status hit
 * checks whether the last probe is old enough. If it is, the response is finished
 * first and the probe (and any rotation) runs after it; the caller never waits.
 */
function quota_heartbeat(): void
{
    $interval = (int) setting('QUOTA_PROBE_SEC', '300');
    if ($interval <= 0) {
        return;
    }
    $s = read_quota_state();
    // A probe killed by the worker timeout leaves "probing" behind. Retry it
    // after 120 s instead of waiting the whole interval, or the state would look
    // stuck forever on a node that gets no other traffic.
    $staleProbe = ($s['state'] ?? '') === 'probing'
        && (time() - (int) ($s['lastAt'] ?? 0)) > 120;
    if (!$staleProbe
        && !empty($s['lastAt'])
        && (time() - (int) $s['lastAt']) < max(60, $interval)) {
        return;
    }
    // Do not take quota.lock here: quota_check() owns it. Holding it across the
    // call made the inner flock fail, so every heartbeat reported "busy" and the
    // probe never ran.
    @set_time_limit(0);
    @ignore_user_abort(true);
    if (function_exists('fastcgi_finish_request')) {
        fastcgi_finish_request();
    }
    $q = quota_check(true, 2);
    zlog('quota heartbeat: ' . ($q['state'] ?? '?')
        . ' status=' . ($q['lastStatus'] ?? 0));
}


function note_success(): void
{
    $state = read_rotate_state();
    if ((int) ($state['consecutive429'] ?? 0) !== 0) {
        $state['consecutive429'] = 0;
        write_rotate_state($state);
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

    // 429 means this WARP egress is out of quota. Hand the response back first,
    // then recover: cycle the session (cheap, usually a new address) and only
    // replace the identity if that did not help. fastcgi_finish_request() ends
    // the client's wait without ending the script.
    if ($upstreamStatus === 429) {
        // The API explains why it refused; without this the log only said "429".
        zlog('upstream 429 body: ' . substr(preg_replace('/\s+/', ' ', $prefix), 0, 240));
        note_quota(429);
        if (function_exists('fastcgi_finish_request')) {
            fastcgi_finish_request();
        }
        handle_429();
    } elseif ($upstreamStatus > 0 && $upstreamStatus < 400) {
        note_success();
        note_quota($upstreamStatus);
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
