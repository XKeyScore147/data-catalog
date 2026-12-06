<?php
declare(strict_types=1);

namespace DataCatalog;

/** Runs bounded helper commands of the Python worker package (previews, discovery). */
final class Worker
{
    public static function cli(string $command, array $args, int $timeout = 30): array
    {
        $python = Config::get('PYTHON_BIN', 'python3');
        $workerDir = dirname(__DIR__) . '/worker';
        $cmd = [$python, '-m', 'catalog_worker.cli', $command];
        $env = ['PYTHONPATH' => $workerDir, 'ENV_FILE' => dirname(__DIR__) . '/.env', 'PATH' => getenv('PATH') ?: '/usr/local/bin:/usr/bin:/bin',
            'HOME' => sys_get_temp_dir(), 'LANG' => 'C.UTF-8'];
        $proc = proc_open($cmd, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, $workerDir, $env);
        if (!is_resource($proc)) {
            throw new HttpException(500, 'Unable to start the Python helper (check PYTHON_BIN)');
        }
        fwrite($pipes[0], json_encode($args, JSON_UNESCAPED_SLASHES));
        fclose($pipes[0]);
        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);
        $out = $err = '';
        $deadline = microtime(true) + $timeout;
        while (true) {
            $out .= stream_get_contents($pipes[1]);
            $err .= stream_get_contents($pipes[2]);
            $st = proc_get_status($proc);
            if (!$st['running']) {
                $out .= stream_get_contents($pipes[1]);
                break;
            }
            if (microtime(true) > $deadline) {
                proc_terminate($proc, 9);
                throw new HttpException(504, "Preview timed out after {$timeout}s");
            }
            usleep(20000);
        }
        proc_close($proc);
        $res = json_decode(trim($out), true);
        if (!is_array($res)) {
            throw new HttpException(500, 'Python helper failed: ' . substr(trim($err ?: $out), -500));
        }
        if (isset($res['error'])) {
            throw new HttpException((int)($res['status'] ?? 422), $res['error']);
        }
        return $res;
    }
}
