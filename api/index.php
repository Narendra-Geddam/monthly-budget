<?php
declare(strict_types=1);
/** Monthly Budget REST API (PHP + MySQL). Replaces Supabase PostgREST/RPC/Auth/Storage/Edge push. */
foreach (['core', 'domain', 'push', 'rpc_1', 'rpc_2', 'rpc_3', 'rpc_4', 'rpc_5', 'rpc_extra', 'tables', 'storage', 'auth_api'] as $f) require __DIR__ . "/lib/$f.php";

const MB_RPC_WHITELIST = ['add_expense', 'approve_join_request', 'archive_room', 'confirm_settlement', 'create_room', 'delete_expense', 'delete_my_account',
    'delete_push_subscription', 'delete_recurring', 'delete_split_preset', 'evaluate_personal_budgets', 'evaluate_room_budgets', 'force_accept_share',
    'generate_recurring_for_month', 'get_activity', 'get_activity_detail', 'get_app_state', 'get_room_invite_preview', 'invite_to_room', 'join_room', 'leave_room',
    'list_my_invites', 'list_room_recurring', 'mark_notifications_read', 'record_settlement', 'reject_join_request', 'reject_settlement', 'remove_member',
    'reset_room_code', 'respond_to_invite', 'respond_to_share', 'send_test_notification', 'set_member_role', 'set_room_category_budgets', 'update_expense',
    'update_my_profile', 'update_room_settings', 'upsert_push_subscription', 'upsert_recurring', 'upsert_split_preset', 'void_settlement'];

header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$uri = (string) parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH);
$pos = strpos($uri, '/api/');
$path = $pos === false ? '' : trim(substr($uri, $pos + 5), '/');
$seg = $path === '' ? [] : explode('/', $path);

if (!origin_ok()) { out(['message' => 'Origin not allowed'], 403); exit; }
if ($method === 'OPTIONS') { http_response_code(204); exit; }
if ($method === 'POST' && !in_array($seg[0] ?? '', ['storage'], true)) {
    $ct = strtolower((string) ($_SERVER['CONTENT_TYPE'] ?? ''));
    if (strpos($ct, 'application/json') !== 0) { out(['message' => 'Content-Type must be application/json'], 415); exit; }
}

