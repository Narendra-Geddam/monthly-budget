<?php
declare(strict_types=1);
/**
 * Monthly Budget API core: config, PDO, JSON helpers, errors, row casting, sessions.
 * Database credentials come from api/config.php, which exists only on the server (never in git).
 */
const MB_SESSION_DAYS = 30;

function cfg(string $key, $default = null) {
    static $c = null;
    if ($c === null) {
        $p = __DIR__ . '/../config.php';
        $c = is_file($p) ? (require $p) : [];
    }
    return $c[$key] ?? $default;
}

function db(): PDO {
    static $pdo = null;
    if ($pdo === null) {
        $dsn = 'mysql:host=' . cfg('DB_HOST') . ';port=' . (int) cfg('DB_PORT', 3306) . ';dbname=' . cfg('DB_NAME') . ';charset=utf8mb4';
        $pdo = new PDO($dsn, (string) cfg('DB_USER'), (string) cfg('DB_PASS'), [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
            PDO::ATTR_STRINGIFY_FETCHES => false,
        ]);
        $pdo->exec("SET time_zone = '+00:00'");
        $pdo->exec("SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'");
    }
    return $pdo;
}
function q(string $sql, array $p = []): PDOStatement {
    $st = db()->prepare($sql);
    $st->execute($p);
    return $st;
}
function row(string $sql, array $p = []): ?array { $r = q($sql, $p)->fetch(); return $r === false ? null : $r; }
function rows(string $sql, array $p = []): array { return q($sql, $p)->fetchAll(); }
function val(string $sql, array $p = []) { $r = q($sql, $p)->fetch(PDO::FETCH_NUM); return $r === false ? null : $r[0]; }
function tx(callable $fn) {
    $pdo = db();
    if ($pdo->inTransaction()) return $fn();
    $pdo->beginTransaction();
    try { $r = $fn(); $pdo->commit(); return $r; }
    catch (Throwable $e) { if ($pdo->inTransaction()) $pdo->rollBack(); throw $e; }
}
function uuid4(): string {
    $b = random_bytes(16);
    $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
    $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);
    $h = bin2hex($b);
    return substr($h, 0, 8) . '-' . substr($h, 8, 4) . '-' . substr($h, 12, 4) . '-' . substr($h, 16, 4) . '-' . substr($h, 20);
}
function is_uuid($v): bool { return is_string($v) && (bool) preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $v); }
function now_sql(): string { return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d H:i:s.v'); }

class ApiErr extends Exception {
    public string $state; public int $http;
    public function __construct(string $msg, string $state = '22023', int $http = 400) { parent::__construct($msg); $this->state = $state; $this->http = $http; }
}
function fail(string $msg, string $state = '22023'): void {
    $http = ['28000' => 401, '42501' => 403, 'P0002' => 404, '23505' => 409][$state] ?? 400;
    throw new ApiErr($msg, $state, $http);
}

function out($data, int $http = 200): void {
    http_response_code($http);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION | JSON_INVALID_UTF8_SUBSTITUTE);
}
function jbody(): array {
    static $b = null;
    if ($b === null) {
        $raw = file_get_contents('php://input') ?: '';
        $d = $raw === '' ? [] : json_decode($raw, true);
        $b = is_array($d) ? $d : [];
    }
    return $b;
}

// ---------- row casting (MySQL -> PostgREST-like JSON) ----------
function schema_map(): array { static $m = null; if ($m === null) $m = require __DIR__ . '/schema_map.php'; return $m; }
function cast_val(string $type, $v) {
    if ($v === null) return null;
    switch ($type) {
        case 'bool': return (bool) $v;
        case 'int': return (int) $v;
        case 'num': return (float) $v;
        case 'json': $d = json_decode((string) $v, true); return $d;
        case 'ts': return str_replace(' ', 'T', (string) $v) . '+00:00';
        default: return $v;
    }
}
function cast_row(string $table, ?array $r): ?array {
    if ($r === null) return null;
    $m = schema_map()[$table] ?? [];
    foreach ($r as $k => $v) { if (isset($m[$k])) { if ($m[$k] === 'blob') { unset($r[$k]); continue; } $r[$k] = cast_val($m[$k], $v); } }
    return $r;
}
function cast_rows(string $table, array $rs): array { return array_map(fn($r) => cast_row($table, $r), $rs); }
function json_col($v): ?string { return $v === null ? null : json_encode($v, JSON_UNESCAPED_UNICODE); }

