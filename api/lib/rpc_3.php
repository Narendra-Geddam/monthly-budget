<?php
declare(strict_types=1);
/** RPC ports, part 3 (settlements, members, invites, shares, room settings helpers). */

function rpc_record_settlement(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id'); $from = a_str($a, 'p_from'); $to = a_str($a, 'p_to');
    $amt = a_num($a, 'p_amount'); $date = a_date($a, 'p_date');
    if (!is_uuid($room) || !is_room_member($room, $uid)) fail('You are not a member of this room', '42501');
    if ($from === $to) fail('Choose two different people');
    if ($amt === null || $amt <= 0) fail('Enter an amount greater than zero');
    if (!is_uuid($from) || !is_uuid($to) || !is_room_member($room, $from) || !is_room_member($room, $to)) fail('Both people must be room members', '42501');
    if ($uid !== $from) fail('Only the person who is paying can mark this as paid', '42501');
    if (!$date) fail('Date is required');
    $note = trim((string) ($a['p_note'] ?? '')); $proof = trim((string) ($a['p_proof_path'] ?? ''));
    return tx(function () use ($room, $from, $to, $amt, $date, $note, $proof, $uid) {
        $id = uuid4();
        q("INSERT INTO settlements (id, room_id, from_user, to_user, amount, date, note, created_by, status, proof_path, created_at) VALUES (?,?,?,?,?,?,?,?, 'pending', ?, ?)",
            [$id, $room, $from, $to, money2($amt), $date, $note === '' ? null : $note, $uid, $proof === '' ? null : $proof, now_sql()]);
        $rec = row('SELECT * FROM settlements WHERE id = ?', [$id]);
        notify_user($to, $room, 'settlement_recorded', profile_first_name($from) . ' says the payment of ' . format_inr($amt) . ' is sent', "Tap Confirm once you've got it",
            'settle.html?sid=' . $id, $from, $id, ['amount' => $amt, 'from' => $from, 'to' => $to, 'settlement_id' => $id]);
        log_activity($room, $uid, 'settlement_recorded', 'settlement', $id, ['amount' => $amt, 'from' => $from, 'to' => $to, 'proof_path' => $rec['proof_path']]);
        return cast_row('settlements', $rec);
    });
}

function rpc_reject_join_request(array $a) {
    $uid = require_uid();
    $req = row('SELECT * FROM join_requests WHERE id = ?', [a_str($a, 'p_request_id')]);
    if (!$req) fail('Join request not found', 'P0002');
    if (!is_room_admin($req['room_id'], $uid)) fail('Only admins can reject join requests', '42501');
    if ($req['status'] !== 'pending') fail('This request has already been reviewed');
    tx(function () use ($req, $uid) {
        q("UPDATE join_requests SET status='rejected', responded_at=?, responded_by=? WHERE id=?", [now_sql(), $uid, $req['id']]);
        $rname = val('SELECT name FROM rooms WHERE id = ?', [$req['room_id']]);
        notify_user($req['user_id'], $req['room_id'], 'join_rejected', 'Your request to join ' . $rname . ' was declined', profile_name($uid) . ' declined your request to join.', 'dashboard.html');
        log_activity($req['room_id'], $uid, 'join_rejected', 'user', $req['user_id'], null);
    });
    return null;
}

function rpc_reject_settlement(array $a) {
    $uid = require_uid();
    $rec = row('SELECT * FROM settlements WHERE id = ?', [a_str($a, 'p_settlement_id')]);
    if (!$rec) fail('Settlement not found', 'P0002');
    if ($rec['status'] === 'rejected') return cast_row('settlements', $rec);
    if ($rec['status'] !== 'pending') fail('This payment is no longer waiting for confirmation');
    if ($rec['to_user'] !== $uid) fail('Only the person who should have received this payment can say it was not received', '42501');
    return tx(function () use ($rec, $uid) {
        q("UPDATE settlements SET status='rejected', rejected_at=?, rejected_by=? WHERE id=?", [now_sql(), $uid, $rec['id']]);
        $rec = row('SELECT * FROM settlements WHERE id = ?', [$rec['id']]);
        notify_user($rec['from_user'], $rec['room_id'], 'settlement_rejected', profile_first_name($uid) . ' says the payment of ' . format_inr($rec['amount']) . ' was not received',
            'You can mark it paid again if you still sent it.', 'settle.html?sid=' . $rec['id'], $uid, $rec['id'],
            ['amount' => (float) $rec['amount'], 'from' => $rec['from_user'], 'to' => $rec['to_user'], 'settlement_id' => $rec['id']]);
        log_activity($rec['room_id'], $uid, 'settlement_rejected', 'settlement', $rec['id'], ['amount' => (float) $rec['amount']]);
        return cast_row('settlements', $rec);
    });
}

