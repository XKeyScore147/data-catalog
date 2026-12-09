<?php
declare(strict_types=1);

namespace DataCatalog;

/** Enqueue / inspect / control jobs. Execution happens only in the Python workers. */
final class Jobs
{
    public const HEAVY = ['import' => true, 'extract_archive' => true, 'reindex' => true, 'export' => true,
        'restore_dump' => true, 'analytics_refresh' => false, 'cleanup' => false, 'publish' => false, 'purge_database' => false];

    public static function enqueue(string $type, array $payload, ?Principal $p, ?string $databaseId, string $title, int $priority = 100): int
    {
        $heavy = self::HEAVY[$type] ?? true;
        if ($heavy) {
            Storage::requireReady();
        }
        return (int)Db::value(
            'INSERT INTO jobs (type, heavy, priority, database_id, title, payload, created_by)
             VALUES (?, ?, ?, ?, ?, ?::jsonb, ?) RETURNING id',
            [$type, $heavy, $priority, $databaseId, $title, json_encode($payload, JSON_UNESCAPED_SLASHES), $p && $p->kind === 'user' ? $p->id : null]
        );
    }

    public static function present(array $j): array
    {
        $j = Db::decode($j, 'progress', 'checkpoint', 'result', 'payload');
        $j['id'] = (int)$j['id'];
        $start = $j['started_at'] ? strtotime($j['started_at']) : null;
        $end = $j['finished_at'] ? strtotime($j['finished_at']) : time();
        $j['elapsed_seconds'] = $start ? max(0, $end - $start) : null;
        $pr = $j['progress'] ?? [];
        // percentage only when the total is known
        $j['percent'] = null;
        if (!empty($pr['total_bytes']) && isset($pr['bytes'])) {
            $j['percent'] = min(100, round(100 * $pr['bytes'] / max(1, $pr['total_bytes']), 1));
        } elseif (!empty($pr['total_rows']) && isset($pr['rows'])) {
            $j['percent'] = min(100, round(100 * $pr['rows'] / max(1, $pr['total_rows']), 1));
        }
        if (in_array($j['status'], ['succeeded'], true)) {
            $j['percent'] = 100;
        }
        $j['stale_lease'] = $j['status'] === 'running' && $j['lease_expires_at'] && strtotime($j['lease_expires_at']) < time();
        $j['actions'] = [
            'cancel' => in_array($j['status'], ['queued', 'running'], true),
            'retry' => in_array($j['status'], ['failed', 'cancelled'], true) && $j['type'] !== 'publish',
            'download' => $j['type'] === 'export' && $j['status'] === 'succeeded',
        ];
        // don't leak large payloads (file lists) into list views
        unset($j['payload']['groups'], $j['payload']['secret']);
        return $j;
    }
}
