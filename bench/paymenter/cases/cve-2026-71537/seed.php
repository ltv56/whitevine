<?php
// Seed for CVE-2026-71537: one active service on an expensive plan, with a
// cheaper plan declared as its downgrade target. Downgrading mid-cycle
// prorates to a non-zero credit refund.
require '/app/vendor/autoload.php';
$app = require '/app/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use App\Models\Category;
use App\Models\Currency;
use App\Models\Price;
use App\Models\Product;
use App\Models\Service;
use App\Models\User;

Currency::firstOrCreate(['code' => 'USD'], ['name' => 'US Dollar', 'prefix' => '$', 'format' => '1,000.00']);
$category = Category::firstOrCreate(['slug' => 'bench'], ['name' => 'Bench']);

function productWithPlan(string $name, float $price, Category $category): array
{
    $product = Product::create([
        'name' => $name,
        'description' => 'bench',
        'category_id' => $category->id,
        'slug' => $name . '-' . bin2hex(random_bytes(4)),
    ]);
    $plan = $product->plans()->create([
        'name' => 'monthly',
        'type' => 'recurring',
        'billing_period' => 1,
        'billing_unit' => 'month',
    ]);
    Price::create(['plan_id' => $plan->id, 'currency_code' => 'USD', 'price' => $price]);

    return [$product, $plan];
}

[$expensive, $expensivePlan] = productWithPlan('bench-expensive', 20, $category);
[$cheap] = productWithPlan('bench-cheap', 5, $category);

// Declares $cheap as a valid up/downgrade target of $expensive.
$expensive->upgrades()->attach($cheap->id);

$email = 'bench-' . bin2hex(random_bytes(6)) . '@example.test';
$user = User::forceCreate([
    'first_name' => 'Bench', 'last_name' => 'User', 'email' => $email,
    'password' => bcrypt('bench-password'), 'email_verified_at' => now(),
]);

$service = Service::create([
    'product_id' => $expensive->id,
    'plan_id' => $expensivePlan->id,
    'quantity' => 1,
    'price' => 20,
    'currency_code' => 'USD',
    'status' => 'active',
    'user_id' => $user->id,
    'expires_at' => now()->addDays(15), // mid-cycle: downgrade prorates to a non-zero refund
]);

echo json_encode([
    'userId' => $user->id,
    'email' => $email,
    'serviceId' => $service->getRouteKey(),
    'downgradeProductId' => $cheap->id,
    // prorated over a 30 day cycle with 15 days left: (20 - 5) * 15 / 30
    'refund' => (20 - 5) * 15 / 30,
]);
