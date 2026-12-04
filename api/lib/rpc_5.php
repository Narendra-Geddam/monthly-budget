<?php
declare(strict_types=1);
/** RPC ports, part 5: activity feed + activity detail. */

function ts_norm(?string $v): ?string {
    if ($v === null || $v === '') return null;
    try { return (new DateTimeImmutable($v, new DateTimeZone('UTC')))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d H:i:s.u'); }
    catch (Throwable $e) { return null; }
}
function dj($v) { return is_string($v) ? json_decode($v, true) : $v; }

function rpc_get_activity(array $a) {
    $uid = require_uid();
    $roomIds = $a['p_room_ids'] ?? null;
    $includePersonal = !array_key_exists('p_include_personal', $a) || $a['p_include_personal'] === null ? true : (bool) $a['p_include_personal'];
    $lim = max(1, min((int) ($a['p_limit'] ?? 30) ?: 30, 50));
    $kind = strtolower(trim((string) ($a['p_kind'] ?? '')) ?: 'mine');
    if ($kind === 'everyone') $kind = 'all';
    $cursor = ts_norm(a_str($a, 'p_cursor')); $cursorId = a_str($a, 'p_cursor_id');
    $person = a_str($a, 'p_person_id');
    $memberActions = ['room_created', 'member_joined', 'member_left', 'member_removed', 'role_changed', 'join_approved', 'join_rejected', 'code_reset', 'settings_updated'];
    $alertActions = ['budget_warning', 'budget_exceeded'];
    $personalActions = ['personal_added', 'personal_edited', 'personal_deleted'];

    $allowed = array_column(rows('SELECT room_id FROM room_members WHERE user_id = ?', [$uid]), 'room_id');
    if (is_array($roomIds)) $allowed = array_values(array_intersect($roomIds, $allowed));
    $allowedSet = array_flip($allowed);

    $sql = 'SELECT a.*, ro.name AS room_name, pr.display_name AS pr_name, pr.avatar_url AS actor_avatar FROM room_activity a LEFT JOIN rooms ro ON ro.id = a.room_id LEFT JOIN profiles pr ON pr.id = a.actor_id WHERE (a.actor_id = ? OR a.room_id IN (' . (count($allowed) ? implode(',', array_fill(0, count($allowed), '?')) : "''") . ')) ORDER BY a.created_at DESC LIMIT 6000';
    $all = rows($sql, array_merge([$uid], $allowed));

    $visible = [];
    foreach ($all as $r) {
        $isPersonal = in_array($r['action'], $personalActions, true);
        $ok = false;
        if ($isPersonal) $ok = $r['actor_id'] === $uid && $includePersonal && (!is_array($roomIds) || $r['room_id'] === null);
        elseif ($r['room_id'] !== null) $ok = isset($allowedSet[$r['room_id']]);
        else $ok = $r['actor_id'] === $uid && $includePersonal;
        if (!$ok) continue;
        $r['detail'] = dj($r['detail']);
        $r['ts'] = ts_norm($r['created_at']);
        $name = trim((string) $r['pr_name']);
        $r['actor_name'] = $name === '' ? 'Someone' : $name;
        $r['grp'] = (in_array($r['target_type'], ['expense', 'settlement', 'personal'], true) && $r['target_id'] !== null) ? $r['target_type'] . ':' . $r['target_id'] : 'event:' . $r['id'];
        $visible[] = $r;
    }
    // lookups
    $expIds = []; $setIds = [];
    foreach ($visible as $v) { if ($v['target_type'] === 'expense' && $v['target_id']) $expIds[$v['target_id']] = 1; if ($v['target_type'] === 'settlement' && $v['target_id']) $setIds[$v['target_id']] = 1; }
    $splitsBy = []; $expRows = []; $setRows = [];
    if ($expIds) {
        $in = implode(',', array_fill(0, count($expIds), '?'));
        foreach (rows("SELECT expense_id, user_id, share_amount, status FROM expense_splits WHERE expense_id IN ($in)", array_keys($expIds)) as $s) $splitsBy[$s['expense_id']][] = $s;
        foreach (rows("SELECT id, paid_by FROM room_expenses WHERE id IN ($in)", array_keys($expIds)) as $e) $expRows[$e['id']] = $e;
    }
    if ($setIds) {
        $in = implode(',', array_fill(0, count($setIds), '?'));
        foreach (rows("SELECT id, from_user, to_user, status, voided_at, confirmed_at FROM settlements WHERE id IN ($in)", array_keys($setIds)) as $s) $setRows[$s['id']] = $s;
    }
    $det = fn($v, $k) => is_array($v['detail']) && isset($v['detail'][$k]) ? (string) $v['detail'][$k] : null;
    $groups = [];
    foreach ($visible as $v) {
        $ph = $person;
        $tt = $v['target_type']; $tid = $v['target_id'];
        // my_share
        $myShare = null;
        if ($tt === 'expense') foreach ($splitsBy[$tid] ?? [] as $s) if ($s['user_id'] === $uid) { $myShare = (float) $s['share_amount']; break; }
        if ($myShare === null && is_array($v['detail']) && isset($v['detail']['shares'][$uid]) && $v['detail']['shares'][$uid] !== '') $myShare = (float) $v['detail']['shares'][$uid];
        if ($myShare === null && $det($v, 'share_amount') !== null && $det($v, 'share_amount') !== '') $myShare = (float) $det($v, 'share_amount');
        $v['my_share'] = $myShare;
        // involves_me
        $inv = $v['actor_id'] === $uid || $det($v, 'from') === $uid || $det($v, 'to') === $uid || $det($v, 'paid_by') === $uid || $det($v, 'user_id') === $uid || ($tt === 'user' && $tid === $uid);
        if (!$inv && $tt === 'expense') {
            foreach ($splitsBy[$tid] ?? [] as $s) if ($s['user_id'] === $uid) { $inv = true; break; }
            if (!$inv && isset($expRows[$tid]) && $expRows[$tid]['paid_by'] === $uid) $inv = true;
            if (!$inv && is_array($v['detail']) && isset($v['detail']['shares']) && is_array($v['detail']['shares']) && array_key_exists($uid, $v['detail']['shares'])) $inv = true;
        }
        if (!$inv && $tt === 'settlement' && isset($setRows[$tid]) && ($setRows[$tid]['from_user'] === $uid || $setRows[$tid]['to_user'] === $uid)) $inv = true;
        // matches_person
        $mp = true;
        if ($ph !== null) {
            $mp = $v['actor_id'] === $ph || ($tt === 'user' && $tid === $ph) || $det($v, 'from') === $ph || $det($v, 'to') === $ph || $det($v, 'paid_by') === $ph || $det($v, 'user_id') === $ph;
            $shareAct = in_array($v['action'], ['share_accepted', 'share_declined', 'share_forced'], true);
            if (!$mp && $tt === 'expense' && !$shareAct) foreach ($splitsBy[$tid] ?? [] as $s) if ($s['user_id'] === $ph) { $mp = true; break; }
            if (!$mp && $shareAct) { if ($tt === 'expense' && isset($expRows[$tid]) && $expRows[$tid]['paid_by'] === $ph) $mp = true; }
            if (!$mp && $tt === 'settlement' && isset($setRows[$tid]) && ($setRows[$tid]['from_user'] === $ph || $setRows[$tid]['to_user'] === $ph)) $mp = true;
        }
        $v['inv'] = $inv; $v['mp'] = $mp;
        $groups[$v['grp']][] = $v;
    }
    $cmp = fn($x, $y) => [$y['ts'], $y['id']] <=> [$x['ts'], $x['id']]; // desc
    $items = [];
    foreach ($groups as $g => $list) {
        usort($list, $cmp);
        $last = $list[0];
        $pickList = $list;
        usort($pickList, function ($x, $y) use ($cmp) {
            $rank = fn($v) => in_array($v['action'], ['expense_deleted', 'personal_deleted'], true) ? 0 : (in_array($v['action'], ['expense_added', 'expense_edited', 'personal_added', 'personal_edited', 'settlement_recorded'], true) ? 1 : 2);
            return [$rank($x)] <=> [$rank($y)] ?: $cmp($x, $y);
        });
        $pick = $pickList[0];
        $any = fn(callable $f) => count(array_filter($list, $f)) > 0;
        $involves = $any(fn($t) => $t['inv']); $matches = $any(fn($t) => $t['mp']);
        $isMember = $any(fn($t) => in_array($t['action'], $memberActions, true));
        $isAlert = $any(fn($t) => in_array($t['action'], $alertActions, true));
        $isExpense = $any(fn($t) => $t['target_type'] === 'expense' || str_starts_with($t['action'], 'expense_') || str_starts_with($t['action'], 'share_'));
        $isSett = $any(fn($t) => $t['target_type'] === 'settlement' || str_starts_with($t['action'], 'settlement_'));
        $isPersonal = $any(fn($t) => in_array($t['action'], $personalActions, true) || $t['target_type'] === 'personal');
        $isDeleted = $any(fn($t) => in_array($t['action'], ['expense_deleted', 'personal_deleted'], true));
        $evV = $any(fn($t) => $t['action'] === 'settlement_voided'); $evR = $any(fn($t) => $t['action'] === 'settlement_rejected'); $evC = $any(fn($t) => $t['action'] === 'settlement_confirmed');
        $pass = $kind === 'all' || ($kind === 'mine' && $involves) || ($kind === 'expenses' && ($isExpense || $isPersonal)) || ($kind === 'payments' && $isSett)
            || ($kind === 'shares' && $isExpense && $involves) || ($kind === 'members' && $isMember) || ($kind === 'alerts' && $isAlert);
        if (!$pass || !$matches) continue;
        if ($cursor !== null && !($last['ts'] < $cursor || ($cursorId !== null && $last['ts'] === $cursor && $last['id'] < $cursorId))) continue;
        // item_status
        $status = null; $tid = $pick['target_id'];
        if ($isDeleted) $status = 'deleted';
        elseif ($isSett) {
            $st = $setRows[$tid] ?? null;
            if ($st) {
                $s = (string) $st['status'];
                $status = ($st['voided_at'] !== null || in_array($s, ['voided', 'void'], true)) ? 'undone' : (in_array($s, ['rejected', 'declined'], true) ? 'rejected' : (($st['confirmed_at'] !== null || in_array($s, ['confirmed', 'received', 'completed'], true)) ? 'confirmed' : 'waiting'));
            } else $status = $evV ? 'undone' : ($evR ? 'rejected' : ($evC ? 'confirmed' : 'waiting'));
        } elseif ($isExpense) {
            $e = $expRows[$tid] ?? null;
            if ($e) {
                $sp = $splitsBy[$tid] ?? [];
                if (!count($sp)) $status = null;
                elseif (count(array_filter($sp, fn($s) => $s['user_id'] !== $e['paid_by'] && in_array($s['status'] ?: 'pending', ['pending', ''], true)))) $status = 'waiting';
                elseif (count(array_filter($sp, fn($s) => in_array($s['status'], ['declined', 'rejected'], true)))) $status = 'declined';
                else $status = 'accepted';
            }
        }
        $items[] = ['id' => $pick['id'], 'room_id' => $pick['room_id'], 'room_name' => $pick['room_name'], 'actor_id' => $pick['actor_id'], 'actor_name' => $pick['actor_name'], 'actor_avatar' => $pick['actor_avatar'],
            'action' => $pick['action'], 'target_type' => $pick['target_type'], 'target_id' => $pick['target_id'], 'detail' => $pick['detail'], 'created_at' => jtime($last['created_at']),
            'my_share' => $pick['my_share'], 'item_status' => $status, 'last_at' => jtime($last['created_at']), '_sort_ts' => $last['ts'], '_sort_id' => $pick['id']];
    }
    usort($items, fn($x, $y) => [$y['_sort_ts'], $y['_sort_id']] <=> [$x['_sort_ts'], $x['_sort_id']]);
    $items = array_slice($items, 0, $lim);
    foreach ($items as &$it) { unset($it['_sort_ts'], $it['_sort_id']); }
    return ['items' => $items, 'has_more' => count($items) === $lim];
}

function activity_history(string $where, array $par): array {
    $out = [];
    foreach (rows("SELECT a.id, a.action, a.actor_id, a.target_type, a.target_id, a.detail, a.created_at, pr.display_name AS pn, pr.avatar_url AS actor_avatar FROM room_activity a LEFT JOIN profiles pr ON pr.id = a.actor_id WHERE $where ORDER BY a.created_at, a.id", $par) as $r) {
        $n = trim((string) $r['pn']);
        $out[] = ['id' => $r['id'], 'action' => $r['action'], 'actor_id' => $r['actor_id'], 'target_type' => $r['target_type'], 'target_id' => $r['target_id'], 'detail' => dj($r['detail']),
            'created_at' => jtime($r['created_at']), 'actor_name' => $n === '' ? 'Someone' : $n, 'actor_avatar' => $r['actor_avatar']];
    }
    return $out;
}

function rpc_get_activity_detail(array $a) {
    $uid = require_uid();
    $kind = strtolower(trim((string) ($a['p_type'] ?? '')));
    $pid = a_str($a, 'p_id');
    if (!is_uuid($pid) || !in_array($kind, ['settlement', 'expense', 'personal', 'event'], true)) fail('Not found', 'P0002');
    $room = null; $sett = null; $exp = null; $act = null; $tx = null; $deleted = false; $leftover = null;
    if ($kind === 'settlement') { $sett = row('SELECT * FROM settlements WHERE id = ?', [$pid]); if (!$sett) fail('Not found', 'P0002'); $room = $sett['room_id']; }
    elseif ($kind === 'expense') {
        $exp = row('SELECT * FROM room_expenses WHERE id = ?', [$pid]);
        if (!$exp) {
            $deleted = true;
            $l = row("SELECT room_id, detail FROM room_activity WHERE target_type = 'expense' AND target_id = ? ORDER BY created_at DESC LIMIT 1", [$pid]);
            if (!$l || $l['room_id'] === null) fail('Not found', 'P0002');
            $room = $l['room_id']; $leftover = dj($l['detail']);
        } else $room = $exp['room_id'];
    } elseif ($kind === 'personal') {
        $tx = row('SELECT * FROM transactions WHERE id = ?', [$pid]);
        if (!$tx) {
            $act = row("SELECT * FROM room_activity WHERE target_type = 'personal' AND target_id = ? AND actor_id = ? ORDER BY created_at DESC LIMIT 1", [$pid, $uid]);
            if (!$act) fail('Not found', 'P0002');
            $leftover = dj($act['detail']);
        } elseif ($tx['user_id'] !== $uid) fail('Not allowed', '42501');
    } else {
        $act = row('SELECT * FROM room_activity WHERE id = ?', [$pid]);
        if (!$act) fail('Not found', 'P0002');
        if (in_array($act['action'], ['personal_added', 'personal_edited', 'personal_deleted'], true) || $act['target_type'] === 'personal') {
            if ($act['actor_id'] !== $uid) fail('Not allowed', '42501');
            $room = null;
        } else {
            $room = $act['room_id'];
            if ($room === null && $act['actor_id'] !== $uid) fail('Not allowed', '42501');
        }
    }
    $viewerRole = null; $isMgr = false; $roomJson = null; $members = [];
    if ($room !== null) {
        if (!is_room_member($room, $uid)) fail('Not allowed', '42501');
        $viewerRole = member_role($room, $uid); $isMgr = is_room_admin($room, $uid);
        $r = row('SELECT id, name, type FROM rooms WHERE id = ?', [$room]);
        $roomJson = $r ?: null;
        foreach (rows('SELECT p.id, p.display_name, p.avatar_url, rm.role FROM room_members rm JOIN profiles p ON p.id = rm.user_id WHERE rm.room_id = ? ORDER BY rm.joined_at', [$room]) as $m) {
            $n = trim((string) $m['display_name']); $m['display_name'] = $n === '' ? 'Member' : $n; $members[] = $m;
        }
    }
    if ($kind === 'settlement') {
        return ['type' => 'settlement', 'room' => $roomJson, 'viewer_role' => $viewerRole, 'is_manager' => $isMgr, 'settlement' => cast_row('settlements', $sett), 'members' => $members,
            'history' => activity_history("a.target_type = 'settlement' AND a.target_id = ? AND a.room_id = ?", [$pid, $room])];
    }
    if ($kind === 'expense') {
        $splits = []; $items = [];
        if (!$deleted) {
            $splits = cast_rows('expense_splits', rows('SELECT * FROM expense_splits WHERE expense_id = ? ORDER BY user_id', [$exp['id']]));
            foreach (rows('SELECT * FROM expense_items WHERE expense_id = ? ORDER BY sort_order, description', [$exp['id']]) as $i) {
                $mids = array_column(rows('SELECT user_id FROM expense_item_shares WHERE item_id = ?', [$i['id']]), 'user_id');
                $items[] = ['id' => $i['id'], 'description' => $i['description'], 'amount' => (float) $i['amount'], 'sort_order' => (int) $i['sort_order'], 'member_ids' => $mids];
            }
        }
        return ['type' => 'expense', 'deleted' => $deleted, 'room' => $roomJson, 'viewer_role' => $viewerRole, 'is_manager' => $isMgr, 'expense' => $deleted ? $leftover : cast_row('room_expenses', $exp),
            'splits' => $splits, 'items' => $items, 'members' => $members, 'history' => activity_history("a.target_type = 'expense' AND a.target_id = ? AND a.room_id = ?", [$pid, $room])];
    }
    if ($kind === 'personal') {
        return ['type' => 'personal', 'transaction' => $tx ? cast_row('transactions', $tx) : $leftover, 'history' => activity_history("a.target_type = 'personal' AND a.target_id = ? AND a.actor_id = ?", [$pid, $uid]), 'members' => []];
    }
    if ($act['target_type'] !== null && $act['target_id'] !== null && $room !== null) {
        $hist = activity_history('a.room_id = ? AND a.target_type = ? AND a.target_id = ?', [$room, $act['target_type'], $act['target_id']]);
    } else {
        $n = trim((string) val('SELECT display_name FROM profiles WHERE id = ?', [$act['actor_id']]));
        $hist = [['id' => $act['id'], 'action' => $act['action'], 'actor_id' => $act['actor_id'], 'target_type' => $act['target_type'], 'target_id' => $act['target_id'], 'detail' => dj($act['detail']), 'created_at' => jtime($act['created_at']),
            'actor_name' => $n === '' ? 'Someone' : $n, 'actor_avatar' => val('SELECT avatar_url FROM profiles WHERE id = ?', [$act['actor_id']])]];
    }
    return ['type' => 'event', 'room' => $roomJson, 'viewer_role' => $viewerRole, 'is_manager' => $isMgr,
        'event' => ['id' => $act['id'], 'action' => $act['action'], 'actor_id' => $act['actor_id'], 'target_type' => $act['target_type'], 'target_id' => $act['target_id'], 'detail' => dj($act['detail']), 'created_at' => jtime($act['created_at']), 'room_id' => $act['room_id']],
        'members' => $members, 'history' => $hist];
}
