<?php
declare(strict_types=1);
// Shared normalization vectors: PHP (search requests) must agree with Python (index build).
//   php tests/normalization_test.php
require __DIR__ . '/../src/Normalizer.php';

use DataCatalog\Normalizer;

$v = json_decode(file_get_contents(__DIR__ . '/normalization_vectors.json'), true);
$fail = 0;
$n = 0;
foreach ($v['mobile'] as $c) {
    $n++;
    $got = Normalizer::mobile($c['raw'], $c['country']);
    if ($got !== $c['expect']) { $fail++; echo "FAIL mobile " . json_encode($c) . " got " . json_encode($got) . "\n"; }
}
foreach ($v['email'] as $c) {
    $n++;
    $got = Normalizer::email($c['raw']);
    if ($got !== $c['expect']) { $fail++; echo "FAIL email " . json_encode($c) . " got " . json_encode($got) . "\n"; }
}
foreach ($v['mask'] as $c) {
    $n++;
    $got = Normalizer::mask($c['type'], $c['value']);
    if ($got !== $c['expect']) { $fail++; echo "FAIL mask " . json_encode($c) . " got " . json_encode($got) . "\n"; }
}
echo ($n - $fail) . "/$n normalization vectors passed (PHP)\n";
exit($fail ? 1 : 0);
