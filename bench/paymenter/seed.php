<?php
// one fresh user per round, so rounds don't share state
require '/app/vendor/autoload.php';
$app = require '/app/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use App\Models\Currency;
use App\Models\Invoice;
use App\Models\User;

[$credit, $count] = [(int) $argv[1], (int) $argv[2]];

Currency::firstOrCreate(['code' => 'USD'], ['name' => 'US Dollar', 'prefix' => '$', 'format' => '1,000.00']);

$email = 'bench-' . bin2hex(random_bytes(6)) . '@example.test';
$user = User::forceCreate([
    'first_name' => 'Bench', 'last_name' => 'User', 'email' => $email,
    'password' => bcrypt('bench-password'), 'email_verified_at' => now(),
]);
$user->credits()->create(['currency_code' => 'USD', 'amount' => $credit]);

$invoices = [];
for ($i = 0; $i < $count; $i++) {
    $invoice = new Invoice(['user_id' => $user->id, 'currency_code' => 'USD', 'status' => 'pending', 'due_at' => now()->addDay()]);
    $invoice->send_create_email = false;
    $invoice->save();
    $invoice->items()->create(['quantity' => 1, 'price' => $credit, 'description' => 'bench']);
    $invoices[] = $invoice->fresh()->getRouteKey();
}

echo json_encode(['userId' => $user->id, 'email' => $email, 'invoices' => $invoices]);
