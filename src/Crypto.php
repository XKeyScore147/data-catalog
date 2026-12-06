<?php
declare(strict_types=1);

namespace DataCatalog;

/** AES-256-GCM for saved connection secrets (decrypted by worker/catalog_worker/secrets.py). */
final class Crypto
{
    private static function key(): string
    {
        $k = base64_decode((string)Config::get('APP_KEY', ''), true);
        if ($k === false || strlen($k) < 32) {
            throw new HttpException(500, 'APP_KEY is not configured (32 random bytes, base64) in .env');
        }
        return substr($k, 0, 32);
    }

    public static function encrypt(string $plain): string
    {
        $nonce = random_bytes(12);
        $tag = '';
        $ct = openssl_encrypt($plain, 'aes-256-gcm', self::key(), OPENSSL_RAW_DATA, $nonce, $tag, 'data-catalog', 16);
        return base64_encode($nonce . $tag . $ct);
    }

    public static function decrypt(string $blob): string
    {
        $raw = base64_decode($blob, true);
        $out = openssl_decrypt(substr($raw, 28), 'aes-256-gcm', self::key(), OPENSSL_RAW_DATA, substr($raw, 0, 12), substr($raw, 12, 16), 'data-catalog');
        if ($out === false) {
            throw new \RuntimeException('Unable to decrypt secret (APP_KEY changed?)');
        }
        return $out;
    }

    public static function sign(string $data): string
    {
        return hash_hmac('sha256', $data, self::key());
    }
}
