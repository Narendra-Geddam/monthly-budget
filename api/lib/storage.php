<?php
declare(strict_types=1);
/** Storage buckets (avatars public, receipts private) stored as MySQL blobs. Mirrors the storage.objects policies. */
const MB_MAX_UPLOAD = 6 * 1024 * 1024;

function storage_check(string $bucket, string $path, string $uid): void {
    if (!in_array($bucket, ['avatars', 'receipts'], true)) fail('Bucket not found', 'P0002');
    if ($path === '' || strlen($path) > 250 || strpos($path, '..') !== false || !preg_match('#^[A-Za-z0-9._/-]+$#', $path)) fail('Invalid path');
    $first = explode('/', $path)[0];
    if ($bucket === 'avatars' && $first !== $uid) fail('new row violates row-level security policy', '42501');
    if ($bucket === 'receipts' && (!is_uuid($first) || !is_room_member($first, $uid))) fail('new row violates row-level security policy', '42501');
}
function storage_upload(string $bucket, string $path): array {
    $uid = require_uid();
    storage_check($bucket, $path, $uid);
    $data = file_get_contents('php://input');
    if ($data === false || strlen($data) === 0) fail('Empty upload');
    if (strlen($data) > MB_MAX_UPLOAD) fail('File is too large (max 6 MB)');
    $mime = (new finfo(FILEINFO_MIME_TYPE))->buffer($data) ?: 'application/octet-stream';
    if (!in_array($mime, ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'], true)) fail('Only images or PDF can be uploaded');
    $upsert = strtolower(req_header('X-Upsert')) === 'true';
    $exists = val('SELECT 1 FROM storage_objects WHERE bucket = ? AND path = ?', [$bucket, $path]);
    if ($exists && !$upsert) fail('The resource already exists', '23505');
    q('REPLACE INTO storage_objects (bucket, path, mime, owner_id, size, data, created_at) VALUES (?,?,?,?,?,?,?)', [$bucket, $path, $mime, $uid, strlen($data), $data, now_sql()]);
    return ['path' => $path, 'fullPath' => "$bucket/$path", 'Key' => "$bucket/$path"];
}
function storage_list(string $bucket, string $prefix, int $limit): array {
    $uid = require_uid();
    storage_check($bucket, rtrim($prefix, '/') . '/x', $uid);
    $pre = rtrim($prefix, '/') . '/';
    $out = [];
    foreach (rows('SELECT path, size, mime, created_at FROM storage_objects WHERE bucket = ? AND path LIKE ? ORDER BY path LIMIT ' . max(1, min($limit, 1000)), [$bucket, str_replace(['%', '_'], ['\\%', '\\_'], $pre) . '%']) as $r) {
        $name = substr($r['path'], strlen($pre));
        if (strpos($name, '/') !== false) continue;
        $out[] = ['name' => $name, 'id' => md5($r['path']), 'created_at' => jtime($r['created_at']), 'metadata' => ['size' => (int) $r['size'], 'mimetype' => $r['mime']]];
    }
    return $out;
}
function storage_remove(string $bucket, array $paths): array {
    $uid = require_uid();
    $done = [];
    foreach ($paths as $p) { $p = (string) $p; storage_check($bucket, $p, $uid); if (q('DELETE FROM storage_objects WHERE bucket = ? AND path = ?', [$bucket, $p])->rowCount()) $done[] = ['name' => $p]; }
    return $done;
}
function storage_sig(string $bucket, string $path, int $exp): string { return hash_hmac('sha256', "$bucket|$path|$exp", (string) cfg('APP_SECRET')); }
function storage_sign(string $bucket, string $path, int $ttl): array {
    $uid = require_uid();
    if ($bucket !== 'receipts' && $bucket !== 'avatars') fail('Bucket not found', 'P0002');
    // reading receipts requires room membership (receipts_member_read)
    $first = explode('/', $path)[0];
    if ($bucket === 'receipts' && (!is_uuid($first) || !is_room_member($first, $uid))) fail('Object not found', 'P0002');
    $exp = time() + max(60, min($ttl, 7 * 86400));
    return ['signedUrl' => api_base_url() . 'storage/object?b=' . rawurlencode($bucket) . '&p=' . rawurlencode($path) . '&exp=' . $exp . '&sig=' . storage_sig($bucket, $path, $exp)];
}
function storage_serve(string $bucket, string $path, bool $signed): void {
    if ($signed) {
        $exp = (int) ($_GET['exp'] ?? 0); $sig = (string) ($_GET['sig'] ?? '');
        if ($exp < time() || !hash_equals(storage_sig($bucket, $path, $exp), $sig)) { out(['message' => 'Invalid or expired signature'], 403); return; }
    } elseif ($bucket !== 'avatars') { out(['message' => 'Not found'], 404); return; }
    $r = row('SELECT mime, data, created_at FROM storage_objects WHERE bucket = ? AND path = ?', [$bucket, $path]);
    if (!$r) { out(['message' => 'Object not found'], 404); return; }
    header('Content-Type: ' . $r['mime']);
    header('X-Content-Type-Options: nosniff');
    header('Content-Disposition: inline');
    header('Cache-Control: ' . ($signed ? 'private, max-age=600' : 'public, max-age=3600'));
    header('Content-Length: ' . strlen($r['data']));
    echo $r['data'];
}
function api_base_url(): string { return rtrim((string) cfg('PUBLIC_BASE', 'https://budget.audiobooknovels.in/'), '/') . '/api/'; }
