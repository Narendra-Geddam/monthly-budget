<?php
declare(strict_types=1);
/** RPC ports, part 4 (update_expense, profile, room settings, void_settlement). */

function rpc_update_expense(array $a) {
    $uid = require_uid();
    $eid = a_str($a, 'p_expense_id');
    $rec = is_uuid($eid) ? row('SELECT * FROM room_expenses WHERE id = ?', [$eid]) : null;
    if (!$rec) fail('Expense not found', 'P0002');
    $before = ['amount' => (float) $rec['amount'], 'description' => $rec['description'], 'category' => $rec['category']];
    if ($rec['created_by'] !== $uid && !is_room_admin($rec['room_id'], $uid)) fail('Only the person who added this expense or an admin can edit it', '42501');
    $paid = a_str($a, 'p_paid_by');
    if (!is_uuid($paid) || !is_room_member($rec['room_id'], $paid)) fail('Payer must be a room member', '42501');
    $splits = $a['p_splits'] ?? null;
    if (!is_array($splits) || !array_is_list($splits) || count($splits) < 1) fail('At least one split is required');
    $sum = 0.0;
    foreach ($splits as $s) {
        if (!is_uuid($s['user_id'] ?? null) || !is_room_member($rec['room_id'], $s['user_id'])) fail('All participants must be room members', '42501');
        $sum += (float) ($s['share_amount'] ?? 0);
    }
    $amount = a_num($a, 'p_amount');
    if ($amount === null || abs($sum - $amount) > 0.009) fail('Splits must add up to the expense amount');
    $desc = trim((string) ($a['p_description'] ?? '')); $cat = a_str($a, 'p_category'); $date = a_date($a, 'p_date');
    if ($desc === '' || !$cat || !$date) fail('Description, category and date are required');
    if ($amount <= 0) fail('Amount must be greater than zero');
    return tx(function () use ($uid, $eid, $rec, $before, $paid, $splits, $amount, $desc, $cat, $date) {
        $oldDate = substr($rec['date'], 0, 10);
        q('UPDATE room_expenses SET paid_by=?, amount=?, description=?, category=?, date=? WHERE id=?', [$paid, money2($amount), $desc, $cat, $date, $eid]);
        $rec = row('SELECT * FROM room_expenses WHERE id = ?', [$eid]);
        $old = [];
        foreach (rows('SELECT * FROM expense_splits WHERE expense_id = ?', [$eid]) as $o) $old[$o['user_id']] = $o;
        q('DELETE FROM expense_splits WHERE expense_id = ?', [$eid]);
        foreach ($splits as $s) {
            $u = $s['user_id']; $newAmt = round((float) $s['share_amount'], 2);
            if ($u === $uid) { $st = 'accepted'; $resp = now_sql(); }
            else {
                $p = $old[$u] ?? null;
                if ($p && $p['status'] === 'accepted' && abs((float) $p['share_amount'] - $newAmt) < 0.0001) { $st = 'accepted'; $resp = $p['responded_at']; }
                else { $st = 'pending'; $resp = null; }
            }
            q('INSERT INTO expense_splits (expense_id, user_id, share_amount, status, responded_at) VALUES (?,?,?,?,?)', [$eid, $u, money2($newAmt), $st, $resp]);
            if ($u !== $uid) notify_user($u, $rec['room_id'], 'expense_edited', profile_first_name($uid) . ' updated ' . $rec['description'], 'An expense that includes you was changed.', 'add-expense.html?id=' . $rec['id'], $uid, $rec['id'],
                ['expense_id' => $rec['id'], 'description' => $rec['description'], 'actor_id' => $uid]);
        }
        $shares = new stdClass();
        foreach (rows('SELECT user_id, share_amount FROM expense_splits WHERE expense_id = ? ORDER BY user_id', [$eid]) as $s) $shares->{$s['user_id']} = (float) $s['share_amount'];
        log_activity($rec['room_id'], $uid, 'expense_edited', 'expense', $rec['id'], ['description' => $rec['description'], 'amount' => (float) $rec['amount'], 'category' => $rec['category'], 'paid_by' => $rec['paid_by'], 'shares' => $shares, 'before' => $before]);
        hook_room_expense_changed($rec['room_id'], $date, $oldDate);
        return cast_row('room_expenses', $rec);
    });
}

