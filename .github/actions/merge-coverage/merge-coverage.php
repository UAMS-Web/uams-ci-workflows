<?php

declare(strict_types=1);

// Merges PHP coverage reports into one (UAMS-Web/uams-ci-workflows#82).
//
// Usage: php merge-coverage.php <output> <report> [<report>...]
//
// Each report is a file `--coverage-php` wrote with phpunit/php-code-coverage 14, the serialization format that
// `SebastianBergmann\CodeCoverage\Serialization\Serializer` writes. The merge is that package's own `Merger`, and the
// merged report is written in the same framing, so a run that loads one report loads this one. The script fails,
// naming the path, when a report is missing, empty or cannot be loaded, and when the merged report holds a different
// number of tests than the reports held together, which is what a test that ran in two of the reports would cause.
//
// The runtime, driver and git state of the reports must match, as `Merger` requires by default for reports produced
// by one workflow job on one runner. It reads the autoloader of the directory it runs in (`vendor/autoload.php`), or
// the file named in MERGE_COVERAGE_AUTOLOAD.

use SebastianBergmann\CodeCoverage\Serialization\Merger;
use SebastianBergmann\CodeCoverage\Serialization\Serializer;
use SebastianBergmann\CodeCoverage\Serialization\Unserializer;

function failMerge(string $message): never
{
    fwrite(STDERR, "::error::{$message}\n");
    exit(1);
}

$arguments = array_slice($argv, 1);

if (count($arguments) < 2) {
    failMerge('Usage: php merge-coverage.php <output> <report> [<report>...]');
}

$output = array_shift($arguments);

$autoload = getenv('MERGE_COVERAGE_AUTOLOAD') ?: getcwd().'/vendor/autoload.php';

if (! is_file($autoload)) {
    failMerge("No autoloader at {$autoload}: run this in the directory that holds vendor/, after composer install.");
}

require $autoload;

if (! class_exists(Merger::class) || ! class_exists(Serializer::class)) {
    failMerge('SebastianBergmann\CodeCoverage\Serialization\Merger is not installed: the merge needs phpunit/php-code-coverage 14 or later.');
}

$expected = 0;
$unserializer = new Unserializer;

foreach ($arguments as $path) {
    if (! is_file($path) || filesize($path) === 0) {
        failMerge("The coverage report {$path} is missing or empty.");
    }

    try {
        $report = $unserializer->unserialize($path);
    } catch (Throwable $exception) {
        failMerge("The coverage report {$path} could not be loaded: ".$exception->getMessage());
    }

    $tests = count($report['testResults']);
    $expected += $tests;
    fwrite(STDOUT, "{$path}: {$tests} test(s)\n");
    unset($report);
}

try {
    $merged = (new Merger)->merge($arguments);
} catch (Throwable $exception) {
    failMerge('The coverage reports could not be merged: '.$exception->getMessage());
}

$actual = count($merged['testResults']);

if ($actual !== $expected) {
    failMerge("The merged report holds {$actual} test(s), but the reports held {$expected} together: a test appears in more than one report, or the merge lost one.");
}

$written = file_put_contents(
    $output,
    '<?php // phpunit/php-code-coverage serialization format '.Serializer::SERIALIZATION_FORMAT.PHP_EOL
    ."return \unserialize(<<<'END_OF_COVERAGE_SERIALIZATION'".PHP_EOL
    .serialize($merged).PHP_EOL
    .'END_OF_COVERAGE_SERIALIZATION'.PHP_EOL
    .');',
);

if ($written === false || $written === 0) {
    failMerge("The merged report was not written to {$output}.");
}

try {
    $check = count($unserializer->unserialize($output)['testResults']);
} catch (Throwable $exception) {
    failMerge("The merged report {$output} cannot be loaded back: ".$exception->getMessage());
}

if ($check !== $expected) {
    failMerge("The merged report {$output} holds {$check} test(s) when read back, not {$expected}.");
}

fwrite(STDOUT, "{$output}: {$check} test(s), {$written} bytes\n");
