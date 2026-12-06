<?php
declare(strict_types=1);

namespace DataCatalog;

/** Runtime settings stored in PostgreSQL (editable in the Settings page). */
final class Settings
{
    private static array $cache = [];

    public const DEFAULTS = [
        'default_phone_country' => 'IN',
        'worker_max_heavy_jobs' => 2,
        'export_xlsx_max_rows' => 200000,
        'version_retention' => 2,
    ];

    public static function get(string $key, mixed $default = null): mixed
    {
        if (!array_key_exists($key, self::$cache)) {
            $v = Db::value('SELECT value FROM settings WHERE key = ?', [$key]);
            self::$cache[$key] = $v === null ? null : json_decode($v, true);
        }
        return self::$cache[$key] ?? $default ?? (self::DEFAULTS[$key] ?? null);
    }

    public static function set(string $key, mixed $value): void
    {
        Db::query(
            'INSERT INTO settings (key, value, updated_at) VALUES (?, ?::jsonb, now())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
            [$key, json_encode($value)]
        );
        self::$cache[$key] = $value;
    }

    public static function all(): array
    {
        $out = self::DEFAULTS;
        foreach (Db::all('SELECT key, value FROM settings') as $r) {
            $out[$r['key']] = json_decode($r['value'], true);
        }
        return $out;
    }
}
