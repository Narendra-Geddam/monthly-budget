<?php
declare(strict_types=1);
/** RPC ports, part 1 (expenses, settlements, rooms, recurring, presets). Each rpc_* mirrors a plpgsql function. */

function a_str(array $a, string $k): ?string { return isset($a[$k]) && $a[$k] !== null ? (string) $a[$k] : null; }
function a_num(array $a, string $k): ?float { return isset($a[$k]) && $a[$k] !== null && $a[$k] !== '' ? (float) $a[$k] : null; }
function a_date(array $a, string $k): ?string {
    $v = a_str($a, $k);
    if ($v === null || $v === '') return null;
    if (!preg_match('/^\d{4}-\d{2}-\d{2}/', $v)) fail('Invalid date', '22007');
    $v = substr($v, 0, 10);
    if (!checkdate((int) substr($v, 5, 2), (int) substr($v, 8, 2), (int) substr($v, 0, 4))) fail('Invalid date', '22007');
    return $v;
}
function cents($v): int { return (int) round(((float) $v) * 100); }
function from_cents(int $c): float { return $c / 100; }

function rpc_splits_from_items($items, $tax, $tip): array {
    if (!is_array($items) || !array_is_list($items) || count($items) < 1) fail('Add at least one line item');
    $extra = (float) ($tax ?? 0) + (float) ($tip ?? 0);
    $shares = []; $itemsTotal = 0.0;
    foreach ($items as $item) {
        $amt = isset($item['amount']) ? (float) $item['amount'] : 0.0;
        if ($amt < 0) fail('Line amounts must be zero or more');
        $ids = $item['member_ids'] ?? $item['members'] ?? [];
        if (!is_array($ids) || !count($ids)) fail('Each line item needs at least one member');
        $ids = array_values($ids);
        $n = count($ids);
        foreach ($ids as $i) if (!is_uuid($i)) fail('Invalid member id');
        if ($amt > 0) {
            $itemsTotal += $amt;
            $c = cents($amt); $base = intdiv($c, $n); $rem = $c - $base * $n;
            foreach ($ids as $i => $mid) {
                $sub = $base + ($i === $n - 1 ? $rem : 0);
                $shares[$mid] = ($shares[$mid] ?? 0) + $sub; // cents
            }
        }
    }
    ksort($shares, SORT_STRING);
    $vals = array_map(fn($c) => $c / 100, $shares);
    if ($extra != 0 && $itemsTotal > 0) {
        $allocated = 0.0; $i = 0; $n = count($vals);
        foreach ($vals as $k => $v) {
            $i++;
            if ($i === $n) $addn = $extra - $allocated;
            else { $addn = round($extra * ($v / $itemsTotal), 2); $allocated += $addn; }
            $vals[$k] = $v + $addn;
        }
    }
    $out = [];
    foreach ($vals as $k => $v) $out[] = ['user_id' => $k, 'share_amount' => round($v, 2)];
    return $out;
}

