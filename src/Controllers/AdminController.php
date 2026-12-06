<?php
declare(strict_types=1);

namespace DataCatalog\Controllers;

use DataCatalog\{Auth, ClickHouse, Config, Db, HttpException, Request, Settings, Storage};

/** Login, session info, overview, settings, users. */
final class AdminController
{
    public static function login(Request $r): array
    {
        $u = Auth::login((string)$r->input('username', ''), (string)$r->input('password', ''));
        if (!$u) {
            usleep(300000);
            throw new HttpException(401, 'Invalid username or password');
        }
        return self::me($r);
    }

    public static function logout(Request $r): array
    {
        Auth::logout();
        return ['ok' => true];
    }

    public static function me(Request $r): array
    {
        $p = Auth::userFromSession();
        if (!$p) {
            throw new HttpException(401, 'Login required');
        }
        return ['user' => $p->toArray(), 'csrf' => Auth::csrfToken(), 'base_path' => Config::basePath(),
            'default_phone_country' => Settings::get('default_phone_country')];
    }

    public static function overview(Request $r): array
    {
        $p = Auth::requireUser($r);
        $ids = Auth::databaseIds($p);
        $where = $ids === null ? '' : ' WHERE id = ANY(?::text[])';
        $params = $ids === null ? [] : [Db::pgArray($ids)];
        $dbCount = (int)Db::value("SELECT count(*) FROM catalog_databases$where", $params);
        $tables = (int)Db::value(
            'SELECT count(*) FROM catalog_databases d JOIN table_versions tv ON tv.version_id = d.active_version_id' .
            ($ids === null ? '' : ' WHERE d.id = ANY(?::text[])'),
            $params
        );
        $records = (int)Db::value(
            'SELECT coalesce(sum(tv.row_count),0) FROM catalog_databases d JOIN table_versions tv ON tv.version_id = d.active_version_id' .
            ($ids === null ? '' : ' WHERE d.id = ANY(?::text[])'),
            $params
        );
        $jobFilter = $ids === null ? '' : ' AND (database_id IS NULL OR database_id = ANY(?::text[]))';
        $active = Db::all("SELECT id, type, status, title, database_id, progress, created_at, started_at FROM jobs WHERE status IN ('queued','running','cancelling') $jobFilter ORDER BY id DESC LIMIT 10", $params);
        $failed = Db::all("SELECT id, type, title, database_id, error, finished_at FROM jobs WHERE status = 'failed' AND finished_at > now() - interval '7 days' $jobFilter ORDER BY id DESC LIMIT 10", $params);
        $exports = Db::all(
            'SELECT e.id, e.database_id, d.name AS database_name, e.format, e.scope, e.status, e.row_count, e.size_bytes, e.created_at
               FROM exports e JOIN catalog_databases d ON d.id = e.database_id' . ($ids === null ? '' : ' WHERE e.database_id = ANY(?::text[])') .
            ' ORDER BY e.id DESC LIMIT 8',
            $params
        );
        $storage = Storage::status();
        return [
            'counts' => ['databases' => $dbCount, 'tables' => $tables, 'records' => $records],
            'active_jobs' => array_map(fn($j) => \DataCatalog\Db::decode($j, 'progress'), $active),
            'failed_jobs' => $failed,
            'recent_exports' => $exports,
            'storage' => $storage,
            'services' => ['clickhouse' => ClickHouse::ping(), 'postgres' => true,
                'workers' => Db::all("SELECT lease_owner, count(*) AS jobs, max(heartbeat_at) AS last_heartbeat FROM jobs WHERE status IN ('running','cancelling') AND lease_owner IS NOT NULL GROUP BY lease_owner")],
        ];
    }

    public static function storage(Request $r): array
    {
        Auth::requireUser($r);
        return Storage::status();
    }

