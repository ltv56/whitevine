<?php
// Readiness probe only. bootstrap.php runs to completion before Apache starts,
// so a plain 200 here already means the schema, the admin user and the
// YPTWallet plugin are in place; no DB round-trip needed.
http_response_code(200);
echo "ok";
