<?php
declare(strict_types=1);

namespace DataCatalog;

use PDO;

/** Thin PDO wrapper for the PostgreSQL metadata database. */
final class Db
{
    private static ?PDO $pdo = null;

    public static function pdo(): PDO
    {
        if (self::$pdo === null) {
            $dsn = sprintf(
                'pgsql:host=%s;port=%s;dbname=%s',
                Config::get('PG_HOST', '127.0.0.1'),
                Config::get('PG_PORT', '5432'),
                Config::get('PG_DATABASE', 'data_catalog')
            );
            self::$pdo = new PDO($dsn, Config::get('PG_USER'), Config::get('PG_PASSWORD'), [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                PDO::ATTR_EMULATE_PREPARES => false,
            ]);
            self::$pdo->exec("SET statement_timeout = '30s'");
        }
        return self::$pdo;
    }

    public static function query(string $sql, array $params = []): \PDOStatement
    {
        $st = self::pdo()->prepare($sql);
        foreach (array_values(array_is_list($params) ? $params : []) as $i => $v) {
            $st->bindValue($i + 1, $v, self::type($v));
        }
        if (!array_is_list($params)) {
            foreach ($params as $k => $v) {
                $st->bindValue(':' . ltrim((string)$k, ':'), $v, self::type($v));
            }
        }
        $st->execute();
        return $st;
    }

    private static function type(mixed $v): int
    {
        return match (true) {
            is_int($v) => PDO::PARAM_INT,
            is_bool($v) => PDO::PARAM_BOOL,
            $v === null => PDO::PARAM_NULL,
            default => PDO::PARAM_STR,
        };
    }

    public static function all(string $sql, array $params = []): array
    {
        return self::query($sql, $params)->fetchAll();
    }

    public static function one(string $sql, array $params = []): ?array
    {
        $r = self::query($sql, $params)->fetch();
        return $r === false ? null : $r;
    }

    public static function value(string $sql, array $params = []): mixed
    {
        $r = self::query($sql, $params)->fetchColumn();
        return $r === false ? null : $r;
    }

    public static function tx(callable $fn): mixed
    {
        $pdo = self::pdo();
        $pdo->beginTransaction();
        try {
            $r = $fn($pdo);
            $pdo->commit();
            return $r;
        } catch (\Throwable $e) {
            $pdo->rollBack();
            throw $e;
        }
    }

    /** Decode jsonb columns in-place. */
    public static function decode(array $row, string ...$cols): array
    {
        foreach ($cols as $c) {
            if (isset($row[$c]) && is_string($row[$c])) {
                $row[$c] = json_decode($row[$c], true);
            }
        }
        return $row;
    }

    public static function pgArray(array $vals): string
    {
        return '{' . implode(',', array_map(fn($v) => '"' . addcslashes((string)$v, '"\\') . '"', $vals)) . '}';
    }

    public static function parsePgArray(?string $s): array
    {
        if ($s === null || $s === '{}' || $s === '') {
            return [];
        }
        $s = substr($s, 1, -1);
        preg_match_all('/"((?:[^"\\\\]|\\\\.)*)"|([^,]+)/', $s, $m, PREG_SET_ORDER);
        return array_map(fn($x) => isset($x[2]) && $x[2] !== '' ? $x[2] : stripcslashes($x[1]), $m);
    }
}
