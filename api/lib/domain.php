<?php
declare(strict_types=1);
/** Shared domain helpers ported from the Supabase plpgsql helpers (RLS equivalents live here). */

function is_room_member(?string $room, ?string $user): bool {
    if (!$room || !$user) return false;
    return (bool) val('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ? LIMIT 1', [$room, $user]);
}
function is_room_admin(?string $room, ?string $user): bool {
    if (!$room || !$user) return false;
    return (bool) val("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ? AND role IN ('owner','admin') LIMIT 1", [$room, $user]);
}
function is_room_owner(?string $room, ?string $user): bool {
    if (!$room || !$user) return false;
    return (bool) val("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ? AND role = 'owner' LIMIT 1", [$room, $user]);
}
function member_role(?string $room, ?string $user): ?string {
    $r = val('SELECT role FROM room_members WHERE room_id = ? AND user_id = ?', [$room, $user]);
    return $r === null ? null : (string) $r;
}
function shares_room(string $a, string $b): bool {
    return (bool) val('SELECT 1 FROM room_members x JOIN room_members y ON y.room_id = x.room_id WHERE x.user_id = ? AND y.user_id = ? LIMIT 1', [$a, $b]);
}
function expense_room_id(?string $expenseId): ?string {
    if (!$expenseId) return null;
    $r = val('SELECT room_id FROM room_expenses WHERE id = ?', [$expenseId]);
    return $r === null ? null : (string) $r;
}
function profile_name(?string $uid): ?string {
    if (!$uid) return null;
    $r = row('SELECT display_name FROM profiles WHERE id = ?', [$uid]);
    if (!$r) return null;
    $n = trim((string) $r['display_name']);
    return $n === '' ? 'A roommate' : $n;
}
function profile_first_name(?string $uid): ?string {
    $n = profile_name($uid);
    if ($n === null) return null;
    $p = explode(' ', $n);
    return $p[0];
}
function format_inr($amount): string {
    if ($amount === null) return '₹0';
    $a = round((float) $amount, 2);
    $whole = abs($a - round($a)) < 0.000001;
    $s = number_format(abs($whole ? round($a) : $a), $whole ? 0 : 2, '.', '');
    [$int, $dec] = array_pad(explode('.', $s), 2, null);
    if (strlen($int) > 3) {
        $last3 = substr($int, -3);
        $rest = substr($int, 0, -3);
        $rest = preg_replace('/\B(?=(\d{2})+(?!\d))/', ',', $rest);
        $int = $rest . ',' . $last3;
    }
    return '₹' . ($a < 0 ? '-' : '') . $int . ($dec !== null ? '.' . $dec : '');
}
function money2($v): string { return number_format((float) $v, 2, '.', ''); }
function random_room_code(): string {
    $alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    $r = '';
    for ($i = 0; $i < 6; $i++) $r .= $alpha[random_int(0, strlen($alpha) - 1)];
    return $r;
}
function valid_month(?string $m): bool { return is_string($m) && (bool) preg_match('/^[0-9]{4}-[0-9]{2}$/', $m); }
function month_bounds(string $m): array {
    $s = $m . '-01';
    $e = (new DateTimeImmutable($s))->modify('last day of this month')->format('Y-m-d');
    return [$s, $e];
}

$GLOBALS['mb_push_queue'] = [];

