<?php
declare(strict_types=1);
/**
 * Computes every widget of a dashboard for the PDF export job and prints JSON.
 * Runs as the export worker's subprocess, with the permissions of the user who queued the export.
 *   php scripts/render_dashboard.php <dashboard_id> '<filters_json>' [user_id]
 */
require __DIR__ . '/../src/bootstrap.php';

use DataCatalog\{Analytics, Catalog, Db, Principal};

if ($argc < 2) {
    fwrite(STDERR, "usage: render_dashboard.php <dashboard_id> [filters_json] [user_id]\n");
    exit(1);
}
$dash = Db::one('SELECT d.id, d.name, d.database_id, d.widgets, d.filters, c.name AS database_name
                 FROM dashboards d JOIN catalog_databases c ON c.id = d.database_id WHERE d.id = ?', [(int)$argv[1]]);
if (!$dash) {
    fwrite(STDERR, "dashboard not found\n");
    exit(1);
}
$dash = Db::decode($dash, 'widgets', 'filters');
$filters = json_decode($argv[2] ?? '[]', true) ?: [];

$uid = (int)($argv[3] ?? 0);
$u = $uid ? Db::one('SELECT id, username, display_name, role, is_active FROM users WHERE id = ?', [$uid]) : null;
if ($uid && (!$u || !$u['is_active'])) {
    fwrite(STDERR, "user is missing or disabled\n");
    exit(1);
}
$p = $u
    ? new Principal('user', (int)$u['id'], $u['role'], $u['display_name'] ?: $u['username'], $u['role'] === 'admin')
    : new Principal('user', 0, 'admin', 'system', true);
if ($u && $u['role'] !== 'admin' && !Db::value('SELECT 1 FROM user_databases WHERE user_id = ? AND database_id = ?', [$uid, $dash['database_id']])) {
    fwrite(STDERR, "user no longer has access to this database\n");
    exit(1);
}

$out = [];
foreach ($dash['widgets'] as $w) {
    $item = ['type' => $w['type'], 'title' => $w['title'] ?? ucfirst($w['type']), 'result' => [], 'error' => null];
    try {
        $r = Analytics::widget($p, $dash['database_id'], $w, $filters, false);
        $item['result'] = ($r['result'] ?? []) + ['kind' => $r['meta']['kind'] ?? 'exact'];
    } catch (Throwable $e) {
        $item['error'] = $e->getMessage();
    }
    $out[] = $item;
}
$v = Catalog::versionInfo($dash['database_id']);
echo json_encode([
    'database_name' => $dash['database_name'],
    'dashboard_name' => $dash['name'],
    'version_no' => $v['version_no'] ?? null,
    'published_at' => $v['published_at'] ?? null,
    'generated_at' => date('Y-m-d H:i:s T'),
    'filters' => $filters,
    'widgets' => $out,
], JSON_UNESCAPED_UNICODE);
