<?php
declare(strict_types=1);

namespace DataCatalog;

final class HttpException extends \RuntimeException
{
    public function __construct(int $status, string $message, public readonly array $extra = [])
    {
        parent::__construct($message, $status);
    }
}

final class Request
{
    public string $method;
    public string $path;
    public array $query;
    public array $params = [];
    private ?array $json = null;

    public function __construct()
    {
        $this->method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
        $uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
        $base = Config::basePath();
        if ($base !== '' && str_starts_with($uri, $base)) {
            $uri = substr($uri, strlen($base));
        }
        $this->path = '/' . trim(rawurldecode($uri), '/');
        $this->query = $_GET;
    }

    public function json(): array
    {
        if ($this->json === null) {
            $raw = file_get_contents('php://input') ?: '';
            if ($raw === '') {
                $this->json = [];
            } else {
                $d = json_decode($raw, true);
                if (!is_array($d)) {
                    throw new HttpException(400, 'Request body must be a JSON object');
                }
                $this->json = $d;
            }
        }
        return $this->json;
    }

    public function input(string $key, mixed $default = null): mixed
    {
        $j = $this->json();
        return $j[$key] ?? $this->query[$key] ?? $default;
    }

    public function header(string $name): ?string
    {
        $k = 'HTTP_' . strtoupper(str_replace('-', '_', $name));
        if ($name === 'Authorization' && !isset($_SERVER[$k])) {
            $k = isset($_SERVER['REDIRECT_HTTP_AUTHORIZATION']) ? 'REDIRECT_HTTP_AUTHORIZATION' : $k;
            if (!isset($_SERVER[$k]) && function_exists('apache_request_headers')) {
                foreach (apache_request_headers() as $h => $v) {
                    if (strcasecmp($h, 'Authorization') === 0) {
                        return $v;
                    }
                }
            }
        }
        return $_SERVER[$k] ?? null;
    }

    public function int(string $key, int $default, int $min = PHP_INT_MIN, int $max = PHP_INT_MAX): int
    {
        $v = $this->input($key);
        if ($v === null || $v === '') {
            return $default;
        }
        if (!is_numeric($v)) {
            throw new HttpException(422, "$key must be a number");
        }
        return max($min, min($max, (int)$v));
    }
}

final class Router
{
    /** @var array<int,array{0:string,1:string,2:callable}> */
    private array $routes = [];

    public function add(string $method, string $pattern, callable $handler): void
    {
        $re = '#^' . preg_replace('#\{(\w+)\}#', '(?P<$1>[^/]+)', $pattern) . '$#';
        $this->routes[] = [$method, $re, $handler];
    }

    public function dispatch(Request $req): mixed
    {
        $allowed = [];
        foreach ($this->routes as [$m, $re, $h]) {
            if (preg_match($re, $req->path, $mm)) {
                if ($m !== $req->method) {
                    $allowed[] = $m;
                    continue;
                }
                $req->params = array_filter($mm, 'is_string', ARRAY_FILTER_USE_KEY);
                return $h($req);
            }
        }
        if ($allowed) {
            throw new HttpException(405, 'Method not allowed', ['allowed' => $allowed]);
        }
        throw new HttpException(404, 'Not found');
    }
}

final class Json
{
    public static function send(mixed $data, int $status = 200): void
    {
        http_response_code($status);
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');
        echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    }
}
