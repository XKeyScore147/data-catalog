<?php
declare(strict_types=1);

namespace DataCatalog\Controllers;

use DataCatalog\{Auth, Catalog, ClickHouse, ClickHouseException, Db, HttpException, LookupService, Principal, Request};

/** Global Search (browser), REST API v1, API key management, request logs. */
final class SearchController
{
    // ---- browser -----------------------------------------------------------------------
    public static function uiSearch(Request $r): array
    {
        $p = Auth::requireUser($r);
        return self::logged($r, $p, function () use ($p, $r) {
            $res = self::run($p, $r->json());
            // the browser shows each hit as a full record card: attach the rows in one lookup per table
            $records = self::recordsFor($p, $res['results']);
            foreach ($res['results'] as &$x) {
                $x['record'] = $records[$x['table_id'] . ':' . $x['version_id'] . ':' . $x['record_id']] ?? null;
            }
            unset($x);
            return $res;
        }, '/ui/search');
    }

    public static function uiDatabases(Request $r): array
    {
        $p = Auth::requireUser($r);
        return ['databases' => self::searchableDatabases($p)];
    }

    // ---- REST API v1 -------------------------------------------------------------------
    public static function apiSearch(Request $r): array
    {
        $p = Auth::requireApiPrincipal($r);
        Auth::enforceRateLimit($p);
        return self::logged($r, $p, function () use ($p, $r) {
            $in = $r->json();
            $res = self::run($p, $in);
            $withRecord = filter_var($in['include_record'] ?? true, FILTER_VALIDATE_BOOLEAN);
            $records = $withRecord ? self::recordsFor($p, $res['results']) : [];
            // contract: result records only carry the documented fields
            $res['results'] = array_map(function ($x) use ($withRecord, $records) {
                $o = [
                    'database_id' => $x['database_id'], 'database_name' => $x['database_name'], 'table' => $x['table'],
                    'record_id' => $x['record_id'], 'matched_fields' => $x['matched_fields'], 'value' => $x['value'], 'stored_values' => $x['stored_values'], 'masked_value' => $x['masked_value'],
                ];
                if ($withRecord) {
                    $o['record'] = $records[$x['table_id'] . ':' . $x['version_id'] . ':' . $x['record_id']] ?? null;
                }
                return $o;
            }, $res['results']);
            return $res;
        }, '/api/v1/search');
    }

    public static function apiDatabases(Request $r): array
    {
        $p = Auth::requireApiPrincipal($r);
        Auth::enforceRateLimit($p);
        return self::logged($r, $p, fn() => ['databases' => self::searchableDatabases($p)], '/api/v1/databases');
    }

    /**
     * Full rows for a page of search hits: one primary-key lookup per table (tables are ORDER BY _rid).
     * Keys "table_id:version_id:record_id" => {column name => value}; hidden columns stay hidden.
     */
    private static function recordsFor(Principal $p, array $results): array
    {
        $byTable = [];
        foreach ($results as $x) {
            $byTable[$x['database_id'] . '|' . $x['table_id'] . '|' . $x['version_id']][] = $x['record_id'];
        }
        $out = [];
        foreach ($byTable as $k => $rids) {
            [$dbId, $tid, $vid] = explode('|', $k);
            try {
                $t = Catalog::table($dbId, (int)$tid);   // active published version (lookup keys carry its data version)
            } catch (HttpException $e) {
                continue;   // version no longer readable: leave record null
            }
            $cols = Catalog::visibleColumns($t, $p);
            $sel = implode(', ', array_merge(['`_rid`'], array_map(fn($c) => ClickHouse::ident($c['col']), $cols)));
            $rows = ClickHouse::select("SELECT $sel FROM " . Catalog::physical($t['ch_table']) . ' WHERE _rid IN {rids:Array(String)}',
                ['rids' => array_values(array_unique($rids))], ['max_execution_time' => 20])['rows'];
            foreach ($rows as $row) {
                $rec = [];
                foreach ($cols as $c) {
                    $rec[$c['name']] = $row[$c['col']] ?? null;
                }
                $out[$tid . ':' . $vid . ':' . $row['_rid']] = $rec;
            }
        }
        return $out;
    }

