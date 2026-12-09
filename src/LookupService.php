<?php
declare(strict_types=1);

namespace DataCatalog;

/**
 * Shared exact mobile/email lookup used by Global Search (browser) and POST /api/v1/search.
 * Queries the ClickHouse lookup index directly, restricted to:
 *   - databases the caller may access, that are search-enabled,
 *   - fields enabled for lookup and visible to the caller,
 *   - the *published* (table_id, data_version_id) of each table.
 * One result per record; all matched fields are listed.
 */
final class LookupService
{
    public const MAX_LIMIT = 100;

    /**
     * @return array{type:string, normalized:string, normalized_masked:string, scope:string, database_id:?string, results:array, next_cursor:?string, took_ms:int}
     */
    public static function search(Principal $p, array $in): array
    {
        $t0 = hrtime(true);
        $type = (string)($in['type'] ?? '');
        if (!in_array($type, ['mobile', 'email'], true)) {
            throw new HttpException(422, "type must be 'mobile' or 'email'");
        }
        $value = $in['value'] ?? null;
        if (!is_string($value) || trim($value) === '' || strlen($value) > 320) {
            throw new HttpException(422, 'value is required');
        }
        // a database_id without an explicit scope means "search that database"
        $scope = (string)($in['scope'] ?? (!empty($in['database_id']) ? 'database' : 'all'));
        if (!in_array($scope, ['all', 'database'], true)) {
            throw new HttpException(422, "scope must be 'all' or 'database'");
        }
        $limit = $in['limit'] ?? 25;
        if (!is_numeric($limit) || (int)$limit < 1) {
            throw new HttpException(422, 'limit must be a positive integer');
        }
        $limit = min(self::MAX_LIMIT, (int)$limit);

        $allowed = Auth::databaseIds($p);
        $dbIds = $allowed;
        $country = isset($in['country']) && is_string($in['country']) ? strtoupper($in['country']) : null;
        $databaseId = null;
        if ($scope === 'database') {
            $databaseId = $in['database_id'] ?? null;
            if (!is_string($databaseId) || $databaseId === '') {
                throw new HttpException(422, "database_id is required when scope is 'database'");
            }
            $db = Db::one('SELECT id, search_enabled, phone_country FROM catalog_databases WHERE id = ?', [$databaseId]);
            if (!$db || !Auth::canAccess($p, $databaseId)) {
                throw new HttpException(404, 'Database not found or not permitted for this caller');
            }
            if (!$db['search_enabled']) {
                throw new HttpException(422, 'Search is disabled for this database');
            }
            $dbIds = [$databaseId];
            $country ??= $db['phone_country'];
        }
        $country ??= Settings::get('default_phone_country', Config::get('DEFAULT_PHONE_COUNTRY', 'IN'));

        $norm = Normalizer::normalize($type, $value, $country);
        if ($norm === null) {
            throw new HttpException(422, $type === 'mobile'
                ? 'value is not a valid mobile number (use +<country code><number> or pass country)'
                : 'value is not a valid email address');
        }

        $cursor = null;
        if (!empty($in['cursor'])) {
            $cursor = json_decode((string)base64_decode(strtr((string)$in['cursor'], '-_', '+/'), true), true);
            if (!is_array($cursor) || count($cursor) !== 3) {
                throw new HttpException(422, 'Invalid cursor');
            }
        }

        $targets = Catalog::searchTargets($dbIds, $type, $p);
        $shown = $type === 'mobile' ? '+' . $norm : $norm;   // full value, unmasked
        $base = [
            'type' => $type,
            'normalized' => $shown,
            'normalized_masked' => $shown,                     // kept for existing API clients; no longer masked
            'scope' => $scope,
            'database_id' => $databaseId,
            'results' => [],
            'next_cursor' => null,
        ];
        if (!$targets) {
            return $base + ['took_ms' => (int)((hrtime(true) - $t0) / 1e6)];
        }
        $keys = [];
        $meta = [];
        foreach ($targets as $t) {
            $keys[] = $t['table_id'] . ':' . $t['data_version_id'] . ':' . $t['col'];
            $meta[$t['table_id']]['db'] = [$t['database_id'], $t['database_name'], $t['table']];
            $meta[$t['table_id']]['fields'][$t['col']] = $t['field_name'];
        }
        $params = ['t' => $type, 'v' => $norm, 'keys' => $keys, 'lim' => $limit + 1];
        $cursorSql = '';
        if ($cursor) {
            $cursorSql = 'AND (table_id, version_id, record_id) > ({ct:UInt64}, {cv:UInt64}, {cr:String})';
            $params += ['ct' => (int)$cursor[0], 'cv' => (int)$cursor[1], 'cr' => (string)$cursor[2]];
        }
        $db = ClickHouse::ident(ClickHouse::db());
        $sql = "SELECT database_id, table_id, version_id, record_id, groupUniqArray(field) AS fields,
                       groupUniqArray(5)(raw_value) AS stored_values
                  FROM $db.lookup_index
                 WHERE id_type = {t:String} AND norm_value = {v:String}
                   AND has({keys:Array(String)}, concat(toString(table_id), ':', toString(version_id), ':', field))
                   $cursorSql
                 GROUP BY database_id, table_id, version_id, record_id
                 ORDER BY table_id, version_id, record_id
                 LIMIT {lim:UInt32}";
        $rows = ClickHouse::select($sql, $params)['rows'];
        $hasMore = count($rows) > $limit;
        $rows = array_slice($rows, 0, $limit);
        $results = [];
        foreach ($rows as $r) {
            $tid = (int)$r['table_id'];
            [$dbid, $dbname, $tname] = $meta[$tid]['db'];
            $fields = array_values(array_unique(array_map(fn($f) => $meta[$tid]['fields'][$f] ?? $f, $r['fields'])));
            sort($fields);
            $results[] = [
                'database_id' => $dbid,
                'database_name' => $dbname,
                'table' => $tname,
                'table_id' => $tid,
                'version_id' => (int)$r['version_id'],
                'record_id' => $r['record_id'],
                'matched_fields' => $fields,
                'value' => $shown,
                'stored_values' => array_values($r['stored_values'] ?? []),   // as written in the record
                'masked_value' => $shown,                                      // kept for existing API clients; no longer masked
            ];
        }
        if ($hasMore && $rows) {
            $last = end($rows);
            $base['next_cursor'] = rtrim(strtr(base64_encode(json_encode([(int)$last['table_id'], (int)$last['version_id'], $last['record_id']])), '+/', '-_'), '=');
        }
        $base['results'] = $results;
        return $base + ['took_ms' => (int)((hrtime(true) - $t0) / 1e6)];
    }
}
