<?php
declare(strict_types=1);

namespace DataCatalog;

/** HDD mount + free space checks, and safe path resolution inside the data directories. */
final class Storage
{
    public static function isMountPoint(string $path): bool
    {
        $path = rtrim($path, '/') ?: '/';
        $real = realpath($path);
        if ($real === false) {
            return false;
        }
        foreach (@file('/proc/self/mountinfo') ?: [] as $line) {
            $parts = explode(' ', $line);
            if (isset($parts[4]) && self::unescape($parts[4]) === $real) {
                return true;
            }
        }
        return false;
    }

    public static function mountSource(string $path): ?string
    {
        $real = realpath($path);
        foreach (@file('/proc/self/mountinfo') ?: [] as $line) {
            $parts = explode(' ', trim($line));
            $sep = array_search('-', $parts, true);
            if (isset($parts[4]) && self::unescape($parts[4]) === $real && $sep !== false) {
                return $parts[$sep + 2] ?? null;
            }
        }
        return null;
    }

    private static function unescape(string $s): string
    {
        return preg_replace_callback('/\\\\([0-7]{3})/', fn($m) => chr(octdec($m[1])), $s);
    }

    /**
     * @return array{ok: bool, errors: array<int,array{message:string,fix:string}>, disk: array, paths: array}
     */
    public static function status(): array
    {
        $paths = Config::paths();
        $errors = [];
        $root = $paths['root'];
        $requireMount = Config::bool('DATA_REQUIRE_MOUNT', true);
        $mounted = self::isMountPoint($root);
        if ($requireMount && !$mounted) {
            $errors[] = [
                'code' => 'not_mounted',
                'message' => "$root is not a mount point. Imports and exports are blocked so data is not written to the system SSD.",
                'fix' => "Mount the HDD at $root (sudo mount $root) and restart the services: sudo systemctl restart clickhouse-server postgresql data-catalog-worker@1",
            ];
        }
        $device = Config::get('DATA_DEVICE');
        $source = self::mountSource($root);
        if ($requireMount && $mounted && $device && !str_starts_with($device, 'UUID=') && !str_starts_with($device, 'LABEL=')
            && realpath($device) !== realpath((string)$source)) {
            $errors[] = [
                'code' => 'wrong_device',
                'message' => "$root is mounted from $source, expected $device.",
                'fix' => "Mount $device at $root or update DATA_DEVICE in .env.",
            ];
        }
        $free = @disk_free_space($root);
        $total = @disk_total_space($root);
        $minFree = Config::int('DATA_MIN_FREE_GB', 50) * 1024 ** 3;
        if ($free !== false && $free < $minFree) {
            $errors[] = [
                'code' => 'low_space',
                'message' => sprintf('Only %.1f GiB free on %s (minimum %d GiB).', $free / 1024 ** 3, $root, Config::int('DATA_MIN_FREE_GB', 50)),
                'fix' => 'Delete old exports or staging files (Job Center > clean up), or add capacity.',
            ];
        }
        $dirs = [];
        foreach (['incoming', 'staging', 'exports'] as $k) {
            $ok = is_dir($paths[$k]);
            $dirs[$k] = ['path' => $paths[$k], 'exists' => $ok, 'writable' => $ok && is_writable($paths[$k])];
            if (!$ok) {
                $errors[] = [
                    'code' => 'missing_dir',
                    'message' => "Directory {$paths[$k]} does not exist.",
                    'fix' => 'Run: sudo ' . dirname(__DIR__) . '/scripts/check_storage.sh --create-dirs',
                ];
            }
        }
        return [
            'ok' => !$errors,
            'errors' => $errors,
            'mounted' => $mounted,
            'mount_required' => $requireMount,
            'mount_source' => $source,
            'disk' => ['free_bytes' => $free ?: null, 'total_bytes' => $total ?: null, 'used_bytes' => ($total && $free !== false) ? $total - $free : null],
            'paths' => $paths,
            'dirs' => $dirs,
        ];
    }

    /** Throws 409 with an actionable message when data jobs must not start. */
    public static function requireReady(): void
    {
        $s = self::status();
        if (!$s['ok']) {
            throw new HttpException(409, $s['errors'][0]['message'], ['storage_errors' => $s['errors']]);
        }
    }

    /** Resolve a user supplied path and ensure it stays inside one of the allowed roots. */
    public static function resolveInside(string $path, array $roots): string
    {
        $real = realpath($path);
        if ($real === false) {
            throw new HttpException(404, 'Path not found: ' . $path);
        }
        foreach ($roots as $root) {
            $r = realpath($root);
            if ($r !== false && ($real === $r || str_starts_with($real, rtrim($r, '/') . '/'))) {
                return $real;
            }
        }
        throw new HttpException(403, 'Path is outside the configured import directories');
    }

    public static function importRoots(): array
    {
        $p = Config::paths();
        return [$p['incoming'], $p['staging']];
    }
}