function rpc_remove_member(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id'); $target = a_str($a, 'p_user_id');
    if (!is_uuid($room) || !is_room_admin($room, $uid)) fail('Only admins can remove members', '42501');
    if ($target === $uid) fail('Use leave room to remove yourself');
    $role = is_uuid($target) ? member_role($room, $target) : null;
    if ($role === null) fail('That person is not in this room', 'P0002');
    if ($role === 'owner') fail('The owner cannot be removed', '42501');
    tx(function () use ($room, $target, $uid) {
        q('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', [$room, $target]);
        $rname = val('SELECT name FROM rooms WHERE id = ?', [$room]);
        notify_user($target, $room, 'removed_from_room', 'You were removed from ' . $rname, profile_name($uid) . ' removed you from this room.', 'dashboard.html');
        log_activity($room, $uid, 'member_removed', 'user', $target, null);
    });
    return null;
}

function rpc_reset_room_code(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!is_uuid($room) || !is_room_admin($room, $uid)) fail('Only admins can reset the room code', '42501');
    for ($i = 1; ; $i++) {
        $code = random_room_code();
        try { q('UPDATE rooms SET code = ? WHERE id = ?', [$code, $room]); break; }
        catch (PDOException $e) { if (($e->errorInfo[1] ?? 0) != 1062 || $i > 12) throw new ApiErr('Could not generate a unique room code'); }
    }
    log_activity($room, $uid, 'code_reset', 'room', $room, null);
    return $code;
}

function rpc_invite_to_room(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!is_uuid($room) || !is_room_admin($room, $uid)) fail('Only admins can invite roommates', '42501');
    $email = strtolower(trim((string) ($a['p_email'] ?? '')));
    if (!preg_match('/^[^@\s]+@[^@\s]+\.[^@\s]+$/', $email)) fail('Enter a valid email address');
    rate_limit('invite:' . $uid, 30, 3600);
    $target = val('SELECT id FROM app_users WHERE LOWER(email) = ? LIMIT 1', [$email]);
    if (!$target) return ['status' => 'not_found', 'email' => $email];
    if (is_room_member($room, $target)) fail('That person is already in this room');
    return tx(function () use ($room, $email, $target, $uid) {
        $id = uuid4();
        q("INSERT INTO room_invites (id, room_id, email, invited_user, invited_by, status, created_at) VALUES (?,?,?,?,?,'pending',?)", [$id, $room, $email, $target, $uid, now_sql()]);
        $rname = val('SELECT name FROM rooms WHERE id = ?', [$room]);
        notify_user($target, $room, 'invite_received', 'You were invited to ' . $rname, profile_name($uid) . ' invited you to join this room.', 'dashboard.html');
        return ['status' => 'invited', 'id' => $id, 'email' => $email];
    });
}

function rpc_respond_to_invite(array $a) {
    $uid = require_uid();
    $myEmail = strtolower((string) val('SELECT email FROM app_users WHERE id = ?', [$uid]));
    $inv = row('SELECT * FROM room_invites WHERE id = ?', [a_str($a, 'p_invite_id')]);
    if (!$inv) fail('Invite not found', 'P0002');
    if ($inv['status'] !== 'pending') fail('This invite is no longer pending');
    if ($inv['invited_user'] !== $uid && strtolower($inv['email']) !== $myEmail) fail('This invite is not for you', '42501');
    if (empty($a['p_accept'])) {
        q("UPDATE room_invites SET status='declined', responded_at=? WHERE id=?", [now_sql(), $inv['id']]);
        return ['status' => 'declined'];
    }
    return tx(function () use ($inv, $uid) {
        q("INSERT IGNORE INTO room_members (room_id, user_id, role, joined_at) VALUES (?,?,'member',?)", [$inv['room_id'], $uid, now_sql()]);
        q("UPDATE room_invites SET status='accepted', responded_at=?, invited_user=? WHERE id=?", [now_sql(), $uid, $inv['id']]);
        $rec = row('SELECT * FROM rooms WHERE id = ?', [$inv['room_id']]);
        log_activity($inv['room_id'], $uid, 'member_joined', 'user', $uid, ['via' => 'invite']);
        notify_admins($inv['room_id'], 'invite_accepted', profile_name($uid) . ' accepted the invite to ' . $rec['name'], null, 'members.html', $uid);
        return ['id' => $rec['id'], 'name' => $rec['name'], 'code' => $rec['code'], 'status' => 'joined'];
    });
}

