<?php
declare(strict_types=1);
/** Generic table endpoint (supabase-js from() equivalent) with RLS-equivalent read/write rules. */

function rls_read(string $t, string $uid, string $alias = 't'): array {
    $myRooms = "(SELECT room_id FROM room_members WHERE user_id = ?)";
    $adminRooms = "(SELECT room_id FROM room_members WHERE user_id = ? AND role IN ('owner','admin'))";
    switch ($t) {
        case 'profiles': return ["($alias.id = ? OR $alias.id IN (SELECT y.user_id FROM room_members x JOIN room_members y ON y.room_id = x.room_id WHERE x.user_id = ?))", [$uid, $uid]];
        case 'rooms': return ["$alias.id IN $myRooms", [$uid]];
        case 'room_members': case 'room_expenses': case 'settlements': case 'room_category_budgets': case 'room_recurring': case 'split_presets':
            return ["$alias.room_id IN $myRooms", [$uid]];
        case 'expense_splits': case 'expense_items':
            return ["$alias.expense_id IN (SELECT id FROM room_expenses WHERE room_id IN $myRooms)", [$uid]];
        case 'join_requests': return ["($alias.user_id = ? OR $alias.room_id IN $adminRooms)", [$uid, $uid]];
        case 'room_invites': return ["($alias.invited_by = ? OR $alias.invited_user = ? OR $alias.room_id IN $adminRooms)", [$uid, $uid, $uid]];
        case 'notifications': case 'transactions': case 'personal_category_budgets': case 'budgets': case 'categories': case 'push_subscriptions':
            return ["$alias.user_id = ?", [$uid]];
        case 'budget_alert_log': return ["($alias.user_id = ? OR ($alias.room_id IS NOT NULL AND $alias.room_id IN $myRooms))", [$uid, $uid]];
        case 'room_activity': return ["((($alias.room_id IS NOT NULL AND $alias.room_id IN $myRooms) OR ($alias.room_id IS NULL AND $alias.actor_id = ?)) AND (COALESCE($alias.action,'') NOT IN ('personal_added','personal_edited','personal_deleted') OR $alias.actor_id = ?))", [$uid, $uid, $uid]];
    }
    fail('Table not available', '42501');
}

const MB_EMBED_FK = ['rooms' => ['room_id', 'id'], 'profiles' => ['user_id', 'id'], 'room_expenses' => ['expense_id', 'id']];

function parse_select(string $sel, string $table): array {
    $cols = []; $embeds = [];
    $sel = trim($sel) === '' ? '*' : $sel;
    $depth = 0; $buf = ''; $parts = [];
    foreach (str_split($sel) as $ch) {
        if ($ch === '(') $depth++;
        if ($ch === ')') $depth--;
        if ($ch === ',' && $depth === 0) { $parts[] = $buf; $buf = ''; continue; }
        $buf .= $ch;
    }
    if (trim($buf) !== '') $parts[] = $buf;
    $map = schema_map()[$table];
    foreach ($parts as $p) {
        $p = trim($p);
        if (preg_match('/^([a-z_]+)(?:!\w+)?\s*\((.*)\)$/s', $p, $m)) { $embeds[$m[1]] = parse_select($m[2], $m[1])[0]; continue; }
        if ($p === '*') { foreach ($map as $c => $ty) if ($ty !== 'blob') $cols[] = $c; continue; }
        if (!isset($map[$p])) fail("Unknown column $p", '42703');
        $cols[] = $p;
    }
    return [$cols, $embeds];
}