function log_activity(?string $room, ?string $actor, string $action, ?string $ttype = null, ?string $tid = null, $detail = null): void {
    q('INSERT INTO room_activity (id, room_id, actor_id, action, target_type, target_id, detail, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [uuid4(), $room, $actor, $action, $ttype, $tid, json_col($detail), now_sql()]);
}
function notify_user(?string $user, ?string $room, string $type, string $title, ?string $body = null, ?string $link = null, ?string $actor = null, ?string $ref = null, $payload = null): ?string {
    if (!$user) return null;
    $id = uuid4();
    q('INSERT INTO notifications (id, user_id, room_id, type, title, body, link, actor_id, ref_id, payload, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [$id, $user, $room, $type, $title, $body, $link, $actor, $ref, json_col($payload), now_sql()]);
    $GLOBALS['mb_push_queue'][] = $id;
    return $id;
}
function notify_admins(string $room, string $type, string $title, ?string $body = null, ?string $link = null, ?string $except = null): void {
    foreach (rows("SELECT user_id FROM room_members WHERE room_id = ? AND role IN ('owner','admin')", [$room]) as $r) {
        if ($except !== null && $r['user_id'] === $except) continue;
        notify_user($r['user_id'], $room, $type, $title, $body, $link);
    }
}

function try_budget_alert(?string $room, ?string $user, string $scope, ?string $cat, string $month, int $thr, string $title, string $body, string $link): bool {
    $key = hash('sha256', implode('|', [$room ?? '', $room === null ? ($user ?? '') : '', $scope, $cat ?? '', $month, $thr]));
    $ins = q('INSERT IGNORE INTO budget_alert_log (id, room_id, user_id, scope, category, month, threshold, created_at, dedupe_key) VALUES (?,?,?,?,?,?,?,?,?)',
        [uuid4(), $room, $user, $scope, $cat, $month, $thr, now_sql(), $key]);
    if ($ins->rowCount() < 1) return false;
    $type = $thr >= 100 ? 'budget_exceeded' : 'budget_warning';
    if ($room !== null) {
        foreach (rows('SELECT user_id FROM room_members WHERE room_id = ?', [$room]) as $m) notify_user($m['user_id'], $room, $type, $title, $body, $link);
    } elseif ($user !== null) {
        notify_user($user, null, $type, $title, $body, $link);
    }
    return true;
}
function evaluate_personal_budgets(?string $user, ?string $month): void {
    $auth = uid_or_null();
    if ($auth !== null) $user = $auth;
    if (!$user || !valid_month($month)) return;
    [$ms, $me] = month_bounds($month);
    $p = row('SELECT personal_budget_limit FROM profiles WHERE id = ?', [$user]);
    $limit = $p && $p['personal_budget_limit'] !== null ? (float) $p['personal_budget_limit'] : null;
    $spent = (float) val("SELECT COALESCE(SUM(amount),0) FROM transactions WHERE user_id = ? AND type = 'expense' AND date >= ? AND date <= ?", [$user, $ms, $me]);
    $line = fn($s, $l, $pct) => 'Spending is ' . money2($s) . ' of ' . money2($l) . ' (' . $pct . '%).';
    if ($limit !== null && $limit > 0) {
        $pct = (int) round($spent / $limit * 100);
        if ($spent >= $limit) try_budget_alert(null, $user, 'personal', null, $month, 100, 'Your personal budget is exceeded', $line($spent, $limit, $pct), 'personal.html');
        elseif ($spent >= $limit * 0.8) try_budget_alert(null, $user, 'personal', null, $month, 80, 'Your personal budget is at 80%', $line($spent, $limit, $pct), 'personal.html');
    }
    foreach (rows('SELECT category, limit_amount FROM personal_category_budgets WHERE user_id = ?', [$user]) as $b) {
        $cl = $b['limit_amount'] === null ? 0.0 : (float) $b['limit_amount'];
        if ($cl <= 0) continue;
        $cs = (float) val("SELECT COALESCE(SUM(amount),0) FROM transactions WHERE user_id = ? AND type = 'expense' AND date >= ? AND date <= ? AND category = ?", [$user, $ms, $me, $b['category']]);
        $pct = (int) round($cs / $cl * 100);
        if ($cs >= $cl) try_budget_alert(null, $user, 'personal_category', $b['category'], $month, 100, $b['category'] . ' has exceeded your personal budget', $line($cs, $cl, $pct), 'personal.html');
        elseif ($cs >= $cl * 0.8) try_budget_alert(null, $user, 'personal_category', $b['category'], $month, 80, $b['category'] . ' is at 80% of your personal budget', $line($cs, $cl, $pct), 'personal.html');
    }
}
function evaluate_room_budgets(?string $room, ?string $month): void {
    if (!$room || !valid_month($month)) return;
    [$ms, $me] = month_bounds($month);
    $r = row('SELECT name, monthly_budget_limit FROM rooms WHERE id = ?', [$room]);
    if (!$r) return;
    $rname = $r['name'];
    $limit = $r['monthly_budget_limit'] === null ? null : (float) $r['monthly_budget_limit'];
    $mon = (new DateTimeImmutable($ms))->format('M Y');
    $spent = (float) val('SELECT COALESCE(SUM(amount),0) FROM room_expenses WHERE room_id = ? AND date >= ? AND date <= ?', [$room, $ms, $me]);
    $line = fn($s, $l, $pct) => 'Spending is ' . money2($s) . ' of ' . money2($l) . ' (' . $pct . '%).';
    if ($limit !== null && $limit > 0) {
        $pct = (int) round($spent / $limit * 100);
        if ($spent >= $limit) try_budget_alert($room, null, 'room', null, $month, 100, "$rname has exceeded the $mon budget", $line($spent, $limit, $pct), 'dashboard.html');
        elseif ($spent >= $limit * 0.8) try_budget_alert($room, null, 'room', null, $month, 80, "$rname is at 80% of the $mon budget", $line($spent, $limit, $pct), 'dashboard.html');
    }
    foreach (rows('SELECT category, limit_amount FROM room_category_budgets WHERE room_id = ?', [$room]) as $b) {
        $cl = $b['limit_amount'] === null ? 0.0 : (float) $b['limit_amount'];
        if ($cl <= 0) continue;
        $cs = (float) val('SELECT COALESCE(SUM(amount),0) FROM room_expenses WHERE room_id = ? AND date >= ? AND date <= ? AND category = ?', [$room, $ms, $me, $b['category']]);
        $pct = (int) round($cs / $cl * 100);
        if ($cs >= $cl) try_budget_alert($room, null, 'room_category', $b['category'], $month, 100, $b['category'] . " has exceeded its budget in $rname", $line($cs, $cl, $pct), 'dashboard.html');
        elseif ($cs >= $cl * 0.8) try_budget_alert($room, null, 'room_category', $b['category'], $month, 80, $b['category'] . " is at 80% of its budget in $rname", $line($cs, $cl, $pct), 'dashboard.html');
    }
}
/** After-write hook for room_expenses (trg_room_expense_budget). */
function hook_room_expense_changed(?string $room, ?string $dateNew, ?string $dateOld = null): void {
    if ($dateNew) evaluate_room_budgets($room, substr($dateNew, 0, 7));
    if ($dateOld && $dateNew && $dateOld !== $dateNew) evaluate_room_budgets($room, substr($dateOld, 0, 7));
}

/** Remove rows that point at rooms/users that no longer exist (tables without FKs). */
function purge_orphans(): void {
    q("DELETE FROM storage_objects WHERE bucket = 'receipts' AND SUBSTRING_INDEX(path, '/', 1) NOT IN (SELECT id FROM rooms)");
    q("DELETE FROM storage_objects WHERE bucket = 'avatars' AND SUBSTRING_INDEX(path, '/', 1) NOT IN (SELECT id FROM app_users)");
    foreach (['room_activity', 'notifications', 'budget_alert_log'] as $t) q("DELETE FROM `$t` WHERE room_id IS NOT NULL AND room_id NOT IN (SELECT id FROM rooms)");
    q('DELETE FROM room_activity WHERE room_id IS NULL AND actor_id IS NOT NULL AND actor_id NOT IN (SELECT id FROM app_users)');
    foreach (['notifications', 'budget_alert_log', 'push_delivery_log', 'push_subscriptions'] as $t) q("DELETE FROM `$t` WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM app_users)");
}
