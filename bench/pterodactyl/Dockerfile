ARG PTERODACTYL_VERSION
FROM ghcr.io/pterodactyl/panel:${PTERODACTYL_VERSION}

# v1.12.0 ships database/schema/mysql-schema.sql and `migrate` loads it with the
# mysql client, which the image doesn't have. The MariaDB 11.4 client wants TLS by
# default and the bench database has none.
RUN apk add --no-cache mariadb-client \
 && printf '[client]\nskip-ssl\n' > /etc/my.cnf.d/bench.cnf
