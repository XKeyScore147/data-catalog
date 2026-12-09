<?php
declare(strict_types=1);

namespace DataCatalog\Controllers;

use DataCatalog\{Auth, Catalog, ClickHouse, ClickHouseException, Db, HttpException, Jobs, Normalizer, QueryBuilder, Request};

/** Catalog, schema, records, data quality, import history, search settings. */
final class DatabaseController
{
    public static function list(Request $r): array
    {
        $p = Auth::requireUser($r);
        $ids = Auth::databaseIds($p);
        $where = ['1=1'];
        $params = [];
        if ($ids !== null) {
            $where[] = 'd.id = ANY(?::text[])';
            $params[] = Db::pgArray($ids);
        }
        if ($q = trim((string)$r->input('q', ''))) {
            $where[] = '(d.name ILIKE ? OR d.id ILIKE ? OR d.description ILIKE ?)';
            array_push($params, "%$q%", "%$q%", "%$q%");
        }
        if ($st = (string)$r->input('source_type', '')) {
            $where[] = 'd.source_type = ?';
            $params[] = $st;
        }
        if ($status = (string)$r->input('status', '')) {
            $where[] = 'd.status = ?';
            $params[] = $status;
        } else {
            $where[] = "d.status <> 'archived'";
        }
        if ($tag = (string)$r->input('tag', '')) {
            $where[] = '? = ANY(d.tags)';
            $params[] = $tag;
        }
        $per = $r->int('per_page', 25, 1, 200);
        $page = $r->int('page', 1, 1);
        $w = implode(' AND ', $where);
        $total = (int)Db::value("SELECT count(*) FROM catalog_databases d WHERE $w", $params);
        $rows = Db::all(
            "SELECT d.id, d.name, d.description, d.source_type, d.tags, d.status, d.search_enabled, d.updated_at,
                    v.version_no, v.published_at,
                    (SELECT count(*) FROM table_versions tv WHERE tv.version_id = d.active_version_id) AS table_count,
                    (SELECT sum(tv.row_count) FROM table_versions tv WHERE tv.version_id = d.active_version_id) AS record_count,
                    (SELECT count(*) FROM search_fields sf JOIN table_versions tv ON tv.table_id = sf.table_id AND tv.version_id = d.active_version_id WHERE sf.enabled) AS search_fields,
                    (SELECT count(*) FROM jobs j WHERE j.database_id = d.id AND j.status IN ('queued','running')) AS active_jobs
               FROM catalog_databases d LEFT JOIN import_versions v ON v.id = d.active_version_id
              WHERE $w ORDER BY d.name LIMIT $per OFFSET " . (($page - 1) * $per),
            $params
        );
        foreach ($rows as &$row) {
            $row['tags'] = Db::parsePgArray($row['tags']);
            $row['indexed'] = $row['search_enabled'] && (int)$row['search_fields'] > 0 && $row['version_no'] !== null;
        }
        $facets = [
            'source_types' => array_column(Db::all('SELECT DISTINCT source_type FROM catalog_databases ORDER BY 1'), 'source_type'),
            'tags' => array_column(Db::all('SELECT DISTINCT unnest(tags) AS t FROM catalog_databases ORDER BY 1'), 't'),
        ];
        return ['items' => $rows, 'total' => $total, 'page' => $page, 'per_page' => $per, 'facets' => $facets];
    }

    public static function create(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        return ['database' => self::createDb($p, $r->json())];
    }