try {
    $b = $method === 'POST' && ($seg[0] ?? '') !== 'storage' || (($seg[0] ?? '') === 'storage' && in_array($seg[1] ?? '', ['list', 'remove', 'sign'], true)) ? jbody() : [];
    $r = null; $sent = false;
    switch ($seg[0] ?? '') {
        case 'health':
            $r = ['ok' => true, 'db' => (bool) val('SELECT 1'), 'push' => push_available(), 'time' => gmdate('c')];
            break;
        case 'auth':
            $act = $seg[1] ?? '';
            if ($method === 'GET' && $act === 'user') $r = auth_get_user();
            elseif ($method !== 'POST') fail('Method not allowed');
            elseif ($act === 'signup') $r = auth_signup($b);
            elseif ($act === 'login') $r = auth_login($b);
            elseif ($act === 'logout') $r = auth_logout();
            elseif ($act === 'update') $r = auth_update($b);
            elseif ($act === 'recover') $r = auth_recover($b);
            elseif ($act === 'redeem') $r = auth_redeem($b);
            else fail('Not found', 'P0002');
            break;
        case 'rpc':
            $name = $seg[1] ?? '';
            if ($method !== 'POST' || !in_array($name, MB_RPC_WHITELIST, true)) fail("Could not find the function public.$name", 'PGRST202');
            rate_limit('rpc:' . (uid_or_null() ?? client_ip()), 600, 60);
            $r = ['data' => ('rpc_' . $name)($b)];
            break;
        case 'rest':
            if ($method !== 'POST') fail('Method not allowed');
            rate_limit('rest:' . (uid_or_null() ?? client_ip()), 600, 60);
            $r = table_request((string) ($seg[1] ?? ''), $b);
            break;
        case 'storage':
            $act = $seg[1] ?? '';
            // bucket/path travel in the query string: the Hostinger CDN treats URLs ending in .png/.jpg as static files
            if ($act === 'object' && $method === 'GET') {
                $sig = isset($_GET['sig']);
                storage_serve((string) ($_GET['b'] ?? ''), (string) ($_GET['p'] ?? ''), $sig); $sent = true; break;
            }
            if ($method !== 'POST') fail('Method not allowed');
            if ($act === 'upload') $r = ['data' => storage_upload((string) ($_GET['b'] ?? ''), (string) ($_GET['p'] ?? ''))];
            elseif ($act === 'list') $r = ['data' => storage_list((string) ($b['bucket'] ?? ''), (string) ($b['prefix'] ?? ''), (int) ($b['limit'] ?? 100))];
            elseif ($act === 'remove') $r = ['data' => storage_remove((string) ($b['bucket'] ?? ''), (array) ($b['paths'] ?? []))];
            elseif ($act === 'sign') $r = ['data' => storage_sign((string) ($b['bucket'] ?? ''), (string) ($b['path'] ?? ''), (int) ($b['expiresIn'] ?? 3600))];
            else fail('Not found', 'P0002');
            break;
        case 'push':
            $act = $seg[1] ?? '';
            if ($act === 'send') { // signed-in test push only (same rule as the Edge Function)
                $uid = require_uid();
                rate_limit('pushsend:' . $uid, 10, 300);
                if (empty($b['test']) && (($b['type'] ?? '') !== 'push_test')) fail('Signed-in calls are only for test notifications', '42501');
                $note = ['id' => null, 'user_id' => $uid, 'type' => 'push_test', 'title' => $b['title'] ?? '', 'body' => $b['body'] ?? '', 'link' => $b['link'] ?? 'notifications.html'];
                $r = push_send_note($note, 1, isset($b['endpoint']) ? (string) $b['endpoint'] : null, true);
            } elseif ($act === 'rotate') {
                rate_limit('rotate:' . client_ip(), 20, 3600);
                $old = (string) ($b['old_endpoint'] ?? ''); $oldAuth = (string) ($b['old_auth'] ?? ''); $next = $b['subscription'] ?? [];
                if ($old === '' || $oldAuth === '' || empty($next['endpoint']) || empty($next['keys']['p256dh']) || empty($next['keys']['auth'])) fail('Missing subscription data');
                $sub = row('SELECT id, auth FROM push_subscriptions WHERE endpoint_hash = ?', [hash('sha256', $old)]);
                if (!$sub || !hash_equals((string) $sub['auth'], $oldAuth)) fail('Unknown subscription', 'P0002');
                q('DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND id <> ?', [hash('sha256', (string) $next['endpoint']), $sub['id']]);
                q('UPDATE push_subscriptions SET endpoint=?, endpoint_hash=?, p256dh=?, auth=?, created_at=? WHERE id=?', [$next['endpoint'], hash('sha256', (string) $next['endpoint']), $next['keys']['p256dh'], $next['keys']['auth'], now_sql(), $sub['id']]);
                $r = ['ok' => true, 'rotated' => 1];
            } else fail('Not found', 'P0002');
            break;
        case 'cron':
            $k = (string) ($_GET['key'] ?? '');
            if (!cfg('CRON_KEY') || !hash_equals((string) cfg('CRON_KEY'), $k)) { out(['message' => 'Forbidden'], 403); $sent = true; break; }
            $r = ['retried' => retry_undelivered_pushes()];
            break;
        default:
            fail('Not found', 'P0002');
    }
    if (!$sent) out($r ?? []);
} catch (ApiErr $e) {
    out(['message' => $e->getMessage(), 'code' => $e->state, 'details' => null, 'hint' => null], $e->http);
} catch (Throwable $e) {
    error_log('[mb-api] ' . get_class($e) . ': ' . $e->getMessage() . ' @' . $e->getFile() . ':' . $e->getLine());
    out(['message' => 'Server error. Please try again.', 'code' => 'XX000', 'details' => null, 'hint' => null], 500);
}

// Deliver push notifications created during this request after the response is flushed.
if (!empty($GLOBALS['mb_push_queue'])) {
    if (function_exists('litespeed_finish_request')) litespeed_finish_request();
    elseif (function_exists('fastcgi_finish_request')) fastcgi_finish_request();
    ignore_user_abort(true);
    try { push_flush_queue(); } catch (Throwable $e) { error_log('[mb-api push] ' . $e->getMessage()); }
}