function build_where(string $table, array $filters, array &$par): string {
    $map = schema_map()[$table]; $w = [];
    foreach ($filters as $f) {
        [$c, $op, $v] = [$f[0] ?? '', $f[1] ?? 'eq', $f[2] ?? null];
        if (!isset($map[$c])) fail("Unknown column $c", '42703');
        $col = "t.`$c`";
        $conv = function ($x) use ($map, $c) { if ($map[$c] === 'bool') return (int) (bool) $x; if ($map[$c] === 'ts' && is_string($x)) return ts_norm($x) ?? $x; if ($map[$c] === 'json') return json_encode($x); return $x; };
        switch ($op) {
            case 'eq': case 'neq': case 'gt': case 'gte': case 'lt': case 'lte':
                $sym = ['eq' => '=', 'neq' => '<>', 'gt' => '>', 'gte' => '>=', 'lt' => '<', 'lte' => '<='][$op];
                $w[] = "$col $sym ?"; $par[] = $conv($v); break;
            case 'is':
                if ($v === null || $v === 'null') $w[] = "$col IS NULL";
                elseif ($v === true || $v === 'true') $w[] = "$col = 1"; elseif ($v === false || $v === 'false') $w[] = "$col = 0";
                else fail('Bad is() value'); break;
            case 'not_is': $w[] = "$col IS NOT NULL"; break;
            case 'in':
                if (!is_array($v) || !count($v)) { $w[] = '1=0'; break; }
                $w[] = "$col IN (" . implode(',', array_fill(0, count($v), '?')) . ')';
                foreach ($v as $x) $par[] = $conv($x); break;
            case 'like': case 'ilike': $w[] = "$col LIKE ?"; $par[] = (string) $v; break;
            default: fail("Unsupported filter $op");
        }
    }
    return $w ? implode(' AND ', $w) : '1=1';
}

function table_request(string $table, array $b) {
    $uid = require_uid();
    if (!isset(schema_map()[$table]) || str_starts_with($table, 'app_') || $table === 'storage_objects') fail('Table not available', '42501');
    $op = $b['op'] ?? 'select';
    $filters = is_array($b['filters'] ?? null) ? $b['filters'] : [];
    if ($op === 'select') return table_select($table, $uid, $b, $filters);
    return tx(fn() => table_write($table, $uid, $op, $b, $filters));
}

function table_select(string $table, string $uid, array $b, array $filters, ?array $onlyIdsFilter = null) {
    [$cols, $embeds] = parse_select((string) ($b['select'] ?? '*'), $table);
    $par = [];
    [$rls, $rp] = rls_read($table, $uid);
    $where = build_where($table, $filters, $par);
    $params = array_merge($rp, $par);
    $count = null;
    if (!empty($b['count'])) $count = (int) val("SELECT COUNT(*) FROM `$table` t WHERE $rls AND $where", $params);
    if (!empty($b['head'])) return ['data' => null, 'count' => $count];
    $selCols = $cols;
    foreach ($embeds as $et => $_) { $fk = MB_EMBED_FK[$et][0] ?? null; if (!$fk || !isset(schema_map()[$table][$fk])) fail("Cannot embed $et"); if (!in_array($fk, $selCols, true)) $selCols[] = $fk; }
    $sql = 'SELECT ' . ($selCols ? implode(',', array_map(fn($c) => "t.`$c`", array_unique($selCols))) : '1') . " FROM `$table` t WHERE $rls AND $where";
    $ord = [];
    foreach ((array) ($b['order'] ?? []) as $o) { $c = $o[0] ?? ''; if (!isset(schema_map()[$table][$c])) fail("Unknown column $c", '42703'); $ord[] = "t.`$c` " . (($o[1] ?? true) ? 'ASC' : 'DESC'); }
    if ($ord) $sql .= ' ORDER BY ' . implode(',', $ord);
    $lim = isset($b['limit']) ? max(0, min((int) $b['limit'], 5000)) : 5000;
    $off = isset($b['offset']) ? max(0, (int) $b['offset']) : 0;
    $sql .= " LIMIT $lim OFFSET $off";
    $rs = cast_rows($table, rows($sql, $params));
    foreach ($embeds as $et => $ecols) {
        $fk = MB_EMBED_FK[$et][0];
        $ids = array_values(array_unique(array_filter(array_column($rs, $fk))));
        $byId = [];
        if ($ids) {
            [$erls, $erp] = rls_read($et, $uid);
            $ec = array_unique(array_merge(['id'], $ecols));
            $erows = cast_rows($et, rows('SELECT ' . implode(',', array_map(fn($c) => "t.`$c`", $ec)) . " FROM `$et` t WHERE $erls AND t.id IN (" . implode(',', array_fill(0, count($ids), '?')) . ')', array_merge($erp, $ids)));
            foreach ($erows as $er) { $byId[$er['id']] = in_array('id', $ecols, true) ? $er : array_diff_key($er, ['id' => 1]); }
        }
        foreach ($rs as &$r) { $r[$et] = $byId[$r[$fk]] ?? null; if (!in_array($fk, $cols, true)) unset($r[$fk]); }
        unset($r);
    }
    return ['data' => $rs, 'count' => $count];
}