// ---------- sessions / auth ----------
function req_header(string $name): string {
    $k = 'HTTP_' . strtoupper(str_replace('-', '_', $name));
    if (!empty($_SERVER[$k])) return (string) $_SERVER[$k];
    if (function_exists('getallheaders')) foreach (getallheaders() as $h => $v) if (strcasecmp($h, $name) === 0) return (string) $v;
    return '';
}
function bearer_token(): string {
    $t = req_header('X-MB-Token');
    if ($t === '') { $a = req_header('Authorization'); if (stripos($a, 'Bearer ') === 0) $t = trim(substr($a, 7)); }
    return $t;
}
function token_hash(string $t): string { return hash('sha256', $t); }
function auth_user(): ?array {
    static $u = false;
    if ($u !== false) return $u;
    $t = bearer_token();
    $u = null;
    if ($t !== '' && strlen($t) >= 32) {
        $r = row('SELECT u.id, u.email, u.user_metadata, u.created_at, s.token_hash FROM app_sessions s JOIN app_users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?', [token_hash($t), now_sql()]);
        if ($r) $u = $r;
    }
    return $u;
}
function uid_or_null(): ?string { $u = auth_user(); return $u ? $u['id'] : null; }
function require_uid(): string { $u = uid_or_null(); if (!$u) fail('Not authenticated', '28000'); return $u; }
function user_json(array $u): array {
    return ['id' => $u['id'], 'aud' => 'authenticated', 'role' => 'authenticated', 'email' => $u['email'],
        'user_metadata' => json_decode((string) ($u['user_metadata'] ?? '{}'), true) ?: new stdClass(),
        'created_at' => str_replace(' ', 'T', (string) $u['created_at']) . '+00:00'];
}
function create_session(string $userId): array {
    $tok = bin2hex(random_bytes(32));
    $exp = (new DateTimeImmutable('now', new DateTimeZone('UTC')))->modify('+' . MB_SESSION_DAYS . ' days')->format('Y-m-d H:i:s.v');
    q('INSERT INTO app_sessions (token_hash, user_id, expires_at, user_agent) VALUES (?,?,?,?)', [token_hash($tok), $userId, $exp, substr((string) ($_SERVER['HTTP_USER_AGENT'] ?? ''), 0, 250)]);
    q('DELETE FROM app_sessions WHERE expires_at < ?', [now_sql()]);
    $u = row('SELECT id, email, user_metadata, created_at FROM app_users WHERE id = ?', [$userId]);
    return ['access_token' => $tok, 'refresh_token' => $tok, 'token_type' => 'bearer', 'expires_in' => MB_SESSION_DAYS * 86400,
        'expires_at' => time() + MB_SESSION_DAYS * 86400, 'user' => user_json($u)];
}
function client_ip(): string { return (string) ($_SERVER['HTTP_CF_CONNECTING_IP'] ?? $_SERVER['HTTP_X_FORWARDED_FOR'] ?? $_SERVER['REMOTE_ADDR'] ?? 'x'); }
function rate_limit(string $key, int $max, int $windowSec): void {
    $k = substr($key, 0, 118);
    $now = time();
    $r = row('SELECT window_start, hits FROM app_rate_limits WHERE k = ?', [$k]);
    $ws = $r ? strtotime($r['window_start'] . ' UTC') : 0;
    if (!$r || $now - $ws > $windowSec) {
        q('REPLACE INTO app_rate_limits (k, window_start, hits) VALUES (?,?,1)', [$k, gmdate('Y-m-d H:i:s.000', $now)]);
        return;
    }
    if ((int) $r['hits'] >= $max) { throw new ApiErr('Too many attempts. Please wait a minute and try again.', '42901', 429); }
    q('UPDATE app_rate_limits SET hits = hits + 1 WHERE k = ?', [$k]);
}
function origin_ok(): bool {
    $o = req_header('Origin');
    if ($o === '') return true;
    $host = parse_url($o, PHP_URL_HOST);
    $allowed = array_merge([$_SERVER['HTTP_HOST'] ?? ''], (array) cfg('ALLOWED_HOSTS', []));
    return in_array($host, $allowed, true);
}