    public static function createDb($p, array $in): array
    {
        $name = trim((string)($in['name'] ?? ''));
        if ($name === '' || strlen($name) > 200) {
            throw new HttpException(422, 'Database name is required');
        }
        $id = isset($in['id']) && preg_match('/^db_[a-z0-9_]{1,60}$/', (string)$in['id']) && !Db::value('SELECT 1 FROM catalog_databases WHERE id = ?', [$in['id']])
            ? (string)$in['id'] : Catalog::newDatabaseId($name);
        $country = isset($in['phone_country']) && $in['phone_country'] !== '' ? strtoupper((string)$in['phone_country']) : null;
        if ($country !== null && !isset(Normalizer::COUNTRIES[$country])) {
            throw new HttpException(422, 'Unsupported phone country');
        }
        $tags = array_values(array_filter(array_map('trim', (array)($in['tags'] ?? []))));
        Db::query(
            'INSERT INTO catalog_databases (id, name, description, source_type, tags, phone_country, created_by) VALUES (?, ?, ?, ?, ?::text[], ?, ?)',
            [$id, $name, (string)($in['description'] ?? ''), (string)($in['source_type'] ?? 'csv'), Db::pgArray($tags), $country, $p->id]
        );
        if (!$p->allDatabases) {
            Db::query('INSERT INTO user_databases (user_id, database_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [$p->id, $id]);
        }
        return Db::one('SELECT * FROM catalog_databases WHERE id = ?', [$id]);
    }

    public static function get(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $db['tags'] = Db::parsePgArray($db['tags']);
        $tables = Catalog::publishedTables($db['id']);
        foreach ($tables as &$t) {
            $t['columns'] = Catalog::visibleColumns($t, $p);
            $t['search_fields'] = Db::all('SELECT col, id_type, country, enabled FROM search_fields WHERE table_id = ?', [(int)$t['id']]);
        }
        $pending = Db::all("SELECT id, version_no, status, created_at, job_id FROM import_versions WHERE database_id = ? AND status IN ('staging','validating','ready') ORDER BY id DESC", [$db['id']]);
        return ['database' => $db, 'tables' => $tables, 'version' => Catalog::versionInfo($db['id']), 'pending_versions' => $pending,
            'permissions' => ['can_export' => Auth::canExport($p, $db['id']), 'can_edit' => in_array($p->role, ['admin', 'analyst'], true),
                'is_admin' => $p->isAdmin()]];
    }

    public static function update(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $db = Auth::requireDatabase($p, $r->params['id']);
        $in = $r->json();
        $sets = [];
        $params = [];
        foreach (['name', 'description'] as $k) {
            if (isset($in[$k])) {
                $sets[] = "$k = ?";
                $params[] = (string)$in[$k];
            }
        }
        if (isset($in['tags'])) {
            $sets[] = 'tags = ?::text[]';
            $params[] = Db::pgArray(array_values(array_filter(array_map('trim', (array)$in['tags']))));
        }
        if (isset($in['search_enabled'])) {
            $sets[] = 'search_enabled = ?';
            $params[] = (bool)$in['search_enabled'];
        }
        if (array_key_exists('phone_country', $in)) {
            $c = $in['phone_country'] ? strtoupper((string)$in['phone_country']) : null;
            if ($c && !isset(Normalizer::COUNTRIES[$c])) {
                throw new HttpException(422, 'Unsupported phone country');
            }
            $sets[] = 'phone_country = ?';
            $params[] = $c;
        }
        if (isset($in['archived'])) {
            $sets[] = 'status = ?';
            $params[] = $in['archived'] ? 'archived' : ($db['active_version_id'] ? 'ready' : 'empty');
        }
        if ($sets) {
            $params[] = $db['id'];
            Db::query('UPDATE catalog_databases SET ' . implode(', ', $sets) . ', updated_at = now() WHERE id = ?', $params);
        }
        return self::get($r);
    }

    /** Import History tab */
    public static function versions(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $versions = Db::all(
            'SELECT v.*, j.status AS job_status, j.progress, j.error, j.started_at, j.finished_at, j.title,
                    (SELECT count(*) FROM table_versions tv WHERE tv.version_id = v.id) AS tables,
                    (SELECT coalesce(sum(row_count),0) FROM table_versions tv WHERE tv.version_id = v.id AND tv.data_version_id = v.id) AS rows_loaded
               FROM import_versions v LEFT JOIN jobs j ON j.id = v.job_id
              WHERE v.database_id = ? ORDER BY v.id DESC LIMIT 100',
            [$db['id']]
        );
        foreach ($versions as &$v) {
            $v = Db::decode($v, 'summary', 'progress');
            $v['is_active'] = (int)$v['id'] === (int)$db['active_version_id'];
            $v['files'] = $v['job_id'] ? Db::all(
                'SELECT f.id, f.path, f.size_bytes, f.status, f.rows_committed, f.rows_rejected, f.next_chunk, t.name AS table_name
                   FROM import_files f JOIN catalog_tables t ON t.id = f.table_id WHERE f.version_id = ? ORDER BY f.seq',
                [(int)$v['id']]
            ) : [];
        }
        return ['versions' => $versions, 'active_version_id' => $db['active_version_id']];
    }

    public static function rejects(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $vid = (int)$r->params['vid'];
        $page = $r->int('page', 1, 1);
        $rows = Db::all(
            'SELECT rr.source, rr.ref, rr.reason, rr.raw FROM rejected_rows rr JOIN import_files f ON f.id = rr.file_id
              JOIN import_versions v ON v.id = f.version_id WHERE v.id = ? AND v.database_id = ? ORDER BY rr.id LIMIT 100 OFFSET ?',
            [$vid, $db['id'], ($page - 1) * 100]
        );
        $reasons = Db::all(
            "SELECT regexp_replace(rr.reason, '''.*''', '''…''') AS reason, count(*) AS n FROM rejected_rows rr JOIN import_files f ON f.id = rr.file_id
              WHERE f.version_id = ? GROUP BY 1 ORDER BY 2 DESC LIMIT 20",
            [$vid]
        );
        return ['rejects' => $rows, 'reasons' => $reasons, 'page' => $page];
    }

    public static function publish(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $db = Auth::requireDatabase($p, $r->params['id']);
        $vid = (int)$r->params['vid'];
        $v = Db::one('SELECT status, version_no FROM import_versions WHERE id = ? AND database_id = ?', [$vid, $db['id']]);
        if (!$v || !in_array($v['status'], ['ready', 'superseded'], true)) {
            throw new HttpException(409, 'Only validated (ready) or superseded versions can be published');
        }
        $label = $v['status'] === 'superseded' ? 'Roll back to' : 'Publish';
        $job = Jobs::enqueue('publish', ['database_id' => $db['id'], 'version_id' => $vid], $p, $db['id'], "$label version {$v['version_no']}", 10);
        return ['job_id' => $job];
    }

    // ---- schema / columns ---------------------------------------------------------------
    public static function schema(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireDatabase($p, $r->params['id']);
        $t = Catalog::table($r->params['id'], (int)$r->params['tid']);
        $cols = Catalog::visibleColumns($t, $p);
        $sf = Db::all('SELECT col, id_type, country, enabled FROM search_fields WHERE table_id = ?', [(int)$t['id']]);
        $byCol = [];
        foreach ($sf as $s) {
            $byCol[$s['col']][] = $s;
        }
        foreach ($cols as &$c) {
            $c['ch_type'] = QueryBuilder::chType($c['type']);
            $c['search'] = $byCol[$c['col']] ?? [];
        }
        return ['table' => ['id' => (int)$t['id'], 'name' => $t['name'], 'row_count' => (int)$t['row_count'], 'version_no' => (int)$t['version_no'],
            'published_at' => $t['published_at'], 'physical' => $p->isAdmin() ? $t['ch_table'] : null], 'columns' => $cols];
    }

    /**
     * Delete a database (admins only). Body: {confirm: "<exact database name>"}.
     * The catalog rows go at once, so it vanishes from lists, search and the API; a background job
     * then drops its ClickHouse tables, search entries and export files.
     */
    public static function delete(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        $db = Auth::requireDatabase($p, $r->params['id']);
        $confirm = trim((string)($r->json()['confirm'] ?? ''));
        if ($confirm !== $db['name']) {
            throw new HttpException(422, 'Type the database name exactly to confirm the deletion');
        }
        $busy = Db::value("SELECT id FROM jobs WHERE database_id = ? AND status IN ('queued','running','cancelling') ORDER BY id LIMIT 1", [$db['id']]);
        if ($busy) {
            throw new HttpException(409, "Job #$busy is still working on this database. Wait for it to finish or cancel it in the Job Center, then delete.");
        }
        $payload = Db::tx(function () use ($db) {
            $tables = array_map(fn($x) => $x['ch_table'], Db::all(
                'SELECT DISTINCT tv.ch_table FROM table_versions tv JOIN import_versions v ON v.id = tv.version_id WHERE v.database_id = ?', [$db['id']]));
            $tableIds = array_map(fn($x) => (int)$x['id'], Db::all('SELECT id FROM catalog_tables WHERE database_id = ?', [$db['id']]));
            $files = array_values(array_filter(array_map(fn($x) => $x['file_path'], Db::all('SELECT file_path FROM exports WHERE database_id = ?', [$db['id']]))));
            Db::query('UPDATE catalog_databases SET active_version_id = NULL WHERE id = ?', [$db['id']]);
            Db::query('DELETE FROM table_versions WHERE version_id IN (SELECT id FROM import_versions WHERE database_id = ?)', [$db['id']]);
            Db::query('DELETE FROM catalog_databases WHERE id = ?', [$db['id']]);
            return ['database_id' => $db['id'], 'name' => $db['name'], 'ch_tables' => $tables, 'table_ids' => $tableIds, 'files' => $files];
        });
        $job = Jobs::enqueue('purge_database', $payload, $p, null, "Delete {$db['name']}: remove stored data");
        return ['ok' => true, 'job_id' => $job];
    }

    public static function updateColumn(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        Auth::requireDatabase($p, $r->params['id']);
        $tid = (int)$r->params['tid'];
        $in = $r->json();
        $col = (string)($in['col'] ?? '');
        $t = Catalog::table($r->params['id'], $tid);
        $found = false;
        foreach ($t['columns'] as &$c) {
            if ($c['col'] === $col) {
                $found = true;
                if (isset($in['hidden'])) {
                    $c['hidden'] = (bool)$in['hidden'];
                }
                if (isset($in['name']) && trim((string)$in['name']) !== '') {
                    $c['name'] = trim((string)$in['name']);
                }
            }
        }
        if (!$found) {
            throw new HttpException(404, 'Column not found');
        }
        // display metadata only: applies to the published table version and future imports
        Db::query('UPDATE table_versions SET columns = ?::jsonb WHERE version_id = ? AND table_id = ?', [json_encode($t['columns']), (int)$t['version_id'], $tid]);
        Db::query('UPDATE catalog_tables SET columns = ?::jsonb WHERE id = ?', [json_encode($t['columns']), $tid]);
        Db::query('DELETE FROM widget_cache WHERE database_id = ?', [$r->params['id']]);
        return self::schema($r);
    }

    // ---- records ----------------------------------------------------------------------
    public static function records(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireDatabase($p, $r->params['id']);
        $t = Catalog::table($r->params['id'], (int)$r->params['tid']);
        $visible = Catalog::visibleColumns($t, $p);
        $cols = Catalog::columnMap($visible);
        $qb = new QueryBuilder($cols);
        $filters = (array)$r->input('filters', []);
        $q = $r->input('q');
        $where = $qb->where($filters, is_string($q) ? $q : null);
        $order = $qb->orderBy(is_array($r->input('sort')) ? $r->input('sort') : null);
        $per = $r->int('per_page', 50, 1, 500);
        $page = $r->int('page', 1, 1, 200000);
        $want = array_values(array_filter((array)$r->input('columns', []), fn($c) => isset($cols[$c])));
        if (!$want) {
            $want = array_keys($cols);
        }
        $sel = implode(', ', array_merge(['`_rid`', '`_src`', '`_line`'], array_map([ClickHouse::class, 'ident'], $want)));
        $tbl = Catalog::physical($t['ch_table']);
        $t0 = hrtime(true);
        $res = ClickHouse::select("SELECT $sel FROM $tbl $where $order LIMIT $per OFFSET " . (($page - 1) * $per), $qb->params());
        $ms = (int)((hrtime(true) - $t0) / 1e6);
        $total = null;
        $totalKind = 'exact';
        if ($where === '') {
            $total = (int)$t['row_count'];
        } else {
            try {
                $total = (int)ClickHouse::select("SELECT count() AS n FROM $tbl $where", $qb->params(), ['max_execution_time' => 5])['rows'][0]['n'];
            } catch (ClickHouseException $e) {
                $total = null;
                $totalKind = 'unknown';
            }
        }
        return ['rows' => $res['rows'], 'columns' => array_map(fn($c) => $cols[$c], $want), 'all_columns' => $visible,
            'total' => $total, 'total_kind' => $totalKind, 'page' => $page, 'per_page' => $per, 'ms' => $ms,
            'version' => ['version_no' => (int)$t['version_no'], 'published_at' => $t['published_at']]];
    }

    public static function record(Request $r): array
    {
        $p = Auth::requireUser($r);
        return ['record' => self::recordData($p, $r->params['id'], (int)$r->params['tid'], $r->params['rid'])];
    }

    public static function recordData($p, string $dbId, int $tid, string $rid): array
    {
        $db = Auth::requireDatabase($p, $dbId);
        $t = Catalog::table($dbId, $tid);
        $cols = Catalog::visibleColumns($t, $p);
        $sel = implode(', ', array_merge(['`_rid`', '`_src`', '`_line`'], array_map(fn($c) => ClickHouse::ident($c['col']), $cols)));
        $rows = ClickHouse::select("SELECT $sel FROM " . Catalog::physical($t['ch_table']) . ' WHERE _rid = {rid:String} LIMIT 1', ['rid' => $rid])['rows'];
        if (!$rows) {
            throw new HttpException(404, 'Record not found in the published version');
        }
        $row = $rows[0];
        $fields = [];
        foreach ($cols as $c) {
            $fields[] = ['col' => $c['col'], 'name' => $c['name'], 'type' => $c['type'], 'value' => $row[$c['col']] ?? null];
        }
        return ['database_id' => $db['id'], 'database_name' => $db['name'], 'table_id' => $tid, 'table' => $t['name'],
            'record_id' => $rid, 'source' => $row['_src'], 'line' => (int)$row['_line'], 'fields' => $fields,
            'version_no' => (int)$t['version_no']];
    }

    public static function duplicates(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireDatabase($p, $r->params['id']);
        $t = Catalog::table($r->params['id'], (int)$r->params['tid']);
        $cols = Catalog::columnMap(Catalog::visibleColumns($t, $p));
        $col = (string)$r->input('col', '');
        if (!isset($cols[$col])) {
            throw new HttpException(422, 'Choose a visible column');
        }
        $c = ClickHouse::ident($col);
        $tbl = Catalog::physical($t['ch_table']);
        $blank = in_array($cols[$col]['type'], ['String', 'JSON'], true) ? "isNotNull($c) AND $c != ''" : "isNotNull($c)";
        $rows = ClickHouse::select("SELECT toString($c) AS value, count() AS n FROM $tbl WHERE $blank GROUP BY value HAVING n > 1 ORDER BY n DESC, value LIMIT 50", [], ['max_execution_time' => 30])['rows'];
        $summary = ClickHouse::select("SELECT count() AS dup_values, sum(n) AS dup_rows FROM (SELECT count() AS n FROM $tbl WHERE $blank GROUP BY $c HAVING n > 1)", [], ['max_execution_time' => 30])['rows'][0];
        return ['col' => $col, 'top' => $rows, 'duplicate_values' => (int)$summary['dup_values'], 'duplicate_rows' => (int)$summary['dup_rows'], 'kind' => 'exact'];
    }

    public static function quality(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $out = [];
        foreach (Catalog::publishedTables($db['id']) as $t) {
            $prof = Db::one('SELECT profile, computed_at FROM table_profiles WHERE table_id = ? AND version_id = ?', [(int)$t['id'], (int)$t['version_id']]);
            $profile = $prof ? json_decode($prof['profile'], true) : null;
            if ($profile && !$p->canSeeHidden()) {
                $hidden = array_column(array_filter($t['columns'], fn($c) => !empty($c['hidden'])), 'col');
                $profile['columns'] = array_values(array_filter($profile['columns'], fn($c) => !in_array($c['col'], $hidden, true)));
            }
            $out[] = ['table_id' => (int)$t['id'], 'table' => $t['name'], 'version_no' => (int)$t['version_no'], 'published_at' => $t['published_at'],
                'computed_at' => $prof['computed_at'] ?? null, 'profile' => $profile, 'columns' => Catalog::visibleColumns($t, $p)];
        }
        $refresh = Db::one("SELECT id, status FROM jobs WHERE database_id = ? AND type = 'analytics_refresh' ORDER BY id DESC LIMIT 1", [$db['id']]);
        return ['tables' => $out, 'refresh_job' => $refresh];
    }

    public static function refreshQuality(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $id = Jobs::enqueue('analytics_refresh', ['database_id' => $db['id']], $p, $db['id'], 'Refresh data quality', 50);
        return ['job_id' => $id];
    }

    // ---- search settings -------------------------------------------------------------
    public static function searchSettings(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $tables = [];
        foreach (Catalog::publishedTables($db['id']) as $t) {
            $tables[] = [
                'table_id' => (int)$t['id'], 'table' => $t['name'], 'index_version_id' => null,
                'columns' => array_map(fn($c) => ['col' => $c['col'], 'name' => $c['name'], 'type' => $c['type']], Catalog::visibleColumns($t, $p)),
                'fields' => Db::all('SELECT col, id_type, country, enabled FROM search_fields WHERE table_id = ? ORDER BY col', [(int)$t['id']]),
                'index_entries' => self::indexCount((int)$t['id'], $db['id']),
            ];
        }
        $jobs = Db::all("SELECT id, status, title, created_at FROM jobs WHERE database_id = ? AND type = 'reindex' ORDER BY id DESC LIMIT 5", [$db['id']]);
        return ['search_enabled' => (bool)$db['search_enabled'], 'phone_country' => $db['phone_country'], 'tables' => $tables, 'reindex_jobs' => $jobs,
            'countries' => array_keys(Normalizer::COUNTRIES)];
    }

    private static function indexCount(int $tableId, string $dbId): ?int
    {
        $iv = Db::value('SELECT tv.index_version_id FROM catalog_databases d JOIN table_versions tv ON tv.version_id = d.active_version_id AND tv.table_id = ? WHERE d.id = ?', [$tableId, $dbId]);
        if (!$iv) {
            return null;
        }
        try {
            return (int)ClickHouse::select('SELECT count() AS n FROM ' . ClickHouse::ident(ClickHouse::db()) . '.lookup_index WHERE table_id = {t:UInt64} AND version_id = {v:UInt64}',
                ['t' => $tableId, 'v' => (int)$iv])['rows'][0]['n'];
        } catch (\Throwable) {
            return null;
        }
    }

    /**
     * Save field mappings for one table. Disabling a field applies immediately (query-time filter);
     * adding a field or changing its country requires a rebuilt index generation (reindex job),
     * and searches keep using the current index until the new one is published.
     */
    public static function saveSearchSettings(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $db = Auth::requireDatabase($p, $r->params['id']);
        $in = $r->json();
        $tid = (int)($in['table_id'] ?? 0);
        $t = Catalog::table($db['id'], $tid);
        $cols = Catalog::columnMap($t['columns']);
        $needReindex = false;
        Db::tx(function () use ($in, $tid, $cols, &$needReindex) {
            $existing = [];
            foreach (Db::all('SELECT * FROM search_fields WHERE table_id = ?', [$tid]) as $f) {
                $existing[$f['col'] . '|' . $f['id_type']] = $f;
            }
            $seen = [];
            foreach ((array)($in['fields'] ?? []) as $f) {
                $col = (string)($f['col'] ?? '');
                $type = (string)($f['id_type'] ?? '');
                if (!isset($cols[$col]) || !in_array($type, ['mobile', 'email'], true)) {
                    throw new HttpException(422, "Invalid search field $col/$type");
                }
                $country = !empty($f['country']) ? strtoupper((string)$f['country']) : null;
                if ($country && !isset(Normalizer::COUNTRIES[$country])) {
                    throw new HttpException(422, 'Unsupported country');
                }
                $enabled = (bool)($f['enabled'] ?? true);
                $k = "$col|$type";
                $seen[$k] = true;
                $old = $existing[$k] ?? null;
                if ($enabled && (!$old || !$old['enabled'] || $old['country'] !== $country)) {
                    $needReindex = true;
                }
                Db::query('INSERT INTO search_fields (table_id, col, id_type, country, enabled) VALUES (?, ?, ?, ?, ?)
                           ON CONFLICT (table_id, col, id_type) DO UPDATE SET country = EXCLUDED.country, enabled = EXCLUDED.enabled',
                    [$tid, $col, $type, $country, $enabled]);
            }
            foreach ($existing as $k => $f) {
                if (!isset($seen[$k])) {
                    Db::query('UPDATE search_fields SET enabled = false WHERE id = ?', [(int)$f['id']]);
                }
            }
        });
        $job = null;
        if ($needReindex) {
            $job = Jobs::enqueue('reindex', ['database_id' => $db['id'], 'table_id' => $tid], $p, $db['id'], "Rebuild lookup index for {$t['name']}", 60);
        }
        return ['reindex_job_id' => $job] + self::searchSettings($r);
    }
}
