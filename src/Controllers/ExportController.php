<?php
declare(strict_types=1);

namespace DataCatalog\Controllers;

use DataCatalog\{Auth, Catalog, ClickHouse, Config, Db, HttpException, Jobs, QueryBuilder, Request, Settings};

/**
 * Exports. On confirm, the query (physical table of the current published version, columns,
 * filters, sort, selected ids) is built and frozen into exports.spec; the worker runs exactly
 * that SQL. Downloads re-check database permission.
 */
final class ExportController
{
    public static function list(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $rows = Db::all('SELECT e.id, e.job_id, e.table_id, t.name AS table_name, e.dashboard_id, e.format, e.scope, e.status, e.row_count, e.size_bytes,
                                e.created_at, e.finished_at, e.spec->>\'version_no\' AS version_no, e.spec->\'columns\' AS columns, e.spec->\'filters\' AS filters,
                                j.progress, j.error
                           FROM exports e LEFT JOIN catalog_tables t ON t.id = e.table_id LEFT JOIN jobs j ON j.id = e.job_id
                          WHERE e.database_id = ? ORDER BY e.id DESC LIMIT 100', [$db['id']]);
        return ['exports' => array_map(fn($e) => Db::decode($e, 'columns', 'filters', 'progress'), $rows)];
    }

    public static function create(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        if (!Auth::canExport($p, $db['id'])) {
            throw new HttpException(403, 'You do not have export permission for this database');
        }
        $in = $r->json();
        $format = (string)($in['format'] ?? 'csv');
        if (!in_array($format, ['csv', 'xlsx', 'parquet', 'pdf'], true)) {
            throw new HttpException(422, 'Unsupported format');
        }
        if ($format === 'pdf') {
            $did = (int)($in['dashboard_id'] ?? 0);
            if (!Db::value('SELECT 1 FROM dashboards WHERE id = ? AND database_id = ?', [$did, $db['id']])) {
                throw new HttpException(404, 'Dashboard not found');
            }
            $v = Catalog::versionInfo($db['id']);
            $spec = ['filters' => array_values((array)($in['filters'] ?? [])), 'version_no' => $v['version_no'] ?? null];
            $eid = (int)Db::value("INSERT INTO exports (database_id, dashboard_id, format, scope, spec, created_by) VALUES (?, ?, 'pdf', 'dashboard', ?::jsonb, ?) RETURNING id",
                [$db['id'], $did, json_encode($spec), $p->id]);
            $job = Jobs::enqueue('export', ['export_id' => $eid], $p, $db['id'], 'Export dashboard PDF', 80);
            Db::query('UPDATE exports SET job_id = ? WHERE id = ?', [$job, $eid]);
            return ['export_id' => $eid, 'job_id' => $job];
        }
        $t = Catalog::table($db['id'], (int)($in['table_id'] ?? 0));
        $cols = Catalog::columnMap(Catalog::visibleColumns($t, $p));
        $want = array_values(array_filter((array)($in['columns'] ?? []), fn($c) => isset($cols[$c])));
        if (!$want) {
            $want = array_keys($cols);
        }
        $scope = (string)($in['scope'] ?? 'filtered');
        if (!in_array($scope, ['selected', 'filtered', 'full'], true)) {
            throw new HttpException(422, 'Invalid scope');
        }
        $qb = new QueryBuilder($cols);
        $filters = $scope === 'full' ? [] : array_values((array)($in['filters'] ?? []));
        $q = $scope === 'filtered' ? (string)($in['q'] ?? '') : '';
        $extra = [];
        if ($scope === 'selected') {
            $ids = array_slice(array_map('strval', (array)($in['ids'] ?? [])), 0, 10000);
            if (!$ids) {
                throw new HttpException(422, 'No rows selected');
            }
            $extra[] = '`_rid` IN {ids:Array(String)}';
            $filters = [];
        }
        $where = $qb->where($filters, $q ?: null, $extra);
        $params = $qb->params();
        if ($scope === 'selected') {
            $params['ids'] = $ids;
        }
        $order = $scope === 'full' ? 'ORDER BY `_rid`' : $qb->orderBy(is_array($in['sort'] ?? null) ? $in['sort'] : null);
        $sel = ['`_rid` AS `record_id`'];
        foreach ($want as $c) {
            $alias = $format === 'parquet' ? $c : $cols[$c]['name'];
            $sel[] = ClickHouse::ident($c) . ' AS `' . str_replace('`', '', $alias) . '`';
        }
        $tbl = Catalog::physical($t['ch_table']);
        $spec = [
            'sql' => 'SELECT ' . implode(', ', $sel) . " FROM $tbl $where $order",
            'count_sql' => "SELECT count() FROM $tbl $where",
            'params' => $params,
            'ch_table' => $t['ch_table'],
            'version_id' => (int)$t['version_id'],
            'version_no' => (int)$t['version_no'],
            'columns' => array_map(fn($c) => ['col' => $c, 'name' => $cols[$c]['name']], $want),
            'filters' => $filters, 'q' => $q, 'sort' => $in['sort'] ?? null, 'selected_count' => $scope === 'selected' ? count($ids) : null,
            'xlsx_max_rows' => (int)Settings::get('export_xlsx_max_rows', 200000),
        ];
        $eid = (int)Db::value('INSERT INTO exports (database_id, table_id, format, scope, spec, created_by) VALUES (?, ?, ?, ?, ?::jsonb, ?) RETURNING id',
            [$db['id'], (int)$t['id'], $format, $scope, json_encode($spec, JSON_UNESCAPED_SLASHES), $p->id]);
        $job = Jobs::enqueue('export', ['export_id' => $eid], $p, $db['id'], "Export {$t['name']} ($scope, " . strtoupper($format) . ')', 80);
        Db::query('UPDATE exports SET job_id = ? WHERE id = ?', [$job, $eid]);
        return ['export_id' => $eid, 'job_id' => $job];
    }

    public static function download(Request $r): void
    {
        $p = Auth::requireUser($r);
        $e = Db::one('SELECT * FROM exports WHERE id = ?', [(int)$r->params['eid']]);
        if (!$e || !Auth::canAccess($p, $e['database_id']) || !Auth::canExport($p, $e['database_id'])) {
            throw new HttpException(404, 'Export not found');
        }
        if ($e['status'] !== 'succeeded' || !$e['file_path']) {
            throw new HttpException(409, 'Export is not ready');
        }
        $root = realpath(Config::paths()['exports']);
        $file = realpath($e['file_path']);
        if (!$file || !$root || !str_starts_with($file, $root . '/')) {
            throw new HttpException(410, 'Export file is no longer available');
        }
        $types = ['csv' => 'text/csv', 'xlsx' => 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'parquet' => 'application/octet-stream', 'pdf' => 'application/pdf'];
        $name = $e['database_id'] . '_export_' . $e['id'] . '.' . $e['format'];
        header('Content-Type: ' . $types[$e['format']]);
        header('Content-Length: ' . filesize($file));
        header('Content-Disposition: attachment; filename="' . $name . '"');
        header('X-Content-Type-Options: nosniff');
        while (ob_get_level()) {
            ob_end_clean();
        }
        $fh = fopen($file, 'rb');
        while (!feof($fh)) {
            echo fread($fh, 1 << 20);
            flush();
        }
        fclose($fh);
    }
}