function rpc_update_my_profile(array $a) {
    $uid = require_uid();
    $p = $a['p_patch'] ?? [];
    if (!is_array($p)) $p = [];
    $has = fn($k) => array_key_exists($k, $p);
    $nn = function ($v) { $v = trim((string) ($v ?? '')); return $v === '' ? null : $v; };
    $phone = $nn($p['phone'] ?? null); $upi = $nn($p['upi_id'] ?? null);
    if ($upi !== null && !preg_match('/^[A-Za-z0-9._-]{2,}@[A-Za-z][A-Za-z0-9.-]{1,}$/', $upi)) fail('Enter a valid UPI ID, like name@upi');
    $set = []; $par = [];
    if ($has('display_name')) { $set[] = 'display_name = ?'; $par[] = $nn($p['display_name']); }
    if ($has('currency')) { $set[] = 'currency = ?'; $par[] = $p['currency'] === null ? null : mb_substr((string) $p['currency'], 0, 8); }
    if ($has('phone')) { $set[] = 'phone = ?'; $par[] = $phone; }
    if ($has('upi_id')) { $set[] = 'upi_id = ?'; $par[] = $upi; }
    if ($has('avatar_url')) { $set[] = 'avatar_url = ?'; $par[] = $nn($p['avatar_url'] ?? null); }
    if ($set) { $par[] = $uid; q('UPDATE profiles SET ' . implode(', ', $set) . ' WHERE id = ?', $par); }
    $rec = row('SELECT * FROM profiles WHERE id = ?', [$uid]);
    if (!$rec) fail('Profile not found', 'P0002');
    return cast_row('profiles', $rec);
}

function rpc_update_room_settings(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!is_uuid($room) || !is_room_admin($room, $uid)) fail('Only people who can manage the room can change these settings', '42501');
    $s = $a['p_settings'] ?? [];
    if (!is_array($s)) $s = [];
    $has = fn($k) => array_key_exists($k, $s);
    $set = []; $par = [];
    $cats = null;
    if ($has('categories')) {
        $cats = [];
        foreach ((array) $s['categories'] as $c) { $c = trim((string) $c); if ($c !== '') $cats[] = $c; }
        if (!count($cats)) fail('Add at least one category');
    }
    $kind = null;
    if ($has('type')) {
        $kind = strtolower(trim((string) $s['type']));
        if (!in_array($kind, ['home', 'friends', 'trip', 'other'], true)) fail('Choose Home, Friends, Trip, or Other');
    }
    $dv = function ($k) use ($s) { $v = trim((string) ($s[$k] ?? '')); if ($v === '') return null; if (!preg_match('/^\d{4}-\d{2}-\d{2}/', $v)) fail('Invalid date', '22007'); return substr($v, 0, 10); };
    $sd = $has('start_date') ? $dv('start_date') : null; $ed = $has('end_date') ? $dv('end_date') : null;
    if ($sd && $ed && $ed < $sd) fail('Trip end date must be on or after the start date');
    if ($has('name')) { $n = trim((string) $s['name']); if ($n === '') fail('Give this group a name'); $set[] = 'name = ?'; $par[] = mb_substr($n, 0, 120); }
    if ($has('description')) { $d = trim((string) ($s['description'] ?? '')); $set[] = 'description = ?'; $par[] = $d === '' ? null : $d; }
    if ($has('currency')) { $set[] = 'currency = ?'; $par[] = mb_substr((string) $s['currency'], 0, 8); }
    if ($has('monthly_budget_limit')) { $v = $s['monthly_budget_limit']; $set[] = 'monthly_budget_limit = ?'; $par[] = ($v === null || $v === '') ? null : money2($v); }
    if ($has('default_split_method')) { if (!in_array($s['default_split_method'], ['equal_all', 'equal_selected', 'custom'], true)) fail('Invalid split method'); $set[] = 'default_split_method = ?'; $par[] = $s['default_split_method']; }
    if ($cats !== null) { $set[] = 'categories = ?'; $par[] = json_encode($cats, JSON_UNESCAPED_UNICODE); }
    if ($has('members_can_add_expenses')) { $set[] = 'members_can_add_expenses = ?'; $par[] = (int) filter_var($s['members_can_add_expenses'], FILTER_VALIDATE_BOOLEAN); }
    if ($has('require_join_approval')) { $set[] = 'require_join_approval = ?'; $par[] = (int) filter_var($s['require_join_approval'], FILTER_VALIDATE_BOOLEAN); }
    if ($kind !== null) { $set[] = 'type = ?'; $par[] = $kind; }
    if ($has('start_date')) { $set[] = 'start_date = ?'; $par[] = $sd; }
    if ($has('end_date')) { $set[] = 'end_date = ?'; $par[] = $ed; }
    if ($set) { $par[] = $room; q('UPDATE rooms SET ' . implode(', ', $set) . ' WHERE id = ?', $par); }
    log_activity($room, $uid, 'settings_updated', 'room', $room, $s);
    return cast_row('rooms', row('SELECT * FROM rooms WHERE id = ?', [$room]));
}

