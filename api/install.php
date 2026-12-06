<?php
declare(strict_types=1);
/**
 * Token-guarded installer / importer. POST JSON only, header X-Install-Token must match INSTALL_TOKEN_SHA256 in config.php.
 * Disable by removing INSTALL_TOKEN_SHA256 from config.php once migration is complete.
 */
foreach (['core', 'domain', 'push'] as $f) require __DIR__ . "/lib/$f.php";
header('Cache-Control: no-store');
$want = (string) cfg('INSTALL_TOKEN_SHA256', '');
$got = req_header('X-Install-Token');
if ($want === '' || ($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST' || $got === '' || !hash_equals($want, hash('sha256', $got))) { out(['message' => 'Not found'], 404); exit; }
$b = jbody();
try {
    $act = (string) ($b['action'] ?? '');
    $map = schema_map();
    $allTables = array_merge(['app_users', 'app_sessions', 'app_password_resets', 'app_rate_limits', 'storage_objects'], array_keys($map));
    switch ($act) {
        case 'status':
            $counts = [];
            foreach ($allTables as $t) { try { $counts[$t] = (int) val("SELECT COUNT(*) FROM `$t`"); } catch (Throwable $e) { $counts[$t] = null; } }
            out(['ok' => true, 'php' => PHP_VERSION, 'push' => push_available(), 'counts' => $counts, 'mysql' => val('SELECT VERSION()')]);
            break;
        case 'schema':
            $sql = file_get_contents(__DIR__ . '/schema.sql');
            $sql = preg_replace('/^--.*$/m', '', $sql);
            $n = 0;
            foreach (array_filter(array_map('trim', explode(";\n", $sql))) as $stmt) { db()->exec($stmt); $n++; }
            out(['ok' => true, 'statements' => $n]);
            break;
        case 'import_rows': // {table, rows:[{col:val}], replace:bool}
            $t = (string) ($b['table'] ?? '');
            $cols = $t === 'app_users' ? ['id' => 'uuid', 'email' => 'text', 'password_hash' => 'text', 'user_metadata' => 'json', 'created_at' => 'ts', 'last_sign_in_at' => 'ts', 'email_confirmed_at' => 'ts'] : ($map[$t] ?? null);
            if (!$cols) fail('Unknown table');
            $n = 0;
            tx(function () use ($t, $cols, $b, &$n) {
                foreach ((array) ($b['rows'] ?? []) as $r) {
                    $rowv = [];
                    foreach ($r as $c => $v) {
                        if (!isset($cols[$c])) continue;
                        $ty = $cols[$c];
                        if ($v === null) $rowv[$c] = null;
                        elseif ($ty === 'json') $rowv[$c] = json_encode($v, JSON_UNESCAPED_UNICODE);
                        elseif ($ty === 'bool') $rowv[$c] = (int) (bool) $v;
                        elseif ($ty === 'ts') $rowv[$c] = substr((string) ts_norm((string) $v), 0, 23);
                        else $rowv[$c] = $v;
                    }
                    if ($t === 'push_subscriptions' && isset($rowv['endpoint'])) $rowv['endpoint_hash'] = hash('sha256', $rowv['endpoint']);
                    $c = array_keys($rowv);
                    q(((!empty($b['replace'])) ? 'REPLACE' : 'INSERT IGNORE') . " INTO `$t` (" . implode(',', array_map(fn($x) => "`$x`", $c)) . ') VALUES (' . implode(',', array_fill(0, count($c), '?')) . ')', array_values($rowv));
                    $n++;
                }
            });
            out(['ok' => true, 'table' => $t, 'processed' => $n, 'count' => (int) val("SELECT COUNT(*) FROM `$t`")]);
            break;
        case 'set_tokens': // {tokens:[{user_id, token_sha256}], days} - plaintext tokens never reach the server log
            $days = max(1, min((int) ($b['days'] ?? 14), 60)); $n = 0;
            foreach ((array) ($b['tokens'] ?? []) as $tk) {
                if (!is_uuid($tk['user_id'] ?? null) || !preg_match('/^[a-f0-9]{64}$/', (string) ($tk['token_sha256'] ?? ''))) continue;
                q("REPLACE INTO app_password_resets (token_hash, user_id, kind, created_at, expires_at) VALUES (?,?,'set',?,?)", [$tk['token_sha256'], $tk['user_id'], now_sql(), gmdate('Y-m-d H:i:s.000', time() + $days * 86400)]);
                $n++;
            }
            out(['ok' => true, 'stored' => $n]);
            break;
        case 'purge_orphans':
            purge_orphans(); out(['ok' => true]); break;
        case 'list_smoke_users':
            out(['ok' => true, 'emails' => array_column(rows("SELECT email FROM app_users WHERE email LIKE 'mb-smoke-%@example.com'"), 'email')]);
            break;
        case 'delete_user': // test cleanup: removes one smoke-test account and everything it owns
            $email = strtolower(trim((string) ($b['email'] ?? '')));
            if (!preg_match('/^mb-smoke-[a-z0-9-]+@example\.com$/', $email)) fail('Only mb-smoke-*@example.com test accounts can be deleted here');
            $u = row('SELECT id FROM app_users WHERE email = ?', [$email]);
            if (!$u) { out(['ok' => true, 'deleted' => 0]); break; }
            $uid = $u['id'];
            tx(function () use ($uid) {
                foreach (rows('SELECT room_id FROM room_members WHERE user_id = ?', [$uid]) as $m) {
                    $others = (int) val('SELECT COUNT(*) FROM room_members WHERE room_id = ? AND user_id <> ?', [$m['room_id'], $uid]);
                    if ($others === 0) {
                        q('DELETE FROM expense_item_shares WHERE item_id IN (SELECT i.id FROM expense_items i JOIN room_expenses e ON e.id = i.expense_id WHERE e.room_id = ?)', [$m['room_id']]);
                        q('DELETE FROM room_activity WHERE room_id = ?', [$m['room_id']]);
                        q('DELETE FROM notifications WHERE room_id = ?', [$m['room_id']]);
                        q('DELETE FROM budget_alert_log WHERE room_id = ?', [$m['room_id']]);
                        q("DELETE FROM storage_objects WHERE bucket = 'receipts' AND path LIKE ?", [$m['room_id'] . '/%']);
                        q('DELETE FROM rooms WHERE id = ?', [$m['room_id']]);
                    }
                }
                foreach (['room_activity' => 'actor_id', 'notifications' => 'user_id', 'budget_alert_log' => 'user_id', 'push_delivery_log' => 'user_id'] as $t => $c) q("DELETE FROM `$t` WHERE `$c` = ?", [$uid]);
                q("DELETE FROM storage_objects WHERE bucket = 'avatars' AND path LIKE ?", [$uid . '/%']);
                foreach (['push_subscriptions', 'personal_category_budgets', 'transactions', 'budgets', 'categories', 'room_members', 'join_requests'] as $t) q("DELETE FROM `$t` WHERE user_id = ?", [$uid]);
                q('DELETE FROM profiles WHERE id = ?', [$uid]);
                q('DELETE FROM app_users WHERE id = ?', [$uid]);
                purge_orphans();
            });
            out(['ok' => true, 'deleted' => 1]);
            break;
        default:
            out(['message' => 'Unknown action'], 400);
    }
} catch (ApiErr $e) { out(['message' => $e->getMessage()], $e->http); }
catch (Throwable $e) { out(['message' => get_class($e) . ': ' . $e->getMessage()], 500); }
