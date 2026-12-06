<?php
declare(strict_types=1);

namespace DataCatalog;

/**
 * Catalog metadata helpers: published versions, visible columns, physical table resolution.
 * Every read path (records, dashboards, search, exports) resolves data through the
 * database's *published* version, so a refresh in progress is invisible until publish.
 */
final class Catalog
{
    public const TYPES = ['String', 'Int64', 'Float64', 'Decimal', 'Date', 'DateTime', 'Bool', 'JSON'];

    public static function newDatabaseId(string $name): string
    {
        $slug = trim(preg_replace('/[^a-z0-9]+/', '_', strtolower($name)), '_') ?: 'database';
        $slug = substr($slug, 0, 40);
        $id = 'db_' . $slug;
        $n = 2;
        while (Db::value('SELECT 1 FROM catalog_databases WHERE id = ?', [$id])) {
            $id = 'db_' . $slug . '_' . $n++;
        }
        return $id;
    }

    /** Tables in the published version, with the physical ClickHouse table. */
    public static function publishedTables(string $databaseId): array
    {
        $rows = Db::all(
            'SELECT t.id, t.name, t.source_ref, tv.columns, tv.ch_table, tv.row_count, tv.rejected_count,
                    tv.version_id, tv.data_version_id, v.version_no, v.published_at
               FROM catalog_databases d
               JOIN table_versions tv ON tv.version_id = d.active_version_id
               JOIN catalog_tables t ON t.id = tv.table_id
               JOIN import_versions v ON v.id = d.active_version_id
              WHERE d.id = ?
              ORDER BY t.name',
            [$databaseId]
        );
        return array_map(fn($r) => Db::decode($r, 'columns'), $rows);
    }

    /** Published table, or (for a staged version, admins) a specific version. */
    public static function table(string $databaseId, int $tableId, ?int $versionId = null): array
    {
        if ($versionId === null) {
            $versionId = (int)Db::value('SELECT active_version_id FROM catalog_databases WHERE id = ?', [$databaseId]);
        }
        $r = Db::one(
            'SELECT t.id, t.name, t.database_id, tv.columns, tv.ch_table, tv.row_count, tv.version_id, tv.data_version_id,
                    v.version_no, v.published_at, v.status AS version_status
               FROM catalog_tables t
               JOIN table_versions tv ON tv.table_id = t.id AND tv.version_id = ?
               JOIN import_versions v ON v.id = tv.version_id
              WHERE t.id = ? AND t.database_id = ?',
            [$versionId, $tableId, $databaseId]
        );
        if (!$r) {
            throw new HttpException(404, 'Table not found in the published version');
        }
        return Db::decode($r, 'columns');
    }

    /** Columns the principal may see; hidden (sensitive) columns are admin-only. */
    public static function visibleColumns(array $table, Principal $p): array
    {
        return array_values(array_filter($table['columns'], fn($c) => empty($c['hidden']) || $p->canSeeHidden()));
    }

    public static function columnMap(array $columns): array
    {
        $m = [];
        foreach ($columns as $c) {
            $m[$c['col']] = $c;
        }
        return $m;
    }

    public static function physical(string $chTable): string
    {
        return ClickHouse::ident(ClickHouse::db()) . '.' . ClickHouse::ident($chTable);
    }

    /**
     * Published (table_id, data_version_id) pairs of searchable fields for the given databases.
     * @param string[]|null $databaseIds null = all
     * @return array<int,array{database_id:string,database_name:string,table_id:int,table:string,data_version_id:int,col:string,id_type:string}>
     */
    public static function searchTargets(?array $databaseIds, string $idType, Principal $p): array
    {
        $params = [$idType];
        $where = '';
        if ($databaseIds !== null) {
            if (!$databaseIds) {
                return [];
            }
            $where = ' AND d.id = ANY(?::text[])';
            $params[] = Db::pgArray($databaseIds);
        }
        $rows = Db::all(
            "SELECT d.id AS database_id, d.name AS database_name, t.id AS table_id, t.name AS table,
                    tv.index_version_id AS data_version_id, sf.col, sf.id_type, tv.columns
               FROM catalog_databases d
               JOIN table_versions tv ON tv.version_id = d.active_version_id
               JOIN catalog_tables t ON t.id = tv.table_id
               JOIN search_fields sf ON sf.table_id = t.id AND sf.enabled AND sf.id_type = ?
              WHERE d.search_enabled AND d.status <> 'archived' $where",
            $params
        );
        $out = [];
        foreach ($rows as $r) {
            $cols = self::columnMap(json_decode($r['columns'], true));
            $c = $cols[$r['col']] ?? null;
            if (!$c || (!empty($c['hidden']) && !$p->canSeeHidden())) {
                continue; // field not present in published version or not visible to caller
            }
            unset($r['columns']);
            $r['table_id'] = (int)$r['table_id'];
            $r['data_version_id'] = (int)$r['data_version_id'];
            $r['field_name'] = $c['name'];
            $out[] = $r;
        }
        return $out;
    }

    public static function versionInfo(string $databaseId): ?array
    {
        return Db::one(
            'SELECT v.id, v.version_no, v.published_at, v.status FROM catalog_databases d JOIN import_versions v ON v.id = d.active_version_id WHERE d.id = ?',
            [$databaseId]
        );
    }
}
