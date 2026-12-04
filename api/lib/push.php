<?php
declare(strict_types=1);
/** Web Push delivery (replaces the send-push Edge Function). Uses minishlink/web-push from vendor/. */

function push_available(): bool {
    $a = __DIR__ . '/../vendor/autoload.php';
    if (!is_file($a)) return false;
    require_once $a;
    return class_exists('Minishlink\\WebPush\\WebPush') && cfg('VAPID_PUBLIC_KEY') && cfg('VAPID_PRIVATE_KEY');
}
function push_base(): string { return rtrim((string) cfg('PUBLIC_BASE', 'https://budget.audiobooknovels.in/'), '/') . '/'; }

/** Send one notification row to a user's subscriptions. Returns the summary array and logs the attempt. */
function push_send_note(array $note, int $attempt = 1, ?string $onlyEndpoint = null, bool $isTest = false): array {
    $userId = $note['user_id'];
    $subs = rows('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?', [$userId]);
    $logId = $note['id'] ?? null;
    $log = function (int $httpStatus, int $sent, int $attempted, int $stale, $results, ?string $detail = null) use ($note, $userId, $attempt) {
        q('INSERT INTO push_delivery_log (notification_id, user_id, attempt, http_status, sent, attempted, stale, results, detail, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
            [$note['id'] ?? null, $userId, $attempt, $httpStatus, $sent, $attempted, $stale, $results === null ? null : json_encode($results), $detail, now_sql()]);
    };
    if (!$subs) {
        if (!$isTest) $log(200, 0, 0, 0, null, 'no_subscription');
        return ['ok' => false, 'sent' => 0, 'results' => [], 'error' => 'No push subscription on this account. Enable notifications first.'];
    }
    if ($onlyEndpoint) {
        $subs = array_values(array_filter($subs, fn($s) => $s['endpoint'] === $onlyEndpoint));
        if (!$subs) return ['ok' => false, 'sent' => 0, 'results' => [], 'error' => 'This device is not registered for push. Re-enable notifications and try again.'];
    }
    if (!push_available()) {
        $log(-1, 0, 0, 0, null, 'push library or VAPID keys not configured');
        return ['ok' => false, 'sent' => 0, 'results' => [], 'error' => 'Push is not configured'];
    }
    $url = (string) ($note['link'] ?? '') ?: 'dashboard.html';
    if (!preg_match('#^https?:#i', $url) && $url[0] !== '/') $url = '/' . $url;
    if (!empty($note['id']) && strpos($url, 'n=') === false) $url .= (strpos($url, '?') !== false ? '&' : '?') . 'n=' . rawurlencode((string) $note['id']);
    $base = push_base();
    $payload = json_encode([
        'title' => $isTest ? (($note['title'] ?? '') ?: 'Test notification') : ($note['title'] ?? 'Monthly Budget'),
        'body' => $isTest ? (($note['body'] ?? '') ?: 'If you can see this, phone notifications are working.') : ($note['body'] ?? ''),
        'icon' => $base . 'icons/icon-192.png?v=30', 'badge' => $base . 'icons/badge-96.png?v=30',
        'tag' => !empty($note['id']) ? 'mb-' . $note['id'] : 'mb-' . ($note['type'] ?? 'note') . '-' . (int) (microtime(true) * 1000),
        'renotify' => true, 'silent' => false, 'vibrate' => [200, 100, 200], 'url' => $url, 'id' => $note['id'] ?? null,
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    $subject = (string) cfg('VAPID_SUBJECT', 'mailto:push@monthly-budget.app');
    if (stripos($subject, 'mailto:') !== 0 && stripos($subject, 'http') !== 0) $subject = 'mailto:' . $subject;
    $results = []; $stale = [];
    try {
        $wp = new Minishlink\WebPush\WebPush(['VAPID' => ['subject' => $subject, 'publicKey' => cfg('VAPID_PUBLIC_KEY'), 'privateKey' => cfg('VAPID_PRIVATE_KEY')]],
            ['TTL' => 43200, 'urgency' => 'high'], 20);
        $wp->setReuseVAPIDHeaders(true);
        foreach ($subs as $s) {
            $wp->queueNotification(Minishlink\WebPush\Subscription::create(['endpoint' => $s['endpoint'], 'publicKey' => $s['p256dh'], 'authToken' => $s['auth'], 'contentEncoding' => 'aes128gcm']), $payload);
        }
        foreach ($wp->flush() as $rep) {
            $ep = $rep->getEndpoint();
            $host = (string) parse_url($ep, PHP_URL_HOST);
            $resp = $rep->getResponse();
            $status = $resp ? $resp->getStatusCode() : 0;
            if ($rep->isSuccess()) $results[] = ['host' => $host, 'status' => 201, 'tries' => 1];
            else {
                $results[] = ['host' => $host, 'status' => $status, 'message' => substr($rep->getReason(), 0, 240), 'tries' => 1];
                if ($rep->isSubscriptionExpired() || $status === 404 || $status === 410) $stale[] = $ep;
            }
        }
    } catch (Throwable $e) {
        $log(502, 0, count($subs), 0, null, 'push error: ' . substr($e->getMessage(), 0, 200));
        return ['ok' => false, 'sent' => 0, 'results' => [], 'error' => 'Could not send push'];
    }
    foreach ($stale as $ep) {
        q('DELETE FROM push_subscriptions WHERE endpoint_hash = ?', [hash('sha256', $ep)]);
        q('INSERT IGNORE INTO push_dead_endpoints (endpoint_hash, status, created_at) VALUES (?,?,?)', [hash('sha256', $ep), 410, now_sql()]);
    }
    $sent = count(array_filter($results, fn($r) => $r['status'] >= 200 && $r['status'] < 300));
    $hard = $sent === 0 && count(array_filter($results, fn($r) => !in_array($r['status'], [404, 410, 201], true) && ($r['status'] < 200 || $r['status'] >= 300))) > 0;
    if (!$isTest || !empty($note['id'])) $log($hard ? 502 : 200, $sent, count($results), count($stale), $results);
    return ['ok' => $sent > 0, 'sent' => $sent, 'stale' => count($stale), 'attempted' => count($results), 'results' => $results];
}

/** Run after the response is sent: deliver pushes for notifications created in this request. */
function push_flush_queue(): void {
    $ids = array_values(array_unique($GLOBALS['mb_push_queue'] ?? []));
    $GLOBALS['mb_push_queue'] = [];
    foreach ($ids as $id) {
        try {
            $n = row('SELECT * FROM notifications WHERE id = ?', [$id]);
            if ($n && ($n['type'] ?? '') !== 'push_test') push_send_note($n, 1);
            elseif ($n) push_send_note($n, 1, null, true);
        } catch (Throwable $e) {
            try { q('INSERT INTO push_delivery_log (notification_id, user_id, attempt, http_status, detail, created_at) VALUES (?,?,?,?,?,?)', [$id, $n['user_id'] ?? null, 1, -1, substr('trigger: ' . $e->getMessage(), 0, 300), now_sql()]); } catch (Throwable $e2) {}
        }
    }
}
/** Sweeper (retry_undelivered_pushes): cron or opportunistic. */
function retry_undelivered_pushes(): int {
    $n = 0;
    $cut1 = gmdate('Y-m-d H:i:s.000', time() - 900); $cut2 = gmdate('Y-m-d H:i:s.000', time() - 90);
    $recs = rows("SELECT x.* FROM notifications x WHERE x.created_at BETWEEN ? AND ? AND COALESCE(x.type,'') <> 'push_test' AND NOT EXISTS (SELECT 1 FROM push_delivery_log l WHERE l.notification_id = x.id AND ((l.http_status BETWEEN 200 AND 299) OR l.attempt >= 2)) ORDER BY x.created_at LIMIT 50", [$cut1, $cut2]);
    foreach ($recs as $rec) {
        q('INSERT INTO push_delivery_log (notification_id, user_id, attempt, http_status, detail, created_at) VALUES (?,?,?,?,?,?)', [$rec['id'], $rec['user_id'], 2, null, 'retry queued', now_sql()]);
        try { push_send_note($rec, 2); } catch (Throwable $e) {}
        $n++;
    }
    q('DELETE FROM push_delivery_log WHERE created_at < ?', [gmdate('Y-m-d H:i:s.000', time() - 30 * 86400)]);
    return $n;
}
