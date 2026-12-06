<?php
// php scripts/create_user.php <username> <role:admin|analyst|viewer> [password]
// Prints a generated password when none is given. Re-running resets the password.
declare(strict_types=1);
require __DIR__ . '/../src/bootstrap.php';

use DataCatalog\Db;

[$_, $user, $role] = $argv + [null, null, null];
$pass = $argv[3] ?? rtrim(strtr(base64_encode(random_bytes(12)), '+/', 'Ab'), '=');
if (!$user || !in_array($role, ['admin', 'analyst', 'viewer'], true)) {
    fwrite(STDERR, "usage: php scripts/create_user.php <username> <admin|analyst|viewer> [password]\n");
    exit(1);
}
Db::query(
    'INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)
     ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role, is_active = true',
    [$user, $user, password_hash($pass, PASSWORD_DEFAULT), $role]
);
echo "user '$user' ($role) ready; password: $pass\n";
