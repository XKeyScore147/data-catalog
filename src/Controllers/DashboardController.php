<?php
declare(strict_types=1);

namespace DataCatalog\Controllers;

use DataCatalog\{Analytics, Auth, Catalog, ClickHouseException, Db, HttpException, Request};

/** Dashboards, widget data, saved views, relationships. */
final class DashboardController
{
    public static function list(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $rows = Db::all('SELECT id, name, is_summary, widgets, filters, updated_at FROM dashboards WHERE database_id = ? ORDER BY is_summary DESC, name', [$db['id']]);
        return ['dashboards' => array_map(fn($d) => Db::decode($d, 'widgets', 'filters'), $rows)];
    }

    private static function validate(array $in): array
    {
        $name = trim((string)($in['name'] ?? ''));
        if ($name === '') {
            throw new HttpException(422, 'Dashboard name is required');
        }
        $widgets = [];
        foreach ((array)($in['widgets'] ?? []) as $w) {
            if (!is_array($w) || !in_array($w['type'] ?? '', ['kpi', 'bar', 'line', 'table'], true)) {
                throw new HttpException(422, 'Invalid widget');
            }
            foreach (['x', 'y', 'w', 'h'] as $k) {
                $w[$k] = max(0, min(48, (int)($w[$k] ?? 0)));
            }
            $w['w'] = max(2, min(12, $w['w']));
            $w['h'] = max(2, min(12, $w['h']));
            $w['id'] = (string)($w['id'] ?? bin2hex(random_bytes(4)));
            $widgets[] = $w;
        }
        if (count($widgets) > 40) {
            throw new HttpException(422, 'At most 40 widgets per dashboard');
        }
        return [$name, $widgets, array_values((array)($in['filters'] ?? []))];
    }

    public static function save(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $db = Auth::requireDatabase($p, $r->params['id']);
        [$name, $widgets, $filters] = self::validate($r->json());
        if (isset($r->params['did'])) {
            $n = Db::query('UPDATE dashboards SET name = ?, widgets = ?::jsonb, filters = ?::jsonb, updated_at = now() WHERE id = ? AND database_id = ?',
                [$name, json_encode($widgets), json_encode($filters), (int)$r->params['did'], $db['id']])->rowCount();
            if (!$n) {
                throw new HttpException(404, 'Dashboard not found');
            }
            $id = (int)$r->params['did'];
        } else {
            $id = (int)Db::value('INSERT INTO dashboards (database_id, name, widgets, filters, created_by) VALUES (?, ?, ?::jsonb, ?::jsonb, ?) RETURNING id',
                [$db['id'], $name, json_encode($widgets), json_encode($filters), $p->id]);
        }
        return ['id' => $id] + self::list($r);
    }

    public static function delete(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $db = Auth::requireDatabase($p, $r->params['id']);
        Db::query('DELETE FROM dashboards WHERE id = ? AND database_id = ? AND NOT is_summary', [(int)$r->params['did'], $db['id']]);
        return self::list($r);
    }

    /** One widget's data (widgets load independently; cached results return first). */
    public static function widget(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $w = (array)$r->input('widget', []);
        $filters = array_values(array_filter((array)$r->input('filters', []), fn($f) => is_array($f) && ($f['value'] ?? '') !== '' || in_array($f['op'] ?? '', ['blank', 'not_blank'], true) || isset($f['value2'])));
        try {
            return Analytics::widget($p, $db['id'], $w, $filters, !$r->input('refresh'));
        } catch (ClickHouseException $e) {
            throw new HttpException($e->getCode() === 504 ? 504 : 422, $e->getCode() === 504
                ? 'Widget query exceeded the interactive time limit; add filters or use a pre-aggregated view'
                : $e->getMessage());
        }
    }

    // ---- saved views ------------------------------------------------------------------
    public static function views(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $rows = Db::all('SELECT id, table_id, name, config, user_id FROM saved_views WHERE database_id = ? AND (user_id = ? OR user_id IS NULL) ORDER BY name',
            [$db['id'], $p->id]);
        return ['views' => array_map(fn($v) => Db::decode($v, 'config'), $rows)];
    }

    public static function saveView(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        $in = $r->json();
        $name = trim((string)($in['name'] ?? ''));
        $tid = (int)($in['table_id'] ?? 0);
        Catalog::table($db['id'], $tid);
        if ($name === '') {
            throw new HttpException(422, 'View name is required');
        }
        $cfg = ['columns' => array_values((array)($in['config']['columns'] ?? [])), 'filters' => array_values((array)($in['config']['filters'] ?? [])),
            'sort' => $in['config']['sort'] ?? null, 'q' => (string)($in['config']['q'] ?? '')];
        $shared = !empty($in['shared']) && in_array($p->role, ['admin', 'analyst'], true);
        Db::query('INSERT INTO saved_views (database_id, table_id, user_id, name, config) VALUES (?, ?, ?, ?, ?::jsonb)',
            [$db['id'], $tid, $shared ? null : $p->id, $name, json_encode($cfg)]);
        return self::views($r);
    }

    public static function deleteView(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        Db::query('DELETE FROM saved_views WHERE id = ? AND database_id = ? AND (user_id = ? OR ?)', [(int)$r->params['vid'], $db['id'], $p->id, $p->isAdmin()]);
        return self::views($r);
    }

    // ---- relationships -----------------------------------------------------------------
    public static function relationships(Request $r): array
    {
        $p = Auth::requireUser($r);
        $db = Auth::requireDatabase($p, $r->params['id']);
        return ['relationships' => Db::all(
            'SELECT r.*, lt.name AS left_table, rt.name AS right_table FROM relationships r
               JOIN catalog_tables lt ON lt.id = r.left_table_id JOIN catalog_tables rt ON rt.id = r.right_table_id
              WHERE r.database_id = ? ORDER BY r.name', [$db['id']])];
    }

    public static function saveRelationship(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $db = Auth::requireDatabase($p, $r->params['id']);
        $in = $r->json();
        $lt = Catalog::table($db['id'], (int)($in['left_table_id'] ?? 0));
        $rt = Catalog::table($db['id'], (int)($in['right_table_id'] ?? 0));
        if (!isset(Catalog::columnMap($lt['columns'])[$in['left_col'] ?? '']) || !isset(Catalog::columnMap($rt['columns'])[$in['right_col'] ?? ''])) {
            throw new HttpException(422, 'Unknown relationship columns');
        }
        Db::query('INSERT INTO relationships (database_id, name, left_table_id, left_col, right_table_id, right_col) VALUES (?, ?, ?, ?, ?, ?)',
            [$db['id'], trim((string)($in['name'] ?? "{$lt['name']} → {$rt['name']}")), (int)$lt['id'], $in['left_col'], (int)$rt['id'], $in['right_col']]);
        return self::relationships($r);
    }

    public static function deleteRelationship(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $db = Auth::requireDatabase($p, $r->params['id']);
        Db::query('DELETE FROM relationships WHERE id = ? AND database_id = ?', [(int)$r->params['rid'], $db['id']]);
        return self::relationships($r);
    }
}
