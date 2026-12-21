#!/bin/bash
set -euo pipefail

echo "entrypoint -- Starting AVideo bench image..."
echo "ServerName localhost" >> /etc/apache2/apache2.conf

if [ ! -f /var/www/html/videos/configuration.php ]; then
  echo "entrypoint -- Running bootstrap..."
  php /bench-bootstrap.php
else
  echo "entrypoint -- configuration.php already present, skipping bootstrap"
fi

echo "entrypoint -- Starting Apache..."
exec apache2-foreground