function rpc_void_settlement(array $a) {
    $uid = require_uid();
    $rec = row('SELECT * FROM settlements WHERE id = ?', [a_str($a, 'p_settlement_id')]);
    if (!$rec) fail('Settlement not found', 'P0002');
    if ($rec['status'] === 'voided') return cast_row('settlements', $rec);
    if ($rec['status'] !== 'confirmed') fail('Only a confirmed payment can be undone');
    if ($rec['from_user'] !== $uid && !is_room_admin($rec['room_id'], $uid)) fail('Only the person who sent this payment, or someone who can manage the room, can undo it', '42501');
    $ts = strtotime(($rec['confirmed_at'] ?? $rec['created_at']) . ' UTC');
    if ($ts && $ts < time() - 30 * 86400) fail('This payment can only be undone within 30 days of confirmation');
    return tx(function () use ($rec, $uid) {
        q("UPDATE settlements SET status='voided', voided_at=?, voided_by=? WHERE id=?", [now_sql(), $uid, $rec['id']]);
        $rec = row('SELECT * FROM settlements WHERE id = ?', [$rec['id']]);
        $amt = format_inr($rec['amount']); $af = profile_first_name($uid); $pf = profile_first_name($rec['from_user']);
        $titleRecv = $uid === $rec['from_user'] ? "$af undid the $amt payment to you" : "$af undid the $amt payment from $pf";
        $titlePay = "$af undid the $amt payment from $pf";
        $pl = ['amount' => (float) $rec['amount'], 'from' => $rec['from_user'], 'to' => $rec['to_user'], 'settlement_id' => $rec['id']];
        if ($rec['to_user'] !== $uid) notify_user($rec['to_user'], $rec['room_id'], 'settlement_voided', $titleRecv, 'It no longer counts toward balances.', 'settle.html?sid=' . $rec['id'], $uid, $rec['id'], $pl);
        if ($rec['from_user'] !== $uid) notify_user($rec['from_user'], $rec['room_id'], 'settlement_voided', $titlePay, 'It no longer counts toward balances.', 'settle.html?sid=' . $rec['id'], $uid, $rec['id'], $pl);
        log_activity($rec['room_id'], $uid, 'settlement_voided', 'settlement', $rec['id'], ['amount' => (float) $rec['amount'], 'from' => $rec['from_user'], 'to' => $rec['to_user']]);
        return cast_row('settlements', $rec);
    });
}
