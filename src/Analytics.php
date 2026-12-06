<?php
declare(strict_types=1);

namespace DataCatalog;

/**
 * Dashboard widget queries (KPI, bar, line, table) against the published version, with
 * dashboard + widget filters, optional saved relationship join, and a result cache keyed
 * by spec + physical table version.
 */
final class Analytics
{
    public const AGGS = ['count', 'sum', 'avg', 'min', 'max', 'uniq', 'uniq_exact'];

    public static function widget(Principal $p, string $databaseId, array $w, array $dashFilters, bool $useCache = true): array
    {
        $type = (string)($w['type'] ?? 'kpi');
        if (!in_array($type, ['kpi', 'bar', 'line', 'table'], true)) {
            throw new HttpException(422, 'Unknown widget type');
        }
        $table = Catalog::table($databaseId, (int)($w['table_id'] ?? 0));
        $cols = Catalog::columnMap(Catalog::visibleColumns($table, $p));
        $rel = null;
        $relCols = [];
        if (!empty($w['relationship_id'])) {
            $rel = Db::one('SELECT * FROM relationships WHERE id = ? AND database_id = ?', [(int)$w['relationship_id'], $databaseId]);
            if (!$rel) {
                throw new HttpException(404, 'Relationship not found');
            }
            $otherId = (int)$rel['left_table_id'] === (int)$table['id'] ? (int)$rel['right_table_id'] : (int)$rel['left_table_id'];
            $other = Catalog::table($databaseId, $otherId);
            $relCols = Catalog::columnMap(Catalog::visibleColumns($other, $p));
        }
        $key = hash('sha256', json_encode([$w, $dashFilters, $table['ch_table'], $rel ? ($other['ch_table'] ?? '') : '', $p->canSeeHidden()]));
        if ($useCache) {
            $c = Db::one('SELECT result, computed_at FROM widget_cache WHERE cache_key = ?', [$key]);
            if ($c) {
                $r = json_decode($c['result'], true);
                $r['meta']['cached'] = true;
                return $r;
            }
        }
        $t0 = hrtime(true);
        $qb = new QueryBuilder($cols, 't', 'p');
        $from = Catalog::physical($table['ch_table']) . ' AS t';
        $rq = null;
        if ($rel) {
            $leftIsT = (int)$rel['left_table_id'] === (int)$table['id'];
            $tc = $leftIsT ? $rel['left_col'] : $rel['right_col'];
            $oc = $leftIsT ? $rel['right_col'] : $rel['left_col'];
            $rq = new QueryBuilder($relCols, 'r', 'q');
            $from .= ' LEFT JOIN ' . Catalog::physical($other['ch_table']) . ' AS r ON ' . $qb->col($tc) . ' = ' . $rq->col($oc);
        }
        // dashboard filters apply where the column exists on the widget table
        $filters = [];
        foreach (array_merge($dashFilters, (array)($w['filters'] ?? [])) as $f) {
            if (is_array($f) && isset($f['col']) && isset($cols[$f['col']])) {
                if (isset($f['table_id']) && (int)$f['table_id'] !== (int)$table['id'] && $f['table_id'] !== null) {
                    continue;
                }
                $filters[] = $f;
            }
        }
        $where = $qb->where($filters);
        $kind = 'exact';
        $groupExpr = function (string $g) use ($qb, $rq, $cols, $relCols, $w): array {
            if (str_starts_with($g, 'r.') && $rq) {
                $c = substr($g, 2);
                return [$rq->col($c), $relCols[$c]['type'] ?? 'String'];
            }
            return [$qb->col($g), $cols[$g]['type'] ?? 'String'];
        };
        $m = (array)($w['measure'] ?? ['agg' => 'count']);
        $agg = (string)($m['agg'] ?? 'count');
        if (!in_array($agg, self::AGGS, true)) {
            throw new HttpException(422, 'Unknown aggregation');
        }
        $measure = 'count()';
        if ($agg !== 'count') {
            $mc = (string)($m['col'] ?? '');
            [$mcol, $mtype] = $groupExpr($mc);
            if (in_array($agg, ['sum', 'avg'], true) && !QueryBuilder::isNumeric($mtype)) {
                throw new HttpException(422, "Column {$mc} is not numeric");
            }
            $measure = match ($agg) {
                'uniq' => "uniq($mcol)",
                'uniq_exact' => "uniqExact($mcol)",
                default => "$agg($mcol)",
            };
            if ($agg === 'uniq') {
                $kind = 'approximate';
            }
        }
        $params = $qb->params() + ($rq ? $rq->params() : []);
        $limit = max(1, min(1000, (int)($w['limit'] ?? 20)));
        switch ($type) {
            case 'kpi':
                $sql = "SELECT $measure AS value FROM $from $where";
                $rows = ClickHouse::select($sql, $params)['rows'];
                $result = ['value' => self::num($rows[0]['value'] ?? null)];
                break;
            case 'bar':
            case 'line':
                $g = (string)($w['group_by'] ?? '');
                if ($g === '') {
                    throw new HttpException(422, 'Choose a grouping column');
                }
                [$gcol, $gtype] = $groupExpr($g);
                if ($type === 'line' && QueryBuilder::isTemporal($gtype)) {
                    $bucket = match ((string)($w['bucket'] ?? 'month')) {
                        'day' => "toDate($gcol)", 'week' => "toMonday($gcol)", 'year' => "toStartOfYear($gcol)",
                        default => "toStartOfMonth($gcol)",
                    };
                    $sql = "SELECT toString($bucket) AS x, $measure AS y FROM $from $where" . ($where ? ' AND' : ' WHERE') . " isNotNull($gcol)
                            GROUP BY x ORDER BY x LIMIT 2000";
                } else {
                    $order = $type === 'line' ? 'x' : 'y DESC, x';
                    $sql = "SELECT toString($gcol) AS x, $measure AS y FROM $from $where GROUP BY x ORDER BY $order LIMIT $limit";
                }
                $rows = ClickHouse::select($sql, $params)['rows'];
                $result = ['points' => array_map(fn($r) => ['x' => $r['x'], 'y' => self::num($r['y'])], $rows)];
                break;
            default: // table
                $want = array_values(array_filter((array)($w['columns'] ?? []), fn($c) => isset($cols[$c])));
                if (!$want) {
                    $want = array_slice(array_keys($cols), 0, 8);
                }
                $sel = implode(', ', array_map(fn($c) => $qb->col($c) . ' AS ' . ClickHouse::ident($c), $want));
                $sql = "SELECT t._rid AS _rid, $sel FROM $from $where ORDER BY t._rid LIMIT $limit";
                $rows = ClickHouse::select($sql, $params)['rows'];
                $result = ['columns' => array_map(fn($c) => ['col' => $c, 'name' => $cols[$c]['name'], 'type' => $cols[$c]['type']], $want), 'rows' => $rows];
        }
        $out = [
            'result' => $result + ['kind' => $kind],
            'meta' => [
                'version_no' => (int)$table['version_no'],
                'published_at' => $table['published_at'],
                'computed_at' => gmdate('c'),
                'kind' => $kind,
                'cached' => false,
                'ms' => (int)((hrtime(true) - $t0) / 1e6),
                'table' => $table['name'],
            ],
        ];
        Db::query(
            'INSERT INTO widget_cache (cache_key, database_id, result) VALUES (?, ?, ?::jsonb)
             ON CONFLICT (cache_key) DO UPDATE SET result = EXCLUDED.result, computed_at = now()',
            [$key, $databaseId, json_encode($out)]
        );
        return $out;
    }

    private static function num(mixed $v): mixed
    {
        if (is_string($v) && is_numeric($v)) {
            return str_contains($v, '.') || str_contains($v, 'e') ? (float)$v : (int)$v;
        }
        return $v;
    }
}
