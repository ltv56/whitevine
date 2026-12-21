FROM composer:2 AS composer

FROM php:8.3-cli-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    libicu-dev libzip-dev unzip git \
 && docker-php-ext-install pdo_mysql bcmath intl zip \
 && rm -rf /var/lib/apt/lists/*

COPY --from=composer /usr/bin/composer /usr/bin/composer

WORKDIR /app

ARG FILAMENT_VERSION
ENV COMPOSER_ALLOW_SUPERUSER=1

# No tagged app image exists for Filament (it's a package, not a product): build a
# minimal Laravel host app and require the exact filament/filament version to test.
# The exact vulnerable version is deliberately installed to reproduce the CVE, so
# Composer's audit-advisory install block (it would otherwise refuse 4.11.4) is off.
RUN composer create-project laravel/laravel:^12.0 . --no-interaction --prefer-dist \
 && composer config --no-plugins policy.advisories.block false \
 && composer require "filament/filament:${FILAMENT_VERSION}" --no-interaction \
 && php artisan filament:install --panels --no-interaction

COPY app/AdminPanelProvider.php app/Providers/Filament/AdminPanelProvider.php
COPY app/User.php app/Models/User.php
COPY app/2026_01_01_000000_add_mfa_columns_to_users_table.php database/migrations/2026_01_01_000000_add_mfa_columns_to_users_table.php
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 80
CMD ["/entrypoint.sh"]