    public static function settings(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        return ['settings' => Settings::all(), 'paths' => Config::paths(), 'storage' => Storage::status(),
            'env' => ['WORKER_SLOTS' => Config::int('WORKER_SLOTS', 3), 'IMPORT_CHUNK_ROWS' => Config::int('IMPORT_CHUNK_ROWS', 50000),
                'DATA_REQUIRE_MOUNT' => Config::bool('DATA_REQUIRE_MOUNT', true), 'DATA_DEVICE' => Config::get('DATA_DEVICE', ''),
                'DATA_MIN_FREE_GB' => Config::int('DATA_MIN_FREE_GB', 50)],
            'countries' => array_keys(\DataCatalog\Normalizer::COUNTRIES)];
    }

    public static function saveSettings(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        $in = $r->json();
        if (isset($in['default_phone_country'])) {
            $c = strtoupper((string)$in['default_phone_country']);
            if (!isset(\DataCatalog\Normalizer::COUNTRIES[$c])) {
                throw new HttpException(422, 'Unsupported country');
            }
            Settings::set('default_phone_country', $c);
        }
        if (isset($in['worker_max_heavy_jobs'])) {
            Settings::set('worker_max_heavy_jobs', max(1, min(16, (int)$in['worker_max_heavy_jobs'])));
        }
        if (isset($in['export_xlsx_max_rows'])) {
            Settings::set('export_xlsx_max_rows', max(1000, min(1000000, (int)$in['export_xlsx_max_rows'])));
        }
        if (isset($in['version_retention'])) {
            Settings::set('version_retention', max(1, min(10, (int)$in['version_retention'])));
        }
        return self::settings($r);
    }

    public static function users(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        $users = Db::all('SELECT id, username, display_name, role, is_active, created_at, last_login_at FROM users ORDER BY username');
        foreach ($users as &$u) {
            $u['databases'] = Db::all('SELECT database_id, can_export FROM user_databases WHERE user_id = ?', [(int)$u['id']]);
        }
        return ['users' => $users];
    }

    public static function saveUser(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin');
        $in = $r->json();
        $role = (string)($in['role'] ?? 'viewer');
        if (!in_array($role, ['admin', 'analyst', 'viewer'], true)) {
            throw new HttpException(422, 'Invalid role');
        }
        $id = isset($r->params['id']) ? (int)$r->params['id'] : null;
        if ($id === null) {
            $username = trim((string)($in['username'] ?? ''));
            $pw = (string)($in['password'] ?? '');
            if (!preg_match('/^[A-Za-z0-9_.-]{3,40}$/', $username) || strlen($pw) < 8) {
                throw new HttpException(422, 'Username (3-40 chars) and a password of 8+ characters are required');
            }
            $id = (int)Db::value('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id',
                [$username, (string)($in['display_name'] ?? $username), password_hash($pw, PASSWORD_DEFAULT), $role]);
        } else {
            Db::query('UPDATE users SET role = ?, display_name = coalesce(?, display_name), is_active = coalesce(?, is_active) WHERE id = ?',
                [$role, $in['display_name'] ?? null, isset($in['is_active']) ? (bool)$in['is_active'] : null, $id]);
            if (!empty($in['password'])) {
                if (strlen((string)$in['password']) < 8) {
                    throw new HttpException(422, 'Password must be 8+ characters');
                }
                Db::query('UPDATE users SET password_hash = ? WHERE id = ?', [password_hash((string)$in['password'], PASSWORD_DEFAULT), $id]);
            }
        }
        if (isset($in['databases']) && is_array($in['databases'])) {
            Db::tx(function () use ($id, $in) {
                Db::query('DELETE FROM user_databases WHERE user_id = ?', [$id]);
                foreach ($in['databases'] as $d) {
                    $dbid = is_array($d) ? (string)$d['database_id'] : (string)$d;
                    $exp = is_array($d) ? (bool)($d['can_export'] ?? true) : true;
                    Db::query('INSERT INTO user_databases (user_id, database_id, can_export) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [$id, $dbid, $exp]);
                }
            });
        }
        return ['id' => $id] + self::users($r);
    }
}
