<?php
declare(strict_types=1);
/** RPC ports, part 2 (app state, invites, join/leave, push subscriptions, recurring, presets). */

function ist_tz(): DateTimeZone { return new DateTimeZone('Asia/Kolkata'); }
function ist_today(): string { return (new DateTimeImmutable('now', ist_tz()))->format('Y-m-d'); }
function ist_date_of(string $utc): string { return (new DateTimeImmutable($utc, new DateTimeZone('UTC')))->setTimezone(ist_tz())->format('Y-m-d'); }
function jtime($v): ?string { return $v === null ? null : str_replace(' ', 'T', (string) $v) . '+00:00'; }

function rpc_user_room_net(array $a) { return user_room_net(a_str($a, 'p_room_id'), a_str($a, 'p_user_id'), a_date($a, 'p_start'), a_date($a, 'p_end')); }
function user_room_net(?string $room, ?string $user, ?string $start, ?string $end): float {
    $acc = rows("SELECT s.user_id, s.share_amount, e.paid_by FROM expense_splits s JOIN room_expenses e ON e.id = s.expense_id WHERE e.room_id = ? AND e.date >= ? AND e.date <= ? AND s.status = 'accepted'", [$room, $start, $end]);
    $share = 0.0; $collected = 0.0;
    foreach ($acc as $r) { if ($r['user_id'] === $user) $share += (float) $r['share_amount']; if ($r['paid_by'] === $user) $collected += (float) $r['share_amount']; }
    $sent = 0.0; $recv = 0.0;
    foreach (rows('SELECT from_user, to_user, amount, status, confirmed_at FROM settlements WHERE room_id = ? AND date >= ? AND date <= ? AND voided_at IS NULL', [$room, $start, $end]) as $s) {
        $st = strtolower((string) ($s['status'] ?? ''));
        if (in_array($st, ['pending', 'cancelled', 'canceled', 'declined', 'rejected', 'voided', 'void'], true)) continue;
        if (!(in_array($st, ['confirmed', 'received', 'completed'], true) || $s['confirmed_at'] !== null || $st === '')) continue;
        if ($s['from_user'] === $user) $sent += (float) $s['amount'];
        if ($s['to_user'] === $user) $recv += (float) $s['amount'];
    }
    return round($collected - $share + $sent - $recv, 2);
}

function rpc_list_my_invites(array $a) {
    $uid = require_uid();
    $email = strtolower((string) val('SELECT email FROM app_users WHERE id = ?', [$uid]));
    $rs = rows("SELECT i.id, i.room_id, r.name AS room_name, i.email, i.invited_by, i.status, i.created_at FROM room_invites i JOIN rooms r ON r.id = i.room_id WHERE i.status = 'pending' AND (i.invited_user = ? OR LOWER(i.email) = ?)", [$uid, $email]);
    foreach ($rs as &$r) $r['created_at'] = jtime($r['created_at']);
    return $rs;
}
function rpc_list_room_recurring(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!$room || !is_room_member($room, $uid)) fail('Not a room member', '42501');
    return cast_rows('room_recurring', rows('SELECT * FROM room_recurring WHERE room_id = ? ORDER BY created_at', [$room]));
}

function rpc_get_room_invite_preview(array $a) {
    $code = strtoupper(trim((string) ($a['p_code'] ?? '')));
    if (strlen($code) < 4) fail('Enter a valid join code');
    $r = row('SELECT * FROM rooms WHERE code = ?', [$code]);
    if (!$r) fail('No room found for that code', 'P0002');
    $inv = val('SELECT display_name FROM profiles WHERE id = ?', [$r['owner_id']]);
    $cnt = (int) val('SELECT COUNT(*) FROM room_members WHERE room_id = ?', [$r['id']]);
    return ['name' => $r['name'], 'inviter_name' => ($inv !== null && trim((string) $inv) !== '') ? $inv : 'A roommate', 'member_count' => $cnt, 'code' => $r['code']];
}