function rpc_add_expense(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!is_uuid($room)) fail('Room not found', 'P0002');
    if (!is_room_member($room, $uid)) fail('You are not a member of this room', '42501');
    $r = row('SELECT * FROM rooms WHERE id = ?', [$room]);
    if (!$r) fail('Room not found', 'P0002');
    if (!(bool) $r['members_can_add_expenses'] && !is_room_admin($room, $uid)) fail('Only admins can add expenses in this room', '42501');
    $paidBy = a_str($a, 'p_paid_by');
    if (!$paidBy) fail('Payer is required');
    if (!is_room_member($room, $paidBy)) fail('Payer must be a room member', '42501');
    $desc = a_str($a, 'p_description');
    if ($desc === null || mb_strlen(trim($desc)) < 1) fail('Description is required');
    $cat = a_str($a, 'p_category');
    if ($cat === null || mb_strlen(trim($cat)) < 1) fail('Category is required');
    $date = a_date($a, 'p_date');
    if (!$date) fail('Date is required');
    $items = $a['p_items'] ?? null;
    $splits = $a['p_splits'] ?? null;
    $amount = a_num($a, 'p_amount');
    $tax = a_num($a, 'p_tax') ?? 0.0; $tip = a_num($a, 'p_tip') ?? 0.0;
    if ($items !== null) {
        $splits = rpc_splits_from_items($items, $tax, $tip);
        if ($amount === null || $amount == 0) { $amount = 0.0; foreach ($splits as $s) $amount += (float) $s['share_amount']; }
    }
    if (!is_array($splits) || !array_is_list($splits) || count($splits) < 1) fail('At least one split is required');
    $sum = 0.0;
    foreach ($splits as $s) {
        if (empty($s['user_id'])) fail('Each split needs a member');
        if (!is_uuid($s['user_id']) || !is_room_member($room, $s['user_id'])) fail('All participants must be room members', '42501');
        if ((float) ($s['share_amount'] ?? 0) < 0) fail('Share amounts must be zero or more');
        $sum += (float) $s['share_amount'];
    }
    if (abs($sum - (float) $amount) > 0.02) fail('Splits must add up to the expense amount');
    if ($amount === null || $amount <= 0) fail('Amount must be greater than zero');
    $id = uuid4(); $now = now_sql();
    $out = tx(function () use ($id, $room, $paidBy, $uid, $amount, $desc, $cat, $date, $a, $tax, $tip, $splits, $items, $now) {
        q('INSERT INTO room_expenses (id, room_id, paid_by, created_by, amount, description, category, date, created_at, receipt_path, original_amount, original_currency, fx_rate, tax_amount, tip_amount) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            [$id, $room, $paidBy, $uid, money2($amount), trim($desc), $cat, $date, $now,
             ($rp = a_str($a, 'p_receipt_path')) === '' ? null : $rp,
             ($oa = a_num($a, 'p_original_amount')) === null ? null : money2($oa),
             ($oc = a_str($a, 'p_original_currency')) === '' ? null : $oc,
             ($fx = a_num($a, 'p_fx_rate')) === null ? null : (string) $fx, money2($tax), money2($tip)]);
        foreach ($splits as $s) {
            $mine = $s['user_id'] === $uid;
            q('INSERT INTO expense_splits (expense_id, user_id, share_amount, status, responded_at) VALUES (?,?,?,?,?)',
                [$id, $s['user_id'], money2(round((float) $s['share_amount'], 2)), $mine ? 'accepted' : 'pending', $mine ? $now : null]);
        }
        if ($items !== null) {
            foreach ($items as $line) {
                $iid = uuid4();
                q('INSERT INTO expense_items (id, expense_id, description, amount, sort_order) VALUES (?,?,?,?,?)', [$iid, $id, (string) ($line['description'] ?? ''), money2($line['amount'] ?? 0), (int) ($line['sort_order'] ?? 0)]);
                foreach (($line['member_ids'] ?? $line['members'] ?? []) as $mid) q('INSERT IGNORE INTO expense_item_shares (item_id, user_id) VALUES (?,?)', [$iid, $mid]);
            }
        }
        $rec = row('SELECT * FROM room_expenses WHERE id = ?', [$id]);
        foreach ($splits as $s) {
            if ($s['user_id'] === $uid) continue;
            notify_user($s['user_id'], $room, 'share_request',
                profile_first_name($uid) . ' added ' . $rec['description'] . ' ' . format_inr($rec['amount']) . ', your share ' . format_inr($s['share_amount']),
                'Tap Accept if this looks right.', 'requests.html?eid=' . $id, $uid, $id,
                ['expense_id' => $id, 'description' => $rec['description'], 'amount' => (float) $rec['amount'], 'share_amount' => (float) $s['share_amount'], 'actor_id' => $uid]);
        }
        $shares = new stdClass();
        foreach (rows('SELECT user_id, share_amount FROM expense_splits WHERE expense_id = ? ORDER BY user_id', [$id]) as $s) $shares->{$s['user_id']} = (float) $s['share_amount'];
        log_activity($room, $uid, 'expense_added', 'expense', $id, ['description' => $rec['description'], 'amount' => (float) $rec['amount'], 'category' => $rec['category'], 'paid_by' => $rec['paid_by'], 'shares' => $shares]);
        hook_room_expense_changed($room, $date);
        return cast_row('room_expenses', $rec);
    });
    return $out;
}

