<?php
declare(strict_types=1);

// Single front controller for the web UI shell, the internal UI API (/ui-api) and the REST API (/api/v1).
require dirname(__DIR__) . '/src/bootstrap.php';

use DataCatalog\{Config, HttpException, Json, Request, Router};
use DataCatalog\Controllers\{AdminController as A, DashboardController as D, DatabaseController as DB, ExportController as E,
    ImportController as I, JobController as J, SearchController as S};

header('X-Frame-Options: DENY');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: same-origin');

$req = new Request();
$r = new Router();

// ---- REST API v1 (bearer API keys) ----
$r->add('POST', '/api/v1/search', [S::class, 'apiSearch']);
$r->add('GET', '/api/v1/databases', [S::class, 'apiDatabases']);

// ---- UI API (session + CSRF) ----
$r->add('POST', '/ui-api/login', [A::class, 'login']);
$r->add('POST', '/ui-api/logout', [A::class, 'logout']);
$r->add('GET', '/ui-api/me', [A::class, 'me']);
$r->add('GET', '/ui-api/overview', [A::class, 'overview']);
$r->add('GET', '/ui-api/storage', [A::class, 'storage']);
$r->add('GET', '/ui-api/settings', [A::class, 'settings']);
$r->add('PUT', '/ui-api/settings', [A::class, 'saveSettings']);
$r->add('POST', '/ui-api/settings/whatsapp/test', [A::class, 'whatsappTest']);
$r->add('GET', '/ui-api/users', [A::class, 'users']);
$r->add('POST', '/ui-api/users', [A::class, 'saveUser']);
$r->add('PUT', '/ui-api/users/{id}', [A::class, 'saveUser']);

$r->add('GET', '/ui-api/databases', [DB::class, 'list']);
$r->add('POST', '/ui-api/databases', [DB::class, 'create']);
$r->add('GET', '/ui-api/databases/{id}', [DB::class, 'get']);
$r->add('PATCH', '/ui-api/databases/{id}', [DB::class, 'update']);
$r->add('DELETE', '/ui-api/databases/{id}', [DB::class, 'delete']);
$r->add('GET', '/ui-api/databases/{id}/versions', [DB::class, 'versions']);
$r->add('GET', '/ui-api/databases/{id}/versions/{vid}/rejects', [DB::class, 'rejects']);
$r->add('POST', '/ui-api/databases/{id}/versions/{vid}/publish', [DB::class, 'publish']);
$r->add('GET', '/ui-api/databases/{id}/tables/{tid}/schema', [DB::class, 'schema']);
$r->add('PATCH', '/ui-api/databases/{id}/tables/{tid}/columns', [DB::class, 'updateColumn']);
$r->add('POST', '/ui-api/databases/{id}/tables/{tid}/records', [DB::class, 'records']);
$r->add('GET', '/ui-api/databases/{id}/tables/{tid}/records/{rid}', [DB::class, 'record']);
$r->add('POST', '/ui-api/databases/{id}/tables/{tid}/duplicates', [DB::class, 'duplicates']);
$r->add('GET', '/ui-api/databases/{id}/quality', [DB::class, 'quality']);
$r->add('POST', '/ui-api/databases/{id}/quality/refresh', [DB::class, 'refreshQuality']);
$r->add('GET', '/ui-api/databases/{id}/search-settings', [DB::class, 'searchSettings']);
$r->add('PUT', '/ui-api/databases/{id}/search-settings', [DB::class, 'saveSearchSettings']);

$r->add('GET', '/ui-api/databases/{id}/dashboards', [D::class, 'list']);
$r->add('POST', '/ui-api/databases/{id}/dashboards', [D::class, 'save']);
$r->add('PUT', '/ui-api/databases/{id}/dashboards/{did}', [D::class, 'save']);
$r->add('DELETE', '/ui-api/databases/{id}/dashboards/{did}', [D::class, 'delete']);
$r->add('POST', '/ui-api/databases/{id}/widget', [D::class, 'widget']);
$r->add('GET', '/ui-api/databases/{id}/views', [D::class, 'views']);
$r->add('POST', '/ui-api/databases/{id}/views', [D::class, 'saveView']);
$r->add('DELETE', '/ui-api/databases/{id}/views/{vid}', [D::class, 'deleteView']);
$r->add('GET', '/ui-api/databases/{id}/relationships', [D::class, 'relationships']);
$r->add('POST', '/ui-api/databases/{id}/relationships', [D::class, 'saveRelationship']);
$r->add('DELETE', '/ui-api/databases/{id}/relationships/{rid}', [D::class, 'deleteRelationship']);

