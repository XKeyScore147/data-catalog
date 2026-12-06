<?php
declare(strict_types=1);

namespace DataCatalog;

/**
 * Principal = a logged-in browser user or an API key. Both go through the same
 * permission checks (Auth::databaseIds / requireDatabase) so browser searches, API calls,
 * record details and exports enforce identical dataset rules.
 */
final class Principal
{
    public function __construct(
        public readonly string $kind,          // 'user' | 'api_key'
        public readonly int $id,
        public readonly string $role,          // admin | analyst | viewer | api
        public readonly string $name,
        public readonly bool $allDatabases,
        public readonly int $rateLimit = 0,
    ) {
    }

    public function isAdmin(): bool
    {
        return $this->kind === 'user' && $this->role === 'admin';
    }

    /** Hidden (sensitive) columns are visible to admins only. */
    public function canSeeHidden(): bool
    {
        return $this->isAdmin();
    }

    public function toArray(): array
    {
        return ['kind' => $this->kind, 'id' => $this->id, 'role' => $this->role, 'name' => $this->name];
    }
}

final class Auth
{
    private static ?Principal $current = null;

    public static function startSession(): void
    {
        if (session_status() === PHP_SESSION_ACTIVE) {
            return;
        }
        session_name('dcsid');
        session_set_cookie_params([
            'lifetime' => 0,
            'path' => Config::basePath() . '/',
            'httponly' => true,
            'samesite' => 'Strict',
            'secure' => !empty($_SERVER['HTTPS']),
        ]);
        session_start();
    }

    public static function login(string $username, string $password): ?array
    {
        $u = Db::one('SELECT * FROM users WHERE username = ? AND is_active', [$username]);
        if (!$u || !password_verify($password, $u['password_hash'])) {
            return null;
        }
        self::startSession();
        session_regenerate_id(true);
        $_SESSION['uid'] = (int)$u['id'];
        $_SESSION['csrf'] = bin2hex(random_bytes(16));
        Db::query('UPDATE users SET last_login_at = now() WHERE id = ?', [(int)$u['id']]);
        return $u;
    }

    public static function logout(): void
    {
        self::startSession();
        $_SESSION = [];
        session_destroy();
    }

    public static function csrfToken(): string
    {
        self::startSession();
        return $_SESSION['csrf'] ??= bin2hex(random_bytes(16));
    }

    public static function userFromSession(): ?Principal
    {
        self::startSession();
        $uid = $_SESSION['uid'] ?? null;
        if (!$uid) {
            return null;
        }
        $u = Db::one('SELECT id, username, display_name, role FROM users WHERE id = ? AND is_active', [(int)$uid]);
        if (!$u) {
            return null;
        }
        return new Principal('user', (int)$u['id'], $u['role'], $u['display_name'] ?: $u['username'], $u['role'] === 'admin');
    }

    /** Browser session (with CSRF on unsafe methods). */
    public static function requireUser(Request $req): Principal
    {
        $p = self::userFromSession();
        if (!$p) {
            throw new HttpException(401, 'Login required');
        }
        if (!in_array($req->method, ['GET', 'HEAD'], true)) {
            $tok = $req->header('X-CSRF-Token');
            if (!$tok || !hash_equals((string)($_SESSION['csrf'] ?? ''), $tok)) {
                throw new HttpException(419, 'Invalid CSRF token, reload the page');
            }
        }
        return self::$current = $p;
    }

    public static function requireRole(Principal $p, string ...$roles): void
    {
        if (!in_array($p->role, $roles, true)) {
            throw new HttpException(403, 'Your role does not allow this action');
        }
    }

    /** Bearer API key, or a logged-in browser session (used by the in-portal API tester). */
    public static function requireApiPrincipal(Request $req): Principal
    {
        $h = $req->header('Authorization');
        if ($h && preg_match('/^Bearer\s+(\S+)$/i', $h, $m)) {
            $key = $m[1];
            if (!preg_match('/^(dck_[a-z0-9]{8})_[A-Za-z0-9]{32,}$/', $key, $pm)) {
                throw new HttpException(401, 'Invalid API key');
            }
            $row = Db::one('SELECT * FROM api_keys WHERE key_prefix = ?', [$pm[1]]);
            if (!$row || !hash_equals($row['key_hash'], hash('sha256', $key))) {
                throw new HttpException(401, 'Invalid API key');
            }
            if ($row['revoked_at'] !== null) {
                throw new HttpException(401, 'API key has been revoked');
            }
            Db::query('UPDATE api_keys SET last_used_at = now() WHERE id = ? AND (last_used_at IS NULL OR last_used_at < now() - interval \'30 seconds\')', [(int)$row['id']]);
            return self::$current = new Principal('api_key', (int)$row['id'], 'api', $row['name'], (bool)$row['all_databases'], (int)$row['rate_limit_per_minute']);
        }
        if (isset($_COOKIE['dcsid'])) {
            return self::requireUser($req);
        }
        throw new HttpException(401, 'Missing bearer API key', ['hint' => 'Send Authorization: Bearer <key>']);
    }

    /** Fixed-window per-minute rate limit for API keys (counts logged requests). */
    public static function enforceRateLimit(Principal $p): void
    {
        if ($p->kind !== 'api_key' || $p->rateLimit <= 0) {
            return;
        }
        $n = (int)Db::value("SELECT count(*) FROM api_request_log WHERE key_id = ? AND ts > now() - interval '60 seconds'", [$p->id]);
        if ($n >= $p->rateLimit) {
            header('Retry-After: 60');
            throw new HttpException(429, 'Rate limit exceeded', ['limit_per_minute' => $p->rateLimit]);
        }
    }

    /**
     * Database ids the principal may read. null = all databases.
     * @return string[]|null
     */
    public static function databaseIds(Principal $p): ?array
    {
        if ($p->allDatabases) {
            return null;
        }
        if ($p->kind === 'api_key') {
            return array_column(Db::all('SELECT database_id FROM api_key_databases WHERE key_id = ?', [$p->id]), 'database_id');
        }
        return array_column(Db::all('SELECT database_id FROM user_databases WHERE user_id = ?', [$p->id]), 'database_id');
    }

    public static function canAccess(Principal $p, string $databaseId): bool
    {
        $ids = self::databaseIds($p);
        return $ids === null || in_array($databaseId, $ids, true);
    }

    public static function requireDatabase(Principal $p, string $databaseId): array
    {
        $db = Db::one('SELECT * FROM catalog_databases WHERE id = ?', [$databaseId]);
        if (!$db || !self::canAccess($p, $databaseId)) {
            throw new HttpException(404, 'Database not found');
        }
        return $db;
    }

    public static function canExport(Principal $p, string $databaseId): bool
    {
        if ($p->isAdmin()) {
            return true;
        }
        if ($p->kind !== 'user' || $p->role === 'viewer') {
            return false;
        }
        return (bool)Db::value('SELECT can_export FROM user_databases WHERE user_id = ? AND database_id = ?', [$p->id, $databaseId]);
    }
}