function rpc_approve_join_request(array $a) {
    $uid = require_uid();
    $req = row('SELECT * FROM join_requests WHERE id = ?', [a_str($a, 'p_request_id')]);
    if (!$req) fail('Join request not found', 'P0002');
    if (!is_room_admin($req['room_id'], $uid)) fail('Only admins can approve join requests', '42501');
    if ($req['status'] !== 'pending') fail('This request has already been reviewed');
    tx(function () use ($req, $uid) {
        q("INSERT IGNORE INTO room_members (room_id, user_id, role, joined_at) VALUES (?,?,'member',?)", [$req['room_id'], $req['user_id'], now_sql()]);
        q("UPDATE join_requests SET status='approved', responded_at=?, responded_by=? WHERE id=?", [now_sql(), $uid, $req['id']]);
        $rname = val('SELECT name FROM rooms WHERE id = ?', [$req['room_id']]);
        notify_user($req['user_id'], $req['room_id'], 'join_approved', 'You were added to ' . $rname, profile_name($uid) . ' approved your request to join.', 'dashboard.html');
        log_activity($req['room_id'], $uid, 'join_approved', 'user', $req['user_id'], null);
    });
    return null;
}

function rpc_archive_room(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id');
    if (!is_uuid($room) || !is_room_admin($room, $uid)) fail('Only admins can archive this room', '42501');
    $arch = array_key_exists('p_archived', $a) ? (bool) $a['p_archived'] : true;
    if ($arch) q('UPDATE rooms SET archived_at = COALESCE(archived_at, ?) WHERE id = ?', [now_sql(), $room]);
    else q('UPDATE rooms SET archived_at = NULL WHERE id = ?', [$room]);
    return cast_row('rooms', row('SELECT * FROM rooms WHERE id = ?', [$room]));
}

function rpc_confirm_settlement(array $a) {
    $uid = require_uid();
    $rec = row('SELECT * FROM settlements WHERE id = ?', [a_str($a, 'p_settlement_id')]);
    if (!$rec) fail('Settlement not found', 'P0002');
    if ($rec['status'] === 'confirmed') return cast_row('settlements', $rec);
    if ($rec['status'] === 'rejected') fail('This payment was marked as not received');
    if ($rec['status'] === 'voided') fail('This payment was undone');
    $force = !empty($a['p_force']);
    if ($rec['to_user'] === $uid) {} elseif ($force && is_room_admin($rec['room_id'], $uid)) {} else fail('Only the person who should receive this payment can confirm it', '42501');
    return tx(function () use ($rec, $uid, $force) {
        q("UPDATE settlements SET status='confirmed', confirmed_at=?, confirmed_by=? WHERE id=?", [now_sql(), $uid, $rec['id']]);
        $rec = row('SELECT * FROM settlements WHERE id = ?', [$rec['id']]);
        notify_user($rec['from_user'], $rec['room_id'], 'settlement_confirmed', profile_first_name($uid) . ' confirmed ' . format_inr($rec['amount']), 'It now counts toward balances.',
            'settle.html?sid=' . $rec['id'], $uid, $rec['id'], ['amount' => (float) $rec['amount'], 'from' => $rec['from_user'], 'to' => $rec['to_user'], 'settlement_id' => $rec['id']]);
        log_activity($rec['room_id'], $uid, 'settlement_confirmed', 'settlement', $rec['id'], ['amount' => (float) $rec['amount'], 'forced' => $force && $rec['to_user'] !== $uid]);
        return cast_row('settlements', $rec);
    });
}

function rpc_create_room(array $a) {
    $uid = require_uid();
    $kind = strtolower(trim((string) ($a['p_type'] ?? '')) ?: 'home');
    $name = trim((string) ($a['p_name'] ?? ''));
    if (!in_array($kind, ['home', 'friends', 'trip', 'other'], true)) fail('Choose Home, Friends, Trip, or Other');
    if (mb_strlen($name) < 1) fail('Give this group a name');
    $sd = a_date($a, 'p_start_date'); $ed = a_date($a, 'p_end_date');
    if ($kind === 'trip' && $sd && $ed && $ed < $sd) fail('Trip end date must be on or after the start date');
    return tx(function () use ($uid, $kind, $name, $sd, $ed) {
        do { $code = random_room_code(); } while (val('SELECT 1 FROM rooms WHERE code = ?', [$code]));
        $id = uuid4();
        q("INSERT INTO rooms (id, name, code, owner_id, require_join_approval, members_can_add_expenses, currency, type, start_date, end_date, categories, created_at) VALUES (?,?,?,?,1,1,'INR',?,?,?,?,?)",
            [$id, mb_substr($name, 0, 120), $code, $uid, $kind, $sd, $ed, json_encode(default_categories()), now_sql()]);
        q("INSERT INTO room_members (room_id, user_id, role, joined_at) VALUES (?,?,'owner',?)", [$id, $uid, now_sql()]);
        return cast_row('rooms', row('SELECT * FROM rooms WHERE id = ?', [$id]));
    });
}

