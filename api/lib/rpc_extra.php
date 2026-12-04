<?php
declare(strict_types=1);
function rpc_evaluate_personal_budgets(array $a) { $uid = require_uid(); evaluate_personal_budgets($uid, a_str($a, 'p_month')); return null; }
function rpc_evaluate_room_budgets(array $a) {
    $uid = require_uid(); $room = a_str($a, 'p_room_id');
    if (!is_uuid($room) || !is_room_member($room, $uid)) fail('You are not a member of this room', '42501');
    evaluate_room_budgets($room, a_str($a, 'p_month'));
    return null;
}
