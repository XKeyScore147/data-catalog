<?php
declare(strict_types=1);

namespace DataCatalog\Controllers;

use DataCatalog\{Auth, Db, HttpException, Jobs, Request};

/** Job Center: list, detail (logs, files, checkpoint), cancel, retry, header indicator. */
final class JobController
{
    private static function scope($p): array
    {
        $ids = Auth::databaseIds($p);
        if ($ids === null) {
            return ['', []];
        }
        return [' AND (j.database_id = ANY(?::text[]) OR (j.database_id IS NULL AND j.created_by = ?))', [Db::pgArray($ids), $p->id]];
    }

    public static function list(Request $r): array
    {
        $p = Auth::requireUser($r);
        [$sw, $sp] = self::scope($p);
        $where = '1=1' . $sw;
        $params = $sp;
        foreach (['status', 'type', 'database_id'] as $k) {
            if ($v = (string)$r->input($k, '')) {
                if ($k === 'status' && $v === 'active') {
                    $where .= " AND j.status IN ('queued','running','cancelling')";
                    continue;
                }
                $where .= " AND j.$k = ?";
                $params[] = $v;
            }
        }
        $per = $r->int('per_page', 25, 1, 100);
        $page = $r->int('page', 1, 1);
        $total = (int)Db::value("SELECT count(*) FROM jobs j WHERE $where", $params);
        $rows = Db::all("SELECT j.*, d.name AS database_name FROM jobs j LEFT JOIN catalog_databases d ON d.id = j.database_id
                          WHERE $where ORDER BY (j.status IN ('running','cancelling')) DESC, (j.status = 'queued') DESC, j.id DESC
                          LIMIT $per OFFSET " . (($page - 1) * $per), $params);
        $queuedAhead = (int)Db::value("SELECT count(*) FROM jobs WHERE status = 'queued' AND heavy");
        return ['items' => array_map([Jobs::class, 'present'], $rows), 'total' => $total, 'page' => $page, 'per_page' => $per,
            'queue' => ['queued_heavy' => $queuedAhead, 'max_heavy' => (int)\DataCatalog\Settings::get('worker_max_heavy_jobs', 2)]];
    }

    /** Lightweight poll for the header indicator. */
    public static function active(Request $r): array
    {
        $p = Auth::requireUser($r);
        [$sw, $sp] = self::scope($p);
        $rows = Db::all("SELECT j.id, j.type, j.status, j.title, j.progress, j.started_at, j.finished_at, j.lease_expires_at, j.checkpoint, j.payload, j.result, j.error, j.created_at, j.attempts, j.max_attempts, j.database_id, j.lease_owner, j.heartbeat_at
                           FROM jobs j WHERE j.status IN ('queued','running','cancelling') $sw ORDER BY j.id DESC LIMIT 20", $sp);
        $recent = Db::all("SELECT j.id, j.type, j.status, j.title, j.finished_at FROM jobs j WHERE j.finished_at > now() - interval '30 seconds' $sw ORDER BY j.id DESC LIMIT 5", $sp);
        return ['active' => array_map([Jobs::class, 'present'], $rows), 'recently_finished' => $recent];
    }

    public static function get(Request $r): array
    {
        $p = Auth::requireUser($r);
        $job = self::load($p, (int)$r->params['jid']);
        $after = $r->int('logs_after', 0);
        $logs = Db::all('SELECT id, ts, level, message FROM job_logs WHERE job_id = ? AND id > ? ORDER BY id LIMIT 500', [$job['id'], $after]);
        $files = Db::all('SELECT f.id, f.path, f.size_bytes, f.status, f.rows_committed, f.rows_rejected, f.bytes_done, f.next_chunk, f.cursor, t.name AS table_name
                            FROM import_files f JOIN catalog_tables t ON t.id = f.table_id WHERE f.job_id = ? ORDER BY f.seq', [$job['id']]);
        $out = Jobs::present($job);
        $out['payload_summary'] = self::payloadSummary($job);
        $export = $job['type'] === 'export' ? Db::one('SELECT id, format, scope, status, row_count, size_bytes FROM exports WHERE job_id = ?', [$job['id']]) : null;
        $rejects = (int)Db::value('SELECT count(*) FROM rejected_rows WHERE job_id = ?', [$job['id']]);
        return ['job' => $out, 'logs' => $logs, 'files' => array_map(fn($f) => Db::decode($f, 'cursor'), $files), 'export' => $export, 'stored_rejects' => $rejects];
    }

    private static function payloadSummary(array $job): array
    {
        $pl = json_decode($job['payload'], true) ?: [];
        if ($job['type'] === 'import') {
            return ['mode' => $pl['mode'] ?? null, 'tables' => array_map(fn($t) => ['name' => $t['name'], 'inputs' => count($t['inputs'])], $pl['tables'] ?? [])];
        }
        unset($pl['secret']);
        return $pl;
    }

    private static function load($p, int $id): array
    {
        $job = Db::one('SELECT j.*, d.name AS database_name FROM jobs j LEFT JOIN catalog_databases d ON d.id = j.database_id WHERE j.id = ?', [$id]);
        if (!$job) {
            throw new HttpException(404, 'Job not found');
        }
        if ($job['database_id'] ? !Auth::canAccess($p, $job['database_id']) : (!$p->allDatabases && (int)$job['created_by'] !== $p->id)) {
            throw new HttpException(404, 'Job not found');
        }
        return $job;
    }

    public static function cancel(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $job = self::load($p, (int)$r->params['jid']);
        // queued jobs are cancelled directly; running jobs stop at the next chunk boundary
        $n = Db::query("UPDATE jobs SET status = 'cancelled', finished_at = now() WHERE id = ? AND status = 'queued' AND checkpoint = '{}'::jsonb", [$job['id']])->rowCount();
        if (!$n) {
            $n = Db::query("UPDATE jobs SET status = 'cancelling' WHERE id = ? AND status IN ('queued','running')", [$job['id']])->rowCount();
            if ($n && $job['status'] === 'queued') {
                // let a worker claim it to clean up the staged version
                Db::query('UPDATE jobs SET lease_expires_at = now() - interval \'1 second\' WHERE id = ?', [$job['id']]);
            }
        }
        if (!$n) {
            throw new HttpException(409, 'Job is not running');
        }
        Db::query("INSERT INTO job_logs (job_id, level, message) VALUES (?, 'warn', ?)", [$job['id'], 'Cancellation requested by ' . $p->name]);
        if ($job['type'] === 'export') {
            Db::query("UPDATE exports SET status = 'cancelled' WHERE job_id = ? AND status IN ('queued','running')", [$job['id']]);
        }
        return self::get($r);
    }

    public static function retry(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $job = self::load($p, (int)$r->params['jid']);
        if (!in_array($job['status'], ['failed', 'cancelled'], true)) {
            throw new HttpException(409, 'Only failed or cancelled jobs can be retried');
        }
        if ($job['type'] === 'import') {
            // a failed/cancelled import's staged version was discarded: start over with a fresh version
            $id = Jobs::enqueue('import', json_decode($job['payload'], true), $p, $job['database_id'], $job['title'] . ' (retry)');
        } else {
            Db::query("UPDATE jobs SET status = 'queued', attempts = 0, error = NULL, finished_at = NULL, run_after = now(), lease_owner = NULL WHERE id = ?", [$job['id']]);
            Db::query("INSERT INTO job_logs (job_id, level, message) VALUES (?, 'info', ?)", [$job['id'], 'Retry requested by ' . $p->name]);
            if ($job['type'] === 'export') {
                Db::query("UPDATE exports SET status = 'queued' WHERE job_id = ?", [$job['id']]);
            }
            $id = (int)$job['id'];
        }
        return ['job_id' => $id];
    }

    public static function stopStaging(Request $r): array
    {
        $p = Auth::requireUser($r);
        Auth::requireRole($p, 'admin', 'analyst');
        $job = self::load($p, (int)$r->params['jid']);
        if ($job['type'] !== 'restore_dump') {
            throw new HttpException(422, 'Not a restore job');
        }
        $id = Jobs::enqueue('cleanup', ['stop_restore_job' => (int)$job['id']], $p, null, "Stop staging instance of job {$job['id']}", 20);
        return ['job_id' => $id];
    }
}
