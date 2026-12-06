<?php
declare(strict_types=1);

namespace DataCatalog;

/**
 * Builds parameterized ClickHouse WHERE / ORDER BY clauses from UI filter specs.
 * Column names are only accepted if they exist in the (visible) catalog columns.
 *
 * Filter spec: {col, op, value?, value2?, values?}
 *   ops: eq, neq, contains, not_contains, starts, gt, gte, lt, lte, between, in, blank, not_blank
 */
final class QueryBuilder
{
    public const OPS = ['eq', 'neq', 'contains', 'not_contains', 'starts', 'gt', 'gte', 'lt', 'lte', 'between', 'in', 'blank', 'not_blank'];

    private array $params = [];
    private int $n = 0;

    /** @param array<string,array> $columns col => column def */
    public function __construct(private array $columns, private string $prefix = '', private string $paramPrefix = 'p')
    {
    }

    public function params(): array
    {
        return $this->params;
    }

    public static function chType(string $type): string
    {
        return match ($type) {
            'Int64' => 'Int64',
            'Float64' => 'Float64',
            'Decimal' => 'Decimal(38, 6)',
            'Date' => 'Date32',
            'DateTime' => 'DateTime64(3)',
            'Bool' => 'Bool',
            default => 'String',
        };
    }

    public static function isNumeric(string $type): bool
    {
        return in_array($type, ['Int64', 'Float64', 'Decimal'], true);
    }

    public static function isTemporal(string $type): bool
    {
        return in_array($type, ['Date', 'DateTime'], true);
    }

    public function col(string $col): string
    {
        if (!isset($this->columns[$col]) && !in_array($col, ['_rid', '_src', '_line'], true)) {
            throw new HttpException(422, "Unknown column: $col");
        }
        return ($this->prefix ? $this->prefix . '.' : '') . ClickHouse::ident($col);
    }

    private function param(mixed $value, string $type): string
    {
        $name = $this->paramPrefix . $this->n++;
        $this->params[$name] = $value;
        return '{' . $name . ':' . $type . '}';
    }

    private function typedParam(string $col, mixed $value): string
    {
        $type = $this->columns[$col]['type'] ?? 'String';
        $value = is_bool($value) ? ($value ? '1' : '0') : (string)$value;
        if (self::isNumeric($type) && !is_numeric($value)) {
            throw new HttpException(422, "Filter value for {$this->columns[$col]['name']} must be numeric");
        }
        if ($type === 'Date' && !preg_match('/^\d{4}-\d{2}-\d{2}$/', $value)) {
            throw new HttpException(422, 'Dates must be YYYY-MM-DD');
        }
        if ($type === 'DateTime') {
            if (preg_match('/^\d{4}-\d{2}-\d{2}$/', $value)) {
                $value .= ' 00:00:00';
            }
            $value = str_replace('T', ' ', $value);
        }
        return $this->param($value, self::chType($type));
    }

    public function condition(array $f): string
    {
        $col = (string)($f['col'] ?? '');
        $op = (string)($f['op'] ?? 'eq');
        if (!in_array($op, self::OPS, true)) {
            throw new HttpException(422, "Unknown filter operator: $op");
        }
        $c = $this->col($col);
        $type = $this->columns[$col]['type'] ?? 'String';
        $isString = !self::isNumeric($type) && !self::isTemporal($type) && $type !== 'Bool';
        $v = $f['value'] ?? null;
        switch ($op) {
            case 'blank':
                return $isString ? "(isNull($c) OR $c = '')" : "isNull($c)";
            case 'not_blank':
                return $isString ? "(isNotNull($c) AND $c != '')" : "isNotNull($c)";
            case 'contains':
            case 'not_contains':
                $expr = "positionCaseInsensitiveUTF8(toString($c), " . $this->param((string)$v, 'String') . ') > 0';
                return $op === 'contains' ? $expr : "NOT ($expr)";
            case 'starts':
                return "startsWith(lowerUTF8(toString($c)), lowerUTF8(" . $this->param((string)$v, 'String') . '))';
            case 'in':
                $vals = array_slice(array_values((array)($f['values'] ?? $v ?? [])), 0, 1000);
                if (!$vals) {
                    return '0';
                }
                if ($isString) {
                    return "$c IN " . $this->param(array_map('strval', $vals), 'Array(String)');
                }
                return "toString($c) IN " . $this->param(array_map('strval', $vals), 'Array(String)');
            case 'between':
                $parts = [];
                if (($f['value'] ?? '') !== '') {
                    $parts[] = "$c >= " . $this->typedParam($col, $f['value']);
                }
                if (($f['value2'] ?? '') !== '') {
                    $hi = $f['value2'];
                    if ($type === 'DateTime' && preg_match('/^\d{4}-\d{2}-\d{2}$/', (string)$hi)) {
                        $parts[] = "$c < " . $this->typedParam($col, $hi) . ' + INTERVAL 1 DAY';
                    } else {
                        $parts[] = "$c <= " . $this->typedParam($col, $hi);
                    }
                }
                return $parts ? '(' . implode(' AND ', $parts) . ')' : '1';
            default:
                $sym = ['eq' => '=', 'neq' => '!=', 'gt' => '>', 'gte' => '>=', 'lt' => '<', 'lte' => '<='][$op];
                if ($isString && in_array($op, ['eq', 'neq'], true)) {
                    return "$c $sym " . $this->param((string)$v, 'String');
                }
                return "$c $sym " . $this->typedParam($col, $v);
        }
    }

    /** @param array<int,array> $filters */
    public function where(array $filters, ?string $q = null, array $extra = []): string
    {
        $conds = $extra;
        foreach ($filters as $f) {
            if (!is_array($f) || empty($f['col'])) {
                continue;
            }
            $conds[] = $this->condition($f);
        }
        if ($q !== null && trim($q) !== '') {
            $or = [];
            $p = $this->param(trim($q), 'String');
            foreach ($this->columns as $col => $def) {
                if (in_array($def['type'], ['String', 'JSON'], true) && count($or) < 40) {
                    $or[] = 'positionCaseInsensitiveUTF8(' . $this->col($col) . ", $p) > 0";
                }
            }
            $conds[] = $or ? '(' . implode(' OR ', $or) . ')' : '0';
        }
        return $conds ? 'WHERE ' . implode(' AND ', $conds) : '';
    }

    public function orderBy(?array $sort): string
    {
        if (!$sort || empty($sort['col'])) {
            return 'ORDER BY ' . $this->col('_rid');
        }
        $dir = strtolower((string)($sort['dir'] ?? 'asc')) === 'desc' ? 'DESC' : 'ASC';
        return 'ORDER BY ' . $this->col((string)$sort['col']) . " $dir NULLS LAST, " . $this->col('_rid');
    }
}
