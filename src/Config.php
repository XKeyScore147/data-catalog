<?php
declare(strict_types=1);

namespace DataCatalog;

/** Loads .env (KEY=VALUE) once; environment variables override file values. */
final class Config
{
    private static ?array $values = null;

    public static function load(?string $file = null): void
    {
        $file ??= dirname(__DIR__) . '/.env';
        $vals = [];
        if (is_file($file)) {
            foreach (file($file, FILE_IGNORE_NEW_LINES) as $line) {
                if (!preg_match('/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/', $line, $m)) {
                    continue;
                }
                $v = trim($m[2]);
                if (strlen($v) >= 2 && ($v[0] === '"' || $v[0] === "'") && $v[-1] === $v[0]) {
                    $v = substr($v, 1, -1);
                }
                $vals[$m[1]] = $v;
            }
        }
        foreach ($vals as $k => $_) {
            $env = getenv($k);
            if ($env !== false) {
                $vals[$k] = $env;
            }
        }
        self::$values = $vals;
    }

    public static function get(string $key, ?string $default = null): ?string
    {
        if (self::$values === null) {
            self::load();
        }
        if (array_key_exists($key, self::$values) && self::$values[$key] !== '') {
            return self::$values[$key];
        }
        $env = getenv($key);
        return ($env !== false && $env !== '') ? $env : $default;
    }

    public static function int(string $key, int $default): int
    {
        return (int)self::get($key, (string)$default);
    }

    public static function bool(string $key, bool $default): bool
    {
        $v = self::get($key);
        return $v === null ? $default : in_array(strtolower($v), ['1', 'true', 'yes', 'on'], true);
    }

    public static function basePath(): string
    {
        return rtrim((string)self::get('APP_BASE_PATH', '/data-catalog'), '/');
    }

    /** @return array<string,string> */
    public static function paths(): array
    {
        $root = rtrim((string)self::get('DATA_ROOT', '/data'), '/');
        return [
            'root' => $root,
            'incoming' => self::get('DATA_INCOMING', "$root/incoming"),
            'staging' => self::get('DATA_STAGING', "$root/staging"),
            'clickhouse' => self::get('DATA_CLICKHOUSE', "$root/clickhouse"),
            'postgres' => self::get('DATA_POSTGRES', "$root/postgres"),
            'exports' => self::get('DATA_EXPORTS', "$root/exports"),
        ];
    }
}