function rpc_delete_expense(array $a) {
    $uid = require_uid();
    $rec = row('SELECT * FROM room_expenses WHERE id = ?', [a_str($a, 'p_expense_id')]);
    if (!$rec) fail('Expense not found', 'P0002');
    if ($rec['created_by'] !== $uid && !is_room_admin($rec['room_id'], $uid)) fail('Only the person who added this expense or an admin can delete it', '42501');
    tx(function () use ($rec, $uid) {
        foreach (rows('SELECT user_id FROM expense_splits WHERE expense_id = ? AND user_id <> ?', [$rec['id'], $uid]) as $s) {
            notify_user($s['user_id'], $rec['room_id'], 'expense_deleted', 'An expense that included you was deleted', $rec['description'] . ' was deleted by ' . profile_name($uid) . '.', 'expenses.html');
        }
        q('DELETE FROM expense_item_shares WHERE item_id IN (SELECT id FROM expense_items WHERE expense_id = ?)', [$rec['id']]);
        q('DELETE FROM expense_items WHERE expense_id = ?', [$rec['id']]);
        q('DELETE FROM expense_splits WHERE expense_id = ?', [$rec['id']]);
        q('DELETE FROM room_expenses WHERE id = ?', [$rec['id']]);
        log_activity($rec['room_id'], $uid, 'expense_deleted', 'expense', $rec['id'], ['description' => $rec['description'], 'amount' => (float) $rec['amount']]);
        hook_room_expense_changed($rec['room_id'], substr($rec['date'], 0, 10));
    });
    return null;
}

function rpc_delete_my_account(array $a) {
    $uid = require_uid();
    tx(function () use ($uid) {
        q("DELETE FROM storage_objects WHERE bucket IN ('avatars','receipts') AND path LIKE ?", [$uid . '/%']);
        // Rooms owned by this user cascade; remove memberships and personal data explicitly.
        foreach (['push_subscriptions', 'notifications', 'personal_category_budgets', 'transactions', 'budgets', 'categories', 'room_members', 'join_requests', 'profiles', 'app_sessions', 'app_password_resets'] as $t) {
            $col = in_array($t, ['profiles'], true) ? 'id' : 'user_id';
            q("DELETE FROM `$t` WHERE `$col` = ?", [$uid]);
        }
        q('DELETE FROM app_users WHERE id = ?', [$uid]);
        purge_orphans();
    });
    return null;
}

function rpc_delete_push_subscription(array $a) {
    $uid = require_uid();
    $ep = a_str($a, 'p_endpoint');
    if ($ep === null) q('DELETE FROM push_subscriptions WHERE user_id = ?', [$uid]);
    else q('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint_hash = ?', [$uid, hash('sha256', $ep)]);
    return null;
}

function rpc_delete_recurring(array $a) {
    $uid = require_uid();
    $rec = row('SELECT * FROM room_recurring WHERE id = ?', [a_str($a, 'p_id')]);
    if (!$rec) fail('Recurring expense not found', 'P0002');
    if (!is_room_admin($rec['room_id'], $uid)) fail('Only admins can manage recurring expenses', '42501');
    q('DELETE FROM room_recurring WHERE id = ?', [$rec['id']]);
    return null;
}

function rpc_delete_split_preset(array $a) {
    $uid = require_uid();
    $rec = row('SELECT * FROM split_presets WHERE id = ?', [a_str($a, 'p_id')]);
    if (!$rec) return null;
    if (!is_room_member($rec['room_id'], $uid)) fail('You are not a member of this room', '42501');
    q('DELETE FROM split_presets WHERE id = ?', [$rec['id']]);
    return null;
}

