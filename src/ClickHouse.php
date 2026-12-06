<?php
declare(strict_types=1);

namespace DataCatalog;

/**
 * ClickHouse HTTP client. All user input goes through server-side query parameters
 * ({name:Type} placeholders sent as param_name), never string interpolation.
 * Interactive queries run read-only with bounded execution time, memory and threads.
 */
final class ClickHouse
{
    public static function db(): string
    {
        return (string)Config::get('CH_DATABASE', 'catalog');
    }

    public static function interactiveSettings(): array
    {
        return [
            'readonly' => 2,
            'max_execution_time' => Config::int('CH_INTERACTIVE_MAX_EXECUTION_SECONDS', 15),
            'max_memory_usage' => Config::int('CH_INTERACTIVE_MAX_MEMORY_BYTES', 2000000000),
            'max_threads' => Config::int('CH_INTERACTIVE_MAX_THREADS', 4),
            'max_result_rows' => 100000,
            'result_overflow_mode' => 'throw',
            'timeout_overflow_mode' => 'throw',
            'priority' => 1,
        ];
    }

    /**
     * Run a SELECT and return rows as associative arrays (+ statistics).
     * @return array{rows: array<int,array>, meta: array, statistics: array, rows_before_limit_at_least?: int}
     */
    public static function select(string $sql, array $params = [], array $settings = [], bool $interactive = true): array
    {
        $body = self::request($sql . "\nFORMAT JSON", $params, ($interactive ? self::interactiveSettings() : []) + $settings);
        $res = json_decode($body, true);
        if (!is_array($res)) {
            throw new \RuntimeException('Invalid ClickHouse response');
        }
        return [
            'rows' => $res['data'] ?? [],
            'meta' => $res['meta'] ?? [],
            'statistics' => $res['statistics'] ?? [],
            'rows_before_limit_at_least' => $res['rows_before_limit_at_least'] ?? null,
        ];
    }

    public static function exec(string $sql, array $params = [], array $settings = []): string
    {
        return self::request($sql, $params, $settings);
    }

    public static function request(string $sql, array $params, array $settings): string
    {
        $query = ['database' => $settings['database'] ?? self::db()];
        unset($settings['database']);
        foreach ($settings as $k => $v) {
            $query[$k] = (string)$v;
        }
        foreach ($params as $k => $v) {
            $query['param_' . $k] = self::paramValue($v);
        }
        $url = rtrim((string)Config::get('CH_URL', 'http://127.0.0.1:8123'), '/') . '/?' . http_build_query($query);
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $sql,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_TIMEOUT => (int)($settings['max_execution_time'] ?? 60) + 10,
            CURLOPT_HTTPHEADER => [
                'X-ClickHouse-User: ' . Config::get('CH_USER', 'default'),
                'X-ClickHouse-Key: ' . Config::get('CH_PASSWORD', ''),
                'Content-Type: text/plain; charset=utf-8',
            ],
        ]);
        $body = curl_exec($ch);
        $code = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $err = curl_error($ch);
        curl_close($ch);
        if ($body === false) {
            throw new ClickHouseException('ClickHouse unreachable: ' . $err, 503);
        }
        if ($code !== 200) {
            $msg = trim((string)$body);
            $status = str_contains($msg, 'TIMEOUT_EXCEEDED') || str_contains($msg, 'Timeout exceeded') ? 504 : 500;
            if (str_contains($msg, 'MEMORY_LIMIT_EXCEEDED')) {
                $status = 507;
            }
            throw new ClickHouseException('ClickHouse error: ' . substr($msg, 0, 600), $status);
        }
        return (string)$body;
    }

    private static function paramValue(mixed $v): string
    {
        if (is_array($v)) {
            // Array(String)/Array(UInt64) literal
            return '[' . implode(',', array_map(
                fn($x) => is_int($x) ? (string)$x : "'" . str_replace(["\\", "'"], ["\\\\", "\\'"], (string)$x) . "'",
                $v
            )) . ']';
        }
        if (is_bool($v)) {
            return $v ? '1' : '0';
        }
        return (string)$v;
    }

    /** Quote an identifier that has already been validated against catalog metadata. */
    public static function ident(string $name): string
    {
        if (!preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', $name)) {
            throw new \InvalidArgumentException('Invalid identifier');
        }
        return '`' . $name . '`';
    }

    public static function ping(): bool
    {
        try {
            return trim(self::request('SELECT 1', [], ['max_execution_time' => 2])) === '1';
        } catch (\Throwable) {
            return false;
        }
    }
}