const MB_WRITE_RULES = [
    'transactions' => ['owner' => 'user_id', 'ops' => ['insert', 'update', 'delete'], 'cols' => ['id', 'type', 'amount', 'category', 'date', 'note']],
    'profiles' => ['owner' => 'id', 'ops' => ['insert', 'update'], 'cols' => ['display_name', 'currency', 'personal_budget_limit', 'phone', 'upi_id', 'avatar_url']],
    'personal_category_budgets' => ['owner' => 'user_id', 'ops' => ['insert', 'delete', 'upsert'], 'cols' => ['category', 'limit_amount']],
    'notifications' => ['owner' => 'user_id', 'ops' => ['update'], 'cols' => ['read_at']],
    'push_subscriptions' => ['owner' => 'user_id', 'ops' => ['delete'], 'cols' => []],
    'budgets' => ['owner' => 'user_id', 'ops' => ['insert', 'update', 'delete', 'upsert'], 'cols' => ['month', 'category', 'limit_amount']],
    'categories' => ['owner' => 'user_id', 'ops' => ['insert', 'update', 'delete'], 'cols' => ['id', 'name', 'type', 'color']],
];

function db_value(string $table, string $c, $v) {
    $ty = schema_map()[$table][$c];
    if ($v === null) return null;
    switch ($ty) {
        case 'bool': return (int) (bool) $v;
        case 'int': return (int) $v;
        case 'num': if (!is_numeric($v)) fail("Invalid number for $c"); return (string) $v;
        case 'json': return json_encode($v, JSON_UNESCAPED_UNICODE);
        case 'ts': return ts_norm((string) $v) ?? fail("Invalid timestamp for $c");
        case 'date': if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', substr((string) $v, 0, 10))) fail("Invalid date for $c", '22007'); return substr((string) $v, 0, 10);
        case 'uuid': if (!is_uuid($v)) fail("Invalid id for $c", '22P02'); return $v;
        default: return (string) $v;
    }
}