function rpc_join_room(array $a) {
    $uid = require_uid();
    $code = strtoupper(trim((string) ($a['p_code'] ?? '')));
    if (!preg_match('/^[A-Z2-9]{6}$/', $code)) fail('Enter a valid 6-character join code');
    rate_limit('join:' . $uid, 20, 600);
    $rec = row('SELECT * FROM rooms WHERE code = ?', [$code]);
    if (!$rec) fail('No room found for that code', 'P0002');
    if (is_room_member($rec['id'], $uid)) return ['id' => $rec['id'], 'name' => $rec['name'], 'code' => $rec['code'], 'status' => 'already_member'];
    return tx(function () use ($rec, $uid) {
        if ((bool) $rec['require_join_approval']) {
            $ex = row('SELECT id FROM join_requests WHERE room_id = ? AND user_id = ?', [$rec['id'], $uid]);
            if ($ex) { $rid = $ex['id']; q("UPDATE join_requests SET status='pending', created_at=?, responded_at=NULL, responded_by=NULL WHERE id=?", [now_sql(), $rid]); }
            else { $rid = uuid4(); q("INSERT INTO join_requests (id, room_id, user_id, status, created_at) VALUES (?,?,?,'pending',?)", [$rid, $rec['id'], $uid, now_sql()]); }
            notify_admins($rec['id'], 'join_request', profile_name($uid) . ' asked to join ' . $rec['name'], 'Approve or reject this request in Members or Room settings.', 'members.html', $uid);
            return ['id' => $rec['id'], 'name' => $rec['name'], 'code' => $rec['code'], 'status' => 'pending', 'request_id' => $rid];
        }
        q("INSERT IGNORE INTO room_members (room_id, user_id, role, joined_at) VALUES (?,?,'member',?)", [$rec['id'], $uid, now_sql()]);
        log_activity($rec['id'], $uid, 'member_joined', 'user', $uid, ['via' => 'code']);
        return ['id' => $rec['id'], 'name' => $rec['name'], 'code' => $rec['code'], 'status' => 'joined'];
    });
}

function rpc_leave_room(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    $my = $room ? member_role($room, $uid) : null;
    if ($my === null) fail('You are not a member of this room', 'P0002');
    $remaining = (int) val('SELECT COUNT(*) FROM room_members WHERE room_id = ?', [$room]);
    if ($my === 'owner' && $remaining > 1) fail('Transfer ownership before leaving this room', '42501');
    tx(function () use ($room, $uid, $remaining) {
        q('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', [$room, $uid]);
        log_activity($room, $uid, 'member_left', 'user', $uid, null);
        if ($remaining <= 1) delete_room_cascade($room);
    });
    return null;
}
function delete_room_cascade(string $room): void {
    q('DELETE FROM expense_item_shares WHERE item_id IN (SELECT i.id FROM expense_items i JOIN room_expenses e ON e.id = i.expense_id WHERE e.room_id = ?)', [$room]);
    q('DELETE FROM expense_items WHERE expense_id IN (SELECT id FROM room_expenses WHERE room_id = ?)', [$room]);
    q('DELETE FROM expense_splits WHERE expense_id IN (SELECT id FROM room_expenses WHERE room_id = ?)', [$room]);
    q('DELETE FROM rooms WHERE id = ?', [$room]);
}

function rpc_mark_notifications_read(array $a) {
    $uid = require_uid();
    $ids = $a['p_ids'] ?? null;
    if ($ids === null) return q('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', [now_sql(), $uid])->rowCount();
    if (!is_array($ids) || !count($ids)) return 0;
    $ids = array_values(array_filter($ids, 'is_uuid'));
    if (!count($ids)) return 0;
    $in = implode(',', array_fill(0, count($ids), '?'));
    return q("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN ($in)", array_merge([now_sql(), $uid], $ids))->rowCount();
}

function rpc_send_test_notification(array $a) {
    $uid = require_uid();
    rate_limit('testpush:' . $uid, 10, 300);
    $id = notify_user($uid, null, 'push_test', 'Test notification', 'If you can see this, phone notifications are working. The phone uses its default sound; a custom sound is not available for web push.', 'notifications.html');
    return cast_row('notifications', row('SELECT * FROM notifications WHERE id = ?', [$id]));
}