function rpc_force_accept_share(array $a) {
    $uid = require_uid();
    $eid = a_str($a, 'p_expense_id'); $target = a_str($a, 'p_user_id');
    $room = expense_room_id($eid);
    if (!$room) fail('Expense not found', 'P0002');
    if (!is_room_admin($room, $uid)) fail('Only people who can manage the room can accept a share for someone else', '42501');
    return tx(function () use ($uid, $eid, $target, $room) {
        $n = q("UPDATE expense_splits SET status='accepted', responded_at=?, forced_by=?, forced_at=? WHERE expense_id=? AND user_id=? AND status IN ('pending','declined')", [now_sql(), $uid, now_sql(), $eid, $target])->rowCount();
        if ($n < 1) fail('No pending or declined share found for that member', 'P0002');
        $rec = row('SELECT * FROM expense_splits WHERE expense_id = ? AND user_id = ?', [$eid, $target]);
        $exp = row('SELECT * FROM room_expenses WHERE id = ?', [$eid]);
        if ($uid !== $target) {
            $fn = profile_first_name($uid);
            notify_user($target, $room, 'share_force_accepted', $fn . ' accepted your ' . $exp['description'] . ' share for you', $fn . ' accepted your ' . $exp['description'] . ' share for you', 'my-share.html', $uid, $exp['id'],
                ['expense_id' => $exp['id'], 'description' => $exp['description'], 'amount' => (float) $exp['amount'], 'share_amount' => (float) $rec['share_amount'], 'actor_id' => $uid]);
        }
        log_activity($room, $uid, 'share_forced', 'expense', $eid, ['user_id' => $target, 'description' => $exp['description']]);
        return cast_row('expense_splits', $rec);
    });
}

function rpc_generate_recurring_for_month(array $a) {
    $uid = require_uid();
    $room = a_str($a, 'p_room_id'); $month = a_str($a, 'p_month');
    if (!is_uuid($room) || !is_room_member($room, $uid)) fail('You are not a member of this room', '42501');
    if (!valid_month($month)) fail('Invalid month');
    [$ms, $me] = month_bounds($month);
    $lastDay = (int) substr($me, 8, 2);
    $created = 0;
    foreach (rows('SELECT * FROM room_recurring WHERE room_id = ? AND active = 1', [$room]) as $rec) {
        if (val('SELECT 1 FROM room_expenses WHERE room_id = ? AND recurring_id = ? AND date >= ? AND date <= ? LIMIT 1', [$room, $rec['id'], $ms, $me])) continue;
        $day = min((int) $rec['day_of_month'], $lastDay);
        $date = sprintf('%s-%02d', $month, $day);
        $ids = $rec['split_user_ids'] ? json_decode($rec['split_user_ids'], true) : [];
        if (!is_array($ids) || !count($ids)) $ids = array_column(rows('SELECT user_id FROM room_members WHERE room_id = ?', [$room]), 'user_id');
        sort($ids, SORT_STRING);
        $n = count($ids); if ($n < 1) continue;
        $c = cents($rec['amount']); $base = intdiv($c, $n); $rem = $c % $n;
        tx(function () use ($room, $rec, $date, $ids, $n, $base, $rem) {
            $eid = uuid4();
            q('INSERT INTO room_expenses (id, room_id, paid_by, created_by, amount, description, category, date, recurring_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
                [$eid, $room, $rec['paid_by'], $rec['created_by'], $rec['amount'], $rec['description'], $rec['category'], $date, $rec['id'], now_sql()]);
            foreach ($ids as $i => $u) {
                $share = from_cents($base + ($i + 1 <= $rem ? 1 : 0));
                $mine = $u === $rec['paid_by'];
                q('INSERT INTO expense_splits (expense_id, user_id, share_amount, status, responded_at) VALUES (?,?,?,?,?)', [$eid, $u, money2($share), $mine ? 'accepted' : 'pending', $mine ? now_sql() : null]);
            }
            hook_room_expense_changed($room, $date);
        });
        $created++;
    }
    return $created;
}

function default_categories(): array {
    return ['Rent', 'Groceries', 'Electricity', 'Water', 'Internet', 'Gas', 'Food/Outing', 'Maid', 'Other'];
}