function table_write(string $table, string $uid, string $op, array $b, array $filters) {
    $rule = MB_WRITE_RULES[$table] ?? null;
    if (!$rule || !in_array($op, $rule['ops'], true)) fail('new row violates row-level security policy', '42501');
    $owner = $rule['owner'];
    $map = schema_map()[$table];
    $before = []; $after = [];
    if ($op === 'insert' || $op === 'upsert') {
        $vals = $b['values'] ?? [];
        if (!array_is_list($vals)) $vals = [$vals];
        $ids = [];
        foreach ($vals as $v) {
            if (!is_array($v)) fail('Invalid row');
            if (isset($v[$owner]) && $v[$owner] !== $uid) fail('new row violates row-level security policy', '42501');
            $row = [$owner => $uid];
            foreach ($v as $c => $x) { if ($c === $owner) continue; if (!in_array($c, $rule['cols'], true)) fail("Column $c cannot be written", '42501'); $row[$c] = db_value($table, $c, $x); }
            if (isset($map['id']) && $owner !== 'id' && empty($row['id'])) $row['id'] = uuid4();
            if (isset($map['created_at'])) $row['created_at'] = now_sql();
            if ($table === 'profiles' && !isset($row['display_name'])) $row['display_name'] = 'You';
            $c = array_keys($row);
            $sql = ($op === 'upsert' ? 'REPLACE' : 'INSERT') . " INTO `$table` (" . implode(',', array_map(fn($x) => "`$x`", $c)) . ') VALUES (' . implode(',', array_fill(0, count($c), '?')) . ')';
            try { q($sql, array_values($row)); } catch (PDOException $e) { if (($e->errorInfo[1] ?? 0) == 1062) fail('duplicate key value violates unique constraint', '23505'); throw $e; }
            $after[] = $row;
        }
    } else {
        if (!$filters) fail('UPDATE/DELETE requires a filter');
        $par = [];
        $where = build_where($table, $filters, $par) . " AND t.`$owner` = ?";
        $par[] = $uid;
        $before = rows("SELECT * FROM `$table` t WHERE $where", $par);
        if ($op === 'delete') {
            q("DELETE t FROM `$table` t WHERE $where", $par);
        } else {
            $set = []; $sp = [];
            foreach ((array) ($b['values'] ?? []) as $c => $x) { if (!in_array($c, $rule['cols'], true) || $c === 'id') fail("Column $c cannot be written", '42501'); $set[] = "t.`$c` = ?"; $sp[] = db_value($table, $c, $x); }
            if ($set) q("UPDATE `$table` t SET " . implode(',', $set) . " WHERE $where", array_merge($sp, $par));
            $after = $before ? rows("SELECT * FROM `$table` t WHERE $where", $par) : [];
        }
    }
    // trigger equivalents for personal transactions
    if ($table === 'transactions') {
        $byId = []; foreach ($before as $r) $byId[$r['id']] = $r;
        $months = [];
        if ($op === 'insert') foreach ($after as $n) { log_activity(null, $uid, 'personal_added', 'personal', $n['id'], ['description' => $n['note'] ?? null, 'amount' => isset($n['amount']) ? (float) $n['amount'] : null, 'category' => $n['category'] ?? null, 'type' => $n['type'] ?? null]); $months[substr((string) $n['date'], 0, 7)] = 1; }
        if ($op === 'update') foreach ($after as $n) { $o = $byId[$n['id']] ?? $n; log_activity(null, $uid, 'personal_edited', 'personal', $n['id'], ['description' => $n['note'], 'amount' => (float) $n['amount'], 'category' => $n['category'], 'type' => $n['type'], 'before' => ['amount' => (float) $o['amount'], 'description' => $o['note'], 'category' => $o['category'], 'type' => $o['type']]]); $months[substr($n['date'], 0, 7)] = 1; $months[substr($o['date'], 0, 7)] = 1; }
        if ($op === 'delete') foreach ($before as $o) { log_activity(null, $uid, 'personal_deleted', 'personal', $o['id'], ['description' => $o['note'], 'amount' => (float) $o['amount'], 'category' => $o['category'], 'type' => $o['type']]); $months[substr($o['date'], 0, 7)] = 1; }
        foreach (array_keys($months) as $m) evaluate_personal_budgets($uid, $m);
    }
    if (!empty($b['returning']) && $op !== 'delete') {
        $key = isset($map['id']) ? 'id' : $owner;
        $ids = array_values(array_unique(array_column($after, $key)));
        if (!$ids) return ['data' => [], 'count' => null];
        $f = [[$key, 'in', $ids]];
        if ($key !== $owner) $f[] = [$owner, 'eq', $uid];
        return table_select($table, $uid, ['select' => $b['select'] ?? '*'], $f);
    }
    if (!empty($b['returning']) && $op === 'delete') return ['data' => cast_rows($table, $before), 'count' => null];
    return ['data' => null, 'count' => null];
}