function rpc_retry_undelivered_pushes(array $a) { require_uid(); return 0; } // sweeper runs from cron/auto; not callable by users

function rpc_upsert_push_subscription(array $a) {
    $uid = require_uid();
    $ep = a_str($a, 'p_endpoint'); $p = a_str($a, 'p_p256dh'); $au = a_str($a, 'p_auth');
    if ($ep === null || strlen($ep) < 10 || !$p || !$au) fail('Invalid subscription');
    $h = hash('sha256', $ep);
    if (val('SELECT 1 FROM push_dead_endpoints WHERE endpoint_hash = ?', [$h])) fail('push_endpoint_expired: this device needs a fresh notification registration', 'PT410');
    tx(function () use ($uid, $ep, $p, $au, $h, $a) {
        q('DELETE FROM push_subscriptions WHERE endpoint_hash = ?', [$h]);
        q('INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, endpoint_hash) VALUES (?,?,?,?,?,?,?,?)', [uuid4(), $uid, $ep, $p, $au, a_str($a, 'p_user_agent'), now_sql(), $h]);
    });
    return null;
}

function rpc_upsert_recurring(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!is_uuid($room) || !is_room_admin($room, $uid)) fail('Only admins can manage recurring expenses', '42501');
    $paid = a_str($a, 'p_paid_by'); $amt = a_num($a, 'p_amount'); $desc = a_str($a, 'p_description'); $cat = a_str($a, 'p_category');
    if (!$paid) fail('Payer is required');
    if ($amt === null || $amt <= 0) fail('Amount must be greater than zero');
    if ($desc === null || mb_strlen(trim($desc)) < 1) fail('Description is required');
    if ($cat === null || mb_strlen(trim($cat)) < 1) fail('Category is required');
    $ids = $a['p_split_user_ids'] ?? null;
    $idsJson = is_array($ids) ? json_encode(array_values($ids)) : null;
    $day = isset($a['p_day_of_month']) ? (int) $a['p_day_of_month'] : 1;
    $active = array_key_exists('p_active', $a) && $a['p_active'] !== null ? (int) (bool) $a['p_active'] : 1;
    $id = a_str($a, 'p_id');
    if ($id) {
        q('UPDATE room_recurring SET description=?, amount=?, category=?, paid_by=?, split_user_ids=?, day_of_month=?, active=? WHERE id=? AND room_id=?', [trim($desc), money2($amt), $cat, $paid, $idsJson, $day, $active, $id, $room]);
    } else {
        $id = uuid4();
        q('INSERT INTO room_recurring (id, room_id, description, amount, category, paid_by, split_user_ids, day_of_month, active, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [$id, $room, trim($desc), money2($amt), $cat, $paid, $idsJson, $day, $active, $uid, now_sql()]);
    }
    return cast_row('room_recurring', row('SELECT * FROM room_recurring WHERE id = ?', [$id]));
}

function rpc_upsert_split_preset(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!is_uuid($room) || !is_room_member($room, $uid)) fail('You are not a member of this room', '42501');
    $mem = $a['p_members'] ?? null;
    if (!is_array($mem) || !count($mem)) fail('Select at least one member for this preset');
    foreach ($mem as $m) if (!is_uuid($m) || !is_room_member($room, $m)) fail('Preset members must belong to the room', '42501');
    $name = trim((string) ($a['p_name'] ?? '')); $cat = trim((string) ($a['p_category'] ?? '')); $cat = $cat === '' ? null : $cat;
    $id = a_str($a, 'p_id');
    if ($id) {
        $n = q('UPDATE split_presets SET name=?, members=?, category=? WHERE id=? AND room_id=?', [$name, json_encode(array_values($mem)), $cat, $id, $room])->rowCount();
        if ($n < 1 && !row('SELECT 1 FROM split_presets WHERE id=? AND room_id=?', [$id, $room])) fail('Preset not found', 'P0002');
    } else {
        $id = uuid4();
        q('INSERT INTO split_presets (id, room_id, name, category, members, created_by, created_at) VALUES (?,?,?,?,?,?,?)', [$id, $room, $name, $cat, json_encode(array_values($mem)), $uid, now_sql()]);
    }
    return cast_row('split_presets', row('SELECT * FROM split_presets WHERE id = ?', [$id]));
}

