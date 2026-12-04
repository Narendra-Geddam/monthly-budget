<?php
// Copy to api/config.php ON THE SERVER ONLY (never commit it). The GitHub Action never uploads or deletes it.
return [
  'DB_HOST' => 'localhost', 'DB_PORT' => 3306, 'DB_NAME' => 'u763402582_budget', 'DB_USER' => 'u763402582_budgetu', 'DB_PASS' => 'CHANGE_ME',
  'VAPID_PUBLIC_KEY' => '...', 'VAPID_PRIVATE_KEY' => '...', 'VAPID_SUBJECT' => 'mailto:you@example.com',
  'APP_SECRET' => 'random 64 hex', 'CRON_KEY' => 'random', 'INSTALL_TOKEN_SHA256' => 'sha256 of the installer token (remove after migration)',
  'PUBLIC_BASE' => 'https://budget.audiobooknovels.in/', 'APP_URL' => 'https://budget.audiobooknovels.in', 'MAIL_FROM' => 'no-reply@audiobooknovels.in',
  'ALLOWED_HOSTS' => ['budget.audiobooknovels.in'],
];
