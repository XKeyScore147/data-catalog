<?php
// Applies migrations/postgres/*.sql and migrations/clickhouse/*.sql once each.
//   php scripts/migrate.php
declare(strict_types=1);
require __DIR__ . '/../src/bootstrap.php';

use DataCatalog\{ClickHouse, Config, Db};

$pdo = Db::pdo();
$pdo->exec('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
$done = array_column(Db::all('SELECT name FROM schema_migrations'), 'name');

foreach (glob(__DIR__ . '/../migrations/postgres/*.sql') as $f) {
    $name = 'pg/' . basename($f);
    if (in_array($name, $done, true)) continue;
    echo "applying $name\n";
    Db::tx(function ($pdo) use ($f, $name) {
        $pdo->exec(file_get_contents($f));
        Db::query('INSERT INTO schema_migrations (name) VALUES (?)', [$name]);
    });
}

ClickHouse::exec('CREATE DATABASE IF NOT EXISTS ' . ClickHouse::ident(ClickHouse::db()), [], ['database' => 'default']);
foreach (glob(__DIR__ . '/../migrations/clickhouse/*.sql') as $f) {
    $name = 'ch/' . basename($f);
    if (in_array($name, $done, true)) continue;
    echo "applying $name\n";
    $sql = str_replace('{db}', ClickHouse::ident(ClickHouse::db()), file_get_contents($f));
    foreach (preg_split('/;\s*$/m', $sql) as $stmt) {
        $stmt = trim(preg_replace('/^\s*--.*$/m', '', $stmt));
        if ($stmt !== '') ClickHouse::exec($stmt);
    }
    Db::query('INSERT INTO schema_migrations (name) VALUES (?)', [$name]);
}
echo "migrations complete\n";
