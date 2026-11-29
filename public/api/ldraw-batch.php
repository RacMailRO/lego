<?php
/**
 * Port PHP al endpoint-ului de dev `/__api/ldraw-batch` din vite.config.ts (collectLDrawBatch).
 *
 * În producție (cPanel / Apache) nu există serverul Vite, așa că .htaccess rescrie
 *   POST /__api/ldraw-batch  →  /api/ldraw-batch.php
 * Primește {"ids": ["3001.dat", ...]} și întoarce recursiv toate fișierele .dat referite:
 *   {"files": {"3001.dat": "...", "s/3001s01.dat": "..."}, "missing": ["xyz.dat"]}
 * Fără acest endpoint aplicația funcționează, dar face sute de request-uri /ldraw/* individuale.
 *
 * Structura așteptată pe server (lângă index.html):
 *   public_html/ldraw/{LDConfig.ldr, parts/, parts/s/, p/, p/48/, models/}
 *   public_html/api/ldraw-batch.php
 */
declare(strict_types=1);

const MAX_IDS = 5000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    http_response_code(405);
    header('Allow: POST');
    echo '{"error":"Method not allowed"}';
    exit;
}

@ini_set('memory_limit', '512M');
@set_time_limit(60);

$root = realpath(__DIR__ . '/../ldraw');
if ($root === false || !is_dir($root)) {
    http_response_code(500);
    echo '{"error":"Biblioteca LDraw lipseste (ldraw/ langa index.html)"}';
    exit;
}

$body = file_get_contents('php://input', false, null, 0, MAX_BODY_BYTES);
$parsed = json_decode($body === false ? '' : $body, true);
if (!is_array($parsed)) {
    http_response_code(400);
    echo '{"error":"JSON invalid"}';
    exit;
}
$ids = (isset($parsed['ids']) && is_array($parsed['ids']))
    ? array_slice(array_values(array_filter($parsed['ids'], 'is_string')), 0, MAX_IDS)
    : [];

/** Identic cu normalizeLDrawKey() din vite.config.ts */
function ldraw_normalize_key(string $raw): string
{
    $cleaned = strtolower(str_replace('\\', '/', trim($raw)));
    $rel = (string) preg_replace('#^(?:(?:parts|p|models)/)+#', '', $cleaned);
    if ($rel === '' || strpos($rel, '..') !== false) return '';
    $ext = substr($rel, -4);
    if ($ext === '.dat' || $ext === '.ldr') return $rel;
    return $rel . '.dat';
}

/** Aceeași ordine de căutare ca readLDrawDatCached() din vite.config.ts */
function ldraw_candidates(string $root, string $key): array
{
    if ($key === 'ldconfig.ldr') return [$root . '/LDConfig.ldr'];
    if (strncmp($key, 's/', 2) === 0) return [$root . '/parts/' . $key];
    if (strncmp($key, '48/', 3) === 0 || strncmp($key, '8/', 2) === 0) {
        return [$root . '/p/' . $key, $root . '/p/' . preg_replace('#^(48|8)/#', '', $key)];
    }
    // parts/, parts/s/ și p/ nu au nume comune în biblioteca LDraw, deci ordinea e echivalentă
    // cu ramura pFiles.json din dev (p/ înainte de p/48/ e păstrată).
    return [
        $root . '/parts/' . $key,
        $root . '/parts/s/' . $key,
        $root . '/p/' . $key,
        $root . '/p/48/' . $key,
    ];
}

function ldraw_read(string $root, string $key): ?string
{
    foreach (ldraw_candidates($root, $key) as $candidate) {
        $resolved = realpath($candidate);
        if ($resolved === false || strncmp($resolved, $root . DIRECTORY_SEPARATOR, strlen($root) + 1) !== 0) continue;
        if (!is_file($resolved)) continue;
        $text = file_get_contents($resolved);
        if ($text !== false) return $text;
    }
    return null;
}

$files = [];
$missing = [];
$visited = [];
$queue = [];
foreach ($ids as $raw) {
    $k = ldraw_normalize_key($raw);
    if ($k !== '' && !isset($visited[$k])) {
        $visited[$k] = true;
        $queue[] = $k;
    }
}

for ($head = 0; $head < count($queue); $head++) {
    $key = $queue[$head];
    $content = ldraw_read($root, $key);
    if ($content === null) {
        $missing[] = $key;
        continue;
    }
    $files[$key] = $content;
    if (substr($key, -4) === '.ldr') continue;

    foreach (preg_split('/\r?\n/', $content) as $line) {
        $trimmed = ltrim($line);
        if (strncmp($trimmed, '1 ', 2) !== 0) continue;
        $tokens = preg_split('/\s+/', $trimmed);
        if (count($tokens) < 15) continue;
        $sub = ldraw_normalize_key(implode(' ', array_slice($tokens, 14)));
        if ($sub !== '' && !isset($visited[$sub])) {
            $visited[$sub] = true;
            $queue[] = $sub;
        }
    }
}

$json = json_encode(
    ['files' => (object) $files, 'missing' => $missing],
    JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE
);
if ($json === false) {
    http_response_code(500);
    echo '{"error":"Encodare JSON esuata"}';
    exit;
}
if (!ini_get('zlib.output_compression') && extension_loaded('zlib')) {
    ob_start('ob_gzhandler');
}
echo $json;
