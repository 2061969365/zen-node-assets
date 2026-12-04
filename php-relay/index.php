<?php
/**
 * zen-node front door for PHP-only hosting.
 *
 * Some hosts only accept index.html or index.php: they run a PHP worker per
 * request and never keep a long-lived process, so the Node templates (which
 * spawn wireproxy / sing-box and hold the egress open) cannot run there.
 *
 * What CAN run there is a request-forwarding front door. This file does that:
 * it answers the health check itself and relays /v1/* to an upstream node that
 * does hold the egress. Nothing secret lives here; make it as public as you like.
 *
 * Routes:
 *   /                     plain status page
 *   /healthz              {"ok":true} -- answered locally, never waits upstream
 *   /v1/*  (any method)   streamed relay to UPSTREAM
 *   everything else       404
 *
 * Configure by editing the constants below, or by setting the same names as
 * real environment variables where the host supports them.
 */

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Upstream base URL, without a trailing slash. This is the node that actually
 * holds the tunnel (a warp / vpngate / wireproxy template, or another host).
 * Must be http(s).
 */
function zen_upstream(): string
{
    $env = getenv('UPSTREAM');
    if (is_string($env) && $env !== '') {
        return rtrim($env, '/');
    }
    // Edit this line if the host gives you no way to set env vars.
    return 'https://webn-641074d2.aclclouds.online';
}

/**
 * Shared secret sent upstream as a Bearer token. Leave empty when the upstream
 * needs none. Only needed if your upstream enforces NODE_TOKEN on /v1.
 */
function zen_upstream_token(): string
{
    $env = getenv('UPSTREAM_TOKEN');
    return is_string($env) ? trim($env) : '';
}

/** Seconds of silence tolerated before giving up on the upstream. */
function zen_timeout(): int
{
    $env = getenv('UPSTREAM_TIMEOUT');
    $n = is_string($env) ? (int) $env : 0;
    return $n > 0 ? $n : 300;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function zen_json(int $code, array $payload): void
{
    if (!headers_sent()) {
        http_response_code($code);
        header('content-type: application/json; charset=utf-8');
        header('cache-control: no-store');
    }
    echo json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
}

/** Request path without the query string. */
function zen_path(): string
{
    $uri = $_SERVER['REQUEST_URI'] ?? '/';
    $q = strpos($uri, '?');
    return $q === false ? $uri : substr($uri, 0, $q);
}

/** Headers to forward upstream: the client's, minus hop-by-hop ones. */
function zen_forward_headers(): array
{
    $skip = [
        'host', 'connection', 'content-length', 'transfer-encoding',
        'accept-encoding', // let curl negotiate and hand back a decoded body
        'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
    ];
    $out = [];
    foreach ($_SERVER as $key => $value) {
        if (strncmp($key, 'HTTP_', 5) === 0) {
            $name = strtolower(str_replace('_', '-', substr($key, 5)));
        } elseif ($key === 'CONTENT_TYPE') {
            $name = 'content-type';
        } else {
            continue;
        }
        if (!in_array($name, $skip, true)) {
            $out[] = $name . ': ' . $value;
        }
    }
    $token = zen_upstream_token();
    if ($token !== '') {
        $out[] = 'authorization: Bearer ' . $token;
    }
    return $out;
}

/** Request body bytes, for POST/PUT/PATCH. */
function zen_body(): string
{
    $raw = file_get_contents('php://input');
    return is_string($raw) ? $raw : '';
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

$path = zen_path();
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

// The health check is answered here on purpose: the whole point of a front door
// is to stay up even when the upstream is rotating its tunnel.
if ($path === '/healthz') {
    zen_json(200, ['ok' => true, 'role' => 'php-relay']);
    return;
}

if ($path === '/' || $path === '/index.php') {
    if (!headers_sent()) {
        header('content-type: text/html; charset=utf-8');
    }
    $upstream = htmlspecialchars(zen_upstream(), ENT_QUOTES, 'UTF-8');
    echo "<!doctype html><meta charset=utf-8><title>zen-node relay</title>"
        . "<style>body{font:14px/1.6 system-ui,sans-serif;margin:2rem;max-width:44rem}"
        . "code{background:#f2f2f2;padding:.1rem .3rem;border-radius:3px}</style>"
        . "<h1>zen-node relay</h1>"
        . "<p>This host forwards <code>/v1/*</code> to the node that holds the tunnel.</p>"
        . "<p>Upstream: <code>{$upstream}</code></p>"
        . "<p>Health: <code>/healthz</code></p>";
    return;
}

if ($path === '/v1' || strncmp($path, '/v1/', 4) === 0) {
    $upstream = zen_upstream();
    if (!preg_match('#^https?://#i', $upstream)) {
        zen_json(500, ['error' => 'UPSTREAM must start with http:// or https://']);
        return;
    }

    $url = $upstream . $path;
    $qs = $_SERVER['QUERY_STRING'] ?? '';
    if ($qs !== '') {
        $url .= '?' . $qs;
    }

    // Streaming matters: chat completions with "stream": true arrive as SSE, and
    // buffering the whole body would break the client's incremental rendering.
    // Output buffering off + a write callback gives byte-by-byte pass-through.
    while (ob_get_level() > 0) {
        @ob_end_flush();
    }
    @ob_implicit_flush(true);
    @set_time_limit(0);

    $status_sent = false;
    $ch = curl_init($url);
    if ($ch === false) {
        zen_json(500, ['error' => 'curl unavailable on this host']);
        return;
    }

    $body = zen_body();
    $opts = [
        CURLOPT_CUSTOMREQUEST  => $method,
        CURLOPT_HTTPHEADER     => zen_forward_headers(),
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_CONNECTTIMEOUT => 20,
        CURLOPT_TIMEOUT        => zen_timeout(),
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_SSL_VERIFYHOST => 2,
        CURLOPT_ENCODING       => '',
        CURLOPT_HEADERFUNCTION => function ($ch, $line) use (&$status_sent) {
            $trimmed = trim($line);
            if ($trimmed === '') {
                return strlen($line);
            }
            if (preg_match('#^HTTP/\d(?:\.\d)?\s+(\d{3})#i', $trimmed, $m)) {
                if (!headers_sent()) {
                    http_response_code((int) $m[1]);
                    $status_sent = true;
                }
                return strlen($line);
            }
            // Forward the upstream's own headers, minus framing ones that would
            // conflict with what PHP is about to emit.
            if (stripos($trimmed, 'transfer-encoding:') === 0
                || stripos($trimmed, 'connection:') === 0
                || stripos($trimmed, 'content-length:') === 0
                || stripos($trimmed, 'content-encoding:') === 0) {
                return strlen($line);
            }
            if (!headers_sent()) {
                header($trimmed);
            }
            return strlen($line);
        },
        CURLOPT_WRITEFUNCTION  => function ($ch, $chunk) {
            echo $chunk;
            @flush();
            return strlen($chunk);
        },
    ];
    if ($body !== '' && in_array($method, ['POST', 'PUT', 'PATCH'], true)) {
        $opts[CURLOPT_POSTFIELDS] = $body;
    }
    curl_setopt_array($ch, $opts);

    $ok = curl_exec($ch);
    if ($ok === false) {
        $err = curl_error($ch);
        curl_close($ch);
        if (!$status_sent && !headers_sent()) {
            zen_json(502, ['error' => 'upstream unreachable', 'detail' => $err]);
        } else {
            echo "\n[relay error: " . $err . "]";
        }
        return;
    }
    curl_close($ch);
    return;
}

zen_json(404, ['error' => 'not found', 'path' => $path]);