function rpc_get_app_state(array $a) {
    $uid = require_uid();
    $month = a_str($a, 'p_month') ?: (new DateTimeImmutable('now', ist_tz()))->format('Y-m');
    if (!valid_month($month)) fail('Invalid month');
    [$startD, $endD] = month_bounds($month);
    $vRoom = a_str($a, 'p_room_id');
    $roomType = null; $roomStart = null; $roomEnd = null; $roomCreated = null; $periodKind = 'month';
    if ($vRoom) {
        $r = row('SELECT ro.type, ro.start_date, ro.end_date, ro.created_at FROM room_members rm JOIN rooms ro ON ro.id = rm.room_id WHERE rm.user_id = ? AND rm.room_id = ?', [$uid, $vRoom]);
        if ($r) { $roomType = $r['type']; $roomStart = $r['start_date']; $roomEnd = $r['end_date']; $roomCreated = $r['created_at']; }
    }
    $rooms = [];
    foreach (rows('SELECT rm.room_id AS id, rm.role, rm.joined_at, ro.name, ro.code, ro.owner_id, ro.created_at, ro.description, ro.currency, ro.monthly_budget_limit, ro.default_split_method, ro.categories, ro.members_can_add_expenses, ro.require_join_approval, ro.type, ro.start_date, ro.end_date, ro.archived_at FROM room_members rm JOIN rooms ro ON ro.id = rm.room_id WHERE rm.user_id = ? ORDER BY rm.joined_at DESC', [$uid]) as $r) {
        $trip = ($r['type'] ?: 'home') === 'trip';
        $s = $trip ? ($r['start_date'] ?: ist_date_of($r['created_at'])) : $startD;
        $e = $trip ? ($r['end_date'] ?: ist_today()) : $endD;
        $r['net'] = user_room_net($r['id'], $uid, $s, $e);
        $rooms[] = $r;
    }
    $mapRoom = function (array $r): array {
        $o = [];
        foreach ($r as $k => $v) {
            if (in_array($k, ['joined_at', 'created_at', 'archived_at'], true)) $o[$k] = jtime($v);
            elseif ($k === 'categories') $o[$k] = json_decode((string) $v, true);
            elseif (in_array($k, ['members_can_add_expenses', 'require_join_approval'], true)) $o[$k] = (bool) $v;
            elseif ($k === 'monthly_budget_limit') $o[$k] = $v === null ? null : (float) $v;
            else $o[$k] = $v;
        }
        return $o;
    };
    $roomsJson = array_map($mapRoom, $rooms);
    if (!$vRoom) {
        foreach ($roomsJson as $r) if ($r['archived_at'] === null) { $vRoom = $r['id']; break; }
        if (!$vRoom && count($roomsJson)) $vRoom = $roomsJson[0]['id'];
        if ($vRoom) { $r = row('SELECT type, start_date, end_date, created_at FROM rooms WHERE id = ?', [$vRoom]); $roomType = $r['type']; $roomStart = $r['start_date']; $roomEnd = $r['end_date']; $roomCreated = $r['created_at']; }
    } elseif (!count(array_filter($roomsJson, fn($r) => $r['id'] === $vRoom))) { $vRoom = null; $roomType = null; }
    if (($roomType ?: 'home') === 'trip') {
        $startD = $roomStart ?: ($roomCreated ? ist_date_of($roomCreated) : $startD);
        $endD = $roomEnd ?: ist_today();
        $periodKind = 'trip';
    } elseif ($vRoom) {
        try { rpc_generate_recurring_for_month(['p_room_id' => $vRoom, 'p_month' => $month]); } catch (Throwable $e) {}
    }
    $pendingSql = "SELECT s.*, e.id AS e_id FROM expense_splits s JOIN room_expenses e ON e.id = s.expense_id WHERE s.user_id = ? AND s.status = 'pending'" . ($vRoom ? ' AND e.room_id = ?' : '') . ' ORDER BY e.date DESC, e.created_at DESC';
    $pending = [];
    foreach (rows($pendingSql, $vRoom ? [$uid, $vRoom] : [$uid]) as $s) {
        $eid = $s['e_id']; unset($s['e_id']);
        $o = cast_row('expense_splits', $s);
        $o['expense'] = cast_row('room_expenses', row('SELECT * FROM room_expenses WHERE id = ?', [$eid]));
        $pending[] = $o;
    }
    $prof = cast_row('profiles', row('SELECT * FROM profiles WHERE id = ?', [$uid]));
    $res = [
        'profile' => $prof, 'rooms' => $roomsJson, 'room_id' => $vRoom, 'month' => $month,
        'period' => ['kind' => $periodKind, 'start' => $startD, 'end' => $endD],
        'unread' => (int) val('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read_at IS NULL', [$uid]),
        'pending' => $pending, 'invites' => rpc_list_my_invites([]),
    ];
    if ($vRoom) {
        $res['members'] = array_map(function ($m) { $m['joined_at'] = jtime($m['joined_at']); $m['display_name'] = $m['display_name'] ?? 'Member'; return $m; },
            rows("SELECT rm.user_id AS id, COALESCE(pr.display_name,'Member') AS display_name, pr.avatar_url, pr.phone, pr.upi_id, rm.role, rm.joined_at FROM room_members rm LEFT JOIN profiles pr ON pr.id = rm.user_id WHERE rm.room_id = ? ORDER BY rm.joined_at", [$vRoom]));
        $res['expenses'] = cast_rows('room_expenses', rows('SELECT * FROM room_expenses WHERE room_id = ? AND date BETWEEN ? AND ? ORDER BY date DESC, created_at DESC', [$vRoom, $startD, $endD]));
        $res['splits'] = cast_rows('expense_splits', rows('SELECT s.* FROM expense_splits s WHERE s.expense_id IN (SELECT id FROM room_expenses WHERE room_id = ? AND date BETWEEN ? AND ?)', [$vRoom, $startD, $endD]));
        $res['settlements'] = cast_rows('settlements', rows('SELECT * FROM settlements WHERE room_id = ? AND date BETWEEN ? AND ? ORDER BY date DESC', [$vRoom, $startD, $endD]));
        $res['category_budgets'] = cast_rows('room_category_budgets', rows('SELECT * FROM room_category_budgets WHERE room_id = ?', [$vRoom]));
        $res['join_requests'] = is_room_admin($vRoom, $uid) ? array_map(function ($j) { $j['created_at'] = jtime($j['created_at']); return $j; },
            rows("SELECT j.id, j.user_id, j.status, j.created_at, COALESCE(pr.display_name,'Someone') AS display_name FROM join_requests j LEFT JOIN profiles pr ON pr.id = j.user_id WHERE j.room_id = ? AND j.status = 'pending' ORDER BY j.created_at", [$vRoom])) : [];
        $res['presets'] = cast_rows('split_presets', rows('SELECT * FROM split_presets WHERE room_id = ? ORDER BY created_at', [$vRoom]));
        $sbm = [];
        foreach (rows("SELECT DATE_FORMAT(date, '%Y-%m') AS month, SUM(amount) AS total FROM room_expenses WHERE room_id = ? AND date >= DATE_SUB(?, INTERVAL 5 MONTH) AND date <= ? GROUP BY 1", [$vRoom, $startD, $endD]) as $r) $sbm[$r['month']] = (float) $r['total'];
        $res['spend_by_month'] = count($sbm) ? $sbm : new stdClass();
    }
    return $res;
}