    private static function run(Principal $p, array $in): array
    {
        try {
            return LookupService::search($p, $in);
        } catch (ClickHouseException $e) {
            throw new HttpException($e->getCode() === 504 ? 504 : 503, 'Search backend unavailable or timed out');
        }
    }

    private static function searchableDatabases(Principal $p): array
    {
        $ids = Auth::databaseIds($p);
        $rows = Db::all(
            "SELECT d.id AS database_id, d.name, v.version_no, v.published_at,
                    array_to_json(array_agg(DISTINCT sf.id_type)) AS identifier_types
               FROM catalog_databases d
               JOIN import_versions v ON v.id = d.active_version_id
               JOIN table_versions tv ON tv.version_id = d.active_version_id
               JOIN search_fields sf ON sf.table_id = tv.table_id AND sf.enabled
              WHERE d.search_enabled AND d.status <> 'archived'" . ($ids === null ? '' : ' AND d.id = ANY(?::text[])') . '
              GROUP BY d.id, d.name, v.version_no, v.published_at ORDER BY d.name',
            $ids === null ? [] : [Db::pgArray($ids)]
        );
        return array_map(function ($r) {
            $r['identifier_types'] = json_decode($r['identifier_types'], true);
            $r['version_no'] = (int)$r['version_no'];
            return $r;
        }, $rows);
    }

