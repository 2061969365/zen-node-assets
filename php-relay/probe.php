<?php
/**
 * Capability probe for PHP-only hosts.
 *
 * The question this answers: can this host run a real egress node from PHP, or
 * is it limited to request forwarding?
 *
 * An egress node needs three things that PHP does not provide by default:
 *   1. a long-lived process (wireproxy / sing-box must keep running),
 *   2. the ability to spawn that process,
 *   3. UDP outbound (WARP is WireGuard over UDP 2408).
 *
 * This file checks all three and reports plainly. Delete it once you have the
 * answer -- it reveals a little about the host.
 */

header('content-type: application/json; charset=utf-8');
header('cache-control: no-store');

$out = [
  'php_version' => PHP_VERSION,
  'sapi' => PHP_SAPI,
  'capabilities' => [],
  'verdict' => '',
];

// --- 1. can we spawn a process? -------------------------------------------
$disabled = array_map('trim', explode(',', (string) ini_get('disable_functions')));
$need = ['exec', 'shell_exec', 'proc_open', 'popen', 'passthru', 'system'];
$spawn = [];
foreach ($need as $fn) {
  $spawn[$fn] = function_exists($fn) && !in_array($fn, $disabled, true);
}
$canSpawn = (bool) array_filter($spawn);

$out['capabilities']['spawn'] = $spawn;
$out['capabilities']['can_spawn'] = $canSpawn;

// --- 2. what binaries exist? ----------------------------------------------
$bins = [];
if ($canSpawn && function_exists('exec')) {
  foreach (['curl', 'wget', 'python3', 'python', 'node', 'wireproxy', 'sing-box'] as $b) {
    $which = @exec('command -v ' . escapeshellarg($b) . ' 2>/dev/null', $o, $rc);
    $bins[$b] = ($rc === 0 && $which !== '') ? $which : null;
  }
}
$out['capabilities']['binaries'] = $bins;

// --- 3. can a background process survive the request? ---------------------
$out['capabilities']['can_daemonize'] = false;
$out['capabilities']['daemon_note'] = 'not attempted';

// --- 4. UDP outbound ------------------------------------------------------
// A send() that returns true only proves the syscall worked; a firewall drops
// silently. Record what we can see and say so.
$udp = ['socket_created' => false, 'send_ok' => false, 'error' => '', 'note' => ''];
$sock = @stream_socket_client('udp://162.159.192.1:2408', $errno, $errstr, 2);
if ($sock !== false) {
  $udp['socket_created'] = true;
  $payload = str_repeat("\0", 147) . "\1"; // handshake-initiation shaped
  $written = @fwrite($sock, $payload);
  $udp['send_ok'] = ($written === strlen($payload));
  if (!$udp['send_ok']) {
    $udp['error'] = 'fwrite failed';
  }
  @fclose($sock);
  $udp['note'] = 'send() success does not prove the platform routes UDP; '
    . 'only a real WireGuard handshake does.';
} else {
  $udp['error'] = $errstr ?: ('errno ' . $errno);
}
$out['capabilities']['udp'] = $udp;

// --- 5. long-running script? ---------------------------------------------
// If the host kills a request after N seconds, a node cannot start here.
$start = microtime(true);
$sleep = 0;
if (function_exists('sleep')) {
  sleep(3); // cheap proof that execution continues across seconds
  $sleep = microtime(true) - $start;
}
$out['capabilities']['sleep_seconds_ok'] = $sleep >= 2.5;
$out['limits'] = [
  'max_execution_time' => ini_get('max_execution_time'),
  'memory_limit' => ini_get('memory_limit'),
  'upload_max_filesize' => ini_get('upload_max_filesize'),
];

// --- verdict --------------------------------------------------------------
if (!$canSpawn) {
  $out['verdict'] = 'relay-only: no process spawning, so no tunnel can run here';
} elseif (!($bins['wireproxy'] ?? null) && !($bins['sing-box'] ?? null)) {
  $out['verdict'] = 'relay-only: can spawn, but no tunnel binary is installed '
    . 'and PHP cannot download-and-run one without a persistent filesystem';
} elseif (!$udp['socket_created']) {
  $out['verdict'] = 'no UDP socket: WARP cannot traverse this host';
} else {
  $out['verdict'] = 'promising: spawning and UDP both work; a tunnel is worth attempting';
}

echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
