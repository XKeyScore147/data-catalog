<?php
declare(strict_types=1);

namespace DataCatalog\Controllers;

use DataCatalog\{Auth, Catalog, Config, Crypto, Db, HttpException, Jobs, Normalizer, Request, Storage, Worker};

/** Import wizard: browse server-side paths, discover/preview sources, group/validate files, archives, dumps, start. */
final class ImportController
{
    private static function editor(Request $r)
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        return $p;
    }

    public static function browse(Request $r): array
    {
        self::editor($r);
        $paths = Config::paths();
        $path = (string)$r->input('path', $paths['incoming']);
        $real = Storage::resolveInside($path, Storage::importRoots());
        if (!is_dir($real)) {
            throw new HttpException(422, 'Not a directory');
        }
        $entries = [];
        $it = new \DirectoryIterator($real);
        foreach ($it as $f) {
            if ($f->isDot() || str_starts_with($f->getFilename(), '.')) {
                continue;
            }
            $entries[] = ['name' => $f->getFilename(), 'path' => $f->getPathname(), 'is_dir' => $f->isDir(),
                'size_bytes' => $f->isFile() ? $f->getSize() : null, 'modified' => gmdate('c', $f->getMTime())];
            if (count($entries) >= 5000) {
                break;
            }
        }
        usort($entries, fn($a, $b) => [$b['is_dir'], strnatcasecmp($a['name'], $b['name'])] <=> [$a['is_dir'], 0]);
        $roots = [['label' => 'Incoming', 'path' => $paths['incoming']], ['label' => 'Staging', 'path' => $paths['staging']]];
        $parent = dirname($real);
        $inRoots = false;
        foreach (Storage::importRoots() as $root) {
            $rr = realpath($root);
            if ($rr && ($parent === $rr || str_starts_with($parent, $rr . '/'))) {
                $inRoots = true;
            }
        }
        return ['path' => $real, 'parent' => $inRoots && $real !== realpath($paths['incoming']) && $real !== realpath($paths['staging']) ? $parent : null,
            'entries' => $entries, 'roots' => $roots, 'truncated' => count($entries) >= 5000];
    }

    public static function discover(Request $r): array
    {
        self::editor($r);
        $in = $r->json();
        if (!empty($in['connection_id'])) {
            return Worker::cli('discover', ['connection_id' => (int)$in['connection_id']], 60);
        }
        $path = Storage::resolveInside((string)($in['path'] ?? ''), Storage::importRoots());
        return Worker::cli('discover', ['path' => $path], 60);
    }

    public static function preview(Request $r): array
    {
        self::editor($r);
        $in = $r->json();
        if (!empty($in['connection_id'])) {
            return Worker::cli('preview', ['connection_id' => (int)$in['connection_id'], 'ref' => (string)$in['ref'], 'limit' => 20], 60);
        }
        $path = Storage::resolveInside((string)($in['path'] ?? ''), Storage::importRoots());
        return Worker::cli('preview', ['path' => $path, 'format' => $in['format'] ?? null, 'limit' => 20], 30);
    }

    public static function groups(Request $r): array
    {
        self::editor($r);
        $paths = array_map(fn($p) => Storage::resolveInside((string)$p, Storage::importRoots()), (array)$r->input('paths', []));
        if (!$paths) {
            throw new HttpException(422, 'Select at least one file');
        }
        return Worker::cli('groups', ['paths' => $paths], 30);
    }

    public static function validateGroup(Request $r): array
    {
        self::editor($r);
        $in = $r->json();
        $files = array_map(fn($p) => Storage::resolveInside((string)$p, Storage::importRoots()), (array)($in['files'] ?? []));
        return Worker::cli('validate_group', ['files' => $files, 'format' => $in['format'] ?? [], 'columns' => (array)($in['columns'] ?? [])], 120);
    }

    public static function inspectArchives(Request $r): array
    {
        self::editor($r);
        $paths = array_map(fn($p) => Storage::resolveInside((string)$p, Storage::importRoots()), (array)$r->input('paths', []));
        return Worker::cli('inspect_archives', ['paths' => $paths], 30);
    }

    public static function extract(Request $r): array
    {
        $p = self::editor($r);
        $set = (array)$r->input('set', []);
        $parts = array_map(fn($x) => Storage::resolveInside((string)$x, Storage::importRoots()), (array)($set['parts'] ?? []));
        if (!$parts) {
            throw new HttpException(422, 'No archive parts selected');
        }
        if (!empty($set['missing'])) {
            throw new HttpException(422, 'Archive set is incomplete: missing ' . implode(', ', (array)$set['missing']));
        }
        $set['parts'] = $parts;
        $id = Jobs::enqueue('extract_archive', ['set' => $set], $p, null, 'Extract ' . basename((string)($set['base'] ?? $parts[0])));
        return ['job_id' => $id, 'staging_dir' => Config::paths()['staging'] . "/job_$id/extracted"];
    }

    public static function detectDump(Request $r): array
    {
        self::editor($r);
        $path = Storage::resolveInside((string)$r->input('path', ''), Storage::importRoots());
        return Worker::cli('detect_dump', ['path' => $path], 30);
    }

    public static function restore(Request $r): array
    {
        $p = self::editor($r);
        $in = $r->json();
        $path = Storage::resolveInside((string)($in['path'] ?? ''), Storage::importRoots());
        $engine = (string)($in['engine'] ?? '');
        if (!in_array($engine, ['postgresql', 'mysql', 'mongodb'], true)) {
            throw new HttpException(422, 'Automatic restore supports postgresql, mysql and mongodb dumps');
        }
        $id = Jobs::enqueue('restore_dump', ['path' => $path, 'engine' => $engine, 'format' => $in['format'] ?? null], $p, null,
            "Restore $engine dump " . basename($path) . ' into staging');
        return ['job_id' => $id];
    }

    // ---- connections ---------------------------------------------------------------------
    public static function connections(Request $r): array
    {
        self::editor($r);
        $rows = Db::all('SELECT id, name, type, config, created_at FROM connections ORDER BY name');
        foreach ($rows as &$c) {
            $c = Db::decode($c, 'config');
            unset($c['config']['password']);
        }
        return ['connections' => $rows];
    }

    public static function saveConnection(Request $r): array
    {
        $p = self::editor($r);
        $in = $r->json();
        $type = (string)($in['type'] ?? '');
        if (!in_array($type, ['mysql', 'mongodb', 'postgresql', 'sqlserver', 'clickhouse'], true)) {
            throw new HttpException(422, 'Unsupported connection type');
        }
        if ($type === 'clickhouse' && isset($in['database']) && $in['database'] !== ''
            && !preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', (string)$in['database'])) {
            throw new HttpException(422, 'ClickHouse database must be a plain name, e.g. hdd_import');
        }
        $name = trim((string)($in['name'] ?? ''));
        if ($name === '') {
            throw new HttpException(422, 'Connection name is required');
        }
        $cfg = [];
        foreach ($type === 'clickhouse' ? ['database'] : ['host', 'port', 'user', 'database', 'socket'] as $k) {
            if (isset($in[$k]) && $in[$k] !== '') {
                $cfg[$k] = (string)$in[$k];
            }
        }
        // the password (or full MongoDB URI incl. credentials) is stored encrypted
        // ClickHouse sources use the portal's own ClickHouse account (read access via CH_IMPORT_DATABASES)
        $secret = $type === 'mongodb' ? (string)($in['uri'] ?? '') : ($type === 'clickhouse' ? '' : (string)($in['password'] ?? ''));
        if ($type === 'mongodb' && !preg_match('#^mongodb(\+srv)?://#', $secret)) {
            throw new HttpException(422, 'MongoDB URI must start with mongodb:// or mongodb+srv://');
        }
        if ($type === 'mongodb') {
            $cfg['uri_display'] = preg_replace('#//([^:@/]+):[^@/]*@#', '//$1:***@', $secret);
        }
        $id = (int)Db::value('INSERT INTO connections (name, type, config, secret, created_by) VALUES (?, ?, ?::jsonb, ?, ?) RETURNING id',
            [$name, $type, json_encode($cfg), $secret !== '' ? Crypto::encrypt($secret) : null, $p->id]);
        return ['id' => $id] + self::connections($r);
    }

    public static function deleteConnection(Request $r): array
    {
        self::editor($r);
        Db::query('DELETE FROM connections WHERE id = ?', [(int)$r->params['cid']]);
        return self::connections($r);
    }

    public static function testConnection(Request $r): array
    {
        self::editor($r);
        return Worker::cli('test_connection', ['connection_id' => (int)$r->params['cid']], 30);
    }

    // ---- start import --------------------------------------------------------------------
    /**
     * Body: {target: {mode: create|refresh, database_id?, name?, description?, tags?, phone_country?},
     *        connection_id?, tables: [{name, kind, format, inputs:[{path|ref, column_map}], columns:[...], search:[...]}],
     *        auto_publish?: bool, drop_tables?: [table_id]}
     */
    public static function start(Request $r): array
    {
        $p = self::editor($r);
        Storage::requireReady();
        $in = $r->json();
        $target = (array)($in['target'] ?? []);
        $mode = ($target['mode'] ?? 'create') === 'refresh' ? 'refresh' : 'create';
        $tables = (array)($in['tables'] ?? []);
        if (!$tables) {
            throw new HttpException(422, 'Map at least one table');
        }
        $connectionId = !empty($in['connection_id']) ? (int)$in['connection_id'] : null;
        if ($connectionId && !Db::value('SELECT 1 FROM connections WHERE id = ?', [$connectionId])) {
            throw new HttpException(404, 'Connection not found');
        }
        $clean = [];
        $names = [];
        foreach ($tables as $t) {
            $clean[] = self::cleanTable((array)$t, $connectionId);
            $n = strtolower(end($clean)['name']);
            if (isset($names[$n])) {
                throw new HttpException(422, "Duplicate table name: {$n}");
            }
            $names[$n] = true;
        }
        if ($mode === 'create') {
            $db = DatabaseController::createDb($p, [
                'name' => $target['name'] ?? '', 'description' => $target['description'] ?? '', 'tags' => $target['tags'] ?? [],
                'phone_country' => $target['phone_country'] ?? null, 'id' => $target['database_id'] ?? null,
                'source_type' => $connectionId ? (string)Db::value('SELECT type FROM connections WHERE id = ?', [$connectionId]) : ($clean[0]['kind'] ?? 'csv'),
            ]);
        } else {
            $db = Auth::requireDatabase($p, (string)($target['database_id'] ?? ''));
            $running = Db::value("SELECT id FROM jobs WHERE database_id = ? AND type IN ('import','reindex') AND status IN ('queued','running','cancelling')", [$db['id']]);
            if ($running) {
                throw new HttpException(409, "Job $running is already importing into this database; wait for it or cancel it first");
            }
        }
        $payload = ['database_id' => $db['id'], 'mode' => $mode, 'tables' => $clean, 'auto_publish' => (bool)($in['auto_publish'] ?? true), 'keep_other' => (bool)($in['keep_other'] ?? true),
            'drop_tables' => array_map('intval', (array)($in['drop_tables'] ?? []))];
        $files = array_sum(array_map(fn($t) => count($t['inputs']), $clean));
        $title = ($mode === 'create' ? 'Import' : 'Refresh') . " {$db['name']}: " . count($clean) . ' table(s), ' . $files . ($connectionId ? ' source(s)' : ' file(s)');
        $id = Jobs::enqueue('import', $payload, $p, $db['id'], $title);
        return ['job_id' => $id, 'database_id' => $db['id']];
    }

    private static function cleanTable(array $t, ?int $connectionId): array
    {
        $name = trim((string)($t['name'] ?? ''));
        if ($name === '' || strlen($name) > 120) {
            throw new HttpException(422, 'Every table needs a name');
        }
        $cols = [];
        $used = [];
        foreach ((array)($t['columns'] ?? []) as $c) {
            if (isset($c['include']) && !$c['include']) {
                continue;
            }
            $col = (string)($c['col'] ?? '');
            if (!preg_match('/^[a-z][a-z0-9_]{0,62}$/', $col) || isset($used[$col])) {
                throw new HttpException(422, "Invalid or duplicate column id '$col' in $name (lowercase letters, digits, _)");
            }
            $used[$col] = true;
            $type = (string)($c['type'] ?? 'String');
            if (!in_array($type, Catalog::TYPES, true)) {
                throw new HttpException(422, "Unsupported type $type");
            }
            $cols[] = array_filter([
                'source' => (string)($c['source'] ?? ''), 'name' => trim((string)($c['name'] ?? $col)) ?: $col, 'col' => $col,
                'type' => $type, 'format' => $c['format'] ?? null, 'hidden' => !empty($c['hidden']),
            ], fn($v) => $v !== null);
        }
        if (!$cols) {
            throw new HttpException(422, "Table $name has no columns selected");
        }
        $inputs = [];
        foreach ((array)($t['inputs'] ?? []) as $i) {
            if ($connectionId) {
                $ref = (string)($i['ref'] ?? '');
                if ($ref === '') {
                    throw new HttpException(422, 'Missing source table reference');
                }
                $inputs[] = ['path' => $ref, 'column_map' => (object)[]];
            } else {
                $path = Storage::resolveInside((string)($i['path'] ?? ''), Storage::importRoots());
                $map = [];
                foreach ((array)($i['column_map'] ?? []) as $from => $to) {
                    $map[(string)$from] = (string)$to;
                }
                $inputs[] = ['path' => $path, 'column_map' => (object)$map];
            }
        }
        if (!$inputs) {
            throw new HttpException(422, "Table $name has no input files");
        }
        $search = [];
        foreach ((array)($t['search'] ?? []) as $s) {
            if (!isset($used[$s['col'] ?? '']) || !in_array($s['id_type'] ?? '', ['mobile', 'email'], true)) {
                throw new HttpException(422, 'Invalid search field mapping');
            }
            $c = !empty($s['country']) ? strtoupper((string)$s['country']) : null;
            if ($c && !isset(Normalizer::COUNTRIES[$c])) {
                throw new HttpException(422, 'Unsupported phone country');
            }
            $search[] = ['col' => $s['col'], 'id_type' => $s['id_type'], 'country' => $c];
        }
        $fmt = (array)($t['format'] ?? []);
        $fmtClean = [];
        foreach (['delimiter', 'encoding', 'quotechar'] as $k) {
            if (isset($fmt[$k]) && $fmt[$k] !== '') {
                $fmtClean[$k] = (string)$fmt[$k];
            }
        }
        if (isset($fmt['has_header'])) {
            $fmtClean['has_header'] = (bool)$fmt['has_header'];
        }
        return ['name' => $name, 'kind' => (string)($t['kind'] ?? 'csv'), 'format' => (object)$fmtClean, 'columns' => $cols,
            'inputs' => $inputs, 'search' => $search, 'connection_id' => $connectionId, 'source_ref' => (string)($t['source_ref'] ?? '')];
    }
}