    /** Request log without raw search values. */
    private static function logged(Request $r, Principal $p, callable $fn, string $path): array
    {
        $t0 = hrtime(true);
        $status = 200;
        $count = null;
        $err = null;
        try {
            $res = $fn();
            $count = isset($res['results']) ? count($res['results']) : (isset($res['databases']) ? count($res['databases']) : null);
            return $res;
        } catch (HttpException $e) {
            $status = $e->getCode();
            $err = $e->getMessage();
            throw $e;
        } finally {
            $in = $r->method === 'POST' ? $r->json() : [];
            Db::query('INSERT INTO api_request_log (key_id, user_id, method, path, status, duration_ms, search_type, scope, database_id, result_count, error)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
                $p->kind === 'api_key' ? $p->id : null, $p->kind === 'user' ? $p->id : null, $r->method, $path, $status,
                (int)((hrtime(true) - $t0) / 1e6),
                in_array($in['type'] ?? null, ['mobile', 'email'], true) ? $in['type'] : null,
                in_array($in['scope'] ?? null, ['all', 'database'], true) ? $in['scope'] : null,
                is_string($in['database_id'] ?? null) ? substr($in['database_id'], 0, 80) : null,
                $count, $err ? substr($err, 0, 300) : null,
            ]);
        }
    }

    // ---- API keys ----------------------------------------------------------------------
    public static function keys(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        $rows = Db::all('SELECT k.id, k.name, k.key_prefix, k.all_databases, k.rate_limit_per_minute, k.created_at, k.last_used_at, k.revoked_at,
                                u.username AS created_by,
                                coalesce((SELECT array_to_json(array_agg(database_id)) FROM api_key_databases WHERE key_id = k.id), \'[]\') AS databases,
                                (SELECT count(*) FROM api_request_log l WHERE l.key_id = k.id AND l.ts > now() - interval \'24 hours\') AS requests_24h
                           FROM api_keys k LEFT JOIN users u ON u.id = k.created_by ORDER BY k.revoked_at IS NOT NULL, k.id DESC');
        foreach ($rows as &$k) {
            $k['databases'] = json_decode($k['databases'], true);
        }
        return ['keys' => $rows];
    }

    public static function createKey(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        $in = $r->json();
        $name = trim((string)($in['name'] ?? ''));
        if ($name === '') {
            throw new HttpException(422, 'Key name is required');
        }
        $all = !empty($in['all_databases']);
        $dbs = array_values(array_unique(array_map('strval', (array)($in['databases'] ?? []))));
        if (!$all && !$dbs) {
            throw new HttpException(422, 'Grant at least one database or all databases');
        }
        $limit = max(1, min(100000, (int)($in['rate_limit_per_minute'] ?? \DataCatalog\Config::int('API_DEFAULT_RATE_LIMIT_PER_MINUTE', 120))));
        $prefix = 'dck_' . strtolower(substr(bin2hex(random_bytes(6)), 0, 8));
        $secret = '';
        $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
        for ($i = 0; $i < 40; $i++) {
            $secret .= $alphabet[random_int(0, strlen($alphabet) - 1)];
        }
        $full = $prefix . '_' . $secret;
        $id = Db::tx(function () use ($name, $prefix, $full, $all, $limit, $p, $dbs) {
            $id = (int)Db::value('INSERT INTO api_keys (name, key_prefix, key_hash, all_databases, rate_limit_per_minute, created_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
                [$name, $prefix, hash('sha256', $full), $all, $limit, $p->id]);
            foreach ($dbs as $d) {
                if (!Db::value('SELECT 1 FROM catalog_databases WHERE id = ?', [$d])) {
                    throw new HttpException(422, "Unknown database $d");
                }
                Db::query('INSERT INTO api_key_databases (key_id, database_id) VALUES (?, ?)', [$id, $d]);
            }
            return $id;
        });
        // the full key is returned exactly once
        return ['id' => $id, 'key' => $full, 'key_prefix' => $prefix, 'notice' => 'Copy this key now. It is stored only as a hash and cannot be shown again.'];
    }

    public static function updateKey(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        $id = (int)$r->params['kid'];
        $in = $r->json();
        Db::tx(function () use ($id, $in) {
            if (isset($in['rate_limit_per_minute'])) {
                Db::query('UPDATE api_keys SET rate_limit_per_minute = ? WHERE id = ?', [max(1, (int)$in['rate_limit_per_minute']), $id]);
            }
            if (isset($in['all_databases'])) {
                Db::query('UPDATE api_keys SET all_databases = ? WHERE id = ?', [(bool)$in['all_databases'], $id]);
            }
            if (isset($in['databases'])) {
                Db::query('DELETE FROM api_key_databases WHERE key_id = ?', [$id]);
                foreach ((array)$in['databases'] as $d) {
                    Db::query('INSERT INTO api_key_databases (key_id, database_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [$id, (string)$d]);
                }
            }
        });
        return self::keys($r);
    }

    public static function revokeKey(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        Db::query('UPDATE api_keys SET revoked_at = now() WHERE id = ? AND revoked_at IS NULL', [(int)$r->params['kid']]);
        return self::keys($r);
    }

    public static function logs(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        $where = '1=1';
        $params = [];
        if ($k = $r->input('key_id')) {
            $where .= ' AND l.key_id = ?';
            $params[] = (int)$k;
        }
        $rows = Db::all("SELECT l.id, l.ts, l.method, l.path, l.status, l.duration_ms, l.search_type, l.scope, l.database_id, l.result_count, l.error,
                                k.key_prefix, k.name AS key_name, u.username
                           FROM api_request_log l LEFT JOIN api_keys k ON k.id = l.key_id LEFT JOIN users u ON u.id = l.user_id
                          WHERE $where ORDER BY l.id DESC LIMIT 200", $params);
        $stats = Db::one("SELECT count(*) AS n, round(avg(duration_ms)) AS avg_ms,
                                 percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms,
                                 count(*) FILTER (WHERE status >= 400) AS errors
                            FROM api_request_log WHERE ts > now() - interval '24 hours'");
        return ['logs' => $rows, 'stats_24h' => $stats];
    }
}
