#!/bin/sh
set -e

php artisan migrate --force --no-interaction

# Not `php artisan serve`: it only passes a fixed allowlist of env vars to the
# worker process (APP_ENV, PATH, ...), not DB_*, so it falls back to .env's
# sqlite default regardless of this container's real DB_* environment.
# PHP_CLI_SERVER_WORKERS forks worker processes, so concurrent requests are
# actually handled concurrently instead of serialized by the single-threaded
# default (the race needs real concurrency to show up).
export PHP_CLI_SERVER_WORKERS=16
exec php -S 0.0.0.0:80 -t public public/index.php