$r->add('GET', '/ui-api/databases/{id}/exports', [E::class, 'list']);
$r->add('POST', '/ui-api/databases/{id}/exports', [E::class, 'create']);
$r->add('GET', '/ui-api/exports/{eid}/download', [E::class, 'download']);

$r->add('GET', '/ui-api/fs/browse', [I::class, 'browse']);
$r->add('POST', '/ui-api/imports/discover', [I::class, 'discover']);
$r->add('POST', '/ui-api/imports/preview', [I::class, 'preview']);
$r->add('POST', '/ui-api/imports/groups', [I::class, 'groups']);
$r->add('POST', '/ui-api/imports/validate-group', [I::class, 'validateGroup']);
$r->add('POST', '/ui-api/imports/inspect-archives', [I::class, 'inspectArchives']);
$r->add('POST', '/ui-api/imports/extract', [I::class, 'extract']);
$r->add('POST', '/ui-api/imports/detect-dump', [I::class, 'detectDump']);
$r->add('POST', '/ui-api/imports/restore', [I::class, 'restore']);
$r->add('POST', '/ui-api/imports/start', [I::class, 'start']);
$r->add('GET', '/ui-api/connections', [I::class, 'connections']);
$r->add('POST', '/ui-api/connections', [I::class, 'saveConnection']);
$r->add('DELETE', '/ui-api/connections/{cid}', [I::class, 'deleteConnection']);
$r->add('POST', '/ui-api/connections/{cid}/test', [I::class, 'testConnection']);

$r->add('GET', '/ui-api/jobs', [J::class, 'list']);
$r->add('GET', '/ui-api/jobs/active', [J::class, 'active']);
$r->add('GET', '/ui-api/jobs/{jid}', [J::class, 'get']);
$r->add('POST', '/ui-api/jobs/{jid}/cancel', [J::class, 'cancel']);
$r->add('POST', '/ui-api/jobs/{jid}/retry', [J::class, 'retry']);
$r->add('POST', '/ui-api/jobs/{jid}/stop-staging', [J::class, 'stopStaging']);

$r->add('POST', '/ui-api/search', [S::class, 'uiSearch']);
$r->add('GET', '/ui-api/search/databases', [S::class, 'uiDatabases']);
$r->add('GET', '/ui-api/api-keys', [S::class, 'keys']);
$r->add('POST', '/ui-api/api-keys', [S::class, 'createKey']);
$r->add('PATCH', '/ui-api/api-keys/{kid}', [S::class, 'updateKey']);
$r->add('POST', '/ui-api/api-keys/{kid}/revoke', [S::class, 'revokeKey']);
$r->add('GET', '/ui-api/api-logs', [S::class, 'logs']);

$isApi = str_starts_with($req->path, '/api/') || str_starts_with($req->path, '/ui-api/');
if (!$isApi) {
    // SPA shell for every UI route
    header('Content-Type: text/html; charset=utf-8');
    $base = htmlspecialchars(Config::basePath(), ENT_QUOTES);
    $v = (string)max(array_map(fn($f) => (int)@filemtime($f), glob(__DIR__ . '/assets/*.{js,css}', GLOB_BRACE) ?: [__FILE__]));
    try { $theme = \DataCatalog\Theme::current(); } catch (\Throwable $e) { $theme = \DataCatalog\Theme::clean([]); }
    echo str_replace(['{{BASE}}', '{{V}}', '{{THEME}}', '{{THEME_STYLE}}'],
        [$base, $v, $theme['preset'], htmlspecialchars(\DataCatalog\Theme::style($theme), ENT_QUOTES)],
        file_get_contents(dirname(__DIR__) . '/templates/shell.html'));
    exit;
}

try {
    $out = $r->dispatch($req);
    if ($out !== null) {
        Json::send($out);
    }
} catch (HttpException $e) {
    Json::send(['error' => ['code' => $e->getCode(), 'message' => $e->getMessage()] + $e->extra], $e->getCode());
} catch (\DataCatalog\ClickHouseException $e) {
    error_log('[data-catalog] ' . $e->getMessage());
    Json::send(['error' => ['code' => $e->getCode() ?: 500, 'message' => $e->getCode() === 504
        ? 'Query exceeded the interactive time limit; narrow the filters' : 'Analytics store error: ' . substr($e->getMessage(), 0, 300)]], $e->getCode() ?: 500);
} catch (\PDOException $e) {
    error_log('[data-catalog] ' . $e->getMessage());
    Json::send(['error' => ['code' => 500, 'message' => 'Metadata database error']], 500);
} catch (\Throwable $e) {
    error_log('[data-catalog] ' . $e);
    Json::send(['error' => ['code' => 500, 'message' => 'Internal error']], 500);
}
