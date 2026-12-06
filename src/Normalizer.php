<?php
declare(strict_types=1);

namespace DataCatalog;

/**
 * Identifier normalization. MUST stay identical to worker/catalog_worker/normalize.py;
 * both are tested against tests/normalization_vectors.json.
 *
 * mobile -> E.164 digits without '+', e.g. "919876543210", or null if not confidently a number.
 * email  -> trimmed + lowercased (no provider-specific dot/plus rewriting), or null if invalid.
 */
final class Normalizer
{
    /** country => [calling code, national significant number lengths, trunk prefix] */
    public const COUNTRIES = [
        'IN' => ['91', [10], '0'],
        'US' => ['1', [10], '1'],
        'CA' => ['1', [10], '1'],
        'GB' => ['44', [10], '0'],
        'AE' => ['971', [9], '0'],
        'SA' => ['966', [9], '0'],
        'SG' => ['65', [8], ''],
        'AU' => ['61', [9], '0'],
        'DE' => ['49', [10, 11], '0'],
        'FR' => ['33', [9], '0'],
        'PK' => ['92', [10], '0'],
        'BD' => ['880', [10], '0'],
        'NP' => ['977', [10], '0'],
        'LK' => ['94', [9], '0'],
        'ID' => ['62', [9, 10, 11, 12], '0'],
        'BR' => ['55', [10, 11], '0'],
        'ZA' => ['27', [9], '0'],
        'NG' => ['234', [10], '0'],
    ];

    public static function mobile(?string $raw, ?string $country): ?string
    {
        if ($raw === null) {
            return null;
        }
        $s = trim($raw);
        if ($s === '') {
            return null;
        }
        // strip extensions like "x123" / "ext. 12"
        $s = preg_replace('/\s*(?:ext\.?|x|#)\s*\d+$/i', '', $s);
        $plus = str_starts_with($s, '+');
        $digits = preg_replace('/\D+/', '', $s);
        if ($digits === '') {
            return null;
        }
        if (!$plus && str_starts_with($digits, '00')) {
            $plus = true;
            $digits = substr($digits, 2);
        }
        if ($plus) {
            $n = strlen($digits);
            return ($n >= 8 && $n <= 15) ? $digits : null;
        }
        $country = strtoupper((string)$country);
        if (!isset(self::COUNTRIES[$country])) {
            return null; // local-format number and no known country: do not guess
        }
        [$cc, $lens, $trunk] = self::COUNTRIES[$country];
        $n = strlen($digits);
        if (in_array($n, $lens, true)) {
            return $cc . $digits;
        }
        if ($trunk !== '' && str_starts_with($digits, $trunk) && in_array($n - strlen($trunk), $lens, true)) {
            return $cc . substr($digits, strlen($trunk));
        }
        if (str_starts_with($digits, $cc) && in_array($n - strlen($cc), $lens, true)) {
            return $digits;
        }
        return null;
    }

    public static function email(?string $raw): ?string
    {
        if ($raw === null) {
            return null;
        }
        $s = strtolower(trim($raw));
        if (str_starts_with($s, 'mailto:')) {
            $s = substr($s, 7);
        }
        if (strlen($s) > 254 || !preg_match('/^[a-z0-9.!#$%&\'*+\/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/', $s)) {
            return null;
        }
        return $s;
    }

    public static function normalize(string $type, ?string $raw, ?string $country = null): ?string
    {
        return $type === 'mobile' ? self::mobile($raw, $country) : self::email($raw);
    }

    public static function mask(string $type, string $value): string
    {
        if ($type === 'email') {
            [$local, $domain] = array_pad(explode('@', $value, 2), 2, '');
            $l = strlen($local);
            $keep = $l <= 2 ? 1 : 2;
            return substr($local, 0, $keep) . str_repeat('*', max(1, $l - $keep)) . '@' . $domain;
        }
        $d = ltrim($value, '+');
        $n = strlen($d);
        if ($n <= 4) {
            return str_repeat('*', $n);
        }
        return '+' . substr($d, 0, 2) . str_repeat('*', $n - 4) . substr($d, -2);
    }
}
