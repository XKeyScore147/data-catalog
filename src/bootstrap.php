<?php
declare(strict_types=1);

// Loads the application classes (small codebase: eager require keeps deployment simple
// and works with OPcache; no Composer needed under XAMPP).
foreach (['Config', 'Http', 'Db', 'ClickHouseException', 'ClickHouse', 'Settings', 'Auth', 'Crypto', 'Normalizer',
          'Storage', 'Catalog', 'QueryBuilder', 'LookupService', 'Jobs', 'Worker', 'Analytics', 'Theme'] as $f) {
    require_once __DIR__ . "/$f.php";
}
foreach (glob(__DIR__ . '/Controllers/*.php') as $f) {
    require_once $f;
}
DataCatalog\Config::load();
date_default_timezone_set('UTC');