function rpc_respond_to_share(array $a) {
    $uid = require_uid();
    if (!array_key_exists('p_accept', $a) || $a['p_accept'] === null) fail('Acceptance is required');
    $accept = (bool) $a['p_accept']; $eid = a_str($a, 'p_expense_id');
    $room = expense_room_id($eid);
    if (!$room) fail('Expense not found', 'P0002');
    if (!is_room_member($room, $uid)) fail('You are not a member of this room', '42501');
    $desired = $accept ? 'accepted' : 'declined';
    $rec = row('SELECT * FROM expense_splits WHERE expense_id = ? AND user_id = ?', [$eid, $uid]);
    if (!$rec) fail('No share found for you on this expense', 'P0002');
    if ($rec['status'] === $desired) return cast_row('expense_splits', $rec);
    if ($rec['status'] !== 'pending') fail('This share was already responded to');
    return tx(function () use ($eid, $uid, $room, $accept, $desired) {
        $n = q("UPDATE expense_splits SET status=?, responded_at=? WHERE expense_id=? AND user_id=? AND status='pending'", [$desired, now_sql(), $eid, $uid])->rowCount();
        if ($n < 1) fail('No pending share found for you on this expense', 'P0002');
        $rec = row('SELECT * FROM expense_splits WHERE expense_id = ? AND user_id = ?', [$eid, $uid]);
        $exp = row('SELECT * FROM room_expenses WHERE id = ?', [$eid]);
        if (!$accept && $exp['created_by'] !== $uid) {
            notify_user($exp['created_by'], $room, 'share_declined', profile_first_name($uid) . ' declined a share of ' . $exp['description'], 'You can edit the split.', 'add-expense.html?id=' . $exp['id'], $uid, $exp['id'],
                ['expense_id' => $exp['id'], 'description' => $exp['description'], 'actor_id' => $uid]);
        }
        log_activity($room, $uid, $accept ? 'share_accepted' : 'share_declined', 'expense', $eid, ['description' => $exp['description'], 'category' => $exp['category'], 'amount' => (float) $exp['amount'], 'paid_by' => $exp['paid_by'], 'share_amount' => (float) $rec['share_amount'], 'accepted' => $accept]);
        return cast_row('expense_splits', $rec);
    });
}

function rpc_set_member_role(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id'); $target = a_str($a, 'p_user_id'); $role = a_str($a, 'p_role');
    if (!is_uuid($room) || !is_room_owner($room, $uid)) fail('Only the owner can change roles', '42501');
    if (!in_array($role, ['owner', 'admin', 'member'], true)) fail('Invalid role');
    if ($target === $uid && $role !== 'owner') fail('Transfer ownership before changing your own role', '42501');
    $cur = is_uuid($target) ? member_role($room, $target) : null;
    if ($cur === null) fail('That person is not in this room', 'P0002');
    tx(function () use ($room, $target, $role, $uid, $cur) {
        if ($role === 'owner') {
            q("UPDATE room_members SET role='admin' WHERE room_id=? AND user_id=?", [$room, $uid]);
            q("UPDATE room_members SET role='owner' WHERE room_id=? AND user_id=?", [$room, $target]);
            q('UPDATE rooms SET owner_id=? WHERE id=?', [$target, $room]);
        } else {
            if ($cur === 'owner') fail('Transfer ownership instead of demoting the owner', '42501');
            q('UPDATE room_members SET role=? WHERE room_id=? AND user_id=?', [$role, $room, $target]);
        }
        $rname = val('SELECT name FROM rooms WHERE id = ?', [$room]);
        notify_user($target, $room, 'role_changed', 'Your role in ' . $rname . ' is now ' . $role, profile_name($uid) . ' updated your role.', 'members.html');
        log_activity($room, $uid, 'role_changed', 'user', $target, ['role' => $role]);
    });
    return null;
}

function rpc_set_room_category_budgets(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!is_uuid($room) || !is_room_admin($room, $uid)) fail('Only admins can set category budgets', '42501');
    tx(function () use ($room, $a) {
        q('DELETE FROM room_category_budgets WHERE room_id = ?', [$room]);
        $b = $a['p_budgets'] ?? null;
        if (!is_array($b)) return;
        foreach ($b as $item) {
            $cat = trim((string) ($item['category'] ?? '')); $amt = isset($item['limit_amount']) && $item['limit_amount'] !== '' ? (float) $item['limit_amount'] : null;
            if ($cat !== '' && $amt !== null && $amt > 0) q('REPLACE INTO room_category_budgets (room_id, category, limit_amount) VALUES (?,?,?)', [$room, mb_substr($cat, 0, 100), money2($amt)]);
        }
        evaluate_room_budgets($room, gmdate('Y-m'));
    });
    return null;
}

function rpc_shares_room(array $a) { return shares_room((string) a_str($a, 'p_a'), (string) a_str($a, 'p_b')); }
