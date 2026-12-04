<?php
// Seed for CVE-2025-69198: one fresh user, node and server per round. The server
// may hold 2 allocations and already holds 1 (its primary), so exactly one more
// is allowed. The node has free allocations, so auto-assign never has to create one.
require '/app/vendor/autoload.php';
$app = require '/app/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use Illuminate\Contracts\Encryption\Encrypter;
use Illuminate\Support\Str;
use Pterodactyl\Models\Allocation;
use Pterodactyl\Models\ApiKey;
use Pterodactyl\Models\Egg;
use Pterodactyl\Models\Location;
use Pterodactyl\Models\Node;
use Pterodactyl\Models\Server;
use Pterodactyl\Models\User;
use Pterodactyl\Services\Api\KeyCreationService;

const ALLOCATION_LIMIT = 2;
const FREE_ALLOCATIONS = 30;

$tag = bin2hex(random_bytes(6));

$location = Location::firstOrCreate(['short' => 'bench'], ['long' => 'bench']);

$user = User::forceCreate([
    'uuid' => (string) Str::uuid(),
    'username' => "bench$tag",
    'email' => "bench-$tag@example.test",
    'name_first' => 'Bench',
    'name_last' => 'User',
    'password' => bcrypt('bench-password'),
    'root_admin' => false,
    'language' => 'en',
]);

$node = Node::forceCreate([
    'uuid' => (string) Str::uuid(),
    'public' => 1,
    'name' => "bench-$tag",
    'location_id' => $location->id,
    'fqdn' => 'node.example.test',
    'scheme' => 'http',
    'memory' => 4096,
    'disk' => 4096,
    'daemon_token_id' => Str::random(16),
    'daemon_token' => 'unused',
]);

$rows = [];
foreach (range(25000, 25000 + FREE_ALLOCATIONS) as $port) {
    $rows[] = ['node_id' => $node->id, 'ip' => '127.0.0.1', 'port' => $port];
}
Allocation::insert($rows);
$primary = Allocation::where('node_id', $node->id)->where('port', 25000)->firstOrFail();

$egg = Egg::firstOrFail();
$uuid = (string) Str::uuid();
$server = Server::forceCreate([
    'uuid' => $uuid,
    'uuidShort' => substr($uuid, 0, 8),
    'node_id' => $node->id,
    'name' => "bench-$tag",
    'description' => '',
    'status' => null, // the model defaults to "installing", which the API rejects with 409
    'owner_id' => $user->id,
    'memory' => 128,
    'swap' => 0,
    'disk' => 128,
    'io' => 500,
    'cpu' => 0,
    'allocation_id' => $primary->id,
    'nest_id' => $egg->nest_id,
    'egg_id' => $egg->id,
    'startup' => 'true',
    'image' => 'bench',
    'allocation_limit' => ALLOCATION_LIMIT,
    'database_limit' => 0,
    'backup_limit' => 0,
]);
$primary->update(['server_id' => $server->id]);

$key = app(KeyCreationService::class)
    ->setKeyType(ApiKey::TYPE_ACCOUNT)
    ->handle(['user_id' => $user->id, 'memo' => 'bench', 'allowed_ips' => []]);

echo json_encode([
    'serverId' => $server->id,
    'serverUuid' => $server->uuid,
    'limit' => ALLOCATION_LIMIT,
    'token' => $key->identifier . app(Encrypter::class)->decrypt($key->token),
]);
