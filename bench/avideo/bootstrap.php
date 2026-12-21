<?php
// One-time setup, run by entrypoint.sh before Apache starts (never over HTTP).
// AVideo has no non-interactive installer that stops at "the main app is ready":
// install/cli.php's own install step pairs every run with cloning and installing
// a second app (AVideo-Encoder) from a separate repo, which this bench doesn't
// need. This writes the same rows and configuration.php that installer would,
// trimmed to what the wallet transfer endpoint actually requires.
$root = '/var/www/html/';
$host = getenv('DB_MYSQL_HOST');
$port = (int) getenv('DB_MYSQL_PORT');
$name = getenv('DB_MYSQL_NAME');
$user = getenv('DB_MYSQL_USER');
$pass = getenv('DB_MYSQL_PASSWORD');
$adminPass = getenv('SYSTEM_ADMIN_PASSWORD');
$appUrl = getenv('APP_URL'); // e.g. http://127.0.0.1:8110/

$mysqli = new mysqli($host, $user, $pass, $name, $port);
if ($mysqli->connect_error) {
    fwrite(STDERR, "bootstrap: connect error: {$mysqli->connect_error}\n");
    exit(1);
}

function runSqlFile(mysqli $mysqli, string $path): void
{
    $sql = file_get_contents($path);
    if ($sql === false) {
        throw new RuntimeException("bootstrap: missing $path");
    }
    if (!$mysqli->multi_query($sql)) {
        throw new RuntimeException("bootstrap: multi_query failed on $path: {$mysqli->error}");
    }
    do {
        if ($res = $mysqli->store_result()) {
            $res->free();
        }
    } while ($mysqli->more_results() && $mysqli->next_result());
    if ($mysqli->errno) {
        throw new RuntimeException("bootstrap: error applying $path: {$mysqli->error}");
    }
}

runSqlFile($mysqli, $root . 'install/database.sql');
runSqlFile($mysqli, $root . 'plugin/Cache/install/install.sql');
runSqlFile($mysqli, $root . 'plugin/YPTWallet/install/install.sql');

// Same rows install/checkConfiguration.php would insert for a fresh site: one
// admin (id 1) and one row each in categories/configurations (the app reads
// configurations.id=1 for site-wide settings and 500s without it).
$hashedPass = md5(hash('whirlpool', sha1($adminPass)));
$mysqli->query('DELETE FROM users WHERE id = 1');
$stmt = $mysqli->prepare(
    'INSERT INTO users (id, user, email, password, created, modified, isAdmin, emailVerified) '
    . "VALUES (1, 'admin', ?, ?, NOW(), NOW(), 1, 1)"
);
$adminEmail = 'admin@example.test';
$stmt->bind_param('ss', $adminEmail, $hashedPass);
$stmt->execute();
$stmt->close();

$mysqli->query('DELETE FROM categories WHERE id = 1');
$mysqli->query(
    "INSERT INTO categories (id, name, clean_name, description, created, modified) "
    . "VALUES (1, 'Default', 'default', '', NOW(), NOW())"
);

$mysqli->query('DELETE FROM configurations WHERE id = 1');
$stmt = $mysqli->prepare(
    'INSERT INTO configurations (id, video_resolution, users_id, version, webSiteTitle, language, contactEmail, encoderURL, created, modified) '
    . "VALUES (1, '858:480', 1, '29.0', 'bench', 'en-US', ?, '', NOW(), NOW())"
);
$stmt->bind_param('s', $adminEmail);
$stmt->execute();
$stmt->close();

// install/installPluginsTables.php enables a hardcoded plugin list that does
// not include YPTWallet; turn it on directly so
// AVideoPlugin::loadPluginIfEnabled("YPTWallet") in transferFunds.json.php passes.
$mysqli->query("DELETE FROM plugins WHERE name = 'YPTWallet' OR uuid = '2faf2eeb-88ac-48e1-a098-37e76ae3e9f3'");
$stmt = $mysqli->prepare(
    "INSERT INTO plugins (uuid, status, created, modified, object_data, name, dirName, pluginversion) "
    . "VALUES ('2faf2eeb-88ac-48e1-a098-37e76ae3e9f3', 'active', NOW(), NOW(), '', 'YPTWallet', 'YPTWallet', '6.0')"
);
$stmt->execute();
$stmt->close();

$mysqli->close();

$videosDir = $root . 'videos/';
if (!is_dir($videosDir)) {
    mkdir($videosDir, 0775, true);
}
chown($videosDir, 'www-data');
chgrp($videosDir, 'www-data');

// Same template install/checkConfiguration.php writes, with DDOS protection
// off (the installer's default throttles a single IP to 40 requests / 5s,
// which a concurrency-5 race round would never hit, but there is no reason to
// leave it in the way) and no dynamic webSiteRootURL detection: the client
// always reaches this over an IP (127.0.0.1), so the app already falls back
// to the static URL below on its own, this just makes that explicit.
$content = <<<PHP
<?php
\$global['configurationVersion'] = 3.1;
\$global['disableAdvancedConfigurations'] = 0;
\$global['videoStorageLimitMinutes'] = 0;
\$global['logfile'] = '{$root}videos/avideo.log';
\$global['webSiteRootURL'] = '{$appUrl}';
\$global['systemRootPath'] = '{$root}';
\$global['salt'] = 'whitevine-bench-only-not-secret';
\$global['saltV2'] = 'whitevine-bench-only-not-secret-2';
\$global['disableTimeFix'] = 0;
\$global['enableDDOSprotection'] = 0;
\$global['noDebug'] = 0;
\$global['webSiteRootPath'] = '/';

\$mysqlHost = '{$host}';
\$mysqlPort = '{$port}';
\$mysqlUser = '{$user}';
\$mysqlPass = '{$pass}';
\$mysqlDatabase = '{$name}';

require_once \$global['systemRootPath'].'objects/include_config.php';

PHP;

file_put_contents($videosDir . 'configuration.php', $content);
chown($videosDir . 'configuration.php', 'www-data');
echo "bootstrap: done\n";
