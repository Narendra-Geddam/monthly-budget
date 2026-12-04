<?php
declare(strict_types=1);
/** Auth endpoints replacing Supabase GoTrue: signup/login/logout/user/update/recover/redeem. */

function valid_email(string $e): bool { return (bool) filter_var($e, FILTER_VALIDATE_EMAIL) && strlen($e) <= 255; }
function check_password(string $p): void { if (strlen($p) < 8) fail('Password should be at least 8 characters.', 'weak_password'); if (strlen($p) > 72) fail('Password must be 72 characters or fewer.'); }

function auth_signup(array $b): array {
    $email = strtolower(trim((string) ($b['email'] ?? ''))); $pw = (string) ($b['password'] ?? '');
    rate_limit('signup:' . client_ip(), 8, 3600);
    if (!valid_email($email)) fail('Unable to validate email address: invalid format', 'validation_failed');
    check_password($pw);
    if (val('SELECT 1 FROM app_users WHERE email = ?', [$email])) fail('User already registered', 'user_already_exists');
    $meta = is_array($b['data'] ?? null) ? $b['data'] : [];
    $meta = array_intersect_key($meta, ['display_name' => 1]);
    $id = uuid4();
    tx(function () use ($id, $email, $pw, $meta) {
        q('INSERT INTO app_users (id, email, password_hash, user_metadata, created_at, email_confirmed_at) VALUES (?,?,?,?,?,?)', [$id, $email, password_hash($pw, PASSWORD_BCRYPT), json_encode((object) $meta, JSON_UNESCAPED_UNICODE), now_sql(), now_sql()]);
        $name = trim((string) ($meta['display_name'] ?? '')) ?: explode('@', $email)[0];
        q("INSERT IGNORE INTO profiles (id, display_name, currency, created_at) VALUES (?,?,'INR',?)", [$id, mb_substr($name, 0, 80), now_sql()]);
    });
    $s = create_session($id);
    return ['user' => $s['user'], 'session' => $s];
}
function auth_login(array $b): array {
    $email = strtolower(trim((string) ($b['email'] ?? ''))); $pw = (string) ($b['password'] ?? '');
    rate_limit('login:' . client_ip(), 30, 900);
    rate_limit('loginu:' . hash('sha256', $email), 10, 900);
    $u = row('SELECT id, password_hash FROM app_users WHERE email = ?', [$email]);
    if ($u && $u['password_hash'] === null) fail('Your account moved to the new server. Use the "set your password" link you were sent, or tap Forgot password.', 'password_not_set');
    if (!$u || !password_verify($pw, (string) $u['password_hash'])) fail('Invalid login credentials', 'invalid_credentials');
    if (password_needs_rehash((string) $u['password_hash'], PASSWORD_BCRYPT) && strncmp((string) $u['password_hash'], '$2y$', 4) !== 0) q('UPDATE app_users SET password_hash = ? WHERE id = ?', [password_hash($pw, PASSWORD_BCRYPT), $u['id']]);
    q('UPDATE app_users SET last_sign_in_at = ? WHERE id = ?', [now_sql(), $u['id']]);
    $s = create_session($u['id']);
    return ['user' => $s['user'], 'session' => $s];
}
function auth_logout(): array { $t = bearer_token(); if ($t !== '') q('DELETE FROM app_sessions WHERE token_hash = ?', [token_hash($t)]); return []; }
function auth_get_user(): array { $u = auth_user(); if (!$u) fail('Invalid session', '28000'); return ['user' => user_json($u)]; }
function auth_update(array $b): array {
    $u = auth_user(); if (!$u) fail('Auth session missing!', '28000');
    if (isset($b['password'])) {
        check_password((string) $b['password']);
        q('UPDATE app_users SET password_hash = ? WHERE id = ?', [password_hash((string) $b['password'], PASSWORD_BCRYPT), $u['id']]);
        q('DELETE FROM app_sessions WHERE user_id = ? AND token_hash <> ?', [$u['id'], token_hash(bearer_token())]);
    }
    if (isset($b['email'])) {
        $e = strtolower(trim((string) $b['email']));
        if (!valid_email($e)) fail('Unable to validate email address: invalid format');
        if (val('SELECT 1 FROM app_users WHERE email = ? AND id <> ?', [$e, $u['id']])) fail('A user with this email address has already been registered');
        q('UPDATE app_users SET email = ? WHERE id = ?', [$e, $u['id']]);
    }
    if (isset($b['data']) && is_array($b['data'])) {
        $meta = json_decode((string) $u['user_metadata'], true) ?: [];
        foreach (array_intersect_key($b['data'], ['display_name' => 1]) as $k => $v) $meta[$k] = $v;
        q('UPDATE app_users SET user_metadata = ? WHERE id = ?', [json_encode((object) $meta, JSON_UNESCAPED_UNICODE), $u['id']]);
    }
    return ['user' => user_json(row('SELECT * FROM app_users WHERE id = ?', [$u['id']]))];
}
/** Create a one-time link token. Only the sha256 hash is stored. */
function make_reset_token(string $userId, string $kind, int $ttlSec): string {
    $tok = bin2hex(random_bytes(24));
    q('INSERT INTO app_password_resets (token_hash, user_id, kind, created_at, expires_at) VALUES (?,?,?,?,?)', [token_hash($tok), $userId, $kind, now_sql(), gmdate('Y-m-d H:i:s.000', time() + $ttlSec)]);
    return $tok;
}
function auth_recover(array $b): array {
    $email = strtolower(trim((string) ($b['email'] ?? '')));
    rate_limit('recover:' . client_ip(), 5, 3600);
    rate_limit('recoveru:' . hash('sha256', $email), 3, 3600);
    $u = valid_email($email) ? row('SELECT id FROM app_users WHERE email = ?', [$email]) : null;
    if ($u) {
        $tok = make_reset_token($u['id'], 'reset', 3600);
        $link = rtrim((string) cfg('APP_URL', (string) cfg('PUBLIC_BASE')), '/') . '/reset-password.html#mb_reset=' . $tok;
        $from = (string) cfg('MAIL_FROM', 'no-reply@audiobooknovels.in');
        @mail($email, 'Reset your Monthly Budget password', "Someone asked to reset the password for your Monthly Budget account.\n\nOpen this link within 1 hour to choose a new password:\n$link\n\nIf this wasn't you, ignore this email.",
            "From: Monthly Budget <$from>\r\nContent-Type: text/plain; charset=utf-8");
    }
    return []; // never reveal whether the email exists
}
/** Exchange a one-time reset/set-password token for a short session (PASSWORD_RECOVERY). */
function auth_redeem(array $b): array {
    rate_limit('redeem:' . client_ip(), 20, 900);
    $tok = (string) ($b['token'] ?? '');
    if (!preg_match('/^[a-f0-9]{48}$/', $tok)) fail('This link is invalid or has expired.', 'otp_expired');
    $r = row('SELECT * FROM app_password_resets WHERE token_hash = ?', [token_hash($tok)]);
    if (!$r || $r['used_at'] !== null || strtotime($r['expires_at'] . ' UTC') < time()) fail('This link is invalid or has expired. Request a new one from Forgot password.', 'otp_expired');
    q('UPDATE app_password_resets SET used_at = ? WHERE token_hash = ?', [now_sql(), $r['token_hash']]);
    q('UPDATE app_users SET email_confirmed_at = COALESCE(email_confirmed_at, ?) WHERE id = ?', [now_sql(), $r['user_id']]);
    $s = create_session($r['user_id']);
    return ['user' => $s['user'], 'session' => $s, 'kind' => $r['kind']];
}
