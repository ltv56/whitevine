# AVideo has no release tag near the fix commit (v26.0 is 83 commits behind it,
# the next tag v29.0 is hundreds ahead with unrelated changes), so the bench
# builds straight from a commit via the GitHub tarball instead of a versioned
# image. The official Dockerfile also clones a whole second app (AVideo-Encoder)
# and runs certbot, cron, yt-dlp, etc.; none of that is needed to race a wallet
# transfer, so this is a from-scratch image instead of extending theirs.
FROM php:8.2-apache

RUN apt-get update && apt-get install -y --no-install-recommends \
      libfreetype6-dev libjpeg62-turbo-dev libpng-dev \
      libzip-dev libicu-dev \
      ca-certificates curl mariadb-client \
    && docker-php-ext-configure gd --with-freetype --with-jpeg \
    && docker-php-ext-install -j"$(nproc)" gd mysqli intl zip \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# Production ini: display_errors off, so a PHP warning can never land inside a
# JSON response body ahead of the real payload and make it unparseable.
RUN cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini" \
 && echo "error_log = /dev/stderr" >> "$PHP_INI_DIR/php.ini" \
 && a2enmod rewrite \
 && printf '<Directory /var/www/html>\n\tAllowOverride All\n</Directory>\n' > /etc/apache2/conf-available/avideo-override.conf \
 && a2enconf avideo-override

ARG AVIDEO_COMMIT
RUN test -n "$AVIDEO_COMMIT" \
 && curl -fsSL "https://codeload.github.com/WWBN/AVideo/tar.gz/${AVIDEO_COMMIT}" -o /tmp/avideo.tar.gz \
 && tar -xzf /tmp/avideo.tar.gz -C /var/www/html --strip-components=1 --exclude='*/node_modules/*' \
 && rm /tmp/avideo.tar.gz \
 && chown -R www-data:www-data /var/www/html

COPY bench-health.php /var/www/html/bench-health.php
COPY bootstrap.php /bench-bootstrap.php
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
